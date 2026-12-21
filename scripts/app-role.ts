/**
 * Prepares the restricted database role the application runs as (Issue #1552). Called by scripts/db-post-migrate.ts on
 * every deploy, as the table owner: each item is checked first and only what is missing is set, so a second run changes
 * nothing. No message contains a password or a connection string.
 * See docs/knowledge/audit-log-append-only.md, "The restricted application role".
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Client } from 'pg';
import { readAppRoleSql } from '../lib/audit-log-integrity/apply-sql';
import { pinSslModeVerifyFull } from '../lib/db-url';

export const DEFAULT_APP_ROLE = 'app_runtime';
type Log = (line: string) => void;

/** Marks a role this step created before its password was known, so that a later deploy may set one. */
const NO_PASSWORD_COMMENT = 'app-generator: created without a password';

const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
const SEQUENCE_PRIVILEGES = ['USAGE', 'SELECT'];

/** `inUse`: the version being deployed connects as the role, so a deploy that cannot prepare it must fail. */
export type AppRoleConfig = { role: string; url?: string; password?: string; inUse?: boolean };

function credentials(rawUrl: string, name: string): { user: string; password: string } {
  try {
    const url = new URL(rawUrl);
    return { user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
  } catch {
    throw new Error(`${name} is not a valid connection string`);
  }
}

/**
 * The role name and, when known, the connection string the application uses for it: DATABASE_URL_APP, or DATABASE_URL
 * where the application has been switched to the role by hand. The name is AUDIT_LOG_APP_ROLE, else the user of
 * DATABASE_URL_APP, else app_runtime.
 */
export function appRoleConfig(env: Record<string, string | undefined>): AppRoleConfig {
  const appUser = env.DIRECT_URL && env.DATABASE_URL ? credentials(env.DATABASE_URL, 'DATABASE_URL') : undefined;
  const named = env.AUDIT_LOG_APP_ROLE || undefined;
  if (env.DATABASE_URL_APP) {
    const { user, password } = credentials(env.DATABASE_URL_APP, 'DATABASE_URL_APP');
    if (!user || !password) throw new Error('DATABASE_URL_APP must contain a user and a password');
    if (named && named !== user) {
      throw new Error(`DATABASE_URL_APP is for the role ${user}, but AUDIT_LOG_APP_ROLE is ${named}`);
    }
    // gcp-deploy.sh says it with APP_ROLE_IN_USE: its Job always has the owner's DATABASE_URL.
    return { role: user, url: env.DATABASE_URL_APP, password, inUse: env.APP_ROLE_IN_USE === 'true' || appUser?.user === user };
  }
  const role = named ?? DEFAULT_APP_ROLE;
  if (appUser?.user === role && appUser.password) return { role, url: env.DATABASE_URL, password: appUser.password, inUse: true };
  return { role };
}

/** Prisma Postgres refuses CREATE ROLE, so there is no restricted role to prepare. See docs/knowledge/prisma-postgres.md. */
export function supportsAppRole(ownerUrl: string): boolean {
  try {
    return !new URL(ownerUrl).hostname.endsWith('.prisma.io');
  } catch {
    return true;
  }
}

function errorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

/** Why an existing role cannot be the restricted role. Reported, never repaired: someone chose these attributes. */
async function roleProblems(client: Client, role: string): Promise<string[]> {
  const { rows } = await client.query<{
    rolcanlogin: boolean;
    rolsuper: boolean;
    is_owner: boolean;
    owns_tables: boolean;
    member_of: string[];
  }>(
    `SELECT r.rolcanlogin, r.rolsuper, r.rolname = current_user AS is_owner,
            EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = r.oid AND c.relnamespace = 'public'::regnamespace) AS owns_tables,
            ARRAY(SELECT g.rolname::text FROM pg_roles g
                   WHERE g.oid <> r.oid AND NOT r.rolsuper AND pg_has_role(r.oid, g.oid, 'MEMBER')
                     AND (g.rolname IN (current_user, 'neon_superuser')
                          OR g.oid = (SELECT relowner FROM pg_class WHERE oid = 'public.audit_log'::regclass))
                   ORDER BY 1) AS member_of
       FROM pg_roles r WHERE r.rolname = $1`,
    [role],
  );
  const r = rows[0];
  const problems: string[] = [];
  if (r.is_owner) return ['it is the owner role the deploy connects as'];
  if (!r.rolcanlogin) problems.push('it has no LOGIN');
  if (r.rolsuper) problems.push('it is a superuser');
  if (r.owns_tables) problems.push('it owns tables in the public schema');
  problems.push(...r.member_of.map((g) => `it is a member of ${g}`));
  return problems;
}

/** Creates the role when it is missing. Returns true when it did. */
async function ensureRoleExists(client: Client, config: AppRoleConfig, log: Log): Promise<boolean> {
  const { role, password } = config;
  const { rowCount } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  if (rowCount) {
    const problems = await roleProblems(client, role);
    if (problems.length > 0) {
      throw new Error(
        `the role ${role} exists but cannot be the restricted application role: ${problems.join('; ')}. ` +
          'It was not changed. Correct it, or name another role with AUDIT_LOG_APP_ROLE.',
      );
    }
    return false;
  }
  const id = client.escapeIdentifier(role);
  await client.query('BEGIN');
  try {
    await client.query(`CREATE ROLE ${id} LOGIN${password ? ` PASSWORD ${client.escapeLiteral(password)}` : ''}`);
    if (!password) await client.query(`COMMENT ON ROLE ${id} IS '${NO_PASSWORD_COMMENT}'`);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (errorCode(err) === '42501') {
      throw new Error(
        `the owner may not create the role ${role} (${(err as Error).message}). Give the owner CREATEROLE, or have an ` +
          `administrator run: CREATE ROLE ${id} LOGIN`,
      );
    }
    throw err;
  }
  log(`app role: created ${role}${password ? '' : ' without a password (nothing can sign in as it yet)'}`);
  return true;
}

type Grant = { what: string; sql: string };

/** Privileges the role lacks on the schema, tables and sequences, and default privileges for later migrations. */
async function missingGrants(client: Client, role: string): Promise<Grant[]> {
  const id = client.escapeIdentifier(role);
  const grants: Grant[] = [];

  const schema = await client.query<{ ok: boolean }>(`SELECT has_schema_privilege($1, 'public', 'USAGE') AS ok`, [role]);
  if (!schema.rows[0].ok) grants.push({ what: 'USAGE on schema public', sql: `GRANT USAGE ON SCHEMA public TO ${id}` });

  // Objects the current role may grant on; extension tables of a managed service belong to someone else. audit_log and
  // audit_log_digest are left to audit_log_app_role.sql, and partitions are reached through their parent.
  // _prisma_migrations is the Prisma CLI's own table, which runs as the owner.
  const { rows: objects } = await client.query<{ name: string; kind: string; missing: string[] }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name,
            CASE c.relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END AS kind,
            ARRAY(SELECT p FROM unnest(CASE WHEN c.relkind = 'S' THEN $2::text[]
                                            WHEN c.relkind IN ('v', 'm') THEN ARRAY['SELECT']
                                            ELSE $3::text[] END) p
                   WHERE NOT CASE WHEN c.relkind = 'S' THEN has_sequence_privilege($1, c.oid, p)
                                  ELSE has_table_privilege($1, c.oid, p) END) AS missing
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S') AND NOT c.relispartition
        AND c.relname NOT IN ('audit_log', 'audit_log_digest', '_prisma_migrations')
        AND pg_has_role(c.relowner, 'USAGE')
      ORDER BY 1`,
    [role, SEQUENCE_PRIVILEGES, TABLE_PRIVILEGES],
  );
  for (const o of objects) {
    if (o.missing.length === 0) continue;
    const privileges = o.missing.join(', ');
    grants.push({ what: `${privileges} on ${o.name}`, sql: `GRANT ${privileges} ON ${o.kind} ${o.name} TO ${id}` });
  }

  const { rows: defaults } = await client.query<{ objtype: string; privilege_type: string }>(
    `SELECT d.defaclobjtype::text AS objtype, acl.privilege_type
       FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) acl
      WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND d.defaclnamespace IN (0, 'public'::regnamespace)
        AND acl.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
    [role],
  );
  for (const [objtype, kind, wanted] of [['r', 'TABLES', TABLE_PRIVILEGES], ['S', 'SEQUENCES', SEQUENCE_PRIVILEGES]] as const) {
    const missing = wanted.filter((p) => !defaults.some((d) => d.objtype === objtype && d.privilege_type === p));
    if (missing.length === 0) continue;
    grants.push({
      what: `default privileges ${missing.join(', ')} on ${kind.toLowerCase()} created later`,
      sql: `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ${missing.join(', ')} ON ${kind} TO ${id}`,
    });
  }
  return grants;
}

/** What is wrong with the role's effective rights on the audit tables, through whatever grant they come. */
async function auditPrivilegeProblems(client: Client, role: string): Promise<string[]> {
  const { rows } = await client.query<{ problem: string }>(
    `WITH audit AS (
       SELECT c.oid, c.relname::text AS name, c.relispartition
         FROM pg_class c
        WHERE c.oid IN ('public.audit_log'::regclass, 'public.audit_log_digest'::regclass)
           OR c.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent = 'public.audit_log'::regclass)
     )
     SELECT 'no ' || p || ' on ' || a.name AS problem
       FROM audit a CROSS JOIN unnest(ARRAY['SELECT', 'INSERT']) p
      WHERE NOT a.relispartition AND NOT has_table_privilege($1, a.oid, p)
     UNION ALL
     SELECT p || ' on ' || a.name
       FROM audit a CROSS JOIN unnest(ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
      WHERE has_table_privilege($1, a.oid, p)
     UNION ALL
     SELECT 'no EXECUTE on audit_log_create_month_partition()'
      WHERE NOT has_function_privilege($1, 'public.audit_log_create_month_partition(timestamptz)', 'EXECUTE')
     ORDER BY 1`,
    [role],
  );
  return rows.map((r) => r.problem);
}

/** Grants and restrictions in one transaction, so a wider right on audit_log is never visible to the role. */
async function ensurePrivileges(client: Client, role: string, log: Log): Promise<boolean> {
  const grants = await missingGrants(client, role);
  const audit = await auditPrivilegeProblems(client, role);
  if (grants.length === 0 && audit.length === 0) {
    log(`app role: ${role} has every privilege it needs, nothing to do`);
    return false;
  }
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL lock_timeout = '60s'`);
    for (const grant of grants) await client.query(grant.sql);
    if (audit.length > 0) await client.query(await readAppRoleSql(client, role));
    const left = [...(await missingGrants(client, role)).map((g) => `no ${g.what}`), ...(await auditPrivilegeProblems(client, role))];
    if (left.length > 0) {
      throw new Error(
        `the privileges of ${role} are still wrong after setting them: ${left.join('; ')}. ` +
          'They probably come from another role it is a member of, or from PUBLIC. Nothing was changed.',
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
  grants.forEach((g) => log(`app role: granted ${role} ${g.what}`));
  audit.forEach((p) => log(`app role: corrected for ${role}: ${p}`));
  return true;
}

async function connectAsRole(url: string, attempts: number): Promise<Client> {
  for (let attempt = 1; ; attempt += 1) {
    const app = new Client({ connectionString: pinSslModeVerifyFull(url), connectionTimeoutMillis: 15_000 });
    // A pooler may close the idle connection; without a listener that would end the process.
    app.on('error', () => undefined);
    try {
      await app.connect();
      return app;
    } catch (err) {
      await app.end().catch(() => undefined);
      if (attempt >= attempts || !isLoginFailure(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

// 28P01: wrong password; 28000: the server refuses the role (no password set, among others).
const isLoginFailure = (err: unknown) => ['28P01', '28000'].includes(errorCode(err) ?? '');

/** Sets the password of the role to the one in the connection string. Called only on an explicit request. */
export async function setAppRolePassword(client: Client, config: AppRoleConfig, log: Log): Promise<void> {
  if (!config.password) throw new Error('DATABASE_URL_APP is required: the password to set is read from it');
  const id = client.escapeIdentifier(config.role);
  await client.query('BEGIN');
  try {
    await client.query(`ALTER ROLE ${id} PASSWORD ${client.escapeLiteral(config.password)}`);
    await client.query(`COMMENT ON ROLE ${id} IS NULL`);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
  log(`app role: set the password of ${config.role}`);
}

/** Signs in as the role and checks it from its own side: it can read and insert, and cannot change audit_log. */
async function verifyLogin(client: Client, config: AppRoleConfig & { url: string }, justCreated: boolean, log: Log): Promise<void> {
  const { role, url } = config;
  let app: Client;
  try {
    app = await connectAsRole(url, justCreated ? 5 : 1);
  } catch (err) {
    if (!isLoginFailure(err)) throw new Error(`could not connect as ${role}: ${(err as Error).message}`);
    const { rows } = await client.query<{ comment: string | null }>(
      `SELECT shobj_description(oid, 'pg_authid') AS comment FROM pg_roles WHERE rolname = $1`,
      [role],
    );
    if (rows[0]?.comment !== NO_PASSWORD_COMMENT) {
      throw new Error(
        `the role ${role} exists, but the password in its connection string is refused. The password was not changed. ` +
          'Record the right connection string, or set the recorded password on purpose with ' +
          'npm run db:set-app-role-password (docs/knowledge/audit-log-append-only.md, "Rotating the password").',
      );
    }
    await setAppRolePassword(client, config, log);
    app = await connectAsRole(url, 5);
  }
  try {
    await app.query('BEGIN');
    const { rows } = await app.query<{ who: string; can_change: boolean }>(
      `SELECT current_user::text AS who,
              has_table_privilege('public.audit_log', 'UPDATE') OR has_table_privilege('public.audit_log', 'DELETE')
                OR has_table_privilege('public.audit_log', 'TRUNCATE') AS can_change`,
    );
    if (rows[0].who !== role) throw new Error(`the connection string signs in as ${rows[0].who}, not as ${role}`);
    if (rows[0].can_change) throw new Error(`${role} can still change audit_log`);
    await app.query('SELECT 1 FROM public."user" LIMIT 1');
    await app.query(`INSERT INTO public.audit_log (id, action) VALUES ('app-role-check', 'app-role-check')`);
    await app.query('SELECT 1 FROM public.audit_log LIMIT 1');
  } finally {
    await app.query('ROLLBACK').catch(() => undefined);
    await app.end().catch(() => undefined);
  }
  log(`app role: signed in as ${role}: it can read and insert, and cannot change audit_log`);
}

export async function ensureAppRole(client: Client, config: AppRoleConfig, log: Log): Promise<void> {
  const created = await ensureRoleExists(client, config, log);
  await ensurePrivileges(client, config.role, log);
  if (config.url) {
    await verifyLogin(client, { ...config, url: config.url }, created, log);
  } else {
    log(`app role: no connection string for ${config.role} is configured, so signing in was not checked`);
  }
}

/** Index name -> statement, from the generated scripts/create-gin-indexes.sql. */
export function indexStatements(sql: string): Map<string, string> {
  const statements = new Map<string, string>();
  const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
  for (const [statement, name] of code.matchAll(/CREATE INDEX CONCURRENTLY IF NOT EXISTS "([^"]+)"[\s\S]*?;[ \t]*(?=\n|$)/g)) {
    // PostgreSQL stores an identifier cut to 63 bytes.
    statements.set(Buffer.from(name).subarray(0, 63).toString(), statement);
  }
  return statements;
}

/**
 * Creates the search indexes that are missing. The application creates them at startup only while it runs as the owner
 * (lib/db-init.ts). CREATE INDEX CONCURRENTLY cannot run in a transaction, so each one is on its own.
 */
export async function ensureSearchIndexes(client: Client, log: Log, file = path.resolve(process.cwd(), 'scripts/create-gin-indexes.sql')): Promise<string[]> {
  let sql: string;
  try {
    sql = await readFile(file, 'utf8');
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err;
    log('search indexes: the schema declares none');
    return [];
  }
  const existing = async () => {
    const { rows } = await client.query<{ name: string; valid: boolean }>(
      `SELECT c.relname::text AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relnamespace = 'public'::regnamespace`,
    );
    return new Map(rows.map((r) => [r.name, r.valid]));
  };
  const present = await existing();
  const statements = [...indexStatements(sql)];
  const missing = statements.filter(([name]) => !present.has(name));
  if (missing.length > 0) await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  for (const [name, statement] of missing) {
    try {
      await client.query(statement);
    } catch (err) {
      // The running application may be creating the same index at this moment.
      if (!(await existing()).has(name)) throw new Error(`could not create the search index ${name}: ${(err as Error).message}`);
    }
    log(`search indexes: created ${name}`);
  }
  if (missing.length === 0) log(`search indexes: all ${statements.length} present, nothing to do`);
  const after = await existing();
  for (const [name] of statements) {
    if (after.get(name) === false) {
      log(`search indexes: WARNING: ${name} is not valid: it is still being built, or a build failed. In the second case DROP INDEX it and deploy again`);
    }
  }
  return missing.map(([name]) => name);
}
