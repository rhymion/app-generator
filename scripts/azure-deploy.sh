#!/usr/bin/env bash
# Deploy the app to Azure Container Apps with Bicep. The same command creates and updates everything.
#
#   ./scripts/azure-deploy.sh                # deploy
#   DRY_RUN=true ./scripts/azure-deploy.sh   # print the commands; no call to Azure or Docker, nothing is changed
#
# Three deployments into one resource group, because the order matters: foundation.bicep (registry, storage, key vaults,
# Redis, environment, identities), migrate.bicep (runs the migrations on the new image) and service.bicep (the app), which is
# deployed only after the migration succeeded. Settings come from .env.production.local
# (.env.azure.production.local.example describes them). See docs/knowledge/azure-deployment.md.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=azure-env.sh
source "${SCRIPT_DIR}/azure-env.sh"
# shellcheck source=db-provider-env.sh
source "${SCRIPT_DIR}/db-provider-env.sh"
# shellcheck source=db-app-role.sh
source "${SCRIPT_DIR}/db-app-role.sh"
# shellcheck source=container-deploy-common.sh
source "${SCRIPT_DIR}/container-deploy-common.sh"

container_check_settings AZURE_APP_URL
if [[ -n "${AZURE_TASK_SCHEDULE:-}" && "$(wc -w <<<"$AZURE_TASK_SCHEDULE")" -ne 5 ]]; then
  echo "ERROR: AZURE_TASK_SCHEDULE must be a cron expression with five fields, in UTC (found '${AZURE_TASK_SCHEDULE}')." >&2
  exit 1
fi
# Copies of the audit log (x-generator.audit-log-storage): created only when the number of days is set.
if [[ -n "${AUDIT_LOG_AZURE_RETENTION_DAYS:-}" ]] &&
  [[ ! "$AUDIT_LOG_AZURE_RETENTION_DAYS" =~ ^[1-9][0-9]{0,3}$ || "$AUDIT_LOG_AZURE_RETENTION_DAYS" -gt 3650 ]]; then
  echo "ERROR: AUDIT_LOG_AZURE_RETENTION_DAYS must be a whole number of days from 1 to 3650 (found '${AUDIT_LOG_AZURE_RETENTION_DAYS}')." >&2
  exit 1
fi
if [[ ! "${AUDIT_LOG_AZURE_RETENTION_MODE:-unlocked}" =~ ^(unlocked|locked)$ ]]; then
  echo "ERROR: AUDIT_LOG_AZURE_RETENTION_MODE must be unlocked or locked (found '${AUDIT_LOG_AZURE_RETENTION_MODE}')." >&2
  exit 1
fi
azure_require_login docker openssl
azure_require_bicep

# Everything temporary may hold secret values: owner-only, removed on exit.
umask 077
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# deploy TEMPLATE PARAMETER...: parameters as in azure_config.py. Values go through a file, never a command line.
deploy() {
  local template="$1" foundation="${TMP}/foundation.json"
  shift
  [[ "$template" != foundation ]] || foundation=-
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] az deployment group create --resource-group ${AZURE_RESOURCE_GROUP} --name ${SERVICE_NAME}-${template} --template-file scripts/azure/${template}.bicep (parameters: $*)"
    return 0
  fi
  python3 "${SCRIPT_DIR}/azure_config.py" parameters "$foundation" "serviceName=${SERVICE_NAME}" \
    "location=${AZURE_LOCATION}" "$@" >"${TMP}/parameters.json"
  azc_group deployment group create --name "${SERVICE_NAME}-${template}" --output none \
    --template-file "${SCRIPT_DIR}/azure/${template}.bicep" --parameters "@${TMP}/parameters.json"
  rm -f "${TMP}/parameters.json"
}

container_ensure_auth_secret

echo "=== Azure deploy: ${SERVICE_NAME} to ${AZURE_RESOURCE_GROUP}, ${AZURE_LOCATION} (database: ${DATABASE_PROVIDER}) ==="

# ── Step 1: Foundation ───────────────────────────────────────────────────────
echo "=== Step 1: foundation ==="
# Redis for the rate limits: Azure Managed Redis, unless REDIS_URL names another one.
_MANAGED_REDIS=false
_REDIS_PROVIDER=()
if [[ -z "${REDIS_URL:-}" ]]; then
  _MANAGED_REDIS=true
  _REDIS_PROVIDER=(Microsoft.Cache)
  echo "  REDIS_URL is not set: the deployment includes a small Azure Managed Redis (the first time takes about 10 minutes)."
fi
# A subscription can use a service only after its resource provider was registered, once.
for _provider in Microsoft.App Microsoft.OperationalInsights Microsoft.ContainerRegistry Microsoft.KeyVault \
  Microsoft.ManagedIdentity Microsoft.Storage "${_REDIS_PROVIDER[@]}"; do
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] az provider register --namespace ${_provider} --wait (only when it is not registered yet)"
  elif [[ "$(azc provider show --namespace "$_provider" --query registrationState --output tsv)" != "Registered" ]]; then
    echo "  First use of ${_provider} in this subscription: registering it (takes some minutes)..."
    azc provider register --namespace "$_provider" --wait
  fi
done
if [[ "$DRY_RUN" == "true" || "$(azc group exists --name "$AZURE_RESOURCE_GROUP")" != "true" ]]; then
  run az group create --name "$AZURE_RESOURCE_GROUP" --location "$AZURE_LOCATION" --output none --subscription "$AZURE_SUBSCRIPTION_ID"
fi
_AUDIT_LOG=false
[[ -z "${AUDIT_LOG_AZURE_RETENTION_DAYS:-}" ]] || _AUDIT_LOG=true
deploy foundation "logRetentionDays:=${AZURE_LOG_RETENTION_DAYS:-90}" "auditLog:=${_AUDIT_LOG}" "managedRedis:=${_MANAGED_REDIS}"
if [[ "$DRY_RUN" == "true" ]]; then
  REGISTRY="<REGISTRY>" REGISTRY_NAME="<REGISTRY>"
else
  azc_group deployment group show --name "${SERVICE_NAME}-foundation" --query properties.outputs --output json >"${TMP}/foundation.json"
  REGISTRY="$(foundation_output registryServer)"
  REGISTRY_NAME="$(foundation_output registryName)"
fi

# ── Step 2: Images ───────────────────────────────────────────────────────────
echo "=== Step 2: images ==="
_TAG="$(date +%Y%m%d-%H%M%S)"
SERVICE_IMAGE="${REGISTRY}/${SERVICE_NAME}:service-${_TAG}"
JOB_IMAGE="${REGISTRY}/${SERVICE_NAME}:jobs-${_TAG}"
# The user name that goes with a token from `az acr login --expose-token`.
_TOKEN_USER=00000000-0000-0000-0000-000000000000
if [[ "$DRY_RUN" == "true" ]]; then
  echo "[DRY-RUN] az acr login --expose-token --name ${REGISTRY_NAME} | docker login --username ${_TOKEN_USER} --password-stdin ${REGISTRY}"
else
  registry_docker_config "$REGISTRY"
  azc acr login --expose-token --name "$REGISTRY_NAME" --query accessToken --output tsv |
    DOCKER_CONFIG="${TMP}/docker" docker login --username "$_TOKEN_USER" --password-stdin "$REGISTRY"
fi
build_and_push_images "$SERVICE_IMAGE" "$JOB_IMAGE"

# ── Step 3: Migrate the database, before any new code runs ───────────────────
# Write expand-then-contract migrations: the running version keeps serving on the new schema until step 4 is through.
echo "=== Step 3: database migration ==="
_TIMEOUT_SECONDS=$((${AZURE_JOB_TIMEOUT_MINUTES:-60} * 60))
container_job_variables "${AZURE_USE_APP_ROLE:-true}"
[[ "$DRY_RUN" == "true" ]] || export "${JOB_VARS[@]?}"
deploy migrate "image=${JOB_IMAGE}" "appRoleInUse:=${APP_ROLE_IN_USE}" "timeoutSeconds:=${_TIMEOUT_SECONDS}" --secrets "${JOB_VARS[@]}"
if ! azure_run_migrate_job ''; then
  echo "ERROR: the migration did not succeed, so the app was not updated." >&2
  exit 1
fi

# ── Step 4: Service ──────────────────────────────────────────────────────────
echo "=== Step 4: service ==="
if [[ "$_MANAGED_REDIS" == "true" ]]; then
  if [[ "$DRY_RUN" == "true" ]]; then
    REDIS_URL="rediss://<HOST>"
  else
    # The key is base64, whose characters + / = need escaping in a URL.
    _redis_key="$(azc rest --method post --query primaryKey --output tsv \
      --url "$(foundation_output redisId)/databases/default/listKeys?api-version=2025-04-01" |
      python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(), safe=""))')"
    if [[ -z "$_redis_key" ]]; then
      echo "ERROR: could not read the access key of Azure Managed Redis." >&2
      exit 1
    fi
    REDIS_URL="rediss://:${_redis_key}@$(foundation_output redisHost):10000"
  fi
fi
# Variables the app reads at run time, passed on when set. AZURE_APP_VARIABLES names further ones (space-separated).
container_app_variables AZURE_APP_VARIABLES
# Domains are bound in the portal or with the CLI. The template states the whole app, so it must repeat them.
_DOMAINS='[]'
if [[ "$DRY_RUN" != "true" && -n "$(resource_id Microsoft.App/containerApps "$SERVICE_NAME")" ]]; then
  _DOMAINS="$(azc_group containerapp show --name "$SERVICE_NAME" --query 'properties.configuration.ingress.customDomains || `[]`' --output json)"
fi
(
  # Only the app gets the restricted role; everything else here uses the owner.
  if [[ "$APP_ROLE_IN_USE" == "true" ]]; then DATABASE_URL="${DATABASE_URL_APP:-}"; fi
  [[ "$DRY_RUN" == "true" ]] || export "${APP_VARS[@]?}"
  deploy service "serviceImage=${SERVICE_IMAGE}" "jobImage=${JOB_IMAGE}" "appUrl=${AZURE_APP_URL:-}" "customDomains:=${_DOMAINS}" \
    "cpu=${AZURE_CPU:-1.0}" "memory=${AZURE_MEMORY:-2Gi}" \
    "minReplicas:=${AZURE_MIN_REPLICAS:-0}" "maxReplicas:=${AZURE_MAX_REPLICAS:-10}" \
    "taskSchedule=${AZURE_TASK_SCHEDULE:-}" "taskTimeoutSeconds:=${_TIMEOUT_SECONDS}" \
    "auditLogRetentionDays:=${AUDIT_LOG_AZURE_RETENTION_DAYS:-0}" "auditLogRetentionMode=${AUDIT_LOG_AZURE_RETENTION_MODE:-unlocked}" \
    --secrets "${APP_VARS[@]}"
)
if [[ "$DRY_RUN" == "true" ]]; then
  echo ""
  echo "=== Dry run complete: nothing was built, migrated or deployed ==="
  exit 0
fi
# A deployment never deletes what its template no longer contains.
if [[ -z "${AZURE_TASK_SCHEDULE:-}" && -n "$(resource_id Microsoft.App/jobs "$TASKS_JOB")" ]]; then
  echo "  AZURE_TASK_SCHEDULE is blank: deleting the job ${TASKS_JOB}..."
  azc_group containerapp job delete --name "$TASKS_JOB" --yes --output none
fi

# The deployment ends before the new revision serves. Until that is ready, and if it never is, the old one goes on.
echo "  Waiting for the new revision..."
_deadline=$((SECONDS + ${AZURE_READY_TIMEOUT_MINUTES:-10} * 60))
while [[ "$(azc_group containerapp show --name "$SERVICE_NAME" --output tsv \
  --query 'properties.latestReadyRevisionName == properties.latestRevisionName')" != "true" ]]; do
  if ((SECONDS >= _deadline)); then
    echo "ERROR: the new revision did not become ready, so the previous one, if any, still serves." >&2
    echo "  Log: az containerapp logs show --subscription ${AZURE_SUBSCRIPTION_ID} -g ${AZURE_RESOURCE_GROUP} -n ${SERVICE_NAME} --tail 300 --format text" >&2
    echo "  Start-up problems of the platform (image, secrets): the same command with --type system" >&2
    exit 1
  fi
  sleep "${AZURE_POLL_SECONDS:-5}"
done
# Only now, because the old revision used it until here. It holds nothing but rate-limit counters.
if [[ "$_MANAGED_REDIS" == "false" ]]; then
  _redis_id="$(azc_group resource list --resource-type Microsoft.Cache/redisEnterprise --query "[?tags.generatorApp=='${SERVICE_NAME}'].id" --output tsv)"
  if [[ -n "$_redis_id" ]]; then
    echo "  REDIS_URL names another Redis: deleting ${_redis_id##*/providers/}..."
    azc resource delete --ids "$_redis_id" --output none
  fi
fi
APP_URL="$(azc_group deployment group show --name "${SERVICE_NAME}-service" --query properties.outputs.url.value --output tsv)"
echo ""
echo "=== Deploy complete ==="
echo "  Login page: ${APP_URL}/en/login  (or /ja/login)"
echo "  First deployment: run scripts/azure-seed.sh once to create the administrator."
