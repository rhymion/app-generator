#!/usr/bin/env bash
# Source this file to set all GCP variables needed by gcp-setup.sh and gcp-deploy.sh.
# Usage: source "$(dirname "${BASH_SOURCE[0]}")/gcp-env.sh"
set -euo pipefail

_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
_ENV_FILE="${_SCRIPT_DIR}/../.env.production.local"

if [[ -f "$_ENV_FILE" ]]; then
  # The file holds secrets; keep it readable by the owner only.
  chmod 600 "$_ENV_FILE"
  set -a
  # shellcheck disable=SC1090
  source "$_ENV_FILE"
  set +a
else
  echo "ERROR: .env.production.local not found at ${_ENV_FILE}" >&2
  echo "  Copy .env.gcp.production.local.example to .env.production.local and fill in values." >&2
  exit 1
fi

# Defaults for optional config (override in .env.production.local if needed)
# REGION should match the region of the database DATABASE_URL/DIRECT_URL
# point at (and code_generator/json_schema.yaml's x-cloud.region) — see
# docs/knowledge/gcp-region-alignment.md. Not automatically cross-checked.
REGION="${REGION:-asia-northeast1}"
SERVICE_NAME="${SERVICE_NAME:-app}"
SA_NAME="${SA_NAME:-app-cloud-run-sa}"
REPO_NAME="${REPO_NAME:-app-generator}"

# PROJECT_ID: prefer .env.production.local, fall back to gcloud config.
# The fallback used to be silent, which let a stale ambient `gcloud config`
# project (left over from an unrelated earlier session) get used without any
# visible sign that PROJECT_ID had not actually been set here — see
# docs/knowledge/gcp-automation-design.md for the incident this caused.
if [[ -z "${PROJECT_ID:-}" ]]; then
  PROJECT_ID="$(gcloud config get-value project 2>/dev/null || true)"
  if [[ -n "$PROJECT_ID" ]]; then
    echo "WARNING: PROJECT_ID not set in .env.production.local — falling back to the ambient gcloud CLI project '${PROJECT_ID}'." >&2
    echo "  If this is not the project you intend to deploy to, set PROJECT_ID explicitly in .env.production.local, or run: gcloud config set project YOUR_PROJECT_ID" >&2
  fi
fi
gcloud config set project "${PROJECT_ID}" &>/dev/null || true

# Required variables — abort with a clear message if missing
: "${PROJECT_ID:?PROJECT_ID is required — set in .env.production.local or run: gcloud config set project YOUR_PROJECT_ID}"
# DATABASE_PROVIDER: which managed Postgres this GCP deployment uses, `neon`
# (default) or `prisma-postgres`. Neither is provisioned here. DATABASE_URL is
# the pooled endpoint for app runtime queries; DIRECT_URL is the unpooled
# endpoint required by the migrate Job's `prisma migrate deploy` — see
# docs/knowledge/prisma-direct-vs-pooled-connection.md for why a pooled
# connection must never run migrations.
#   neon            : a blank value reuses what scripts/vercel-setup.sh wrote
#                     into this SAME .env.production.local (DATABASE_URL_PROD /
#                     DATABASE_URL_UNPOOLED_PROD).
#   prisma-postgres : both are required and nothing is reused. Vercel may stay
#                     on Neon, and falling back to its URLs would silently point
#                     the app or the migrations at that other database.
#                     See docs/knowledge/prisma-postgres.md.
DATABASE_PROVIDER="${DATABASE_PROVIDER:-neon}"

# Host of a connection URL. Never print the URL itself: it holds the password.
_db_host() {
  local rest="${1#*://}"
  rest="${rest%%[/?]*}"
  rest="${rest##*@}"
  printf '%s' "${rest%%:*}"
}

case "$DATABASE_PROVIDER" in
  neon)
    DATABASE_URL="${DATABASE_URL:-${DATABASE_URL_PROD:-}}"
    DIRECT_URL="${DIRECT_URL:-${DATABASE_URL_UNPOOLED_PROD:-}}"
    : "${DATABASE_URL:?DATABASE_URL is required — set in .env.production.local (Neon pooled connection string), or run scripts/vercel-setup.sh first to derive DATABASE_URL_PROD automatically}"
    : "${DIRECT_URL:?DIRECT_URL is required — set in .env.production.local (Neon direct/unpooled connection string, used by the app-migrate Job; see docs/knowledge/prisma-direct-vs-pooled-connection.md), or run scripts/vercel-setup.sh first to derive DATABASE_URL_UNPOOLED_PROD automatically}"
    for _var in DATABASE_URL DIRECT_URL; do
      if [[ "$(_db_host "${!_var}")" == *.prisma.io ]]; then
        echo "ERROR: ${_var} points at Prisma Postgres but DATABASE_PROVIDER is 'neon'." >&2
        echo "  Set DATABASE_PROVIDER=prisma-postgres in .env.production.local (docs/knowledge/prisma-postgres.md)." >&2
        exit 1
      fi
    done
    # Neon names its pooled endpoint `<endpoint>-pooler.<region>.<cloud>.neon.tech`.
    # Warnings, not errors: a direct DATABASE_URL works with PRISMA_POOL_MAX=2
    # (docs/knowledge/prisma-pool-max-tuning.md). Other hosts (Cloud SQL, a
    # self-managed PgBouncer) have no such naming rule and are not checked.
    _host="$(_db_host "$DATABASE_URL")"
    if [[ "$_host" == *.neon.tech && "${_host%%.*}" != *-pooler ]]; then
      echo "WARNING: DATABASE_URL points at Neon's direct endpoint (no '-pooler' in the host), so the app runs without Neon's connection pooler." >&2
      echo "  Use the pooled connection string, or set PRISMA_POOL_MAX=2 if this is intended (docs/knowledge/prisma-pool-max-tuning.md)." >&2
    fi
    _host="$(_db_host "$DIRECT_URL")"
    if [[ "$_host" == *.neon.tech && "${_host%%.*}" == *-pooler ]]; then
      echo "WARNING: DIRECT_URL points at Neon's pooled endpoint ('-pooler' in the host), which is not safe for migrations." >&2
      echo "  Use the direct connection string (docs/knowledge/prisma-direct-vs-pooled-connection.md)." >&2
    fi
    ;;
  prisma-postgres)
    : "${DATABASE_URL:?DATABASE_URL is required — set in .env.production.local (Prisma Postgres pooled connection string, host pooled.db.prisma.io)}"
    : "${DIRECT_URL:?DIRECT_URL is required — set in .env.production.local (Prisma Postgres direct connection string, host db.prisma.io)}"
    for _pair in DATABASE_URL=pooled.db.prisma.io DIRECT_URL=db.prisma.io; do
      _var="${_pair%%=*}"
      if [[ ! "${!_var}" =~ ^postgres(ql)?:// || "$(_db_host "${!_var}")" != "${_pair#*=}" ]]; then
        echo "ERROR: with DATABASE_PROVIDER=prisma-postgres, ${_var} must be a postgres:// URL on host ${_pair#*=}." >&2
        echo "  A prisma+postgres:// (Accelerate) URL is not supported here; see docs/knowledge/prisma-postgres.md." >&2
        exit 1
      fi
    done
    ;;
  *)
    echo "ERROR: DATABASE_PROVIDER must be 'neon' or 'prisma-postgres', got '${DATABASE_PROVIDER}'." >&2
    exit 1
    ;;
esac

# DATABASE_URL_APP: connection string of the restricted database role the
# application runs as. Written by gcp-setup.sh (scripts/db-app-role.sh).
DATABASE_URL_APP="${DATABASE_URL_APP:-}"

# AUTH_SECRET: generate-once-persist (if unset, generates and writes back to .env.production.local)
if [[ -z "${AUTH_SECRET:-}" ]]; then
  if [[ "${DRY_RUN:-false}" == "true" ]]; then
    echo "[DRY-RUN] AUTH_SECRET not set — will generate with openssl rand -base64 32 and save to .env.production.local at runtime"
    AUTH_SECRET="<DRY_RUN_AUTH_SECRET>"
  else
    AUTH_SECRET=$(openssl rand -base64 32)
    if grep -q "^AUTH_SECRET=" "${_ENV_FILE}" 2>/dev/null; then
      sed -i "s|^AUTH_SECRET=.*|AUTH_SECRET=${AUTH_SECRET}|" "${_ENV_FILE}"
    else
      echo "AUTH_SECRET=${AUTH_SECRET}" >> "${_ENV_FILE}"
    fi
    echo "[INFO] AUTH_SECRET generated and saved to .env.production.local"
  fi
  export AUTH_SECRET
fi
: "${UPSTASH_EMAIL:?UPSTASH_EMAIL is required — set in .env.production.local}"
: "${UPSTASH_API_KEY:?UPSTASH_API_KEY is required — set in .env.production.local}"
# SEED_ADMIN_EMAIL/PASSWORD: the bootstrap admin login scripts/gcp-seed.sh's
# app-migrate Job creates via `npm run db:seed-baseline` (NODE_ENV=production,
# baked into the Dockerfile). Required, not generated — these represent an
# operator's actual admin login, not a random secret — same as
# UPSTASH_EMAIL/UPSTASH_API_KEY above. Without this, seed-baseline.ts's own
# fail-fast guard (scripts/seed-baseline-credentials.ts) would reject every
# `gcp-seed.sh` run. See docs/knowledge/seed-baseline-credential-hardening.md.
: "${SEED_ADMIN_EMAIL:?SEED_ADMIN_EMAIL is required — set in .env.production.local (bootstrap admin login; see docs/knowledge/seed-baseline-credential-hardening.md)}"
: "${SEED_ADMIN_PASSWORD:?SEED_ADMIN_PASSWORD is required — set in .env.production.local (bootstrap admin login; see docs/knowledge/seed-baseline-credential-hardening.md)}"

# Optional: Prisma Accelerate retirement is a separate, unrelated concern —
# left as-is, out of scope for the Cloud SQL→Neon reconnection this file
# otherwise covers.
PRISMA_ACCELERATE_API_KEY="${PRISMA_ACCELERATE_API_KEY:-}"

# Optional: PRISMA_POOL_MAX override, forwarded to the deployed Cloud Run
# service by gcp-deploy.sh's Step 4 when set. Leave blank for this script's
# default target (a pooled endpoint) — lib/prisma-pool.ts's own default
# (5) is already sized for that. Set explicitly (to 2) only if DATABASE_URL
# above points at a direct/unpooled connection (e.g. a self-managed Cloud
# SQL instance) instead — see docs/knowledge/prisma-pool-max-tuning.md.
PRISMA_POOL_MAX="${PRISMA_POOL_MAX:-}"

# Optional: STATEMENT_TIMEOUT_MS override (default 30000, 0 disables), forwarded
# to the Cloud Run service by gcp-deploy.sh when set. The Prisma Postgres pooler
# refuses connections that send statement_timeout, so there it is always 0 (not
# sent) and any other value is an error; set the limit on the database role
# instead (docs/knowledge/prisma-postgres.md).
STATEMENT_TIMEOUT_MS="${STATEMENT_TIMEOUT_MS:-}"
if [[ "$DATABASE_PROVIDER" == "prisma-postgres" ]]; then
  STATEMENT_TIMEOUT_MS="${STATEMENT_TIMEOUT_MS:-0}"
  if [[ "$STATEMENT_TIMEOUT_MS" != "0" ]]; then
    echo "ERROR: with DATABASE_PROVIDER=prisma-postgres, STATEMENT_TIMEOUT_MS must be 0 (or blank), got '${STATEMENT_TIMEOUT_MS}'." >&2
    echo "  Its pooler refuses the parameter, and the app could not connect. Set the limit on the database role: docs/knowledge/prisma-postgres.md." >&2
    exit 1
  fi
fi

# Optional: CRON_SECRET, registered by gcp-setup.sh Step 5 as app-cron-secret
# when set (the nightly Cloud Run Job path has its own env file; see
# scripts/gcp-task-runner.sh).
CRON_SECRET="${CRON_SECRET:-}"

# Upstash global DB primary region (Step 4.5). AWS-style region name; the DB is
# created as global tier. ap-northeast-1 (Tokyo) is closest to GCP asia-northeast1.
UPSTASH_PRIMARY_REGION="${UPSTASH_PRIMARY_REGION:-ap-northeast-1}"

# Derived variables (require a working gcloud pointing at PROJECT_ID)
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
GCS_BUCKET="${GCS_BUCKET:-${PROJECT_ID}-app-uploads}"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO_NAME}/${SERVICE_NAME}:latest"
MIGRATE_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO_NAME}/${SERVICE_NAME}-migrate:latest"

# Populated in gcp-setup.sh Step 4.5 (Upstash Redis TLS URL)
REDIS_URL="${REDIS_URL:-}"

export PROJECT_ID REGION SERVICE_NAME
export SA_NAME SA_EMAIL REPO_NAME GCS_BUCKET
export IMAGE MIGRATE_IMAGE DATABASE_URL DIRECT_URL DATABASE_URL_APP REDIS_URL
export AUTH_SECRET UPSTASH_EMAIL UPSTASH_API_KEY PRISMA_ACCELERATE_API_KEY
export DATABASE_PROVIDER PRISMA_POOL_MAX STATEMENT_TIMEOUT_MS CRON_SECRET
export SEED_ADMIN_EMAIL SEED_ADMIN_PASSWORD
export UPSTASH_PRIMARY_REGION
