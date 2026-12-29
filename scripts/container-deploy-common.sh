#!/usr/bin/env bash
# Steps that aws-deploy.sh and azure-deploy.sh share. Source it after aws-env.sh or azure-env.sh (which define `run`),
# db-provider-env.sh and db-app-role.sh; do not run it. The cloud-specific parts stay in the two scripts.

# container_check_settings NAME_OF_URL_SETTING: stop at a setting that cannot work, before anything is changed.
container_check_settings() {
  local var url_setting="$1"
  : "${SEED_ADMIN_EMAIL:?SEED_ADMIN_EMAIL is required — the first administrator login, used by the seed script}"
  : "${SEED_ADMIN_PASSWORD:?SEED_ADMIN_PASSWORD is required — the first administrator login, used by the seed script}"
  if [[ -n "${!url_setting:-}" && "${!url_setting}" != https://* ]]; then
    echo "ERROR: ${url_setting} must start with https://." >&2
    exit 1
  fi
  # The app refuses a plain connection on a hosted platform (lib/transport-security.ts).
  for var in DATABASE_URL DIRECT_URL; do
    if [[ ! "${!var}" =~ [?\&]sslmode=(require|verify-ca|verify-full)(\&|$) ]]; then
      echo "ERROR: ${var} must use TLS: add sslmode=require (or verify-full) to the connection string." >&2
      exit 1
    fi
  done
  if [[ ! -f "${PROJECT_ROOT}/Dockerfile" ]]; then
    echo "ERROR: no Dockerfile. Set x-cloud in code_generator/json_schema.yaml and run npm run generate-code." >&2
    exit 1
  fi
}

# Generated once and kept: a new value signs every user out and makes encrypted columns unreadable.
container_ensure_auth_secret() {
  [[ -z "${AUTH_SECRET:-}" ]] || return 0
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] AUTH_SECRET is not set: would generate one and save it to .env.production.local"
  else
    _env_file_set AUTH_SECRET "$(openssl rand -base64 32)"
    echo "AUTH_SECRET generated and saved to .env.production.local. Keep it."
  fi
}

# registry_docker_config REGISTRY: a Docker configuration in $TMP/docker that keeps the registry password there. Docker
# Desktop's store on WSL (Windows Credential Manager) refuses a password as long as these registries' (Issue #1569). Only
# login and push use it; builds keep the user's plugins and logins. The user's Docker context (which daemon to talk to)
# still applies. The empty entry for the registry keeps Docker from choosing a credential helper it finds on PATH.
registry_docker_config() {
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

# build_and_push_images SERVICE_IMAGE JOB_IMAGE
# The service runs the slim last stage. The jobs need the Prisma CLI and tsx, which only the builder stage has.
build_and_push_images() {
  local var build image args=()
  # Branding (lib/site-config.ts) is inlined by `next build`, so it goes to the image build, not to the service.
  for var in NEXT_PUBLIC_APP_TITLE NEXT_PUBLIC_APP_HEADER_TITLE NEXT_PUBLIC_APP_COPYRIGHT \
    NEXT_PUBLIC_APP_ICON NEXT_PUBLIC_APP_HEADER_ICON; do
    args+=(--build-arg "${var}=${!var:-}")
  done
  # The containers run on x86-64; without --platform an Apple silicon machine would build ARM images that cannot start.
  build=(docker build --platform linux/amd64 -f "${PROJECT_ROOT}/Dockerfile" "${args[@]}")
  run "${build[@]}" --target builder -t "$2" "$PROJECT_ROOT"
  run "${build[@]}" -t "$1" "$PROJECT_ROOT"
  for image in "$2" "$1"; do
    run env "DOCKER_CONFIG=${TMP}/docker" docker push "$image"
  done
}

# container_job_variables USE_APP_ROLE: sets JOB_VARS (names of the variables of the migration job) and APP_ROLE_IN_USE,
# and creates the connection string of the restricted role when it is missing.
# shellcheck disable=SC2034 # the deploy scripts read APP_ROLE_IN_USE
container_job_variables() {
  local var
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
    [[ "$1" == "false" ]] || APP_ROLE_IN_USE=true
  fi
  for var in AUDIT_LOG_AUTO_APPLY AUDIT_LOG_APP_ROLE; do
    if [[ -n "${!var:-}" ]]; then JOB_VARS+=("$var"); fi
  done
}

# container_app_variables NAME_OF_LIST_SETTING [NAME...]: sets APP_VARS, the names of the variables the app gets: the
# common ones and the given ones that have a value, and those the setting names (space-separated).
container_app_variables() {
  local var setting="$1" extra
  shift
  APP_VARS=(DATABASE_URL AUTH_SECRET)
  for var in REDIS_URL GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET SMTP_URL MAIL_FROM CRON_SECRET \
    STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET AUTH_SECRET_PREVIOUS AUTH_ALLOWED_HOSTS AUTH_ALLOWED_DOMAINS \
    REGISTRATION_ALLOWED_DOMAINS MFA_REQUIRED_ROLES PASSWORD_BREACH_CHECK TRUSTED_PROXY_HOPS PRISMA_POOL_MAX STATEMENT_TIMEOUT_MS "$@"; do
    if [[ -n "${!var:-}" ]]; then APP_VARS+=("$var"); fi
  done
  read -r -a extra <<<"${!setting:-}"
  for var in "${extra[@]}"; do
    case "$var" in
      NODE_ENV | PORT | HOSTNAME | DEPLOY_PLATFORM | AUTH_URL | AUTH_TRUST_HOST | ATTACHMENT_* | AUDIT_LOG_AZURE_* | AUDIT_LOG_STORAGE_DIR | DIRECT_URL | DATABASE_URL_APP | AWS_* | AZURE_* | SEED_ADMIN_*)
        echo "ERROR: ${setting} must not name ${var}: the deployment sets it, or the app must not have it." >&2
        exit 1 ;;
    esac
    if [[ ! "$var" =~ ^[A-Z][A-Z0-9_]*$ || -z "${!var:-}" ]]; then
      echo "ERROR: ${setting} names ${var}, which is not set in .env.production.local." >&2
      exit 1
    fi
    export "${var?}"
    APP_VARS+=("$var")
  done
  echo "  Variables of the app: ${APP_VARS[*]}"
  if [[ -z "${REDIS_URL:-}" ]]; then
    echo "WARNING: REDIS_URL is not set, so every container counts rate limits on its own." >&2
  fi
}
