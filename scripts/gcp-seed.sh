#!/usr/bin/env bash
# Run a seed (or another npm script) against the deployed database, in one
# execution of the existing app-migrate Cloud Run Job.
#
# The Job is reused because its builder-stage image already carries tsx, the
# scripts and the DATABASE_URL / DIRECT_URL wiring. The command is overridden
# for this single execution (`gcloud run jobs execute --args`); the Job itself
# keeps its normal command, `npx prisma migrate deploy`.
#
# Prerequisite: gcp-deploy.sh has run at least once (it creates the app-migrate
# Job with its database and SEED_ADMIN_* secrets attached). The Job runs the
# image of the last deploy, so a script added since then needs a deploy first.
#
# The default, db:seed-baseline, seeds (idempotent): pg_trgm extension, default
# tenant (id/slug=default), the admin user. The admin's login is
# SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD from .env.production.local, as
# registered by gcp-setup.sh. Required once before signup works, otherwise
# signup fails with a user_tenant_id_fkey FK violation.
#
# Usage:
#   ./scripts/gcp-seed.sh              # db:seed-baseline
#   DRY_RUN=true ./scripts/gcp-seed.sh # echo the gcloud command, no changes
#   SEED_COMMAND=db:seed-demo SEED_ENV=SEED_DEMO_DATA=true ./scripts/gcp-seed.sh
#   SEED_COMMAND="db:grant-all-permissions -- --force" ./scripts/gcp-seed.sh
#
# SEED_COMMAND  npm script to run instead of db:seed-baseline, as in
#               vercel-seed.sh. Arguments for the script follow `--`. The value
#               is split at spaces; quotes are not interpreted.
# SEED_ENV      Variables for the script, as KEY=VALUE[,KEY=VALUE...] (the
#               format of `gcloud --update-env-vars`). Set only for this
#               execution. Not for secrets: the values are printed and stored in
#               the execution's configuration.
# DRY_RUN       This wrapper's own switch; it is not passed to the script. To
#               preview what db:grant-all-permissions would do, use
#               SEED_ENV=DRY_RUN=true.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/gcp-env.sh"

DRY_RUN=${DRY_RUN:-false}
SEED_COMMAND="${SEED_COMMAND:-db:seed-baseline}"
SEED_ENV="${SEED_ENV:-}"
run() {
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] $*"
  else
    "$@"
  fi
}

JOB=app-migrate

read -r -a _SEED_WORDS <<<"$SEED_COMMAND"
if [[ ${#_SEED_WORDS[@]} -eq 0 ]]; then
  echo "ERROR: SEED_COMMAND is blank." >&2
  exit 1
fi

# The Job's command is `npx` and one execution can override only its arguments,
# so the npm script runs through `npx --call "<shell command>"`. Each word is
# quoted for that shell. npm_config_call is unset because npm exports --call to
# child processes, where it would break a script that itself calls npx.
_CALL="unset npm_config_call; npm run"
for _word in "${_SEED_WORDS[@]}"; do
  _CALL+=" $(printf '%q' "$_word")"
done
# --args is comma-separated; ^@@^ makes "@@" the separator so a comma in an
# argument survives (see `gcloud topic escaping`).
_EXECUTE_FLAGS=(--region="${REGION}" --wait --args="^@@^--call@@${_CALL}")
if [[ -n "$SEED_ENV" ]]; then
  _EXECUTE_FLAGS+=(--update-env-vars="$SEED_ENV")
fi

# Guard: the Job must already exist (created by gcp-deploy.sh). Skipped in DRY_RUN
# so the plan can be previewed without credentials.
if [[ "$DRY_RUN" != "true" ]] && ! gcloud run jobs describe "$JOB" --region="${REGION}" &>/dev/null; then
  echo "ERROR: Cloud Run Job '${JOB}' not found in ${REGION}." >&2
  echo "  Run scripts/gcp-deploy.sh first — it creates the Job and its DB wiring." >&2
  exit 1
fi

echo "=== Database seeding via the ${JOB} Job ==="
echo "  REGION : ${REGION}"
echo "  COMMAND: npm run ${SEED_COMMAND}"
echo "  ENV    : ${SEED_ENV:-(none)}"
echo ""

run gcloud run jobs execute "$JOB" "${_EXECUTE_FLAGS[@]}"
if [[ "$DRY_RUN" == "true" ]]; then
  echo "  Nothing was run."
else
  echo "  OK: 'npm run ${SEED_COMMAND}' complete."
  echo "  Logs: gcloud run jobs logs read ${JOB} --region=${REGION} --limit=50"
fi
