// Hand-written -- not part of the generated entity test set.
// Changes to a user are recorded in audit_log: invalidation as `user:invalidate`, a save of the
// settings as `setting:update`. A refused request records neither.
import { TEST_API_KEY } from '../../support/test-credentials';

type AuditRow = { action: string; actor_user_id: string | null; target_table: string | null; target_id: string | null; metadata?: unknown };

// The trailing 24-char cuid2 of the key is the user's own id.
function userIdFromApiKey(apiKey: string): string {
  const match = apiKey.match(/([a-z0-9]{24})$/);
  if (!match) throw new Error('Could not extract the user id from the API key');
  return match[1];
}

function auditRows(action: string): Cypress.Chainable<AuditRow[]> {
  return cy
    .request({ url: '/api/audit_log', headers: { 'X-API-Key': TEST_API_KEY } })
    .then((res) => (res.body.rows as AuditRow[]).filter((row) => row.action === action));
}

function apiUser(entityName: string, flags: Record<string, boolean>, label: string) {
  return cy.task<string>('db:createApiUserWithPermission', { entityName, flags, label });
}

describe('API: audit events of user changes', () => {
  beforeEach(() => {
    cy.task('db:reset');
    cy.task('db:seed');
    cy.task('db:grantAllPermissions');
  });

  it('records an invalidation with the acting user and the invalidated user', () => {
    cy.task<{ id: string }[]>('db:populateUser', 1).then(([target]) => {
      apiUser('user', { read: true, delete: true }, 'invalidate').then((key) => {
        cy.request({ method: 'POST', url: `/api/user/${target.id}/actions/invalidate`, headers: { 'X-API-Key': key } })
          .its('status')
          .should('eq', 200);
        auditRows('user:invalidate').then((rows) => {
          expect(rows).to.have.length(1);
          expect(rows[0].actor_user_id).to.eq(userIdFromApiKey(key));
          expect(rows[0].target_table).to.eq('user');
          expect(rows[0].target_id).to.eq(target.id);
          expect(rows[0].metadata ?? null).to.eq(null);
        });
      });
    });
  });

  it('records nothing when the invalidation is refused', () => {
    cy.task<{ id: string }[]>('db:populateUser', 1).then(([target]) => {
      apiUser('user', { read: true, update: true }, 'nodelete').then((key) => {
        cy.request({
          method: 'POST',
          url: `/api/user/${target.id}/actions/invalidate`,
          headers: { 'X-API-Key': key },
          failOnStatusCode: false,
        })
          .its('status')
          .should('eq', 403);
        auditRows('user:invalidate').should('have.length', 0);
      });
    });
  });

  it('records a save of the settings, and none for a refused one', () => {
    apiUser('setting', { read: true, update: true }, 'settings').then((key) => {
      const id = userIdFromApiKey(key);
      const url = `/api/setting/${id}`;
      const headers = { 'X-API-Key': key };
      cy.request({ url, headers }).then((current) => {
        // Changing the email address without the current password is refused.
        cy.request({ method: 'PUT', url, headers, body: { name: 'Renamed', email: 'other-address@example.com' }, failOnStatusCode: false })
          .its('status')
          .should('be.gte', 400);
        auditRows('setting:update').should('have.length', 0);

        cy.request({ method: 'PUT', url, headers, body: { name: 'Renamed', email: current.body.email } })
          .its('status')
          .should('eq', 200);
        auditRows('setting:update').then((rows) => {
          expect(rows).to.have.length(1);
          expect(rows[0].actor_user_id).to.eq(id);
          expect(rows[0].target_table).to.eq('user');
          expect(rows[0].target_id).to.eq(id);
          expect(rows[0].metadata ?? null).to.eq(null);
        });
      });
    });
  });
});
