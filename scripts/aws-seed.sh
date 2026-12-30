#!/usr/bin/env bash
# Run a seed (or another npm script) against the deployed database, in one execution of the migrate task.
# Same interface as gcp-seed.sh. Run it once after the first aws-deploy.sh; the default, db:seed-baseline, is idempotent.
#
#   ./scripts/aws-seed.sh
#   DRY_RUN=true ./scripts/aws-seed.sh
#   SEED_COMMAND=db:seed-demo SEED_ENV=SEED_DEMO_DATA=true ./scripts/aws-seed.sh
#   SEED_COMMAND="db:grant-all-permissions -- --force" ./scripts/aws-seed.sh
#
# SEED_COMMAND  npm script, split at spaces; quotes are not interpreted. Arguments for the script follow `--`.
# SEED_ENV      KEY=VALUE[,KEY=VALUE...] for this execution. Not for secrets: ECS records the values.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=aws-env.sh
source "${SCRIPT_DIR}/aws-env.sh"

read -r -a _WORDS <<<"${SEED_COMMAND:-db:seed-baseline}"
if [[ ${#_WORDS[@]} -eq 0 ]]; then
  echo "ERROR: SEED_COMMAND is blank." >&2
  exit 1
fi
_OVERRIDES="$(python3 "${SCRIPT_DIR}/aws_config.py" overrides migrate "${SEED_ENV:-}" npm run "${_WORDS[@]}")"
aws_require_account
aws_resolve_network
echo "=== npm run ${_WORDS[*]} (${SERVICE_NAME}, account ${AWS_ACCOUNT_ID}, ${AWS_REGION}) ==="
aws_run_migrate_task "$_OVERRIDES"
if [[ "$DRY_RUN" == "true" ]]; then echo "  Nothing was run."; else echo "  OK"; fi
