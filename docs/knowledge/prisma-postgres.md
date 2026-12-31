# Prisma Postgres as the database of a GCP deployment

The GCP deployment (Cloud Run) can run on Neon (default) or on Prisma Postgres. Vercel stays on Neon: nothing in
`scripts/vercel-*.sh` knows Prisma Postgres. Provider facts below were read from Prisma's and Neon's documentation on
2026-12-21. Those marked **observed** were seen on a real Prisma Postgres database in December 2026 (Issues #1557, #1558): they are
not documented by Prisma and may change.

## When to choose it

Prisma Postgres has a Tokyo region (`ap-northeast-1`). Neon's Asia Pacific regions are Singapore and Sydney. For users in
Japan, choose it together with Cloud Run in `asia-northeast1`. Without that pairing there is no gain: the app and its
database must be in the same place first ([gcp-region-alignment.md](gcp-region-alignment.md)). If Tokyo does not matter, stay on Neon.

Check before choosing:

| Point | Prisma Postgres |
|---|---|
| Custom database roles | Not supported, see below |
| Region | Chosen at creation, cannot be changed |
| Billing | Per SQL statement; `BEGIN` and `COMMIT` count too |
| Uptime SLA | Pro plan and above |
| IP allowlist, private networking | Not described in the documentation read |

## Setup

1. Create the database in the Prisma Console, in the Tokyo region. No script does this.
2. In `.env.production.local`:

   ```bash
   DATABASE_PROVIDER=prisma-postgres
   DATABASE_URL=   # postgres://...@pooled.db.prisma.io:5432/postgres?sslmode=require
   DIRECT_URL=     # postgres://...@db.prisma.io:5432/postgres?sslmode=require
   REGION=asia-northeast1
   STATEMENT_TIMEOUT_MS=0   # required, see "Statement timeout" below
   ```

   `gcp-env.sh` requires both URLs and checks their hosts. It never falls back to `DATABASE_URL_PROD` /
   `DATABASE_URL_UNPOOLED_PROD`, the Neon URLs of a Vercel deployment in the same file. With the provider left at `neon` it
   refuses a Prisma Postgres URL: a blank `DIRECT_URL` would otherwise send the migrations to Neon.
3. Check the connection (read-only; it uses the URL handling of `lib/prisma.ts`):

   ```bash
   set -a; source .env.production.local; set +a
   NODE_ENV=production npm run db:check-connection
   ```

   | Result | Action |
   |---|---|
   | `FAIL connect: Failed to connect to upstream database...` | `STATEMENT_TIMEOUT_MS=0` is missing |
   | `WARN statement_timeout: no limit (source: ...)` | Set the limit on the database role (step 4) |
   | `OK statement_timeout: 30000 ms (source: user)` | None |

4. Set the statement limit on the database role, see "Statement timeout" below. Then repeat step 3.
5. Continue with [gcp-automation-design.md](gcp-automation-design.md). For the nightly task runner of an app hosted elsewhere, put the direct URL
   (`db.prisma.io`) and `STATEMENT_TIMEOUT_MS=0` in `.env.task-runner.production.local`. Whether the direct host accepts the
   parameter has not been tried.

Do not use a `prisma+postgres://` URL, and leave `PRISMA_DATABASE_URL` empty. That is the Accelerate path of `lib/prisma.ts`,
where the pool cap, `statement_timeout` and the slow-query log do not apply.

## Statement timeout

The app normally sends `statement_timeout=30000` when it connects (`lib/db-url.ts`). The pooler (`pooled.db.prisma.io`) refuses such
a connection (**observed**): every database access fails with `Failed to connect to upstream database. Please contact Prisma support
if the problem persists.`, while `psql`, the migrations and the seed work, because they do not send it. With
`STATEMENT_TIMEOUT_MS=0` it is not sent. `gcp-env.sh` treats a blank value as `0` on Prisma Postgres and stops at any other value;
`db:check-connection` and local runs read `.env.production.local` directly, so write the `0` there.

Without it no 30-second limit is in force, only the pooler's own 10-minute limit. Set the limit on the database role instead, once,
over the **direct** URL:

```bash
psql "$DIRECT_URL" -c "SELECT current_user"   # prisma_migration
psql "$DIRECT_URL" -c "ALTER ROLE prisma_migration SET statement_timeout = '30s'"
psql "$DATABASE_URL" -c "SHOW statement_timeout"   # over the pooled URL: 30s
```

- Both URLs connect as the PostgreSQL role `prisma_migration`; the user in the URL is not the role name (**observed**). If
  `current_user` shows another name, use that one.
- New pooled sessions then have the limit (`source = user` in `pg_settings`). Direct sessions stay at 0, because Prisma's proxy sets
  the value itself when it connects (`source = client`), so migrations, the seed and the task runner are not limited (**observed**).
- No script runs the `ALTER ROLE`: it depends on this undocumented behavior. Check with `db:check-connection` after creating a
  database, and again when Prisma changes its pooler.

## No custom roles: `audit_log` loses its privilege layer

`CREATE ROLE` fails on Prisma Postgres with `restricted superuser cannot create roles`, and every credential has full access
([FAQ](https://www.prisma.io/docs/postgres/faq)). So `prisma/sql/audit_log_app_role.sql` and the switch to `app_runtime`
([audit-log-append-only.md](audit-log-append-only.md)) cannot be used, and the app connects as the owner of its tables. `gcp-setup.sh`, `gcp-deploy.sh` and `db:post-migrate` skip
the role there, and `SWITCH_TO_APP_ROLE=true` is refused.

- **Lost:**
  - Nothing in the database stops the app's own credential from running `TRUNCATE audit_log` or disabling the trigger.
  - `EXECUTE` on `audit_log_revoke_partition_writes()` and `audit_log_create_month_partition()` stays granted to `PUBLIC`: `REVOKE` on
    them is refused with `restricted superuser ...` (**observed**). The SQL reports `WARNING: EXECUTE left with PUBLIC` and goes on.
    This adds little to the point above, as every credential already has full access.
- **Kept:** the application guard, the trigger that rejects `UPDATE` and `DELETE`, and the digest chain that makes a change
  visible. Keep the digest copies in write-once storage: here they are the main defence against a privileged change.
- `audit_log_append_only.sql` (partitions, `SECURITY DEFINER` functions, triggers) runs there from version 3 on (**observed**).
  Versions 1 and 2 stop at the `REVOKE EXECUTE`. If a migration of yours holds such a copy, see "Putting the SQL into a migration"
  in [audit-log-append-only.md](audit-log-append-only.md).

app-generator accepts this trade-off; whether an application may accept it is its owner's decision. Where the privilege
layer is required, use Neon or another PostgreSQL that allows `CREATE ROLE`.

Prisma ORM 8's contract has a `role` block
([Advanced PostgreSQL](https://www.prisma.io/docs/orm/contract-authoring/advanced-postgresql)). It does not change this: it only
names a role that must already exist, and Prisma ORM never creates one. You run `CREATE ROLE` yourself, as a user allowed to.
That page describes
PostgreSQL in general, not Prisma Postgres. No other route is documented for Prisma Postgres (checked 2026-12-21): the FAQ says
custom roles are not supported at all, every credential of a database has the same user, and no page describes a Console user
with more rights. To see for yourself, run `CREATE ROLE role_probe;` in the Console (and `DROP ROLE role_probe;` if it works).
This repository also uses Prisma ORM 7, which has `schema.prisma` instead of a contract.

## Connections

The app opens at most 50 connections (10 Cloud Run instances x `PRISMA_POOL_MAX` 5), far below the 500 or more pooled
connections every plan accepts. The pooler itself opens at most 25 / 25 / 125 / 250 connections to PostgreSQL (Free / Starter /
Pro / Business). By the rule in [prisma-pool-max-tuning.md](prisma-pool-max-tuning.md) (50 must stay below that number) Free and
Starter are too small for 10 busy instances: transactions above 25 wait. Use Pro, or lower `PRISMA_POOL_MAX` to 2.
