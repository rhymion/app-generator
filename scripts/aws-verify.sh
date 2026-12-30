#!/usr/bin/env bash
# Read-only check of a deployed AWS app's security configuration, like gcp-verify.sh. Run it after each deployment.
# It never changes anything and never reads a secret's value; the output is PASS/FAIL per setting, without values.
# Settings (environment or .env.production.local, read, not sourced): SERVICE_NAME, AWS_REGION, AUDIT_LOG_S3_BUCKET.
# Exit status: 0 all passed, 1 a check failed, 2 usage or setup error.
set -euo pipefail

_VERIFY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy-verify-common.sh
source "${_VERIFY_DIR}/deploy-verify-common.sh"

verify_require_cli aws 'aws sso login or aws configure'
SERVICE_NAME="$(verify_env_value SERVICE_NAME)"
SERVICE_NAME="${SERVICE_NAME:-app}"
AWS_REGION="$(verify_env_value AWS_REGION)"
export AWS_REGION="${AWS_REGION:-ap-northeast-1}" AWS_PAGER=""
export AWS_DEFAULT_REGION="$AWS_REGION"
AUDIT_LOG_S3_BUCKET="$(verify_env_value AUDIT_LOG_S3_BUCKET)"

output_of() {
  aws cloudformation describe-stacks --stack-name "${SERVICE_NAME}-foundation" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text 2>/dev/null || true
}

check_bucket() {
  local label="$1" bucket="$2" flags
  flags="$(aws s3api get-public-access-block --bucket "$bucket" --output text --query \
    'PublicAccessBlockConfiguration.[BlockPublicAcls,IgnorePublicAcls,BlockPublicPolicy,RestrictPublicBuckets]' 2>/dev/null || true)"
  if [[ "$(tr -s '\t ' ' ' <<<"$flags")" == "True True True True" ]]; then
    verify_pass "${label}.public_access_block"
  else
    verify_fail "${label}.public_access_block" "not fully enabled, or not readable with the signed-in account"
  fi
}

for name in foundation migrate service; do
  status="$(aws cloudformation describe-stacks --stack-name "${SERVICE_NAME}-${name}" \
    --query 'Stacks[0].StackStatus' --output text 2>/dev/null || true)"
  case "$status" in
    CREATE_COMPLETE | UPDATE_COMPLETE) verify_pass "stack ${name}" ;;
    *) verify_fail "stack ${name}" "${status:-not found or not readable}" ;;
  esac
done

bucket="$(output_of AttachmentBucket)"
if [[ -n "$bucket" && "$bucket" != "None" ]]; then
  check_bucket attachment_bucket "$bucket"
else
  verify_fail attachment_bucket "not found"
fi
if [[ -n "$AUDIT_LOG_S3_BUCKET" ]]; then
  check_bucket audit_log_bucket "$AUDIT_LOG_S3_BUCKET"
  lock="$(aws s3api get-object-lock-configuration --bucket "$AUDIT_LOG_S3_BUCKET" \
    --query ObjectLockConfiguration.ObjectLockEnabled --output text 2>/dev/null || true)"
  if [[ "$lock" == "Enabled" ]]; then verify_pass audit_log_bucket.object_lock; else verify_fail audit_log_bucket.object_lock "not enabled"; fi
else
  verify_info "audit_log_bucket not configured (AUDIT_LOG_S3_BUCKET unset); skipped"
fi

for key in AppSecretArn JobSecretArn; do
  arn="$(output_of "$key")"
  versions=""
  if [[ -n "$arn" && "$arn" != "None" ]]; then
    versions="$(aws secretsmanager describe-secret --secret-id "$arn" --query VersionIdsToStages --output json 2>/dev/null || true)"
  fi
  if [[ "$versions" == *AWSCURRENT* ]]; then
    verify_pass "secret ${key} has a value"
  else
    verify_fail "secret ${key}" "missing or empty"
  fi
done

verify_finish
