import { Prisma } from '@/app/generated/prisma/client';
import { isWriteOperation, noteEntityWrite } from '@/lib/_entity_read_cache';

/**
 * Marks every model a Prisma write touches, before and after the write, so the opt-in entity
 * read cache (lib/_entity_read_cache.ts, `x-cache`) stops serving entries that read it. Applied
 * to every client in lib/prisma.ts, so it sees writes from the generated services, the approval
 * and ledger hooks and hand-written code alike. Raw SQL writes are not seen; the raw-SQL policy
 * (docs/knowledge/raw-sql-policy.md) allows none on entity tables.
 */
export const entityReadCacheInvalidationExtension = Prisma.defineExtension({
  name: 'entity-read-cache-invalidation',
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        if (!isWriteOperation(operation)) return query(args);
        noteEntityWrite(model);
        try {
          return await query(args);
        } finally {
          noteEntityWrite(model);
        }
      },
    },
  },
});
