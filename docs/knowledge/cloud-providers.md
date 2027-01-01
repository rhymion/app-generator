# Cloud providers: `x-cloud`, platform detection and storage

An app is deployed to Vercel (default) or, as a container, to GCP, AWS or Azure (Issue #1563).

| `x-cloud.provider` | `x-cloud.service` | Attachments | Deploy automation |
|---|---|---|---|
| none (Vercel) | - | Vercel Blob | `scripts/vercel-*.sh` |
| `gcp` | `cloud_run` | Cloud Storage | `scripts/gcp-*.sh` ([gcp-automation-design.md](gcp-automation-design.md)) |
| `aws` | `ecs_express` | S3 | `scripts/aws-*.sh` with CloudFormation ([aws-deployment.md](aws-deployment.md)) |
| `azure` | `container_apps` | Azure Blob Storage | `scripts/azure-*.sh` with Bicep ([azure-deployment.md](azure-deployment.md)) |

AWS and Azure were tried on real accounts; what is not confirmed on Azure yet is in [azure-deployment.md](azure-deployment.md). The
managed Redis below has not been created on a real account of any of the three yet.

## The schema block

```yaml
x-cloud:
  enabled: true
  provider: aws          # gcp, aws or azure
  service: ecs_express   # optional; only the value in the table above
  region: ap-northeast-1 # informational
```

Every provider gets the same output: `Dockerfile`, `.dockerignore`, `output: 'standalone'` in `next.config.ts`, and no `crons` in
`vercel.json` (its limit of 100 cron jobs does not apply either). `generate-code` stops at an unknown provider, service or key:
before, a typo produced the Vercel output without a message. The table lives in `code_generator/cloud_config.py`.

## Platform detection

`lib/hosted-platform.ts` answers "is this a hosted deployment?" for every check that is stricter there: no attachment on an ephemeral
disk (`lib/attachment/storage.ts`), and no database or Redis connection without TLS (`lib/transport-security.ts`). Do not test
`K_SERVICE` or `VERCEL` elsewhere for that.

| Platform | Recognized by (set by the platform) |
|---|---|
| Vercel | `VERCEL` |
| GCP | `K_SERVICE` |
| AWS | `ECS_CONTAINER_METADATA_URI_V4` |
| Azure | `CONTAINER_APP_NAME`, `CONTAINER_APP_JOB_NAME` |

`DEPLOY_PLATFORM` (`vercel`, `gcp`, `aws`, `azure`) overrides this. Set it where the platform has no such variable; another value stops
the app. A Cloud Run **Job** does not set `K_SERVICE` and is not recognized without it.

## Attachment storage

| Variable | Meaning |
|---|---|
| `ATTACHMENT_S3_BUCKET` | Selects S3 |
| `ATTACHMENT_S3_REGION` | Optional; otherwise the SDK reads `AWS_REGION` |
| `ATTACHMENT_S3_EXPECTED_BUCKET_OWNER` | Optional AWS account id; a request to a same-named bucket of another account then fails |
| `ATTACHMENT_AZURE_CONTAINER` | Selects Azure Blob Storage |
| `ATTACHMENT_AZURE_ACCOUNT_URL` | Required with it: the `https://` Blob endpoint of the storage account |

What the storage must allow (`aws-deploy.sh` and `azure-deploy.sh` set this up):

- **S3**: Block Public Access on. The task role needs `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on the objects, and
  `s3:ListBucket` on the bucket. Without `s3:ListBucket`, S3 answers 403 instead of 404 for a missing object, and the app reports an
  error instead of "not found".
- **Azure**: anonymous access disabled on the account. The managed identity needs `Storage Blob Data Contributor` on the container.
  For a user-assigned identity also set `AZURE_CLIENT_ID`.

No key is stored in either case: the SDKs use the identity attached to the container.

Audit-log copies go to the same cloud's storage: GCS, S3 or Azure Blob Storage ([audit-log-append-only.md](audit-log-append-only.md)).

## Redis

The app counts rate limits in Redis (`lib/rate-limit/redis.ts`), so that all containers share one count. On GCP, AWS and Azure the
scripts create the cloud's own service (Issue #1601) unless `.env.production.local` names another Redis:

| Cloud | Created when `REDIS_URL` is blank | Created by | Another Redis |
|---|---|---|---|
| GCP | Memorystore for Redis, basic tier, 1 GB: `<service>-redis` | `gcp-setup.sh` | `REDIS_URL` |
| AWS | ElastiCache (Valkey), one `cache.t4g.micro` | `aws-deploy.sh` | `REDIS_URL` |
| Azure | Azure Managed Redis, `Balanced_B0`, no replica | `azure-deploy.sh` | `REDIS_URL` |

- **It costs money for as long as it exists**, whether or not the app has visitors (see "Redis costs" below), and the first creation takes
  about 10 minutes. The sizes are small; the counters need very little.
- All three use TLS and a password. The address reaches the app as the secret `REDIS_URL`; no script prints it.
- There is no replica or backup. While Redis is unavailable, each container counts on its own (`[rate-limit:fail_open]` in the log).
- **Moving to another Redis:** set `REDIS_URL` and deploy again (on GCP first run `gcp-setup.sh`, which stores the address). The
  deployment then deletes the instance it had created. Moving back works the same way.
- **Leave `REDIS_URL` blank while you use the created instance.** With its own address there, the next deployment takes it for another
  Redis and deletes the instance.
- The teardown scripts delete the created instance, never another Redis that `REDIS_URL` names, such as an Upstash database.

**GCP** needs two more things, which the scripts set up. Memorystore has only a private address, so Cloud Run is connected to a VPC network
(Direct VPC egress, private addresses only): `GCP_NETWORK` and `GCP_SUBNET`, by default the network `default`. And each instance has a
certificate authority of its own: the app gets it as `REDIS_CA_CERT` and trusts only that one. For a Redis reached by IP address, the name in
the certificate is not checked, because it cannot match; do not set `REDIS_CA_CERT` to an authority that others can get certificates from.
Google replaces the authority years ahead of its end and lists both meanwhile: run `gcp-setup.sh` and `gcp-deploy.sh` again then.

**AWS**: the cache accepts connections from the VPC's primary address range. Subnets in a secondary range (`AWS_SUBNET_IDS`) cannot reach it.

**Azure**: the public endpoint is used, protected by TLS and the access key, because the Container Apps environment has no network of its own.

### Redis costs

List prices per month (730 hours) in Tokyo, in USD without tax, checked on 2027-01-01. They change: see the linked pages.

| Redis | As the scripts create it (no replica) | With one replica |
|---|---|---|
| [Memorystore](https://cloud.google.com/memorystore/docs/redis/pricing) | about $47 ($0.065 per GiB-hour) | about $83 (Standard tier) |
| [ElastiCache](https://aws.amazon.com/elasticache/pricing/) | about $15 ($0.02 per node-hour) | about $29 (two nodes) |
| [Azure Managed Redis](https://azure.microsoft.com/en-us/pricing/details/managed-redis/) | about $15 ($0.02 per hour, taken as the price of one node) | about $29 (two nodes) |
| [Upstash](https://upstash.com/pricing/redis), set as `REDIS_URL` | - | free up to 500,000 commands a month, then $0.20 per 100,000 commands, or $10 fixed (250 MB) |

- Upstash is the cheapest for most apps. Every plan has a replica in the same region; replicas in several zones and an SLA need its Prod
  Pack (+$200 a month).
- One rate-limit check is one Lua script that runs up to 4 commands. Upstash does not say how it counts them, so expect 1 to 5 commands
  per check.

## Scheduled tasks

`npm run task:run-all` runs from a schedule that the deploy script creates when one is set, with the image, identity and secrets of
the same deployment (Issue #1602). A blank schedule deletes it again.

| Cloud | Setting | Format |
|---|---|---|
| GCP | `TASK_RUNNER_SCHEDULE`, `TASK_RUNNER_TIME_ZONE` | five fields, `0 2 * * *` |
| AWS | `AWS_TASK_SCHEDULE`, `AWS_TASK_TIME_ZONE` | `cron(0 2 * * ? *)` |
| Azure | `AZURE_TASK_SCHEDULE` | five fields, in UTC |

## Database: Neon or Prisma Postgres on every cloud

The database stays Neon or Prisma Postgres ([prisma-postgres.md](prisma-postgres.md)) whichever cloud runs the app. Put the app in the
region nearest to the database ([gcp-region-alignment.md](gcp-region-alignment.md)). Neon no longer creates projects in Azure
regions (since 2026-04-07), so an Azure app reaches its database over the internet, in another cloud.

Why not the cloud's own PostgreSQL (Cloud SQL, RDS, Azure Database)? Cloud SQL was used until 2026-09. No record states the
reason for the change in one place; the records show this problem with connections:

1. Containers scale out and each instance holds its own pool. Cloud SQL `db-f1-micro` allows 25 connections, so three instances with
   the driver's default pool of 10 already exceed it.
2. A pooler in front was needed. Cloud SQL's built-in one (Managed Connection Pooling, PgBouncer-based) requires the Enterprise Plus
   edition; a self-hosted PgBouncer was judged more work to operate than Prisma Accelerate.
3. Accelerate never connected: verifying Cloud SQL's certificate authority (`GOOGLE_MANAGED_INTERNAL_CA`) failed.
4. The stopgap was 2 connections per instance (10 instances x 2 = 20 < 25). It left the app itself short of connections: a load test
   with 20 users failed 43% of the requests.

Neon and Prisma Postgres include a pooler on small plans. See [prisma-pool-max-tuning.md](prisma-pool-max-tuning.md) for the numbers.
