import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Runs scripts/aws-*.sh (Issue #1563) against fake `aws` and `docker` placed first on PATH, in a temp project root.
// Nothing here contacts AWS or a database, and no real .env.production.local is read.

let root: string;

const NEON = ['DATABASE_URL=postgres://owner:hunter2@ep-x-1-pooler.ap-northeast-1.aws.neon.tech/db?sslmode=require', 'DIRECT_URL=postgres://owner:hunter2@ep-x-1.ap-northeast-1.aws.neon.tech/db?sslmode=require'];
const BASE = ['AWS_ACCOUNT_ID=123456789012', 'AUTH_SECRET=auth-hunter2', 'SEED_ADMIN_EMAIL=a@example.com', 'SEED_ADMIN_PASSWORD=pw-hunter2'];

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
  const r = spawnSync('bash', [path.join(root, 'scripts', script)], {
    env: { PATH: `${path.join(root, 'bin')}:${process.env.PATH}`, HOME: root, STATE: state, AWS_POLL_SECONDS: '0', AWS_IAM_WAIT_SECONDS: '0', ...env } as unknown as NodeJS.ProcessEnv,
    encoding: 'utf8',
    input,
  });
  const read = (f: string) => (existsSync(path.join(state, f)) ? readFileSync(path.join(state, f), 'utf8') : '');
  return { ...r, out: r.stdout + r.stderr, calls: read('calls').split('\n').filter(Boolean).map((l) => l.split('\t')), read };
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'aws-deploy-'));
  for (const d of ['scripts', 'bin', 'state']) mkdirSync(path.join(root, d));
  for (const f of readdirSync(__dirname).filter((n) => n.endsWith('.sh') || n === 'aws_config.py')) {
    copyFileSync(path.join(__dirname, f), path.join(root, 'scripts', f));
  }
  cpSync(path.join(__dirname, 'aws'), path.join(root, 'scripts', 'aws'), { recursive: true });
  writeFileSync(path.join(root, 'Dockerfile'), 'FROM scratch\n');
  writeEnv([...BASE, ...NEON]);
  // Notes the configuration each command used: its directory and content, and the directory's mode.
  fake('docker', `printf '%s\\t%s\\t%s\\n' "$1" "\${DOCKER_CONFIG:-}" "$(cat "\${DOCKER_CONFIG:-/none}/config.json" 2>/dev/null)" >> "$STATE/docker"
[[ -z "\${DOCKER_CONFIG:-}" ]] || stat -c %a "$DOCKER_CONFIG" >> "$STATE/docker-mode" 2>/dev/null || true
[[ "$1" == login ]] && cat >/dev/null; exit 0`);
  // Keeps the templates and secrets it is given, so that the tests can read them. A stack exists once it was deployed.
  fake('aws', `case "$1 $2" in
  "sts get-caller-identity") echo "\${FAKE_ACCOUNT:-123456789012}" ;;
  "ec2 describe-vpcs") [[ "$*" == *CidrBlock* ]] && echo 172.31.0.0/16 || echo "\${FAKE_VPC:-vpc-1}" ;;
  "secretsmanager get-secret-value") echo cachehunter2 ;;
  "ec2 describe-subnets") [[ "$*" == *VpcId* ]] && printf 'vpc-1\\tvpc-1\\n' || printf 'subnet-b\\tsubnet-a\\n' ;;
  "iam get-role")
    [[ -z "\${FAKE_ROLE_ERROR:-}" ]] || { echo "An error occurred (\$FAKE_ROLE_ERROR) when calling the GetRole operation" >&2; exit 254; }
    echo arn ;;
  "ecr get-login-password") echo token ;;
  "secretsmanager put-secret-value") cp "\${6#file://}" "$STATE/$4.json" ;;
  "cloudformation deploy") cp "$6" "$STATE/$4.yaml"; [[ "$4" == "\${FAKE_FAIL_STACK:-}" ]] && exit 1; exit 0 ;;
  "cloudformation describe-stack-events")
    # Newest first. e1 and e2 are from an earlier attempt.
    old='e2\\tMigrateTask\\tUPDATE_FAILED\\tan old reason\\ne1\\tapp-migrate\\tUPDATE_IN_PROGRESS\\tUser Initiated\\n'
    if [[ "$*" == *--no-paginate* ]]; then [[ -z "\${FAKE_NEW_STACK:-}" ]] || exit 254; echo e2
    elif [[ -n "\${FAKE_REASON:-}" ]]; then
      printf 'e6\\tapp-migrate\\tUPDATE_ROLLBACK_COMPLETE\\tNone\\ne5\\tOther\\tUPDATE_FAILED\\tResource update cancelled\\nr1\\tapp-migrate\\tUPDATE_ROLLBACK_IN_PROGRESS\\tThe following resource(s) failed to update: [MigrateTask]\\ne4\\tMigrateTask\\tUPDATE_FAILED\\t%s\\ne3\\tFirst\\tCREATE_FAILED\\tcause\\n' "$FAKE_REASON"
      [[ -n "\${FAKE_NEW_STACK:-}" ]] || printf "$old"
    elif [[ -n "\${FAKE_ROLLBACK_REASON:-}" ]]; then
      printf 'e5\\tapp-foundation\\tROLLBACK_COMPLETE\\tNone\\ne4\\tapp-foundation\\tROLLBACK_IN_PROGRESS\\t%s\\ne3\\tapp-foundation\\tCREATE_IN_PROGRESS\\tUser Initiated\\n' "$FAKE_ROLLBACK_REASON"
    else printf "$old"; fi ;;
  "cloudformation describe-stacks")
    if [[ "$6" == *StackStatus* ]]; then
      # FAKE_STUCK_STACK was left behind by an earlier run; FAKE_FAIL_STACK becomes so when its first creation fails.
      if [[ "$4" == "\${FAKE_STUCK_STACK:-}" || ( -n "\${FAKE_NEW_STACK:-}" && "$4" == "\${FAKE_FAIL_STACK:-}" && -f "$STATE/$4.yaml" ) ]]; then echo ROLLBACK_COMPLETE
      elif [[ -n "\${FAKE_NEW_STACK:-}" ]]; then echo "Stack with id $4 does not exist" >&2; exit 254
      else echo UPDATE_ROLLBACK_COMPLETE; fi
      exit 0
    fi
    if [[ "$4" == *-service && ! -f "$STATE/$4.yaml" && -z "\${FAKE_SERVICE_EXISTS:-}" ]]; then
      echo "An error occurred (ValidationError): Stack with id $4 does not exist" >&2; exit 254
    fi
    key="\${6#*==\\'}"; key="\${key%%\\'*}"
    case "$key" in
      Endpoint) echo app.ecs.ap-northeast-1.on.aws ;;
      RepositoryUri) echo 123456789012.dkr.ecr.ap-northeast-1.amazonaws.com/repo ;;
      *) echo "$key" ;;
    esac ;;
  "ecs run-task") [[ -n "\${FAKE_NO_TASK:-}" ]] && printf 'None\\tRESOURCE:ENI\\n' || printf 'task-1\\tNone\\n' ;;
  "ecs describe-tasks")
    if [[ ! -f "$STATE/polled" ]]; then touch "$STATE/polled"; printf 'RUNNING\\tNone\\tNone\\n'
    else printf 'STOPPED\\t%s\\tEssential container in task exited\\n' "\${FAKE_EXIT:-0}"; fi ;;
esac
exit 0`);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const deploys = (calls: string[][], stack: string) => calls.filter((c) => c.slice(0, 5).join(' ') === `aws cloudformation deploy --stack-name ${stack}`);
const index = (calls: string[][], start: string) => calls.findIndex((c) => c.join(' ').startsWith(start));

describe('aws-deploy.sh', () => {
  it('migrates on the new image before it updates the service, and sets AUTH_URL once the address exists', () => {
    const r = run('aws-deploy.sh');
    expect(r.out).toContain('Deploy complete');
    expect(r.status).toBe(0);
    const order = ['aws cloudformation deploy --stack-name app-foundation', 'docker build', 'aws cloudformation deploy --stack-name app-migrate',
      'aws ecs run-task', 'aws cloudformation deploy --stack-name app-service'].map((s) => index(r.calls, s));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const service = deploys(r.calls, 'app-service');
    expect(service.map((c) => c.find((a) => a.startsWith('AppUrl=')))).toEqual(['AppUrl=', 'AppUrl=https://app.ecs.ap-northeast-1.on.aws']);
    expect(service[0]).toContain('SubnetIds=subnet-a,subnet-b');
    const image = (name: string, c: string[]) => c.find((a) => a.startsWith(`${name}=`))!.split('=')[1];
    expect(image('JobImage', service[0])).toBe(image('Image', deploys(r.calls, 'app-migrate')[0]));
    for (const c of r.calls.filter((x) => x[1] === 'build')) expect(c.join(' ')).toContain('--platform linux/amd64');
  });

  it('updates an existing service once, and prefers AWS_APP_URL', () => {
    const again = run('aws-deploy.sh', { FAKE_SERVICE_EXISTS: '1' });
    expect(deploys(again.calls, 'app-service')).toHaveLength(1);
    rmSync(path.join(root, 'state', 'calls'));
    writeEnv([...BASE, ...NEON, 'AWS_APP_URL=https://app.example.com']);
    const custom = deploys(run('aws-deploy.sh').calls, 'app-service');
    expect(custom).toHaveLength(1);
    expect(custom[0]).toContain('AppUrl=https://app.example.com');
  });

  it.each([
    ['the migration exits with an error', { FAKE_EXIT: '1' }, 'exit code 1'],
    ['its container never started', { FAKE_EXIT: 'None' }, 'exit code None'],
    ['ECS starts no task', { FAKE_NO_TASK: '1' }, 'RESOURCE:ENI'],
    ['the migrate stack fails', { FAKE_FAIL_STACK: 'app-migrate' }, ''],
  ])('leaves the service alone when %s', (_name, env, message) => {
    const r = run('aws-deploy.sh', env as unknown as Record<string, string>);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(message);
    expect(deploys(r.calls, 'app-service')).toEqual([]);
  });

  it.each([['an existing stack', {}], ['a new stack', { FAKE_NEW_STACK: '1' }]])('prints why %s failed, the cause first, and nothing of an earlier attempt', (_name, env) => {
    const r = run('aws-deploy.sh', { FAKE_FAIL_STACK: 'app-migrate', FAKE_REASON: 'No such image', ...env } as unknown as Record<string, string>);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('what failed in the stack app-migrate:\n  First  CREATE_FAILED  cause\n  MigrateTask  UPDATE_FAILED  No such image\n');
    expect(r.out).not.toMatch(/old reason|cancelled|aws login|ROLLBACK_IN_PROGRESS/);
    expect(r.out.includes('delete-stack')).toBe('FAKE_NEW_STACK' in env);
  });

  it('advises a new sign-in when CloudFormation refuses the old one', () => {
    const r = run('aws-deploy.sh', { FAKE_FAIL_STACK: 'app-migrate', FAKE_REASON: 'The security token included in the request is invalid. (Service: Ecs)' });
    expect(r.stderr).toContain('aws logout && aws login');
  });

  const DENIED = "AccessDenied. User doesn't have permission to call ec2:DescribeVpcs. Rollback requested by user.";
  const DELETE = ['delete-stack', 'wait stack-delete-complete'].map((c) => `aws cloudformation ${c} --stack-name app-foundation --region ap-northeast-1\n`);

  it('prints the reason of the stack itself when it failed before any resource, and how to continue', () => {
    const r = run('aws-deploy.sh', { FAKE_FAIL_STACK: 'app-foundation', FAKE_NEW_STACK: '1', FAKE_ROLLBACK_REASON: DENIED });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`what failed in the stack app-foundation:\n  app-foundation  ROLLBACK_IN_PROGRESS  ${DENIED}\n`);
    expect(r.stderr).toContain('aws logout && aws login');
    expect(r.stderr).toContain('check the permissions of the role');
    for (const line of DELETE) expect(r.stderr).toContain(line);
    expect(r.calls.some((c) => c[2] === 'delete-stack')).toBe(false);
  });

  it('stops at a stack whose first creation failed in an earlier run, with the reason, and deletes nothing', () => {
    const r = run('aws-deploy.sh', { FAKE_STUCK_STACK: 'app-foundation', FAKE_ROLLBACK_REASON: DENIED });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('the first creation of the stack app-foundation failed');
    expect(r.stderr).toContain(DENIED);
    for (const line of DELETE) expect(r.stderr).toContain(line);
    expect(r.calls.some((c) => c[1] === 'cloudformation' && ['deploy', 'delete-stack'].includes(c[2]))).toBe(false);
  });

  it('prints no reason when the failed attempt left no event', () => {
    const r = run('aws-deploy.sh', { FAKE_FAIL_STACK: 'app-migrate' });
    expect(r.status).not.toBe(0);
    expect(r.out).not.toContain('what failed in the stack');
  });

  it.each([
    ['exists', '', false],
    ['is missing', 'NoSuchEntity', true],
    ['cannot be checked', 'AccessDenied', false],
  ])('creates the ECS service-linked role before the first stack only when it is missing: %s', (_name, error, created) => {
    const r = run('aws-deploy.sh', { FAKE_ROLE_ERROR: error });
    expect(r.status).toBe(0);
    const at = index(r.calls, 'aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com');
    expect(at >= 0).toBe(created);
    if (created) expect(at).toBeLessThan(index(r.calls, 'aws cloudformation deploy'));
    expect(r.out.includes('could not check the role')).toBe(error === 'AccessDenied');
  });

  it('logs in and pushes with its own Docker configuration, and leaves the user\'s alone', () => {
    const own = JSON.stringify({ credsStore: 'desktop.exe', credHelpers: { 'x.pkg.dev': 'gcloud' }, currentContext: 'remote' });
    mkdirSync(path.join(root, '.docker', 'contexts'), { recursive: true });
    writeFileSync(path.join(root, '.docker', 'config.json'), own);
    const r = run('aws-deploy.sh');
    expect(r.status).toBe(0);
    const uses = r.read('docker').split('\n').filter(Boolean).map((l) => l.split('\t'));
    expect(uses.map((u) => u[0])).toEqual(['login', 'build', 'build', 'push', 'push']);
    for (const [command, dir, config] of uses) {
      if (command === 'build') {
        expect(dir).toBe('');
        continue;
      }
      expect(JSON.parse(config)).toEqual({ auths: { '123456789012.dkr.ecr.ap-northeast-1.amazonaws.com': {} }, currentContext: 'remote' });
      expect(existsSync(dir)).toBe(false);
    }
    expect(new Set(r.read('docker-mode').split('\n').filter(Boolean))).toEqual(new Set(['700']));
    expect(readFileSync(path.join(root, '.docker', 'config.json'), 'utf8')).toBe(own);
    expect(existsSync(path.join(root, '.docker', 'contexts'))).toBe(true);
  });

  it('gives the app the restricted role and never the owner, and prints no secret', () => {
    writeEnv([...BASE, ...NEON, 'REDIS_URL=rediss://:hunter2@r.example.com:6379', 'MY_KEY=k-hunter2', 'UNLISTED=x', 'AWS_APP_VARIABLES=MY_KEY']);
    const r = run('aws-deploy.sh');
    expect(r.status).toBe(0);
    const app = JSON.parse(r.read('AppSecretArn.json'));
    expect(Object.keys(app).sort()).toEqual(['AUTH_SECRET', 'DATABASE_URL', 'MY_KEY', 'REDIS_URL']);
    expect(app.DATABASE_URL).toMatch(/^postgres:\/\/app_runtime:[0-9a-f]{64}@ep-x-1-pooler/);
    const job = JSON.parse(r.read('JobSecretArn.json'));
    expect(job.DATABASE_URL).toContain('owner:hunter2');
    expect(job.DATABASE_URL_APP).toBe(app.DATABASE_URL);
    expect(r.read('app-service.yaml')).toContain('${Arn}:MY_KEY::');
    // Neither the output, a command line nor a template holds a value.
    for (const text of [r.out, r.read('calls'), r.read('app-service.yaml'), r.read('app-migrate.yaml')]) {
      expect(text).not.toContain('hunter2');
      expect(text).not.toContain(app.DATABASE_URL.split(':')[2].split('@')[0]);
    }
  });

  describe('Redis (Issue #1601)', () => {
    const foundation = (calls: string[][]) => deploys(calls, 'app-foundation')[0];

    it('creates a cache when REDIS_URL is blank and gives the app its address, without printing the password', () => {
      const r = run('aws-deploy.sh');
      expect(r.status).toBe(0);
      expect(foundation(r.calls)).toEqual(expect.arrayContaining(['ManagedRedis=true', 'VpcCidr=172.31.0.0/16', 'SubnetIds=subnet-a,subnet-b']));
      expect(JSON.parse(r.read('AppSecretArn.json')).REDIS_URL).toBe('rediss://:cachehunter2@RedisHost:6379');
      expect(r.out + r.read('calls')).not.toContain('cachehunter2');
      expect(r.out).not.toContain('REDIS_URL is not set, so every container');
    });

    it('creates none when REDIS_URL names another Redis', () => {
      writeEnv([...BASE, ...NEON, 'REDIS_URL=rediss://:x@r.example.com:6379']);
      const r = run('aws-deploy.sh');
      expect(foundation(r.calls)).toContain('ManagedRedis=false');
      expect(JSON.parse(r.read('AppSecretArn.json')).REDIS_URL).toBe('rediss://:x@r.example.com:6379');
      expect(r.calls.some((c) => c[2] === 'get-secret-value' || c.join(' ').includes('ElastiCache'))).toBe(false);
    });

    it('creates the service-linked role of ElastiCache when it is missing', () => {
      const r = run('aws-deploy.sh', { FAKE_ROLE_ERROR: 'NoSuchEntity' });
      const at = index(r.calls, 'aws iam create-service-linked-role --aws-service-name elasticache.amazonaws.com');
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(index(r.calls, 'aws cloudformation deploy'));
    });
  });

  it('uses the owner on Prisma Postgres, without a statement timeout', () => {
    writeEnv([...BASE, 'DATABASE_PROVIDER=prisma-postgres', 'DATABASE_URL=postgres://u:p@pooled.db.prisma.io/db?sslmode=require', 'DIRECT_URL=postgres://u:p@db.prisma.io/db?sslmode=require']);
    const r = run('aws-deploy.sh');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.read('AppSecretArn.json'))).toMatchObject({ DATABASE_URL: 'postgres://u:p@pooled.db.prisma.io/db?sslmode=require', STATEMENT_TIMEOUT_MS: '0' });
    expect(JSON.parse(r.read('JobSecretArn.json'))).not.toHaveProperty('DATABASE_URL_APP');
    expect(deploys(r.calls, 'app-migrate')[0]).toContain('AppRoleInUse=false');
  });

  it('reuses the Neon URLs of a Vercel deployment and generates AUTH_SECRET once', () => {
    writeEnv([...BASE.filter((l) => !l.startsWith('AUTH_SECRET')), 'DATABASE_URL_PROD=postgres://o:p@h-pooler/db?sslmode=require', 'DATABASE_URL_UNPOOLED_PROD=postgres://o:p@h/db?sslmode=require']);
    const first = run('aws-deploy.sh');
    expect(first.status).toBe(0);
    const secret = JSON.parse(first.read('AppSecretArn.json')).AUTH_SECRET;
    expect(secret).toHaveLength(44);
    expect(JSON.parse(first.read('JobSecretArn.json')).DIRECT_URL).toBe('postgres://o:p@h/db?sslmode=require');
    expect(JSON.parse(run('aws-deploy.sh').read('AppSecretArn.json')).AUTH_SECRET).toBe(secret);
  });

  it.each([
    ['another account', [], { FAKE_ACCOUNT: '999999999999' }, 'signed in to account 999999999999'],
    ['no default VPC', [], { FAKE_VPC: 'None' }, 'no default VPC'],
    ['an http address', ['AWS_APP_URL=http://x.example'], {}, 'must start with https://'],
    ['a database URL without TLS', ['DATABASE_URL=postgres://u:hunter2@h.example/db'], {}, 'DATABASE_URL must use TLS'],
    ['a bad service name', ['SERVICE_NAME=My_App'], {}, 'SERVICE_NAME must be'],
  ])('stops before any change with %s', (_name, lines, env, message) => {
    writeEnv([...BASE, ...NEON, ...lines]);
    const r = run('aws-deploy.sh', env as unknown as Record<string, string>);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(message);
    expect(r.calls.some((c) => c.join(' ').includes('cloudformation deploy') || c[0] === 'docker')).toBe(false);
  });

  it.each([['DIRECT_URL', 'must not name DIRECT_URL'], ['NOT_SET', 'which is not set']])('refuses AWS_APP_VARIABLES=%s', (name, message) => {
    writeEnv([...BASE, ...NEON, `AWS_APP_VARIABLES=${name}`]);
    const r = run('aws-deploy.sh');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(deploys(r.calls, 'app-service')).toEqual([]);
  });

  it('DRY_RUN calls nothing, changes no file and prints no secret', () => {
    const before = readFileSync(path.join(root, '.env.production.local'), 'utf8');
    const r = run('aws-deploy.sh', { DRY_RUN: 'true' });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.out).toContain('Dry run complete');
    expect(r.out).toContain('[DRY-RUN] aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com');
    expect(r.out).not.toContain('hunter2');
    expect(readFileSync(path.join(root, '.env.production.local'), 'utf8')).toBe(before);
  });
});

describe('aws-seed.sh', () => {
  it('runs one command in the migrate task and reports its failure', () => {
    const env = { SEED_COMMAND: 'db:grant-all-permissions -- --force', SEED_ENV: 'DRY_RUN=true' };
    const r = run('aws-seed.sh', env);
    expect(r.status).toBe(0);
    const call = r.calls.find((c) => c[1] === 'ecs' && c[2] === 'run-task')!;
    expect(JSON.parse(call[call.indexOf('--overrides') + 1])).toEqual({
      containerOverrides: [{ name: 'migrate', command: ['npm', 'run', 'db:grant-all-permissions', '--', '--force'], environment: [{ name: 'DRY_RUN', value: 'true' }] }],
    });
    expect(run('aws-seed.sh', { FAKE_EXIT: '3' }).status).toBe(1);
  });
});

describe('aws-teardown.sh', () => {
  it('deletes nothing unless the service name is typed, and then in reverse order', () => {
    const no = run('aws-teardown.sh', {}, 'yes\n');
    expect(no.status).toBe(1);
    expect(no.calls.some((c) => c[2] === 'delete-stack')).toBe(false);
    const yes = run('aws-teardown.sh', {}, 'app\n');
    expect(yes.status).toBe(0);
    expect(yes.calls.filter((c) => c[2] === 'delete-stack').map((c) => c[4])).toEqual(['app-service', 'app-migrate', 'app-foundation']);
  });
});

describe('aws-verify.sh', () => {
  const answer = (pab: string, lock = 'Enabled') => fake('aws', `case "$1 $2" in
  "cloudformation describe-stacks") [[ "$*" == *StackStatus* ]] && echo UPDATE_COMPLETE || echo name ;;
  "s3api get-public-access-block") printf '${pab}\\n' ;;
  "s3api get-object-lock-configuration") echo ${lock} ;;
  "secretsmanager describe-secret") echo '{"v1": ["AWSCURRENT"]}' ;;
esac`);

  it('passes for private buckets and only reads', () => {
    answer('True\\tTrue\\tTrue\\tTrue');
    const r = run('aws-verify.sh', { AUDIT_LOG_S3_BUCKET: 'audit' });
    expect(r.out).toContain('8 passed, 0 failed');
    expect(r.status).toBe(0);
    for (const c of r.calls) expect(c[2]).toMatch(/^(describe|get)-/);
    expect(r.calls.some((c) => c[2] === 'get-secret-value')).toBe(false);
  });

  it.each([['True\\tTrue\\tFalse\\tTrue', 'Enabled', 'FAIL attachment_bucket.public_access_block'], ['True\\tTrue\\tTrue\\tTrue', 'None', 'FAIL audit_log_bucket.object_lock']])(
    'fails for %s / %s', (pab, lock, line) => {
      answer(pab, lock);
      const r = run('aws-verify.sh', { AUDIT_LOG_S3_BUCKET: 'audit' });
      expect(r.status).toBe(1);
      expect(r.out).toContain(line);
    });
});
