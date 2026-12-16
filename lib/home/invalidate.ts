// Drop the top page's cached sections that a committed write made stale (Issue #1517).
//
// The generated services call this through afterCommit() with the tags of the written model
// (generators.home_tags_for_write); the approval actions with the tags of the approval
// (homeTagsForApproval in lib/approval_request/actions_internal.ts). See
// docs/knowledge/home-page.md "Cache invalidation" for the tags.
import { revalidateTag } from 'next/cache';
import { logger } from '@/lib/logger';

/**
 * Expire every cache entry tagged with one of `tags` at once, so the user who just wrote sees
 * the result on the next visit instead of a stale copy (`{ expire: 0 }`, not the stale-while-
 * revalidate `'max'` profile).
 *
 * Outside a Next.js request (vitest, the seed, scripts) there is no cache to drop and
 * revalidateTag throws; that is ignored, and the sections' time limit bounds the staleness of
 * any copy another process holds.
 */
export async function invalidateHomeTags(tags: readonly string[]): Promise<void> {
  for (const tag of tags) {
    try {
      revalidateTag(tag, { expire: 0 });
    } catch (e) {
      logger.debug('[home] cache tag not invalidated outside a request', tag, e);
    }
  }
}
