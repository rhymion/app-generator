# Moving to Prisma 8

Status: the project stays on Prisma 7. Dependabot ignores Prisma majors (`.github/dependabot.yml`) until this migration
is done. Prisma 7 gets fixes until 2028-06-22.

Prisma 8 is a rewrite. There is no `PrismaClient`, `$extends`, `Prisma.sql`, `P2002`-style code, or `prisma generate` /
`db push` / `migrate`. A version bump alone always fails with `CLI.V7_COMMAND` (PRs #1573, #1577), and behind that error
every query has to be rewritten. Reference: <https://www.prisma.io/docs/orm/coming-from-prisma-orm-7>.

Facts marked **observed** were seen on 2026-12-28 with `prisma` 8.0.1 and PostgreSQL 18, on this repository's
`schema.prisma` or on the prototype below. The others come from Prisma's documentation.

## Decisions

1. **The schema moves to Prisma 8 syntax** (`contract.prisma`) instead of being read through `prisma7Schema(...)`. This
   allows `Decimal(as: string)` and expression indexes. `schema_deriver.py` has to parse the new syntax.
2. **A consumer commits its `migrations/` folder.** Prisma 8 plans from the refs and snapshots in it. Today's
   `/prisma/migrations/` is git-ignored.
3. **Consumer hooks break** (`service_after_*.ts`, `service_validation_custom.ts`: the `Tx` type and every query). There is
   no compatibility layer; the change ships as a major version with a migration guide.
4. **This generator still keeps no migrations.** `db push` becomes `db init` on an empty database and `db update` after that.

## What was checked

| Point | Result |
|---|---|
| `contract emit` on the unchanged `schema.prisma` | Works (**observed**) |
| `contract print` to Prisma 8 syntax | Works; the emitted `storageHash` is the same (**observed**) |
| `Decimal(as: string, precision: 10, scale: 2)` | Reads `"1.50"`, sums to `"1.60"`, filters by number (**observed**) |
| Two `include`s on one query | One SQL statement (**observed**); slower than Prisma 7, see "Speed" |
| Audit-log guard as a middleware (`beforeEncode`) | Blocks an update before it is sent (**observed**) |
| `Serializable` transaction with `timeout` | Works (**observed**); `maxWait` does not exist |
| Prisma 7 (`@prisma/prisma7`) next to Prisma 8 | Both run in one process on one database (**observed**) |
| `db verify` and `db sign` on a database Prisma 7 created | Pass with no change to the tables (**observed**) |

## Prototype of one entity

Done on 2026-12-28, in a throwaway copy of the app: `sx_task` of the `security_matrix_e2e_gate` fixture, with a `Decimal`
column added. It is organization-scoped and has foreign keys, an assignee, a many-to-many `assignees`, an enum and approval.
List, detail, global search, create, update and delete were rewritten by hand for Prisma 8. Autocomplete, CSV export,
idempotency, notifications and the real hook files were not. No generator or template changed.

Both versions read the same 100,000 rows, and their results were compared:

| Check | Result |
|---|---|
| List: 4 users x 5 permission sets x 23 filters and sorts | 456 of 460 equal, apart from decimal text. The other 4 are one case, the `_` trap below |
| Rows of another organization in a Prisma 8 list | None |
| Detail, including two ids the user may not read | 5 of 5 equal |
| Global search as raw SQL, including an injection attempt | 24 of 24 equal |
| Create, update and delete across organizations, by record and by foreign key | Refused, database unchanged |
| Errors (bad decimal, bad enum, foreign key, unique, a hook that throws) | Mapped to the right `AppError`, rolled back |

[appendix/prisma-8-filter-translator.md](appendix/prisma-8-filter-translator.md) holds the filter translator it used.

### Speed

Median time of one call, client and database on the same machine, 5,000 rows visible to the user:

| Call | Prisma 7 | Prisma 8 `include` | Prisma 8 SQL builder with joins |
|---|---|---|---|
| List, 50 rows | 6-7 ms | 10 ms | 7 ms |
| List, 200 rows, page 10 | 16-18 ms | 72 ms | 16 ms |
| List, sorted by creator name | 21 ms | 66-69 ms | 15 ms |
| Detail | 5 ms | 8 ms | not tried |
| Global search | 38 ms | 38 ms (raw SQL) | - |

With 20 calls in parallel in one Node process, the CPU of that process is the limit:

| Call | Prisma 7 | Prisma 8 `include` | Prisma 8 SQL builder with joins |
|---|---|---|---|
| List, 50 rows | 524-551 calls/s | 187-193 calls/s | 240 calls/s |
| Detail | 817-845 calls/s | 225-254 calls/s | not tried |

- **`include` reads each relation with a subquery per row**, also for the rows `OFFSET` skips. A sort by a relation's
  column runs one subquery for every row that matches the filter. The SQL builder's joins avoid both.
- **Building the query and decoding the rows costs 2 to 5 times the CPU of Prisma 7.** The SQL builder does not remove this.
  `db.prepare` cut it by about half for a one-row read; it was not tried on a list.

**Consequence:** generate list queries with the SQL builder and joins, and keep the ORM client for detail and writes. Even
so, expect one instance to serve about half the list requests and a third of the detail requests it serves today. Measure
again on the Prisma 8 version in use before step 3.

## Traps

- **`db update` drops the `audit_log` partitions.** It plans `DROP TABLE` for `audit_log_YYYY_MM` and `audit_log_default`,
  which no model declares (**observed**). Without a terminal it stops for consent; `--delete` or a yes loses the rows.
  Partitions in a schema the contract does not name are left alone (**observed**), so
  `prisma/sql/audit_log_append_only.sql` has to create them in one, and existing databases have to move theirs.
- **`db update` drops the search indexes without asking**, because `lib/db-init.ts` creates them outside the schema
  (**observed**). Declare them in the contract, with the operator class inside the expression. A second `db update` then
  plans nothing (**observed**):

  ```prisma
  @@index(expression: sql`(COALESCE(name, ''::text)) gin_trgm_ops`, type: "gin", name: "role_name_trgm")
  ```

- **`cuid()` becomes cuid2**: 24 characters, any first letter (**observed**). `_CUID_PATTERN` in `schema_deriver.py`
  (`^c[a-z0-9]{24,}$`) does not match it. The pattern is also used to recognise ID columns.
- **Plain `Decimal` takes only a `BigNumber`** on write and refuses a string. Use `Decimal(as: string)`: the generated
  code already handles decimals as strings, and `lib/_decimal.ts` is then not needed. Invalid text fails with SQLSTATE
  `22P02` (**observed**).
- **Database errors carry `sqlState`, not `code`**: a unique violation is `23505` (**observed**).
- **A filter value of `undefined` is an error** (`ORM.ARGUMENT_INVALID`, **observed**). Prisma 7 left such a filter out.
- **Prisma 7 treats `_` and `%` in `contains` as wildcards**; `user_4` matched "User 4". The translator escapes them, so such
  a search finds fewer rows (**observed**).
- **Decimals keep their trailing zeros**: `12.50`, where Prisma 7 shows `12.5` (**observed**). Screens, CSV files and API
  responses change.
- **The ORM sorts one relation deep.** A dotted `labelField` such as `test_plan.name` needs two, and fails with
  `ORM.FIELD_UNKNOWN`. A raw fragment or the SQL builder can do it (**observed**).
- **A full pool waits forever** unless the `pg.Pool` sets `connectionTimeoutMillis` (**observed**). With it, the error is a
  `SqlConnectionError` without a code; map it to `CAPACITY`, as `P2028` is today. A transaction over its `timeout` fails
  with `RUNTIME.TRANSACTION_TIMEOUT`.
- **A Prisma 7 and a Prisma 8 client cannot share a transaction.** Reads can move entity by entity. Writes, their hooks and
  every helper that takes `tx` have to move together.
- **`contract print` writes `@unique` as `@@index(..., unique: true)`** and an implicit many-to-many as a model with
  `@@map` (**observed**). `schema_deriver.py` has to read both.
- **ORM calls return a `PromiseLike`, not a `Promise`** (**observed**): `.catch()` and a `Promise<T>` return type do not
  compile without `await`.
- **`@db.Date` and `@db.Time` read as strings**, not as a `Date`.
- **The restricted role needs `USAGE` on schema `prisma` and `SELECT` on `prisma.signatures`**; without them the client
  logs a warning. Add both to `prisma/sql/audit_log_app_role.sql`.
- **`@auth/prisma-adapter` needs a Prisma 7 client.** Write an Auth.js adapter for the calls `auth.ts` uses.
- **`prisma` 8 brings in `tar` 7**, which has High advisories and fails the audit. The override `"tar": "^8.0.2"` clears it
  (**observed**).

## Order of work

1. **Done** (see "Prototype of one entity"). Try one entity (getters, service, search) with both versions installed. Test
   tenant isolation and measure list speed.
2. Build one translator from the plain filter objects (`lib/_pagination.ts`, `lib/_read_scope.ts`, `lib/authz.ts`) to
   Prisma 8 conditions, for the ORM client and for the SQL builder. Organization scoping passes through it, so it needs the
   security matrix tests.
3. Convert the templates, the hand-written code, authentication, the fixtures and their gate scripts.
4. Move the audit partitions, switch the migration scripts (`gcp-deploy.sh`, `vercel-*.sh`,
   `check-migrations-match-schema.sh`), and run `prisma db sign` on every existing database.
5. Remove Prisma 7 and the Dependabot `ignore` entries.
