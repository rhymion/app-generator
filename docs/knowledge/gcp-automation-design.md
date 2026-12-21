# GCP Environment Automation Script Design

## 0. Objective (North Star)

Automate GCP (x-cloud) environment setup and teardown for generated apps using reproducible scripts,
eliminating manual dependencies to establish sustainable operation.

- Environment differences are absorbed by `.env.production.local` (per-project)
- PoC's `db push` is switched to `prisma migrate deploy` in production
- Automate Upstash / Prisma via API/CLI to the extent possible

---


## 1. Operation Sequence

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
#   UPSTASH_EMAIL / UPSTASH_API_KEY / SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD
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
- Automatically create Redis DB via Upstash Management API → obtain REDIS_URL
- Register the following in Secret Manager:
  - app-database-url (`DATABASE_URL`, pooled)
  - app-direct-database-url (`DIRECT_URL`, unpooled — used only by the
    `app-migrate` Job, see Step 3 below)
  - app-nextauth-secret (AUTH_SECRET)
  - app-gcs-bucket-name (read by the app as `GCS_BUCKET_NAME`)
  - app-redis-url (REDIS_URL)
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
the would-be `docker build` line and ran through to completion of the
script's own internal Steps 1-4, only failing at the very end on an
unrelated `gcloud run services describe` lookup — because no real deploy
had actually happened). Use a real (non-`DRY_RUN`) run to
confirm the `Dockerfile` is actually present before deploying — the build
step alone is safe to test this way since it fails locally, before any
push/`gcloud` mutation, if the file is missing.

Operations performed:
- Docker image build + push to Artifact Registry (service + migrate images)
- Migration Job: `prisma migrate deploy` via `DIRECT_URL` (unpooled) —
  see `docs/knowledge/prisma-direct-vs-pooled-connection.md` for why
  migrations must not run through the pooled endpoint
- Check that `audit_log` is append-only (a warning, printed again at the end; the deploy goes on). It runs from this
  machine over `DIRECT_URL` and says so when it cannot connect. See "Make `audit_log` append-only" below.
- Cloud Run Service deploy:
  - `--set-secrets`: DATABASE_URL / AUTH_SECRET / GCS_BUCKET_NAME / REDIS_URL
  - `--set-env-vars`: AUTH_TRUST_HOST=true / NODE_ENV=production, plus
    PRISMA_POOL_MAX=<value> (see below) and STATEMENT_TIMEOUT_MS=<value> when
    those vars are set in `.env.production.local` (blank by default)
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
`prisma migrate deploy` command. The admin's login is `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`.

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

### Step 5: Make `audit_log` append-only

After Steps 1 to 4, `audit_log` accepts UPDATE and DELETE unless one of your migrations contains
`prisma/sql/audit_log_append_only.sql`, and the application connects as the table owner. The steps below close both. **The order
matters.** `docs/knowledge/audit-log-append-only.md` has the detail: what each SQL file protects ("Which SQL file does what"), how
to protect a new database from its first deploy ("Putting the SQL into a migration"), and the password and
connection-string rules ("Switching the application to the restricted role"). These steps change a deployed database; a
person with access to it performs them.

1. **Deploy, seed and sign in with `DATABASE_URL` set to the owner role** (Steps 1 to 4).
2. **Check that the search indexes exist.** The app creates them at startup and needs to own the tables, so switching the
   role first leaves them missing. As the owner, compare the result with the names in `scripts/create-gin-indexes.sql`, and run
   that file if one is missing:

   ```sql
   SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE '%gin_trgm%' ORDER BY 1;
   ```

   On Prisma Postgres, stop here for the role: it refuses `CREATE ROLE`. Skip 3 and 5, and in 4 leave out
   `SEED_ENV=AUDIT_LOG_APP_ROLE=app_runtime` (`prisma-postgres.md`).
3. **Create the application role**, as the owner and with SQL (not in the Neon console), then set its password as described in
   `audit-log-append-only.md`:

   ```sql
   CREATE ROLE app_runtime LOGIN;
   GRANT USAGE ON SCHEMA public TO app_runtime;
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime;
   GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;
   ```

4. **Apply both SQL files.** This must come after 3: a broad grant made later gives UPDATE and DELETE on `audit_log` back.
   `AUDIT_LOG_APP_ROLE` is what makes the script apply the second file, `audit_log_app_role.sql`. The Job connects as the owner
   (`DIRECT_URL`):

   ```bash
   SEED_COMMAND=db:apply-audit-log-sql SEED_ENV=AUDIT_LOG_APP_ROLE=app_runtime bash scripts/gcp-seed.sh
   ```

   Existing `audit_log` rows are kept, and their content can no longer be changed, so remove personal data from `metadata` first.
   An image built before Issue #1538 was fixed fails here with `updated partition constraint for default partition
   "audit_log_default" would be violated by some row` and changes nothing: deploy the current version, then repeat.
5. **Switch the application.** In `.env.production.local` set `DATABASE_URL` to `app_runtime` with the pooled host and keep
   `DIRECT_URL` as the owner with the unpooled host. Set `DATABASE_URL` explicitly: left blank, `gcp-env.sh` falls back to
   `DATABASE_URL_PROD`, the owner. Then run `bash scripts/gcp-setup.sh` (registers the secret) and
   `bash scripts/gcp-deploy.sh` (its audit_log check must print `OK`).
6. **Make sure something runs `audit_log_ensure_partitions`.** 4 creates the partitions of the current and next month only, and
   `gcp-deploy.sh` schedules nothing. Use the nightly Job below or another caller (`scheduled-task-operations.md`). Without one,
   rows pile up in the default partition ("Recovering when the default partition already holds a month's rows" in
   `audit-log-append-only.md`).

### On Redeploy (no infrastructure changes)

```bash
bash scripts/gcp-deploy.sh  # Run Step 3 only
```

gcp-setup.sh is idempotent so re-running is safe,
but if there are no infrastructure changes, gcp-deploy.sh alone is sufficient.

After a deploy, `bash scripts/gcp-verify.sh` checks, read-only, that the buckets are private and the required
secrets exist (`docs/knowledge/deployed-config-verification.md`).

### Nightly scheduled tasks (optional)

`bash scripts/gcp-task-runner.sh` provisions a Cloud Scheduler job and a
minimal Cloud Run Job that runs `npm run task:run-all`, independent of where
the app itself is hosted. It has its own secrets file and does not use the
`app-*` secrets above. See `docs/knowledge/scheduled-task-operations.md`
("Nightly trigger: Cloud Scheduler + a minimal Cloud Run Job").
`bash scripts/gcp-task-runner-teardown.sh` removes exactly what that script
created and never the project; see `docs/knowledge/gcp-task-runner-operations.md`.

### On Teardown

```bash
bash scripts/gcp-teardown.sh  # 2-step confirmation safety guard
```

Teardown: delete Upstash Redis (API) + delete GCP project (soft-delete). Does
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
| (Upstash API section in gcp-setup.sh) | Auto-create Redis DB | DP-4=A |

---
