import { TEST_CREDENTIALS, TEST_API_KEY } from '../../support/test-credentials';

const headers = { 'X-API-Key': TEST_API_KEY };

// lc_edit_child: own editable pages, one-to-many, nullable link to the parent,
// plus a second FK (rel_par_id) to the parent's own model. The parent declares
// the child's label as [name, rel_par.name], so the label shows the child's name
// followed by the parent's name only when the second FK is fetched with the
// parent. lc_edit_sibling is a second list child of the same parent with its own
// FK to the same model.
//
// From the parent screen the user can add an existing child to the list and take
// one out of it (an association change). Creating, editing or deleting the child
// record itself is not done from the parent screen.
describe('editable list child with a nullable link', () => {
  let parentId: string;
  let childId: string;

  beforeEach(() => {
    cy.task('db:reset');
    cy.task('db:seed');
    cy.task('db:grantAllPermissions');
    Cypress.session.clearAllSavedSessions();
    cy.clearCookies();
    cy.visit('/en/');
    cy.login(TEST_CREDENTIALS.email, TEST_CREDENTIALS.password);
    cy.request({
      method: 'POST', url: '/api/lc_edit_parent', headers,
      body: { name: 'Edit Parent', kids_ids: [], sibs: [{ name: 'Sib A', related_id: null }] },
    }).its('body.id').then((id) => {
      parentId = id;
      cy.request({
        method: 'POST', url: '/api/lc_edit_child', headers,
        body: { name: 'Edit Kid', lc_edit_parent_id: id, rel_par_id: id },
      }).its('body.id').then((kid) => { childId = kid; });
    });
  });

  it('shows the child with the label built from its own FK to the parent model, and the sibling', () => {
    cy.visit(`/en/lc_edit_parent/view/${parentId}`);
    cy.contains('Edit Kid Edit Parent').should('be.visible');
    cy.contains('Sib A').should('be.visible');
    // The edit form shows the same label (Issue #1619).
    cy.visit(`/en/lc_edit_parent/edit/${parentId}`);
    cy.contains('li', 'Edit Kid Edit Parent').should('be.visible');
    cy.contains('Sib A').should('be.visible');
  });

  it('opens the child on its own page', () => {
    cy.visit(`/en/lc_edit_child/view/${childId}`);
    cy.url().should('include', `/lc_edit_child/view/${childId}`);
    cy.checkField('Name', 'Edit Kid');
  });

  it('takes the child out of the list and adds it back; the child record stays', () => {
    cy.visit(`/en/lc_edit_parent/edit/${parentId}`);
    cy.contains('li', 'Edit Kid').find('button[aria-label="delete"]').click();
    cy.contains('li', 'Edit Kid').should('not.exist');
    cy.clickButton('Save');
    cy.url().should('not.include', '/lc_edit_parent/edit');

    cy.visit(`/en/lc_edit_parent/view/${parentId}`);
    cy.contains('Edit Kid').should('not.exist');
    // The child record itself is still there, on its own page and through the API.
    cy.visit(`/en/lc_edit_child/view/${childId}`);
    cy.checkField('Name', 'Edit Kid');
    cy.request({ url: `/api/lc_edit_child/${childId}`, headers }).then((res) => {
      expect(res.status).to.eq(200);
      expect(res.body.name).to.eq('Edit Kid');
      expect(res.body.lc_edit_parent_id).to.eq(null);
    });

    // Add it back from the parent screen.
    cy.visit(`/en/lc_edit_parent/edit/${parentId}`);
    cy.clickButton('Add Kids');
    cy.get('div[role="dialog"]').find('input').type('Edit Kid');
    cy.get('.MuiAutocomplete-popper li').contains('Edit Kid').click();
    cy.get('div[role="dialog"]').find('button').contains('Add').click();
    cy.clickButton('Save');
    cy.url().should('not.include', '/lc_edit_parent/edit');
    cy.visit(`/en/lc_edit_parent/view/${parentId}`);
    cy.contains('Edit Kid Edit Parent').should('be.visible');
  });

  // A one-to-many child belongs to at most one parent: a child that already has a
  // parent is not offered to another parent and is never moved by one. A child
  // without a parent can still be added.
  describe('a child that already belongs to another parent', () => {
    let otherId: string;
    let freeId: string;

    const stillBelongsToFirstParent = () =>
      cy.request({ url: `/api/lc_edit_child/${childId}`, headers }).then((res) => {
        expect(res.body.lc_edit_parent_id).to.eq(parentId);
      });

    beforeEach(() => {
      cy.request({ method: 'POST', url: '/api/lc_edit_parent', headers, body: { name: 'Other Parent', kids_ids: [], sibs: [] } })
        .its('body.id').then((id) => { otherId = id; });
      cy.then(() => cy.request({
        method: 'POST', url: '/api/lc_edit_child', headers,
        body: { name: 'Free Kid', lc_edit_parent_id: null, rel_par_id: parentId },
      })).its('body.id').then((id) => { freeId = id; });
    });

    it('is not offered in the picker, while a child without a parent is', () => {
      cy.visit(`/en/lc_edit_parent/edit/${otherId}`);
      cy.clickButton('Add Kids');
      cy.get('div[role="dialog"]').find('input').type('Edit Kid');
      cy.get('.MuiAutocomplete-popper').should('be.visible');
      cy.get('.MuiAutocomplete-popper').should('not.contain', 'Edit Kid');
      cy.get('div[role="dialog"]').find('input').clear().type('Free Kid');
      // A candidate carries the declared label too: its name and its second FK's name.
      cy.get('.MuiAutocomplete-popper li').contains('Free Kid Edit Parent').should('be.visible');
    });

    it('is rejected by the REST route on update and on create, and stays with its parent', () => {
      cy.request({
        method: 'PUT', url: `/api/lc_edit_parent/${otherId}`, headers, failOnStatusCode: false,
        body: { name: 'Other Parent', kids_ids: [childId], sibs: [] },
      }).its('status').should('be.within', 400, 499);
      stillBelongsToFirstParent();
      cy.request({
        method: 'POST', url: '/api/lc_edit_parent', headers, failOnStatusCode: false,
        body: { name: 'Third Parent', kids_ids: [childId], sibs: [] },
      }).its('status').should('be.within', 400, 499);
      stillBelongsToFirstParent();
    });

    // Adds Free Kid through the picker, then swaps the id in the `kid[]` field of the
    // Server Action request for `sentId`, the way a client that bypasses the picker would.
    const saveSending = (sentId: string) => {
      cy.intercept('POST', `**/lc_edit_parent/edit/${'*'}`, (req) => {
        if (!req.headers['next-action']) return;
        const body = typeof req.body === 'string' ? req.body : new TextDecoder().decode(req.body as ArrayBuffer);
        // The picker's search calls reach the same URL; only the save carries `kid[]`.
        if (!/name="[^"]*kid\[\]"/.test(body)) return;
        req.alias = 'save';
        req.body = body.split(`"id":"${freeId}"`).join(`"id":"${sentId}"`);
      });
      cy.visit(`/en/lc_edit_parent/edit/${otherId}`);
      cy.clickButton('Add Kids');
      cy.get('div[role="dialog"]').find('input').type('Free Kid');
      cy.get('.MuiAutocomplete-popper li').contains('Free Kid').click();
      cy.get('div[role="dialog"]').find('button').contains('Add').click();
      cy.clickButton('Save');
      cy.wait('@save').then((i) => {
        expect(String(i.request.body)).to.include(`"id":"${sentId}"`);
      });
    };

    it('control: the server action attaches a child without a parent', () => {
      saveSending(freeId);
      cy.url().should('not.include', `/lc_edit_parent/edit/${otherId}`);
      cy.request({ url: `/api/lc_edit_child/${freeId}`, headers }).its('body.lc_edit_parent_id').should('eq', otherId);
    });

    it('is rejected by the server action behind the parent screen, and stays with its parent', () => {
      saveSending(childId);
      cy.url().should('include', `/lc_edit_parent/edit/${otherId}`);
      stillBelongsToFirstParent();
      cy.request({ url: `/api/lc_edit_child/${freeId}`, headers }).its('body.lc_edit_parent_id').should('eq', null);
    });

    it('lets a child without a parent be added over the REST route', () => {
      cy.request({
        method: 'PUT', url: `/api/lc_edit_parent/${otherId}`, headers,
        body: { name: 'Other Parent', kids_ids: [freeId], sibs: [] },
      }).its('status').should('eq', 200);
      cy.request({ url: `/api/lc_edit_child/${freeId}`, headers }).its('body.lc_edit_parent_id').should('eq', otherId);
      stillBelongsToFirstParent();
    });

    it('keeps the children a parent already has when it is saved again', () => {
      cy.request({
        method: 'PUT', url: `/api/lc_edit_parent/${parentId}`, headers,
        body: { name: 'Edit Parent', kids_ids: [childId], sibs: [] },
      }).its('status').should('eq', 200);
      stillBelongsToFirstParent();
    });
  });
});
