// sx_account declares `x-cache` (Issue #1500, docs/knowledge/entity-read-cache.md): GET /api/sx_account
// reads its rows through the per-process entity read cache. Each test first fills the cache with a
// permitted actor's request, then checks that a later request is still answered as without a cache:
// the permission check runs (403), another organization's entry is never served (404 / not listed),
// an Assignee-scoped reader gets only their rows, and a write through the app invalidates the entry.
//
// A row changed with a Cypress task (seedRow / updateRow / the cross-organization scenario) is
// written by the Cypress process, which the server never sees: such writes happen before the first
// read of each test (the reset in beforeEach clears the caches), except where a test uses one on
// purpose to show that an entry is served from the cache.
import { TEST_API_KEY } from '../../support/test-credentials';
import {
  expectDeniedFor,
  seedActorFromOtherOrganization,
  seedActorWithoutRole,
  seedScopedActor,
  updateRow,
} from '../../support/security_helpers';

type Account = { id: string; name: string; organization_id: string };
type ListResponse = { rows: { id: string; name: string }[]; total: number };

const LIST_URL = '/api/sx_account?pageSize=100';

function listAs(apiKey: string): Cypress.Chainable<ListResponse> {
  return cy
    .request<ListResponse>({ method: 'GET', url: LIST_URL, headers: { 'X-API-Key': apiKey } })
    .then((res) => {
      expect(res.status).to.eq(200);
      return res.body;
    });
}

function idsOf(list: ListResponse): string[] {
  return list.rows.map((row) => row.id);
}

describe('x-cache on sx_account: GET /api/sx_account past a warm cache entry', () => {
  beforeEach(() => {
    // db:reset also calls /api/test-utils/reset-caches, which clears the entity read caches.
    cy.task('db:reset');
    cy.task('db:seed');
    cy.task('db:grantAllPermissions');
    Cypress.session.clearAllSavedSessions();
  });

  it('serves the list from the cache, and a write through the app invalidates it', () => {
    cy.task<Account[]>('db:populateSxAccount', 2).then(([kept, deleted]) => {
      listAs(TEST_API_KEY).then((list) => expect(idsOf(list)).to.include.members([kept.id, deleted.id]));
      // Renamed by the Cypress process, which the server does not see: the cached list keeps the old name.
      updateRow('sx_account', kept.id, { name: 'renamed outside the app' });
      listAs(TEST_API_KEY).then((list) => {
        expect(list.rows.find((row) => row.id === kept.id)?.name, 'served from the cache').to.eq(kept.name);
      });
      // A write through the app (another row of the same model) invalidates the entry.
      cy.request({ method: 'DELETE', url: `/api/sx_account/${deleted.id}`, headers: { 'X-API-Key': TEST_API_KEY } })
        .its('status')
        .should('be.oneOf', [200, 204]);
      listAs(TEST_API_KEY).then((list) => {
        expect(idsOf(list)).not.to.include(deleted.id);
        expect(list.rows.find((row) => row.id === kept.id)?.name, 'read again after the write').to.eq('renamed outside the app');
      });
    });
  });

  it('refuses an actor without the permission (403) although the list is cached', () => {
    // security-cell: entity=sx_account operation=list case=permission_denied
    cy.task<Account[]>('db:populateSxAccount', 1).then(([account]) => {
      seedActorWithoutRole('sx_account').then((actor) => {
        listAs(TEST_API_KEY).then((list) => expect(idsOf(list)).to.include(account.id));
        listAs(TEST_API_KEY);
        expectDeniedFor({
          cell: { entity: 'sx_account', operation: 'list', case: 'permission_denied' },
          status: 403,
          actor,
          request: { method: 'GET', url: LIST_URL },
        });
      });
    });
  });

  it('never serves another organization its cached entry', () => {
    // security-cell: entity=sx_account operation=detail case=cross_org
    cy.task<Account[]>('db:populateSxAccount', 1).then(([account]) => {
      seedActorFromOtherOrganization('sx_account', account.id).then(({ actor, targetId, foreignOrganizationId }) => {
        seedScopedActor('sx account reader in the other organization', [foreignOrganizationId], [
          { entity: 'sx_account', scope: 'general', flags: { read: true } },
        ]).then((foreignReader) => {
          // The other organization's reader fills its own entry, which lists the row.
          listAs(foreignReader.apiKey).then((list) => expect(idsOf(list)).to.include(targetId));
          listAs(foreignReader.apiKey).then((list) => expect(idsOf(list)).to.include(targetId));
          // The actor's organizations differ, so its query (and key) differs: the row is not listed.
          listAs(actor.apiKey).then((list) => expect(idsOf(list)).not.to.include(targetId));
          expectDeniedFor({
            cell: { entity: 'sx_account', operation: 'detail', case: 'cross_org' },
            status: 404,
            actor,
            request: { method: 'GET', url: `/api/sx_account/${targetId}` },
          });
        });
      });
    });
  });

  it('gives an Assignee-scoped reader only their rows after a general reader filled the cache', () => {
    cy.task<Account[]>('db:populateSxAccount', 2).then(([assigned, other]) => {
      seedScopedActor('sx account assignee reader', [assigned.organization_id, other.organization_id], [
        { entity: 'sx_account', scope: 'Assignee', flags: { read: true } },
      ]).then((reader) => {
        updateRow('sx_account', assigned.id, { assignee_id: reader.userId });
        listAs(TEST_API_KEY).then((list) => expect(idsOf(list)).to.include.members([assigned.id, other.id]));
        listAs(TEST_API_KEY);
        listAs(reader.apiKey).then((list) => {
          expect(idsOf(list)).to.include(assigned.id);
          expect(idsOf(list)).not.to.include(other.id);
        });
      });
    });
  });
});
