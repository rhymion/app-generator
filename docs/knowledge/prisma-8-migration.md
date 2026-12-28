# Moving to Prisma 8

Status: the project stays on Prisma 7. Dependabot ignores Prisma majors (`.github/dependabot.yml`) until this migration
is done. Prisma 7 gets fixes until 2028-06-22.

Prisma 8 is a rewrite. There is no `PrismaClient`, `$extends`, `Prisma.sql`, `P2002`-style code, or `prisma generate` /
`db push` / `migrate`. A version bump alone always fails with `CLI.V7_COMMAND` (PRs #1573, #1577), and behind that error
every query has to be rewritten. Reference: <https://www.prisma.io/docs/orm/coming-from-prisma-orm-7>.

Facts marked **observed** were seen on 2026-12-28 with `prisma` 8.0.1 and PostgreSQL 18, on this repository's
`schema.prisma`. The others come from Prisma's documentation.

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
| Two `include`s on one query | One SQL statement (**observed**); speed on real data is not measured |
| Audit-log guard as a middleware (`beforeEncode`) | Blocks an update before it is sent (**observed**) |
| `Serializable` transaction with `timeout` | Works (**observed**); `maxWait` does not exist |
| Prisma 7 (`@prisma/prisma7`) next to Prisma 8 | The lockfile resolves (**observed**); not run in the app |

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
- **ORM calls return a `PromiseLike`, not a `Promise`** (**observed**): `.catch()` and a `Promise<T>` return type do not
  compile without `await`.
- **`@db.Date` and `@db.Time` read as strings**, not as a `Date`.
- **The restricted role needs `USAGE` on schema `prisma` and `SELECT` on `prisma.signatures`**; without them the client
  logs a warning. Add both to `prisma/sql/audit_log_app_role.sql`.
- **`@auth/prisma-adapter` needs a Prisma 7 client.** Write an Auth.js adapter for the calls `auth.ts` uses.
- **`prisma` 8 brings in `tar` 7**, which has High advisories and fails the audit. The override `"tar": "^8.0.2"` clears it
  (**observed**).

## Order of work

1. Try one entity (getters, service, search) with both versions installed. Test tenant isolation and measure list speed.
2. Build one translator from the plain filter objects (`lib/_pagination.ts`, `lib/_read_scope.ts`, `lib/authz.ts`) to
   Prisma 8 conditions. Organization scoping passes through it, so it needs the security matrix tests.
3. Convert the templates, the hand-written code, authentication, the fixtures and their gate scripts.
4. Move the audit partitions, switch the migration scripts (`gcp-deploy.sh`, `vercel-*.sh`,
   `check-migrations-match-schema.sh`), and run `prisma db sign` on every existing database.
5. Remove Prisma 7 and the Dependabot `ignore` entries.
