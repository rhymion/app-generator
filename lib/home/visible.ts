// What a record section shows of the lists it loaded, shared by the Web top page
// (components/home/RecordSection.tsx) and the mobile route (app/api/mobile/home/route.ts).
import type { SectionEntity } from '@/lib/home/sections';

/** How many records of the section the user cannot see in the list. */
export function hiddenCount(item: SectionEntity): number {
  const { data } = item;
  const candidates = data.candidateCount ?? 0;
  if (!data.readable) return candidates;
  return Math.max(0, candidates - data.page.total);
}

/** The entities with something to show: readable records, or records the user can only be told the number of. */
export function visibleEntities(entities: SectionEntity[]): SectionEntity[] {
  return entities.filter((item) => (item.data.readable && item.data.page.total > 0) || hiddenCount(item) > 0);
}
