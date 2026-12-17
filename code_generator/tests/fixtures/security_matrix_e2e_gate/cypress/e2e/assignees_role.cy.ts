// Issue #1521: the Assignee role applies to every member of a record's to-many `assignees` relation to
// user, not only to its `assignee_id`. sx_task's Prisma model has a many-to-many `assignees` relation
// (join table "_SxTaskAssignees") that its screens do not show; the actor below holds only Assignee
// grants on sx_task and on its proxy view sx_open_task. For one task the actor is a member of
// `assignees`, for the other they are not (and neither task names them in `assignee_id`):
//   - the list, the detail, single and bulk update and delete, and the global search reach only the
//     first task, and a refused write leaves the database unchanged;
//   - the proxy view sx_open_task applies the same assignees with its own Assignee grant;
//   - taking the actor out of `assignees` takes the task out of their reach;
//   - the top page's "Assigned to you" section lists a task the signed-in user is a member of.
import { seedRow, seedScopedActor, type SecurityActor } from '../../support/security_helpers';
import { TEST_CREDENTIALS } from '../../support/test-credentials';

type Row = { id: string } & Record<string, unknown>;
type ListResponse = { rows: { id: string }[]; total: number };
type BulkResponse = { results: { index: number; success: boolean }[] };
type SearchResponse = { results: { entity_type: string; id: string }[] };

const TASK_API = '/api/sx_task';
const OPEN_TASK_API = '/api/sx_open_task';

let adminId = '';
let orgA = '';
let seq = 0;
const uniq = (prefix: string) => `${prefix} ${Date.now()}-${++seq}`;
const audit = () => ({ creator_id: adminId, updater_id: adminId });

function seedWorld() {
  cy.task('db:reset');
  cy.task('db:seed');
  cy.task('db:grantAllPermissions');
  cy.task<Row[]>('security:snapshot', { model: 'user', where: { email: TEST_CREDENTIALS.email } }).then(([admin]) => {
    adminId = admin.id;
    seedRow<Row>('organization', { name: uniq('assignees org'), users: { connect: [{ id: adminId }] }, ...audit() }).then((o) => {
      orgA = o.id;
    });
  });
}

/** A draft task in organization A whose `assignees` are exactly `memberIds`. */
function newTask(title: string, memberIds: string[]): Cypress.Chainable<Row> {
  return seedRow<Row>('commentable', {}).then((c) =>
    seedRow<Row>('sx_account', { name: uniq('account'), organization_id: orgA, commentable_id: c.id, ...audit() }).then((a) =>
      seedRow<Row>('approvable', {}).then((ap) =>
        seedRow<Row>('attachable', {}).then((at) =>
          seedRow<Row>('sx_task', {
            title,
            status: 'draft',
            organization_id: orgA,
            sx_account_id: a.id,
            approvable_id: ap.id,
            attachable_id: at.id,
            assignees: { connect: memberIds.map((id) => ({ id })) },
            ...audit(),
          }),
        ),
      ),
    ),
  );
}

/** An actor in organization A holding only Assignee grants on sx_task and its proxy view. */
function teamMember(): Cypress.Chainable<SecurityActor & { userId: string }> {
  return seedScopedActor('assignees member', [orgA], [
    { entity: 'sx_task', scope: 'Assignee', flags: { read: true, update: true, delete: true } },
    { entity: 'sx_open_task', scope: 'Assignee', flags: { read: true } },
    // The task's stored account is re-checked on delete (a reference the actor must be able to reach).
    { entity: 'sx_account', scope: 'general', flags: { read: true } },
  ]);
}

function send<T>(actor: SecurityActor, method: string, url: string, body?: unknown): Cypress.Chainable<Cypress.Response<T>> {
  return cy.request<T>({ method, url, body, headers: { 'X-API-Key': actor.apiKey }, failOnStatusCode: false });
}

function listIds(actor: SecurityActor, url: string): Cypress.Chainable<string[]> {
  return send<ListResponse>(actor, 'GET', `${url}?pageSize=100`).then((res) => {
    expect(res.status, `GET ${url}`).to.eq(200);
    return res.body.rows.map((r) => r.id);
  });
}

/** The stored title, or null when the row is gone (`.then` returning undefined would keep the previous subject). */
function storedTitle(id: string): Cypress.Chainable<string | null> {
  return cy.task<Row[]>('security:snapshot', { model: 'sx_task', where: { id } }).then((rows) => (rows[0]?.title as string | undefined) ?? null);
}

const taskBody = (title: string) => ({ title, status: 'draft' });

describe('Assignee role through the many-to-many `assignees` of sx_task (Issue #1521)', () => {
  let actor: SecurityActor & { userId: string };
  let mine: Row;
  let theirs: Row;

  beforeEach(() => {
    seedWorld();
    cy.then(() =>
      teamMember().then((a) => {
        actor = a;
        // The actor shares the first task with the administrator; the second is the administrator's alone.
        newTask(uniq('assigned task'), [adminId, a.userId]).then((t) => { mine = t; });
        newTask(uniq('other task'), [adminId]).then((t) => { theirs = t; });
      }),
    );
  });

  it('lists and shows only the tasks the actor is a member of', () => {
    listIds(actor, TASK_API).then((ids) => {
      expect(ids).to.include(mine.id);
      expect(ids).not.to.include(theirs.id);
    });
    send(actor, 'GET', `${TASK_API}/${mine.id}`).its('status').should('eq', 200);
    send(actor, 'GET', `${TASK_API}/${theirs.id}`).its('status').should('eq', 403);
  });

  it('updates a task the actor is a member of, and refuses the other without writing', () => {
    const update = (t: Row) => ({ ...taskBody(uniq('renamed')), organization_id: orgA, sx_account_id: t.sx_account_id });
    const mineBody = update(mine);
    send(actor, 'PUT', `${TASK_API}/${mine.id}`, mineBody).its('status').should('eq', 200);
    storedTitle(mine.id).should('eq', mineBody.title);
    send(actor, 'PUT', `${TASK_API}/${theirs.id}`, update(theirs)).its('status').should('eq', 403);
    storedTitle(theirs.id).should('eq', theirs.title);
  });

  it('bulk update succeeds for the member task only', () => {
    const items = [mine, theirs].map((t) => ({ id: t.id, ...taskBody(uniq('bulk')), organization_id: orgA, sx_account_id: t.sx_account_id }));
    send<BulkResponse>(actor, 'PUT', `${TASK_API}/bulk`, items).then((res) => {
      expect(res.status).to.eq(207);
      expect(res.body.results.map((r) => r.success)).to.deep.eq([true, false]);
    });
    storedTitle(mine.id).should('eq', items[0].title);
    storedTitle(theirs.id).should('eq', theirs.title);
  });

  it('deletes only the member task (single and bulk)', () => {
    send(actor, 'DELETE', `${TASK_API}/${theirs.id}`).its('status').should('eq', 403);
    send<BulkResponse>(actor, 'DELETE', `${TASK_API}/bulk`, [{ id: theirs.id }]).then((res) => {
      expect(res.body.results.map((r) => r.success)).to.deep.eq([false]);
    });
    storedTitle(theirs.id).should('eq', theirs.title);
    send(actor, 'DELETE', `${TASK_API}/${mine.id}`).its('status').should('be.oneOf', [200, 204]);
    storedTitle(mine.id).should('be.null');
  });

  it('finds only the member task in the global search', () => {
    // Both titles share the word; the search's raw-SQL scope reads the join table.
    send<SearchResponse>(actor, 'GET', `/api/search?q=${encodeURIComponent('task')}&entityTypes=sx_task&pageSize=100`).then((res) => {
      expect(res.status).to.eq(200);
      const ids = res.body.results.filter((r) => r.entity_type === 'sx_task').map((r) => r.id);
      expect(ids).to.include(mine.id);
      expect(ids).not.to.include(theirs.id);
    });
  });

  it('applies the same assignees on the proxy view sx_open_task', () => {
    listIds(actor, OPEN_TASK_API).then((ids) => {
      expect(ids).to.include(mine.id);
      expect(ids).not.to.include(theirs.id);
    });
    send(actor, 'GET', `${OPEN_TASK_API}/${mine.id}`).its('status').should('eq', 200);
    send(actor, 'GET', `${OPEN_TASK_API}/${theirs.id}`).its('status').should('eq', 403);
  });

  it('loses the task once the actor is taken out of its assignees', () => {
    cy.task('security:updateRow', { model: 'sx_task', id: mine.id, data: { assignees: { set: [{ id: adminId }] } } });
    listIds(actor, TASK_API).then((ids) => expect(ids).not.to.include(mine.id));
    send(actor, 'GET', `${TASK_API}/${mine.id}`).its('status').should('eq', 403);
  });
});

describe('the top page lists the tasks the user is a member of (Issue #1521)', () => {
  it('shows a task in "Assigned to you" through assignees, and not a task the user is not on', () => {
    let memberTitle = '';
    let otherTitle = '';
    seedWorld();
    cy.then(() =>
      teamMember().then((a) => {
        // Neither task names the administrator in assignee_id; only the first has them among its assignees.
        memberTitle = uniq('home member task');
        otherTitle = uniq('home other task');
        newTask(memberTitle, [adminId]);
        newTask(otherTitle, [a.userId]);
      }),
    );
    Cypress.session.clearAllSavedSessions();
    cy.clearCookies();
    cy.visit('/en/');
    cy.login(TEST_CREDENTIALS.email, TEST_CREDENTIALS.password);
    cy.visit('/en/');
    cy.get('section[aria-label="Assigned to you"]', { timeout: 15000 }).within(() => {
      cy.then(() => cy.contains(memberTitle).should('be.visible'));
      cy.then(() => cy.contains(otherTitle).should('not.exist'));
    });
  });
});
