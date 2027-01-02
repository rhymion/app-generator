// Hand-written -- not part of the generated entity test set.
// The route is not an entity operation, so it has no cell in code_generator/security_matrix.yaml: it takes no
// parameter, and its two denials are a caller without a mobile token (401) and records left out of the answer.
import { TEST_API_KEY, TEST_CREDENTIALS } from '../../support/test-credentials';
import { seedRow, updateRow } from '../../support/security_helpers';

const HOME_URL = '/api/mobile/home';

type Entity = { entity: string; rows: { id: string }[]; total: number; hidden: number };
type Section = { type: string; days?: number | null; profile?: { roles: { name: string }[]; organizations: unknown[] }; entities?: Entity[] };
type Home = { name: string; sections: Section[] };

function readHome(email: string): Cypress.Chainable<Home> {
  return cy
    .request('POST', '/api/mobile/auth/token', { email, password: TEST_CREDENTIALS.password })
    .then((login) => cy.request({ url: HOME_URL, headers: { Authorization: `Bearer ${login.body.access_token}` } }))
    .then((res) => {
      expect(res.status).to.eq(200);
      return res.body as Home;
    });
}

function userId(email: string): Cypress.Chainable<string> {
  return cy.task<{ id: string }[]>('security:snapshot', { model: 'user', where: { email } }).then((rows) => rows[0].id);
}

const recentOf = (home: Home) => home.sections.find((s) => s.type === 'recent')!;

describe('API: Mobile home sections', () => {
  beforeEach(() => {
    cy.task('db:reset');
    cy.task('db:seed');
    cy.task('db:grantAllPermissions');
  });

  it('rejects a request without a mobile access token, an API key included', () => {
    // The sections are cached per user; a restricted API key has fewer permissions than its user.
    for (const headers of [{}, { 'X-API-Key': TEST_API_KEY }, { Authorization: `Bearer ${TEST_API_KEY}` }] as Record<string, string>[]) {
      cy.request({ url: HOME_URL, headers, failOnStatusCode: false }).its('status').should('eq', 401);
    }
  });

  it('returns the profile and the recent records of the caller', () => {
    cy.task('db:createOrganizationWithName', { name: 'Mobile Home Org' });
    readHome(TEST_CREDENTIALS.email).then((home) => {
      expect(home.sections[0].type).to.eq('profile');
      expect(home.sections[0].profile!.roles).to.have.length.at.least(1);
      const organizations = recentOf(home).entities!.find((e) => e.entity === 'organization')!;
      expect(organizations.total).to.eq(1);
      expect(organizations.rows[0]).to.have.property('name', 'Mobile Home Org');
      expect(recentOf(home).days).to.eq(14);
    });
  });

  it('leaves out records of other users and of entities the caller cannot read', () => {
    cy.task<string>('db:createSessionUserWithPermission', { entityName: 'role', flags: { read: true }, label: 'mobilehome' }).then((email) => {
      userId(email).then((id) => {
        const audit = { creator_id: id, updater_id: id };
        // Both are the caller's own recent records; only `role` is readable. The caller's role itself was
        // created by the administrator, so it is readable but not theirs.
        seedRow<{ id: string }>('role', { name: 'Own role', ...audit }).then((own) => {
          seedRow('organization', { name: 'Unreadable org', ...audit });
          readHome(email).then((home) => {
            const entities = recentOf(home).entities!;
            expect(entities.map((e) => e.entity)).to.deep.eq(['role']);
            expect(entities[0].rows.map((row) => row.id)).to.deep.eq([own.id]);
            expect(JSON.stringify(home)).to.not.contain('Unreadable org');
          });
        });
      });
    });
  });

  it('applies the display settings the user saved', () => {
    userId(TEST_CREDENTIALS.email).then((id) => {
      updateRow('user', id, { home_preferences: { recent: { limit: 20, days: 30 } } });
      readHome(TEST_CREDENTIALS.email).then((home) => expect(recentOf(home).days).to.eq(30));
    });
  });
});
