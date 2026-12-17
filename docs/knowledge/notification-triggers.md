# Notification Triggers

The app has an in-app notification system: a per-user inbox
(`lib/_notifier.ts`), delivered to the client over `/api/notifications/*`
(list and mark-read), and displayed by the `NotificationBell` header
component, which polls for updates. Two triggers currently generate
notifications during entity workflows.

## Self-assignment notification

For any entity whose schema declares an `assignee_id` field, the
generated `service.ts` create/update logic notifies the new assignee:

- **Create**: fires when `assigneeId` is set on creation, unless the
  actor is assigning the item to themself.
- **Update**: fires only when `assigneeId` changes to a different value
  than before, unless the actor is assigning the item to themself.

This behavior is generic and template-driven
(`code_generator/templates/service.ts.jinja2`) — it applies to any
entity with `has_assignee_id`, and the `notify` import is added
conditionally for those entities only.

### Members of `assignees` (Issue #1521)

An entity whose Prisma model has a to-many `assignees` relation to `user`
(`multi-tenancy-and-permissions.md` "Who is assigned to a record") sends the
same `assigned` notification to the users the write **added** to it:

- **Create**: every member of `assignees` once the create has run.
- **Update**: the members after the update that were not members before it.
  A member the update kept or removed gets nothing.
- Never the actor, and never a user the `assignee_id` notification of the same
  write already told (one notification per user per write).

The members are read inside the write's transaction, after `afterCreate` /
`afterUpdate`, so members a hand-written hook adds are notified too, and the
notifications are sent after the commit (`afterCommit`). The members are read
on every create and update of such an entity, whether or not its JSON schema
declares `assignees` (the generated service writes the relation only when it
does). A create replayed for the same idempotency key sends nothing again.
Not covered: a change to the relation made outside the entity's service (from
the `user` side, or hand-written code writing Prisma directly) and CSV import,
which sends no `assigned` notification for `assignee_id` either.

The comment notification ("trigger #4", `add<Entity>Comment` built by
`_build_comment_actions*` in `build_context.py`, which the REST comment route
also runs: a new comment notifies the record's creator and assignee) also goes
to every member of `assignees`, except the commenter.

This repo's own default `json_schema.yaml` currently declares no entity
with an `assignee_id` field — `procedure`/`leave_request` were consuming-
schema entities that exercised this trigger before they were removed from
the default schema (they no longer appear under `definitions:` at all).
The mechanism itself is unaffected by that removal: adding `assignee_id`
(with the matching `x-relationship`) to any entity's schema definition
enables the same behavior for that entity.

## Approval request creation notification

`notifyApprovalRequestCreated()` (`lib/_notifyApprovalRequest.ts`) is
built to notify the users holding the approving role for a newly
created `approval_request`, excluding the requester. Recipients are
scoped by the organization of the record the approval is about, never by
the acting user's: the function reads that record through the approvable
(`resolveApprovableOrganization()`, `lib/approval_request/resolve_target.ts`)
unless the caller passes `orgId` explicitly, so no call site has to
remember to pass it. A record **without an organization** (no
`organization_id` column, an empty value, or a row that cannot be read) does
not narrow the approvers, and an acting user who belongs to no organization
changes nothing. A record **with an organization** notifies only that
organization's approvers — not an approver who merely shares another
organization with the acting user. The order-reached notification below
applies the same rule.

For a top-level entity, it is wired into the edge-trigger block
`generators.py` emits directly into `service.ts.jinja2`'s
`add{Parent}`/`update{Parent}` (called once inside the entity's
`$transaction()`, using `tx` for the role/user lookup reads only —
`notify()` itself is fire-and-forget and not part of that transaction) —
`leave_request`/`receiving_receipt` below are illustrative example entity
names for a consuming schema (this repo's own default `json_schema.yaml`
declares no entity with a `one-to-one_bridge` to `approvable`, so neither
actually exists in this repo's own generated `lib/`; see
`docs/knowledge/appendix/approval-flow.md` §16.2/§16.4). Wiring a new
entity's approval flow up to this trigger needs nothing hand-written — any
entity with the `approvable` bridge gets the edge-trigger block
automatically; the same underlying call also appears in the split-action
route (`code_generator/templates/split_action_route.ts.jinja2`) for
`x-approval-lines` children (§16.10).

**Note**: this trigger also fires on **re-submission** — after a
non-terminal rejection, editing the entity's own status field back to
`x-approval.submit_on`'s value fires the same update-time edge trigger a
first-time submission fires at create time, creating a fresh
`approval_request` row (not reusing the rejected one) and notifying the
approver-role holders normally. There is no separate resubmit code path
to keep in sync with this trigger. See
`docs/knowledge/appendix/approval-flow.md` §16.4/§16.6 for the full
mechanism.

### Link target convention

An approval notification must link to the **approvable's own detail
page** (`/{entityName}/view/{id}`) — the item an approver actually needs
to review — never to `/approval_request/view/{id}`. That route does not
exist: `approval_request` has no `x-generate: {view: true}`, since it's
a bridge/workflow row, not a page-worthy entity in its own right.

`approval_request`/`approvable` are polymorphic — the row doesn't know
which entity it belongs to, only the reverse (the target entity holds
`approvable_id`). Two resolution strategies are used, chosen by whether
the target entity/row is already known at the call site:

- **Known at call time** (Trigger #2, from any entity's own generated
  code — the top-level edge-trigger block, the x-approval-lines
  post-create block, and the split-action route):
  the caller passes `targetEntityName`/`targetId` straight into
  `notifyApprovalRequestCreated()`'s options — no DB lookup needed, the
  entity name is a template-time literal and the row was just created.
- **Only known at runtime** (Trigger #3, `lib/approval_request/actions.ts`
  approve/reject — a single shared handler for every entity's approval
  requests): `lib/approval_request/resolve_target.ts` (generated) maps
  `entity_name` (a view key) `+ approvable_id -> { id }` via one
  `tx.{model}.findFirst({ where: { approvable_id } })` branch per view
  declaring an `approvable` bridge — keyed by view since a proxy view can
  carry its own approval flows independent of other views sharing its
  model (`docs/knowledge/appendix/approval-flow.md` §16.5), but querying
  the row under the real Prisma model. The same module also exports
  `resolveApprovableModel(entityType)`, which `actions_core.ts` uses to
  translate the view key to a model name before calling
  `on_approved_dispatch.ts`/`on_rejected_dispatch.ts` — those stay keyed
  by model, since `x-approval` is a raw-entity-level declaration shared by
  every view over that model. Both are always emitted, even with zero
  such entities, since `actions.ts` imports them unconditionally.

If neither can resolve a target, `href` is omitted (not defaulted to a
guessed or broken link) — the bell shows a non-clickable notice instead.

New entities wiring into either trigger don't need any extra schema
config for this — the target link follows automatically from the
entity's own `x-relationship: {type: one-to-one_bridge, target:
approvable}` declaration.

### Two independent approve/reject implementations

`lib/approval_request/actions.ts`'s `approveApprovalRequest()` /
`rejectApprovalRequest()` (server actions, called from the UI's
`ApprovalSection.tsx`) and `app/api/approval_request/[id]/approve|reject/route.ts`
(the REST API, called by external API consumers and by e2e tests) are
**two separate implementations of the same approve/reject transaction**
— not one calling the other. Trigger #3 (`approval_responded`, notifying
the requester of the outcome) must be duplicated in both places; while
investigating the link-target fix, the REST routes were found to have
*no* Trigger #3 notify call at all (not a link bug — a fully missing
notification, pre-existing before that link-target fix). Fixed by copying the same
post-transaction `getApprovalRequestRecipient()` (now in `actions_internal.ts`) + `notify()`
block from `actions.ts` into both route handlers. If either implementation changes
its post-approval/rejection side effects, check whether the other needs
the same change — there's no shared code path enforcing parity.

## Approval order-reached notification

A `preceded_by` chain (§16.5 of `docs/knowledge/appendix/approval-flow.md`) creates every flow's
`approval_request` up front, when the approvable entity is created — so the "approval request
creation notification" above already fires once for every flow's approver role at that point,
including flows that aren't actionable yet because a preceding flow hasn't been approved. That
earlier notification told them a request exists; it did not tell them when they could actually
act on it. Approving a preceding flow used to be silent for the next flow's approvers — nothing
told them their turn had arrived.

`findNewlyActionableFollowFlowIds()` (`lib/approval_request/order-check.ts`) is called from inside
`approveApprovalRequest()`'s transaction, after the status update, in **both** independent
implementations (`lib/approval_request/actions_core.ts`'s server action and
`app/api/approval_request/[id]/approve/route.ts`'s REST route — see the "Two independent
approve/reject implementations" note above; this trigger needed the same duplication). It walks
the just-approved flow's `followed_by` set and, for each follow-on flow, checks whether *all* of
its `preceded_by` flows now have an approved `approval_request` on the same approvable — the same
check `assertApprovalOrder()` runs in the opposite direction (backward from the flow being acted
on, instead of forward from the flow that just completed).

Any follow-on flow whose ordering constraint just became satisfied gets its approver role notified
via `notifyApprovalOrderReached()` (`lib/_notifyApprovalRequest.ts`, type
`approval_order_reached`) — fired after the transaction commits, using the plain `prisma` client
(not `tx`), the same pattern Trigger #3 above uses. This is a distinct notification type from the
creation-time `approval_requested` one those same approvers already hold, not a duplicate of it —
the two are asserted separately (by type) in
`cypress/e2e/api/multi_stage_approval_order_reached.cy.ts`. A `before.status !== 'approved'` check,
read inside the same transaction as the status update, guards against re-sending this notification
if the same request is ever approved more than once.

## Delivery mechanism

Both triggers share the same notification plumbing:

- `lib/_notifier.ts` — each `notify()` call fire-and-forget writes a row
  to the `notification` Prisma model, the single source of truth read by
  `app/api/notifications/*`. A DB write failure (e.g. an FK violation
  because `user_id` no longer exists) is logged and swallowed, never
  surfaced to the caller. (An in-process `Map<userId, Notification[]>`
  used to back a second, in-memory read path here — `listNotifications()`
  / `unreadCount()` / `markAllRead()` / `clearInbox()` — but it was
  removed (in a later cleanup): nothing outside this module's own tests ever called
  those four functions.)
- `app/api/notifications/*` — REST endpoints backed by the
  `notification` table directly: `GET` (7-day filter, 50-row cap, newest
  first, plus unread count) and `POST mark-read` (bulk `updateMany`).
- `components/_standard/NotificationBell.tsx` — header UI that polls
  `GET /api/notifications` on an interval
  (`NEXT_PUBLIC_NOTIFICATION_POLL_INTERVAL_MS`, minutes-scale in
  production / seconds-scale for the e2e suite — see `.env` / `.env.test`)
  and refetches immediately on mount, on bell open, and on window
  focus/`visibilitychange`. There is no push/SSE path: an earlier version
  used an EventEmitter-backed SSE stream for instant same-process
  delivery, but that mechanism is invisible across server
  instances/processes (e.g. serverless) — a `notify()` call in one
  instance never reaches a push subscriber in another — so it was
  retired rather than kept as a delivery path that looks live but isn't
  reliable. Polling against the DB is correct regardless of which
  instance handled the write.
