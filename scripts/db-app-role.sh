#!/usr/bin/env bash
# Helpers for the connection string of the restricted application role (Issue #1552), sourced by vercel-setup.sh and
# gcp-setup.sh. They only build and record the string: the role itself is created, and its password set, by the deploy
# (scripts/db-post-migrate.ts), which connects as the owner.
# The caller must define _ENV_FILE and have sourced it.
#
# No password reaches a command line or the output: values are read and written with shell builtins only, so they do not
# appear in `ps`, and every message names the variable, never its value.
# See docs/knowledge/audit-log-append-only.md, "The restricted application role".

APP_DB_ROLE="${AUDIT_LOG_APP_ROLE:-app_runtime}"
if [[ ! "$APP_DB_ROLE" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
  echo "ERROR: AUDIT_LOG_APP_ROLE must be lower-case letters, digits and underscores (found '${APP_DB_ROLE}')." >&2
  exit 1
fi

# Every variable that may hold the role's connection string. *_PREPARED: the role is prepared, but the application still
# connects as the owner.
_APP_URL_VARS=(DATABASE_URL_APP DATABASE_URL_APP_PROD DATABASE_URL_APP_PROD_PREPARED DATABASE_URL_APP_STAGING DATABASE_URL_APP_STAGING_PREPARED)

# _db_url_user URL / _db_url_endpoint URL: the user, and "host:port/database" without user, password or parameters.
_db_url_user() {
  local rest="${1#*://}"
  rest="${rest%%/*}"
  [[ "$rest" == *@* ]] || return 0
  rest="${rest%@*}"
  printf '%s' "${rest%%:*}"
}
_db_url_endpoint() {
  local rest="${1#*://}" authority path
  authority="${rest%%/*}"
  path="${rest#"$authority"}"
  printf '%s%s' "${authority##*@}" "${path%%\?*}"
}

# _app_role_url BASE_URL PASSWORD: BASE_URL with the role's user and password.
_app_role_url() {
  local scheme="${1%%://*}" rest="${1#*://}" authority
  authority="${rest%%/*}"
  printf '%s://%s:%s@%s%s' "$scheme" "$APP_DB_ROLE" "$2" "${authority##*@}" "${rest#"$authority"}"
}

# _env_file_set NAME VALUE: write NAME="VALUE" to _ENV_FILE (an empty VALUE removes the line) and export it.
_env_file_set() {
  local name="$1" value="$2" escaped line content="" found=false
  escaped="${value//\\/\\\\}"
  escaped="${escaped//\$/\\\$}"
  escaped="${escaped//\`/\\\`}"
  escaped="${escaped//\"/\\\"}"
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "${name}="* ]]; then
      [[ -z "$value" || "$found" == "true" ]] && continue
      line="${name}=\"${escaped}\""
      found=true
    fi
    content+="${line}"$'\n'
  done <"$_ENV_FILE"
  [[ -n "$value" && "$found" == "false" ]] && content+="${name}=\"${escaped}\""$'\n'
  # Complete the new file first, so an interrupted run cannot truncate the one that holds every secret.
  local tmp file
  file="$(readlink -f "$_ENV_FILE")"
  tmp="$(mktemp "${file}.XXXXXX")"
  chmod 600 "$tmp"
  printf '%s' "$content" >"$tmp"
  mv "$tmp" "$file"
  export "${name}=${value}"
}

# _app_role_ensure_url NAME BASE_URL: make NAME hold the role's connection string for the database of BASE_URL. An
# existing value is kept, so a re-run never changes the password. The same database reached by the other deploy path
# shares the role, so its string is reused. Otherwise a new password is generated.
_app_role_ensure_url() {
  local name="$1" base="$2" var endpoint password
  endpoint="$(_db_url_endpoint "$base")"
  if [[ -n "${!name:-}" ]]; then
    echo "  [SKIP] ${name} is already set; its password is kept."
    if [[ "$(_db_url_endpoint "${!name}")" != "$endpoint" ]]; then
      echo "  WARNING: ${name} names another host or database than the owner's pooled connection string. Correct it in .env.production.local if the database has moved." >&2
    fi
    return 0
  fi
  if [[ "$(_db_url_user "$base")" == "$APP_DB_ROLE" ]]; then
    _env_file_set "$name" "$base"
    echo "  ${name}: the application already connects as ${APP_DB_ROLE}; recorded that connection string."
    return 0
  fi
  for var in "${_APP_URL_VARS[@]}"; do
    if [[ -n "${!var:-}" && "$(_db_url_endpoint "${!var}")" == "$endpoint" && "$(_db_url_user "${!var}")" == "$APP_DB_ROLE" ]]; then
      _env_file_set "$name" "${!var}"
      echo "  ${name}: the same database as ${var}; its password is reused."
      return 0
    fi
  done
  command -v openssl >/dev/null || { echo "ERROR: Required command not found: openssl (needed to generate a password)" >&2; exit 1; }
  password="$(openssl rand -hex 32)"
  _env_file_set "$name" "$(_app_role_url "$base" "$password")"
  echo "  ${name}: generated a password for ${APP_DB_ROLE} and saved the connection string to .env.production.local."
}

# _app_role_rotate_url NAME: a new password in NAME and in every other variable for the same database.
_app_role_rotate_url() {
  local name="$1" var endpoint password old
  old="${!name:-}"
  if [[ -z "$old" ]]; then
    echo "ERROR: ROTATE_APP_ROLE_PASSWORD: ${name} is not set, so there is no password to rotate." >&2
    return 1
  fi
  endpoint="$(_db_url_endpoint "$old")"
  command -v openssl >/dev/null || { echo "ERROR: Required command not found: openssl (needed to generate a password)" >&2; exit 1; }
  password="$(openssl rand -hex 32)"
  for var in "${_APP_URL_VARS[@]}"; do
    if [[ -n "${!var:-}" && "$(_db_url_endpoint "${!var}")" == "$endpoint" ]]; then
      _env_file_set "$var" "$(_app_role_url "${!var}" "$password")"
      echo "  ${var}: new password saved to .env.production.local. The database still has the old one."
    fi
  done
}
