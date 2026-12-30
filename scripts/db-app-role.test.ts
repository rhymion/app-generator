import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// The restricted role's connection string (Issue #1552): Step D of vercel-setup.sh and Step 4.6 of gcp-setup.sh are cut out
// of the scripts and run in a temp project root, against a fake `vercel` on PATH. Nothing here contacts Vercel, GCP or Neon.

const cut = (file: string, re: RegExp): string => {
  const m = readFileSync(path.resolve(__dirname, file), 'utf8').match(re);
  if (!m) throw new Error(`not found in ${file}: ${re}`);
  return m[0];
};
const STEP_D = cut('vercel-setup.sh', /^# ── Step D: Restricted database role[\s\S]*?(?=^# ── Step 2: Inject)/m);
const STEP_4_6 = cut('gcp-setup.sh', /^# ── Step 4\.6: Restricted database role[\s\S]*?(?=^# ── Step 5: Secret Manager)/m);

const PARAMS = 'sslmode=require&channel_binding=require';
const OWNER_PROD = `postgresql://owner:o$1@prod-pooler.example/neondb?${PARAMS}`;
const OWNER_STAGING = `postgresql://owner:o2@staging-pooler.example/neondb?${PARAMS}`;

let root: string;
let envFile: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'app-role-'));
  envFile = path.join(root, '.env.production.local');
  mkdirSync(path.join(root, 'scripts'));
  mkdirSync(path.join(root, 'bin'));
  for (const f of readdirSync(__dirname).filter((n) => n.endsWith('.sh'))) copyFileSync(path.join(__dirname, f), path.join(root, 'scripts', f));
  writeFileSync(path.join(root, 'bin', 'vercel'), `#!/usr/bin/env bash
if [[ "$1 $2" == "env ls" ]]; then printf '%s\\n' "\${FAKE_ENV_LS:-}"; exit "\${FAKE_LS_STATUS:-0}"; fi
printf '%s=%s\\n' "$3/$5" "$(cat)" >> "$INJECT_LOG"
`);
  chmodSync(path.join(root, 'bin', 'vercel'), 0o755);
  writeFileSync(
    envFile,
    [
      '# kept', 'VERCEL_PROJECT_NAME=p', 'REDIS_URL=r', 'AUTH_SECRET=a', 'CRON_SECRET=c', 'AUTH_SECRET_STAGING=as', 'CRON_SECRET_STAGING=cs',
      `DATABASE_URL_PROD="${OWNER_PROD.replace(/\\/g, '\\\\').replace(/\$/g, '\\$')}"`, 'DATABASE_URL_UNPOOLED_PROD=postgresql://owner:o1@prod.example/neondb',
      `DATABASE_URL_STAGING="${OWNER_STAGING}"`, 'DATABASE_URL_UNPOOLED_STAGING=postgresql://owner:o2@staging.example/neondb', '',
    ].join('\n'),
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function bash(script: string, env: Record<string, string>) {
  const r = spawnSync('bash', ['-c', `set -euo pipefail\ncd "${root}"\n${script}`], {
    env: { PATH: `${path.join(root, 'bin')}:${process.env.PATH}`, HOME: root, INJECT_LOG: path.join(root, 'inject.log'), ...env } as unknown as NodeJS.ProcessEnv,
    encoding: 'utf8',
  });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

/** The file as the next run of a script reads it. */
function saved(): Record<string, string> {
  const r = spawnSync('bash', ['-c', `set -a; source "${envFile}"; env -0`], { env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv, encoding: 'utf8' });
  return Object.fromEntries(r.stdout.split('\0').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

const vercel = (env: Record<string, string> = {}) =>
  bash(`source scripts/vercel-env.sh\nsource scripts/db-app-role.sh\n${STEP_D}\nvercel_env_inject production\nvercel_env_inject preview`, env);
const gcp = (env: Record<string, string> = {}) =>
  bash(`_ENV_FILE="${envFile}"\nset -a; source "$_ENV_FILE"; set +a\nDRY_RUN="\${DRY_RUN:-false}"\nDATABASE_URL="\${DATABASE_URL:-$DATABASE_URL_PROD}"\nsource scripts/db-app-role.sh\n${STEP_4_6}`, env);
const injected = () => Object.fromEntries(readFileSync(path.join(root, 'inject.log'), 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const passwordOf = (url: string) => new URL(url).password;
const EXISTING = { FAKE_ENV_LS: ' DATABASE_URL   Encrypted   Production, Preview   1d ago' };

describe('vercel-setup.sh Step D', () => {
  it('starts a new environment as the restricted role, with its own password per target and none in the output', () => {
    const r = vercel();
    expect(r.status, r.output).toBe(0);
    const env = saved();
    for (const [name, host] of [['DATABASE_URL_APP_PROD', 'prod-pooler.example'], ['DATABASE_URL_APP_STAGING', 'staging-pooler.example']]) {
      expect(env[name]).toMatch(new RegExp(`^postgresql://app_runtime:[0-9a-f]{64}@${host}/neondb\\?${PARAMS}$`));
      expect(env[`${name}_PREPARED`]).toBeUndefined();
      expect(r.output).not.toContain(passwordOf(env[name]));
    }
    expect(passwordOf(env.DATABASE_URL_APP_PROD)).not.toBe(passwordOf(env.DATABASE_URL_APP_STAGING));
    expect(injected()['DATABASE_URL/production']).toBe(env.DATABASE_URL_APP_PROD);
    expect(injected()['DATABASE_URL_APP/preview']).toBe(env.DATABASE_URL_APP_STAGING);
    expect(injected()['DIRECT_URL/production']).toContain('owner:');
    expect(env.DATABASE_URL_PROD).toBe(OWNER_PROD);
    expect(readFileSync(envFile, 'utf8')).toMatch(/^# kept\n/);
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
  });

  it('keeps the password on a re-run', () => {
    vercel();
    const before = readFileSync(envFile, 'utf8');
    expect(vercel(EXISTING).status).toBe(0);
    expect(readFileSync(envFile, 'utf8')).toBe(before);
  });

  it('only prepares an existing environment, and switches the one it is told to', () => {
    const r = vercel(EXISTING);
    expect(r.status, r.output).toBe(0);
    const prepared = saved();
    expect(prepared.DATABASE_URL_APP_PROD).toBeUndefined();
    expect(injected()['DATABASE_URL/production']).toBe(OWNER_PROD);
    expect(injected()['DATABASE_URL_APP/production']).toBe(prepared.DATABASE_URL_APP_PROD_PREPARED);

    expect(vercel({ ...EXISTING, SWITCH_TO_APP_ROLE: 'preview' }).status).toBe(0);
    const env = saved();
    expect(env.DATABASE_URL_APP_STAGING).toBe(prepared.DATABASE_URL_APP_STAGING_PREPARED);
    expect(env.DATABASE_URL_APP_PROD).toBeUndefined();
  });

  it('stops when Vercel cannot be read, and on an unknown option', () => {
    expect(vercel({ FAKE_LS_STATUS: '1' }).status).toBe(1);
    expect(vercel({ SWITCH_TO_APP_ROLE: 'prod' }).status).toBe(1);
  });

  it('rotates only on request', () => {
    vercel();
    const before = saved();
    const r = vercel({ ...EXISTING, ROTATE_APP_ROLE_PASSWORD: 'production' });
    expect(r.status, r.output).toBe(0);
    const env = saved();
    expect(env.DATABASE_URL_APP_PROD).not.toBe(before.DATABASE_URL_APP_PROD);
    expect(env.DATABASE_URL_APP_STAGING).toBe(before.DATABASE_URL_APP_STAGING);
    expect(r.output).not.toContain(passwordOf(env.DATABASE_URL_APP_PROD));
  });

  it('writes nothing with DRY_RUN', () => {
    const before = readFileSync(envFile, 'utf8');
    expect(vercel({ DRY_RUN: 'true' }).status).toBe(0);
    expect(readFileSync(envFile, 'utf8')).toBe(before);
  });
});

describe('gcp-setup.sh Step 4.6', () => {
  it('records nothing on Prisma Postgres, which has no custom roles', () => {
    const r = gcp({ DATABASE_PROVIDER: 'prisma-postgres' });
    expect(r.status).toBe(0);
    expect(r.output).toContain('[SKIP] Prisma Postgres');
    expect(r.output).not.toContain('generated a password');
  });

  it('generates the string once, without showing it', () => {
    const r = gcp();
    expect(r.status, r.output).toBe(0);
    const url = saved().DATABASE_URL_APP;
    expect(url).toMatch(/^postgresql:\/\/app_runtime:[0-9a-f]{64}@prod-pooler\.example\/neondb\?/);
    expect(r.output).not.toContain(passwordOf(url));
    gcp();
    expect(saved().DATABASE_URL_APP).toBe(url);
  });

  it('shares the password with a Vercel deployment of the same database, also when it is rotated', () => {
    vercel(EXISTING);
    gcp();
    expect(saved().DATABASE_URL_APP).toBe(saved().DATABASE_URL_APP_PROD_PREPARED);
    const before = saved();
    gcp({ ROTATE_APP_ROLE_PASSWORD: 'true' });
    const env = saved();
    expect(env.DATABASE_URL_APP).not.toBe(before.DATABASE_URL_APP);
    expect(env.DATABASE_URL_APP).toBe(env.DATABASE_URL_APP_PROD_PREPARED);
    expect(env.DATABASE_URL_APP_STAGING_PREPARED).toBe(before.DATABASE_URL_APP_STAGING_PREPARED);
  });

  it('records the string of an application that was switched by hand instead of making a new password', () => {
    const manual = 'postgresql://app_runtime:mine@prod-pooler.example/neondb';
    gcp({ DATABASE_URL: manual });
    expect(saved().DATABASE_URL_APP).toBe(manual);
  });

  it('uses AUDIT_LOG_APP_ROLE and refuses a name that needs quoting', () => {
    gcp({ AUDIT_LOG_APP_ROLE: 'my_app' });
    expect(new URL(saved().DATABASE_URL_APP).username).toBe('my_app');
    expect(gcp({ AUDIT_LOG_APP_ROLE: 'My App' }).status).toBe(1);
  });

  it('writes through a symlinked .env.production.local', () => {
    const real = path.join(root, 'real.env');
    copyFileSync(envFile, real);
    rmSync(envFile);
    symlinkSync(real, envFile);
    gcp();
    expect(readFileSync(real, 'utf8')).toContain('DATABASE_URL_APP=');
  });
});

describe('without openssl', () => {
  it.each([
    ['db-app-role.sh', '_ENV_FILE=/dev/null; source scripts/db-app-role.sh; _app_role_ensure_url DATABASE_URL_APP postgres://o:p@h.example/db'],
    ['vercel-env.sh', "sed -i '/^AUTH_SECRET=/d' .env.production.local; source scripts/vercel-env.sh"],
    ['gcp-env.sh', "sed -i '/^AUTH_SECRET=/d' .env.production.local; printf 'PROJECT_ID=p\\nDATABASE_URL=postgres://o:p@h.example/db\\nDIRECT_URL=postgres://o:p@h.example/db\\n' >> .env.production.local; gcloud() { :; }; source scripts/gcp-env.sh"],
  ])('%s stops instead of storing an empty secret', (_name, script) => {
    const r = bash(`command() { if [[ "$*" == "-v openssl" ]]; then return 1; fi; builtin command "$@"; }\n${script}`, {});
    expect(r.output).toContain('Required command not found: openssl');
    expect(r.status).toBe(1);
    expect(readFileSync(envFile, 'utf8')).not.toMatch(/^AUTH_SECRET=("")?$|^DATABASE_URL_APP=/m);
  });
});
