// What each section of the signed-in top page shows, cached per user (Issue #1517).
//
// Every entry is one user's data: the cache key holds the user id, the section, the entity
// and the page size / period, so an entry is never served to another user. Entries carry
// tags the writes expire (lib/home/invalidate.ts):
//   home:model:<model>  a write to the entity's model (generated services)
//   home:approval       approval writes (approval sections only)
//   home:authz          role, permission, user and organization writes
//   home:user:<userId>  the user's own display settings
// and a time limit, which bounds staleness from writes that expire nothing (another
// instance's cache, seeds and scripts). The read permission is checked inside the cached
// function by the generated get<Entity>HomePage, so a revoked permission shows within the
// time limit; the record's own page always checks the live permission.
import { unstable_cache } from 'next/cache';
import prisma from '@/lib/prisma';
import { getAssociatedOrganizations } from '@/lib/organization/associated_internal';
import type { HomeSection, HomeSectionType } from '@/lib/home/catalog';
import type { HomePage } from '@/lib/home/scope';
import { HOME_ENTITY_MODELS, HOME_SOURCES } from '@/lib/home/sources';
import { decodeDates, encodeDates } from '@/lib/home/cache-codec';
import type { SectionSettings } from '@/lib/home/preferences';

/** Seconds a cached entry may be served; the approval inbox changes most often. */
export const SECTION_TTL_SECONDS: Record<HomeSectionType, number> = {
  profile: 300,
  approval_inbox: 30,
  assigned: 60,
  my_submissions: 60,
  my_decisions: 60,
  recent: 60,
};

/** At most this many entity lists of one section are read at once. */
export const SECTION_CONCURRENCY = 8;

const APPROVAL_SECTIONS: ReadonlySet<HomeSectionType> = new Set(['approval_inbox', 'my_submissions', 'my_decisions']);

export type HomeProfile = {
  roles: { id: string; name: string }[];
  organizations: { id: string; name: string }[];
};

export type SectionEntity = { entity: string; data: HomePage<unknown> };

/** The cache tags of one entity list in one section for one user. */
export function sectionTags(userId: string, type: HomeSectionType, entity: string): string[] {
  const tags = [`home:model:${HOME_ENTITY_MODELS[entity] ?? entity}`, 'home:authz', `home:user:${userId}`];
  if (APPROVAL_SECTIONS.has(type)) tags.push('home:approval');
  return tags;
}

async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function readEntity(
  userId: string,
  type: HomeSectionType,
  entity: string,
  settings: SectionSettings,
): Promise<HomePage<unknown> | null> {
  const source = HOME_SOURCES[entity];
  if (!source) return null;
  const cached = unstable_cache(
    async () => encodeDates(
      await source(userId, type, { page: 0, pageSize: settings.limit }, { days: settings.days ?? undefined }),
    ),
    ['home-section', userId, type, entity, String(settings.limit), String(settings.days)],
    { tags: sectionTags(userId, type, entity), revalidate: SECTION_TTL_SECONDS[type] },
  );
  return decodeDates<HomePage<unknown> | null>(await cached());
}

/**
 * The first page of every entity a record section lists, in the section's order. An entity the
 * section does not show for this user (no source, not listed) is left out.
 */
export async function loadRecordSection(
  userId: string,
  section: HomeSection,
  settings: SectionSettings,
): Promise<SectionEntity[]> {
  const pages = await mapLimited(section.entities, SECTION_CONCURRENCY, (entity) =>
    readEntity(userId, section.type, entity, settings),
  );
  return section.entities.flatMap((entity, i) => {
    const data = pages[i];
    return data ? [{ entity, data }] : [];
  });
}

/** The user's roles and organizations, by name. */
export async function loadProfile(userId: string): Promise<HomeProfile> {
  const cached = unstable_cache(
    async (): Promise<HomeProfile> => {
      const [user, organizations] = await Promise.all([
        prisma.user.findUnique({
          where: { id: userId },
          select: { roles: { select: { id: true, name: true }, orderBy: { name: 'asc' } } },
        }),
        getAssociatedOrganizations(userId),
      ]);
      return {
        roles: user?.roles ?? [],
        organizations: organizations
          .map(({ id, name }) => ({ id, name }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    },
    ['home-profile', userId],
    { tags: ['home:authz', `home:user:${userId}`], revalidate: SECTION_TTL_SECONDS.profile },
  );
  return cached();
}
