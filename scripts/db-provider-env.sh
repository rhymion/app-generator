#!/usr/bin/env bash
# The database settings of a container deployment, sourced by gcp-env.sh, aws-deploy.sh and azure-deploy.sh once
# .env.production.local is loaded: sets defaults and stops at a combination that cannot work. Messages never contain a URL.

# DATABASE_PROVIDER: which managed Postgres the deployment uses, `neon`
# (default) or `prisma-postgres`. Neither is provisioned here. DATABASE_URL is
# the pooled endpoint for app runtime queries; DIRECT_URL is the unpooled
# endpoint required by the migration job's `prisma migrate deploy` — see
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

# Optional: STATEMENT_TIMEOUT_MS override (default 30000, 0 disables), forwarded
# to the service by the deploy script when set. The Prisma Postgres pooler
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
