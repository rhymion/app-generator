import 'dotenv/config'
import { execFileSync } from 'node:child_process';
import { Client } from 'pg';

let ddl: string | undefined;

/** The plain tables exactly as a consumer's migration creates them. */
function schemaDdl(): string {
  ddl ??= execFileSync('npx', ['prisma', 'migrate', 'diff', '--from-empty', '--to-schema', 'prisma/schema.prisma', '--script'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return ddl;
}

export type Scratch = { url: string; db: Client; admin: Client; role: (name: string) => string };

/**
 * Runs `fn` against a new database on the test server and drops it afterwards, with every role named through `role()`.
 * The audit_log SQL names the public schema and roles belong to the whole server, so neither may touch the test database.
 */
export async function withScratchDatabase<T>(label: string, options: { tables: boolean }, fn: (scratch: Scratch) => Promise<T>): Promise<T> {
  const suffix = `${process.pid}_${Date.now()}`;
  const database = `${label}_${suffix}`;
  const roles = new Set<string>();
  const role = (name: string) => {
    const full = `${label}_${name}_${suffix}`;
    roles.add(full);
    return full;
  };
  const url = new URL(process.env.DATABASE_URL as string);
  url.pathname = `/${database}`;
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${database}`);
    const db = new Client({ connectionString: url.toString() });
    await db.connect();
    try {
      if (options.tables) {
        await db.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
        await db.query(schemaDdl());
      }
      return await fn({ url: url.toString(), db, admin, role });
    } finally {
      await db.end();
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => undefined);
    for (const name of roles) await admin.query(`DROP ROLE IF EXISTS ${name}`).catch(() => undefined);
    await admin.end();
  }
}

/** Row count and MD5 over every audit_log row: equal before and after when no row was lost or changed. */
export async function auditLogContent(db: Client): Promise<{ rows: number; md5: string }> {
  const { rows } = await db.query<{ rows: number; md5: string }>(
    `SELECT count(*)::int AS rows, md5(string_agg(a::text, E'\\n' ORDER BY a.created_at, a.id)) AS md5 FROM audit_log a`,
  );
  return rows[0];
}
