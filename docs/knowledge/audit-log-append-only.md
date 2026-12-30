# `audit_log` is append-only

A row in `audit_log` cannot be changed or deleted through any ordinary path, and a change made with elevated database
privileges is detectable afterwards. The rule that makes this possible: **`audit_log.metadata` never contains personal
data.** No code path then needs to update a row, so the table has no exception.

This protects what was recorded. It does not guarantee that every event is recorded: `recordAuditEvent` is best-effort for
callers outside a transaction (auth events) and swallows a write failure. Do not describe the log as complete.

## Layers

| Layer | Mechanism | Where |
|---|---|---|
| Application | Prisma Client extension rejecting `update*`, `upsert`, `delete*` on `audit_log` and `audit_log_digest` | `lib/audit-log-integrity/guard.ts`, applied in `lib/prisma.ts` |
| Database, rows | `BEFORE UPDATE OR DELETE` row trigger that always raises | `prisma/sql/audit_log_append_only.sql` |
| Database, privileges | The application role has `SELECT` and `INSERT` only: not the owner, no `UPDATE`, `DELETE` or `TRUNCATE` | `prisma/sql/audit_log_app_role.sql` (template) |
| Detection | Chained SHA-256 digest per closed period, kept in `audit_log_digest` and in storage outside the database | `lib/audit-log-integrity/digest.ts` |

No database role can both run the system and be unable to disable a trigger: the table owner can `DISABLE TRIGGER`,
drop it, or `TRUNCATE`. On Neon, other `neon_superuser` members may have the same reach; that has not been verified, so treat
them as privileged too. The first three layers stop every ordinary path; the
digest chain makes a privileged change visible.

## What the generator ships

- **Partitioning.** `audit_log` is range-partitioned on `created_at` (monthly). A partitioned table's primary key must include the
  partition key, so the Prisma model has `@@id([id, created_at])`. Prisma cannot declare partitioning; the SQL template converts
  the table (idempotent) and adds a default partition. A table that already has rows keeps all of them: the template creates
  a partition for every month present before it copies the rows back, so none ends up in the default partition
  (Issue #1538; tested by `cypress/e2e/api/audit_log_conversion.cy.ts`). The conversion also gives every role other than the
  owner the `SELECT` and `INSERT` it had on the old table, and nothing more. On a table that is partitioned already, the
  template moves rows out of the default partition into monthly partitions (Issue #1550). `prisma db push` and `prisma migrate dev` leave a partitioned parent
  table alone (checked: no drift reported, nothing recreated). `audit_log_create_month_partition(timestamptz)` creates a
  monthly partition (`SECURITY DEFINER` with a pinned `search_path`, `EXECUTE` revoked from `PUBLIC` (not on Prisma Postgres, which refuses it) and granted to the application
  role by `audit_log_app_role.sql`, so the restricted role can create next month's partition without owning the table); create next month's ahead of time (`npm run audit-log:digest -- ensure-partitions`, run as the owner),
  because it cannot be created once the default partition holds rows for that month (see "When the default partition holds
  a month's rows" below).
- **Grants.** `ALTER DEFAULT PRIVILEGES` for the application role also applies to every new partition, so the
  role would hold `UPDATE` and `DELETE` on each one directly. `audit_log_revoke_partition_writes()` revokes everything but
  `SELECT` and `INSERT` on `audit_log`, its partitions and `audit_log_digest` from every role other than the owner. Both SQL
  files call it, and so does `audit_log_create_month_partition()` for a partition it creates.
- **Deploy step.** Every deploy checks the database and applies what is missing: see "What every deploy does" below.
  `npx tsx scripts/check-audit-log-sql.ts` reports the state read-only (exit 0 protected, 3 not protected).
- **Test databases.** `prisma db push` does not run SQL, so `npm run db:apply-audit-log-sql` runs after it (in `setup` and every
  `test:e2e*` script). `resetTestDatabase()` empties `audit_log` and `audit_log_digest` with `TRUNCATE` as the owner, because the
  trigger rejects `DELETE` (`TRUNCATE` is not seen by row triggers).
- **Digest job and verification.** `npm run audit-log:digest -- close` closes every ended UTC day (with a one-hour margin so rows from
  transactions in flight at the boundary are included): a SHA-256 over the period header, the previous digest and each row in
  `created_at`, byte-wise `id` order, with metadata keys sorted. `-- verify` recomputes every period from the rows (or from
  archive files for archived periods) and compares with the table and the storage copy; it exits 1 on any mismatch. Schedule `close`
  and `verify` with your scheduler. Storage is the `AuditLogStorage` interface (`lib/audit-log-integrity/storage.ts`); the
  bundled `LocalDirectoryStorage` (`AUDIT_LOG_STORAGE_DIR`) is for tests and local runs and is refused on a hosted platform.
- **Partition export.** `npm run audit-log:digest -- export-month YYYY-MM` writes the month as JSON Lines plus its SHA-256 to
  storage. Rows written after the last digest and before the next are protected by the first three layers only until the next run.

## Write-once storage adapters

`lib/audit-log-integrity/` holds three write-once adapters next to `LocalDirectoryStorage`: `storage-gcs.ts` (Google Cloud
Storage, per-object retention), `storage-s3.ts` (S3 Object Lock, compliance mode) and `storage-azure.ts` (Azure Blob Storage,
version-level immutability). All keep the `AuditLogStorage`
contract: a new key is written once, writing the same body again is a no-op, writing a different body is refused, and
`get` of a missing key returns `null`.

### Opting in

The factory that picks the adapter from the environment and the library behind the four digest scheduled tasks are generated
only when the schema asks for them:

```yaml
x-generator:
  audit-log-storage:
    enabled: true
```

- Read by `generate.py` (`validate.audit_log_storage_enabled`). Absent or `false` generates nothing under `lib/audit-log-ops/`;
  no generated file then refers to an adapter or a storage SDK. `validate_generator_config` rejects a non-boolean
  `enabled`, a non-mapping block and any other sub-key.
- With `enabled: true`, `lib/audit-log-ops/storage-factory.ts` (`createAuditLogStorageFromEnv`) and
  `lib/audit-log-ops/jobs.ts` (`closeDigestPeriods`, `verifyDigests`, `ensurePartitions`, `exportPreviousMonth`) are written on every
  run. The scheduled-task handlers stay yours: declare the tasks under `x-scheduled-tasks` and call these functions.
- The storage SDKs are loaded by `await import('<literal module name>')` inside `createGcsObjectRetentionStorageFromEnv`,
  `createS3ObjectLockStorageFromEnv` and `createAzureImmutableBlobStorageFromEnv`, so a bundler or file tracer sees them, and they are loaded only when that storage is selected.
  `@google-cloud/storage`, `@aws-sdk/client-s3`, `@azure/storage-blob` and `@azure/identity` are ordinary `dependencies` of this repository (the generator has no
  per-schema dependency list), so installing them costs disk space and `npm audit` surface in every app; they are neither
  imported nor traced by an app that leaves the flag off.
- This repository's own schema turns the flag on so the build type-checks the generated files.

### Choosing the storage

| Variable | Meaning |
|---|---|
| `AUDIT_LOG_GCS_BUCKET` | Select GCS. Required with it: `AUDIT_LOG_GCS_RETENTION_DAYS` (whole days). |
| `AUDIT_LOG_GCS_RETENTION_MODE` | `unlocked` (default) or `locked`. Always set it explicitly; it is never inferred from `NODE_ENV`. |
| `AUDIT_LOG_GCS_AUTH` | `adc` (default; Application Default Credentials) or `vercel-oidc` (Vercel OIDC with Workload Identity Federation, needs `GCP_PROJECT_ID`, `GCP_PROJECT_NUMBER`, `GCP_SERVICE_ACCOUNT_EMAIL`, `GCP_WORKLOAD_IDENTITY_POOL_ID`, `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID`). |
| `AUDIT_LOG_GCS_ENDPOINT` | Optional API endpoint override, for a local emulator. |
| `AUDIT_LOG_S3_BUCKET` | Select S3. Required with it: `AUDIT_LOG_S3_REGION`, `AUDIT_LOG_S3_RETENTION_DAYS` (whole days, 1 to 3650). The objects use Object Lock COMPLIANCE mode, which nobody, including the account root, can shorten or remove, so a larger value is rejected at start-up instead of being accepted silently. |
| `AUDIT_LOG_S3_EXPECTED_BUCKET_OWNER` | Optional 12-digit AWS account id. When set it is sent as `ExpectedBucketOwner` on every S3 put and get, so a request cannot land in a same-named bucket owned by another account. Recommended whenever the account is known. |
| `AUDIT_LOG_AZURE_CONTAINER` | Select Azure Blob Storage. Required with it: `AUDIT_LOG_AZURE_ACCOUNT_URL` (the `https://` Blob endpoint) and `AUDIT_LOG_AZURE_RETENTION_DAYS` (whole days, 1 to 3650). `azure-deploy.sh` sets all of them from the number of days ([azure-deployment.md](azure-deployment.md)). |
| `AUDIT_LOG_AZURE_RETENTION_MODE` | `unlocked` (default) or `locked`, as for GCS. |
| `AUDIT_LOG_STORAGE_DIR` | A local directory, for tests and local runs only. Refused on a hosted platform ([cloud-providers.md](cloud-providers.md)): its disk is lost with the container, and a period closed there is reported as `storage_missing` for good, also after real storage is configured. |

The factory checks them in that order. When none is set it throws `Audit log storage is not configured: ...`; a digest job
declared without storage fails with that message and is recorded as a failed run, never skipped.

### GCS: retention and permissions

- **Per-object retention.** Each object is created with its own retain-until time (`now + AUDIT_LOG_GCS_RETENTION_DAYS`). `unlocked`
  retention can still be shortened or removed by a principal with the right permission; use it for trials. `locked` retention can
  only be extended, never shortened or removed. Bucket Lock, one retention period for every object with an irreversible policy
  lock, is not used: it has no per-write retain-until time, and locking a trial bucket cannot be undone.
- **Create-if-absent.** A new object is written with `ifGenerationMatch: 0`, so a live object is never replaced. If another writer
  creates the object first (HTTP 412), the stored body is read back and compared as for any re-put.
- **Not found versus no permission.** Only a 404 on read is read as "not found". Any other error, a 403 included, is re-thrown, so a
  missing read grant surfaces as itself instead of turning every create into a failure.
- **Permissions the runtime principal needs** (read from the Cloud Storage IAM reference): `storage.objects.get`,
  `storage.objects.create`, `storage.objects.setRetention` and `storage.objects.update`. Enabling Object Retention on the bucket needs
  `storage.buckets.enableObjectRetention`, a one-time step by whoever creates the bucket; it cannot be disabled afterwards.
  Every object is written with a retention setting, so a role without `setRetention` fails on the first write:
  `roles/storage.objectUser` is **not** enough (observed, Issue #1490: `... does not have storage.objects.setRetention access`).
  Per the Cloud Storage IAM roles reference, `roles/storage.objectAdmin` and `roles/storage.admin` carry `setRetention`;
  `objectAdmin` is the smaller of the two, but it also grants `delete`, `list` and `storage.objects.overrideUnlockedRetention`
  (which can shorten or remove an `unlocked` retention). Prefer a custom role with the four permissions above and check it
  once against a real bucket. `scripts/gcp-task-runner.sh`'s `TASK_RUNNER_BUCKET_ROLES` accepts only predefined `roles/...`
  names, so grant a custom role with `gcloud storage buckets add-iam-policy-binding ... --role=projects/<project>/roles/<id>`
  (commands in `scheduled-task-operations.md`, "Create the bucket before Step 4b").
- **Credentials.** The client uses Application Default Credentials. On Cloud Run that is the service account attached to the
  service or Job, with no key file. On Vercel set `AUDIT_LOG_GCS_AUTH=vercel-oidc`: the Vercel OIDC token is exchanged for short-lived Google credentials (the
  setup follows Vercel's guide "Connect to Google Cloud Platform (GCP)"; the five `GCP_*` values are identifiers, not secrets), so
  no service account key is stored. When creating the provider binding, grant `roles/iam.workloadIdentityUser` to a principal scoped to the specific
  identity (a `principal://` member with the Vercel subject), not to the whole pool (`principalSet://`), per Google's Workload Identity Federation guidance. `@vercel/oidc` and `google-auth-library` are loaded only in that mode.
- **The local emulator** (`AUDIT_LOG_GCS_ENDPOINT`) tracks retention settings but does not enforce them, so a green emulator run is
  not evidence that overwrite and delete are blocked; check that once against a real bucket.

### S3: concurrent writes and permissions

- **Create-if-absent.** A new object is written with `If-None-Match: *`. If another writer creates it first (HTTP 412), the stored body is
  read back and compared, as for GCS.
- **Permissions.** Besides `s3:GetObject`, `s3:PutObject` and `s3:PutObjectRetention`, the principal needs `s3:ListBucket` on the bucket.
  Without it S3 answers 403 instead of 404 for a missing key, and the first write of every digest fails with an access error.

### Azure: versions, retention and permissions

- **Setting.** The container must have version-level immutability, which needs blob versioning on the account.
- **Create-if-absent.** With versioning, a plain overwrite of a protected blob *succeeds*: it makes a new current version and keeps the
  protected one behind it. The adapter therefore writes with `If-None-Match: *`; when another writer was first, the stored body is
  compared, as for GCS. If somebody else overwrites a copy, `verify` reports `storage_mismatch`, and the original is still there as an
  older version.
- **The retention is checked.** Azure's documents disagree: `Put Blob` accepts the mode `locked`, but the page on version-level policies
  says that a policy sent with an upload stays unlocked until it is locked. The adapter reads each blob back. When its retention is missing,
  or unlocked although `locked` is configured, the task fails with `Blob ... is stored, but its retention is ...`. The copy itself is
  complete. For `unlocked instead of locked`, lock that blob as `Storage Blob Data Owner`
  (`az storage blob immutability-policy set --policy-mode Locked ...`) and run the task again; if new blobs keep arriving unlocked, set
  a locked default policy on the container and report it as a bug.
- **Permissions.** Three data actions on the container, for the managed identity, all under
  `Microsoft.Storage/storageAccounts/blobServices/containers/blobs/`: `read`, `add/action` (create a blob) and
  `immutableStorage/runAsSuperUser/action` (set the retention at upload). `Storage Blob Data Contributor` lacks the last one, and the upload
  failed with 403 (observed, Issue #1599); `Storage Blob Data Owner` also grants `delete`. `azure-deploy.sh` creates a custom role with
  these three. It can shorten or remove an `unlocked` retention; a `locked` one can only be extended. No account key. A user-assigned identity also needs
  `AZURE_CLIENT_ID`. Only a missing blob is read as "not found"; a missing container or a 403 is an error.
- **The custom role is not checked on a real account yet**: see "Audit-log copies" in [azure-deployment.md](azure-deployment.md). An emulator run is no evidence.

## What digest verification detects

`verify` (`npm run audit-log:digest -- verify`, or a scheduled task wrapping `verifyAuditLogDigests`) reads **every** row of
`audit_log_digest` on every run, recomputes each closed period from the live rows (from the archive file when the period's
rows were archived and the partition dropped) and compares the result with the table and with the storage copy. It does not
look only at the latest day. Observed on a local database, after the corresponding change was made by the table owner with the
row trigger disabled:

| Change | Reported by the next `verify` |
|---|---|
| A row of a closed period is edited | `digest_mismatch`, and `storage_mismatch` |
| A row is inserted into, or deleted from, a closed period | `row_count_mismatch`, `digest_mismatch`, and `storage_mismatch` |
| The same edit, plus the `audit_log_digest` rows rewritten and re-chained to match the edited rows | `storage_mismatch` for every period from the edit onward (the table and the chain are consistent, the storage copy is not) |
| The same, plus the storage copies rewritten (local-directory storage) | Nothing: `verify` passes |
| A digest row in the middle of the table is deleted | `chain_break` at the next period |
| The newest digest row is deleted, together with a change to that period's rows | Nothing from `verify`: it only visits periods present in the table. The next `close` recomputes the period, finds a different body at the existing storage key and refuses to overwrite it, so the `close` run fails |
| A row of the current day (not yet closed) is edited | Nothing: the content at close time is what the digest records |

What this means:

- A change to a closed period is caught on the next `verify`, however old the period, because every period is recomputed each
  time.
- The storage copy is the trust anchor. Rewriting the digest table and re-chaining it defeats the table but not a copy the
  attacker cannot rewrite. That holds only with write-once storage (S3 Object Lock in compliance mode, `locked` retention on GCS or Azure). With
  `LocalDirectoryStorage`, whoever can write the database can usually write the directory too, so this guarantee does not
  exist (fourth row of the table). Object Lock protects a copy only until its retention date; choose a retention period at
  least as long as the history that must stay verifiable.
- Changes before a period is closed are not detectable: closing is what fixes a period's content. The window is the current UTC
  day plus the close margin, until `close` has run.
- `verify` does not enumerate storage, so a digest that exists only in storage is not reported. Compare the key listing of the
  digests prefix with the table occasionally, and treat a failed `close` with `Refusing to overwrite` as an alarm.
- When all rows of a period are gone and an archive file exists for its month, `verify` recomputes the period from the file, so
  an export is treated as a retirement, not as a deletion. The archive file's own SHA-256 is checked on read.

## Request id

Every row carries `request_id` (Issue #1306, ASVS V16.2.1): the id of the request that wrote it, so the rows of one request
can be found together (`GET /api/audit_log?filter=...` accepts `request_id`).

- `lib/request-id.ts` generates a random UUID on the server the first time a request asks for it and memoizes it against the
  request's `headers()` object, so every row of one request shares it. This covers Route Handlers (including `/api/*`, which
  `proxy.ts` does not run for), Server Actions, Server Components and the Auth.js callbacks.
- A client-sent `X-Request-Id` or other correlation header is ignored: a caller must not choose the id of its own rows.
- Rows written outside a request (scripts, seeds, scheduled jobs) have `request_id` null.
- No source address or user agent is stored (option A of #1306): the table is append-only, so a stored address could never be
  redacted. Writing the id into the application log lines is part of the structured-logging work (#1323).
- The digest serializes `request_id` only when it is set, so periods closed before the column existed keep verifying, and a
  value added to an old row afterwards is reported like any other edit. Archive files written before the column existed have no
  `request_id` key and are read as null.

## API key id

Every row also carries `api_key_id` (Issue #1124): the API key the request that wrote it authenticated with, null for a
session, a mobile access token and rows written outside a request ([api-key-scope.md](api-key-scope.md)). It is a plain
id without a foreign key, so the row keeps it after the key is revoked. `GET /api/audit_log?filter=...` accepts it.

- The digest serializes it only when it is set, so periods closed before the column existed keep verifying. When it is
  set, `request_id` is written before it even when null, so neither can be read as the other. Archive files written
  before the column existed have no `api_key_id` key and are read as null.

## What a consumer sets up

0. **Upgrading an existing database** (the major version that adds `request_id`): add the column in a migration,
   `ALTER TABLE audit_log ADD COLUMN request_id TEXT;`. On a partitioned `audit_log` the statement runs on the parent and
   reaches every partition; it needs no `UPDATE`, so the append-only trigger does not object. Run it as the owner.

1. Nothing for the partitions, the triggers and the restricted role: each deploy sets them up ("What every deploy does"
   below). Clean up any existing `audit_log.metadata` that holds personal data **before** the first deploy with this version:
   afterwards no row can be changed. Add the SQL to your own migrations as well, so the change is visible in your repository
   ("Putting the SQL into a migration" below).
2. In an environment that ran before this version, switch the application to the restricted role when you are ready ("The
   restricted application role" below). A new environment uses it from the first deploy.
3. Provide write-once storage (see "Write-once storage adapters" above) and schedule the digest job against it.
4. Define the retention procedure: when a partition passes the online retention period, export it, copy the file to the write-once
   bucket, then as the owner `ALTER TABLE audit_log DETACH PARTITION audit_log_YYYY_MM; DROP TABLE audit_log_YYYY_MM;` and log the
   run. No row-level `DELETE` is involved.
5. Limit who holds owner-role and database console access and keep a record of its use.

### What every deploy does

`npm run db:post-migrate` (`scripts/db-post-migrate.ts`) runs after the migrations, as the owner (`DIRECT_URL`, else
`DATABASE_URL`), and before the new version goes live: in `scripts/db-create.sh` on Vercel, and in the `app-migrate` Job on GCP
(`npm run db:deploy` = `migrate:deploy` + `db:post-migrate`). It looks at the real database, not at files, so it also covers a
missed migration and a database built by `db push`. **Any failure stops the deploy**, and the old version keeps running.

| Step | Checks | Sets when missing |
|---|---|---|
| 1. `audit_log` | partitioned; both triggers enabled; the function bodies equal the SQL file; partitions of this and next month; default partition empty; no role but the owner has more than `SELECT` and `INSERT` | applies `audit_log_append_only.sql`, in one transaction, and checks again |
| 2. Search indexes | each index of `scripts/create-gin-indexes.sql` exists | `CREATE INDEX CONCURRENTLY` for the missing ones |
| 3. Restricted role | see "The restricted application role" | the role, its privileges and default privileges (skipped on Prisma Postgres) |

- When nothing is missing, nothing is written and `audit_log` is not locked. Step 1 is committed before the others, so it does
  not depend on the role.
- **Large tables.** Step 1 locks `audit_log` while it copies the rows, and requests that write to it wait. To choose the time
  yourself, set `AUDIT_LOG_AUTO_APPLY=false` in `.env.production.local` (GCP: read by `gcp-deploy.sh`; Vercel: injected by
  `vercel-setup.sh`). The deploy then prints what is missing and goes on; step 3 is skipped while the functions do not exist (and the
  deploy stops then if the application already uses the restricted role). Run
  `npm run db:apply-audit-log-sql` as the owner in a quiet period, then remove the setting. A Cloud Run Job stops after 10
  minutes by default (`gcloud run jobs update app-migrate --task-timeout=...`); a stopped conversion changes nothing.
- The step gives up after waiting 60 seconds for a lock that another transaction holds, and waits up to 10 minutes for another deploy.

### Which SQL file does what

`npm run db:apply-audit-log-sql` applies the first one unconditionally, and also the second one when `AUDIT_LOG_APP_ROLE`
names the application role. It connects with `DIRECT_URL` (or `DATABASE_URL`), which must be the owner, and is safe to repeat.

| File | Protects against | Without it |
|---|---|---|
| `audit_log_append_only.sql` | `UPDATE` and `DELETE` by any role, the owner included (row trigger) | `audit_log` is an ordinary table |
| `audit_log_app_role.sql` | `TRUNCATE`, `DROP` and disabling the trigger by the application (it has only `SELECT` and `INSERT`, and is not the owner) | The trigger does not stop a `TRUNCATE` |

### Putting the SQL into a migration

The deploy protects the database either way; a migration keeps the change visible and reviewable in your repository.

```bash
npm run db:add-audit-log-migration   # then review, commit, and npm run prj:sync
```

- It writes one new migration with the current file into `../prj/prisma/migrations` (or `prisma/migrations` when there is no
  `prj/`), dated after the latest one. It does nothing when a migration already holds the current version, or while no migration
  creates `audit_log`, `audit_log_digest` and `user`. It never edits an existing migration.
- The version is the first line of the SQL file. A copy without that line is older, and gets a new migration. When you change
  a statement in the file, raise the version (`code_generator/tests/test_add_audit_log_migration.py` fails otherwise).
- It is not part of `generate-code`, which also runs in Docker and Vercel builds, where a migration that is not in the repository
  would be wrong.
- Leave `audit_log_app_role.sql` out of migrations: the deploy step applies it.

An existing database, with rows or without, is converted by the same migration. `audit_log` is locked while its rows are
copied, so deploy it in a quiet period when the table is large. Run on an already converted database, it changes nothing.

**A copy of the SQL from before Issue #1538 was fixed** fails on a table that holds a row of the current month:
`prisma migrate deploy` reports `P3018` (database error `23514`) and every later deploy stops with `P3009`. Nothing was
changed: the script runs as one transaction. To recover, replace the content of that `migration.sql` with the current file, mark
the failed run with `npx prisma migrate resolve --rolled-back <migration name>` (as the owner), and deploy again. Where the old
copy was already applied successfully, leave that migration alone and add a new one with the current file instead.

**A copy of version 1 or 2 fails on Prisma Postgres** (Issue #1557) with `restricted superuser ...` at `REVOKE EXECUTE`. A new
migration alone does not help there, because the old one runs first. Replace the content of each such `migration.sql` with the current
file and recover with `migrate resolve --rolled-back` as above. If another database has already applied the old copy, its deploys only
warn that the file was modified, but `prisma migrate dev` asks to reset a development database.

## The restricted application role

The application should connect as a role that does not own the tables: the owner can disable the trigger or `TRUNCATE`. The
role is `app_runtime`; set `AUDIT_LOG_APP_ROLE` in `.env.production.local` for another name (lower-case letters, digits and `_`).

Not possible on Prisma Postgres, which refuses `CREATE ROLE`: the deploy skips this step there. What remains is in
[prisma-postgres.md](prisma-postgres.md).

### What the deploy prepares

As the owner, on every deploy, only what is missing (`scripts/app-role.ts`):

1. The role exists, with `LOGIN`. An existing role that is a superuser, owns tables, or is a member of the owner role or of
   `neon_superuser` is reported and not changed, and the deploy stops. So does an owner that may not create roles.
2. `USAGE` on the schema; `SELECT, INSERT, UPDATE, DELETE` on your tables; `USAGE, SELECT` on sequences; `SELECT` on views.
   `_prisma_migrations` is left out.
3. `ALTER DEFAULT PRIVILEGES`, so tables of later migrations are covered.
4. `SELECT` and `INSERT` only on `audit_log`, its partitions and `audit_log_digest`. A broad grant made by hand is reduced
   again. 2 to 4 are one transaction.
5. With a connection string: sign in as the role, read, insert (rolled back), and check that it cannot change `audit_log`.

### Where the connection string comes from

The setup scripts generate the password once and record the pooled connection string in `.env.production.local`. A re-run keeps it.
The password is in no migration, process argument or log line. PostgreSQL receives it in plain text over the encrypted connection,
because Neon does not accept a hashed one.

| | In use | Prepared, application still the owner | Reaches the deploy as |
|---|---|---|---|
| GCP | `DATABASE_URL_APP`; the service mounts the secret `app-runtime-database-url` | the same, but the service mounts `app-database-url` | secret on the `app-migrate` Job |
| Vercel Production | `DATABASE_URL_APP_PROD` | `DATABASE_URL_APP_PROD_PREPARED` | variable `DATABASE_URL_APP` |
| Vercel Preview | `DATABASE_URL_APP_STAGING` | `DATABASE_URL_APP_STAGING_PREPARED` | variable `DATABASE_URL_APP` |

`DIRECT_URL` stays the owner. Neon roles belong to a branch, so Production and Preview have different passwords. GCP and Vercel
deployments of the same database share one.

### Switching the application to the restricted role

- **New environment** (no Cloud Run service yet, or no `DATABASE_URL` on that Vercel target): uses the role from the first deploy.
- **Existing environment**: prepared, but not switched, because a privilege your own code needs may be missing (`TRUNCATE`, DDL,
  another schema). Try Preview first.

  | | Switch | Back to the owner |
  |---|---|---|
  | GCP | `bash scripts/gcp-setup.sh` once, then `SWITCH_TO_APP_ROLE=true bash scripts/gcp-deploy.sh` | `SWITCH_TO_APP_ROLE=false bash scripts/gcp-deploy.sh` |
  | Vercel | run `vercel-setup.sh` and deploy once, then `SWITCH_TO_APP_ROLE=preview` (or `production`) `bash scripts/vercel-setup.sh` and deploy | rename `DATABASE_URL_APP_...` to `DATABASE_URL_APP_..._PREPARED` in `.env.production.local`, `bash scripts/vercel-env.sh inject <target>`, deploy |

  Later deploys keep the choice. The deploy signs in as the role before the new version goes live, and stops if that fails.
- **Switched by hand before this version**: nothing to do. `gcp-setup.sh` records a `DATABASE_URL` that already uses the role, and
  a recorded `DATABASE_URL_APP_PROD` / `_STAGING` keeps its meaning.

### Rotating the password

Never automatic. A role has one password, so connections opened between steps 2 and 3 fail; do it in a quiet period.

1. New password in `.env.production.local` and the secret store: `ROTATE_APP_ROLE_PASSWORD=true bash scripts/gcp-setup.sh`, or
   `ROTATE_APP_ROLE_PASSWORD=production` (or `preview`) `bash scripts/vercel-setup.sh`. Run both when both use the database: rotate
   with one, then run the other without the option.
2. Set it in the database, as the owner: `SEED_COMMAND=db:set-app-role-password bash scripts/gcp-seed.sh`, or
   `SEED_COMMAND=db:set-app-role-password bash scripts/vercel-seed.sh [--prod]`.
3. Deploy, so every instance uses the new string.

Step 2 is also the answer to `the password in its connection string is refused`, for example on a Neon branch copied from one that
already had the role. Anything else that signs in as the role (the task runner's own secrets file) needs the new string too.

The scheduled task `audit_log_ensure_partitions` writes a completion record to `scheduled_task_run`. If that table is
missing from the database, the run fails with `The table public.scheduled_task_run does not exist in the current
database`; see "Consumer migration" in `docs/knowledge/scheduled-task-operations.md`.

## When the default partition holds a month's rows

If `audit_log_ensure_partitions` (or `ensure-partitions`) did not run before a month began, for example because nothing
called the scheduled tasks, that month's rows land in `audit_log_default`, and creating the month's partition fails:

```
updated partition constraint for default partition "audit_log_default" would be violated by some row
```

(Prisma reports it as `Raw query failed. Code: 23514`.) No row is lost. **The next deploy repairs it**; to repair it without a
deploy, run `npm run db:apply-audit-log-sql` as the owner in a quiet period.

The SQL file does this for every month found there, in one transaction: it detaches the default partition, creates a new one and
the monthly partitions, inserts the rows through `audit_log`, and drops the detached table. The rows cannot be moved with `DELETE`,
because the trigger rejects it for the owner too. They stay identical, so existing digests still verify
(`cypress/e2e/api/audit_log_conversion.cy.ts` compares an MD5 over every row). `audit_log_create_month_partition()` does not
repair: the application role may call it, and moving rows is left to the owner.

Prevent a repeat by making sure something calls the scheduled tasks (`scheduled-task-operations.md`, "Nothing calls this
unless something outside the repo calls it").

## If personal data ends up in `metadata` anyway

Removing it needs the owner to disable the trigger in a recorded maintenance step. That shows up as a digest mismatch for the
period; resolve it by recording a new digest with a written reason while the original storage copy stays.
