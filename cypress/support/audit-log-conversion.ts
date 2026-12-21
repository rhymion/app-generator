import { applyAuditLogSql } from '../../lib/audit-log-integrity/apply-sql';
import { ensureAuditLogAppendOnly } from '../../lib/audit-log-integrity/ensure';
import { auditLogProtectionProblems, findAuditLogProblems } from '../../lib/audit-log-integrity/status';
import { auditLogContent, withScratchDatabase } from './scratch-database';

export type AuditLogConversionResult = {
  problemsBefore: string[];
  problemsAfter: string[];
  /** Row count and MD5 over every row, before, after the first and after the second run. */
  contents: Array<{ rows: number; md5: string }>;
  /** Rows per partition after the second run, partitions without rows left out. */
  rowsByPartition: Record<string, number>;
  defaultRows: number;
  /** Write privileges the application role holds on each partition; a new partition is included. */
  partitionWriteGrants: string[];
  /** The same, after the role gets a broad grant again and only the SQL is re-applied. */
  partitionWriteGrantsAfterRegrant: string[];
  partitionCount: number;
  updateError: string;
};

const WRITE_GRANTS = `
  SELECT c.relname || ':' || p.priv AS grant
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    CROSS JOIN unnest(ARRAY['UPDATE', 'DELETE', 'TRUNCATE']) AS p(priv)
   WHERE i.inhparent = 'audit_log'::regclass AND has_table_privilege($1, c.oid, p.priv)
   ORDER BY 1`;

const ROWS_OF_SEVERAL_MONTHS = `
  INSERT INTO audit_log (id, action, metadata, created_at)
  SELECT 'now' || n, 'login', jsonb_build_object('n', n), now() FROM generate_series(1, 3) n
  UNION ALL SELECT 'old' || n, 'login', NULL, '2025-11-15T12:00:00Z' FROM generate_series(1, 2) n
  -- Both sides of a UTC month boundary, whatever the session time zone.
  UNION ALL SELECT 'edge1', 'login', NULL, '2026-01-31T23:59:59Z'
  UNION ALL SELECT 'edge2', 'login', NULL, '2026-02-01T00:00:00Z'`;

/**
 * Applies the audit_log SQL to a database whose audit_log is still the plain table `prisma migrate` creates and already
 * has rows of this month and of earlier months (Issue #1538). It runs in a scratch database, because the SQL's functions
 * name the public schema; the scratch database and role are dropped afterwards.
 */
export function runAuditLogConversion(): Promise<AuditLogConversionResult> {
  return withScratchDatabase('audit_log_conversion', { tables: true }, async ({ url, db, role: scratchRole }) => {
    const role = scratchRole('app');
    const contents: AuditLogConversionResult['contents'] = [];
    const snapshot = async () => contents.push(await auditLogContent(db));
    const writeGrants = async () => (await db.query<{ grant: string }>(WRITE_GRANTS, [role])).rows.map((r) => r.grant);

    // What an operator does for the application role by hand.
    await db.query(`CREATE ROLE ${role}`);
    await db.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
    await db.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`);
    await db.query(ROWS_OF_SEVERAL_MONTHS);

    const problemsBefore = await auditLogProtectionProblems(url);
    await snapshot();
    await applyAuditLogSql(url, { appRole: role });
    await snapshot();
    await applyAuditLogSql(url, { appRole: role });
    await snapshot();
    const problemsAfter = await auditLogProtectionProblems(url);

    const byPartition = await db.query<{ name: string; rows: number }>(
      'SELECT tableoid::regclass::text AS name, count(*)::int AS rows FROM audit_log GROUP BY 1 ORDER BY 1',
    );
    const defaultRows = await db.query<{ rows: number }>('SELECT count(*)::int AS rows FROM audit_log_default');
    const partitions = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'audit_log'::regclass`);
    await db.query(`SELECT audit_log_create_month_partition('2031-07-15T00:00:00Z')`);
    const partitionWriteGrants = await writeGrants();
    await db.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
    await applyAuditLogSql(url, { appRole: role });
    const partitionWriteGrantsAfterRegrant = await writeGrants();
    const updateError = await db.query(`UPDATE audit_log SET action = 'x' WHERE id = 'old1'`).then(
      () => '',
      (err: Error) => err.message,
    );
    return {
      problemsBefore,
      problemsAfter,
      contents,
      rowsByPartition: Object.fromEntries(byPartition.rows.map((r) => [r.name, r.rows])),
      defaultRows: defaultRows.rows[0].rows,
      partitionWriteGrants,
      partitionWriteGrantsAfterRegrant,
      partitionCount: partitions.rows[0].n,
      updateError,
    };
  });
}

export type AuditLogRepairResult = {
  problemsBefore: string[];
  /** What the deploy step did on the first and on the second run. */
  ensured: string[];
  contents: Array<{ rows: number; md5: string }>;
  rowsByPartition: Record<string, number>;
  defaultRows: number;
  /** Tables of the public schema that belong to audit_log but are no partition of it, such as a leftover copy. */
  leftovers: string[];
  readerCanReadDefault: boolean;
  triggerErrors: string[];
};

/** A partitioned table whose default partition collected rows of the current and of a past month (Issue #1550). */
export function runAuditLogDefaultRepair(): Promise<AuditLogRepairResult> {
  return withScratchDatabase('audit_log_repair', { tables: true }, async ({ url, db, role }) => {
    const log = () => undefined;
    const reader = role('reader');
    await applyAuditLogSql(url);
    await db.query(`CREATE ROLE ${reader}`);
    await db.query(`GRANT SELECT ON audit_log_default TO ${reader}`);
    // Stands for a month whose partition was never created.
    await db.query(`DO $$ BEGIN EXECUTE 'DROP TABLE audit_log_' || to_char(now() AT TIME ZONE 'UTC', 'YYYY_MM'); END $$`);
    await db.query(ROWS_OF_SEVERAL_MONTHS);

    const problemsBefore = await findAuditLogProblems(db);
    const contents = [await auditLogContent(db)];
    const ensured = [await ensureAuditLogAppendOnly(db, { autoApply: true, log })];
    contents.push(await auditLogContent(db));
    ensured.push(await ensureAuditLogAppendOnly(db, { autoApply: true, log }));
    await applyAuditLogSql(url);
    contents.push(await auditLogContent(db));

    const byPartition = await db.query<{ name: string; rows: number }>(
      'SELECT tableoid::regclass::text AS name, count(*)::int AS rows FROM audit_log GROUP BY 1 ORDER BY 1',
    );
    const defaultRows = await db.query<{ rows: number }>('SELECT count(*)::int AS rows FROM audit_log_default');
    const leftovers = await db.query<{ name: string }>(
      `SELECT relname::text AS name FROM pg_class WHERE relkind = 'r' AND NOT relispartition
          AND relname LIKE 'audit\\_log\\_%' AND relname <> 'audit_log_digest'`,
    );
    const canRead = await db.query<{ ok: boolean }>(`SELECT has_table_privilege($1, 'audit_log_default', 'SELECT') AS ok`, [reader]);
    const triggerErrors: string[] = [];
    for (const sql of [`UPDATE audit_log SET action = 'x' WHERE id = 'now1'`, `DELETE FROM audit_log WHERE id = 'old1'`]) {
      triggerErrors.push(await db.query(sql).then(() => '', (err: Error) => err.message));
    }
    return {
      problemsBefore,
      ensured,
      contents,
      rowsByPartition: Object.fromEntries(byPartition.rows.map((r) => [r.name, r.rows])),
      defaultRows: defaultRows.rows[0].rows,
      leftovers: leftovers.rows.map((r) => r.name),
      readerCanReadDefault: canRead.rows[0].ok,
      triggerErrors,
    };
  });
}

/** Privileges on audit_log per role after the conversion, and again after a second run (Issue #1550). */
export type AuditLogGrantResult = Array<{ role: string; privileges: string[]; insertError: string }>;

export function runAuditLogGrantCarryOver(params: { defaultPrivileges: boolean }): Promise<AuditLogGrantResult[]> {
  return withScratchDatabase('audit_log_grants', { tables: true }, async ({ url, db, role }) => {
    const roles = { app: role('app'), reader: role('reader'), column: role('column'), stranger: role('stranger') };
    for (const name of Object.values(roles)) {
      await db.query(`CREATE ROLE ${name}`);
      await db.query(`GRANT USAGE ON SCHEMA public TO ${name}`);
    }
    await db.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${roles.app}`);
    await db.query(`GRANT SELECT ON audit_log TO ${roles.reader}`);
    await db.query(`GRANT SELECT (id, action) ON audit_log TO ${roles.column}`);
    if (params.defaultPrivileges) {
      // stranger holds nothing on the old table; the conversion must not give it anything on the new one.
      await db.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${roles.app}, ${roles.stranger}`);
    }
    await db.query(ROWS_OF_SEVERAL_MONTHS);

    const results: AuditLogGrantResult[] = [];
    for (let run = 1; run <= 2; run += 1) {
      await applyAuditLogSql(url);
      const result: AuditLogGrantResult = [];
      for (const [label, name] of Object.entries(roles)) {
        const { rows } = await db.query<{ p: string }>(
          `SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p WHERE has_table_privilege($1, 'audit_log', p)
           UNION ALL SELECT 'SELECT(' || c || ')' FROM unnest(ARRAY['id', 'metadata']) c
            WHERE NOT has_table_privilege($1, 'audit_log', 'SELECT') AND has_column_privilege($1, 'audit_log', c, 'SELECT')`,
          [name],
        );
        await db.query(`SET ROLE ${name}`);
        const insertError = await db.query(`INSERT INTO audit_log (id, action) VALUES ('${label}${run}', 'login')`).then(
          () => '',
          (err: Error) => err.message,
        );
        await db.query('RESET ROLE');
        result.push({ role: label, privileges: rows.map((r) => r.p), insertError });
      }
      results.push(result);
    }
    return results;
  });
}
