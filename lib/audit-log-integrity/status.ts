/**
 * Reports what is missing for audit_log to be append-only, read-only, for the
 * deploy scripts (scripts/check-audit-log-sql.ts). An empty list means that
 * prisma/sql/audit_log_append_only.sql has been applied.
 */
import { Client } from 'pg';

export async function auditLogProtectionProblems(connectionString: string): Promise<string[]> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    const { rows } = await client.query<{ relkind: string; has_trigger: boolean }>(`
      SELECT c.relkind,
             EXISTS (SELECT 1 FROM pg_trigger t
                      WHERE t.tgrelid = c.oid AND t.tgname = 'audit_log_append_only' AND t.tgenabled <> 'D') AS has_trigger
        FROM pg_class c
       WHERE c.oid = to_regclass('public.audit_log')`);
    if (rows.length === 0) return ['the audit_log table does not exist'];
    const problems: string[] = [];
    if (rows[0].relkind !== 'p') problems.push('audit_log is not partitioned');
    if (!rows[0].has_trigger) problems.push('audit_log has no enabled audit_log_append_only trigger, so it accepts UPDATE and DELETE');
    return problems;
  } finally {
    await client.end();
  }
}
