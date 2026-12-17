'use server';

// Saves the signed-in user's own top-page display settings (Issue #1517).
//
// The only write the top page has. Each action takes the user from the session (never from an
// argument), writes that user's own `user.home_preferences` and nothing else, and accepts only
// the choices the section offers. `home_preferences` is Prisma only, so no generated service
// or checked entry point carries it; the direct write is listed in
// code_generator/check_handwritten_routes_allowlist.yaml.
import prisma from '@/lib/prisma';
import { getSessionUserId } from '@/lib/authz';
import { enforceActionRateLimit } from '@/lib/rate-limit/action';
import { invalidateHomeTags } from '@/lib/home/invalidate';
import {
  daysChoices,
  findRecordSection,
  limitChoices,
  readHomePreferences,
  type HomePreferences,
  type SectionPreference,
} from '@/lib/home/preferences';

export type HomePreferencesError = 'SESSION_REQUIRED' | 'INVALID_SECTION' | 'INVALID_VALUE' | 'RATE_LIMITED';
export type HomePreferencesResult = { ok: true } | { ok: false; error: HomePreferencesError };

async function sessionUser(): Promise<{ userId: string } | { error: HomePreferencesError }> {
  const userId = await getSessionUserId();
  if (!userId) return { error: 'SESSION_REQUIRED' };
  try {
    await enforceActionRateLimit(userId);
  } catch {
    return { error: 'RATE_LIMITED' };
  }
  return { userId };
}

async function store(userId: string, prefs: HomePreferences): Promise<void> {
  await prisma.user.update({ where: { id: userId }, data: { home_preferences: prefs } });
  // The user's cached sections hold the old page size and period.
  await invalidateHomeTags([`home:user:${userId}`]);
}

/**
 * Set the page size and, for a section with a period, the period of `section` for the
 * signed-in user. A value the section does not offer is refused and nothing is written.
 */
export async function saveHomePreferences(
  section: string,
  values: { limit?: number | null; days?: number | null },
): Promise<HomePreferencesResult> {
  const user = await sessionUser();
  if ('error' in user) return { ok: false, error: user.error };
  const target = findRecordSection(section);
  if (!target) return { ok: false, error: 'INVALID_SECTION' };

  const next: SectionPreference = {};
  if (values.limit !== undefined && values.limit !== null) {
    if (!limitChoices(target).includes(values.limit)) return { ok: false, error: 'INVALID_VALUE' };
    next.limit = values.limit;
  }
  if (values.days !== undefined && values.days !== null) {
    if (!daysChoices(target).includes(values.days)) return { ok: false, error: 'INVALID_VALUE' };
    next.days = values.days;
  }

  // Key by the catalog's own name, never by the argument: the lookup above is the allowlist.
  const prefs = await readHomePreferences(user.userId);
  if (next.limit === undefined && next.days === undefined) delete prefs[target.type];
  else prefs[target.type] = next;
  await store(user.userId, prefs);
  return { ok: true };
}

/** Drop the signed-in user's settings of `section`: it shows the schema's defaults again. */
export async function resetHomePreferences(section: string): Promise<HomePreferencesResult> {
  const user = await sessionUser();
  if ('error' in user) return { ok: false, error: user.error };
  const target = findRecordSection(section);
  if (!target) return { ok: false, error: 'INVALID_SECTION' };
  const prefs = await readHomePreferences(user.userId);
  delete prefs[target.type];
  await store(user.userId, prefs);
  return { ok: true };
}
