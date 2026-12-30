#!/usr/bin/env bash
# Read-only check of a deployed Azure app's security configuration, like gcp-verify.sh. Run it after each deployment.
# It never changes anything and never reads a secret's value; the output is PASS/FAIL per setting, without values.
# Settings (environment or .env.production.local, read, not sourced): AZURE_SUBSCRIPTION_ID, SERVICE_NAME,
# AZURE_RESOURCE_GROUP, AUDIT_LOG_AZURE_RETENTION_DAYS. Exit status: 0 all passed, 1 a check failed, 2 usage or setup error.
set -euo pipefail

_VERIFY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy-verify-common.sh
source "${_VERIFY_DIR}/deploy-verify-common.sh"

verify_require_cli az 'az login'
AZURE_SUBSCRIPTION_ID="$(verify_env_value AZURE_SUBSCRIPTION_ID)"
if [[ -z "$AZURE_SUBSCRIPTION_ID" ]]; then
  echo "ERROR: AZURE_SUBSCRIPTION_ID is not set." >&2
  exit 2
fi
SERVICE_NAME="$(verify_env_value SERVICE_NAME)"
SERVICE_NAME="${SERVICE_NAME:-app}"
GROUP="$(verify_env_value AZURE_RESOURCE_GROUP)"
GROUP="${GROUP:-${SERVICE_NAME}-rg}"
export AZURE_CORE_ONLY_SHOW_ERRORS=true

# read_value ARGUMENT...: one value from a read-only call; nothing when it cannot be read, which then fails the check.
read_value() {
  az "$@" --subscription "$AZURE_SUBSCRIPTION_ID" --output tsv 2>/dev/null || true
}
output_of() {
  read_value deployment group show -g "$GROUP" --name "${SERVICE_NAME}-foundation" --query "properties.outputs.$1.value"
}
# expect LABEL WANTED ACTUAL
expect() {
  if [[ -n "$3" && "$3" == "$2" ]]; then verify_pass "$1"; else verify_fail "$1" "not set as deployed, or not readable with the signed-in account"; fi
}

for name in foundation migrate service; do
  expect "deployment ${name}" Succeeded "$(read_value deployment group show -g "$GROUP" --name "${SERVICE_NAME}-${name}" --query properties.provisioningState)"
done

# check_storage LABEL ACCOUNT
check_storage() {
  expect "$1.no_anonymous_access" false "$(read_value storage account show -g "$GROUP" --name "${2:-none}" --query allowBlobPublicAccess)"
  expect "$1.no_account_key" false "$(read_value storage account show -g "$GROUP" --name "${2:-none}" --query allowSharedKeyAccess)"
  expect "$1.https_only" true "$(read_value storage account show -g "$GROUP" --name "${2:-none}" --query enableHttpsTrafficOnly)"
}
check_storage attachment_storage "$(output_of storageName)"
if [[ -n "$(verify_env_value AUDIT_LOG_AZURE_RETENTION_DAYS)" ]]; then
  audit="$(output_of auditStorageName)"
  check_storage audit_log_storage "$audit"
  expect audit_log_storage.versioning true "$(read_value storage account blob-service-properties show -g "$GROUP" --account-name "${audit:-none}" --query isVersioningEnabled)"
  expect audit_log_storage.retention_per_blob true "$(read_value storage container-rm show -g "$GROUP" --storage-account "${audit:-none}" --name audit-log --query immutableStorageWithVersioning.enabled)"
else
  verify_info "audit_log_storage not configured (AUDIT_LOG_AZURE_RETENTION_DAYS unset); skipped"
fi
expect registry.no_admin_user false "$(read_value acr show -g "$GROUP" --name "$(output_of registryName)" --query adminUserEnabled)"
expect app.https_only false "$(read_value containerapp show -g "$GROUP" --name "$SERVICE_NAME" --query properties.configuration.ingress.allowInsecure)"

for pair in appVaultName=auth-secret jobVaultName=direct-url; do
  vault="$(output_of "${pair%%=*}")"
  expect "${pair%%=*}.role_based_access" true "$(read_value keyvault show -g "$GROUP" --name "${vault:-none}" --query properties.enableRbacAuthorization)"
  # The management API returns names and never values.
  names="$(read_value rest --method get --query 'value[].name' \
    --url "/subscriptions/${AZURE_SUBSCRIPTION_ID}/resourceGroups/${GROUP}/providers/Microsoft.KeyVault/vaults/${vault:-none}/secrets?api-version=2023-07-01")"
  if grep -qx "${pair#*=}" <<<"$names"; then
    verify_pass "${pair%%=*} holds ${pair#*=}"
  else
    verify_fail "${pair%%=*}" "no secret ${pair#*=}, or not readable"
  fi
done

verify_finish
