# The signed-in top page (Issue #1517)

The top page shows information for the signed-in user: their roles and organizations, records assigned to them,
records they recently created or updated, and records in their approval flows. It only shows information. A record
is changed on its own pages: each list row links to the record's view page, and to its edit page when the user may
edit it.

The schema decides which sections appear (`x-home`, see
[schema-yaml-configuration.md](schema-yaml-configuration.md) §1.3). This document describes what the generator writes,
how a section reads its records, and how the cached sections are invalidated.

Signed out, `/` shows only the welcome line.

## The page

`app/[locale]/page.tsx` (hand-written) greets the user and renders one card per section of `HOME_SECTIONS`, in the
declared order. A record section with no entity to list (for example the approval sections when no entity has the
`approvable` bridge) is not shown. Each card's content is behind its own `<Suspense>`, so a slow section does not hold
up the others.

| Part | File |
|---|---|
| Card: title, period, display settings | `components/home/HomeSectionCard.tsx`, `components/home/HomePreferencesControl.tsx` |
| Profile: roles and organizations, each a link to its view page | `components/home/ProfileSection.tsx` |
| Record section: one list per entity with records (the generated `HomeList`), and the count of records the user cannot read | `components/home/RecordSection.tsx` |
| Data, cached per user | `lib/home/sections.ts` (`loadRecordSection`, `loadProfile`) |
| What a section shows of its lists, and the count of unreadable records | `lib/home/visible.ts` |
| Display settings | `lib/home/preferences.ts`, `lib/home/preferences-actions.ts` |

An entity with nothing to show in a section is left out of it; a section with nothing at all says so. Within a section
the entities keep the catalog's order (schema order, or the declared `entities:`). Messages are in the `Home` namespace
of `messages/*.json`; entity names come from `EntityLabel`.

## The mobile app

`GET /api/mobile/home` (`app/api/mobile/home/route.ts`) returns the same sections to the mobile app's home screen: the user's name and,
per section of `HOME_SECTIONS`, the profile or the first page of each entity with something to show (`rows`, `total`, and `hidden`, the
number of records the user cannot read). It calls the loaders above with the user of the token and the user's saved display
settings, and takes no parameter. See [mobile-app.md](mobile-app.md#home-screen).

**The route accepts a mobile access token only, never an API key** (`requireMobileAuth()`). The cached entries below belong to a user, but a
restricted API key acts with fewer permissions than its user ([api-key-scope.md](api-key-scope.md)): it would read what the full user
may see, and leave its reduced lists in the user's cache. A caller of `loadRecordSection()` must act with all of the user's permissions.

## The user's display settings

`x-home`'s `limit` and `days` are defaults. A user can choose, per record section, the page size (10, 20, 50 and the
section's default) and, for `recent` and `my_decisions`, the period (7, 14, 30, 90 days and the default). The choice is
stored on the user's own row, in `user.home_preferences` (Json, Prisma only, not in `json_schema.yaml`):

```json
{ "recent": { "limit": 20, "days": 30 }, "assigned": { "limit": 50 } }
```

- `saveHomePreferences(section, { limit, days })` and `resetHomePreferences(section)` (Server Actions) take the user
  from the session, never from an argument, write only that user's row, and accept only the offered values. They are
  the top page's only write; the direct `user.update` is listed in `check_handwritten_routes_allowlist.yaml`. The
  security cases (no session, another user's row, invalid values, rate limit) are tested in
  `lib/home/preferences-actions.test.ts`.
- Reading (`readHomePreferences`) drops an unknown section and any value outside the choices, so a stale or
  hand-edited document falls back to the defaults.
- The next-page Server Action (`fetch<Entity>HomePage`) reads the period from the saved settings on the server.

## `setting.roles` moved here

The settings page used to show the user's roles (`roles` on the `setting` view). The default schema no longer declares
it there, so the settings page and the `setting` API no longer show or return them; the roles and organizations are on
the top page. The `user` pages still show and edit a user's roles for administrators.

## What the generator writes

| File | Content |
|---|---|
| `lib/home/catalog.ts` | `HOME_SECTIONS`: each section's `type`, default `limit` and `days`, and the entities it lists |
| `lib/<entity>/home_internal.ts` | `get<Entity>HomePage(userId, section, opts, options?)`: one page of the entity in a section. Internal: it trusts `userId` |
| `lib/<entity>/home.ts` | `fetch<Entity>HomePage(section, opts)`: the Server Action a list calls for its next page. The user comes from the session |
| `components/<entity>/HomeList.tsx` | the list: the list page's columns (`display_fields_code`, the same formatting), no create, delete, invalidate or row selection (`selectable={false}`), the edit link when the entity has an edit page |
| `lib/home/sources.ts` | `HOME_SOURCES`: entity -> `get<Entity>HomePage` |
| `components/home/lists.tsx` | `HOME_LISTS`: entity -> its `HomeList` |
| `lib/approval_request/resolve_target.ts` | also `resolveApprovableOrganizations()`, the batched organization lookup the approval inbox uses |

The per-entity files exist only for an entity some section lists. `code_generator/home_config.py` reads `x-home`,
decides which entities can appear in which section, and fails generation on a wrong declaration.

## How a section reads its records

`get<Entity>HomePage` calls `homeScopeFor()` (`lib/home/scope.ts`, hand-written), then the entity's own list getter
`get<Entity>Page(opts, permissions, userId, scope)`. The getter applies the read permission and the read scope first
(organization, `x-self-only`, `x-filter-values`, Creator/Assignee read, field rules) and ANDs the section's `where`
after it, so a section never shows a row the user could not list on the entity's page. The section's order applies
when the request names no sort.

| Section | `where` (built from the session's user id) |
|---|---|
| `assigned` | `assignee_id = userId`, or the user is a member of the entity's `assignees` relation (Issue #1521); `OR` of both when the entity has both (the facts come from the generated `lib/_access_scope.ts`) |
| `recent` | `creator_id = userId OR updater_id = userId`, `updated_at >= now - days` |
| `approval_inbox` | `approvable_id IN` the approvables the user can act on now |
| `my_submissions` | `approvable_id IN` the user's approvables still in review |
| `my_decisions` | `approvable_id IN` the user's approvables decided within `days` |

All sections show the newest `updated_at` first.

`recent` sees only the last updater: when someone else updates a record after the user, it leaves the user's section.
Only `x-audit` entities keep a full history (`audit_log`).

The approval sets come from `lib/home/approvals.ts` and follow the approve and reject actions' own rules. Only the
latest round of an approvable counts.

- **Inbox:** a pending request whose approver role the user holds, every preceding flow of the round approved, and
  the record in one of the user's organizations. A record without an organization is not restricted.
- **In review:** the latest round has a pending request and no rejection, withdrawal or split.
- **Decided:** a rejection decides the round, a terminal one first. Otherwise every request approved does. A
  withdrawn round is not a decision.

For the approval sections `get<Entity>HomePage` also returns `candidateCount`, the size of the set before the read
scope. The page shows the difference to the list's total as records the user cannot open. When the user has no read
permission on the entity at all, it returns `{ readable: false, candidateCount }`.

## Cache invalidation

`lib/home/sections.ts` caches each entity list of each section, and the profile, with Next's data cache
(`unstable_cache`). An entry belongs to one user: its key holds the user id, the section, the entity, the page size and
the period. The cached function reads with the generated `get<Entity>HomePage`, so the read permission and read scope
apply as on the entity's list page. Dates are kept through the cache's JSON storage by `lib/home/cache-codec.ts`.

| Entry | Tags | Time limit |
|---|---|---|
| an entity list | `home:model:<model>`, `home:authz`, `home:user:<userId>`, plus `home:approval` in the approval sections | 30 s in `approval_inbox`, 60 s otherwise |
| the profile | `home:authz`, `home:user:<userId>` | 300 s |

A committed write expires the affected entries at once through `invalidateHomeTags()` (`lib/home/invalidate.ts`,
`revalidateTag(tag, { expire: 0 })`, so the writer sees the change on the next visit):

| Tag | Expired by |
|---|---|
| `home:model:<model>` | every generated service create, update and delete of the model, after the commit (`afterCommit`, so a write that joined an outer transaction waits for it) |
| `home:approval` | a write to an entity with the `approvable` bridge (a submission creates approval requests); approve, reject and withdraw, through the Server Actions (`lib/approval_request/actions.ts`) and the REST routes (`app/api/approval_request/[id]/*`) |
| `home:authz` | writes to `role`, `permission`, `user` and `organization`: they change what every user may see |
| `home:user:<userId>` | the user's own display settings (`saveHomePreferences` / `resetHomePreferences`) |

Every entry carries `home:authz`, so expiring it clears the whole top-page cache; `/api/test-utils/reset-caches`
(called after every Cypress `db:reset`) does that.

The approval actions also expire the model tag of the approved entity (`homeTagsForApproval()` in
`lib/approval_request/actions_internal.ts`), since `on_approved` / `on_rejected` / `on_withdrawn` may change its rows.

The service tags come from `home_tags_for_write()` in `code_generator/generators.py`. Outside a Next.js request (vitest,
the seed, scripts) `revalidateTag` throws; `invalidateHomeTags()` ignores that. A write that bypasses the generated
services and the approval actions does not invalidate anything; the sections' time limit bounds how long a stale copy
lives. So does a self-hosted deployment with several instances: Next's data cache is per instance there, and
`revalidateTag` reaches only the instance that handled the write. A revoked read permission can also show in a list
for up to the time limit (plus the 30-second permission cache); the record's own page always checks the current
permission.

A list labels a relation column from another model; a write to that model does not expire the list, so a changed
label shows within the time limit.

## Tests

- `code_generator/tests/test_home_config.py`: the `x-home` checks, entity eligibility, the catalog, the write tags and
  the generated modules (the list has no create, delete or invalidate).
- `lib/home/scope.test.ts`, `lib/home/approvals.test.ts`, `lib/home/invalidate.test.ts`: the section scopes, the
  approval rules and the invalidation.
- `lib/home/preferences.test.ts`, `lib/home/preferences-actions.test.ts`, `lib/home/sections.test.ts`,
  `lib/home/cache-codec.test.ts`: the display settings and their action, the cache keys, tags and time limits.
- `app/api/mobile/home/route.test.ts` and `cypress/e2e/api/mobile_home.cy.ts`: the mobile route: no API key, the caller's own records
  only, no record of an entity the caller cannot read, the saved settings. `mobile/e2e/home.spec.ts`: the mobile screen.
- `components/home/*.test.tsx`: the settings control, the record and profile sections.
- `cypress/e2e/home_page.cy.ts`: the page in the browser: greeting, profile links, a recent record with the list
  columns and no create or delete, saving, keeping and resetting a period, nothing without a session.
- The generated home modules compile in `test:e2e:build` (the default schema's `recent` section) and in the
  security-matrix fixture gate (`assigned` and the approval sections).
