/**
 * The deploy step for audit_log: check the real database and apply
 * prisma/sql/audit_log_append_only.sql only when something is missing (it drops
 * and recreates the triggers, which locks audit_log). Runs as the table owner,
 * from scripts/db-post-migrate.ts. See docs/knowledge/audit-log-append-only.md.
 */
import type { Client } from 'pg';
import { readAppendOnlySql } from './apply-sql';
import { findAuditLogProblems } from './status';

export type AuditLogEnsureResult = 'unchanged' | 'applied' | 'skipped';

export async function ensureAuditLogAppendOnly(
  client: Client,
  options: { autoApply: boolean; log: (line: string) => void },
): Promise<AuditLogEnsureResult> {
  const { log } = options;
  const problems = await findAuditLogProblems(client);
  if (problems.length === 0) {
    log('audit_log: append-only, nothing to do');
    return 'unchanged';
  }
  log('audit_log: not fully protected:');
  problems.forEach((problem) => log(`  - ${problem}`));
  const absent = problems.filter((problem) => problem.endsWith('table does not exist'));
  if (absent.length > 0) {
    throw new Error(`${absent.join('; ')}. The migrations must create it before the deploy can protect it.`);
  }
  if (!options.autoApply) {
    log('audit_log: WARNING: left as it is, because AUDIT_LOG_AUTO_APPLY=false. Apply it in a quiet period: npm run db:apply-audit-log-sql');
    return 'skipped';
  }

  log('audit_log: applying prisma/sql/audit_log_append_only.sql. audit_log is locked until it ends; converting a table copies every row');
  await client.query('BEGIN');
  try {
    // Do not queue behind a long transaction for ever: writes to audit_log would queue behind this one.
    await client.query(`SET LOCAL lock_timeout = '60s'`);
    await client.query(await readAppendOnlySql());
    const remaining = await findAuditLogProblems(client);
    if (remaining.length > 0) {
      throw new Error(`audit_log is still not protected after applying the SQL: ${remaining.join('; ')}`);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
  log('audit_log: append-only now');
  return 'applied';
}
