// What scripts/check-db-connection.ts says about statement_timeout. See docs/knowledge/prisma-postgres.md.

/**
 * Advice for a failed connect, or undefined when the message does not point at the statement_timeout startup parameter.
 * Prisma Postgres' pooler answers it with "Failed to connect to upstream database"; other poolers name the parameter.
 */
export function connectErrorHint(message: string, wantedMs: number): string | undefined {
  if (wantedMs === 0 || !/startup parameter|upstream database/i.test(message)) return undefined;
  return 'The pooler probably refuses statement_timeout. Set STATEMENT_TIMEOUT_MS=0 (it is then not sent) and run this again.';
}

/**
 * `wantedMs` is what the app asks for (0: nothing is sent), `actualMs` and `source` are the session's row in pg_settings.
 * No limit at all is a warning, not a failure: it is what STATEMENT_TIMEOUT_MS=0 asks for unless the server sets one.
 */
export function reportStatementTimeout(wantedMs: number, actualMs: number, source: string): { ok: boolean; line: string } {
  const actual = `${actualMs === 0 ? 'no limit' : `${actualMs} ms`} (source: ${source})`;
  if (wantedMs > 0 && actualMs !== wantedMs) {
    return { ok: false, line: `FAIL statement_timeout: asked for ${wantedMs} ms, the session has ${actual}. The parameter was dropped.` };
  }
  if (actualMs === 0) {
    return { ok: true, line: `WARN statement_timeout: ${actual}. The app sends none and the server sets none, so a statement can run without limit.` };
  }
  return { ok: true, line: `OK   statement_timeout: ${actual}` };
}
