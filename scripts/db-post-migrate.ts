// The step after the migrations, on every deploy (npm run db:post-migrate): makes audit_log append-only, creates missing
// search indexes and prepares the restricted application role. It checks the real database and sets only what is missing.
// Any failure exits 1, which stops the deploy: scripts/db-create.sh (Vercel) and the app-migrate Job (GCP) run it before
// the new version goes live. Connects as the table owner (DIRECT_URL, else DATABASE_URL).
//
//   --set-app-password   only set the role's password to the one in DATABASE_URL_APP (npm run db:set-app-role-password)
//
// See docs/knowledge/audit-log-append-only.md, "What every deploy does".
import path from 'node:path';
import { loadEnvConfig } from '@next/env';
loadEnvConfig(path.resolve(process.cwd()), process.env.NODE_ENV !== 'production');
import { Client } from 'pg';
import { ensureAuditLogAppendOnly } from '../lib/audit-log-integrity/ensure';
import { pinSslModeVerifyFull } from '../lib/db-url';
import { appRoleConfig, ensureAppRole, ensureSearchIndexes, setAppRolePassword, supportsAppRole } from './app-role';

const log = (line: string) => console.log(`[db:post-migrate] ${line}`);

/**
 * One deploy at a time. Polls instead of waiting inside pg_advisory_lock(): a waiting statement holds a snapshot, and
 * CREATE INDEX CONCURRENTLY in the other deploy waits for old snapshots, so the two would deadlock.
 */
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
  const config = appRoleConfig(process.env);
  const client = new Client({ connectionString: pinSslModeVerifyFull(ownerUrl), connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    await lockDeployStep(client);
    if (process.argv.includes('--set-app-password')) {
      await setAppRolePassword(client, config, log);
      return;
    }
    // audit_log first and committed on its own: its protection does not depend on the role.
    const audit = await ensureAuditLogAppendOnly(client, { autoApply: process.env.AUDIT_LOG_AUTO_APPLY !== 'false', log });
    if (audit === 'applied') {
      log('audit_log: to keep the change visible in the repository, add it to the migrations: npm run db:add-audit-log-migration');
    }
    await ensureSearchIndexes(client, log);
    if (!supportsAppRole(ownerUrl)) {
      if (config.inUse) throw new Error(`the application connects as ${config.role}, but Prisma Postgres has no custom roles`);
      log('app role: skipped, Prisma Postgres has no custom roles (docs/knowledge/prisma-postgres.md)');
      return;
    }
    const { rows } = await client.query<{ ready: boolean }>(
      `SELECT to_regprocedure('public.audit_log_create_month_partition(timestamptz)') IS NOT NULL AS ready`,
    );
    if (rows[0].ready) {
      await ensureAppRole(client, config, log);
    } else if (config.inUse) {
      throw new Error(`the application connects as ${config.role}, which cannot be prepared while AUDIT_LOG_AUTO_APPLY=false leaves audit_log unprotected`);
    } else {
      log(`app role: WARNING: ${config.role} was not prepared, because audit_log was left unprotected`);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(`[db:post-migrate] ERROR: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
