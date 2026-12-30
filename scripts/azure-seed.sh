#!/usr/bin/env bash
# Run a seed (or another npm script) against the deployed database, in one execution of the migrate job.
# Same interface as gcp-seed.sh. Run it once after the first azure-deploy.sh; the default, db:seed-baseline, is idempotent.
#
#   ./scripts/azure-seed.sh
#   DRY_RUN=true ./scripts/azure-seed.sh
#   SEED_COMMAND=db:seed-demo SEED_ENV=SEED_DEMO_DATA=true ./scripts/azure-seed.sh
#   SEED_COMMAND="db:grant-all-permissions -- --force" ./scripts/azure-seed.sh
#
# SEED_COMMAND  npm script, split at spaces; quotes are not interpreted. Arguments for the script follow `--`.
# SEED_ENV      KEY=VALUE[,KEY=VALUE...] for this execution. Not for secrets: Azure records the values.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=azure-env.sh
source "${SCRIPT_DIR}/azure-env.sh"

read -r -a _WORDS <<<"${SEED_COMMAND:-db:seed-baseline}"
if [[ ${#_WORDS[@]} -eq 0 ]]; then
  echo "ERROR: SEED_COMMAND is blank." >&2
  exit 1
fi
azure_require_login
echo "=== npm run ${_WORDS[*]} (${SERVICE_NAME}, ${AZURE_RESOURCE_GROUP}) ==="
azure_run_migrate_job "${SEED_ENV:-}" npm run "${_WORDS[@]}"
if [[ "$DRY_RUN" == "true" ]]; then echo "  Nothing was run."; else echo "  OK"; fi
