# GCP Environment Automation Script Design

## 0. Objective (North Star)

Automate GCP (x-cloud) environment setup and teardown for generated apps using reproducible scripts,
eliminating manual dependencies to establish sustainable operation.

- Environment differences are absorbed by `.env.production.local` (per-project)
- PoC's `db push` is switched to `prisma migrate deploy` in production
- Automate Redis (Memorystore, or Upstash) and Prisma via API/CLI to the extent possible

---


## 1. Operation Sequence

Tools for the machine that runs the scripts: [deployment tools](../../README.md#deployment-tools).

Complete procedure for initial GCP environment setup through deployment. **The
order below is load-bearing** — `gcp-deploy.sh` (Step 3) needs the `Dockerfile`
that only `generate-code` (Step A) produces, and `generate-code` only produces
the GCP artifacts when `x-cloud` is already enabled at the time it runs.
Running `generate-code` before enabling `x-cloud` — then discovering the
missing `Dockerfile` in Step 3 and patching one in by hand instead of going
back to Step A — silently leaves the upload route on the default Vercel Blob
path instead of GCS, because both artifacts come from the same generator gate
(`code_generator/generate.py`, the `x-cloud` block) and only a real
`generate-code` re-run switches both together.

### Step A: Enable `x-cloud` and run `generate-code`

```bash
# code_generator/json_schema.yaml — uncomment and fill in:
#   x-cloud:
#     enabled: true
#     provider: gcp
#     service: cloud_run
#     region: asia-northeast1
npm run generate-code
```

This emits the multi-stage `Dockerfile` + `.dockerignore` at the project
root (untracked by git — neither committed nor listed in `.gitignore` — so
they show up as untracked files after this step; regenerated on every
`generate-code` run), sets `next.config.ts`'s
`output: 'standalone'`, and switches the upload/serve routes to
GCS-Signed-URL (overriding the default Vercel Blob routes). None of these
exist in the tree beforehand. This step is a hard requirement of Step 3
(`gcp-deploy.sh`) — but, as verified below, NOT a requirement of Step 2
(`gcp-setup.sh`), which runs to completion without it.

### Step 1: Prepare .env.production.local

```bash
cp .env.gcp.production.local.example .env.production.local
# Fill in required values: PROJECT_ID / DATABASE_URL / DIRECT_URL / AUTH_SECRET /
#   SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD
# Redis: leave REDIS_URL, UPSTASH_EMAIL and UPSTASH_API_KEY blank to have
#   Memorystore created, or set one of them (docs/knowledge/cloud-providers.md, "Redis")
# TASK_RUNNER_SCHEDULE: when to run the scheduled tasks; blank = never
# DATABASE_PROVIDER: neon (default) or prisma-postgres. For prisma-postgres set
#   both URLs yourself (docs/knowledge/prisma-postgres.md); the rest of this
#   comment is about neon.
# DATABASE_URL / DIRECT_URL are Neon connection strings. If a Vercel deployment
#   for the same app was already set up (scripts/vercel-setup.sh), leave both
#   blank instead: gcp-env.sh automatically reuses DATABASE_URL_PROD /
#   DATABASE_URL_UNPOOLED_PROD already written into this same
#   .env.production.local by that script. Otherwise obtain both from the Neon
#   console (pooled endpoint / unpooled endpoint respectively — see
#   docs/knowledge/prisma-direct-vs-pooled-connection.md), or run
#   scripts/vercel-setup.sh first to get-or-create the Neon project
#   automatically. This script still does not provision Neon itself.
# PROJECT_ID: if left blank, gcp-env.sh falls back to the ambient `gcloud
#   config get-value project` and prints a WARNING naming which project it
#   picked — set it explicitly to avoid depending on local gcloud CLI state.
# PRISMA_DATABASE_URL can be left blank at this point (obtain in the Accelerate
#   revival procedure, docs/knowledge/manual-ops.md §1, if ever needed)
# AUTH_SECRET is generate-once-persist: if left blank,
#   gcp-env.sh will auto-generate on first run and write back to .env.production.local
```

### Step 2: Run gcp-setup.sh (idempotent infrastructure setup)

```bash
bash scripts/gcp-setup.sh
```

Does not read or depend on any `generate-code` output (verified 2026-08-12,
re-verified after the Cloud SQL→Neon reconnection: the script contains no
reference to `Dockerfile`/`docker build` at all). Step A above is not a
prerequisite for this step, but do it first anyway per the sequence above —
there is no benefit to deferring it.

Operations performed (idempotent — safe to re-run):
- Enable GCP APIs
- Create Artifact Registry
- Create service account + IAM bindings
- Create Redis: Memorystore, or an Upstash DB via its Management API when `UPSTASH_EMAIL` and `UPSTASH_API_KEY` are
  set; neither when `REDIS_URL` is set
- Register the following in Secret Manager:
  - app-database-url (`DATABASE_URL`, pooled)
  - app-direct-database-url (`DIRECT_URL`, unpooled — used only by the
    `app-migrate` Job, see Step 3 below)
  - app-runtime-database-url (`DATABASE_URL_APP`: the restricted database role, generated here on the first run)
  - app-nextauth-secret (AUTH_SECRET)
  - app-gcs-bucket-name (read by the app as `GCS_BUCKET_NAME`)
  - app-redis-url (REDIS_URL), and app-redis-ca-cert (REDIS_CA_CERT) for Memorystore
- Create GCS bucket (uniform bucket-level access, Public Access Prevention) + IAM binding (`roles/storage.objectUser`)

There is no longer a Cloud SQL instance/DB/user to create, no public IP to
obtain, and no "register in Prisma Console" prompt at the end — the DB is
already provisioned (at Neon or Prisma Postgres) before this script runs; it only
reads the connection strings from `.env.production.local` and registers them
as secrets. Accelerate (`PRISMA_DATABASE_URL` / `app-prisma-database-url`)
stays off by default, same as before this change — see
`docs/knowledge/manual-ops.md §1` if it is ever re-enabled.

### Step 3: Run gcp-deploy.sh (image build + deploy)

```bash
bash scripts/gcp-deploy.sh
```

**Requires the `Dockerfile` from Step A to already exist at the project
root** — the script's own internal "Step 1" (`docker build -f
"${PROJECT_ROOT}/Dockerfile"`) has no existence check; a missing
`Dockerfile` fails the build immediately
(reproduced 2026-08-12: `ERROR: failed to build: ... open Dockerfile: no
such file or directory`, before any push or `gcloud` call — this is a purely
local, no-side-effect failure). This is the exact failure hit by skipping
Step A.

**`DRY_RUN=true` does NOT catch a missing `Dockerfile`** — every
`docker build`/`docker push` call in this script is wrapped in the script's
own dry-run `run()` helper, so under `DRY_RUN=true` the command is only
echoed, never executed, regardless of whether the file exists (verified
2026-08-12: a `DRY_RUN=true` run against a tree with no `Dockerfile` printed
the would-be `docker build` line and went on). A dry run ends with "Dry run
complete" and exit status 0, also for a service that does not exist yet: its
URL is then shown as `<SERVICE_URL>` (Issue #1559). It still reads from GCP, so
it needs a signed-in `gcloud`, and it sets the project of the local `gcloud`
configuration. Use a real (non-`DRY_RUN`) run to
confirm the `Dockerfile` is actually present before deploying — the build
step alone is safe to test this way since it fails locally, before any
push/`gcloud` mutation, if the file is missing.

Operations performed:
- Docker image build + push to Artifact Registry (service + migrate images)
- Migration Job: `npm run db:deploy` (`prisma migrate deploy`, then `db:post-migrate`) via `DIRECT_URL` (unpooled) —
  see `docs/knowledge/prisma-direct-vs-pooled-connection.md` for why
  migrations must not run through the pooled endpoint
- `db:post-migrate` makes `audit_log` append-only, creates missing search indexes and prepares the restricted database role. If it
  fails, the script stops and nothing is rolled out. See Step 5 below.
- Cloud Run Service deploy:
  - `--set-secrets`: DATABASE_URL (from `app-database-url` or `app-runtime-database-url`, see Step 5) / AUTH_SECRET /
    GCS_BUCKET_NAME / REDIS_URL, and REDIS_CA_CERT for Memorystore
  - `--network` / `--subnet` / `--vpc-egress=private-ranges-only`: only for Memorystore
  - `--set-env-vars`: AUTH_TRUST_HOST=true / NODE_ENV=production, plus
    PRISMA_POOL_MAX=<value> (see below) and STATEMENT_TIMEOUT_MS=<value> when
    those vars are set in `.env.production.local` (blank by default). On Prisma
    Postgres STATEMENT_TIMEOUT_MS is always `0` (`prisma-postgres.md`)
  - `--startup-probe` on the login page (`/ja/login`), so a new instance has rendered a page before it gets visitors; the
    first render is the slow one (Issue #1587). Visitors notice it only together with a minimum of one instance: with
    none, the default, they wait for the start itself. To keep one instance running, which costs money all the time:
    `gcloud run services update <service> --region=<region> --min=1`. Use `--min`, not `--min-instances`: every deploy
    sets the latter back to 0. The probe expects the app on port 8080, Cloud Run's default
  - `--max-instances=10` — this instance cap and the `lib/prisma.ts`
    PrismaPg/PrismaNeon pool cap (`lib/prisma-pool.ts`'s `resolvePrismaPoolMax`
    default, now `5`) were previously sized against the db-f1-micro Cloud SQL
    tier's `max_connections=25` ceiling (`max: 2`). That specific arithmetic
    constraint is retired along with Cloud SQL: Neon's pooled endpoint
    (PgBouncer) is designed for exactly this many-short-lived-connections-
    over-few-backend-connections fan-out, and the connection ceiling is now a
    property of the Neon plan/compute size instead of a fixed Cloud SQL tier
    — see `docs/knowledge/prisma-pool-max-tuning.md` for the current default's
    derivation. `--max-instances=10` itself is left unchanged here (no
    evidence-based replacement number to put in its place) — if it needs to
    be raised, check the Neon project's own connection limits first, not this
    script's Cloud-SQL-era comment.
  - PRISMA_POOL_MAX pass-through: blank by default, which is correct for
    this script's own Neon-pooled target (the code-level default of `5`
    already fits). Set `PRISMA_POOL_MAX=2` in `.env.production.local` only
    if DATABASE_URL is pointed at a direct/unpooled connection instead (e.g.
    a self-managed Cloud SQL instance) — `gcp-deploy.sh` forwards it to the
    deployed service's `--set-env-vars` only when non-blank; leaving it unset
    while pointing at a direct connection would silently keep the pooled
    default (`5`) in effect against an instance sized for far fewer
    connections.
  - Output Service URL (`gcloud run services describe --format='value(status.url)'`)

The Accelerate wiring (Step 0 secret registration + `PRISMA_DATABASE_URL`
guard + `--set-secrets` entry) is commented out in `gcp-deploy.sh`, not
deleted. To revive it: uncomment those three blocks, complete the Accelerate
revival procedure in `docs/knowledge/manual-ops.md §1`, and set
`PRISMA_DATABASE_URL` in `.env.production.local` — no other code changes
needed (`lib/prisma.ts` already branches on that variable).

### Step 4: Run gcp-seed.sh (first deploy only)

```bash
bash scripts/gcp-seed.sh
```

Runs `db:seed-baseline` in one execution of the `app-migrate` Job (`gcloud run jobs execute --args`); the Job itself keeps its
`npm run db:deploy` command. The admin's login is `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`.

The same script runs any other npm script in the deployed image:

| Variable | Meaning |
|---|---|
| `SEED_COMMAND` | The npm script (default `db:seed-baseline`), as in `vercel-seed.sh`. Its arguments follow `--`; the value is split at spaces and quotes are not interpreted. |
| `SEED_ENV` | Variables for that script, `KEY=VALUE[,KEY=VALUE...]`, for this execution only. Not for secrets: they are printed and stored in the execution. |
| `DRY_RUN` | `true` prints the gcloud command and runs nothing. It is not passed on: use `SEED_ENV=DRY_RUN=true` for a script that has its own `DRY_RUN`. |

```bash
SEED_COMMAND=db:seed-demo SEED_ENV=SEED_DEMO_DATA=true bash scripts/gcp-seed.sh
# the image sets NODE_ENV=production, where this script needs --force
SEED_COMMAND="db:grant-all-permissions -- --force" bash scripts/gcp-seed.sh
```

### Step 5: `audit_log` and the restricted database role

`gcp-deploy.sh` does this itself on every run ("What every deploy does" and "The restricted application role" in
`docs/knowledge/audit-log-append-only.md`). What is left for you:

1. **Before the first deploy with this version**, remove personal data from existing `audit_log.metadata`: afterwards no row can be
   changed. When the table is large, read "Large tables" there: the conversion locks it once.
2. **An app that was deployed before** keeps connecting as the owner. Run `bash scripts/gcp-setup.sh` (it registers
   `app-runtime-database-url`) and, when you are ready, `SWITCH_TO_APP_ROLE=true bash scripts/gcp-deploy.sh`. Later deploys keep the
   choice; `false` goes back. A new app uses the restricted role from its first deploy.
3. **Make sure something runs `audit_log_ensure_partitions`.** A deploy creates the partitions of the current and next month only,
   and `gcp-deploy.sh` schedules nothing. Use the nightly Job below or another caller (`scheduled-task-operations.md`). Without one,
   rows pile up in the default partition until the next deploy moves them.

`gcp-seed.sh` and the Job's `DATABASE_URL` keep the secret `app-database-url`, normally the owner.

On Prisma Postgres there is no restricted role: the scripts skip it and the service stays on `app-database-url`, so 2 does not
apply (`prisma-postgres.md`).

### On Redeploy (no infrastructure changes)

```bash
bash scripts/gcp-deploy.sh  # Run Step 3 only
```

gcp-setup.sh is idempotent so re-running is safe,
but if there are no infrastructure changes, gcp-deploy.sh alone is sufficient.

After a deploy, `bash scripts/gcp-verify.sh` checks, read-only, that the buckets are private and the required
secrets exist (`docs/knowledge/deployed-config-verification.md`).

### Nightly scheduled tasks (optional)

Set `TASK_RUNNER_SCHEDULE="0 2 * * *"` in `.env.production.local`, and `gcp-deploy.sh` ends with a Cloud
Scheduler job and a Cloud Run Job that runs `npm run task:run-all` (Issue #1602). The Job uses the image, the service
account and the `app-*` secrets of the deployment, with the owner's direct database connection. List further secrets
your handlers read in `.env.task-runner.production.local` (optional here). With a blank schedule the next deploy deletes
both jobs, if a deploy created them.

`bash scripts/gcp-task-runner.sh` by itself is for an app hosted elsewhere (for example Vercel): it has its own
secrets file and does not use the `app-*` secrets. See `docs/knowledge/scheduled-task-operations.md`
("Nightly trigger: Cloud Scheduler + a minimal Cloud Run Job").
`bash scripts/gcp-task-runner-teardown.sh` removes exactly what that script
created and never the project; see `docs/knowledge/gcp-task-runner-operations.md`.

### On Teardown

```bash
bash scripts/gcp-teardown.sh  # 2-step confirmation safety guard
```

Teardown: delete the Memorystore instance, then delete the GCP project (soft-delete). An Upstash database stays, because
other deployments share it (`vercel-setup.sh` uses the same one), and so does a Redis that `REDIS_URL` names. Does
not touch the Neon project (Neon lifecycle is managed separately, outside
these scripts). Delete the Prisma Console/Accelerate project manually if the
revival procedure in `docs/knowledge/manual-ops.md §1` was ever used.

---

## 2. Deliverables (Implementation Phase after Approval)

| File path | Contents | DP dependency |
|------------|------|--------|
| `scripts/gcp-env.sh` | GCP variable definitions (for sourcing) | DP-1=B |
| `scripts/gcp-setup.sh` | Environment setup | DP-1=B, DP-2 |
| `scripts/gcp-teardown.sh` | Environment teardown | DP-1=B |
| `scripts/gcp-deploy.sh` | Redeploy (image build + deploy) | DP-1=B, DP-2 |
| `.env.gcp.production.local.example` | Secrets template | DP-1=B |
| `docs/knowledge/migration-guide.md` | Migration baseline procedure | DP-3 |
| (Step 4.5 in gcp-setup.sh) | Create Memorystore, or the Upstash DB | DP-4=A, Issue #1601 |

---
