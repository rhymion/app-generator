import 'dotenv/config'
import { execFileSync } from 'node:child_process';
import { Client } from 'pg';
import { applyAuditLogSql } from '../../lib/audit-log-integrity/apply-sql';
import { auditLogProtectionProblems } from '../../lib/audit-log-integrity/status';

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

/**
 * Applies the audit_log SQL to a database whose audit_log is still the plain table `prisma migrate` creates and already
 * has rows of this month and of earlier months (Issue #1538). It runs in a scratch database, because the SQL's functions
 * name the public schema; the scratch database and role are dropped afterwards.
 */
export async function runAuditLogConversion(): Promise<AuditLogConversionResult> {
  const suffix = `${process.pid}_${Date.now()}`;
  const database = `audit_log_conversion_${suffix}`;
  const role = `audit_log_conversion_app_${suffix}`;
  const url = new URL(process.env.DATABASE_URL as string);
  url.pathname = `/${database}`;
  // The plain tables exactly as a consumer's migration creates them.
  const ddl = execFileSync('npx', ['prisma', 'migrate', 'diff', '--from-empty', '--to-schema', 'prisma/schema.prisma', '--script'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${database}`);
    await admin.query(`CREATE ROLE ${role}`);
    const db = new Client({ connectionString: url.toString() });
    await db.connect();
    try {
      const contents: AuditLogConversionResult['contents'] = [];
      const snapshot = async () => {
        const { rows } = await db.query<{ rows: number; md5: string }>(
          `SELECT count(*)::int AS rows, md5(string_agg(a::text, E'\\n' ORDER BY a.created_at, a.id)) AS md5 FROM audit_log a`,
        );
        contents.push(rows[0]);
      };
      const writeGrants = async () => (await db.query<{ grant: string }>(WRITE_GRANTS, [role])).rows.map((r) => r.grant);

      await db.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
      await db.query(ddl);
      // What the runbook tells the operator to do for the application role.
      await db.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
      await db.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`);
      await db.query(`
        INSERT INTO audit_log (id, action, metadata, created_at)
        SELECT 'now' || n, 'login', jsonb_build_object('n', n), now() FROM generate_series(1, 3) n
        UNION ALL SELECT 'old' || n, 'login', NULL, '2025-11-15T12:00:00Z' FROM generate_series(1, 2) n
        -- Both sides of a UTC month boundary, whatever the session time zone.
        UNION ALL SELECT 'edge1', 'login', NULL, '2026-01-31T23:59:59Z'
        UNION ALL SELECT 'edge2', 'login', NULL, '2026-02-01T00:00:00Z'`);

      const problemsBefore = await auditLogProtectionProblems(url.toString());
      await snapshot();
      await applyAuditLogSql(url.toString(), { appRole: role });
      await snapshot();
      await applyAuditLogSql(url.toString(), { appRole: role });
      await snapshot();
      const problemsAfter = await auditLogProtectionProblems(url.toString());

      const byPartition = await db.query<{ name: string; rows: number }>(
        'SELECT tableoid::regclass::text AS name, count(*)::int AS rows FROM audit_log GROUP BY 1 ORDER BY 1',
      );
      const defaultRows = await db.query<{ rows: number }>('SELECT count(*)::int AS rows FROM audit_log_default');
      const partitions = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'audit_log'::regclass`);
      await db.query(`SELECT audit_log_create_month_partition('2031-07-15T00:00:00Z')`);
      const partitionWriteGrants = await writeGrants();
      await db.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
      await applyAuditLogSql(url.toString(), { appRole: role });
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
    } finally {
      await db.end();
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    await admin.end();
  }
}
