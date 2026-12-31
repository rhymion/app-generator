#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/gcp-env.sh"

DRY_RUN=${DRY_RUN:-false}

run() {
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] $*"
  else
    "$@"
  fi
}

# ─── Banner ───────────────────────────────────────────────────────────────────
echo ""
echo "================================================================="
echo "  GCP Project Teardown Script"
echo "================================================================="
echo "  Target PROJECT_ID : ${PROJECT_ID}"
echo "  SERVICE_NAME      : ${SERVICE_NAME}"
echo "  REGION            : ${REGION}"
echo "================================================================="
echo ""

# ─── Safety Guard 1: Verify project exists ──────────────────────────────────
echo "[1/5] Verifying project exists..."
if ! gcloud projects describe "${PROJECT_ID}" --quiet 2>/dev/null; then
  echo "ERROR: Project '${PROJECT_ID}' not found. Aborting."
  exit 1
fi
echo "  OK: Project exists."

# ─── Safety Guard 2: Billing confirmation ────────────────────────────────────
echo ""
echo "[2/5] Checking billing account..."
gcloud billing projects describe "${PROJECT_ID}" || true
echo ""

# ─── Safety Guard 3: Deletion confirmation (yes/no) ─────────────────────────
echo "[3/5] Deletion confirmation (step 1)"
read -rp "Are you sure you want to DELETE ${PROJECT_ID}? (yes/no): " confirm
if [[ "${confirm}" != "yes" ]]; then
  echo "Cancelled. Exiting."
  exit 0
fi

# ─── Safety Guard 4: PROJECT_ID re-entry confirmation ────────────────────────
echo ""
echo "[4/5] Deletion confirmation (step 2)"
read -rp "Enter PROJECT_ID to confirm deletion: " confirm_id
if [[ "${confirm_id}" != "${PROJECT_ID}" ]]; then
  echo "ERROR: Input does not match. Aborting."
  exit 1
fi

# ─── Redis cleanup ────────────────────────────────────────────────────────────
echo ""
echo "[5/5] Redis cleanup..."
# A Memorystore instance would go with the project, but only after the 30 days in which the project can be restored.
if [[ -n "$(gcloud redis instances describe "$REDIS_INSTANCE" --region="$REGION" --format='value(name)' --quiet 2>/dev/null || true)" ]]; then
  echo "  Deleting the Memorystore instance ${REDIS_INSTANCE} (takes some minutes)..."
  run gcloud redis instances delete "$REDIS_INSTANCE" --region="$REGION" --quiet
else
  echo "  No Memorystore instance ${REDIS_INSTANCE}."
fi
# An Upstash database is shared with other deployments (vercel-setup.sh uses the same one), so it always stays.
if [[ "$REDIS_PROVIDER" == "upstash" ]]; then
  echo "  The Upstash database ${SERVICE_NAME}-redis is not deleted: other deployments can share it. If nothing else uses it, delete it in the Upstash console."
elif [[ -n "${REDIS_URL:-}" ]]; then
  echo "  The Redis that REDIS_URL names is not deleted: it was not created by these scripts."
fi

# ─── GCP project deletion ─────────────────────────────────────────────────────
echo ""
echo "Deleting GCP project '${PROJECT_ID}'..."
echo "(Will be permanently deleted after a 30-day soft-delete period)"
run gcloud projects delete "${PROJECT_ID}" --quiet

echo ""
echo "================================================================="
echo "  GCP Project deletion complete"
echo "================================================================="
echo ""
echo "[Manual action required] Delete Prisma Accelerate connection (persists after GCP deletion):"
echo "  1. Log in to https://console.prisma.io"
echo "  2. Select the target project → Delete"
echo "  (Safe to leave if no billing is incurred)"
echo ""
