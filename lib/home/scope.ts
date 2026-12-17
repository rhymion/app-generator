// The list scope of one entity in one section of the top page (Issue #1517).
//
// The generated `lib/<entity>/home_internal.ts` passes the result to the entity's own list
// getter, which ANDs it after the entity's read scope (organization, x-self-only,
// x-filter-values, Creator/Assignee read). So a section only ever narrows what the user could
// already list on the entity's page. The where clauses are built here from the user id the
// caller took from the session; nothing in them comes from the request.
import type { ListScope, PageResult } from '@/lib/_pagination';
import type { ModelPermissions } from '@/lib/authz';
import { findHomeSection, type HomeSectionType } from '@/lib/home/catalog';
import { approvalInboxIds, myDecisions, mySubmissionIds } from '@/lib/home/approvals';
import { ENTITY_ACCESS_SCOPES } from '@/lib/_access_scope';

export type HomeScope = {
  scope: ListScope;
  /**
   * For the approval sections: how many records the section is about before the read scope.
   * The page compares it with the list's total to say how many it cannot show.
   */
  candidateCount?: number;
};

/** One entity's list in one section, as the generated `get<Entity>HomePage` returns it. */
export type ReadableHomePage<T> = {
  readable: true;
  page: PageResult<T>;
  permissions: ModelPermissions;
  candidateCount?: number;
};
/** `readable: false`: the user has no read permission on the entity; only the count is known. */
export type HomePage<T> = ReadableHomePage<T> | { readable: false; candidateCount?: number };

export type HomeScopeOptions = {
  /** Period of `recent` / `my_decisions` in days; defaults to the section's `days`. */
  days?: number;
  now?: Date;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const NEWEST_FIRST = [{ updated_at: 'desc' }];

/**
 * `assigned`: the rows the user is assigned to, through `assignee_id` and/or the members of a
 * to-many `assignees` relation (Issue #1521), the same two ways the Assignee role reaches a row.
 * Null when the entity has neither (generation never puts such an entity in the section).
 */
function assignedWhere(entityName: string, userId: string): Record<string, unknown> | null {
  const scope = ENTITY_ACCESS_SCOPES[entityName];
  if (!scope) return null;
  const or: Record<string, unknown>[] = [];
  if (scope.has_assignee_id) or.push({ assignee_id: userId });
  if (scope.has_assignees) or.push({ assignees: { some: { id: userId } } });
  if (or.length === 0) return null;
  return or.length === 1 ? or[0] : { OR: or };
}

function approvableScope(ids: string[]): HomeScope {
  return {
    scope: { where: [{ approvable_id: { in: ids } }], orderBy: NEWEST_FIRST },
    candidateCount: ids.length,
  };
}

/**
 * The scope of `entityName` in section `sectionType` for `userId`, or null when the section
 * does not exist, is not a record section, or does not list the entity.
 */
export async function homeScopeFor(
  entityName: string,
  sectionType: string,
  userId: string,
  options: HomeScopeOptions = {},
): Promise<HomeScope | null> {
  const section = findHomeSection(sectionType);
  if (!section || section.type === 'profile' || !section.entities.includes(entityName)) return null;
  const now = options.now ?? new Date();
  const days = options.days ?? section.days ?? 0;
  const since = new Date(now.getTime() - days * DAY_MS);
  const type: Exclude<HomeSectionType, 'profile'> = section.type;
  switch (type) {
    case 'assigned': {
      const where = assignedWhere(entityName, userId);
      return where ? { scope: { where: [where], orderBy: NEWEST_FIRST } } : null;
    }
    case 'recent':
      return {
        scope: {
          where: [{ OR: [{ creator_id: userId }, { updater_id: userId }] }, { updated_at: { gte: since } }],
          orderBy: NEWEST_FIRST,
        },
      };
    case 'approval_inbox':
      return approvableScope(await approvalInboxIds(entityName, userId));
    case 'my_submissions':
      return approvableScope(await mySubmissionIds(entityName, userId));
    case 'my_decisions':
      return approvableScope([...(await myDecisions(entityName, userId, since)).keys()]);
  }
}
