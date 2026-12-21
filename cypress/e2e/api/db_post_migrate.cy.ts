// Handwritten test spec — not auto-generated.
// The step after the migrations of every deploy (Issues #1551 and #1552): scripts/db-create.sh, scripts/db-post-migrate.ts
// and scripts/app-role.ts against PostgreSQL, each in a scratch database (cypress/support/db-post-migrate.ts).
import type { AppRoleResult, DbCreateResult, PostMigrateFailures } from '../../support/db-post-migrate';

const TIMEOUT = { timeout: 180_000 };

describe('database step after the migrations', () => {
  it('protects an empty database on its first deploy, and a second deploy finds nothing to do', () => {
    cy.task<DbCreateResult>('db:runDbCreateOnEmptyDatabase', null, TIMEOUT).then((result) => {
      expect(result.first.status, result.first.output).to.equal(0);
      expect(result.first.output).to.contain('audit_log: append-only now');
      expect(result.second.status, result.second.output).to.equal(0);
      expect(result.second.output).to.contain('audit_log: append-only, nothing to do');
      expect(result.second.output).to.contain('has every privilege it needs, nothing to do');
      expect(result.problems).to.deep.equal([]);
      expect(result.missingIndexes).to.deep.equal([]);
      expect(result.appCanSignIn).to.equal(true);
      expect(result.passwordShown).to.equal(false);
    });
  });

  it('fails when audit_log is missing or the owner may not create the role, and honours the opt-out', () => {
    cy.task<PostMigrateFailures>('db:runDbPostMigrateFailures', null, TIMEOUT).then((result) => {
      expect(result.noTable.status).to.equal(1);
      expect(result.noTable.output).to.contain('the audit_log table does not exist');
      expect(result.optOut.status, result.optOut.output).to.equal(0);
      expect(result.optOut.output).to.contain('AUDIT_LOG_AUTO_APPLY=false');
      // ... but not for an application that connects as the role the step then could not prepare.
      expect(result.optOutInUse.status).to.equal(1);
      expect(result.stillUnprotected).to.include('audit_log is not partitioned');
      expect(result.lockedOut.status).to.equal(1);
      expect(result.lockedOut.output).to.contain('the owner may not create the role');
      // The protection of audit_log does not depend on the role.
      expect(result.lockedOut.output).to.contain('audit_log: append-only now');
      // An owner that is no superuser prepares the role first and sets its password once it is known.
      const [prepared, signedIn] = result.plainOwner;
      expect(prepared.status, prepared.output).to.equal(0);
      expect(prepared.output).to.contain('without a password');
      expect(signedIn.status, signedIn.output).to.equal(0);
      expect(signedIn.output).to.contain('signed in as');
    });
  });

  it('prepares the application role, repairs only what is missing and never changes a password by itself', () => {
    cy.task<AppRoleResult>('db:runAppRole', null, TIMEOUT).then((result) => {
      expect(result.created.join('\n')).to.contain('created app_role_app').and.to.contain('signed in as');
      expect(result.secondRun).to.have.length(2);
      expect(result.secondRun[0]).to.contain('nothing to do');
      expect(result.repaired.filter((line) => line.includes('granted'))).to.have.length(1);
      expect(result.repaired[0]).to.contain('INSERT on public."user"');
      expect(result.laterTable.canRead).to.equal(true);
      expect(result.laterTable.log[0]).to.contain('nothing to do');
      expect(result.broadGrant.before).to.include.members(['UPDATE on audit_log', 'DELETE on audit_log_digest', 'TRUNCATE on a partition']);
      expect(result.broadGrant.after).to.deep.equal([]);
      expect(result.refusedPassword).to.contain('The password was not changed');
      expect(result.passwordKept).to.equal(true);
      expect(result.passwordlessRole.first.join('\n')).to.contain('without a password');
      expect(result.passwordlessRole.second.join('\n')).to.contain('set the password of');
      expect(result.passwordlessRole.canSignIn).to.equal(true);
      expect(result.unfitRole.error).to.contain('It was not changed');
      expect(result.unfitRole.stillMember).to.equal(true);
      expect(result.prismaMigrationsAccess).to.equal(false);
    });
  });
});
