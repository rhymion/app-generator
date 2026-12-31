# Deploying to AWS (ECS Express Mode, CloudFormation)

One command, `scripts/aws-deploy.sh`, creates and updates everything except the database. The design follows the GCP
scripts ([gcp-automation-design.md](gcp-automation-design.md)); the differences are below.

A consumer app was deployed with it to a real AWS account in 2026-12; that showed two problems on a first deployment, both fixed since
(#1568, #1569). `scripts/aws-deploy.test.ts` runs the scripts against a fake `aws` CLI. The steps shared with Azure
([azure-deployment.md](azure-deployment.md)) are in `scripts/container-deploy-common.sh`.

## First deployment

1. Set `x-cloud` in `code_generator/json_schema.yaml` (`enabled: true`, `provider: aws`) and run `npm run generate-code`, which writes the
   `Dockerfile`. Commit your migrations (`prisma/migrations/`).
2. Copy `.env.aws.production.local.example` to `.env.production.local`. Required: `AWS_ACCOUNT_ID`, `DATABASE_URL`, `DIRECT_URL` (both with
   `sslmode=require`), `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`. Leave `REDIS_URL`
   blank to have an ElastiCache cache created, which costs money all the time ([cloud-providers.md](cloud-providers.md#redis)). Choose the `AWS_REGION` nearest to the database. Neon has no Tokyo region; Prisma Postgres has one.
3. Install the [deployment tools](../../README.md#deployment-tools) and sign in with the AWS CLI.
4. `DRY_RUN=true ./scripts/aws-deploy.sh` prints the plan without calling AWS. `./scripts/aws-deploy.sh` deploys.
5. `./scripts/aws-seed.sh` once, for the first administrator. It prints the administrator's API key, so the key is also in the CloudWatch
   log until the retention ends; replace it if others can read the log.
6. `./scripts/aws-verify.sh` checks the result, read-only ([deployed-config-verification.md](deployed-config-verification.md)).

For Google sign-in, register `<address>/api/auth/callback/google` with Google after the first deployment.

## What is created

| Stack | Contents |
|---|---|
| `<service>-foundation` | ECR repository, attachment bucket, two secrets, the ElastiCache cache with its password (unless `REDIS_URL` is set), ECS cluster, log group, IAM roles, a security group for the jobs |
| `<service>-migrate` | The task that runs `npm run db:deploy`; `aws-seed.sh` uses it too |
| `<service>-service` | The app as an `AWS::ECS::ExpressGatewayService`; with `AWS_TASK_SCHEDULE`, the scheduled-task runner and its schedule |

Express Mode adds the load balancer, HTTPS certificate, address, scaling and the service's security groups. At least one container
always runs, and the load balancer has a fixed cost; unlike Cloud Run it does not scale to zero.

## Order of a deployment

Foundation, build and push, migration, service. When the migration task does not exit with 0, the script stops and the running version
stays as it is. Write expand-then-contract migrations, because the old version serves on the new schema until the update is through.
Express Mode shifts traffic gradually and rolls back when errors rise.

The load balancer's health check is the login page (`/ja/login`), so a new container has rendered a page before it gets visitors; the first
render is the slow one (#1587). The same check goes on for as long as the container runs, about every 30 seconds. The page needs no session
and no database query, so keep it that way when you change it. The first render took up to 2.7 seconds with 1 vCPU, and the check gives up
after 5; measure again before you set a smaller `AWS_TASK_CPU`.

The address is known only after the first deployment, and Auth.js needs it (`AUTH_URL`), so the first run updates the service twice.

## Secrets and variables

Values go from `.env.production.local` to Secrets Manager; none is in a template, a parameter, a command line or the output.

- `AppSecret`: what the app reads. The service's role can read only this one. On Neon its `DATABASE_URL` is the restricted role
  ([audit-log-append-only.md](audit-log-append-only.md)); `AWS_USE_APP_ROLE=false` uses the owner. Prisma Postgres always uses the owner.
- `RedisSecret`: the password of the cache, made by CloudFormation. The script reads it to put `REDIS_URL` into `AppSecret`.
- `JobSecret`: the owner's connection strings and the seed login, for the migration and the scheduled tasks.

The script passes the common optional variables (Google, SMTP, Stripe, `CRON_SECRET`, ...) when they are set. For any other variable your code
reads, add its name to `AWS_APP_VARIABLES`. A changed value needs a new deployment.

The variable lists in the templates are written by `scripts/aws_config.py` at the `# @secrets` lines, because CloudFormation cannot build
them from a parameter. Deploy with the script, not by uploading a template by hand.

## Scheduled tasks

`AWS_TASK_SCHEDULE="cron(0 2 * * ? *)"` runs `npm run task:run-all` with EventBridge Scheduler, in `AWS_TASK_TIME_ZONE` (default `Asia/Tokyo`,
daylight saving included). Note AWS's own cron format with six fields. Run `aws-seed.sh` first: the runner needs the system user it creates.

## Audit-log copies

Object Lock is chosen when a bucket is created, so create the bucket yourself, then set `AUDIT_LOG_S3_BUCKET` and
`AUDIT_LOG_S3_RETENTION_DAYS` and deploy again. Objects cannot be deleted before the retention ends, by anyone; try a short one first.

```bash
aws s3api create-bucket --bucket <name> --region <region> --object-lock-enabled-for-bucket \
  --create-bucket-configuration LocationConstraint=<region>   # leave this line out in us-east-1
```

## Network and limits

- Default: the public subnets of the default VPC, with public addresses for outbound traffic. `AWS_SUBNET_IDS` selects others. Express
  Mode makes the load balancer **internal** for private subnets; they need a NAT gateway and `AWS_ASSIGN_PUBLIC_IP=DISABLED`.
- The load balancer appends the client address once, so the default `TRUSTED_PROXY_HOPS=1` is right. With CloudFront in front, set it to 2.
- The load balancer drops a connection that is idle for 60 seconds by default.
- Images are built for x86-64, also on Apple silicon.
- Custom domain: add it to the load balancer's listener rule and certificate as in AWS's guide "Updating Resources Outside of Express
  Mode", then set `AWS_APP_URL=https://<domain>` and deploy again.

## When something fails

| Symptom | Cause and action |
|---|---|
| `Failed to create/update the stack` | The script prints the failed resources and AWS's reasons below it, the first failure first. When no resource failed, it prints the reason of the stack itself (`ROLLBACK_IN_PROGRESS`) |
| `AccessDenied` or "User doesn't have permission to call ..." in that reason | Either an old sign-in or a missing permission; the message is the same. If you signed in hours ago: `aws logout`, `aws login`, deploy again (seen once with a sign-in 31 hours old). If it still fails, check the permissions of the role you are signed in with |
| "The security token included in the request is invalid" for a resource, although other calls work | Seen about a day after `aws login`: CloudFormation could not use the old sign-in for its own calls (AWS documents no limit). `aws logout`, `aws login`, deploy again. The stack was rolled back; nothing needs to be deleted |
| "the first creation of the stack ... failed in an earlier run" (`ROLLBACK_COMPLETE`) | AWS cannot update such a stack. The script stops before it changes the stack and prints the reason and the two commands that delete it. Fix the cause, run them, deploy again. The script deletes nothing itself |
| "Unable to assume the service linked role" when the cluster is created | The first use of ECS in the account. `aws-deploy.sh` creates the role `AWSServiceRoleForECS` and waits a minute (`AWS_IAM_WAIT_SECONDS`). If it still fails, delete the failed stack and run again. Without the permission `iam:CreateServiceLinkedRole`, ask an administrator to run `aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com` once. The same goes for ElastiCache: `AWSServiceRoleForElastiCache`, `elasticache.amazonaws.com` |
| "Unable to assume" another role on the first run | New IAM roles take about a minute to spread; delete the failed stack and run again |
| `error storing credentials ... The stub received bad data` | Windows Credential Manager (Docker Desktop on WSL) refuses a password as long as ECR's. `aws-deploy.sh` keeps the password in its own temporary directory instead, for login and push only; for a `docker login` by hand, set `DOCKER_CONFIG` to an empty directory |
| The migration fails | The script prints the `aws logs tail` command for its log |
| "is still running after 60 minutes" | A long migration goes on by itself; wait for it. `AWS_JOB_TIMEOUT_MINUTES` sets the limit |

`scripts/aws-teardown.sh` deletes the three stacks, with them the cache. The attachment bucket, the audit-log bucket, the database and a
Redis that `REDIS_URL` names stay.

## Changing the templates

`code_generator/tests/test_aws_templates.py` checks what is specific to this app. For AWS's own rules run cfn-lint, which is not a
dependency of this repository:

```bash
pipx install cfn-lint
cfn-lint -t scripts/aws/foundation.yaml
python3 scripts/aws_config.py render scripts/aws/service.yaml DATABASE_URL > /tmp/service.yaml && cfn-lint -t /tmp/service.yaml
```
