// The step after the migrations, on every deploy (npm run db:post-migrate): makes audit_log append-only. It checks
// the real database and sets only what is missing.
// Any failure exits 1, which stops the deploy: scripts/db-create.sh (Vercel) and the app-migrate Job (GCP) run it before
// the new version goes live. Connects as the table owner (DIRECT_URL, else DATABASE_URL).
//
// See docs/knowledge/audit-log-append-only.md, "What every deploy does".
import path from 'node:path';
import { loadEnvConfig } from '@next/env';
loadEnvConfig(path.resolve(process.cwd()), process.env.NODE_ENV !== 'production');
import { Client } from 'pg';
import { ensureAuditLogAppendOnly } from '../lib/audit-log-integrity/ensure';
import { pinSslModeVerifyFull } from '../lib/db-url';

const log = (line: string) => console.log(`[db:post-migrate] ${line}`);

/** One deploy at a time. */
async function lockDeployStep(client: Client): Promise<void> {
  for (let second = 0; second < 600; second += 1) {
    const { rows } = await client.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock(hashtext('app-generator:db-post-migrate')) AS locked`);
    if (rows[0].locked) return;
    if (second === 0) log('waiting for another deploy to finish this step');
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('another deploy has held this step for 10 minutes');
}

async function main(): Promise<void> {
  const ownerUrl = process.env.DIRECT_URL || process.env.DATABASE_URL;
  if (!ownerUrl) throw new Error('DIRECT_URL or DATABASE_URL is required.');
  const client = new Client({ connectionString: pinSslModeVerifyFull(ownerUrl), connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    await lockDeployStep(client);
    const audit = await ensureAuditLogAppendOnly(client, { autoApply: process.env.AUDIT_LOG_AUTO_APPLY !== 'false', log });
    if (audit === 'applied') {
      log('audit_log: to keep the change visible in the repository, add it to the migrations: npm run db:add-audit-log-migration');
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(`[db:post-migrate] ERROR: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
