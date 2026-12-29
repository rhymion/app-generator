#!/usr/bin/env bash
# Settings and helpers shared by azure-deploy.sh, azure-seed.sh and azure-teardown.sh. Source it; do not run it.
# See docs/knowledge/azure-deployment.md.
set -euo pipefail

_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
PROJECT_ROOT="$(cd "${_SCRIPT_DIR}/.." && pwd)"
_ENV_FILE="${PROJECT_ROOT}/.env.production.local"

if [[ ! -f "$_ENV_FILE" ]]; then
  echo "ERROR: .env.production.local not found at ${_ENV_FILE}" >&2
  echo "  Copy .env.azure.production.local.example to .env.production.local and fill in values." >&2
  exit 1
fi
# The file holds secrets; keep it readable by the owner only.
chmod 600 "$_ENV_FILE"
set -a
# shellcheck disable=SC1090
source "$_ENV_FILE"
set +a

DRY_RUN="${DRY_RUN:-false}"
export AZURE_CORE_ONLY_SHOW_ERRORS=true AZURE_CORE_NO_COLOR=true
SERVICE_NAME="${SERVICE_NAME:-app}"
# Container Apps allows 32 characters without a double hyphen; `-migrate` and `-roles` are added to the name.
if [[ ! "$SERVICE_NAME" =~ ^[a-z](-?[a-z0-9])+$ || ${#SERVICE_NAME} -gt 20 ]]; then
  echo "ERROR: SERVICE_NAME must be 2 to 20 lower-case letters, digits and single hyphens, starting with a letter (found '${SERVICE_NAME}')." >&2
  exit 1
fi
# The subscription is never taken from whatever the CLI happens to have selected: every call names this one.
: "${AZURE_SUBSCRIPTION_ID:?AZURE_SUBSCRIPTION_ID is required — set the id of the subscription to deploy to in .env.production.local}"
AZURE_LOCATION="${AZURE_LOCATION:-japaneast}"
AZURE_RESOURCE_GROUP="${AZURE_RESOURCE_GROUP:-${SERVICE_NAME}-rg}"
MIGRATE_JOB="${SERVICE_NAME}-migrate"
TASKS_JOB="${SERVICE_NAME}-tasks"

# Run a command that changes something; in DRY_RUN only print it.
run() {
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[DRY-RUN]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

# azc ARGUMENT...: the Azure CLI, always with the configured subscription. azc_group adds the resource group.
azc() { az "$@" --subscription "$AZURE_SUBSCRIPTION_ID"; }
azc_group() { azc "$@" --resource-group "$AZURE_RESOURCE_GROUP"; }

# DRY_RUN makes no call at all, so it needs no sign-in.
azure_require_login() {
  local cmd
  [[ "$DRY_RUN" == "true" ]] && return 0
  for cmd in az python3 "$@"; do
    command -v "$cmd" >/dev/null || { echo "ERROR: Required command not found: ${cmd}" >&2; exit 1; }
  done
  if ! azc account show --output none; then
    echo "ERROR: the Azure CLI cannot use subscription ${AZURE_SUBSCRIPTION_ID}. Sign in with: az login" >&2
    exit 1
  fi
}

# The templates are compiled by the Bicep CLI, a .NET program that needs the ICU library. Without this check a missing one
# shows only at the first deployment, after providers and the resource group were changed (Issue #1585).
azure_require_bicep() {
  local out
  [[ "$DRY_RUN" == "true" ]] && return 0
  if out="$(az bicep version 2>&1)"; then return 0; fi
  # Not installed yet: do what `az deployment` would do.
  if [[ "$out" == *"not found"* ]] && out="$(az bicep install 2>&1)" && out="$(az bicep version 2>&1)"; then return 0; fi
  if [[ "$out" != *"valid ICU package"* ]]; then
    echo "ERROR: the Bicep CLI does not start: ${out}" >&2
  else
    echo "ERROR: the Bicep CLI does not start, because the ICU library is missing." >&2
    echo "  Install the ICU library. Debian, Ubuntu: the package that this lists: apt-cache search '^libicu[0-9]+\$'" >&2
    echo "  Fedora, RHEL: libicu. Or, without it: DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 $0" >&2
  fi
  exit 1
}

# resource_id TYPE NAME: the id, or nothing when the resource does not exist. Any other error stops.
resource_id() {
  azc_group resource list --resource-type "$1" --query "[?name=='$2'].id" --output tsv
}

# foundation_output NAME
foundation_output() {
  azc_group deployment group show --name "${SERVICE_NAME}-foundation" --query "properties.outputs.$1.value" --output tsv
}

# azure_run_migrate_job ENV WORD...: one execution of the migrate job, with ENV (KEY=VALUE,...) and the command WORD...
# when given; fails unless it succeeds.
azure_run_migrate_job() {
  local body=() url execution status deadline
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] start the job ${MIGRATE_JOB}${2:+: ${*:2}}${1:+ (with $1)}"
    return 0
  fi
  if [[ -z "$(resource_id Microsoft.App/jobs "$MIGRATE_JOB")" ]]; then
    echo "ERROR: the job ${MIGRATE_JOB} does not exist. Run scripts/azure-deploy.sh first." >&2
    return 1
  fi
  if [[ -n "$1" || $# -gt 1 ]]; then
    # Starting a job with another command replaces its whole container definition. `az containerapp job start` would need
    # each variable again, so the definition is read, changed and sent as it is. It names secrets and holds no value.
    body=(--body "$(azc_group containerapp job show --name "$MIGRATE_JOB" --query properties.template.containers --output json |
      python3 "${_SCRIPT_DIR}/azure_config.py" execution "$@")") || return 1
  fi
  url="/subscriptions/${AZURE_SUBSCRIPTION_ID}/resourceGroups/${AZURE_RESOURCE_GROUP}/providers/Microsoft.App/jobs/${MIGRATE_JOB}/start?api-version=2025-07-01"
  execution="$(azc rest --method post --url "$url" "${body[@]}" --query name --output tsv)" || return 1
  if [[ -z "$execution" ]]; then
    echo "ERROR: Azure did not start the job ${MIGRATE_JOB}." >&2
    return 1
  fi
  echo "  Execution: ${execution}"
  # The platform ends the job at the timeout; the extra minutes are for starting it.
  deadline=$((SECONDS + (${AZURE_JOB_TIMEOUT_MINUTES:-60} + 10) * 60))
  while true; do
    status="$(azc_group containerapp job execution show --name "$MIGRATE_JOB" --job-execution-name "$execution" \
      --query properties.status --output tsv)" || status="unknown"
    case "$status" in
      Succeeded) return 0 ;;
      Failed | Stopped | Degraded) break ;;
    esac
    if ((SECONDS >= deadline)); then
      echo "ERROR: the job is still in state '${status}'. It was not stopped; check it before the next deploy." >&2
      return 1
    fi
    sleep "${AZURE_POLL_SECONDS:-5}"
  done
  echo "ERROR: the job ended with status ${status}." >&2
  echo "  Log: az containerapp job logs show --subscription ${AZURE_SUBSCRIPTION_ID} -g ${AZURE_RESOURCE_GROUP} -n ${MIGRATE_JOB} --container migrate --execution ${execution} --tail 300 --format text" >&2
  echo "  A few minutes later the log is only in the workspace ${SERVICE_NAME}-logs, table ContainerAppConsoleLogs_CL." >&2
  return 1
}
