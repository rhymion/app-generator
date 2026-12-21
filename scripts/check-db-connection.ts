// Read-only check of the database in DATABASE_URL, over the connection the app itself would open
// (npm run db:check-connection). Run it once against a new managed database, before the first deploy.
// It answers what a provider's documentation may leave open: whether the pooler accepts the
// statement_timeout startup parameter, whether pg_trgm is available, whether a restricted role can be
// created, and how long a round trip takes from here. Exit status: 0 usable, 1 not usable.
// See docs/knowledge/prisma-postgres.md. No connection string is printed.
import path from 'node:path';
import { loadEnvConfig } from '@next/env';
loadEnvConfig(path.resolve(process.cwd()), process.env.NODE_ENV !== 'production');
import { Client } from 'pg';
import { buildAppConnection, resolveStatementTimeoutMs } from '../lib/db-url';

const ROUND_TRIPS = 20;

async function main(): Promise<number> {
  const rawUrl = process.env.DATABASE_URL;
  if (!rawUrl) throw new Error('DATABASE_URL is required.');
  const { connectionString } = buildAppConnection(rawUrl, process.env.STATEMENT_TIMEOUT_MS);
  const client = new Client({ connectionString, connectionTimeoutMillis: 15_000 });
  try {
    await client.connect();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`FAIL connect: ${message}`);
    if (message.includes('startup parameter')) {
      console.error('  The pooler refuses statement_timeout. Set STATEMENT_TIMEOUT_MS=0 (no limit is sent) and run this again.');
    }
    return 1;
  }
  let ok = true;
  try {
    const { rows } = await client.query<{ version: string; timeout_ms: number; trgm: boolean; can_create_role: boolean }>(`
      SELECT current_setting('server_version') AS version,
             (SELECT setting::int FROM pg_settings WHERE name = 'statement_timeout') AS timeout_ms,
             EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm') AS trgm,
             (SELECT rolcreaterole OR rolsuper FROM pg_roles WHERE rolname = current_user) AS can_create_role`);
    const [db] = rows;
    console.log(`OK   connected: PostgreSQL ${db.version}`);

    const wanted = resolveStatementTimeoutMs(process.env.STATEMENT_TIMEOUT_MS);
    if (wanted > 0 && db.timeout_ms !== wanted) {
      ok = false;
      console.error(`FAIL statement_timeout: asked for ${wanted} ms, the session has ${db.timeout_ms} ms. The parameter was dropped.`);
    } else {
      console.log(`OK   statement_timeout: ${db.timeout_ms === 0 ? 'no limit' : `${db.timeout_ms} ms`}`);
    }

    if (db.trgm) console.log('OK   pg_trgm is available');
    else {
      ok = false;
      console.error('FAIL pg_trgm is not available; search needs it');
    }

    // The attribute only: a provider can still refuse CREATE ROLE (Prisma Postgres documents that it does).
    console.log(`INFO role attribute that allows CREATE ROLE: ${db.can_create_role ? 'yes' : 'no'}`);

    const times: number[] = [];
    for (let i = 0; i < ROUND_TRIPS; i++) {
      const start = performance.now();
      await client.query('SELECT 1');
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    console.log(`INFO round trip from this machine: median ${times[ROUND_TRIPS / 2].toFixed(1)} ms over ${ROUND_TRIPS} queries`);
  } finally {
    await client.end();
  }
  return ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
