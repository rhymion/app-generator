import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Runs scripts/azure-*.sh (Issue #1563) against fake `az` and `docker` placed first on PATH, in a temp project root.
// Nothing here contacts Azure or a database, and no real .env.production.local is read.

/** What the tests read of a template's parameters. */
interface Parameters {
  [name: string]: unknown;
  secretNames: string[];
  secretValues: Record<string, string>;
}

let root: string;

const NEON = ['DATABASE_URL=postgres://owner:hunter2@ep-x-1-pooler.ap-southeast-1.aws.neon.tech/db?sslmode=require', 'DIRECT_URL=postgres://owner:hunter2@ep-x-1.ap-southeast-1.aws.neon.tech/db?sslmode=require'];
const BASE = ['AZURE_SUBSCRIPTION_ID=sub-1', 'AUTH_SECRET=auth-hunter2', 'SEED_ADMIN_EMAIL=a@example.com', 'SEED_ADMIN_PASSWORD=pw-hunter2'];
const REGISTRY = 'crx.azurecr.io';

function writeEnv(lines: string[]) {
  writeFileSync(path.join(root, '.env.production.local'), [...lines, ''].join('\n'));
}

function fake(name: string, body: string) {
  const file = path.join(root, 'bin', name);
  writeFileSync(file, `#!/usr/bin/env bash\n(IFS=$'\\t'; printf '%s\\n' "${name}"$'\\t'"$*") >> "$STATE/calls"\n${body}\n`);
  chmodSync(file, 0o755);
}

function run(script: string, env: Record<string, string> = {}, input = '') {
  const state = path.join(root, 'state');
  rmSync(state, { recursive: true, force: true });
  mkdirSync(state);
  const r = spawnSync('bash', [path.join(root, 'scripts', script)], {
    env: { PATH: `${path.join(root, 'bin')}:${process.env.PATH}`, HOME: root, STATE: state, AZURE_POLL_SECONDS: '0', ...env } as unknown as NodeJS.ProcessEnv,
    encoding: 'utf8',
    input,
  });
  const read = (f: string) => (existsSync(path.join(state, f)) ? readFileSync(path.join(state, f), 'utf8') : '');
  const calls = read('calls').split('\n').filter(Boolean).map((l) => l.split('\t'));
  // The parameters a template was deployed with, as plain values.
  const parameters = (template: string) =>
    Object.fromEntries(Object.entries(JSON.parse(read(`app-${template}.json`)).parameters).map(([k, v]) => [k, (v as { value: unknown }).value])) as Parameters;
  return { ...r, out: r.stdout + r.stderr, calls, read, parameters };
}

const index = (calls: string[][], start: string) => calls.findIndex((c) => c.join(' ').startsWith(start));
const deployed = (calls: string[][]) => calls.filter((c) => c.slice(0, 4).join(' ') === 'az deployment group create').map((c) => c[c.indexOf('--name') + 1]);

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'azure-deploy-'));
  for (const d of ['scripts', 'bin', 'state']) mkdirSync(path.join(root, d));
  for (const f of readdirSync(__dirname).filter((n) => n.endsWith('.sh') || n === 'azure_config.py')) {
    copyFileSync(path.join(__dirname, f), path.join(root, 'scripts', f));
  }
  cpSync(path.join(__dirname, 'azure'), path.join(root, 'scripts', 'azure'), { recursive: true });
  writeFileSync(path.join(root, 'Dockerfile'), 'FROM scratch\n');
  writeEnv([...BASE, ...NEON]);
  fake('docker', `printf '%s\\t%s\\n' "$1" "\${DOCKER_CONFIG:-}" >> "$STATE/docker"; [[ "$1" == login ]] && cat > "$STATE/token"; exit 0`);
  // Keeps the parameter files it is given, so that the tests can read them.
  fake('az', `arg() { local want="$1"; shift; while [[ $# -gt 0 ]]; do [[ "$1" == "$want" ]] && { printf '%s' "$2"; return; }; shift; done; }
name="$(arg --name "$@")"; query="$(arg --query "$@")"
case "$1 $2 $3 $4" in
  "bicep version "*)
    [[ -z "\${FAKE_NO_ICU:-}" ]] || { echo "ERROR: Couldn't find a valid ICU package installed on the system. Please install libicu (or icu-libs)" >&2; exit 1; }
    [[ -z "\${FAKE_NO_BICEP:-}" || -f "$STATE/bicep" ]] || { echo 'ERROR: Bicep CLI not found. Install it now by running "az bicep install".' >&2; exit 1; } ;;
  "bicep install "*) touch "$STATE/bicep" ;;
  "account show "*) exit \${FAKE_NO_LOGIN:-0} ;;
  "provider show "*) echo "\${FAKE_PROVIDER:-Registered}" ;;
  "group exists "*) echo "\${FAKE_GROUP:-false}" ;;
  "acr login "*) echo token ;;
  "deployment group create "*)
    file="$(arg --parameters "$@")"; cp "\${file#@}" "$STATE/$name.json"
    [[ "$name" == "\${FAKE_FAIL:-}" ]] && exit 1; exit 0 ;;
  "deployment group show "*)
    case "$query" in
      properties.outputs) echo '{"registryServer": {"type": "String", "value": "${REGISTRY}"}, "appDomain": {"type": "String", "value": "x.azurecontainerapps.io"}}' ;;
      *registryServer*) echo ${REGISTRY} ;;
      *registryName*) echo crx ;;
      *redisId*) echo /subscriptions/sub-1/redis-1 ;;
      *redisHost*) echo redis-1.japaneast.redis.azure.net ;;
      *url*) echo https://app.x.azurecontainerapps.io ;;
    esac ;;
  "resource list "*)
    if [[ "$query" == *tags* ]]; then
      type="$(arg --resource-type "$@")"
      [[ -n "\${FAKE_EMPTY:-}" || "$type" == Microsoft.App/jobs || ( "$type" == Microsoft.Cache/* && -z "\${FAKE_REDIS:-}" ) ]] || echo "/subscriptions/sub-1/resourceGroups/app-rg/providers/$type/x"
    elif [[ "$query" == *"'app-migrate'"* || -n "\${FAKE_EXISTS:-}" ]]; then echo /id; fi ;;
  "containerapp show "*)
    if [[ "$query" == *customDomains* ]]; then echo '[{"name": "app.example.com", "bindingType": "SniEnabled", "certificateId": "/c"}]'
    else echo "\${FAKE_READY:-true}"; fi ;;
  "containerapp job show "*) echo '[{"name": "migrate", "image": "i", "command": ["npm", "run", "db:deploy"], "env": [{"name": "DATABASE_URL", "secretRef": "database-url"}, {"name": "DRY_RUN", "value": "x"}], "resources": {"cpu": 1.0, "memory": "2Gi", "ephemeralStorage": "4Gi"}, "probes": []}]' ;;
  "containerapp job execution "*)
    if [[ ! -f "$STATE/polled" ]]; then touch "$STATE/polled"; echo "\${FAKE_FIRST:-Running}"; else echo "\${FAKE_STATUS:-Succeeded}"; fi ;;
  "rest --method post "*) if [[ "$*" == */listKeys* ]]; then echo 'hunter2+a/b='; exit 0; fi
    [[ -n "\${FAKE_NO_START:-}" ]] || echo app-migrate-1 ;;
esac
exit 0`);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('azure-deploy.sh', () => {
  it('migrates on the new image before it deploys the app, always in the configured subscription', () => {
    const r = run('azure-deploy.sh');
    expect(r.out).toContain('Login page: https://app.x.azurecontainerapps.io/en/login');
    expect(r.status).toBe(0);
    const order = ['az group create', 'az deployment group create --name app-foundation', 'docker login', 'docker build',
      'docker push', 'az deployment group create --name app-migrate', 'az rest --method post --url', 'az deployment group create --name app-service'].map((s) => index(r.calls, s));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const c of r.calls.filter((x) => x[0] === 'az' && x[1] !== 'bicep')) expect(c[c.indexOf('--subscription') + 1]).toBe('sub-1');
    const service = r.parameters('service');
    expect(service).toMatchObject({ appUrl: '', customDomains: [], minReplicas: 0, maxReplicas: 10, taskSchedule: '', foundation: { registryServer: REGISTRY } });
    expect(service.jobImage).toBe(r.parameters('migrate').image);
    expect(service.serviceImage).toMatch(/^crx\.azurecr\.io\/app:service-/);
    expect(r.calls.some((c) => c.includes('register'))).toBe(false);
  });

  it('registers a missing resource provider first and keeps an existing resource group', () => {
    const r = run('azure-deploy.sh', { FAKE_PROVIDER: 'NotRegistered', FAKE_GROUP: 'true' });
    expect(r.status).toBe(0);
    const registered = r.calls.filter((c) => c[1] === 'provider' && c[2] === 'register');
    expect(registered).toHaveLength(7);
    for (const c of registered) expect(c).toContain('--wait');
    expect(r.calls.lastIndexOf(registered[6])).toBeLessThan(index(r.calls, 'az deployment'));
    expect(index(r.calls, 'az group create')).toBe(-1);
  });

  it('repeats the bound domains and deletes the task job when there is no schedule any more', () => {
    const r = run('azure-deploy.sh', { FAKE_EXISTS: '1' });
    expect(r.status).toBe(0);
    expect(r.parameters('service').customDomains).toEqual([{ name: 'app.example.com', bindingType: 'SniEnabled', certificateId: '/c' }]);
    expect(r.calls.find((c) => c.slice(1, 4).join(' ') === 'containerapp job delete')).toContain('app-tasks');
    writeEnv([...BASE, ...NEON, 'AZURE_TASK_SCHEDULE="0 17 * * *"', 'AZURE_APP_URL=https://app.example.com']);
    const scheduled = run('azure-deploy.sh', { FAKE_EXISTS: '1' });
    expect(scheduled.parameters('service')).toMatchObject({ taskSchedule: '0 17 * * *', appUrl: 'https://app.example.com' });
    expect(scheduled.calls.some((c) => c.includes('delete'))).toBe(false);
  });

  it.each([
    ['the migration fails', { FAKE_STATUS: 'Failed' }, 'ended with status Failed'],
    ['Azure starts no execution', { FAKE_NO_START: '1' }, 'did not start the job'],
    ['the job cannot be deployed', { FAKE_FAIL: 'app-migrate' }, ''],
  ])('leaves the app alone when %s', (_name, env, message) => {
    const r = run('azure-deploy.sh', env as unknown as Record<string, string>);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(message);
    expect(deployed(r.calls)).not.toContain('app-service');
  });

  it('fails when the new revision does not become ready', () => {
    const r = run('azure-deploy.sh', { FAKE_READY: 'false', AZURE_READY_TIMEOUT_MINUTES: '0' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('did not become ready');
    expect(r.out).not.toContain('Deploy complete');
  });

  it('gives the app the restricted role and never the owner, and prints no secret', () => {
    writeEnv([...BASE, ...NEON, 'REDIS_URL=rediss://:hunter2@r.example.com:6379', 'MY_KEY=k-hunter2', 'UNLISTED=x', 'AZURE_APP_VARIABLES=MY_KEY']);
    const r = run('azure-deploy.sh');
    expect(r.status).toBe(0);
    const service = r.parameters('service');
    expect(service.secretNames).toEqual(['AUTH_SECRET', 'DATABASE_URL', 'MY_KEY', 'REDIS_URL']);
    expect(Object.keys(service.secretValues).sort()).toEqual(service.secretNames);
    expect(service.secretValues.DATABASE_URL).toMatch(/^postgres:\/\/app_runtime:[0-9a-f]{64}@ep-x-1-pooler/);
    const migrate = r.parameters('migrate');
    expect(migrate.appRoleInUse).toBe(true);
    expect(migrate.secretValues.DATABASE_URL).toContain('owner:hunter2');
    expect(migrate.secretValues.DATABASE_URL_APP).toBe(service.secretValues.DATABASE_URL);
    const { secretValues: _1, ...visible } = service;
    for (const text of [r.out, r.read('calls'), JSON.stringify(visible)]) {
      expect(text).not.toContain('hunter2');
      expect(text).not.toContain(service.secretValues.DATABASE_URL.split(':')[2].split('@')[0]);
    }
  });

  describe('Redis (Issue #1601)', () => {
    const deleted = (calls: string[][]) => calls.filter((c) => c.slice(1, 3).join(' ') === 'resource delete');
    const OTHER = 'REDIS_URL=rediss://:x@r.example.com:6379';

    it('creates Azure Managed Redis when REDIS_URL is blank and gives the app its address, without printing the key', () => {
      const r = run('azure-deploy.sh', { FAKE_REDIS: '1' });
      expect(r.status).toBe(0);
      expect(r.parameters('foundation').managedRedis).toBe(true);
      const url = r.parameters('service').secretValues.REDIS_URL;
      expect(url).toBe('rediss://:hunter2%2Ba%2Fb%3D@redis-1.japaneast.redis.azure.net:10000');
      expect(decodeURIComponent(new URL(url).password)).toBe('hunter2+a/b=');
      expect(r.out + r.read('calls')).not.toContain('hunter2');
      expect(deleted(r.calls)).toEqual([]);
    });

    it('creates none when REDIS_URL names another one, and deletes its own after the app has moved', () => {
      writeEnv([...BASE, ...NEON, OTHER]);
      const r = run('azure-deploy.sh', { FAKE_REDIS: '1', FAKE_PROVIDER: 'NotRegistered' });
      expect(r.status).toBe(0);
      expect(r.parameters('foundation').managedRedis).toBe(false);
      expect(r.parameters('service').secretValues.REDIS_URL).toBe('rediss://:x@r.example.com:6379');
      expect(r.calls.some((c) => c.includes('register') && c.includes('Microsoft.Cache'))).toBe(false);
      expect(deleted(r.calls).map((c) => c[4])).toEqual(['/subscriptions/sub-1/resourceGroups/app-rg/providers/Microsoft.Cache/redisEnterprise/x']);
      expect(r.calls.indexOf(deleted(r.calls)[0])).toBeGreaterThan(index(r.calls, 'az deployment group create --name app-service'));
      expect(deleted(run('azure-deploy.sh').calls)).toEqual([]);
    });
  });

  it('uses the owner on Prisma Postgres', () => {
    writeEnv([...BASE, 'DATABASE_PROVIDER=prisma-postgres', 'DATABASE_URL=postgres://u:p@pooled.db.prisma.io/db?sslmode=require', 'DIRECT_URL=postgres://u:p@db.prisma.io/db?sslmode=require']);
    const r = run('azure-deploy.sh');
    expect(r.status).toBe(0);
    expect(r.parameters('service').secretValues).toMatchObject({ DATABASE_URL: 'postgres://u:p@pooled.db.prisma.io/db?sslmode=require', STATEMENT_TIMEOUT_MS: '0' });
    expect(r.parameters('migrate').appRoleInUse).toBe(false);
  });

  it('logs in and pushes with its own Docker configuration and builds with the user\'s', () => {
    const r = run('azure-deploy.sh');
    const uses = r.read('docker').split('\n').filter(Boolean).map((l) => l.split('\t'));
    expect(uses.map((u) => [u[0], u[1] !== ''])).toEqual([['login', true], ['build', false], ['build', false], ['push', true], ['push', true]]);
    expect(r.read('token')).toBe('token\n');
    expect(existsSync(uses[0][1])).toBe(false);
  });

  it('keeps copies of the audit log only when the retention is set, and then for the app and the tasks', () => {
    const off = run('azure-deploy.sh');
    expect(off.parameters('foundation').auditLog).toBe(false);
    expect(off.parameters('service')).toMatchObject({ auditLogRetentionDays: 0, auditLogRetentionMode: 'unlocked' });
    writeEnv([...BASE, ...NEON, 'AUDIT_LOG_AZURE_RETENTION_DAYS=400', 'AUDIT_LOG_AZURE_RETENTION_MODE=locked']);
    const on = run('azure-deploy.sh');
    expect(on.status).toBe(0);
    expect(on.parameters('foundation').auditLog).toBe(true);
    expect(on.parameters('service')).toMatchObject({ auditLogRetentionDays: 400, auditLogRetentionMode: 'locked' });
  });

  it('stops before any change when Bicep does not start, and names the ICU package', () => {
    const r = run('azure-deploy.sh', { FAKE_NO_ICU: '1' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('Bicep CLI does not start');
    expect(r.out).toContain("apt-cache search '^libicu[0-9]+$'");
    expect(r.calls.map((c) => c[1])).toEqual(['account', 'bicep']);
  });

  it('installs Bicep when it is missing', () => {
    const r = run('azure-deploy.sh', { FAKE_NO_BICEP: '1' });
    expect(r.status).toBe(0);
    expect(index(r.calls, 'az bicep install')).toBeLessThan(index(r.calls, 'az group'));
  });

  it.each([
    ['a retention that is no number of days', ['AUDIT_LOG_AZURE_RETENTION_DAYS=1y'], {}, 'AUDIT_LOG_AZURE_RETENTION_DAYS must be'],
    ['a retention above 3650 days', ['AUDIT_LOG_AZURE_RETENTION_DAYS=3651'], {}, 'AUDIT_LOG_AZURE_RETENTION_DAYS must be'],
    ['an unknown retention mode', ['AUDIT_LOG_AZURE_RETENTION_DAYS=30', 'AUDIT_LOG_AZURE_RETENTION_MODE=Locked'], {}, 'AUDIT_LOG_AZURE_RETENTION_MODE must be'],
    ['no access to the subscription', [], { FAKE_NO_LOGIN: '1' }, 'cannot use subscription sub-1'],
    ['no subscription', ['AZURE_SUBSCRIPTION_ID='], {}, 'AZURE_SUBSCRIPTION_ID is required'],
    ['an http address', ['AZURE_APP_URL=http://x.example'], {}, 'must start with https://'],
    ['a schedule in the format of AWS', ['AZURE_TASK_SCHEDULE="cron(0 2 * * ? *)"'], {}, 'five fields'],
    ['a database URL without TLS', ['DATABASE_URL=postgres://u:hunter2@h.example/db'], {}, 'DATABASE_URL must use TLS'],
    ['a service name with a double hyphen', ['SERVICE_NAME=my--app'], {}, 'SERVICE_NAME must be'],
    ['a service name that is too long', ['SERVICE_NAME=abcdefghijklmnopqrstu'], {}, 'SERVICE_NAME must be'],
  ])('stops before any change with %s', (_name, lines, env, message) => {
    writeEnv([...BASE, ...NEON, ...lines]);
    const r = run('azure-deploy.sh', env as unknown as Record<string, string>);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(message);
    expect(r.calls.filter((c) => c[1] !== 'account')).toEqual([]);
  });

  it.each([['DIRECT_URL', 'must not name DIRECT_URL'], ['AZURE_CLIENT_ID', 'must not name AZURE_CLIENT_ID'], ['AUDIT_LOG_AZURE_CONTAINER', 'must not name AUDIT_LOG_AZURE_CONTAINER'], ['NOT_SET', 'which is not set']])('refuses AZURE_APP_VARIABLES=%s', (name, message) => {
    writeEnv([...BASE, ...NEON, `AZURE_APP_VARIABLES=${name}`]);
    const r = run('azure-deploy.sh');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(deployed(r.calls)).not.toContain('app-service');
  });

  it('DRY_RUN calls nothing, changes no file and prints no secret', () => {
    const before = readFileSync(path.join(root, '.env.production.local'), 'utf8');
    const r = run('azure-deploy.sh', { DRY_RUN: 'true' });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.out).toContain('Dry run complete');
    expect(r.out).not.toContain('hunter2');
    expect(readFileSync(path.join(root, '.env.production.local'), 'utf8')).toBe(before);
  });
});

describe('azure-seed.sh', () => {
  it('replaces the command of the migrate job for one execution and reports its failure', () => {
    const env = { SEED_COMMAND: 'db:grant-all-permissions -- --force', SEED_ENV: 'DRY_RUN=true' };
    const r = run('azure-seed.sh', env);
    expect(r.out).toContain('OK');
    expect(r.status).toBe(0);
    const call = r.calls.find((c) => c[1] === 'rest')!;
    expect(call[call.indexOf('--url') + 1]).toContain('/resourceGroups/app-rg/providers/Microsoft.App/jobs/app-migrate/start?');
    expect(JSON.parse(call[call.indexOf('--body') + 1])).toEqual({
      containers: [{
        name: 'migrate', image: 'i', command: ['npm', 'run', 'db:grant-all-permissions', '--', '--force'],
        env: [{ name: 'DATABASE_URL', secretRef: 'database-url' }, { name: 'DRY_RUN', value: 'true' }], resources: { cpu: 1, memory: '2Gi' },
      }],
    });
    expect(run('azure-seed.sh', { FAKE_STATUS: 'Failed' }).status).toBe(1);
  });
});

describe('azure-teardown.sh', () => {
  const removed = (calls: string[][]) => calls.filter((c) => ['delete', 'purge'].includes(c[2])).map((c) => (c[2] === 'purge' ? 'purge' : c[4].split('/providers/')[1]));

  it('deletes nothing unless the service name is typed, and then everything but the attachments, apps first', () => {
    const no = run('azure-teardown.sh', {}, 'yes\n');
    expect(no.status).toBe(1);
    expect(removed(no.calls)).toEqual([]);
    const yes = run('azure-teardown.sh', { FAKE_REDIS: '1' }, 'app\n');
    expect(yes.status).toBe(0);
    expect(removed(yes.calls)).toEqual(['Microsoft.App/containerApps/x', 'Microsoft.App/managedEnvironments/x', 'Microsoft.ContainerRegistry/registries/x',
      'Microsoft.Cache/redisEnterprise/x', 'Microsoft.KeyVault/vaults/x', 'purge', 'Microsoft.OperationalInsights/workspaces/x', 'Microsoft.ManagedIdentity/userAssignedIdentities/x']);
    expect(yes.calls.some((c) => c.join(' ').includes('Microsoft.Storage'))).toBe(false);
    expect(run('azure-teardown.sh', { FAKE_EMPTY: '1' }).out).toContain('Nothing to delete');
    expect(run('azure-teardown.sh', { DRY_RUN: 'true' }).calls).toEqual([]);
  });
});

describe('azure-verify.sh', () => {
  const answer = (anonymous: string) => fake('az', `case "$*" in
  *provisioningState*) echo Succeeded ;;
  *allowBlobPublicAccess*) echo ${anonymous} ;;
  *allowSharedKeyAccess*|*adminUserEnabled*|*allowInsecure*) echo false ;;
  *enableHttpsTrafficOnly*|*enableRbacAuthorization*|*isVersioningEnabled*) echo true ;;
  *immutableStorageWithVersioning*) echo "\${FAKE_WORM:-true}" ;;
  *"value[].name"*) printf 'auth-secret\\ndirect-url\\n' ;;
  *properties.outputs*) echo x ;;
esac`);

  it('passes for a deployment as made by azure-deploy.sh, and only reads', () => {
    answer('false');
    const r = run('azure-verify.sh');
    expect(r.out).toContain('12 passed, 0 failed');
    expect(r.status).toBe(0);
    expect(r.out).toContain('audit_log_storage not configured');
    for (const c of r.calls) expect(c.includes('show') || c.join(' ').includes('rest --method get')).toBe(true);
  });

  it('checks the storage of the audit-log copies when it is configured', () => {
    answer('false');
    const env = { AUDIT_LOG_AZURE_RETENTION_DAYS: '30' };
    expect(run('azure-verify.sh', env).out).toContain('17 passed, 0 failed');
    const unprotected = run('azure-verify.sh', { ...env, FAKE_WORM: 'false' });
    expect(unprotected.status).toBe(1);
    expect(unprotected.out).toContain('FAIL audit_log_storage.retention_per_blob');
  });

  it('fails when the storage allows anonymous access, and when nothing can be read', () => {
    answer('true');
    const r = run('azure-verify.sh');
    expect(r.status).toBe(1);
    expect(r.out).toContain('FAIL attachment_storage.no_anonymous_access');
    fake('az', 'exit 1');
    expect(run('azure-verify.sh').out).toContain('0 passed, 12 failed');
  });
});
