#!/usr/bin/env bash
# Settings and helpers shared by aws-deploy.sh, aws-seed.sh and aws-teardown.sh. Source it; do not run it.
# See docs/knowledge/aws-deployment.md.
set -euo pipefail

_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
PROJECT_ROOT="$(cd "${_SCRIPT_DIR}/.." && pwd)"
_ENV_FILE="${PROJECT_ROOT}/.env.production.local"

if [[ ! -f "$_ENV_FILE" ]]; then
  echo "ERROR: .env.production.local not found at ${_ENV_FILE}" >&2
  echo "  Copy .env.aws.production.local.example to .env.production.local and fill in values." >&2
  exit 1
fi
# The file holds secrets; keep it readable by the owner only.
chmod 600 "$_ENV_FILE"
set -a
# shellcheck disable=SC1090
source "$_ENV_FILE"
set +a

DRY_RUN="${DRY_RUN:-false}"
# REGION is the GCP scripts' setting, so AWS has its own.
AWS_REGION="${AWS_REGION:-ap-northeast-1}"
export AWS_REGION AWS_DEFAULT_REGION="$AWS_REGION" AWS_PAGER=""
SERVICE_NAME="${SERVICE_NAME:-app}"
if [[ ! "$SERVICE_NAME" =~ ^[a-z][a-z0-9-]{0,30}$ ]]; then
  echo "ERROR: SERVICE_NAME must be at most 31 lower-case letters, digits and hyphens, starting with a letter (found '${SERVICE_NAME}')." >&2
  exit 1
fi
# The account is never taken from whatever the CLI happens to be signed in to.
: "${AWS_ACCOUNT_ID:?AWS_ACCOUNT_ID is required — set the 12-digit account id to deploy to in .env.production.local}"

FOUNDATION_STACK="${SERVICE_NAME}-foundation"
MIGRATE_STACK="${SERVICE_NAME}-migrate"
SERVICE_STACK="${SERVICE_NAME}-service"

# Run a command that changes something; in DRY_RUN only print it.
run() {
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[DRY-RUN]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

# DRY_RUN makes no call at all, so it needs no credentials.
aws_require_account() {
  local cmd account
  [[ "$DRY_RUN" == "true" ]] && return 0
  for cmd in aws python3 "$@"; do
    command -v "$cmd" >/dev/null || { echo "ERROR: Required command not found: ${cmd}" >&2; exit 1; }
  done
  account="$(aws sts get-caller-identity --query Account --output text)"
  if [[ "$account" != "$AWS_ACCOUNT_ID" ]]; then
    echo "ERROR: the AWS CLI is signed in to account ${account}, but AWS_ACCOUNT_ID is ${AWS_ACCOUNT_ID}." >&2
    exit 1
  fi
}

# stack_output STACK KEY: the output, or nothing when the stack or the output does not exist. Any other error stops.
stack_output() {
  local out
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '<%s>' "$2"
    return 0
  fi
  if ! out="$(aws cloudformation describe-stacks --stack-name "$1" \
      --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text 2>&1)"; then
    [[ "$out" == *"does not exist"* ]] && return 0
    echo "$out" >&2
    return 1
  fi
  [[ "$out" == "None" ]] || printf '%s' "$out"
}

# Sets VPC_ID, VPC_CIDR and SUBNET_IDS (comma-separated, sorted so that a re-run is no change).
aws_resolve_network() {
  local ids
  if [[ "$DRY_RUN" == "true" ]]; then
    VPC_ID="<VPC>" VPC_CIDR="<VPC-CIDR>" SUBNET_IDS="${AWS_SUBNET_IDS:-<SUBNETS>}"
    return 0
  fi
  if [[ -n "${AWS_SUBNET_IDS:-}" ]]; then
    read -r -a ids <<<"${AWS_SUBNET_IDS//,/ }"
    VPC_ID="$(aws ec2 describe-subnets --subnet-ids "${ids[@]}" --query 'Subnets[].VpcId' --output text | tr '\t' '\n' | sort -u)"
    if [[ "$VPC_ID" == *$'\n'* ]]; then
      echo "ERROR: AWS_SUBNET_IDS names subnets of more than one VPC." >&2
      exit 1
    fi
    SUBNET_IDS="$(printf '%s\n' "${ids[@]}" | sort | paste -sd, -)"
  else
    VPC_ID="$(aws ec2 describe-vpcs --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)"
    if [[ -z "$VPC_ID" || "$VPC_ID" == "None" ]]; then
      echo "ERROR: ${AWS_REGION} has no default VPC. Set AWS_SUBNET_IDS in .env.production.local, or run: aws ec2 create-default-vpc" >&2
      exit 1
    fi
    SUBNET_IDS="$(aws ec2 describe-subnets --filters "Name=vpc-id,Values=${VPC_ID}" Name=default-for-az,Values=true \
      --query 'Subnets[].SubnetId' --output text | tr '\t' '\n' | sort | paste -sd, -)"
  fi
  if [[ "$SUBNET_IDS" != *,* ]]; then
    echo "ERROR: ECS Express Mode needs subnets in at least two availability zones (found: ${SUBNET_IDS:-none})." >&2
    exit 1
  fi
  VPC_CIDR="$(aws ec2 describe-vpcs --vpc-ids "$VPC_ID" --query 'Vpcs[0].CidrBlock' --output text)"
}

# aws_run_migrate_task OVERRIDES_JSON: one execution of the migrate task; fails unless its container exits 0.
# `aws ecs wait tasks-stopped` is not used: it succeeds whatever the exit code and gives up after 10 minutes.
aws_run_migrate_task() {
  local definition cluster group log_group network task failure status exit_code reason deadline
  definition="$(stack_output "$MIGRATE_STACK" MigrateTaskArn)"
  cluster="$(stack_output "$FOUNDATION_STACK" ClusterName)"
  group="$(stack_output "$FOUNDATION_STACK" JobSecurityGroup)"
  log_group="$(stack_output "$FOUNDATION_STACK" LogGroup)"
  if [[ -z "$definition" || -z "$cluster" ]]; then
    echo "ERROR: the migrate task does not exist. Run scripts/aws-deploy.sh first." >&2
    return 1
  fi
  network="awsvpcConfiguration={subnets=[${SUBNET_IDS}],securityGroups=[${group}],assignPublicIp=${AWS_ASSIGN_PUBLIC_IP:-ENABLED}}"
  local cmd=(aws ecs run-task --cluster "$cluster" --launch-type FARGATE --task-definition "$definition"
    --network-configuration "$network" --overrides "$1" --query '[tasks[0].taskArn, failures[0].reason]' --output text)
  if [[ "$DRY_RUN" == "true" ]]; then
    run "${cmd[@]}"
    return 0
  fi
  read -r task failure <<<"$("${cmd[@]}")"
  if [[ -z "$task" || "$task" == "None" ]]; then
    echo "ERROR: ECS did not start the task: ${failure:-unknown reason}" >&2
    return 1
  fi
  echo "  Task: ${task}"
  deadline=$((SECONDS + ${AWS_JOB_TIMEOUT_MINUTES:-60} * 60))
  while true; do
    IFS=$'\t' read -r status exit_code reason <<<"$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task" \
      --query 'tasks[0].[lastStatus, containers[0].exitCode, stoppedReason]' --output text)"
    [[ "$status" == "STOPPED" ]] && break
    if ((SECONDS >= deadline)); then
      echo "ERROR: the task is still running after ${AWS_JOB_TIMEOUT_MINUTES:-60} minutes. It was not stopped; check it before the next deploy." >&2
      return 1
    fi
    sleep "${AWS_POLL_SECONDS:-5}"
  done
  if [[ "$exit_code" != "0" ]]; then
    echo "ERROR: the task failed (exit code ${exit_code}): ${reason}" >&2
    echo "  Log: aws logs tail ${log_group} --region ${AWS_REGION} --log-stream-name-prefix migrate --since 1h" >&2
    return 1
  fi
}
