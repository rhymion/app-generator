import { spawnSync } from 'node:child_process';
import { auditLogProtectionProblems } from '../../lib/audit-log-integrity/status';
import { withScratchDatabase } from './scratch-database';

type Run = { status: number | null; output: string };

function runScript(command: string, args: string[], env: Record<string, string>): Run {
  const inherited = { ...process.env };
  for (const name of ['DIRECT_URL', 'AUDIT_LOG_AUTO_APPLY', 'VERCEL']) delete inherited[name];
  const r = spawnSync(command, args, { env: { ...inherited, ...env }, encoding: 'utf8', timeout: 110_000 });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

export type DbCreateResult = { first: Run; second: Run; problems: string[] };

/** scripts/db-create.sh, the database step of a Vercel build, on an empty database; twice. */
export function runDbCreateOnEmptyDatabase(): Promise<DbCreateResult> {
  return withScratchDatabase('db_create', { tables: false }, async ({ url }) => {
    const env = { DATABASE_URL: url, DIRECT_URL: url };
    const first = runScript('bash', ['scripts/db-create.sh'], env);
    const second = runScript('bash', ['scripts/db-create.sh'], env);
    return { first, second, problems: await auditLogProtectionProblems(url) };
  });
}

export type PostMigrateFailures = { optOut: Run; stillUnprotected: string[]; noTable: Run };

/** What stops a deploy, and the opt-out that does not. */
export async function runDbPostMigrateFailures(): Promise<PostMigrateFailures> {
  const script = ['tsx', 'scripts/db-post-migrate.ts'];
  const noTable = await withScratchDatabase('post_migrate_empty', { tables: false }, async ({ url }) => runScript('npx', script, { DATABASE_URL: url }));
  return withScratchDatabase('post_migrate_fail', { tables: true }, async ({ url }) => {
    const optOut = runScript('npx', script, { DATABASE_URL: url, AUDIT_LOG_AUTO_APPLY: 'false' });
    return { optOut, stillUnprotected: await auditLogProtectionProblems(url), noTable };
  });
}
