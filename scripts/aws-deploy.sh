#!/usr/bin/env bash
# Deploy the app to AWS (ECS Express Mode) with CloudFormation. The same command creates and updates everything.
#
#   ./scripts/aws-deploy.sh                # deploy
#   DRY_RUN=true ./scripts/aws-deploy.sh   # print the commands; no call to AWS or Docker, nothing is changed
#
# Three stacks, because the order matters: <service>-foundation (registry, bucket, secrets, roles), <service>-migrate
# (runs the migrations on the new image) and <service>-service (the app), which is updated only after the migration
# succeeded. Settings come from .env.production.local (.env.aws.production.local.example describes them).
# See docs/knowledge/aws-deployment.md.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=aws-env.sh
source "${SCRIPT_DIR}/aws-env.sh"
# shellcheck source=db-provider-env.sh
source "${SCRIPT_DIR}/db-provider-env.sh"
# shellcheck source=db-app-role.sh
source "${SCRIPT_DIR}/db-app-role.sh"

: "${SEED_ADMIN_EMAIL:?SEED_ADMIN_EMAIL is required — the first administrator login, used by aws-seed.sh}"
: "${SEED_ADMIN_PASSWORD:?SEED_ADMIN_PASSWORD is required — the first administrator login, used by aws-seed.sh}"
if [[ -n "${AWS_APP_URL:-}" && "$AWS_APP_URL" != https://* ]]; then
  echo "ERROR: AWS_APP_URL must start with https://." >&2
  exit 1
fi
# The app refuses a plain connection on AWS (lib/transport-security.ts); say so before anything is deployed.
for _var in DATABASE_URL DIRECT_URL; do
  if [[ ! "${!_var}" =~ [?\&]sslmode=(require|verify-ca|verify-full)(\&|$) ]]; then
    echo "ERROR: ${_var} must use TLS: add sslmode=require (or verify-full) to the connection string." >&2
    exit 1
  fi
done
if [[ ! -f "${PROJECT_ROOT}/Dockerfile" ]]; then
  echo "ERROR: no Dockerfile. Set x-cloud (provider: aws) in code_generator/json_schema.yaml and run npm run generate-code." >&2
  exit 1
fi
_db_region="$(sed -nE 's/^.*\.([a-z]+-[a-z]+-[0-9])\.aws\.neon\.tech$/\1/p' <<<"$(_db_host "$DATABASE_URL")")"
if [[ -n "$_db_region" && "$_db_region" != "$AWS_REGION" ]]; then
  echo "WARNING: the database is in ${_db_region} but AWS_REGION is ${AWS_REGION}; every query crosses regions." >&2
fi
aws_require_account docker

# Everything temporary may hold secret values: owner-only, removed on exit.
umask 077
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# deploy_stack NAME TEMPLATE KEY=VALUE...
deploy_stack() {
  run aws cloudformation deploy --stack-name "$1" --template-file "$2" --capabilities CAPABILITY_IAM \
    --no-fail-on-empty-changeset --parameter-overrides "${@:3}"
}

# put_secret ARN NAME...: store the variables as one JSON secret. Values go through a file, never a command line.
put_secret() {
  local arn="$1"
  shift
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] aws secretsmanager put-secret-value --secret-id ${arn} (names: $*)"
    return 0
  fi
  export "${@?}"
  python3 "${SCRIPT_DIR}/aws_config.py" secret "$@" >"${TMP}/secret.json"
  aws secretsmanager put-secret-value --secret-id "$arn" --secret-string "file://${TMP}/secret.json" >/dev/null
  rm -f "${TMP}/secret.json"
}

# ECS needs its service-linked role before the first cluster, and AWS creates the role only on first use of ECS, too late
# for that same request (Issue #1568). Not in the template: creating a role that exists already would fail the stack.
ensure_ecs_service_role() {
  local out create=(aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com)
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "  Only when the role AWSServiceRoleForECS does not exist yet:"
    run "${create[@]}"
    return 0
  fi
  if out="$(aws iam get-role --role-name AWSServiceRoleForECS --query Role.Arn --output text 2>&1)"; then
    return 0
  fi
  if [[ "$out" != *NoSuchEntity* ]]; then
    # For example no iam:GetRole. The role usually exists, so go on.
    echo "WARNING: could not check the role AWSServiceRoleForECS: ${out}" >&2
    return 0
  fi
  echo "  First use of ECS in this account: creating its service-linked role..."
  "${create[@]}" >/dev/null
  # IAM reports the role at once, but ECS can assume it only some seconds later, and nothing tells when.
  sleep "${AWS_IAM_WAIT_SECONDS:-60}"
}

# Docker configuration that keeps the registry password in $TMP. Docker Desktop's store on WSL (Windows Credential
# Manager) refuses a password as long as ECR's (Issue #1569). Only login and push use it; builds keep the user's plugins
# and logins. The user's Docker context (which daemon to talk to) still applies. The empty entry for the registry keeps
# Docker from choosing a credential helper it finds on PATH.
ecr_docker_config() {
  local source="${DOCKER_CONFIG:-${HOME}/.docker}"
  mkdir -p "${TMP}/docker"
  if [[ -d "${source}/contexts" ]]; then ln -s "$(cd "${source}/contexts" && pwd)" "${TMP}/docker/contexts"; fi
  python3 - "${source}/config.json" "$1" >"${TMP}/docker/config.json" <<'PY'
import json, os, sys
source, registry = sys.argv[1:]
config = {"auths": {registry: {}}}
if os.path.exists(source):
    with open(source, encoding="utf-8") as f:
        context = json.load(f).get("currentContext")
    if context:
        config["currentContext"] = context
print(json.dumps(config))
PY
}

# Generated once and kept: a new value signs every user out and makes encrypted columns unreadable.
if [[ -z "${AUTH_SECRET:-}" ]]; then
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] AUTH_SECRET is not set: would generate one and save it to .env.production.local"
  else
    _env_file_set AUTH_SECRET "$(openssl rand -base64 32)"
    echo "AUTH_SECRET generated and saved to .env.production.local. Keep it."
  fi
fi

echo "=== AWS deploy: ${SERVICE_NAME} to account ${AWS_ACCOUNT_ID}, ${AWS_REGION} (database: ${DATABASE_PROVIDER}) ==="

# ── Step 1: Foundation ───────────────────────────────────────────────────────
echo "=== Step 1: ${FOUNDATION_STACK} ==="
aws_resolve_network
ensure_ecs_service_role
deploy_stack "$FOUNDATION_STACK" "${SCRIPT_DIR}/aws/foundation.yaml" "ServiceName=${SERVICE_NAME}" "VpcId=${VPC_ID}" \
  "AuditLogBucket=${AUDIT_LOG_S3_BUCKET:-}" "LogRetentionDays=${AWS_LOG_RETENTION_DAYS:-90}"
REPOSITORY="$(stack_output "$FOUNDATION_STACK" RepositoryUri)"

# ── Step 2: Images ───────────────────────────────────────────────────────────
# The service runs the slim last stage. The jobs need the Prisma CLI and tsx, which only the builder stage has.
echo "=== Step 2: images ==="
_TAG="$(date +%Y%m%d-%H%M%S)"
SERVICE_IMAGE="${REPOSITORY}:service-${_TAG}"
JOB_IMAGE="${REPOSITORY}:jobs-${_TAG}"
if [[ "$DRY_RUN" == "true" ]]; then
  echo "[DRY-RUN] aws ecr get-login-password | docker login --username AWS --password-stdin ${REPOSITORY%%/*}"
else
  ecr_docker_config "${REPOSITORY%%/*}"
  aws ecr get-login-password | DOCKER_CONFIG="${TMP}/docker" docker login --username AWS --password-stdin "${REPOSITORY%%/*}"
fi
# Branding (lib/site-config.ts) is inlined by `next build`, so it goes to the image build, not to the service.
_BRANDING_BUILD_ARGS=()
for _var in NEXT_PUBLIC_APP_TITLE NEXT_PUBLIC_APP_HEADER_TITLE NEXT_PUBLIC_APP_COPYRIGHT \
  NEXT_PUBLIC_APP_ICON NEXT_PUBLIC_APP_HEADER_ICON; do
  _BRANDING_BUILD_ARGS+=(--build-arg "${_var}=${!_var:-}")
done
# The tasks run on x86-64; without --platform an Apple silicon machine would build ARM images that cannot start.
_BUILD=(docker build --platform linux/amd64 -f "${PROJECT_ROOT}/Dockerfile" "${_BRANDING_BUILD_ARGS[@]}")
run "${_BUILD[@]}" --target builder -t "$JOB_IMAGE" "$PROJECT_ROOT"
run "${_BUILD[@]}" -t "$SERVICE_IMAGE" "$PROJECT_ROOT"
run env "DOCKER_CONFIG=${TMP}/docker" docker push "$JOB_IMAGE"
run env "DOCKER_CONFIG=${TMP}/docker" docker push "$SERVICE_IMAGE"

# ── Step 3: Migrate the database, before any new code runs ───────────────────
# Write expand-then-contract migrations: the running version keeps serving on the new schema until step 4 is through.
echo "=== Step 3: database migration ==="
APP_ROLE_IN_USE=false
JOB_VARS=(DATABASE_URL DIRECT_URL SEED_ADMIN_EMAIL SEED_ADMIN_PASSWORD)
if [[ "$DATABASE_PROVIDER" == "prisma-postgres" ]]; then
  echo "  Prisma Postgres has no custom roles, so the app connects as the owner (docs/knowledge/prisma-postgres.md)."
else
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] Would make sure DATABASE_URL_APP in .env.production.local holds the connection string of ${APP_DB_ROLE} (value not shown)"
  else
    _app_role_ensure_url DATABASE_URL_APP "$DATABASE_URL"
  fi
  JOB_VARS+=(DATABASE_URL_APP)
  [[ "${AWS_USE_APP_ROLE:-true}" == "false" ]] || APP_ROLE_IN_USE=true
fi
for _var in AUDIT_LOG_AUTO_APPLY AUDIT_LOG_APP_ROLE; do
  if [[ -n "${!_var:-}" ]]; then JOB_VARS+=("$_var"); fi
done
put_secret "$(stack_output "$FOUNDATION_STACK" JobSecretArn)" "${JOB_VARS[@]}"
python3 "${SCRIPT_DIR}/aws_config.py" render "${SCRIPT_DIR}/aws/migrate.yaml" "${JOB_VARS[@]}" >"${TMP}/migrate.yaml"
deploy_stack "$MIGRATE_STACK" "${TMP}/migrate.yaml" "ServiceName=${SERVICE_NAME}" "FoundationStack=${FOUNDATION_STACK}" \
  "Image=${JOB_IMAGE}" "AppRoleInUse=${APP_ROLE_IN_USE}"
if ! aws_run_migrate_task '{}'; then
  echo "ERROR: the migration did not succeed, so the service was not updated." >&2
  exit 1
fi

# ── Step 4: Service ──────────────────────────────────────────────────────────
echo "=== Step 4: ${SERVICE_STACK} ==="
# Variables the app reads at run time, passed on when set. AWS_APP_VARIABLES names further ones (space-separated).
APP_VARS=(DATABASE_URL AUTH_SECRET)
if [[ -n "${AUDIT_LOG_S3_BUCKET:-}" ]]; then export AUDIT_LOG_S3_REGION="${AUDIT_LOG_S3_REGION:-$AWS_REGION}"; fi
read -r -a _EXTRA <<<"${AWS_APP_VARIABLES:-}"
for _var in REDIS_URL GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET SMTP_URL MAIL_FROM CRON_SECRET \
  STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET AUTH_SECRET_PREVIOUS AUTH_ALLOWED_HOSTS AUTH_ALLOWED_DOMAINS \
  REGISTRATION_ALLOWED_DOMAINS MFA_REQUIRED_ROLES PASSWORD_BREACH_CHECK TRUSTED_PROXY_HOPS PRISMA_POOL_MAX STATEMENT_TIMEOUT_MS \
  AUDIT_LOG_S3_BUCKET AUDIT_LOG_S3_REGION AUDIT_LOG_S3_RETENTION_DAYS AUDIT_LOG_S3_EXPECTED_BUCKET_OWNER; do
  if [[ -n "${!_var:-}" ]]; then APP_VARS+=("$_var"); fi
done
for _var in "${_EXTRA[@]}"; do
  case "$_var" in
    NODE_ENV | PORT | HOSTNAME | DEPLOY_PLATFORM | AUTH_URL | AUTH_TRUST_HOST | ATTACHMENT_* | DIRECT_URL | DATABASE_URL_APP | AWS_* | SEED_ADMIN_*)
      echo "ERROR: AWS_APP_VARIABLES must not name ${_var}: the deployment sets it, or the app must not have it." >&2
      exit 1 ;;
  esac
  if [[ ! "$_var" =~ ^[A-Z][A-Z0-9_]*$ || -z "${!_var:-}" ]]; then
    echo "ERROR: AWS_APP_VARIABLES names ${_var}, which is not set in .env.production.local." >&2
    exit 1
  fi
  export "${_var?}"
  APP_VARS+=("$_var")
done
echo "  Variables of the app: ${APP_VARS[*]}"
if [[ -z "${REDIS_URL:-}" ]]; then
  echo "WARNING: REDIS_URL is not set, so every container counts rate limits on its own." >&2
fi
(
  # Only the app's secret gets the restricted role; everything else here uses the owner.
  if [[ "$APP_ROLE_IN_USE" == "true" ]]; then export DATABASE_URL="${DATABASE_URL_APP:-}"; fi
  put_secret "$(stack_output "$FOUNDATION_STACK" AppSecretArn)" "${APP_VARS[@]}"
)
python3 "${SCRIPT_DIR}/aws_config.py" render "${SCRIPT_DIR}/aws/service.yaml" "${APP_VARS[@]}" >"${TMP}/service.yaml"

service_url() {
  local endpoint
  endpoint="$(stack_output "$SERVICE_STACK" Endpoint)"
  [[ -z "$endpoint" ]] || printf 'https://%s' "${endpoint#https://}"
}
deploy_service() {
  deploy_stack "$SERVICE_STACK" "${TMP}/service.yaml" "ServiceName=${SERVICE_NAME}" "FoundationStack=${FOUNDATION_STACK}" \
    "ServiceImage=${SERVICE_IMAGE}" "JobImage=${JOB_IMAGE}" "SubnetIds=${SUBNET_IDS}" "AppUrl=$1" \
    "Cpu=${AWS_TASK_CPU:-1024}" "Memory=${AWS_TASK_MEMORY:-2048}" \
    "MinTasks=${AWS_MIN_TASKS:-1}" "MaxTasks=${AWS_MAX_TASKS:-10}" \
    "TaskSchedule=${AWS_TASK_SCHEDULE:-}" "TaskTimeZone=${AWS_TASK_TIME_ZONE:-Asia/Tokyo}" \
    "JobAssignPublicIp=${AWS_ASSIGN_PUBLIC_IP:-ENABLED}"
}
APP_URL="${AWS_APP_URL:-$(service_url)}"
deploy_service "$APP_URL"
if [[ -z "$APP_URL" ]]; then
  # The address exists only now. Auth.js needs it as AUTH_URL, so the first deployment updates the service once more.
  APP_URL="$(service_url)"
  [[ -n "$APP_URL" ]] || { echo "ERROR: ${SERVICE_STACK} has no Endpoint output." >&2; exit 1; }
  echo "  First deployment: setting AUTH_URL to ${APP_URL}..."
  deploy_service "$APP_URL"
fi

echo ""
if [[ "$DRY_RUN" == "true" ]]; then
  echo "=== Dry run complete: nothing was built, migrated or deployed ==="
else
  echo "=== Deploy complete ==="
  echo "  Login page: ${APP_URL}/en/login  (or /ja/login)"
  echo "  First deployment: run scripts/aws-seed.sh once to create the administrator."
fi
