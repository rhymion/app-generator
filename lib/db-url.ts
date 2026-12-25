// Pins sslmode to `verify-full` when the URL requests SSL via the aliased
// modes (`prefer`, `require`, `verify-ca`). Today, node-postgres's
// pg-connection-string treats all four of prefer/require/verify-ca/verify-full
// identically (full certificate verification) and only emits a one-time
// deprecation warning for the first three. In pg-connection-string v3.0.0 /
// pg v9.0.0, those three will switch to standard libpq semantics (weaker
// verification) — `verify-full` is the one spelling guaranteed to keep
// today's strict behavior across that version bump. No-op when sslmode is
// absent (local/CI Postgres, which has no such param) or is anything else.
// See node_modules/pg-connection-string/index.js (deprecatedSslModeWarning)
// and docs/knowledge/pg-connection-string-sslmode-deprecation.md.
export function pinSslModeVerifyFull(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode === 'prefer' || sslmode === 'require' || sslmode === 'verify-ca') {
    url.searchParams.set('sslmode', 'verify-full');
  }
  return url.toString();
}

const DEFAULT_STATEMENT_TIMEOUT_MS = 30000;

/** STATEMENT_TIMEOUT_MS as a number: 30000 when unset or malformed, 0 when explicitly disabled. */
export function resolveStatementTimeoutMs(rawValue: string | undefined): number {
  const parsed = parseInt(rawValue ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_STATEMENT_TIMEOUT_MS;
}

export interface AppConnection {
  connectionString: string;
  /** Prisma's `?schema=`, which node-postgres ignores: pass it to the driver adapter instead. */
  schemaName: string | undefined;
}

/**
 * Turns DATABASE_URL into what lib/prisma.ts hands to its driver adapter.
 *
 * node-postgres sends `statement_timeout` as a startup parameter, and a connection pooler may
 * refuse a startup parameter it does not know. With STATEMENT_TIMEOUT_MS=0 the parameter is
 * therefore left out rather than sent as "0", so that setting also gets past such a pooler. The
 * server's own default then applies (PostgreSQL's is no limit). See docs/knowledge/prisma-postgres.md.
 */
export function buildAppConnection(rawUrl: string, statementTimeoutMs: string | undefined): AppConnection {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { connectionString: rawUrl, schemaName: undefined };
  }
  const schemaName = url.searchParams.get('schema') || undefined;
  if (schemaName) url.searchParams.delete('schema');
  const timeoutMs = resolveStatementTimeoutMs(statementTimeoutMs);
  if (timeoutMs > 0) url.searchParams.set('statement_timeout', String(timeoutMs));
  else url.searchParams.delete('statement_timeout');
  return { connectionString: pinSslModeVerifyFull(url.toString()), schemaName };
}
