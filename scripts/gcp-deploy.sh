#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/gcp-env.sh"

# ─────────────────────────────────────────────────────────────────────────────
# NOTE: The service runs against Neon or Prisma Postgres (DATABASE_PROVIDER in
# gcp-env.sh; DATABASE_URL = pooled endpoint for app runtime queries,
# DIRECT_URL = unpooled endpoint for the migrate Job), NOT
# Prisma Accelerate and NOT the retired Cloud SQL direct-socket path — see
# docs/knowledge/gcp-automation-design.md. The Accelerate wiring below is
# COMMENTED OUT (not deleted) so it can be revived if that link is ever fixed.
# To revive Accelerate: uncomment the guard, Step 0, and the PRISMA_DATABASE_URL
# entry in the Step 4 --set-secrets list.
# ─────────────────────────────────────────────────────────────────────────────
# # Guard: PRISMA_DATABASE_URL must be set (Accelerate path).
# if [[ -z "${PRISMA_DATABASE_URL:-}" ]]; then
#   echo "ERROR: PRISMA_DATABASE_URL is not set." >&2
#   echo "" >&2
#   echo "  Steps:" >&2
#   echo "  1. Run gcp-setup.sh to obtain DATABASE_URL_PUBLIC" >&2
#   echo "  2. Register the connection in Prisma Console (https://console.prisma.io)" >&2
#   echo "  3. Set the issued prisma://... URL as PRISMA_DATABASE_URL" >&2
#   echo "     in .env.production.local" >&2
#   echo "  4. Re-run gcp-deploy.sh" >&2
#   exit 1
# fi

DRY_RUN=${DRY_RUN:-false}

run() {
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] $*"
  else
    "$@"
  fi
}

# ─── Step 0: Register app-prisma-database-url secret (Accelerate — DISABLED) ──
# Commented out with the Accelerate path. Revive alongside the guard + Step 4 entry.
# echo "[Step 0] Registering app-prisma-database-url secret..."
# if gcloud secrets describe app-prisma-database-url \
#     --project="${PROJECT_ID}" 2>/dev/null; then
#   echo "${PRISMA_DATABASE_URL}" | \
#     run gcloud secrets versions add app-prisma-database-url \
#       --data-file=- --project="${PROJECT_ID}"
# else
#   echo "${PRISMA_DATABASE_URL}" | \
#     run gcloud secrets create app-prisma-database-url \
#       --data-file=- --replication-policy=automatic --project="${PROJECT_ID}"
# fi
# echo "  OK: app-prisma-database-url secret registered."

echo ""
echo "================================================================="
echo "  GCP deploy script (service + migrate + scheduled tasks)"
echo "================================================================="
echo "  PROJECT_ID   : ${PROJECT_ID}"
echo "  SERVICE_NAME : ${SERVICE_NAME}"
echo "  REGION       : ${REGION}"
echo "  DATABASE     : ${DATABASE_PROVIDER}"
echo "  REDIS        : ${REDIS_PROVIDER}"
echo "  SCHEDULE     : ${TASK_RUNNER_SCHEDULE:-none}"
echo "================================================================="
echo ""

# ─── Step 0.5: Which database role does the service run as? ───────────────────
# app-database-url is the owner's connection string (or whatever DATABASE_URL
# is set to); app-runtime-database-url is the restricted role's, registered by
# gcp-setup.sh. A service that does not exist yet starts with the restricted
# role. An existing one keeps what it uses, because a privilege its own code
# needs may be missing, until SWITCH_TO_APP_ROLE=true asks for the change
# (false goes back). The app-migrate Job (Step 3) prepares the role and signs in
# as it before the service is deployed.
# Prisma Postgres refuses CREATE ROLE, so there the service always uses the owner.
# See docs/knowledge/audit-log-append-only.md, "The restricted application role".
OWNER_DB_SECRET=app-database-url
RUNTIME_DB_SECRET=app-runtime-database-url
echo "[Step 0.5] Choosing the database role of the service..."
_HAS_RUNTIME_SECRET=false
if [[ "$DATABASE_PROVIDER" == "prisma-postgres" ]]; then
  if [[ "${SWITCH_TO_APP_ROLE:-}" == "true" ]]; then
    echo "ERROR: SWITCH_TO_APP_ROLE=true is not possible on Prisma Postgres, which has no custom roles (docs/knowledge/prisma-postgres.md)." >&2
    exit 1
  fi
  # Also moves a service off the secret of a former Neon database.
  SWITCH_TO_APP_ROLE=false
elif gcloud secrets describe "$RUNTIME_DB_SECRET" --project="${PROJECT_ID}" &>/dev/null; then
  _HAS_RUNTIME_SECRET=true
fi
# Memorystore is reachable only from the VPC network and has a certificate authority of its own. Only traffic to private
# addresses takes the network; the database and everything else is reached as before.
_REDIS_SECRETS="REDIS_URL=app-redis-url:latest"
_VPC_FLAGS=()
if [[ "$REDIS_PROVIDER" == "memorystore" ]]; then
  _REDIS_SECRETS+=",REDIS_CA_CERT=app-redis-ca-cert:latest"
  _VPC_FLAGS=(--network="$GCP_NETWORK" --subnet="$GCP_SUBNET" --vpc-egress=private-ranges-only)
  if ! gcloud secrets describe app-redis-ca-cert --project="${PROJECT_ID}" &>/dev/null; then
    if [[ "$DRY_RUN" == "true" ]]; then
      echo "[DRY-RUN] the secret app-redis-ca-cert does not exist yet: scripts/gcp-setup.sh creates Memorystore and registers it."
    else
      echo "ERROR: Memorystore is not set up (no secret app-redis-ca-cert). Run scripts/gcp-setup.sh first, or set REDIS_URL" >&2
      echo "  or UPSTASH_EMAIL and UPSTASH_API_KEY in .env.production.local to use another Redis." >&2
      exit 1
    fi
  fi
fi
_SERVICE_STATE=existing
if ! _SERVICE_JSON="$(gcloud run services describe "${SERVICE_NAME}" --region="${REGION}" --format=json 2>&1)"; then
  # Only "not found" means a new service; any other error must not look like one.
  if grep -qiE 'cannot find|not found|NOT_FOUND|could not be found' <<<"$_SERVICE_JSON"; then
    _SERVICE_STATE=new
  else
    echo "$_SERVICE_JSON" >&2
    echo "ERROR: could not read the Cloud Run service ${SERVICE_NAME}." >&2
    exit 1
  fi
fi
SERVICE_DB_SECRET="$OWNER_DB_SECRET"
case "${SWITCH_TO_APP_ROLE:-}" in
  true) SERVICE_DB_SECRET="$RUNTIME_DB_SECRET" ;;
  false) ;;
  "")
    if [[ "$_SERVICE_STATE" == "existing" ]]; then
      grep -q "$RUNTIME_DB_SECRET" <<<"$_SERVICE_JSON" && SERVICE_DB_SECRET="$RUNTIME_DB_SECRET"
    elif [[ "$_HAS_RUNTIME_SECRET" == "true" ]]; then
      SERVICE_DB_SECRET="$RUNTIME_DB_SECRET"
    fi
    ;;
  *) echo "ERROR: SWITCH_TO_APP_ROLE must be true or false." >&2; exit 1 ;;
esac
if [[ "$SERVICE_DB_SECRET" == "$RUNTIME_DB_SECRET" && "$_HAS_RUNTIME_SECRET" != "true" ]]; then
  echo "ERROR: the secret ${RUNTIME_DB_SECRET} does not exist. Run scripts/gcp-setup.sh first." >&2
  exit 1
fi
_JOB_SECRETS="DATABASE_URL=${OWNER_DB_SECRET}:latest,DIRECT_URL=app-direct-database-url:latest,SEED_ADMIN_EMAIL=app-seed-admin-email:latest,SEED_ADMIN_PASSWORD=app-seed-admin-password:latest"
_ROLE_NOTE=""
if [[ "$_HAS_RUNTIME_SECRET" == "true" ]]; then
  _JOB_SECRETS+=",DATABASE_URL_APP=${RUNTIME_DB_SECRET}:latest"
  if [[ "$SERVICE_DB_SECRET" == "$OWNER_DB_SECRET" ]]; then
    _ROLE_NOTE="NOTE: the service still uses ${OWNER_DB_SECRET}. To run it as the restricted role, deploy with SWITCH_TO_APP_ROLE=true."
  fi
elif [[ "$DATABASE_PROVIDER" == "prisma-postgres" ]]; then
  _ROLE_NOTE="NOTE: Prisma Postgres has no custom roles, so the service connects as the owner (docs/knowledge/prisma-postgres.md)."
else
  _ROLE_NOTE="NOTE: ${RUNTIME_DB_SECRET} is not registered, so the restricted role gets no password. Run scripts/gcp-setup.sh to register it."
fi
echo "  DATABASE_URL of the service: ${SERVICE_DB_SECRET}"
echo ""

# ─── Step 1: Build + push BOTH images from the one multi-stage Dockerfile ──────
# The service and the migration Job need different images out of the same build:
#   - service image : final "runner" stage — slim (Next.js standalone + `node server.js`).
#                     It does NOT contain the Prisma CLI or full node_modules.
#   - migrate image : "builder" stage — full node_modules + Prisma CLI + schema +
#                     prisma/migrations/. `prisma migrate deploy` REQUIRES this; the
#                     slim runner cannot run migrations.
# Both are tagged with the same timestamp so a deploy is traceable to one build.
echo "[Step 1] Building and pushing service + migrate images..."
BUILD_TS="$(date +%Y%m%d-%H%M%S)"
SERVICE_IMAGE_TAG="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO_NAME}/${SERVICE_NAME}:${BUILD_TS}"
MIGRATE_IMAGE_TAG="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO_NAME}/${SERVICE_NAME}-migrate:${BUILD_TS}"
echo "  SERVICE_IMAGE_TAG: ${SERVICE_IMAGE_TAG}"
echo "  MIGRATE_IMAGE_TAG: ${MIGRATE_IMAGE_TAG}"

run gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet

PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# Branding (lib/site-config.ts) is inlined by `next build`, so it goes to the image build, not to the service.
# Both builds get the same arguments, so the second one reuses the cached builder stage.
_BRANDING_BUILD_ARGS=()
for _var in NEXT_PUBLIC_APP_TITLE NEXT_PUBLIC_APP_HEADER_TITLE NEXT_PUBLIC_APP_COPYRIGHT \
  NEXT_PUBLIC_APP_ICON NEXT_PUBLIC_APP_HEADER_ICON; do
  _BRANDING_BUILD_ARGS+=(--build-arg "${_var}=${!_var:-}")
done

# migrate image (builder stage) — carries prisma/migrations/* and the Prisma CLI
run docker build -f "${PROJECT_ROOT}/Dockerfile" --target builder \
  "${_BRANDING_BUILD_ARGS[@]}" \
  -t "${MIGRATE_IMAGE_TAG}" "${PROJECT_ROOT}"
run docker push "${MIGRATE_IMAGE_TAG}"

# service image (default final "runner" stage)
run docker build -f "${PROJECT_ROOT}/Dockerfile" \
  "${_BRANDING_BUILD_ARGS[@]}" \
  -t "${SERVICE_IMAGE_TAG}" "${PROJECT_ROOT}"
run docker push "${SERVICE_IMAGE_TAG}"

echo "  OK: Images pushed."

# ─── Step 2: Ensure the app-migrate Job exists, pointed at the migrate image ───
# Production migration strategy = `prisma migrate deploy`:
#   * forward-only; applies the committed migration files under prisma/migrations/
#   * NEVER drops data (unlike `db push --accept-data-loss`)
# followed by `npm run db:post-migrate` (together: `npm run db:deploy`), which
# makes audit_log append-only, creates missing search indexes and prepares the
# restricted database role. A failure of either fails the Job, and with it this
# script, before the new revision is rolled out. An existing audit_log is copied
# once, which locks it: AUDIT_LOG_AUTO_APPLY=false in .env.production.local
# leaves it alone (docs/knowledge/audit-log-append-only.md).
# The command stays `npx`: gcp-seed.sh overrides only the arguments.
# Connects via DIRECT_URL (unpooled) — prisma.config.ts prefers
# DIRECT_URL over DATABASE_URL for the Prisma CLI, so `prisma migrate deploy`
# never runs through the pooled connection. See
# docs/knowledge/prisma-direct-vs-pooled-connection.md for why that matters
# (a transaction-mode pooler does not guarantee migration lock/DDL statements
# land on the same backend connection). DIRECT_URL MUST stay in this Job's
# --set-secrets list — dropping it would silently put migrations back on the
# pooled connection. The Job is (re)configured on every deploy so its
# image/command stay in sync; `create` covers a first-ever deploy (was Gap 2 —
# nothing previously created this Job, so `jobs update` failed with NOT_FOUND).
echo ""
echo "[Step 2] Ensuring app-migrate Job (npm run db:deploy, direct connection)..."
_MIGRATE_JOB_FLAGS=(
  --image="${MIGRATE_IMAGE_TAG}"
  --region="${REGION}"
  --service-account="${SA_EMAIL}"
  # SEED_ADMIN_EMAIL/PASSWORD are only read when scripts/gcp-seed.sh runs
  # `npm run db:seed-baseline` in one execution of this Job — harmless
  # while the Job runs its normal `prisma migrate deploy` command. Attached
  # here (not in gcp-seed.sh) so the Job's env/secrets stay fully declared
  # by this one deploy step. See docs/knowledge/seed-baseline-credential-hardening.md.
  --set-secrets="${_JOB_SECRETS}"
  --command="npx"
  --args="^@@^--call@@unset npm_config_call; npm run db:deploy"
)
# Not secret. Always all three, so a value removed from .env.production.local is reset.
_APP_ROLE_IN_USE=false
[[ "$SERVICE_DB_SECRET" == "$RUNTIME_DB_SECRET" ]] && _APP_ROLE_IN_USE=true
_MIGRATE_JOB_ENV="AUDIT_LOG_AUTO_APPLY=${AUDIT_LOG_AUTO_APPLY:-true},AUDIT_LOG_APP_ROLE=${AUDIT_LOG_APP_ROLE:-},APP_ROLE_IN_USE=${_APP_ROLE_IN_USE}"
if gcloud run jobs describe app-migrate --region="${REGION}" &>/dev/null; then
  echo "  Updating existing app-migrate Job..."
  run gcloud run jobs update app-migrate "${_MIGRATE_JOB_FLAGS[@]}" --update-env-vars="${_MIGRATE_JOB_ENV}"
else
  echo "  Creating app-migrate Job..."
  run gcloud run jobs create app-migrate "${_MIGRATE_JOB_FLAGS[@]}" --set-env-vars="${_MIGRATE_JOB_ENV}"
fi
echo "  OK: app-migrate Job ready."

# ─── Step 3: Migrate the live DB BEFORE rolling out new code ──────────────────
# Ordering matters for a production DB that is serving traffic:
#   1. migrate deploy  (this step)  → schema is advanced while old revision runs
#   2. deploy service  (Step 4)     → new code goes live against the ready schema
# If the migration or the step after it fails, `--wait` returns non-zero and `set -e` stops the script
# here, so the new revision is never rolled out onto an un-migrated DB.
#
# Write EXPAND-then-CONTRACT migrations: additive/backward-compatible changes only
# per deploy, so the currently-running revision keeps working against the new
# schema. Do destructive changes (drop column/table) in a LATER deploy, after the
# revisions that depended on them have drained.
echo ""
echo "[Step 3] Running the migrations and db:post-migrate against ${DATABASE_PROVIDER}..."
if ! run gcloud run jobs execute app-migrate --region="${REGION}" --wait; then
  echo "ERROR: the app-migrate Job failed, so nothing was rolled out. The reason is in its log:" >&2
  echo "  gcloud run jobs logs read app-migrate --region=${REGION} --limit=100" >&2
  exit 1
fi
echo "  OK: Migration complete; audit_log, search indexes and the database role are checked."

# ─── Step 4: Deploy Cloud Run service ─────────────────────────────────────────
echo ""
echo "[Step 4] Deploying Cloud Run service..."
# NOTE: AUTH_URL can't be set here — the service's URL isn't known until
# after this first deploy creates/updates it (Step 5 discovers it). Step 5.5
# below sets AUTH_URL once SERVICE_URL is known. AUTH_TRUST_HOST=true alone
# is NOT sufficient on Cloud Run (see Step 5.5's comment) — this used to say
# it was; that was wrong (cmd_1114).

# The service connects to the pooled endpoint via DATABASE_URL.
# lib/prisma.ts takes the pooled (else) branch when PRISMA_DATABASE_URL is absent.
# To revive Accelerate, add PRISMA_DATABASE_URL=app-prisma-database-url:latest back
# to the --set-secrets list below (and re-enable the guard + Step 0 above).

# PRISMA_POOL_MAX forwarding: unset by default, which is correct for this
# script's own target (a pooled endpoint) — lib/prisma-pool.ts's own
# default (5) is already sized for that shape, and forwarding nothing here
# leaves that default in effect. Only set PRISMA_POOL_MAX in
# .env.production.local (see gcp-env.sh) if DATABASE_URL above has been
# pointed at a direct/unpooled connection instead (e.g. a self-managed Cloud
# SQL instance) — without this forwarding, that env var would be set locally
# but silently never reach the deployed container, risking exceeding that
# instance's own max_connections. See docs/knowledge/prisma-pool-max-tuning.md.
_DEPLOY_ENV_VARS="AUTH_TRUST_HOST=true,NODE_ENV=production"
if [[ -n "${PRISMA_POOL_MAX:-}" ]]; then
  _DEPLOY_ENV_VARS="${_DEPLOY_ENV_VARS},PRISMA_POOL_MAX=${PRISMA_POOL_MAX}"
fi
if [[ -n "${STATEMENT_TIMEOUT_MS:-}" ]]; then
  _DEPLOY_ENV_VARS="${_DEPLOY_ENV_VARS},STATEMENT_TIMEOUT_MS=${STATEMENT_TIMEOUT_MS}"
fi
# Content Security Policy settings (docs/knowledge/content-security-policy.md). --set-env-vars replaces every
# variable of the service, so a value set by hand in the console would be lost on the next deploy. A comma
# separates variables in this flag; lib/csp.ts also accepts spaces between origins.
for _var in CSP_MODE CSP_EXTRA_SCRIPT_SRC CSP_EXTRA_STORAGE_SRC; do
  if [[ -n "${!_var:-}" ]]; then
    _DEPLOY_ENV_VARS="${_DEPLOY_ENV_VARS},${_var}=${!_var//,/ }"
  fi
done

# The startup probe renders the login page before the first visitor comes, because the first render is slow (Issue
# #1587). The page needs no session and no database query. The delay lets the port open before the first check.
run gcloud run deploy "${SERVICE_NAME}" \
  --image="${SERVICE_IMAGE_TAG}" \
  --region="${REGION}" \
  --service-account="${SA_EMAIL}" \
  --set-secrets="DATABASE_URL=${SERVICE_DB_SECRET}:latest,AUTH_SECRET=app-nextauth-secret:latest,GCS_BUCKET_NAME=app-gcs-bucket-name:latest,${_REDIS_SECRETS}" \
  --set-env-vars="${_DEPLOY_ENV_VARS}" \
  "${_VPC_FLAGS[@]}" \
  --no-invoker-iam-check \
  --startup-probe="httpGet.path=/ja/login,httpGet.port=8080,initialDelaySeconds=4,periodSeconds=15,timeoutSeconds=15,failureThreshold=8" \
  --min-instances=0 \
  --max-instances=10

echo "  OK: Cloud Run service deployed."

# ─── Step 5: Show SERVICE_URL ─────────────────────────────────────────────────
echo ""
echo "[Step 5] Retrieving service URL..."
if [[ "$DRY_RUN" == "true" && "$_SERVICE_STATE" == "new" ]]; then
  # Step 4 only printed the deploy command, so there is nothing to describe.
  echo "[DRY-RUN] service ${SERVICE_NAME} does not exist yet; its URL will be known after the real deploy."
  SERVICE_URL="<SERVICE_URL>"
else
  SERVICE_URL=$(gcloud run services describe "${SERVICE_NAME}" \
    --region="${REGION}" \
    --format='value(status.url)')
fi

echo ""
echo "================================================================="
if [[ "$DRY_RUN" == "true" ]]; then
  echo "  Dry run complete (nothing was built, migrated or deployed)"
else
  echo "  Deploy complete"
fi
echo "  SERVICE_URL:  ${SERVICE_URL}"
# The bare origin above 404s: i18n middleware requires a locale-prefixed
# path (see proxy.ts) and there is no content at "/". Print a URL that
# actually resolves, same as the Vercel path already redirects to
# (verified: app-generator-sample.vercel.app/ -> 307 -> /en/login).
echo "  Login page:   ${SERVICE_URL}/en/login  (or /ja/login for Japanese)"
echo "================================================================="
echo ""

# ─── Step 5.5: Set AUTH_URL now that the service's stable URL is known ────────
# Confirmed by curling a live Cloud Run deployment (cmd_1114): Cloud Run's
# front end forwards the container's internal listening port (e.g. ":8080")
# in the Host header even on the public HTTPS (443) connection. proxy.ts's
# buildExternalUrl/normalizeIntlRedirect now correct for this on page-level
# redirects, but Auth.js's own /api/auth/* redirects (sign-out, etc.) build
# their URLs from AUTH_TRUST_HOST-driven header inference (x-forwarded-host
# ?? host), which inherits the exact same leak — AUTH_TRUST_HOST=true alone
# does not fix it. Setting AUTH_URL removes that header dependency entirely
# for Auth.js's own redirects, since AUTH_URL takes precedence over header
# inference in Auth.js core.
#
# The service's URL is stable across redeploys of the same service (it only
# changes if the service itself is deleted and recreated), so this update is
# idempotent and safe to run on every deploy — including right after Step 4
# creates the service for the very first time, once SERVICE_URL becomes
# knowable here in Step 5.
echo "[Step 5.5] Setting AUTH_URL=${SERVICE_URL}..."
run gcloud run services update "${SERVICE_NAME}" \
  --region="${REGION}" \
  --update-env-vars=AUTH_URL="${SERVICE_URL}"
echo "  OK: AUTH_URL set."
echo ""

# ─── Step 6: Scheduled tasks ──────────────────────────────────────────────────
# TASK_RUNNER_SCHEDULE set: a Cloud Run Job on the image and with the settings of this deploy, started by Cloud
# Scheduler. Blank: none. gcp-task-runner.sh does the work; it can also run alone, for an app hosted elsewhere.
_TASK_JOB="${TASK_RUNNER_JOB_NAME:-task-runner}"
_TASK_SCHEDULER_JOB="${TASK_RUNNER_SCHEDULER_JOB_NAME:-task-runner-nightly}"
echo "[Step 6] Scheduled tasks..."
if [[ -n "${TASK_RUNNER_SCHEDULE:-}" ]]; then
  # The owner's direct connection, as on AWS and Azure; everything else as the service has it.
  _TASK_ENV="DEPLOY_PLATFORM=gcp AUTH_URL=${SERVICE_URL}"
  [[ -z "${STATEMENT_TIMEOUT_MS:-}" ]] || _TASK_ENV+=" STATEMENT_TIMEOUT_MS=${STATEMENT_TIMEOUT_MS}"
  DRY_RUN="$DRY_RUN" SKIP_BUILD=true TASK_RUNNER_IMAGE="$MIGRATE_IMAGE_TAG" TASK_RUNNER_FROM_DEPLOY=true \
    TASK_RUNNER_APP_SECRETS="DATABASE_URL=app-direct-database-url:latest AUTH_SECRET=app-nextauth-secret:latest GCS_BUCKET_NAME=app-gcs-bucket-name:latest ${_REDIS_SECRETS//,/ }" \
    TASK_RUNNER_APP_ENV="$_TASK_ENV" TASK_RUNNER_VPC_FLAGS="${_VPC_FLAGS[*]}" \
    bash "${SCRIPT_DIR}/gcp-task-runner.sh"
else
  _TASK_MANAGED_BY="$(gcloud run jobs describe "$_TASK_JOB" --region="${REGION}" --format='value(metadata.labels.managed-by)' 2>/dev/null || true)"
  if [[ "$_TASK_MANAGED_BY" == "gcp-deploy" ]]; then
    echo "  TASK_RUNNER_SCHEDULE is blank: deleting the schedule ${_TASK_SCHEDULER_JOB} and the Job ${_TASK_JOB}..."
    if gcloud scheduler jobs describe "$_TASK_SCHEDULER_JOB" --location="${REGION}" &>/dev/null; then
      run gcloud scheduler jobs delete "$_TASK_SCHEDULER_JOB" --location="${REGION}" --quiet
    fi
    run gcloud run jobs delete "$_TASK_JOB" --region="${REGION}" --quiet
  else
    echo "  None: TASK_RUNNER_SCHEDULE is not set in .env.production.local."
  fi
fi
echo ""

# ─── Step 7: A Memorystore instance that is no longer used ────────────────────
# Only now, because the service used it until Step 4. It holds nothing but rate-limit counters.
if [[ "$REDIS_PROVIDER" != "memorystore" ]]; then
  _REDIS_LABEL="$(gcloud redis instances describe "$REDIS_INSTANCE" --region="${REGION}" --format='value(labels.generator-app)' --quiet 2>/dev/null || true)"
  if [[ "$_REDIS_LABEL" == "$SERVICE_NAME" ]]; then
    echo "[Step 7] Another Redis is configured: deleting the Memorystore instance ${REDIS_INSTANCE}..."
    run gcloud redis instances delete "$REDIS_INSTANCE" --region="${REGION}" --quiet
  fi
fi

if [[ -n "$_ROLE_NOTE" ]]; then
  echo "$_ROLE_NOTE"
fi
if [[ "${AUDIT_LOG_AUTO_APPLY:-true}" == "false" ]]; then
  echo "WARNING: AUDIT_LOG_AUTO_APPLY=false, so the deploy did not protect audit_log. The Job's log says what is missing." >&2
fi
