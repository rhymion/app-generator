// Handwritten supplemental spec — NOT auto-generated, NOT overwritten by generate-code.
// Tests: /en/ — the signed-in top page (Issue #1517, docs/knowledge/home-page.md).
import { TEST_CREDENTIALS } from '../support/test-credentials';

const ORG_NAME = 'Home Page Org';

/**
 * Opens a section's display settings; call it inside the section. The button is in the server's HTML, and a click
 * before hydration is lost, so wait until React has attached its handlers (it marks the node with a `__reactProps$` key).
 */
function openDisplaySettings() {
  cy.contains('button', 'Display settings').should(($button) => {
    expect(Object.keys($button[0]).some((key) => key.startsWith('__reactProps$')), 'hydrated').to.eq(true);
  });
  cy.contains('button', 'Display settings').click();
}

describe('Top page', () => {
  beforeEach(() => {
    cy.task('db:reset');
    cy.task('db:seed');
    cy.task('db:grantAllPermissions');
    // Created by the test user, so it is one of their recent records.
    cy.task('db:createOrganizationWithName', { name: ORG_NAME });
    Cypress.session.clearAllSavedSessions();
    cy.clearCookies();
    cy.clearLocalStorage();
    cy.visit('/en/');
    cy.window().then((win) => { win.sessionStorage.clear(); });
    cy.login(TEST_CREDENTIALS.email, TEST_CREDENTIALS.password);
  });

  it('1.1 greets the user and shows their roles as links', () => {
    cy.visit('/en/');
    cy.contains('h2', 'Welcome,').should('be.visible');
    cy.get('main section[aria-label="Your roles and organizations"]').within(() => {
      // db:grantAllPermissions gives the test user a role; the seed user belongs to no organization.
      cy.get('a[href^="/role/view/"]').should('have.length.at.least', 1);
      cy.contains('You belong to no organization.').should('be.visible');
    });
  });

  it('1.2 lists the records the user created recently, with the list page columns and a link to the record', () => {
    cy.visit('/en/');
    cy.get('main section[aria-label="Created or updated by you recently"]', { timeout: 15000 }).within(() => {
      cy.contains('h4', 'Organization').should('be.visible');
      cy.contains(ORG_NAME).should('be.visible');
      cy.contains('Last 14 days').should('be.visible');
      // Display only: no create button, no delete selection.
      cy.get('[aria-label^="Create New"]').should('not.exist');
      cy.get('input[type="checkbox"]').should('not.exist');
    });
  });

  it('1.3 saves the user\'s own period, keeps it after a reload, and resets it', () => {
    cy.visit('/en/');
    cy.get('main section[aria-label="Created or updated by you recently"]').within(() => {
      openDisplaySettings();
      cy.contains('label', 'Period').parent().find('input').click();
    });
    cy.contains('[role="option"]', '30 days').click();
    cy.get('main section[aria-label="Created or updated by you recently"]').within(() => {
      cy.contains('button', 'Save').click();
      cy.contains('Last 30 days', { timeout: 10000 }).should('be.visible');
    });
    cy.reload();
    cy.get('main section[aria-label="Created or updated by you recently"]').within(() => {
      cy.contains('Last 30 days').should('be.visible');
      openDisplaySettings();
      cy.contains('button', 'Reset to default').click();
      cy.contains('Last 14 days', { timeout: 10000 }).should('be.visible');
    });
  });

  it('1.4 does not show the user\'s sections without a session', () => {
    cy.clearCookies();
    cy.visit('/en/');
    cy.get('main section[aria-label="Your roles and organizations"]').should('not.exist');
  });
});
