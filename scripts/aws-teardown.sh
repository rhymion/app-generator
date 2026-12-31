#!/usr/bin/env bash
# Delete what aws-deploy.sh created, in reverse order. Kept: the attachment bucket with its files, the audit-log bucket,
# the database and a Redis that REDIS_URL names. DRY_RUN=true prints the commands.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=aws-env.sh
source "${SCRIPT_DIR}/aws-env.sh"
aws_require_account

BUCKET="$(stack_output "$FOUNDATION_STACK" AttachmentBucket)"
echo "This deletes the app '${SERVICE_NAME}' in account ${AWS_ACCOUNT_ID}, ${AWS_REGION}: service, schedule, images, secrets, logs and the ElastiCache cache, if there is one."
echo "Kept: the attachment bucket ${BUCKET:-(none)}, the audit-log bucket, the database and a Redis that REDIS_URL names."
if [[ "$DRY_RUN" != "true" ]]; then
  read -rp "Enter the service name to confirm: " _confirm
  if [[ "$_confirm" != "$SERVICE_NAME" ]]; then
    echo "Cancelled. Nothing was deleted."
    exit 1
  fi
fi
for _stack in "$SERVICE_STACK" "$MIGRATE_STACK" "$FOUNDATION_STACK"; do
  echo "Deleting ${_stack}..."
  run aws cloudformation delete-stack --stack-name "$_stack"
  run aws cloudformation wait stack-delete-complete --stack-name "$_stack"
done
[[ "$DRY_RUN" == "true" ]] || echo "Done. To delete the files too: aws s3 rb s3://${BUCKET} --force"
