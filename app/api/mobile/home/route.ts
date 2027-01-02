import { NextRequest, NextResponse } from 'next/server';
import { enforceApiRateLimit, handleApiError, requireMobileAuth } from '@/lib/api-auth';
import { HOME_SECTIONS, type HomeSection } from '@/lib/home/catalog';
import { readHomePreferences, sectionSettings, type HomePreferences } from '@/lib/home/preferences';
import { loadProfile, loadRecordSection } from '@/lib/home/sections';
import { hiddenCount, visibleEntities } from '@/lib/home/visible';
import prisma from '@/lib/prisma';

async function loadSection(userId: string, section: HomeSection, prefs: HomePreferences) {
  if (section.type === 'profile') return { type: section.type, profile: await loadProfile(userId) };
  const settings = sectionSettings(section, prefs);
  const entities = visibleEntities(await loadRecordSection(userId, section, settings));
  return {
    type: section.type,
    days: settings.days,
    entities: entities.map((item) => ({
      entity: item.entity,
      rows: item.data.readable ? item.data.page.rows : [],
      total: item.data.readable ? item.data.page.total : 0,
      hidden: hiddenCount(item),
    })),
  };
}

/**
 * GET /api/mobile/home — the sections of the signed-in user's top page (`x-home`), in the declared
 * order, with the user's saved page size and period: the same data, from the same loaders, as
 * app/[locale]/page.tsx. The user comes from the token; the request takes no parameter.
 *
 * Mobile access tokens only. The loaders cache per user id, while a restricted API key acts with fewer
 * permissions than its user: it would read, and fill, entries that belong to the full user.
 */
export async function GET(request: NextRequest) {
  try {
    const { userId } = await requireMobileAuth(request);
    await enforceApiRateLimit(userId, 'api:read');
    const [user, prefs] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
      readHomePreferences(userId),
    ]);
    // As on the Web, a record section with no entity to list is left out.
    const shown = HOME_SECTIONS.filter((s) => s.type === 'profile' || s.entities.length > 0);
    const sections = await Promise.all(shown.map((section) => loadSection(userId, section, prefs)));
    return NextResponse.json({ name: user?.name ?? '', sections });
  } catch (error) {
    return handleApiError(error);
  }
}
