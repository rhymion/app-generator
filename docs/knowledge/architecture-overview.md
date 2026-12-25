# Architecture Overview

This document describes the architecture of the app-generator project as it exists in code,
covering the code generation pipeline, directory layout, generated vs. hand-written boundaries,
tech stack versions, and environment configuration.

---

## Code generation pipeline

The core value proposition of this repo is that most CRUD boilerplate is machine-generated.
A single YAML schema file drives a Python pipeline that emits TypeScript, React, and Cypress files.

```
code_generator/json_schema.yaml
        │
        ▼  python code_generator/generate.py <schema.yaml> .
        │
        ├── code_generator/generate_types.py   — entity extraction
        ├── code_generator/build_context.py    — base context builder
        ├── code_generator/context.py          — EntityContext dataclass
        ├── code_generator/generators.py       — page/service/column_def/chart contexts
        ├── code_generator/generators_i18n.py  — i18n message keys + next-intl config
        ├── code_generator/generators_test.py  — Cypress helper/spec/api-spec contexts
        ├── code_generator/generators_doc.py   — docs entity/index pages
        ├── code_generator/validate.py         — schema + Prisma index validation
        └── code_generator/templates/*.jinja2  — Jinja2 templates (one per output file type)
```

### What gets emitted per entity

For each entity defined in `json_schema.yaml`, `generate.py` writes (or skips) the following files.
The `x-generate` block in the entity definition controls which outputs are active.

| Output path | Template | Overwrite? |
|---|---|---|
| `lib/{entity}/types.ts` | `types.ts.jinja2` | Always |
| `lib/{entity}/getters.ts` | `getters.ts.jinja2` | Always |
| `lib/{entity}/getters_internal.ts` | `getters_internal.ts.jinja2` | Always |
| `lib/{entity}/service.ts` | `service.ts.jinja2` | Always |
| `lib/{entity}/service_validation.ts` | `service_validation.ts.jinja2` | Always |
| `lib/{entity}/actions.ts` | `actions.ts.jinja2` | Always |
| `lib/{entity}/chart-getters.ts` | `chart_getters.ts.jinja2` | If `has_chart` |
| `components/{entity}/FormUpsert.tsx` | `form_upsert.tsx.jinja2` | Always |
| `components/{entity}/form_validation.ts` | `form_validation.ts.jinja2` | Always |
| `components/{entity}/FormView.tsx` | `form_view.tsx.jinja2` | Always |
| `lib/{entity}/use_entity_form.ts` | `use_entity_form.ts.jinja2` | If `new: true` or `edit: true` |
| `lib/{entity}/use_entity_capabilities.ts` | `use_entity_capabilities.ts.jinja2` | If `new`, `edit` or `view` is true |
| `lib/{entity}/use_entity_approval_actions.ts` | `use_entity_approval_actions.ts.jinja2` | If the view renders `ApprovalSection` |
| `components/{entity}/column_def.tsx` | `column_def.tsx.jinja2` | If parent has children |
| `app/[locale]/{entity}/page.tsx` | `page_list.tsx.jinja2` | If `list: true` |
| `app/[locale]/{entity}/new/page.tsx` | `page_new.tsx.jinja2` | If `new: true` |
| `app/[locale]/{entity}/edit/[id]/page.tsx` | `page_edit.tsx.jinja2` | If `edit: true` |
| `app/[locale]/{entity}/view/[id]/page.tsx` | `page_view.tsx.jinja2` | If `view: true` |
| `app/[locale]/{entity}/chart/page.tsx` | `page_chart.tsx.jinja2` | If `has_chart` |
| `app/api/{entity}/route.ts` | `api_route.ts.jinja2` | If `api: true` |
| `app/api/{entity}/[id]/route.ts` | `api_detail_route.ts.jinja2` | If `api: true` |
| `app/api/{entity}/bulk/route.ts` | `api_bulk_route.ts.jinja2` | If `api: true` |
| `cypress/support/{entity}/helper.ts` | `test_helper.ts.jinja2` | If `test: true` |
| `cypress/e2e/{entity}.cy.ts` | `test_spec.cy.ts.jinja2` | If `test: true` |
| `docs/generated/{entity}.md` | `doc_entity.md.jinja2` | Always |
| `app/[locale]/docs/{entity}/page.mdx` | _(converted from .md)_ | Always |

Two cross-entity files are also regenerated on every run:

- `lib/dashboard/catalog.ts` — aggregates all entities for the dashboard widget catalog
- `lib/_access_scope.ts` — per-entity row-level read scope facts, turned into Prisma `where` clauses by the
  hand-written `lib/_read_scope.ts` for features that read many entities through one code path (the dashboard aggregate;
  the top page, Issue #1517). See `schema-yaml-configuration.md` §10
- `lib/attachment/bridge_actions.ts` — polymorphic attachment bridge for entities that own `attachable`,
  always emitted (`components/_standard/AttachmentSection.tsx` unconditionally imports from it). This
  file was renamed from `lib/attachment/actions.ts` — that name collided with the standard per-entity
  actions file the `attachment` entity itself gets when directly generated, and whichever generation
  step ran later used to silently clobber the other's exports (`code_generator/generate.py`, the
  "Attachment bridge actions" section). A third file, `lib/attachment/direct_actions.ts`, is emitted
  only when some entity declares an `x-relationship: {target: attachment, type: direct}` FK, together with
  `app/api/attachment/direct/route.ts`, which runs the same function over REST for mobile access token and API
  key callers.
  `setAttachmentsForBridge` authorizes the owner it is given, then requires every `items[].id` to be one of
  that attachable's own rows of the requested type. Any other id rejects the whole call with
  `AppError('NOT_FOUND')` before a write, and the update also filters on `attachable_id`, so one record's
  editor can never rewrite an attachment of another record, in the same or another organization.

### cleanup.py

`code_generator/cleanup.py` is the inverse: it removes generated files when an entity is deleted
from the schema or a generation flag is turned off. Run with `--prune-orphans` to also sweep
files left behind by prior schema versions.

---

## Project structure

```
app-generator/
├── app/                      Next.js App Router
│   ├── [locale]/             All user-facing pages (locale-prefixed URLs)
│   │   ├── {entity}/         Generated CRUD pages per entity
│   │   ├── docs/             Auto-generated entity documentation (MDX)
│   │   ├── login/            Hand-written auth pages
│   │   ├── register/
│   │   └── setting/          User settings (MFA, account linking)
│   ├── api/                  API routes
│   │   ├── {entity}/         Generated REST endpoints (when api: true)
│   │   └── auth/             Auth.js v5 route handlers (hand-written)
│   └── generated/            Prisma Client output (`prisma/schema.prisma`'s
│                             `output = "../app/generated/prisma"`); gitignored,
│                             populated by `prisma generate`, not a placeholder
├── code_generator/           Python code generation pipeline
│   ├── json_schema.yaml      Single source of truth: entity definitions
│   ├── generate.py           Main orchestrator
│   ├── generators*.py        Context builders per output type
│   ├── templates/            Jinja2 templates (*.jinja2)
│   └── tests/                Pytest unit tests for the generators
├── components/               React components
│   ├── _standard/            Hand-written shared UI (ListWrapper, FormSkeleton, etc.)
│   └── {entity}/             Generated per-entity components
├── lib/                      Business logic and utilities
│   ├── {entity}/             Generated per-entity service/actions/types/getters
│   ├── auth/                 Hand-written auth helpers
│   ├── mfa/                  Hand-written TOTP/MFA logic (crypto.ts, etc.)
│   ├── account-link/         Hand-written OAuth account linking
│   ├── audit-log.ts          Hand-written audit logging
│   ├── authz.ts              Hand-written authorization
│   ├── site-config.ts        App configuration (auth providers, allowed domains)
│   └── prisma.ts             Prisma client singleton
├── prisma/                   Database schema and migrations
│   ├── schema.prisma         Authoritative DB schema (hand-written)
│   └── migrations/           Prisma migration history
├── scripts/                  Utility scripts
│   ├── seed-baseline.ts      Baseline data seeding
│   ├── run-next-dev.js       Dev server launcher
│   └── migrations/           SQL migration helpers
├── cypress/                  E2E tests (generated + hand-written)
│   ├── e2e/                  Generated per-entity specs + hand-written flow tests
│   └── support/              Generated per-entity helpers + fixtures
├── docs/
│   ├── generated/            Auto-generated entity reference docs
│   └── knowledge/            Hand-written architectural knowledge docs (this file)
├── auth.ts                   Auth.js v5 configuration (hand-written)
├── proxy.ts                  Next.js middleware (hand-written)
├── prisma.config.ts          Prisma config with env loading
└── docker-compose.*.yml      Per-environment DB + Redis containers
```

---

## Generated vs. hand-written code

### Always overwritten on `generate.py` re-run

Every file listed in the "What gets emitted per entity" table above is unconditionally
overwritten (except write-once stubs). **Do not customize these files directly** — changes
will be lost on the next generation run. Put customizations in the designated extension points.

### Write-once stubs (preserved after first generation)

`generate.py` calls `_write_stub()` (skips writing if the file already exists) for well over a dozen
opt-in extension points, not just one — `form_validation_stub.ts.jinja2` (`components/{entity}/`),
`service_validation_custom_stub.ts.jinja2` (→ `lib/{entity}/service_validation_custom.ts`), the
per-lifecycle hook stubs (`service_after_create_stub.ts.jinja2`, `..._after_update_stub`,
`..._after_delete_stub`, `..._after_submit_stub`, `..._after_withdraw_stub`, `..._after_reject_stub`,
`..._before_approve_stub`, `..._before_reject_stub`, `..._before_withdraw_stub`), the guard stubs
(`autocomplete_filter_stub.ts.jinja2` — see [x-autocomplete-context.md](x-autocomplete-context.md), `list_filter_stub.ts.jinja2`, `invalidate_handler_stub.ts.jinja2`,
`virtual_resolver.ts.jinja2`, `service_validation_delete_stub.ts.jinja2`), the scheduled-job stubs
(`service_scheduled_handler_stub.ts.jinja2`, `..._scheduled_bulk_handler_stub`), and the Stripe
integration stubs (`stripe_lib_stub.ts.jinja2`,
`stripe_webhook_route_stub.ts.jinja2`). This list drifts as new extension points are added — the
living source of truth is `grep -n "_write_stub(" code_generator/generate.py`.

### Hand-written extension points

| File | Purpose |
|---|---|
| `lib/{entity}/service_validation_custom.ts` | Custom validation logic (not overwritten once created; written from `service_validation_custom_stub.ts.jinja2`) |
| `custom/` | Per-tenant UI overrides and app-specific extensions |
| `components/_standard/` | Shared UI components; not touched by the generator |
| `lib/auth/`, `lib/mfa/`, `lib/account-link/` | Auth subsystem; entirely hand-written |
| `auth.ts` | Auth.js v5 configuration; entirely hand-written |
| `proxy.ts` | Next.js middleware; entirely hand-written |
| `prisma/schema.prisma` | DB schema; hand-written, generator reads but never writes it |

---

## Tech stack

| Layer | Package | Version (as of this writing — `package.json` is authoritative) |
|---|---|---|
| Web framework | `next` | ^16.3.4 |
| UI library | `react` | ^19.2.8 |
| Language | `typescript` | ^5 |
| ORM | `@prisma/client` | ^7.10.0 |
| Component library | `@mui/material` | ^9.2.0 |
| Auth | `next-auth` (`Auth.js v5`) | ^5.0.0-beta.32 |
| Auth adapter | `@auth/prisma-adapter` | (bundled with next-auth) |
| Database | PostgreSQL | per docker-compose |
| Code generator | Python + Jinja2 | see `requirements.txt` |
| E2E tests | Cypress | see `package.json` |
| Unit tests | Vitest | see `vitest.config.ts` |

The generator pipeline is pure Python. `generate.py` is invoked as:

```bash
cd code_generator
python generate.py json_schema.yaml ..
```

---

## Environment configuration

Three environments are supported. They differ in database name, port, and whether Redis
and Prisma Accelerate are enabled.

| Variable | Development (`.env.development`) | Test (`.env.test`) | Production |
|---|---|---|---|
| `PORT` | 3001 | 3000 | Vercel-assigned |
| `POSTGRES_PORT` | 5433 | 5432 | managed |
| `POSTGRES_DB` | `my_next_dev` | `my_next_test` | managed |
| `DATABASE_URL` | `postgresql://…@localhost:5433/my_next_dev` | `postgresql://…@localhost:5432/my_next_test` | Vercel env var |
| `PRISMA_DATABASE_URL` | _(empty — `DATABASE_URL` is used)_ | _(empty — `DATABASE_URL` is used)_ | Prisma Accelerate URL |
| `NEXTAUTH_URL` | `http://localhost:3001` | `http://localhost:3000` | production URL |
| `AUTH_SECRET` | must be set per-env | 64-char hex generated | must be set in Vercel |
| `REDIS_URL` | not used | `redis://localhost:6379` | managed |
| `TEST_RESET_TOKEN` | `cypress-reset-token` | `cypress-reset-token` | **unset** (disables `/api/_test/reset-caches`) |

`prisma.config.ts` uses `@next/env`'s `loadEnvConfig` to load the correct `.env.*` file
before the Prisma client connects, so migrations and seeding use the same env resolution
as the Next.js dev server.

The `POSTGRES_PORT`/`REDIS_PORT` values above are docker-compose defaults
(`${POSTGRES_PORT:-5433}` for dev, `${POSTGRES_PORT:-5432}` / `${REDIS_PORT:-6379}`
for test) — export the env var before starting the containers to use a different
host port.

Accelerate is off by default in every environment, including production —
`PRISMA_DATABASE_URL` is unset and `lib/prisma.ts` connects to `DATABASE_URL`
with a driver adapter. It has never successfully reached this environment's Cloud SQL
instance (TLS verification failure against `GOOGLE_MANAGED_INTERNAL_CA`); see
the comment in `lib/prisma.ts` for the current status.

`lib/prisma.ts`'s connection selection is actually a three-way branch, not a
plain on/off switch for Accelerate: (1) `PRISMA_DATABASE_URL` set → Accelerate
(above); (2) unset but `USE_NEON_ADAPTER=true` → a `PrismaNeon` adapter
(Vercel Production/Preview against Neon only — deliberately not a
`NODE_ENV` branch, since that gets baked into the Turbopack build); (3)
neither set → the default `PrismaPg` adapter (node-postgres over TCP), which
is what every row in the table above (dev/test), CI and GCP Cloud Run
actually take.

The adapter does not decide whether a connection pooler is used; the host in
`DATABASE_URL` does. GCP Cloud Run uses `PrismaPg` with a pooled endpoint
(Neon's `-pooler` host or `pooled.db.prisma.io`), while local dev and CI use
`PrismaPg` with a Postgres that has no pooler. See
[prisma-direct-vs-pooled-connection.md](prisma-direct-vs-pooled-connection.md).

Docker Compose files per environment:

- `docker-compose.dev.yml` — PostgreSQL on port 5433
- `docker-compose.test.yml` — PostgreSQL on port 5432 + Redis on port 6379
- `docker-compose.prod.yml` — production-targeted compose (external DB, no Redis)
