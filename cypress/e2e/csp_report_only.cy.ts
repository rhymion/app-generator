// Handwritten supplemental spec — NOT auto-generated, NOT overwritten by generate-code.
// Tests: the Content Security Policy sent by proxy.ts (per-request nonce) and the violation report
// route. The test server is a production server that is not on Vercel, so the policy is enforced.
import { TEST_CREDENTIALS } from '../support/test-credentials';

const CSP = 'content-security-policy';
const REPORT_ONLY = 'content-security-policy-report-only';

function nonceOf(policy: string): string {
  const match = /script-src [^;]*'nonce-([A-Za-z0-9+/=]+)'/.exec(policy);
  expect(match, 'script-src carries a nonce').to.not.equal(null);
  return match![1];
}

describe('Content Security Policy', () => {
  beforeEach(() => {
    cy.task('db:reset');
    cy.task('db:seed');
    Cypress.session.clearAllSavedSessions();
    cy.clearCookies();
  });

  it('enforces one policy with a fresh nonce on a public page', () => {
    cy.request('/en/login').then((first) => {
      // A string, not an array: the policy replaces the header next.config.ts sets under the same name.
      expect(first.headers[CSP]).to.be.a('string');
      const policy = String(first.headers[CSP]);
      const nonce = nonceOf(policy);
      expect(policy).to.contain(`style-src 'self' 'nonce-${nonce}'`);
      expect(policy).to.contain('report-uri /api/security/csp-report');
      expect(policy).to.contain("frame-ancestors 'none'");
      expect(first.headers).to.not.have.property(REPORT_ONLY);
      expect(first.headers['x-frame-options']).to.equal('DENY');
      // The browser blocks an inline script without the nonce, so every one must carry it.
      const inlineScripts = (String(first.body).match(/<script\b[^>]*>/gi) ?? []).filter((tag) => !/\ssrc=/.test(tag));
      expect(inlineScripts, 'inline scripts').to.have.length.greaterThan(0);
      for (const tag of inlineScripts) expect(tag).to.contain(`nonce="${nonce}"`);

      cy.request('/en/login').then((second) => {
        expect(nonceOf(String(second.headers[CSP]))).to.not.equal(nonce);
      });
    });
  });

  it('enforces the policy on a signed-in page', () => {
    cy.login(TEST_CREDENTIALS.email, TEST_CREDENTIALS.password);
    cy.request('/en/').then((res) => {
      expect(nonceOf(String(res.headers[CSP]))).to.have.length.greaterThan(10);
      expect(res.headers['cache-control']).to.equal('no-store');
      expect(res.headers[CSP]).to.contain("frame-ancestors 'none'");
      expect(res.headers).to.not.have.property(REPORT_ONLY);
    });
  });

  it('stamps the DataGrid inline <style> on a list page with the document nonce (#1382)', () => {
    // MUI X DataGrid renders nothing on the server (GridRoot returns null during SSR); its
    // CSS-variables <style> is inserted in the browser and is checked against the policy of the
    // first document load. Without the nonce the browser blocks it (`style-src-elem` / `inline`).
    // Cypress strips CSP headers from pages it visits, so a securitypolicyviolation listener
    // never fires here; compare the grid's nonce with the one Next.js stamped on its own scripts
    // from the same response instead.
    cy.task('db:grantAllPermissions');
    cy.login(TEST_CREDENTIALS.email, TEST_CREDENTIALS.password);
    cy.visit('/en/user');
    cy.get('.MuiDataGrid-root').should('be.visible');
    cy.document().then((doc) => {
      // The `nonce` property keeps the value even where the browser hides the attribute.
      const documentNonce = doc.querySelector<HTMLScriptElement>('script[nonce]')?.nonce ?? '';
      expect(documentNonce, 'Next.js stamped its scripts with the request nonce').to.have.length.greaterThan(10);
      const gridStyles = Array.from(doc.querySelectorAll<HTMLStyleElement>('style[href^="/MuiDataGridVariables"]'));
      expect(gridStyles, 'DataGrid <style> rendered').to.have.length.greaterThan(0);
      for (const style of gridStyles) {
        expect(style.nonce, 'DataGrid <style> carries the document nonce').to.equal(documentNonce);
      }
    });
  });

  describe('POST /api/security/csp-report', () => {
    const url = '/api/security/csp-report';

    it('accepts a report-uri body without a session', () => {
      cy.request({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/csp-report' },
        body: JSON.stringify({
          'csp-report': { 'document-uri': 'http://localhost/en/login?x=1', 'violated-directive': 'img-src', 'blocked-uri': 'inline' },
        }),
      })
        .its('status')
        .should('equal', 204);
    });

    it('accepts a Reporting API body', () => {
      cy.request({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/reports+json' },
        body: JSON.stringify([
          { type: 'csp-violation', body: { documentURL: 'http://localhost/en/login', effectiveDirective: 'img-src', blockedURL: 'inline' } },
        ]),
      })
        .its('status')
        .should('equal', 204);
    });

    it('rejects a body that is not JSON', () => {
      cy.request({ method: 'POST', url, body: 'not json', headers: { 'content-type': 'text/plain' }, failOnStatusCode: false })
        .its('status')
        .should('equal', 400);
    });
  });
});
