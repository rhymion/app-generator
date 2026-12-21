import { describe, expect, it } from 'vitest';
import { appRoleConfig, indexStatements, supportsAppRole } from './app-role';

// The parts of scripts/app-role.ts that need no database; the rest runs in cypress/e2e/api/db_post_migrate.cy.ts.

const OWNER = 'postgresql://owner:o@host/db';
const url = (user: string) => `postgresql://${user}:p%2Fw@pooler/db`;

describe('appRoleConfig', () => {
  it('defaults to app_runtime without a connection string', () => {
    expect(appRoleConfig({ DATABASE_URL: OWNER })).toEqual({ role: 'app_runtime' });
    expect(appRoleConfig({ DATABASE_URL: OWNER, AUDIT_LOG_APP_ROLE: 'my_app' })).toEqual({ role: 'my_app' });
  });

  it('takes the role and the decoded password from DATABASE_URL_APP', () => {
    expect(appRoleConfig({ DIRECT_URL: OWNER, DATABASE_URL: OWNER, DATABASE_URL_APP: url('x') })).toEqual({
      role: 'x', url: url('x'), password: 'p/w', inUse: false,
    });
    expect(appRoleConfig({ DATABASE_URL_APP: url('x'), APP_ROLE_IN_USE: 'true' }).inUse).toBe(true);
    expect(appRoleConfig({ DIRECT_URL: OWNER, DATABASE_URL: url('x'), DATABASE_URL_APP: url('x') }).inUse).toBe(true);
  });

  it('recognizes an application that was switched by hand, and ignores any other user of DATABASE_URL', () => {
    expect(appRoleConfig({ DIRECT_URL: OWNER, DATABASE_URL: url('app_runtime') })).toMatchObject({ url: url('app_runtime'), inUse: true });
    expect(appRoleConfig({ DIRECT_URL: OWNER, DATABASE_URL: url('someone') })).toEqual({ role: 'app_runtime' });
  });

  it('refuses contradictory or incomplete settings without showing the string', () => {
    expect(() => appRoleConfig({ DATABASE_URL_APP: url('x'), AUDIT_LOG_APP_ROLE: 'y' })).toThrow('for the role x, but AUDIT_LOG_APP_ROLE is y');
    expect(() => appRoleConfig({ DATABASE_URL_APP: 'postgresql://x@pooler/db' })).toThrow('a user and a password');
    expect(() => appRoleConfig({ DATABASE_URL_APP: 'secret-text' })).toThrow(/^DATABASE_URL_APP is not a valid connection string$/);
  });
});

describe('supportsAppRole', () => {
  it('is false only for Prisma Postgres hosts', () => {
    expect(supportsAppRole('postgres://u:p@db.prisma.io:5432/postgres?sslmode=require')).toBe(false);
    expect(supportsAppRole('postgres://u:p@pooled.db.prisma.io:5432/postgres')).toBe(false);
    expect(supportsAppRole('postgres://u:p@ep-x.ap-southeast-1.aws.neon.tech/db')).toBe(true);
    expect(supportsAppRole(OWNER)).toBe(true);
  });
});

describe('indexStatements', () => {
  it('reads each statement and the name as PostgreSQL stores it', () => {
    const long = `idx_${'a'.repeat(70)}`;
    const found = indexStatements(
      `-- CREATE INDEX CONCURRENTLY IF NOT EXISTS "commented" ON "t";\nCREATE EXTENSION IF NOT EXISTS pg_trgm;\n` +
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "one"\n  ON "t" USING GIN ((COALESCE("n", ';')) gin_trgm_ops);\n` +
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${long}"\n  ON "t" ("m");\n`,
    );
    expect([...found.keys()]).toEqual(['one', long.slice(0, 63)]);
    expect(found.get('one')).toMatch(/gin_trgm_ops\);$/);
  });
});
