import { spawnSync } from 'node:child_process';
import { Client } from 'pg';
import { auditLogProtectionProblems } from '../../lib/audit-log-integrity/status';
import { appRoleConfig, ensureAppRole, ensureSearchIndexes, setAppRolePassword } from '../../scripts/app-role';
import { withScratchDatabase } from './scratch-database';

type Run = { status: number | null; output: string };

function runScript(command: string, args: string[], env: Record<string, string>): Run {
  const inherited = { ...process.env };
  for (const name of ['DIRECT_URL', 'DATABASE_URL_APP', 'AUDIT_LOG_APP_ROLE', 'AUDIT_LOG_AUTO_APPLY', 'VERCEL']) delete inherited[name];
  const r = spawnSync(command, args, { env: { ...inherited, ...env }, encoding: 'utf8', timeout: 110_000 });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

function withUser(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  return u.toString();
}

export type DbCreateResult = {
  first: Run;
  second: Run;
  problems: string[];
  missingIndexes: string[];
  passwordShown: boolean;
  appCanSignIn: boolean;
};

/** scripts/db-create.sh, the database step of a Vercel build, on an empty database; twice. */
export function runDbCreateOnEmptyDatabase(): Promise<DbCreateResult> {
  return withScratchDatabase('db_create', { tables: false }, async ({ url, db, role }) => {
    const password = 'Scratch-Pw-7f3a';
    const appUrl = withUser(url, role('app'), password);
    const env = { DATABASE_URL: url, DIRECT_URL: url, DATABASE_URL_APP: appUrl };
    const first = runScript('bash', ['scripts/db-create.sh'], env);
    const second = runScript('bash', ['scripts/db-create.sh'], env);
    const missingIndexes = await ensureSearchIndexes(db, () => undefined);
    const app = new Client({ connectionString: appUrl });
    const appCanSignIn = await app.connect().then(() => true, () => false);
    await app.end().catch(() => undefined);
    return {
      first,
      second,
      problems: await auditLogProtectionProblems(url),
      missingIndexes,
      passwordShown: `${first.output}${second.output}`.includes(password),
      appCanSignIn,
    };
  });
}

export type PostMigrateFailures = { optOut: Run; optOutInUse: Run; stillUnprotected: string[]; noTable: Run; lockedOut: Run; plainOwner: Run[] };

/** What stops a deploy, and the opt-out that does not. */
export async function runDbPostMigrateFailures(): Promise<PostMigrateFailures> {
  const script = ['tsx', 'scripts/db-post-migrate.ts'];
  const noTable = await withScratchDatabase('post_migrate_empty', { tables: false }, async ({ url }) => runScript('npx', script, { DATABASE_URL: url }));
  return withScratchDatabase('post_migrate_fail', { tables: true }, async ({ url, db, role }) => {
    const optOut = runScript('npx', script, { DATABASE_URL: url, AUDIT_LOG_AUTO_APPLY: 'false', AUDIT_LOG_APP_ROLE: role('app') });
    const optOutInUse = runScript('npx', script, {
      DATABASE_URL: withUser(url, role('app'), 'app'),
      DIRECT_URL: url,
      AUDIT_LOG_AUTO_APPLY: 'false',
      AUDIT_LOG_APP_ROLE: role('app'),
    });
    const stillUnprotected = await auditLogProtectionProblems(url);
    // An owner of the tables that may not create roles.
    const owner = role('owner');
    await db.query(`CREATE ROLE ${owner} LOGIN PASSWORD 'owner'`);
    await db.query(`GRANT ALL ON SCHEMA public TO ${owner}`);
    await db.query(`DO $$ DECLARE t record; BEGIN
      FOR t IN SELECT oid::regclass AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' LOOP
        EXECUTE format('ALTER TABLE %s OWNER TO ${owner}', t.name);
      END LOOP; END $$`);
    const lockedOut = runScript('npx', script, { DATABASE_URL: withUser(url, owner, 'owner'), AUDIT_LOG_APP_ROLE: role('app') });
    // The same owner once it may: no superuser, as on a managed service. The password is known only on the second deploy.
    await db.query(`ALTER ROLE ${owner} CREATEROLE`);
    const ownerEnv = { DATABASE_URL: withUser(url, owner, 'owner') };
    const app = role('app');
    const plainOwner = [
      runScript('npx', script, { ...ownerEnv, AUDIT_LOG_APP_ROLE: app }),
      runScript('npx', script, { ...ownerEnv, DATABASE_URL_APP: withUser(url, app, 'app') }),
    ];
    await db.query(`DROP OWNED BY ${owner} CASCADE`);
    return { optOut, optOutInUse, stillUnprotected, noTable, lockedOut, plainOwner };
  });
}

export type AppRoleResult = {
  created: string[];
  secondRun: string[];
  repaired: string[];
  laterTable: { canRead: boolean; log: string[] };
  broadGrant: { before: string[]; after: string[] };
  passwordKept: boolean;
  refusedPassword: string;
  passwordlessRole: { first: string[]; second: string[]; canSignIn: boolean };
  unfitRole: { error: string; stillMember: boolean };
  prismaMigrationsAccess: boolean;
};

const WIDE = `
  SELECT p || ' on ' || CASE WHEN c.relispartition THEN 'a partition' ELSE c.relname END AS what
    FROM pg_class c CROSS JOIN unnest(ARRAY['UPDATE', 'DELETE', 'TRUNCATE']) p
   WHERE (c.relname IN ('audit_log', 'audit_log_digest') OR c.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent = 'audit_log'::regclass))
     AND has_table_privilege($1, c.oid, p)
   GROUP BY 1 ORDER BY 1`;

export function runAppRole(): Promise<AppRoleResult> {
  return withScratchDatabase('app_role', { tables: true }, async ({ url, db, role }) => {
    const { applyAuditLogSql } = await import('../../lib/audit-log-integrity/apply-sql');
    await applyAuditLogSql(url);
    await db.query('CREATE TABLE _prisma_migrations (id text)');
    const run = async (appUrl: string) => {
      const lines: string[] = [];
      await ensureAppRole(db, appRoleConfig({ DATABASE_URL_APP: appUrl }), (line) => lines.push(line));
      return lines;
    };
    const signIn = async (appUrl: string, sql = 'SELECT 1') => {
      const app = new Client({ connectionString: appUrl });
      try {
        await app.connect();
        await app.query(sql);
        return true;
      } catch {
        return false;
      } finally {
        await app.end().catch(() => undefined);
      }
    };
    const name = role('app');
    const appUrl = withUser(url, name, 'first');

    const created = await run(appUrl);
    const secondRun = await run(appUrl);

    await db.query(`REVOKE INSERT ON "user" FROM ${name}`);
    const repaired = await run(appUrl);

    await db.query('CREATE TABLE added_by_a_later_migration (id serial PRIMARY KEY)');
    const canRead = await signIn(appUrl, 'INSERT INTO added_by_a_later_migration DEFAULT VALUES');
    const laterTable = { canRead, log: await run(appUrl) };

    await db.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${name}`);
    const wide = async () => (await db.query<{ what: string }>(WIDE, [name])).rows.map((r) => r.what);
    const before = await wide();
    await db.query('REVOKE ALL ON _prisma_migrations FROM PUBLIC');
    await db.query(`REVOKE ALL ON _prisma_migrations FROM ${name}`);
    await run(appUrl);
    const broadGrant = { before, after: await wide() };

    // Another password in the connection string is an error, never a reason to change the role.
    const refusedPassword = await run(withUser(url, name, 'other')).then(() => '', (err: Error) => err.message);
    const passwordKept = await signIn(appUrl);
    const access = await db.query<{ ok: boolean }>(`SELECT has_table_privilege($1, '_prisma_migrations', 'SELECT') AS ok`, [name]);

    const later = role('later');
    const first: string[] = [];
    await ensureAppRole(db, appRoleConfig({ AUDIT_LOG_APP_ROLE: later }), (line) => first.push(line));
    const laterUrl = withUser(url, later, 'later');
    const second = await run(laterUrl);
    const passwordlessRole = { first, second, canSignIn: await signIn(laterUrl) };
    // Rotation: explicit, and the new password then works.
    const rotated = withUser(url, later, 'rotated');
    await setAppRolePassword(db, appRoleConfig({ DATABASE_URL_APP: rotated }), () => undefined);
    passwordlessRole.canSignIn &&= (await signIn(rotated)) && !(await signIn(laterUrl));

    const unfit = role('unfit');
    const group = (await db.query<{ u: string }>('SELECT current_user::text AS u')).rows[0].u;
    await db.query(`CREATE ROLE ${unfit} LOGIN PASSWORD 'unfit' IN ROLE ${group}`);
    const error = await run(withUser(url, unfit, 'unfit')).then(() => '', (err: Error) => err.message);
    const member = await db.query<{ ok: boolean }>(`SELECT pg_has_role($1, $2, 'MEMBER') AS ok`, [unfit, group]);

    return {
      created,
      secondRun,
      repaired,
      laterTable,
      broadGrant,
      passwordKept,
      refusedPassword,
      passwordlessRole,
      unfitRole: { error, stillMember: member.rows[0].ok },
      prismaMigrationsAccess: access.rows[0].ok,
    };
  });
}
