// One section of the signed-in top page (Issue #1517): a card with the section's title, an
// optional note under it (the period), the user's display settings, and the section's content.
import type { ReactNode } from 'react';
import AppStack from '@/components/ui/AppStack';
import AppSurface from '@/components/ui/AppSurface';
import AppText from '@/components/ui/AppText';

export default function HomeSectionCard({
  title,
  note,
  controls,
  children,
}: {
  title: string;
  note?: string;
  controls?: ReactNode;
  children: ReactNode;
}) {
  return (
    <AppSurface mb={3}>
      <section aria-label={title}>
        <AppStack direction="row" alignItems="center" spacing={2} flexWrap="wrap" mb={1}>
          <AppText variant="h6" component="h3">{title}</AppText>
          {note && <AppText variant="body2" color="text.secondary">{note}</AppText>}
          {controls}
        </AppStack>
        {children}
      </section>
    </AppSurface>
  );
}
