# Opt-in entity read cache (`x-cache`)

An entity can cache the result of its generated list query in process memory (Issue #1500). The
cache is off unless the entity declares `x-cache`; a schema that declares it nowhere generates
exactly the same code as before the feature existed.

Whether caching helps depends on how an app is used: how often an entity's list is read, how often
it is written, and the database round-trip time of the deployment. This repository makes no claim
that it does; it provides the option. Measure before and after
(`docs/knowledge/request-cost-measurement.md` and a production-like load test).

## Declaring it

On the entity (or on one proxy view; it is view-scoped like `x-filter-values`):

```yaml
definitions:
  role:
    x-generate: { list: true, api: true, ... }
    x-cache:
      ttl_seconds: 60              # required, 1..3600: how long an entry may be served
      max_entries: 500             # optional, 1..100000 (default 500): entries kept (LRU)
      allow_sensitive_fields: true # required when the entity has x-pii or write-only fields
```

`validate.py` rejects any other key, a value out of range, an entity with `x-pii` fields (any value
but `none`) or write-only fields (`is_write_only_prop`) without `allow_sensitive_fields: true`, and
`allow_sensitive_fields` on an entity that has neither. The flag is the explicit decision the issue
asks for: cached raw rows keep every column, PII and credential hashes included, in process memory
for up to the TTL. They are never sent anywhere else, and the row mapping still drops write-only
fields from every response.

## What is cached

Only the `findMany` + `count` of the generated `get<Entity>Page()` (`lib/<entity>/getters_internal.ts`),
which serves the list page, the DataGrid's paging Server Action (`fetch<Entity>Page`) and
`GET /api/<entity>`. Detail, autocomplete options, export and search are not cached.

## Rules that keep it safe

| Rule | How |
|---|---|
| A cache hit never skips a permission check | The call is inside `get<Entity>Page()`, which every caller reaches only after `requireApiPermission()` / `assertPermission()`. Virtual columns and the row mapping (which drops write-only fields) run after the cache on every request. |
| An entry is never served to another organization or user | The key is the whole query: `where` (which holds the caller's organization ids, and the user id for a Creator / Assignee / self-only reader, from `build<Entity>AccessWhere()`), `orderBy`, `skip`, `take` and `include`. Two requests share an entry only when they ask the database the same question. Each entity (and each view) has its own cache. |
| Writes invalidate | `entityReadCacheInvalidationExtension` (`lib/_entity_read_cache_extension.ts`, applied in `lib/prisma.ts`) records every Prisma write per model, before and after it runs. Each entry is tagged with every model its query reads: the entity, every relation in `include` (at any depth), and every relation `where` and `orderBy` reach (`lib/entity_read_cache_relations.ts`, generated from `schema.prisma`, maps relation fields to models). An entry whose tags were written since it was stored is not served. |
| A write inside a transaction | The extension sees the write when it runs, not when the transaction commits. A read in between still sees the old rows, so after a write to a model no entry that reads it is stored for `WRITE_SETTLE_MS` (60 s, the longest interactive transaction timeout in the code base). |
| Cached values are not shared | Each caller gets a deep copy (dates, Decimals and byte arrays included). |
| Off in development and unit tests | On only when `NODE_ENV` is `production`, which a built server always has (the e2e servers included), like the permission cache. |

## What it does not see

- **Writes from another process**: other instances, seed and migration scripts, and Cypress tasks
  that write straight to the database (`db:populate*`, `security:updateRow`, the cross-organization
  scenario). Such a change shows on this instance once the entry's TTL ends. The cross-instance
  window is listed next to the permission and API-key windows (V8.3.2 in
  `docs/knowledge/security-asvs-coverage.md`).
- **Raw SQL writes** (`$executeRaw`). The raw-SQL policy (`docs/knowledge/raw-sql-policy.md`) allows
  none on entity tables.
- **Hand-written `filterListQuery`** (`lib/<entity>/list_filter.ts`) is part of `where`, so its
  relations are tagged like any other. A filter that reads data outside the query (for example a
  value it looks up itself) is not: give such an entity a short TTL or do not cache it.

## Tests

- `lib/_entity_read_cache.test.ts`: key separation by organization, user and page, invalidation by
  the entity's own and related models' writes, the settle window, TTL, copies.
- `code_generator/tests/test_entity_read_cache.py`: validation, view scoping, that the template is
  unchanged without `x-cache`, and where the cache call sits in `get<Entity>Page()`.
- The security fixture (`code_generator/tests/fixtures/security_matrix_e2e_gate/`, gate step 14f)
  declares `x-cache` on `sx_account`; `cypress/e2e/entity_read_cache.cy.ts` there checks, past a
  warm entry, a 403 for an actor without the permission, a 404 and no listing for another
  organization, an Assignee-scoped reader's rows, that an entry is served from the cache, and that
  a write through the app invalidates it.
- `/api/test-utils/reset-caches` (called after every `db:reset`) clears these caches too.
