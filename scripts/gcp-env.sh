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
# DATABASE_PROVIDER, DATABASE_URL, DIRECT_URL and STATEMENT_TIMEOUT_MS: defaults and checks shared with the AWS scripts.
# shellcheck source=db-provider-env.sh
source "${_SCRIPT_DIR}/db-provider-env.sh"

# DATABASE_URL_APP: connection string of the restricted database role the
# application runs as. Written by gcp-setup.sh (scripts/db-app-role.sh).
DATABASE_URL_APP="${DATABASE_URL_APP:-}"

# AUTH_SECRET: generate-once-persist (if unset, generates and writes back to .env.production.local)
if [[ -z "${AUTH_SECRET:-}" ]]; then
  if [[ "${DRY_RUN:-false}" == "true" ]]; then
    echo "[DRY-RUN] AUTH_SECRET not set — will generate with openssl rand -base64 32 and save to .env.production.local at runtime"
    AUTH_SECRET="<DRY_RUN_AUTH_SECRET>"
  else
    command -v openssl >/dev/null || { echo "ERROR: Required command not found: openssl (needed to generate AUTH_SECRET)" >&2; exit 1; }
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
# Redis, for the rate limits. Memorystore (created by gcp-setup.sh) unless another service is named explicitly:
#   REDIS_URL                          any Redis with a rediss:// address, used as it is
#   UPSTASH_EMAIL and UPSTASH_API_KEY  an Upstash database, created by gcp-setup.sh
# See docs/knowledge/cloud-providers.md, "Redis".
REDIS_URL="${REDIS_URL:-}"
UPSTASH_EMAIL="${UPSTASH_EMAIL:-}"
UPSTASH_API_KEY="${UPSTASH_API_KEY:-}"
if [[ -n "$REDIS_URL" ]]; then
  if [[ "$REDIS_URL" != rediss://* ]]; then
    echo "ERROR: REDIS_URL must start with rediss:// (TLS). Leave it blank to have Memorystore created." >&2
    exit 1
  fi
  REDIS_PROVIDER=external
elif [[ -n "$UPSTASH_EMAIL" && -n "$UPSTASH_API_KEY" ]]; then
  REDIS_PROVIDER=upstash
elif [[ -n "$UPSTASH_EMAIL$UPSTASH_API_KEY" ]]; then
  echo "ERROR: set both UPSTASH_EMAIL and UPSTASH_API_KEY to use Upstash, or neither to use Memorystore." >&2
  exit 1
else
  REDIS_PROVIDER=memorystore
fi
REDIS_INSTANCE="${SERVICE_NAME}-redis"
# The VPC network through which Cloud Run reaches Memorystore, and its subnet in REGION (/26 or larger).
GCP_NETWORK="${GCP_NETWORK:-default}"
GCP_SUBNET="${GCP_SUBNET:-$GCP_NETWORK}"
# SEED_ADMIN_EMAIL/PASSWORD: the bootstrap admin login scripts/gcp-seed.sh's
# app-migrate Job creates via `npm run db:seed-baseline` (NODE_ENV=production,
# baked into the Dockerfile). Required, not generated — these represent an
# operator's actual admin login, not a random secret. Without this, seed-baseline.ts's own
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

export PROJECT_ID REGION SERVICE_NAME
export SA_NAME SA_EMAIL REPO_NAME GCS_BUCKET
export IMAGE MIGRATE_IMAGE DATABASE_URL DIRECT_URL DATABASE_URL_APP REDIS_URL
export AUTH_SECRET UPSTASH_EMAIL UPSTASH_API_KEY PRISMA_ACCELERATE_API_KEY
export DATABASE_PROVIDER PRISMA_POOL_MAX STATEMENT_TIMEOUT_MS CRON_SECRET
export SEED_ADMIN_EMAIL SEED_ADMIN_PASSWORD
export UPSTASH_PRIMARY_REGION REDIS_PROVIDER REDIS_INSTANCE GCP_NETWORK GCP_SUBNET
