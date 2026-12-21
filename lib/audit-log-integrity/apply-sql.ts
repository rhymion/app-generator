/**
 * Applies prisma/sql/audit_log_append_only.sql (idempotent) and, when
 * `appRole` is given, prisma/sql/audit_log_app_role.sql for that role.
 *
 * `prisma db push` builds test and development databases without running any
 * migration SQL, so this runs right after it (npm run db:apply-audit-log-sql).
 * A deploy goes through ensure.ts instead, which applies the file only when
 * something is missing. Connect as the table owner.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Client } from 'pg';

const SQL_DIR = path.resolve(process.cwd(), 'prisma/sql');

export function readAppendOnlySql(): Promise<string> {
  return readFile(path.join(SQL_DIR, 'audit_log_append_only.sql'), 'utf8');
}

/** audit_log_app_role.sql for one role. The file is written for psql's :"app_role"; the quoted identifier replaces it. */
export async function readAppRoleSql(client: Client, appRole: string): Promise<string> {
  const template = await readFile(path.join(SQL_DIR, 'audit_log_app_role.sql'), 'utf8');
  return template.replace(/:"app_role"/g, () => client.escapeIdentifier(appRole));
}

export async function applyAuditLogSql(connectionString: string, options: { appRole?: string } = {}): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(await readAppendOnlySql());
    if (options.appRole) await client.query(await readAppRoleSql(client, options.appRole));
  } finally {
    await client.end();
  }
}
