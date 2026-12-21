import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Runs scripts/gcp-seed.sh (Issue #1540) and scripts/gcp-deploy.sh (Issues #1551, #1552) against fake `gcloud` and `docker`
// placed first on PATH. Nothing here contacts GCP or a database. The scripts are copied into a temp project root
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
[[ "$*" == "secrets describe"* && -n "\${FAKE_NO_SECRET:-}" ]] && exit 1
if [[ "$*" == "run services describe"*"--format=json" ]]; then
  [[ -n "\${FAKE_NO_SERVICE:-}" ]] && { echo "$FAKE_NO_SERVICE" >&2; exit 1; }
  echo "\${FAKE_SERVICE_JSON:-{\}}"
elif [[ "$*" == "run services describe"* ]]; then
  echo https://app.example.run.app
fi
exit 0`);
  fake('docker', 'exit 0');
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

describe('gcp-deploy.sh database step and role', () => {
  const jobCall = (calls: string[][]) => calls.find((c) => c.slice(0, 2).join(' ') === 'run jobs' && ['create', 'update'].includes(c[2]))!;
  const deployCall = (calls: string[][]) => calls.find((c) => c.slice(0, 2).join(' ') === 'run deploy');
  const serviceSecret = (calls: string[][]) => deployCall(calls)?.find((a) => a.startsWith('--set-secrets='))?.match(/DATABASE_URL=([\w-]+):/)?.[1];

  it('runs the migrations and db:post-migrate in the Job, before the service is deployed', () => {
    const r = run('gcp-deploy.sh');
    expect(r.status).toBe(0);
    const job = jobCall(r.calls);
    expect(job).toContain('--command=npx');
    expect(job).toContain('--args=^@@^--call@@unset npm_config_call; npm run db:deploy');
    expect(job.find((a) => a.startsWith('--set-secrets='))).toContain('DATABASE_URL_APP=app-runtime-database-url:latest');
    expect(job).toContain('--update-env-vars=AUDIT_LOG_AUTO_APPLY=true,AUDIT_LOG_APP_ROLE=,APP_ROLE_IN_USE=false');
    expect(r.calls.indexOf(executeCall(r.calls)[0])).toBeLessThan(r.calls.indexOf(deployCall(r.calls)!));
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['db:deploy']).toBe('run-s migrate:deploy db:post-migrate');
  });

  it('stops before the service is deployed when the Job fails', () => {
    const r = run('gcp-deploy.sh', { FAKE_EXECUTE_STATUS: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('nothing was rolled out');
    expect(deployCall(r.calls)).toBeUndefined();
  });

  it('starts a new service as the restricted role', () => {
    const r = run('gcp-deploy.sh', { FAKE_NO_SERVICE: 'ERROR: (gcloud.run.services.describe) Cannot find service [app]', FAKE_NO_JOB: '1' });
    expect(r.status).toBe(0);
    expect(serviceSecret(r.calls)).toBe('app-runtime-database-url');
    expect(jobCall(r.calls)).toContain('--set-env-vars=AUDIT_LOG_AUTO_APPLY=true,AUDIT_LOG_APP_ROLE=,APP_ROLE_IN_USE=true');
  });

  it('keeps an existing service on the role it uses until it is asked to switch', () => {
    const owner = run('gcp-deploy.sh');
    expect(serviceSecret(owner.calls)).toBe('app-database-url');
    expect(owner.stdout).toContain('SWITCH_TO_APP_ROLE=true');
    expect(serviceSecret(run('gcp-deploy.sh', { SWITCH_TO_APP_ROLE: 'true' }).calls)).toBe('app-runtime-database-url');
    const switched = { FAKE_SERVICE_JSON: '{"name":"app-runtime-database-url"}' };
    expect(serviceSecret(run('gcp-deploy.sh', switched).calls)).toBe('app-runtime-database-url');
    expect(serviceSecret(run('gcp-deploy.sh', { ...switched, SWITCH_TO_APP_ROLE: 'false' }).calls)).toBe('app-database-url');
  });

  it('does not take an unreadable service for a new one, nor switch without the secret', () => {
    const denied = run('gcp-deploy.sh', { FAKE_NO_SERVICE: 'ERROR: PERMISSION_DENIED' });
    expect(denied.status).toBe(1);
    expect(deployCall(denied.calls)).toBeUndefined();
    const noSecret = run('gcp-deploy.sh', { FAKE_NO_SECRET: '1', SWITCH_TO_APP_ROLE: 'true' });
    expect(noSecret.status).toBe(1);
    expect(noSecret.stderr).toContain('gcp-setup.sh first');
    const without = run('gcp-deploy.sh', { FAKE_NO_SECRET: '1' });
    expect(without.status).toBe(0);
    expect(serviceSecret(without.calls)).toBe('app-database-url');
    expect(jobCall(without.calls).join(' ')).not.toContain('DATABASE_URL_APP');
  });

  it('passes the opt-out on and repeats at the end that audit_log was not protected', () => {
    const r = run('gcp-deploy.sh', { AUDIT_LOG_AUTO_APPLY: 'false' });
    expect(jobCall(r.calls)).toContain('--update-env-vars=AUDIT_LOG_AUTO_APPLY=false,AUDIT_LOG_APP_ROLE=,APP_ROLE_IN_USE=false');
    expect(r.stderr).toContain('did not protect audit_log');
  });
});
