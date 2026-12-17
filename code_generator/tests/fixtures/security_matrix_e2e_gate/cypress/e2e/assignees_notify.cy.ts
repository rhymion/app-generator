// Issue #1521: a user a write adds to a record's `assignees` gets the `assigned` notification, like a new
// `assignee_id`, and a new comment notifies every member. sx_account declares `assignees` as an editable
// many-to-many to user (x-relationships), so the REST create and update write it through the service:
//   - create: every member but the actor, and a user named by both `assignee_id` and `assignees` once;
//   - update: only the members the update added (not the ones it kept or removed), never the actor;
//   - a comment notifies the creator, the assignee and every member, never the commenter.
import { seedRow, seedScopedActor, type SecurityActor } from '../../support/security_helpers';
import { TEST_CREDENTIALS } from '../../support/test-credentials';

type Row = { id: string } & Record<string, unknown>;
type Notification = { user_id: string; type: string; payload: { itemId?: string; href?: string } };

const ACCOUNT_API = '/api/sx_account';

let adminId = '';
let orgA = '';
let seq = 0;
const uniq = (prefix: string) => `${prefix} ${Date.now()}-${++seq}`;

function seedWorld() {
  cy.task('db:reset');
  cy.task('db:seed');
  cy.task('db:grantAllPermissions');
  cy.task<Row[]>('security:snapshot', { model: 'user', where: { email: TEST_CREDENTIALS.email } }).then(([admin]) => {
    adminId = admin.id;
    seedRow<Row>('organization', { name: uniq('notify org'), users: { connect: [{ id: adminId }] }, creator_id: adminId, updater_id: adminId }).then((o) => {
      orgA = o.id;
    });
  });
}

/** An actor in organization A who may create, read and update sx_account. */
function writer(): Cypress.Chainable<SecurityActor & { userId: string }> {
  return seedScopedActor('assignees writer', [orgA], [
    { entity: 'sx_account', scope: 'general', flags: { read: true, create: true, update: true } },
    { entity: 'user', scope: 'general', flags: { read: true } },
    { entity: 'organization', scope: 'general', flags: { read: true } },
  ]);
}

/** A plain user in organization A, to be made a member. */
function member(label: string): Cypress.Chainable<string> {
  return seedScopedActor(label, [orgA], []).then((a) => a.userId);
}

function send<T>(actor: SecurityActor, method: string, url: string, body?: unknown): Cypress.Chainable<Cypress.Response<T>> {
  return cy.request<T>({ method, url, body, headers: { 'X-API-Key': actor.apiKey }, failOnStatusCode: false });
}

/** The notifications of `type` about `recordId` that `userId` has. */
function notificationsOf(userId: string, type: string, recordId: string): Cypress.Chainable<Notification[]> {
  return cy
    .task<Notification[]>('security:snapshot', { model: 'notification', where: { user_id: userId, type } })
    .then((rows) => rows.filter((n) => n.payload?.itemId === recordId || n.payload?.href?.endsWith(`/${recordId}`)));
}

/** notify() is fire-and-forget after the commit: wait until `userId` has `count` of them (then exactly that many). */
function expectNotified(userId: string, type: string, recordId: string, count: number, attempt = 0): void {
  notificationsOf(userId, type, recordId).then((rows) => {
    if (rows.length < count && attempt < 40) {
      cy.wait(250);
      expectNotified(userId, type, recordId, count, attempt + 1);
      return;
    }
    expect(rows, `${type} notifications of ${userId}`).to.have.length(count);
  });
}

const accountBody = (extra: Record<string, unknown>) => ({ name: uniq('account'), organization_id: orgA, sx_contacts: [], ...extra });

describe('assigned and comment notifications for the members of sx_account.assignees (Issue #1521)', () => {
  let actor: SecurityActor & { userId: string };
  let alice = '';
  let bob = '';
  let carol = '';

  beforeEach(() => {
    seedWorld();
    cy.then(() =>
      writer().then((a) => {
        actor = a;
        member('alice').then((id) => { alice = id; });
        member('bob').then((id) => { bob = id; });
        member('carol').then((id) => { carol = id; });
      }),
    );
  });

  it('create notifies every member but the actor, and a user named twice only once', () => {
    cy.then(() =>
      send<{ id: string }>(actor, 'POST', ACCOUNT_API, accountBody({ assignee_id: alice, assignees_ids: [alice, bob, actor.userId] })),
    ).then((res) => {
      expect(res.status, 'POST /api/sx_account').to.eq(201);
      const id = res.body.id;
      cy.task<Row[]>('security:snapshot', { model: 'sx_account', where: { id }, include: { assignees: { select: { id: true } } } }).then(([row]) => {
        expect((row.assignees as { id: string }[]).map((u) => u.id)).to.have.members([alice, bob, actor.userId]);
      });
      expectNotified(bob, 'assigned', id, 1);
      // assignee_id and assignees both name alice: one notification.
      expectNotified(alice, 'assigned', id, 1);
      notificationsOf(actor.userId, 'assigned', id).should('have.length', 0);
      notificationsOf(carol, 'assigned', id).should('have.length', 0);
    });
  });

  it('update notifies only the members it added', () => {
    cy.then(() => send<{ id: string }>(actor, 'POST', ACCOUNT_API, accountBody({ assignees_ids: [alice, bob] }))).then((res) => {
      expect(res.status).to.eq(201);
      const id = res.body.id;
      expectNotified(alice, 'assigned', id, 1);
      expectNotified(bob, 'assigned', id, 1);
      // Keep alice, remove bob, add carol and the actor.
      send(actor, 'PUT', `${ACCOUNT_API}/${id}`, accountBody({ assignees_ids: [alice, carol, actor.userId] }))
        .its('status')
        .should('eq', 200);
      expectNotified(carol, 'assigned', id, 1);
      notificationsOf(alice, 'assigned', id).should('have.length', 1);
      notificationsOf(bob, 'assigned', id).should('have.length', 1);
      notificationsOf(actor.userId, 'assigned', id).should('have.length', 0);
      // An update that leaves the members alone (no assignees_ids: the stored ones are kept) tells nobody.
      send(actor, 'PUT', `${ACCOUNT_API}/${id}`, accountBody({})).its('status').should('eq', 200);
      cy.wait(1000);
      notificationsOf(carol, 'assigned', id).should('have.length', 1);
      notificationsOf(alice, 'assigned', id).should('have.length', 1);
    });
  });

  it('a comment notifies every member, not the commenter', () => {
    cy.then(() => send<{ id: string }>(actor, 'POST', ACCOUNT_API, accountBody({ assignees_ids: [alice, bob, actor.userId] }))).then((res) => {
      expect(res.status).to.eq(201);
      const id = res.body.id;
      send(actor, 'POST', `${ACCOUNT_API}/${id}/comments`, { message: 'hello members' }).its('status').should('eq', 201);
      expectNotified(alice, 'comment_created', id, 1);
      expectNotified(bob, 'comment_created', id, 1);
      notificationsOf(actor.userId, 'comment_created', id).should('have.length', 0);
      notificationsOf(carol, 'comment_created', id).should('have.length', 0);
    });
  });
});
