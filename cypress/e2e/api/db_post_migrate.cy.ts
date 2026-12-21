// Handwritten test spec — not auto-generated.
// The step after the migrations of every deploy (Issue #1551): scripts/db-create.sh and scripts/db-post-migrate.ts
// against PostgreSQL, each in a scratch database (cypress/support/db-post-migrate.ts).
import type { DbCreateResult, PostMigrateFailures } from '../../support/db-post-migrate';

const TIMEOUT = { timeout: 180_000 };

describe('database step after the migrations', () => {
  it('protects an empty database on its first deploy, and a second deploy finds nothing to do', () => {
    cy.task<DbCreateResult>('db:runDbCreateOnEmptyDatabase', null, TIMEOUT).then((result) => {
      expect(result.first.status, result.first.output).to.equal(0);
      expect(result.first.output).to.contain('audit_log: append-only now');
      expect(result.second.status, result.second.output).to.equal(0);
      expect(result.second.output).to.contain('audit_log: append-only, nothing to do');
      expect(result.problems).to.deep.equal([]);
    });
  });

  it('fails when audit_log is missing, and honours the opt-out', () => {
    cy.task<PostMigrateFailures>('db:runDbPostMigrateFailures', null, TIMEOUT).then((result) => {
      expect(result.noTable.status).to.equal(1);
      expect(result.noTable.output).to.contain('the audit_log table does not exist');
      expect(result.optOut.status, result.optOut.output).to.equal(0);
      expect(result.optOut.output).to.contain('AUDIT_LOG_AUTO_APPLY=false');
      expect(result.stillUnprotected).to.include('audit_log is not partitioned');
    });
  });
});
