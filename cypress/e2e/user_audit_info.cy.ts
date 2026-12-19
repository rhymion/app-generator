// Handwritten supplemental spec — NOT auto-generated, NOT overwritten by generate-code.
// `user` and `setting` narrow their detail query with x-generate.fields; the audit timestamps must still
// be fetched, or AuditInfo renders nothing. The creator of a user row is the user itself
// (docs/knowledge/self-only-entity.md).
import { TEST_CREDENTIALS } from '../support/test-credentials';

const AUDIT_INFO = /Created: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} by .+ \| Updated: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} by .+/;

function expectAuditInfo(entity: string, screen: string) {
  cy.request('/api/auth/session').its('body.user').then((user: { id: string; name: string }) => {
    cy.visit(`/en/${entity}/${screen}/${user.id}`);
    cy.contains(AUDIT_INFO, { timeout: 15000 })
      .should('be.visible')
      .and('contain.text', `by ${user.name} | Updated:`);
  });
}

describe('Audit info on the user and setting screens', () => {
  beforeEach(() => {
    cy.task('db:reset');
    cy.task('db:seed');
    cy.task('db:grantAllPermissions');
    Cypress.session.clearAllSavedSessions();
    cy.clearCookies();
    cy.clearLocalStorage();
    cy.visit('/en/');
    cy.window().then((win) => { win.sessionStorage.clear(); });
  });

  for (const screen of ['view', 'edit']) {
    it(`shows who created and updated the record on /user/${screen}`, () => {
      cy.login(TEST_CREDENTIALS.email, TEST_CREDENTIALS.password);
      expectAuditInfo('user', screen);
    });

    // The grant scripts/seed-baseline.ts gives the Creator role; the test seed has no such role.
    it(`shows a user their own audit info on /setting/${screen}`, () => {
      cy.task<string>('db:createSessionUserWithPermission', {
        entityName: 'setting',
        flags: { read: true, update: true },
        label: 'audit_info',
      }).then((email) => {
        cy.login(email, TEST_CREDENTIALS.password);
        expectAuditInfo('setting', screen);
      });
    });
  }
});
