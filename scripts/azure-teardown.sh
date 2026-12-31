#!/usr/bin/env bash
# Delete what azure-deploy.sh created: the resources with the tag generatorApp=<service>. Kept: the storage account with
# the attachments and the one with the audit-log copies (they have no tag), the custom role for the copies, the resource
# group, the database and a Redis that REDIS_URL names. DRY_RUN=true lists and deletes nothing.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=azure-env.sh
source "${SCRIPT_DIR}/azure-env.sh"

# In this order: an environment cannot go before the apps and jobs in it.
_TYPES=(Microsoft.App/containerApps Microsoft.App/jobs Microsoft.App/managedEnvironments Microsoft.ContainerRegistry/registries
  Microsoft.Cache/redisEnterprise Microsoft.KeyVault/vaults Microsoft.OperationalInsights/workspaces Microsoft.ManagedIdentity/userAssignedIdentities)
if [[ "$DRY_RUN" == "true" ]]; then
  echo "[DRY-RUN] Would delete, in ${AZURE_RESOURCE_GROUP}, the resources with the tag generatorApp=${SERVICE_NAME} of the types: ${_TYPES[*]}"
  exit 0
fi
azure_require_login
_IDS=()
for _type in "${_TYPES[@]}"; do
  _found="$(azc_group resource list --resource-type "$_type" --query "[?tags.generatorApp=='${SERVICE_NAME}'].id" --output tsv)"
  while IFS= read -r _id; do
    if [[ -n "$_id" ]]; then _IDS+=("$_id"); fi
  done <<<"$_found"
done
if [[ ${#_IDS[@]} -eq 0 ]]; then
  echo "Nothing to delete for '${SERVICE_NAME}' in ${AZURE_RESOURCE_GROUP}."
  exit 0
fi
echo "This deletes the app '${SERVICE_NAME}' in subscription ${AZURE_SUBSCRIPTION_ID}, ${AZURE_RESOURCE_GROUP}, with its images, secrets, logs and Azure Managed Redis, if there is one:"
printf '  %s\n' "${_IDS[@]##*/providers/}"
echo "The key vaults are purged too (they cannot be recovered), because their names are needed for a new deployment."
echo "Kept: the storage accounts with the attachments and the audit-log copies, the resource group, the database and a Redis that REDIS_URL names."
read -rp "Enter the service name to confirm: " _confirm
if [[ "$_confirm" != "$SERVICE_NAME" ]]; then
  echo "Cancelled. Nothing was deleted."
  exit 1
fi
for _id in "${_IDS[@]}"; do
  echo "Deleting ${_id##*/providers/}..."
  azc resource delete --ids "$_id" --output none
  if [[ "$_id" == */Microsoft.KeyVault/vaults/* ]]; then
    azc keyvault purge --name "${_id##*/}" --output none
  fi
done
echo "Done. To delete the attachments too, delete the storage account st... in ${AZURE_RESOURCE_GROUP}."
echo "The account staudit..., if there is one, can be deleted only when its container is empty, so after every retention has ended."
echo "Its custom role 'Audit-log copy writer (staudit...)' stays too: see \"Audit-log copies\" in docs/knowledge/azure-deployment.md."
