// Reports whether audit_log is append-only in the database in DIRECT_URL / DATABASE_URL. Read-only.
// For an operator (`npx tsx scripts/check-audit-log-sql.ts`); a deploy checks and repairs by itself
// (scripts/db-post-migrate.ts). Exit status: 0 protected, 3 not protected (one line per problem on
// stdout), anything else could not check. See docs/knowledge/audit-log-append-only.md.
import path from 'node:path';
import { loadEnvConfig } from '@next/env';
loadEnvConfig(path.resolve(process.cwd()), process.env.NODE_ENV !== 'production');
import { auditLogProtectionProblems } from '../lib/audit-log-integrity/status';
import { pinSslModeVerifyFull } from '../lib/db-url';

async function main(): Promise<number> {
  const rawConnectionString = process.env.DIRECT_URL || process.env.DATABASE_URL;
  if (!rawConnectionString) throw new Error('DIRECT_URL or DATABASE_URL is required.');
  const problems = await auditLogProtectionProblems(pinSslModeVerifyFull(rawConnectionString));
  problems.forEach((problem) => console.log(problem));
  return problems.length > 0 ? 3 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  });
