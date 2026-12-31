import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Runs scripts/gcp-seed.sh (Issue #1540) and scripts/gcp-deploy.sh (Issues #1551, #1552, #1558, #1559, #1601, #1602) against fake `gcloud` and `docker`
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

function run(script: string, env: Record<string, string> = {}, input = '') {
  const callsFile = path.join(root, 'calls.log');
  rmSync(callsFile, { force: true });
  rmSync(`${callsFile}.secrets`, { force: true });
  const result = spawnSync('bash', [path.join(root, 'scripts', script)], {
    env: { PATH: `${path.join(root, 'bin')}:${process.env.PATH}`, HOME: root, CALLS: callsFile, ...env } as unknown as NodeJS.ProcessEnv,
    encoding: 'utf8',
    input,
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
  for (const f of ['gcp-env.sh', 'db-provider-env.sh', 'gcp-seed.sh', 'gcp-deploy.sh', 'gcp-setup.sh', 'gcp-teardown.sh', 'db-app-role.sh',
    'gcp-task-runner.sh', 'gcp-task-runner-config.sh']) {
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
[[ "$*" == "run jobs describe task-runner"* ]] && { echo "\${FAKE_TASK_LABEL:-}"; exit 0; }
case "$*" in
  "redis instances list"*) echo "\${FAKE_REDIS_STATE:-}" ;;
  "redis instances get-auth-string"*) echo auth-hunter2 ;;
  "redis instances describe"*"--format=json") echo '{"host": "10.1.2.3", "port": 6378, "serverCaCerts": [{"cert": "CERT-A"}, {"cert": "CERT-B\\n"}]}' ;;
  "redis instances describe"*) echo "\${FAKE_REDIS:-}" ;;
  "compute networks subnets describe"*) exit "\${FAKE_SUBNET_STATUS:-0}" ;;
  "secrets versions add"*|"secrets create"*) printf '%s=%s\\n' "\${*##* add }" "$(cat)" >> "$CALLS.secrets" ;;
esac
[[ "$*" == "run jobs execute"* ]] && exit "\${FAKE_EXECUTE_STATUS:-0}"
[[ "$*" == "secrets describe"* && -n "\${FAKE_NO_SECRET:-}" ]] && exit 1
if [[ "$*" == "run services describe"*"--format=json" ]]; then
  [[ -n "\${FAKE_NO_SERVICE:-}" ]] && { echo "$FAKE_NO_SERVICE" >&2; exit 1; }
  echo "\${FAKE_SERVICE_JSON:-{\}}"
elif [[ "$*" == "run services describe"* ]]; then
  [[ -n "\${FAKE_NO_URL:-}" ]] && { echo 'Cannot find service [app]' >&2; exit 1; }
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

  it('starts the service with a probe that renders the login page', () => {
    expect(deployCall(run('gcp-deploy.sh').calls)).toContain(
      '--startup-probe=httpGet.path=/ja/login,httpGet.port=8080,initialDelaySeconds=4,periodSeconds=15,timeoutSeconds=15,failureThreshold=8');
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

  it('forwards the Content Security Policy settings only when they are set', () => {
    const envVars = (env: Record<string, string>) =>
      deployCall(run('gcp-deploy.sh', env).calls)!.find((a) => a.startsWith('--set-env-vars='))!;
    expect(envVars({})).not.toContain('CSP_');
    // A comma separates variables in the flag, so a comma-separated list is passed with spaces.
    expect(envVars({ CSP_MODE: 'report-only', CSP_EXTRA_SCRIPT_SRC: 'https://a.example,https://b.example' })).toMatch(
      /,CSP_MODE=report-only,CSP_EXTRA_SCRIPT_SRC=https:\/\/a\.example https:\/\/b\.example$/,
    );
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

describe('gcp-deploy.sh branding (Issue #1561)', () => {
  const builds = (calls: string[][]) => calls.filter((c) => c[0] === 'build');
  const buildArgs = (call: string[]) => call.filter((_, i) => call[i - 1] === '--build-arg');

  it('passes the variables of .env.production.local to both image builds, unset ones empty', () => {
    fake('docker', LOG_CALL);
    const env = path.join(root, '.env.production.local');
    writeFileSync(env, `${readFileSync(env, 'utf8')}NEXT_PUBLIC_APP_TITLE="Order desk 受注"\nNEXT_PUBLIC_APP_ICON=/icon.svg\n`);
    const r = run('gcp-deploy.sh');
    expect(r.status).toBe(0);
    expect(builds(r.calls)).toHaveLength(2);
    for (const call of builds(r.calls)) {
      expect(buildArgs(call)).toEqual([
        'NEXT_PUBLIC_APP_TITLE=Order desk 受注',
        'NEXT_PUBLIC_APP_HEADER_TITLE=',
        'NEXT_PUBLIC_APP_COPYRIGHT=',
        'NEXT_PUBLIC_APP_ICON=/icon.svg',
        'NEXT_PUBLIC_APP_HEADER_ICON=',
      ]);
      expect(call.at(-1)).toBe(root);
    }
  });
});

describe('gcp-deploy.sh DRY_RUN', () => {
  // Every gcloud call a dry run may make; anything else would change something.
  const READ_ONLY = /^(config set project|secrets describe|run services describe|run jobs describe|redis instances describe) /;

  it('finishes for a service that does not exist yet, with a placeholder URL', () => {
    const r = run('gcp-deploy.sh', { DRY_RUN: 'true', FAKE_NO_SERVICE: 'Cannot find service [app]', FAKE_NO_URL: '1', FAKE_NO_JOB: '1' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('[DRY-RUN] service app does not exist yet; its URL will be known after the real deploy');
    expect(r.stdout).toContain('--update-env-vars=AUTH_URL=<SERVICE_URL>');
    expect(r.stdout).toContain('Dry run complete');
    expect(r.stdout).not.toContain('Deploy complete');
    expect(r.calls.map((c) => c.join(' ')).filter((c) => !READ_ONLY.test(c))).toEqual([]);
  });

  it('reads the URL of an existing service and changes nothing', () => {
    const r = run('gcp-deploy.sh', { DRY_RUN: 'true' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('--update-env-vars=AUTH_URL=https://app.example.run.app');
    expect(r.stdout).toContain('Dry run complete');
    expect(r.calls.map((c) => c.join(' ')).filter((c) => !READ_ONLY.test(c))).toEqual([]);
  });

  it('a real deploy still fails when the URL cannot be read', () => {
    const r = run('gcp-deploy.sh', { FAKE_NO_URL: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain('complete (');
    expect(r.stdout).not.toContain('Deploy complete');
  });
});

// Replaces settings of .env.production.local; an empty value removes the line.
function setEnv(values: Record<string, string>) {
  const file = path.join(root, '.env.production.local');
  const kept = readFileSync(file, 'utf8').split('\n').filter((l) => l && !(l.split('=')[0] in values));
  writeFileSync(file, [...kept, ...Object.entries(values).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`), ''].join('\n'));
}
const NO_UPSTASH = { UPSTASH_EMAIL: '', UPSTASH_API_KEY: '' };
const lines = (calls: string[][]) => calls.map((c) => c.join(' '));
const serviceDeploy = (calls: string[][]) => calls.find((c) => c.slice(0, 2).join(' ') === 'run deploy');

describe('Redis on GCP (Issue #1601)', () => {
  const secrets = () => readFileSync(path.join(root, 'calls.log.secrets'), 'utf8');

  it('gcp-setup.sh creates Memorystore with a password and TLS and stores its address and CA, printing neither', () => {
    setEnv(NO_UPSTASH);
    const r = run('gcp-setup.sh');
    expect(r.status).toBe(0);
    const create = r.calls.find((c) => c.slice(0, 3).join(' ') === 'redis instances create')!;
    expect(create).toEqual(expect.arrayContaining(['app-redis', '--region=r1', '--network=default', '--enable-auth', '--transit-encryption-mode=server-authentication', '--labels=generator-app=app']));
    expect(r.calls.find((c) => c[0] === 'services')).toContain('redis.googleapis.com');
    expect(secrets()).toContain('app-redis-url --data-file=-=rediss://:auth-hunter2@10.1.2.3:6378\n');
    expect(secrets()).toContain('app-redis-ca-cert --data-file=-=CERT-A\nCERT-B\n');
    expect(r.stdout + lines(r.calls).join('\n')).not.toContain('auth-hunter2');
  });

  it('gcp-setup.sh reuses a ready instance and stops at one that is not ready or without a subnet', () => {
    setEnv(NO_UPSTASH);
    const created = (r: ReturnType<typeof run>) => lines(r.calls).some((c) => c.startsWith('redis instances create'));
    const ready = run('gcp-setup.sh', { FAKE_REDIS_STATE: 'READY' });
    expect([ready.status, created(ready)]).toEqual([0, false]);
    const creating = run('gcp-setup.sh', { FAKE_REDIS_STATE: 'CREATING' });
    expect([creating.status, created(creating)]).toEqual([1, false]);
    expect(creating.stderr).toContain('is in state CREATING');
    const subnet = run('gcp-setup.sh', { FAKE_SUBNET_STATUS: '1' });
    expect([subnet.status, created(subnet)]).toEqual([1, false]);
    expect(subnet.stderr).toContain('GCP_SUBNET');
  });

  it('gcp-setup.sh uses the Redis that REDIS_URL names, even next to Upstash credentials', () => {
    setEnv({ REDIS_URL: 'rediss://:x-hunter2@r.example.com:6379' });
    const r = run('gcp-setup.sh');
    expect(r.status).toBe(0);
    expect(lines(r.calls).join('\n')).not.toMatch(/redis instances|redis\.googleapis/);
    expect(secrets()).toContain('=rediss://:x-hunter2@r.example.com:6379\n');
    expect(r.stdout).not.toContain('hunter2');
  });

  it('gcp-setup.sh DRY_RUN prints the instance and creates nothing', () => {
    setEnv(NO_UPSTASH);
    const r = run('gcp-setup.sh', { DRY_RUN: 'true' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('[DRY-RUN] gcloud redis instances create app-redis');
    expect(lines(r.calls).filter((c) => /^(redis|compute)/.test(c))).toEqual([]);
  });

  it.each([
    [{ REDIS_URL: 'redis://r.example.com:6379' }, 'REDIS_URL must start with rediss://'],
    [{ UPSTASH_API_KEY: '' }, 'set both UPSTASH_EMAIL and UPSTASH_API_KEY'],
  ])('refuses %j', (values, message) => {
    setEnv(values as unknown as Record<string, string>);
    const r = run('gcp-setup.sh');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
  });

  it('gcp-deploy.sh connects the service to the network of Memorystore and gives it the CA; other Redis need neither', () => {
    const upstash = serviceDeploy(run('gcp-deploy.sh').calls)!.join(' ');
    expect(upstash).toContain('REDIS_URL=app-redis-url:latest');
    expect(upstash).not.toMatch(/REDIS_CA_CERT|--network/);
    setEnv({ ...NO_UPSTASH, GCP_NETWORK: 'net', GCP_SUBNET: 'sub' });
    const r = run('gcp-deploy.sh');
    expect(r.status).toBe(0);
    const deploy = serviceDeploy(r.calls)!;
    expect(deploy).toEqual(expect.arrayContaining(['--network=net', '--subnet=sub', '--vpc-egress=private-ranges-only']));
    expect(deploy.find((a) => a.startsWith('--set-secrets='))).toContain(',REDIS_URL=app-redis-url:latest,REDIS_CA_CERT=app-redis-ca-cert:latest');
  });

  it('gcp-deploy.sh stops before the build when Memorystore was not set up', () => {
    setEnv(NO_UPSTASH);
    const r = run('gcp-deploy.sh', { FAKE_NO_SECRET: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Run scripts/gcp-setup.sh first');
    expect(executeCall(r.calls)).toEqual([]);
  });

  it('gcp-deploy.sh deletes its own Memorystore instance after the service has moved to another Redis', () => {
    const r = run('gcp-deploy.sh', { FAKE_REDIS: 'app' });
    const all = lines(r.calls);
    const at = all.findIndex((c) => c.startsWith('redis instances delete app-redis'));
    expect(at).toBeGreaterThan(all.findIndex((c) => c.startsWith('run deploy')));
    // Not one with another label or none, and not while it is in use.
    expect(lines(run('gcp-deploy.sh', { FAKE_REDIS: 'other' }).calls).join()).not.toContain('redis instances delete');
    setEnv(NO_UPSTASH);
    expect(lines(run('gcp-deploy.sh', { FAKE_REDIS: 'app' }).calls).join()).not.toContain('redis instances delete');
  });

  it('gcp-teardown.sh deletes Memorystore before the project, after both confirmations', () => {
    setEnv(NO_UPSTASH);
    const deletes = (input: string, env = {}) => lines(run('gcp-teardown.sh', env, input).calls).filter((c) => c.includes(' delete '));
    expect(deletes('yes\nproj-1\n', { FAKE_REDIS: 'x' })).toEqual(['redis instances delete app-redis --region=r1 --quiet', 'projects delete proj-1 --quiet']);
    expect(deletes('yes\nproj-1\n')).toEqual(['projects delete proj-1 --quiet']);
    expect(deletes('yes\nother\n', { FAKE_REDIS: 'x' })).toEqual([]);
  });

  it('gcp-teardown.sh leaves the Upstash database, which other deployments share', () => {
    fake('curl', LOG_CALL);
    const r = run('gcp-teardown.sh', {}, 'yes\nproj-1\n');
    expect(r.status).toBe(0);
    expect(r.calls.filter((c) => c[0] === 'curl')).toEqual([]);
    expect(r.stdout).toContain('Upstash database app-redis is not deleted');
    expect(lines(r.calls)).toContain('projects delete proj-1 --quiet');
  });
});

describe('gcp-deploy.sh scheduled tasks (Issue #1602)', () => {
  const SCHEDULE = { TASK_RUNNER_SCHEDULE: '"0 2 * * *"' };
  const taskJob = (calls: string[][]) => calls.find((c) => /^run jobs (create|update) task-runner$/.test(c.slice(0, 4).join(' ')));

  it('creates the Job and its schedule with the image, identity and secrets of the deployment', () => {
    fake('docker', LOG_CALL);
    setEnv({ ...SCHEDULE, ...NO_UPSTASH, STATEMENT_TIMEOUT_MS: '0' });
    const r = run('gcp-deploy.sh');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const job = taskJob(r.calls)!;
    const image = r.calls.find((c) => c.slice(0, 4).join(' ') === 'run jobs update app-migrate')!.find((a) => a.startsWith('--image='))!;
    expect(job).toEqual(expect.arrayContaining([
      image, '--service-account=app-cloud-run-sa@proj-1.iam.gserviceaccount.com', '--args=run,task:run-all', '--labels=managed-by=gcp-deploy',
      '--set-secrets=DATABASE_URL=app-direct-database-url:latest,AUTH_SECRET=app-nextauth-secret:latest,GCS_BUCKET_NAME=app-gcs-bucket-name:latest,REDIS_URL=app-redis-url:latest,REDIS_CA_CERT=app-redis-ca-cert:latest',
      '--set-env-vars=DEPLOY_PLATFORM=gcp,AUTH_URL=https://app.example.run.app,STATEMENT_TIMEOUT_MS=0', '--network=default', '--vpc-egress=private-ranges-only',
    ]));
    expect(r.calls.filter((c) => c[0] === 'build')).toHaveLength(2);
    const all = lines(r.calls);
    expect(all.some((c) => c.startsWith('scheduler jobs update http task-runner-nightly') && c.includes('--schedule=0 2 * * *'))).toBe(true);
    expect(r.calls.indexOf(job)).toBeGreaterThan(all.findIndex((c) => c.startsWith('run services update')));
    // The app's account is used, not one of its own.
    expect(all.join('\n')).not.toContain('task-runner-sa');
  });

  it('adds the secrets of .env.task-runner.production.local, which win over the ones of the app', () => {
    setEnv({ ...SCHEDULE, STATEMENT_TIMEOUT_MS: '5000' });
    writeFileSync(path.join(root, '.env.task-runner.production.local'), 'DATABASE_URL=\nMY_API_KEY=k\nAUTH_SECRET=other\nSTATEMENT_TIMEOUT_MS=0\n');
    const job = taskJob(run('gcp-deploy.sh').calls)!;
    const flag = (name: string) => job.find((a) => a.startsWith(`--${name}=`));
    expect(flag('set-secrets')).toBe('--set-secrets=MY_API_KEY=task-runner-my-api-key:latest,AUTH_SECRET=task-runner-auth-secret:latest,STATEMENT_TIMEOUT_MS=task-runner-statement-timeout-ms:latest,DATABASE_URL=app-direct-database-url:latest,GCS_BUCKET_NAME=app-gcs-bucket-name:latest,REDIS_URL=app-redis-url:latest');
    expect(flag('set-env-vars')).not.toContain('STATEMENT_TIMEOUT_MS');
  });

  it('without a schedule creates none, and deletes only what an earlier deploy created', () => {
    const touched = (env: Record<string, string>) => lines(run('gcp-deploy.sh', env).calls).filter((c) => /task-runner/.test(c) && !c.includes('describe'));
    expect(touched({})).toEqual([]);
    expect(touched({ FAKE_TASK_LABEL: 'gcp-deploy' })).toEqual([
      'scheduler jobs delete task-runner-nightly --location=r1 --quiet', 'run jobs delete task-runner --region=r1 --quiet']);
  });

  it('DRY_RUN prints the Job and changes nothing', () => {
    setEnv({ ...SCHEDULE, ...NO_UPSTASH });
    const r = run('gcp-deploy.sh', { DRY_RUN: 'true' });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/\[DRY-RUN\] gcloud run jobs create task-runner /);
    expect(lines(r.calls).filter((c) => !/^(config set project|secrets describe|run services describe|run jobs describe) /.test(c))).toEqual([]);
  });
});

describe('gcp-env.sh DATABASE_PROVIDER', () => {
  const POOLED = 'postgres://u:hunter2@pooled.db.prisma.io:5432/postgres?sslmode=require';
  const DIRECT = 'postgres://u:hunter2@db.prisma.io:5432/postgres?sslmode=require';
  const NEON_FALLBACK = ['DATABASE_URL_PROD=postgres://u:hunter2@ep-x-pooler.example/db', 'DATABASE_URL_UNPOOLED_PROD=postgres://u:hunter2@ep-x.example/db'];

  function runWith(lines: string[], env: Record<string, string> = {}) {
    const file = path.join(root, '.env.production.local');
    const rest = readFileSync(file, 'utf8').split('\n').filter((l) => !/^(DATABASE_URL|DIRECT_URL)=/.test(l));
    writeFileSync(file, [...rest, ...lines, ''].join('\n'));
    return run('gcp-deploy.sh', env);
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

  it('never uses the restricted role on Prisma Postgres, even when its secret exists', () => {
    const lines = ['DATABASE_PROVIDER=prisma-postgres', `DATABASE_URL=${POOLED}`, `DIRECT_URL=${DIRECT}`];
    const services: Record<string, string>[] = [{ FAKE_NO_SERVICE: 'Cannot find service [app]' }, { FAKE_SERVICE_JSON: '{"name":"app-runtime-database-url"}' }];
    for (const env of services) {
      const r = runWith(lines, env);
      expect(r.status).toBe(0);
      expect(deployed(r)?.join(' ')).toContain('DATABASE_URL=app-database-url:');
      expect(r.calls.map((c) => c.join(' ')).join('\n')).not.toContain('DATABASE_URL_APP=');
    }
    const refused = runWith(lines, { SWITCH_TO_APP_ROLE: 'true' });
    expect(refused.status).toBe(1);
    expect(deployed(refused)).toBeUndefined();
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

  it('always deploys STATEMENT_TIMEOUT_MS=0 on Prisma Postgres, whose pooler refuses the parameter', () => {
    const lines = ['DATABASE_PROVIDER=prisma-postgres', `DATABASE_URL=${POOLED}`, `DIRECT_URL=${DIRECT}`];
    for (const extra of [[], ['STATEMENT_TIMEOUT_MS='], ['STATEMENT_TIMEOUT_MS=0']]) {
      expect(deployed(runWith([...lines, ...extra]))?.join(' ')).toContain('STATEMENT_TIMEOUT_MS=0');
    }
    const refused = runWith([...lines, 'STATEMENT_TIMEOUT_MS=30000']);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('STATEMENT_TIMEOUT_MS must be 0');
    expect(deployed(refused)).toBeUndefined();
  });
});
