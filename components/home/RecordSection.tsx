// A record section of the top page (Issue #1517): one list per entity, with the entity's
// list-page columns (the generated components/<entity>/HomeList.tsx). An entity with nothing to
// show is left out. Records the section is about but the user cannot read are only counted.
import { getTranslations } from 'next-intl/server';
import AppAlert from '@/components/ui/AppAlert';
import AppStack from '@/components/ui/AppStack';
import AppText from '@/components/ui/AppText';
import type { HomeListRenderer } from '@/components/home/lists';
import type { SectionEntity } from '@/lib/home/sections';

function toCamel(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** How many records of the section the user cannot see in the list. */
export function hiddenCount(item: SectionEntity): number {
  const { data } = item;
  const candidates = data.candidateCount ?? 0;
  if (!data.readable) return candidates;
  return Math.max(0, candidates - data.page.total);
}

export default async function RecordSection({
  section,
  entities,
  lists,
}: {
  section: string;
  entities: SectionEntity[];
  lists: Record<string, HomeListRenderer>;
}) {
  const [t, te] = await Promise.all([getTranslations('Home'), getTranslations('EntityLabel')]);
  const shown = entities.filter((item) => (item.data.readable && item.data.page.total > 0) || hiddenCount(item) > 0);
  if (shown.length === 0) return <AppText variant="body2">{t('empty')}</AppText>;
  return (
    <AppStack spacing={2}>
      {shown.map((item) => {
        const Render = lists[item.entity];
        const label = te(toCamel(item.entity));
        const hidden = hiddenCount(item);
        return (
          <div key={item.entity}>
            <AppText variant="subtitle1" component="h4" mb={1}>{label}</AppText>
            {item.data.readable && item.data.page.total > 0 && Render && <Render section={section} data={item.data} />}
            {hidden > 0 && (
              <AppAlert severity="info">{t('hiddenRecords', { count: hidden, entity: label })}</AppAlert>
            )}
          </div>
        );
      })}
    </AppStack>
  );
}
