// Handwritten test spec — not auto-generated.
// prisma/sql/audit_log_append_only.sql and audit_log_app_role.sql (Issue #1538) against PostgreSQL: a database whose
// audit_log is a plain table with rows of this month and of earlier months. The test databases are empty when the SQL
// runs on them, so the conversion runs in a scratch database (cypress/support/audit-log-conversion.ts).
import type { AuditLogConversionResult } from '../../support/audit-log-conversion';

describe('audit_log append-only SQL on a table that already has rows', () => {
  it('keeps every row, one partition per month, and leaves the application role no write grant on a partition', () => {
    cy.task<AuditLogConversionResult>('db:runAuditLogConversion', null, { timeout: 120_000 }).then((result) => {
      expect(result.problemsBefore).to.have.length(2);
      expect(result.problemsAfter).to.deep.equal([]);

      expect(result.contents.map((c) => c.rows)).to.deep.equal([7, 7, 7]);
      expect(new Set(result.contents.map((c) => c.md5)).size).to.equal(1);
      expect(result.defaultRows).to.equal(0);
      // 2025-11, 2026-01, 2026-02 and the current month hold rows; next month and the default do not.
      expect(result.rowsByPartition).to.include({ audit_log_2025_11: 2, audit_log_2026_01: 1, audit_log_2026_02: 1 });
      expect(Object.values(result.rowsByPartition)).to.have.length(4);
      expect(result.partitionCount).to.equal(6);

      expect(result.partitionWriteGrants).to.deep.equal([]);
      expect(result.partitionWriteGrantsAfterRegrant).to.deep.equal([]);
      expect(result.updateError).to.contain('append-only');
    });
  });
});
