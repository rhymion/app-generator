#!/usr/bin/env bash
# Deploy the app to AWS (ECS Express Mode) with CloudFormation. The same command creates and updates everything.
#
#   ./scripts/aws-deploy.sh                # deploy
#   DRY_RUN=true ./scripts/aws-deploy.sh   # print the commands; no call to AWS or Docker, nothing is changed
#
# Three stacks, because the order matters: <service>-foundation (registry, bucket, secrets, Redis, roles), <service>-migrate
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
# shellcheck source=container-deploy-common.sh
source "${SCRIPT_DIR}/container-deploy-common.sh"

container_check_settings AWS_APP_URL
_db_region="$(sed -nE 's/^.*\.([a-z]+-[a-z]+-[0-9])\.aws\.neon\.tech$/\1/p' <<<"$(_db_host "$DATABASE_URL")")"
if [[ -n "$_db_region" && "$_db_region" != "$AWS_REGION" ]]; then
  echo "WARNING: the database is in ${_db_region} but AWS_REGION is ${AWS_REGION}; every query crosses regions." >&2
fi
aws_require_account docker openssl

# Everything temporary may hold secret values: owner-only, removed on exit.
umask 077
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# deploy_stack NAME TEMPLATE KEY=VALUE...
deploy_stack() {
  local last=""
  if [[ "$(stack_status "$1")" == "ROLLBACK_COMPLETE" ]]; then
    echo "ERROR: the first creation of the stack $1 failed in an earlier run, and AWS cannot update what is left of it." >&2
    print_stack_failures "$1" ""
    print_delete_commands "$1"
    return 1
  fi
  # The newest event before this attempt, so that a failure of an earlier one is not reported again.
  if [[ "$DRY_RUN" != "true" ]]; then
    last="$(aws cloudformation describe-stack-events --stack-name "$1" --no-paginate --query 'StackEvents[0].EventId' --output text 2>/dev/null)" || last=""
  fi
  run aws cloudformation deploy --stack-name "$1" --template-file "$2" --capabilities CAPABILITY_IAM \
    --no-fail-on-empty-changeset --parameter-overrides "${@:3}" && return 0
  print_stack_failures "$1" "$last"
  [[ "$(stack_status "$1")" != "ROLLBACK_COMPLETE" ]] || print_delete_commands "$1"
  return 1
}

# stack_status STACK: nothing when the stack does not exist or cannot be read; the deploy command then reports the error.
stack_status() {
  [[ "$DRY_RUN" != "true" ]] || return 0
  aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0].StackStatus' --output text 2>/dev/null || true
}

# Only printed: the user should see the cause first, and this script deletes nothing.
print_delete_commands() {
  echo "  Once the cause is fixed, delete the stack $1, which has to be created anew, and then deploy again:" >&2
  echo "    aws cloudformation delete-stack --stack-name $1 --region ${AWS_REGION}" >&2
  echo "    aws cloudformation wait stack-delete-complete --stack-name $1 --region ${AWS_REGION}" >&2
}

# print_stack_failures STACK LAST_EVENT: the resources that failed after that event, with AWS's reason. The CLI itself only
# says that the stack failed (Issue #1581). When no resource failed, the reason is on the stack's own rollback event
# (Issue #1591); otherwise that event only repeats the names of the failed resources.
print_stack_failures() {
  local events failed
  events="$(aws cloudformation describe-stack-events --stack-name "$1" --output text \
    --query 'StackEvents[].[EventId, LogicalResourceId, ResourceStatus, ResourceStatusReason]' 2>/dev/null)" || return 0
  # Newest first; printed oldest first, because the first failure is the cause. A cancelled resource is only a consequence.
  failed="$(awk -F'\t' -v last="$2" -v stack="$1" '
    last != "" && $1 == last { exit }
    $3 ~ /_FAILED$/ && tolower($4) !~ /cancelled/ { line[++n] = "  " $2 "  " $3 "  " $4 }
    $2 == stack && $3 ~ /^(UPDATE_)?ROLLBACK_IN_PROGRESS$/ && $4 != "" && $4 != "None" { rollback = "  " $2 "  " $3 "  " $4 }
    END { if (!n && rollback) print rollback; for (i = n; i > 0; i--) print line[i] }' <<<"$events")"
  [[ -n "$failed" ]] || return 0
  printf 'ERROR: what failed in the stack %s:\n%s\n' "$1" "$failed" >&2
  if [[ "$failed" == *"security token included in the request is invalid"* ]]; then
    echo "  The sign-in is probably too old for CloudFormation, although other calls still work. Sign in again, then deploy again:" >&2
    echo "    aws logout && aws login" >&2
  elif [[ "$failed" == *AccessDenied* || "$failed" == *"doesn't have permission"* ]]; then
    echo "  If you signed in hours ago, CloudFormation may no longer accept that sign-in. Sign in again, then deploy again:" >&2
    echo "    aws logout && aws login" >&2
    echo "  If it still fails, check the permissions of the role you are signed in with." >&2
  fi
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

# ensure_service_role ROLE SERVICE NAME: ECS needs its service-linked role before the first cluster, and AWS creates the
# role only on first use of the service, too late for that same request (Issue #1568). The same goes for ElastiCache.
# Not in the template: creating a role that exists already would fail the stack.
ensure_service_role() {
  local out create=(aws iam create-service-linked-role --aws-service-name "$2")
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "  Only when the role $1 does not exist yet:"
    run "${create[@]}"
    return 0
  fi
  if out="$(aws iam get-role --role-name "$1" --query Role.Arn --output text 2>&1)"; then
    return 0
  fi
  if [[ "$out" != *NoSuchEntity* ]]; then
    # For example no iam:GetRole. The role usually exists, so go on.
    echo "WARNING: could not check the role $1: ${out}" >&2
    return 0
  fi
  echo "  First use of $3 in this account: creating its service-linked role..."
  "${create[@]}" >/dev/null
  # IAM reports the role at once, but the service can assume it only some seconds later, and nothing tells when.
  sleep "${AWS_IAM_WAIT_SECONDS:-60}"
}

container_ensure_auth_secret

echo "=== AWS deploy: ${SERVICE_NAME} to account ${AWS_ACCOUNT_ID}, ${AWS_REGION} (database: ${DATABASE_PROVIDER}) ==="

# ── Step 1: Foundation ───────────────────────────────────────────────────────
echo "=== Step 1: ${FOUNDATION_STACK} ==="
aws_resolve_network
ensure_service_role AWSServiceRoleForECS ecs.amazonaws.com ECS
# Redis for the rate limits: ElastiCache, unless REDIS_URL names another one. Without the cache in the template's
# parameters CloudFormation deletes it, so a service that moves to another Redis counts per container until step 4.
MANAGED_REDIS=false
if [[ -z "${REDIS_URL:-}" ]]; then
  MANAGED_REDIS=true
  ensure_service_role AWSServiceRoleForElastiCache elasticache.amazonaws.com ElastiCache
  echo "  REDIS_URL is not set: the stack includes a small ElastiCache cache (the first time takes about 10 minutes)."
fi
deploy_stack "$FOUNDATION_STACK" "${SCRIPT_DIR}/aws/foundation.yaml" "ServiceName=${SERVICE_NAME}" "VpcId=${VPC_ID}" \
  "AuditLogBucket=${AUDIT_LOG_S3_BUCKET:-}" "LogRetentionDays=${AWS_LOG_RETENTION_DAYS:-90}" \
  "ManagedRedis=${MANAGED_REDIS}" "VpcCidr=${VPC_CIDR}" "SubnetIds=${SUBNET_IDS}"
REPOSITORY="$(stack_output "$FOUNDATION_STACK" RepositoryUri)"

# ── Step 2: Images ───────────────────────────────────────────────────────────
echo "=== Step 2: images ==="
_TAG="$(date +%Y%m%d-%H%M%S)"
SERVICE_IMAGE="${REPOSITORY}:service-${_TAG}"
JOB_IMAGE="${REPOSITORY}:jobs-${_TAG}"
if [[ "$DRY_RUN" == "true" ]]; then
  echo "[DRY-RUN] aws ecr get-login-password | docker login --username AWS --password-stdin ${REPOSITORY%%/*}"
else
  registry_docker_config "${REPOSITORY%%/*}"
  aws ecr get-login-password | DOCKER_CONFIG="${TMP}/docker" docker login --username AWS --password-stdin "${REPOSITORY%%/*}"
fi
build_and_push_images "$SERVICE_IMAGE" "$JOB_IMAGE"

# ── Step 3: Migrate the database, before any new code runs ───────────────────
# Write expand-then-contract migrations: the running version keeps serving on the new schema until step 4 is through.
echo "=== Step 3: database migration ==="
container_job_variables "${AWS_USE_APP_ROLE:-true}"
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
if [[ "$MANAGED_REDIS" == "true" ]]; then
  _redis_host="$(stack_output "$FOUNDATION_STACK" RedisHost)"
  _redis_password="<PASSWORD>"
  if [[ "$DRY_RUN" != "true" ]]; then
    _redis_password="$(aws secretsmanager get-secret-value --query SecretString --output text \
      --secret-id "$(stack_output "$FOUNDATION_STACK" RedisSecretArn)")"
  fi
  if [[ -z "$_redis_host" || -z "$_redis_password" ]]; then
    echo "ERROR: ${FOUNDATION_STACK} has no address or password of the cache." >&2
    exit 1
  fi
  export REDIS_URL="rediss://:${_redis_password}@${_redis_host}:6379"
fi
# Variables the app reads at run time, passed on when set. AWS_APP_VARIABLES names further ones (space-separated).
if [[ -n "${AUDIT_LOG_S3_BUCKET:-}" ]]; then export AUDIT_LOG_S3_REGION="${AUDIT_LOG_S3_REGION:-$AWS_REGION}"; fi
container_app_variables AWS_APP_VARIABLES \
  AUDIT_LOG_S3_BUCKET AUDIT_LOG_S3_REGION AUDIT_LOG_S3_RETENTION_DAYS AUDIT_LOG_S3_EXPECTED_BUCKET_OWNER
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
