import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Runs scripts/gcp-seed.sh (Issue #1540) and scripts/gcp-deploy.sh (Issue #1539) against fake `gcloud`, `docker` and
// `npx` placed first on PATH. Nothing here contacts GCP or a database. The scripts are copied into a temp project root
// so no real .env.production.local is read.

let root: string;

function fake(name: string, body: string) {
  const file = path.join(root, 'bin', name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
}

// One call per line, arguments separated by tabs.
const LOG_CALL = `(IFS=$'\\t'; printf '%s\\n' "$*") >> "$CALLS"`;

function run(script: string, env: Record<string, string> = {}) {
  const callsFile = path.join(root, 'calls.log');
  rmSync(callsFile, { force: true });
  const result = spawnSync('bash', [path.join(root, 'scripts', script)], {
    env: { PATH: `${path.join(root, 'bin')}:${process.env.PATH}`, HOME: root, CALLS: callsFile, ...env } as unknown as NodeJS.ProcessEnv,
    encoding: 'utf8',
  });
  const calls = existsSync(callsFile)
    ? readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'))
    : [];
  return { ...result, calls };
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'gcp-seed-deploy-'));
  mkdirSync(path.join(root, 'scripts'));
  mkdirSync(path.join(root, 'bin'));
  for (const f of ['gcp-env.sh', 'gcp-seed.sh', 'gcp-deploy.sh']) {
    copyFileSync(path.resolve(__dirname, f), path.join(root, 'scripts', f));
  }
  writeFileSync(
    path.join(root, '.env.production.local'),
    [
      'PROJECT_ID=proj-1', 'REGION=r1', 'DATABASE_URL=postgres://u:p@h/db', 'DIRECT_URL=postgres://u:p@h/db',
      'AUTH_SECRET=s', 'UPSTASH_EMAIL=a@example.com', 'UPSTASH_API_KEY=k', 'SEED_ADMIN_EMAIL=a@example.com',
      'SEED_ADMIN_PASSWORD=pw', '',
    ].join('\n'),
  );
  fake('gcloud', `${LOG_CALL}
[[ "$*" == "run jobs describe"* && -n "\${FAKE_NO_JOB:-}" ]] && exit 1
[[ "$*" == "run jobs execute"* ]] && exit "\${FAKE_EXECUTE_STATUS:-0}"
[[ "$*" == "run services describe"* ]] && echo https://app.example.run.app
exit 0`);
  fake('docker', 'exit 0');
  fake('npx', `printf '%b' "\${FAKE_CHECK_OUTPUT:-}"; exit "\${FAKE_CHECK_STATUS:-0}"`);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const executeCall = (calls: string[][]) => calls.filter((c) => c.slice(0, 3).join(' ') === 'run jobs execute');

describe('gcp-seed.sh', () => {
  it('runs db:seed-baseline by default, in one execution, without changing the Job', () => {
    const r = run('gcp-seed.sh');
    expect(r.status).toBe(0);
    expect(executeCall(r.calls)).toEqual([
      ['run', 'jobs', 'execute', 'app-migrate', '--region=r1', '--wait',
        '--args=^@@^--call@@unset npm_config_call; npm run db:seed-baseline'],
    ]);
    expect(r.calls.some((c) => c.join(' ').startsWith('run jobs update'))).toBe(false);
    expect(r.stdout).toContain('COMMAND: npm run db:seed-baseline');
  });

  it('runs SEED_COMMAND with its arguments and passes SEED_ENV to the execution', () => {
    const r = run('gcp-seed.sh', {
      SEED_COMMAND: 'db:grant-all-permissions -- --force --only=a,b',
      SEED_ENV: 'DRY_RUN=true,SEED_DEMO_DATA=true',
    });
    expect(r.status).toBe(0);
    const [call] = executeCall(r.calls);
    // printf %q may escape the comma; a shell reads both spellings as the same word.
    const args = call.find((a) => a.startsWith('--args='))?.replaceAll('\\,', ',');
    expect(args).toBe('--args=^@@^--call@@unset npm_config_call; npm run db:grant-all-permissions -- --force --only=a,b');
    expect(call).toContain('--update-env-vars=DRY_RUN=true,SEED_DEMO_DATA=true');
    expect(r.stdout).toContain('COMMAND: npm run db:grant-all-permissions -- --force');
  });

  it('quotes shell metacharacters in SEED_COMMAND', () => {
    const r = run('gcp-seed.sh', { SEED_COMMAND: 'db:x; $(id)' });
    const args = executeCall(r.calls)[0].find((a) => a.startsWith('--args='));
    expect(args).toContain('npm run db:x\\; \\$\\(id\\)');
  });

  it('DRY_RUN prints the execution and calls no jobs command', () => {
    const r = run('gcp-seed.sh', { DRY_RUN: 'true', SEED_COMMAND: 'db:seed-demo' });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/\[DRY-RUN\] gcloud run jobs execute app-migrate .*npm run db:seed-demo/);
    expect(r.calls.some((c) => c.join(' ').startsWith('run jobs'))).toBe(false);
  });

  it('fails when the execution fails, the Job is missing or SEED_COMMAND is blank', () => {
    expect(run('gcp-seed.sh', { FAKE_EXECUTE_STATUS: '1' }).status).not.toBe(0);
    const missing = run('gcp-seed.sh', { FAKE_NO_JOB: '1' });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('gcp-deploy.sh first');
    expect(executeCall(missing.calls)).toEqual([]);
    expect(run('gcp-seed.sh', { SEED_COMMAND: ' ' }).status).toBe(1);
  });
});

describe('gcp-deploy.sh audit_log check', () => {
  it('says nothing more when audit_log is append-only', () => {
    const r = run('gcp-deploy.sh');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('OK: audit_log is append-only.');
    expect(r.stderr).not.toContain('WARNING');
  });

  it('warns after the migration and again at the end, and still deploys', () => {
    const r = run('gcp-deploy.sh', { FAKE_CHECK_STATUS: '3', FAKE_CHECK_OUTPUT: 'audit_log is not partitioned\\n' });
    expect(r.status).toBe(0);
    expect(r.calls.some((c) => c.join(' ').startsWith('run deploy'))).toBe(true);
    expect(r.stderr.match(/WARNING: audit_log is NOT append-only/g)).toHaveLength(2);
    expect(r.stderr).toContain('  audit_log is not partitioned');
    expect(r.stderr).toContain('gcp-automation-design.md');
  });

  it('does not claim the table is unprotected when the check could not run', () => {
    const r = run('gcp-deploy.sh', { FAKE_CHECK_STATUS: '1', FAKE_CHECK_OUTPUT: 'connect ECONNREFUSED' });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('could not check whether audit_log is append-only');
    expect(r.stderr).not.toContain('NOT append-only');
  });
});

describe('gcp-env.sh DATABASE_PROVIDER', () => {
  const POOLED = 'postgres://u:hunter2@pooled.db.prisma.io:5432/postgres?sslmode=require';
  const DIRECT = 'postgres://u:hunter2@db.prisma.io:5432/postgres?sslmode=require';
  const NEON_FALLBACK = ['DATABASE_URL_PROD=postgres://u:hunter2@ep-x-pooler.example/db', 'DATABASE_URL_UNPOOLED_PROD=postgres://u:hunter2@ep-x.example/db'];

  function runWith(lines: string[]) {
    const file = path.join(root, '.env.production.local');
    const rest = readFileSync(file, 'utf8').split('\n').filter((l) => !/^(DATABASE_URL|DIRECT_URL)=/.test(l));
    writeFileSync(file, [...rest, ...lines, ''].join('\n'));
    return run('gcp-deploy.sh');
  }
  const deployed = (r: ReturnType<typeof run>) => r.calls.find((c) => c.slice(0, 2).join(' ') === 'run deploy');

  it('defaults to neon and reuses the URLs of the Vercel setup', () => {
    const r = runWith(NEON_FALLBACK);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('DATABASE     : neon');
  });

  it('accepts Prisma Postgres URLs next to the Neon URLs of a Vercel deployment', () => {
    const r = runWith([...NEON_FALLBACK, 'DATABASE_PROVIDER=prisma-postgres', `DATABASE_URL=${POOLED}`, `DIRECT_URL=${DIRECT}`]);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('DATABASE     : prisma-postgres');
  });

  it.each([
    ['DIRECT_URL', [`DATABASE_URL=${POOLED}`]],
    ['DATABASE_URL', [`DIRECT_URL=${DIRECT}`]],
  ])('never falls back to Neon when %s is missing', (name, urls) => {
    const r = runWith([...NEON_FALLBACK, 'DATABASE_PROVIDER=prisma-postgres', ...urls]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`${name} is required`);
    expect(deployed(r)).toBeUndefined();
  });

  it.each([
    ['swapped hosts', [`DATABASE_URL=${DIRECT}`, `DIRECT_URL=${POOLED}`], 'DATABASE_URL must be'],
    ['a pooled DIRECT_URL', [`DATABASE_URL=${POOLED}`, `DIRECT_URL=${POOLED}`], 'DIRECT_URL must be'],
    ['an Accelerate URL', ['DATABASE_URL=prisma+postgres://accelerate.prisma-data.net/?api_key=hunter2', `DIRECT_URL=${DIRECT}`], 'DATABASE_URL must be'],
  ])('refuses %s without printing the password', (_name, urls, message) => {
    const r = runWith(['DATABASE_PROVIDER=prisma-postgres', ...urls]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(r.stdout + r.stderr).not.toContain('hunter2');
    expect(deployed(r)).toBeUndefined();
  });

  it('refuses a Prisma Postgres URL while the provider is neon (DIRECT_URL would fall back to Neon)', () => {
    const r = runWith([...NEON_FALLBACK, `DATABASE_URL=${POOLED}`]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('DATABASE_PROVIDER=prisma-postgres');
    expect(r.stdout + r.stderr).not.toContain('hunter2');
  });

  describe('Neon endpoint warnings', () => {
    const NEON_POOLED = 'postgres://u:hunter2@ep-x-1-pooler.ap-southeast-1.aws.neon.tech/db?sslmode=require';
    const NEON_DIRECT = 'postgres://u:hunter2@ep-x-1.ap-southeast-1.aws.neon.tech/db?sslmode=require';
    const APP_WARNING = "WARNING: DATABASE_URL points at Neon's direct endpoint";
    const MIGRATE_WARNING = "WARNING: DIRECT_URL points at Neon's pooled endpoint";

    it.each([
      ['correct endpoints', NEON_POOLED, NEON_DIRECT, []],
      ['a direct DATABASE_URL', NEON_DIRECT, NEON_DIRECT, [APP_WARNING]],
      ['a pooled DIRECT_URL', NEON_POOLED, NEON_POOLED, [MIGRATE_WARNING]],
      ['swapped endpoints', NEON_DIRECT, NEON_POOLED, [APP_WARNING, MIGRATE_WARNING]],
      ['hosts that are not Neon', 'postgres://u:hunter2@10.0.0.5/db', 'postgres://u:hunter2@10.0.0.5/db', []],
    ])('%s: warns only where needed and still deploys', (_name, databaseUrl, directUrl, warnings) => {
      const r = runWith([`DATABASE_URL=${databaseUrl}`, `DIRECT_URL=${directUrl}`]);
      expect(r.status).toBe(0);
      expect(deployed(r)).toBeDefined();
      expect(r.stderr.split('\n').filter((l) => l.startsWith('WARNING:'))).toHaveLength(warnings.length);
      for (const w of warnings) expect(r.stderr).toContain(w);
      expect(r.stdout + r.stderr).not.toContain('hunter2');
    });
  });

  it('refuses an unknown provider', () => {
    const r = runWith([...NEON_FALLBACK, 'DATABASE_PROVIDER=mysql']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("got 'mysql'");
  });

  it('forwards STATEMENT_TIMEOUT_MS to the service only when it is set', () => {
    expect(deployed(runWith(NEON_FALLBACK))?.join(' ')).not.toContain('STATEMENT_TIMEOUT_MS');
    expect(deployed(runWith([...NEON_FALLBACK, 'STATEMENT_TIMEOUT_MS=0']))?.join(' ')).toContain('STATEMENT_TIMEOUT_MS=0');
  });
});
