/**
 * Reports what is missing for audit_log to be append-only, read-only. An empty
 * list means that prisma/sql/audit_log_append_only.sql would change nothing.
 * Used by the deploy step (ensure.ts) and by scripts/check-audit-log-sql.ts.
 */
import { Client } from 'pg';
import { readAppendOnlySql } from './apply-sql';

/** Function name -> body, as the SQL file defines it. PostgreSQL keeps the text between $$ unchanged in pg_proc.prosrc. */
export function functionBodies(sql: string): Map<string, string> {
  const bodies = new Map<string, string>();
  for (const [, name, body] of sql.matchAll(/CREATE OR REPLACE FUNCTION (\w+)\([^)]*\)[^$]*?AS \$\$([\s\S]*?)\$\$;/g)) {
    bodies.set(name, body);
  }
  return bodies;
}

const sameText = (a: string, b: string) => a.replace(/\r/g, '') === b.replace(/\r/g, '');

export async function findAuditLogProblems(client: Client): Promise<string[]> {
  const { rows: tables } = await client.query<{ name: string; relkind: string | null; has_trigger: boolean }>(`
    SELECT t.name, c.relkind,
           EXISTS (SELECT 1 FROM pg_trigger g JOIN pg_proc p ON p.oid = g.tgfoid
                    WHERE g.tgrelid = c.oid AND g.tgname = t.name || '_append_only' AND g.tgenabled IN ('O', 'A')
                      AND p.proname = 'audit_log_reject_change') AS has_trigger
      FROM (VALUES ('audit_log'), ('audit_log_digest')) AS t(name)
      LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || t.name)
     ORDER BY t.name`);
  const absent = tables.filter((t) => t.relkind === null);
  if (absent.length > 0) return absent.map((t) => `the ${t.name} table does not exist`);

  const problems: string[] = [];
  const partitioned = tables[0].relkind === 'p';
  if (!partitioned) problems.push('audit_log is not partitioned');
  for (const t of tables) {
    if (!t.has_trigger) problems.push(`${t.name} has no enabled ${t.name}_append_only trigger, so it accepts UPDATE and DELETE`);
  }

  const { rows: functions } = await client.query<{ proname: string; prosrc: string }>(
    `SELECT proname::text AS proname, prosrc FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'audit\\_log\\_%'`,
  );
  for (const [name, body] of functionBodies(await readAppendOnlySql())) {
    if (!functions.some((f) => f.proname === name && sameText(f.prosrc, body))) {
      problems.push(`the function ${name}() is missing or not the current version`);
    }
  }

  if (partitioned) {
    const { rows: missing } = await client.query<{ name: string }>(`
      SELECT m.name
        FROM (SELECT 'audit_log_' || to_char((now() AT TIME ZONE 'UTC') + n * interval '1 month', 'YYYY_MM') AS name
                FROM generate_series(0, 1) n) m
       WHERE NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhparent = 'public.audit_log'::regclass
                            AND i.inhrelid = to_regclass('public.' || m.name))
       ORDER BY 1`);
    problems.push(...missing.map((m) => `audit_log has no partition ${m.name}`));

    const { rows: fallback } = await client.query<{ present: boolean; standard: boolean }>(`
      SELECT partdefid <> 0 AS present, (partdefid = to_regclass('public.audit_log_default')) IS TRUE AS standard
        FROM pg_partitioned_table WHERE partrelid = 'public.audit_log'::regclass`);
    if (!fallback[0].present) problems.push('audit_log has no default partition');
    if (fallback[0].standard) {
      const { rows } = await client.query<{ has_rows: boolean }>('SELECT EXISTS (SELECT 1 FROM public.audit_log_default) AS has_rows');
      if (rows[0].has_rows) problems.push('the default partition audit_log_default holds rows that belong in monthly partitions');
    }
  }

  const { rows: grants } = await client.query<{ name: string; grantee: string }>(`
    SELECT DISTINCT c.oid::regclass::text AS name,
           CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee)::text END AS grantee
      FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
     WHERE (c.oid IN ('public.audit_log'::regclass, 'public.audit_log_digest'::regclass)
            OR c.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent = 'public.audit_log'::regclass))
       AND acl.grantee <> c.relowner
       AND acl.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
     ORDER BY 1, 2`);
  problems.push(...grants.map((g) => `the role ${g.grantee} holds more than SELECT and INSERT on ${g.name}`));
  return problems;
}

export async function auditLogProtectionProblems(connectionString: string): Promise<string[]> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    return await findAuditLogProblems(client);
  } finally {
    await client.end();
  }
}
