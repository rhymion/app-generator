// The profile section of the top page (Issue #1517): the user's roles and organizations, each
// a link to its page. The page itself checks whether the user may open it.
import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import AppStack from '@/components/ui/AppStack';
import AppText from '@/components/ui/AppText';
import type { HomeProfile } from '@/lib/home/sections';

function LinkList({ items, basePath, empty }: { items: HomeProfile['roles']; basePath: string; empty: string }) {
  if (items.length === 0) return <AppText variant="body2">{empty}</AppText>;
  return (
    <AppStack direction="row" spacing={2} flexWrap="wrap">
      {items.map((item) => (
        <Link key={item.id} href={`${basePath}/view/${item.id}`}>
          {item.name}
        </Link>
      ))}
    </AppStack>
  );
}

export default async function ProfileSection({ profile }: { profile: HomeProfile }) {
  const t = await getTranslations('Home');
  return (
    <AppStack spacing={1}>
      <AppText variant="subtitle2" component="h4">{t('roles')}</AppText>
      <LinkList items={profile.roles} basePath="/role" empty={t('noRoles')} />
      <AppText variant="subtitle2" component="h4">{t('organizations')}</AppText>
      <LinkList items={profile.organizations} basePath="/organization" empty={t('noOrganizations')} />
    </AppStack>
  );
}
