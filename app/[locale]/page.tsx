// The top page (Issue #1517). Signed in, it shows the sections `x-home` declares
// (lib/home/catalog.ts) for the user: roles and organizations, and lists of the records
// assigned to them, in their approval flows, or recently written by them. It only shows
// information; a record is changed on its own pages. See docs/knowledge/home-page.md.
import { Suspense } from 'react';
import { getTranslations } from 'next-intl/server';
import prisma from '@/lib/prisma';
import { getSessionUserId } from '@/lib/authz';
import { HOME_SECTIONS, type HomeSection, type HomeSectionType } from '@/lib/home/catalog';
import { daysChoices, limitChoices, readHomePreferences, sectionSettings, type HomePreferences } from '@/lib/home/preferences';
import { loadProfile, loadRecordSection } from '@/lib/home/sections';
import { HOME_LISTS } from '@/components/home/lists';
import HomeSectionCard from '@/components/home/HomeSectionCard';
import HomePreferencesControl from '@/components/home/HomePreferencesControl';
import ProfileSection from '@/components/home/ProfileSection';
import RecordSection from '@/components/home/RecordSection';
import AppCircularProgress from '@/components/ui/AppCircularProgress';

const TITLE_KEYS: Record<HomeSectionType, string> = {
  profile: 'sectionProfile',
  approval_inbox: 'sectionApprovalInbox',
  assigned: 'sectionAssigned',
  my_submissions: 'sectionMySubmissions',
  my_decisions: 'sectionMyDecisions',
  recent: 'sectionRecent',
};

async function SectionBody({ userId, section, prefs }: { userId: string; section: HomeSection; prefs: HomePreferences }) {
  if (section.type === 'profile') return <ProfileSection profile={await loadProfile(userId)} />;
  const settings = sectionSettings(section, prefs);
  const entities = await loadRecordSection(userId, section, settings);
  return <RecordSection section={section.type} entities={entities} lists={HOME_LISTS} />;
}

export default async function Home() {
  const t = await getTranslations('Home');
  const userId = await getSessionUserId();
  if (!userId) return <h2 className='text-3xl font-bold my-8'>{t('welcomeGuest')}</h2>;

  const [user, prefs] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
    readHomePreferences(userId),
  ]);
  // A record section with no entity to list (e.g. no approvable entity) is not shown at all.
  const sections = HOME_SECTIONS.filter((s) => s.type === 'profile' || s.entities.length > 0);

  return (
    <>
      <h2 className='text-3xl font-bold my-8'>{t('welcome', { name: user?.name ?? '' })}</h2>
      {sections.map((section) => {
        const settings = section.type === 'profile' ? null : sectionSettings(section, prefs);
        return (
          <HomeSectionCard
            key={section.type}
            title={t(TITLE_KEYS[section.type])}
            note={settings?.days ? t('period', { days: settings.days }) : undefined}
            controls={settings && (
              <HomePreferencesControl
                section={section.type}
                limit={settings.limit}
                days={settings.days}
                limitChoices={limitChoices(section)}
                daysChoices={daysChoices(section)}
                customized={settings.customized}
              />
            )}
          >
            <Suspense fallback={<AppCircularProgress />}>
              <SectionBody userId={userId} section={section} prefs={prefs} />
            </Suspense>
          </HomeSectionCard>
        );
      })}
    </>
  );
}
