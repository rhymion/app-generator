# The signed-in top page (Issue #1517)

The top page shows information for the signed-in user: their roles and organizations, records assigned to them,
records they recently created or updated, and records in their approval flows. It only shows information. A record
is changed on its own pages: each list row links to the record's view page, and to its edit page when the user may
edit it.

The schema decides which sections appear (`x-home`, see
[schema-yaml-configuration.md](schema-yaml-configuration.md) §1.3). This document describes what the generator writes,
how a section reads its records, and how the cached sections are invalidated.

Status: the generated modules, the section scopes and the cache invalidation exist. The page itself
(`app/[locale]/page.tsx`), the caching wrapper, the per-user page size and period, and the move of `setting.roles`
are the next stages of the design (`app-generator-project-docs/planning/top-page-user-info-design.md`).

## What the generator writes

| File | Content |
|---|---|
| `lib/home/catalog.ts` | `HOME_SECTIONS`: each section's `type`, default `limit` and `days`, and the entities it lists |
| `lib/<entity>/home_internal.ts` | `get<Entity>HomePage(userId, section, opts, options?)`: one page of the entity in a section. Internal: it trusts `userId` |
| `lib/<entity>/home.ts` | `fetch<Entity>HomePage(section, opts)`: the Server Action a list calls for its next page. The user comes from the session |
| `components/<entity>/HomeList.tsx` | the list: the list page's columns (`display_fields_code`, the same formatting), no create, delete or invalidate, the edit link when the entity has an edit page |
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
| `assigned` | `assignee_id = userId` |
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

The top page caches each section's data per user (next stage). A committed write expires the affected entries at
once through `invalidateHomeTags()` (`lib/home/invalidate.ts`, `revalidateTag(tag, { expire: 0 })`):

| Tag | Expired by |
|---|---|
| `home:model:<model>` | every generated service create, update and delete of the model, after the commit (`afterCommit`, so a write that joined an outer transaction waits for it) |
| `home:approval` | a write to an entity with the `approvable` bridge (a submission creates approval requests); approve, reject and withdraw, through the Server Actions (`lib/approval_request/actions.ts`) and the REST routes (`app/api/approval_request/[id]/*`) |
| `home:authz` | writes to `role`, `permission`, `user` and `organization`: they change what every user may see |

The approval actions also expire the model tag of the approved entity (`homeTagsForApproval()` in
`lib/approval_request/actions_internal.ts`), since `on_approved` / `on_rejected` / `on_withdrawn` may change its rows.

The service tags come from `home_tags_for_write()` in `code_generator/generators.py`. Outside a Next.js request (vitest,
the seed, scripts) `revalidateTag` throws; `invalidateHomeTags()` ignores that. A write that bypasses the generated
services and the approval actions does not invalidate anything; the sections' time limit bounds how long a stale copy
lives.

## Tests

- `code_generator/tests/test_home_config.py`: the `x-home` checks, entity eligibility, the catalog, the write tags and
  the generated modules (the list has no create, delete or invalidate).
- `lib/home/scope.test.ts`, `lib/home/approvals.test.ts`, `lib/home/invalidate.test.ts`: the section scopes, the
  approval rules and the invalidation.
- The generated home modules compile in `test:e2e:build` (the default schema's `recent` section) and in the
  security-matrix fixture gate (`assigned` and the approval sections).
