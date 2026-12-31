#!/usr/bin/env bash
# GCP environment setup for the generated app (Cloud Run + Neon).
# Provisions GCP APIs, Artifact Registry, the service account, Redis (Memorystore, or Upstash when configured),
# Secret Manager, and the GCS bucket (Steps 1, 2, 4, 4.5, 5, 6 below; Step 3
# — Cloud SQL provisioning — was retired when the DB moved to Neon, see
# docs/knowledge/gcp-automation-design.md), each step idempotent (safe to
# re-run after a partial failure). Neon itself is not provisioned by this
# script — DATABASE_URL/DIRECT_URL are supplied via .env.production.local
# (see scripts/gcp-env.sh).
#
# Usage:
#   ./scripts/gcp-setup.sh             # live run
#   DRY_RUN=true ./scripts/gcp-setup.sh  # echo all write commands, no GCP changes
#   ROTATE_APP_ROLE_PASSWORD=true ./scripts/gcp-setup.sh  # new password for the restricted
#       database role; follow "Rotating the password" in docs/knowledge/audit-log-append-only.md
#
# Prerequisites: gcloud CLI, curl, docker
# Must run before: scripts/gcp-deploy.sh (this script creates the Artifact
# Registry repository that gcp-deploy.sh pushes images into)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/gcp-env.sh"
# shellcheck source=db-app-role.sh disable=SC1091
source "${SCRIPT_DIR}/db-app-role.sh"

# Derive PROJECT_NUMBER from PROJECT_ID at runtime (do not store in .env)
PROJECT_NUMBER=$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)')
export PROJECT_NUMBER
echo "[INFO] PROJECT_NUMBER=${PROJECT_NUMBER}"

# ── DRY_RUN helper ──────────────────────────────────────────────────────────
DRY_RUN=${DRY_RUN:-false}
run() {
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] $*"
  else
    "$@"
  fi
}

# IAM is eventually consistent: a service account that was JUST created can be
# invisible to policy-binding checks on other APIs (Resource Manager, IAM Admin,
# Storage) for a few seconds up to ~1 minute, causing
# "INVALID_ARGUMENT: ... does not exist" even though creation already succeeded.
# This wrapper retries a gcloud command with exponential backoff ONLY when its
# stderr shows that specific propagation-lag error. When the service account
# already existed (idempotent re-run), no such error is ever produced, so the
# command succeeds on the first attempt and no wait is incurred.
IAM_RETRY_MAX_ATTEMPTS=6
run_iam_binding() {
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] $*"
    return 0
  fi
  local attempt=1 delay=2 stderr_file
  stderr_file="$(mktemp)"
  while true; do
    if "$@" 2>"$stderr_file"; then
      cat "$stderr_file" >&2
      rm -f "$stderr_file"
      return 0
    fi
    if grep -q "does not exist" "$stderr_file" && (( attempt < IAM_RETRY_MAX_ATTEMPTS )); then
      echo "  [IAM propagation lag] attempt ${attempt}/${IAM_RETRY_MAX_ATTEMPTS} failed, retrying in ${delay}s..." >&2
      cat "$stderr_file" >&2
      sleep "$delay"
      attempt=$((attempt + 1))
      delay=$((delay * 2))
      : > "$stderr_file"
      continue
    fi
    cat "$stderr_file" >&2
    rm -f "$stderr_file"
    echo "ERROR: gcloud command failed after ${attempt} attempt(s): $*" >&2
    return 1
  done
}

# Idempotent Secret Manager upsert: create if new, add version if existing.
upsert_secret() {
  local name="$1" value="$2"
  if gcloud secrets describe "$name" --quiet 2>/dev/null; then
    if [[ "$DRY_RUN" == "true" ]]; then
      echo "[DRY-RUN] gcloud secrets versions add ${name} --data-file=- (value not shown)"
    else
      printf '%s' "$value" | gcloud secrets versions add "$name" --data-file=-
      echo "  Updated secret: ${name}"
    fi
  else
    if [[ "$DRY_RUN" == "true" ]]; then
      echo "[DRY-RUN] gcloud secrets create ${name} --data-file=- (value not shown)"
    else
      printf '%s' "$value" | gcloud secrets create "$name" \
        --data-file=- --replication-policy=automatic
      echo "  Created secret: ${name}"
    fi
  fi
}

# ── Prerequisites check ──────────────────────────────────────────────────────
for _cmd in gcloud curl openssl python3; do
  if ! command -v "$_cmd" &>/dev/null; then
    echo "ERROR: Required command not found: ${_cmd}" >&2
    exit 1
  fi
done

echo "=== GCP Setup: ${PROJECT_ID} / ${REGION} ==="
[[ "$DRY_RUN" == "true" ]] && echo "[DRY-RUN mode — write commands echoed, not executed]"
echo ""

# ── Step 1: Enable GCP APIs ──────────────────────────────────────────────────
echo "=== Step 1: Enable GCP APIs ==="
_REDIS_APIS=()
[[ "$REDIS_PROVIDER" != "memorystore" ]] || _REDIS_APIS=(redis.googleapis.com compute.googleapis.com)
run gcloud services enable "${_REDIS_APIS[@]}" \
  run.googleapis.com \
  cloudscheduler.googleapis.com \
  sqladmin.googleapis.com \
  secretmanager.googleapis.com \
  artifactregistry.googleapis.com \
  storage.googleapis.com \
  iamcredentials.googleapis.com \
  cloudresourcemanager.googleapis.com

# ── Step 2: Artifact Registry ────────────────────────────────────────────────
echo ""
echo "=== Step 2: Artifact Registry ==="
if gcloud artifacts repositories describe "$REPO_NAME" --location="$REGION" --quiet 2>/dev/null; then
  echo "[SKIP] Repository ${REPO_NAME} already exists"
else
  run gcloud artifacts repositories create "$REPO_NAME" \
    --repository-format=docker \
    --location="$REGION" \
    --description="App Generator Docker images"
fi
run gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet

# ── Step 3: [retired] Cloud SQL provisioning ─────────────────────────────────
# The DB is Neon or Prisma Postgres (DATABASE_URL/DIRECT_URL come from .env.production.local
# via gcp-env.sh) — there is no GCP-side database instance left to provision.
# See docs/knowledge/gcp-automation-design.md.

# ── Step 4: Service Account + IAM ────────────────────────────────────────────
echo ""
echo "=== Step 4: Service Account ==="
if gcloud iam service-accounts describe "$SA_EMAIL" --quiet 2>/dev/null; then
  echo "[SKIP] Service account ${SA_EMAIL} already exists"
else
  run gcloud iam service-accounts create "$SA_NAME" \
    --display-name="App Cloud Run SA"
fi

run_iam_binding gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/cloudsql.client" \
  --condition=None

run_iam_binding gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor" \
  --condition=None

# GCS objectUser at bucket level (avoids UBLA + condition mismatch issues)
# Bucket may not exist yet; this binding is re-applied after Step 6 as well.
# Self-impersonation required for V4 Signed URL (signBlob via IAM Credentials API)
run_iam_binding gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/iam.serviceAccountTokenCreator"

# ── Step 4.5: Redis ──────────────────────────────────────────────────────────
echo ""
echo "=== Step 4.5: Redis (${REDIS_PROVIDER}) ==="
REDIS_CA_CERT=""

# Memorystore: a small instance with a password and TLS, reachable only from the VPC network. Sets REDIS_URL and
# REDIS_CA_CERT (the instance's own certificate authorities).
setup_memorystore() {
  local state json auth
  if [[ "$DRY_RUN" == "true" ]]; then
    state=""
  elif ! gcloud compute networks subnets describe "$GCP_SUBNET" --region="$REGION" --quiet >/dev/null; then
    echo "ERROR: the network ${GCP_NETWORK} has no subnet ${GCP_SUBNET} in ${REGION}. Cloud Run needs one to reach Memorystore." >&2
    echo "  Name existing ones with GCP_NETWORK and GCP_SUBNET in .env.production.local, or create the default network:" >&2
    echo "    gcloud compute networks create default --subnet-mode=auto --project=${PROJECT_ID}" >&2
    return 1
  else
    state="$(gcloud redis instances list --region="$REGION" --filter="name~/${REDIS_INSTANCE}\$" --format='value(state)')" || return 1
  fi
  if [[ -z "$state" ]]; then
    echo "  Creating the Memorystore instance ${REDIS_INSTANCE} (takes several minutes; billed while it exists)..."
    run gcloud redis instances create "$REDIS_INSTANCE" --region="$REGION" --network="$GCP_NETWORK" \
      --tier=basic --size=1 --redis-version=redis_7_2 --enable-auth --transit-encryption-mode=server-authentication \
      --labels="generator-app=${SERVICE_NAME}" || return 1
  elif [[ "$state" != "READY" ]]; then
    echo "ERROR: the Memorystore instance ${REDIS_INSTANCE} is in state ${state}. Run this script again when it is READY:" >&2
    echo "  gcloud redis instances describe ${REDIS_INSTANCE} --region=${REGION} --format='value(state)'" >&2
    return 1
  else
    echo "[SKIP] Memorystore instance ${REDIS_INSTANCE} already exists"
  fi
  [[ "$DRY_RUN" != "true" ]] || return 0
  json="$(gcloud redis instances describe "$REDIS_INSTANCE" --region="$REGION" --format=json)" || return 1
  auth="$(gcloud redis instances get-auth-string "$REDIS_INSTANCE" --region="$REGION" --format='value(authString)')" || return 1
  REDIS_CA_CERT="$(python3 -c '
import json, sys
print("\n".join(c["cert"].strip() for c in json.load(sys.stdin).get("serverCaCerts", [])))' <<<"$json")" || return 1
  REDIS_URL="$(python3 -c '
import json, sys
i = json.load(sys.stdin)
print("{}:{}".format(i["host"], i["port"]))' <<<"$json")" || return 1
  if [[ -z "$auth" || -z "$REDIS_CA_CERT" ]]; then
    echo "ERROR: the Memorystore instance ${REDIS_INSTANCE} has no password or no TLS, so the app cannot use it." >&2
    return 1
  fi
  REDIS_URL="rediss://:${auth}@${REDIS_URL}"
  echo "  REDIS_URL and REDIS_CA_CERT set"
}

setup_upstash() {
  _UPSTASH_DB_NAME="${SERVICE_NAME}-redis"
  _UPSTASH_AUTH="Basic $(printf '%s:%s' "${UPSTASH_EMAIL}" "${UPSTASH_API_KEY}" | base64 -w0)"

  # curl wrapper that SURFACES the API error instead of letting `curl -sf` swallow
  # the body and abort silently under `set -e`. Prints the response body on 2xx;
  # on any other status prints the HTTP code + body to stderr and returns 1.
  # Usage: _upstash_api METHOD PATH [JSON_BODY]
  _upstash_api() {
    local _method="$1" _path="$2" _body="${3:-}"
    local _curl=(curl -sS -X "$_method" -H "Authorization: ${_UPSTASH_AUTH}")
    [[ -n "$_body" ]] && _curl+=(-H "Content-Type: application/json" -d "$_body")
    local _out _code
    _out=$("${_curl[@]}" -w $'\n%{http_code}' "https://api.upstash.com${_path}") || {
      echo "ERROR: Upstash API ${_method} ${_path} — curl transport failure" >&2
      return 1
    }
    _code="${_out##*$'\n'}"   # last line = http_code
    _out="${_out%$'\n'*}"     # everything before it = body
    if [[ "$_code" != 2* ]]; then
      echo "ERROR: Upstash API ${_method} ${_path} failed (HTTP ${_code}):" >&2
      echo "       ${_out}" >&2
      return 1
    fi
    printf '%s' "$_out"
  }

  # Extract "password|endpoint|port" from a DB JSON object. password may be empty:
  # create/reset-password responses include it; list/get responses omit it.
  _upstash_parse_db() {
    python3 -c "
import sys, json
db = json.load(sys.stdin)
if not isinstance(db, dict):
    sys.stderr.write('unexpected Upstash response (not a JSON object)\n'); sys.exit(2)
print('{}|{}|{}'.format(db.get('password',''), db.get('endpoint',''), db.get('port','')))
"
  }

  if [[ "$DRY_RUN" == "true" ]]; then
    _DB_PAYLOAD=$(printf '{"database_name":"%s","platform":"aws","primary_region":"%s","tls":true}' \
      "${_UPSTASH_DB_NAME}" "${UPSTASH_PRIMARY_REGION}")
    echo "[DRY-RUN] curl -X POST https://api.upstash.com/v2/redis/database -d '${_DB_PAYLOAD}'"
    REDIS_URL="rediss://<DRY_RUN_PLACEHOLDER>"
  else
    # Locate an existing DB by name (list endpoint is PLURAL: /databases).
    _EXISTING_DBS=$(_upstash_api GET /v2/redis/databases) || exit 1
    _DB_OBJ=$(printf '%s' "$_EXISTING_DBS" | python3 -c "
import sys, json
data = json.load(sys.stdin); dbs = data if isinstance(data, list) else []
for db in dbs:
    if db.get('database_name') == sys.argv[1]:
        print(json.dumps(db)); break
" "${_UPSTASH_DB_NAME}")

    if [[ -n "$_DB_OBJ" ]]; then
      echo "[SKIP] Upstash Redis DB ${_UPSTASH_DB_NAME} already exists"
    else
      # Create: POST /v2/redis/database (no /global suffix). Global tier is selected
      # by primary_region; keys are database_name/platform/primary_region. The create
      # response (unlike list/get) DOES include the password.
      _DB_PAYLOAD=$(printf '{"database_name":"%s","platform":"aws","primary_region":"%s","tls":true}' \
        "${_UPSTASH_DB_NAME}" "${UPSTASH_PRIMARY_REGION}")
      _DB_OBJ=$(_upstash_api POST /v2/redis/database "$_DB_PAYLOAD") || exit 1
      echo "  Created Upstash Redis DB: ${_UPSTASH_DB_NAME}"
    fi

    _DB_ID=$(printf '%s' "$_DB_OBJ" | python3 -c "import sys,json; print(json.load(sys.stdin).get('database_id',''))")
    _PARSED=$(printf '%s' "$_DB_OBJ" | _upstash_parse_db) || exit 1
    IFS='|' read -r _REDIS_PW _REDIS_EP _REDIS_PORT <<<"$_PARSED"

    # list/get omit the password. Reset it to obtain a usable credential — but only
    # when app-redis-url doesn't already hold one for this database (it may still hold
    # the address of a Memorystore instance used before), so ordinary re-runs (e.g. re-running
    # setup to fix an unrelated step) don't rotate the live Redis password.
    _PRESERVE_SECRET=false
    if [[ -z "$_REDIS_PW" ]]; then
      if gcloud secrets versions access latest --secret="app-redis-url" --quiet 2>/dev/null | grep -qF "@${_REDIS_EP}:"; then
        echo "  Password not returned by list; app-redis-url already holds it — preserving it."
        _PRESERVE_SECRET=true
      else
        echo "  Password not returned by list; resetting to obtain a credential..."
        [[ -z "$_DB_ID" ]] && { echo "ERROR: no database_id available to reset password" >&2; exit 1; }
        _RESET_OBJ=$(_upstash_api POST "/v2/redis/reset-password/${_DB_ID}") || exit 1
        _PARSED=$(printf '%s' "$_RESET_OBJ" | _upstash_parse_db) || exit 1
        IFS='|' read -r _REDIS_PW _REDIS_EP _REDIS_PORT <<<"$_PARSED"
      fi
    fi

    if [[ "$_PRESERVE_SECRET" == "true" ]]; then
      REDIS_URL=""   # leave the existing app-redis-url secret untouched in Step 5
    elif [[ -z "$_REDIS_PW" || -z "$_REDIS_EP" || -z "$_REDIS_PORT" ]]; then
      echo "ERROR: incomplete Upstash connection info (password/endpoint/port)." >&2
      echo "       DB object: ${_DB_OBJ}" >&2
      exit 1
    else
      REDIS_URL="rediss://:${_REDIS_PW}@${_REDIS_EP}:${_REDIS_PORT}"
      echo "  REDIS_URL set"
    fi
  fi
}

case "$REDIS_PROVIDER" in
  memorystore) setup_memorystore || exit 1 ;;
  upstash) setup_upstash ;;
  external) echo "[SKIP] REDIS_URL names an existing Redis" ;;
esac
export REDIS_URL

# ── Step 4.6: Restricted database role ───────────────────────────────────────
# Records the connection string of the role the application runs as
# (DATABASE_URL_APP) and stores it as a secret of its own in Step 5. The role is
# created by the app-migrate Job, and gcp-deploy.sh decides which of the two
# secrets the service uses. A re-run keeps the password.
echo ""
echo "=== Step 4.6: Restricted database role (${APP_DB_ROLE}) ==="
if [[ "${DATABASE_PROVIDER:-neon}" == "prisma-postgres" ]]; then
  echo "[SKIP] Prisma Postgres has no custom roles (docs/knowledge/prisma-postgres.md)"
elif [[ "$DRY_RUN" == "true" ]]; then
  echo "[DRY-RUN] Would make sure DATABASE_URL_APP in .env.production.local holds the connection string of ${APP_DB_ROLE} (value not shown)"
else
  if [[ "${ROTATE_APP_ROLE_PASSWORD:-false}" == "true" ]]; then
    _app_role_rotate_url DATABASE_URL_APP
  else
    _app_role_ensure_url DATABASE_URL_APP "$DATABASE_URL"
  fi
fi

# ── Step 5: Secret Manager ────────────────────────────────────────────────────
echo ""
echo "=== Step 5: Secret Manager ==="

upsert_secret "app-database-url"        "$DATABASE_URL"
upsert_secret "app-direct-database-url" "$DIRECT_URL"
if [[ "$DATABASE_PROVIDER" != "prisma-postgres" ]]; then
  upsert_secret "app-runtime-database-url" "${DATABASE_URL_APP:-}"
fi
upsert_secret "app-nextauth-secret"     "$AUTH_SECRET"
upsert_secret "app-auth-secret"         "$AUTH_SECRET"
upsert_secret "app-gcs-bucket-name"     "$GCS_BUCKET"
upsert_secret "app-seed-admin-email"    "$SEED_ADMIN_EMAIL"
upsert_secret "app-seed-admin-password" "$SEED_ADMIN_PASSWORD"

# CRON_SECRET (optional): bearer token the scheduled-task route checks. Not
# generated here; set it in .env.production.local to have it registered.
if [[ -n "${CRON_SECRET:-}" ]]; then
  upsert_secret "app-cron-secret" "$CRON_SECRET"
else
  echo "  WARN: CRON_SECRET not set — app-cron-secret secret skipped"
fi

if [[ -n "${REDIS_URL:-}" && "$REDIS_URL" != "rediss://<DRY_RUN_PLACEHOLDER>" ]]; then
  upsert_secret "app-redis-url" "$REDIS_URL"
else
  echo "  app-redis-url: nothing to write"
fi
if [[ -n "$REDIS_CA_CERT" ]]; then
  upsert_secret "app-redis-ca-cert" "$REDIS_CA_CERT"
fi

# ── Step 6: GCS Bucket ────────────────────────────────────────────────────────
echo ""
echo "=== Step 6: GCS Bucket ==="
if gcloud storage buckets describe "gs://${GCS_BUCKET}" --quiet 2>/dev/null; then
  echo "[SKIP] GCS bucket gs://${GCS_BUCKET} already exists"
  # An existing bucket is not modified, but its access settings are checked:
  # attachment bytes must not be publicly reachable.
  _bucket_ubla=$(gcloud storage buckets describe "gs://${GCS_BUCKET}" --format='value(uniform_bucket_level_access)' --quiet 2>/dev/null || true)
  _bucket_pap=$(gcloud storage buckets describe "gs://${GCS_BUCKET}" --format='value(public_access_prevention)' --quiet 2>/dev/null || true)
  if [[ "$_bucket_ubla" != "True" && "$_bucket_ubla" != "true" ]]; then
    echo "  WARN: gs://${GCS_BUCKET} does not have uniform bucket-level access enabled." >&2
  fi
  if [[ "$_bucket_pap" != "enforced" ]]; then
    echo "  WARN: gs://${GCS_BUCKET} does not enforce Public Access Prevention (found: ${_bucket_pap:-unknown})." >&2
    echo "        Enable it with: gcloud storage buckets update gs://${GCS_BUCKET} --public-access-prevention" >&2
  fi
else
  # UBLA is enforced by org policy (constraints/storage.uniformBucketLevelAccess)
  # and required for production. Access is granted via bucket-level IAM below
  # (roles/storage.objectUser); uploads are served with V4 signed URLs, so no
  # object ACLs / public access are needed. Do NOT use --no-uniform-bucket-level-access.
  run gcloud storage buckets create "gs://${GCS_BUCKET}" \
    --location="$REGION" \
    --uniform-bucket-level-access \
    --public-access-prevention
fi
# Always (re-)apply the IAM binding — idempotent. Also protected against IAM
# propagation lag: on a fast idempotent re-run (Steps 4.5/5 all hit their [SKIP]
# branches), only a few seconds elapse since SA creation in Step 4, which can
# still be inside the eventual-consistency window for the Storage API.
run_iam_binding gcloud storage buckets add-iam-policy-binding "gs://${GCS_BUCKET}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role=roles/storage.objectUser

# ── Done ──────────────────────────────────────────────────────────────────────
echo ""
echo "=== Infrastructure setup complete ==="
if [[ "$DRY_RUN" == "true" ]]; then
  echo "[DRY-RUN] Run without DRY_RUN=true to apply changes."
else
  echo ""
  echo "====================================================================="
  echo "  GCP infrastructure setup complete"
  echo "====================================================================="
  echo "  Next step: run gcp-deploy.sh to deploy the application."
  echo "====================================================================="
fi
