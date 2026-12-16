// The user's own top-page display settings (Issue #1517): per record section, the page size
// and the period that override the schema's x-home defaults.
//
// Stored in `user.home_preferences` (Json, Prisma only) as
// `{ "<section>": { "limit": 20, "days": 30 } }`. The value is only ever written by
// lib/home/preferences-actions.ts, but it is still read defensively: an unknown section, a
// value outside the offered choices or a malformed document falls back to the default.
import prisma from '@/lib/prisma';
import { findHomeSection, type HomeSection } from '@/lib/home/catalog';

/** Page sizes the settings offer, besides the section's own default (the grid's page sizes). */
export const LIMIT_CHOICES: readonly number[] = [10, 20, 50];
/** Periods in days the settings offer, besides the section's own default. */
export const DAYS_CHOICES: readonly number[] = [7, 14, 30, 90];

export type SectionPreference = { limit?: number; days?: number };
export type HomePreferences = Record<string, SectionPreference>;

/** What one section shows for one user. `days` is null for a section without a period. */
export type SectionSettings = { limit: number; days: number | null; customized: boolean };

function withDefault(choices: readonly number[], value: number | null): number[] {
  const all = new Set(choices);
  if (value !== null) all.add(value);
  return [...all].sort((a, b) => a - b);
}

/** The page sizes a record section offers. */
export function limitChoices(section: HomeSection): number[] {
  return withDefault(LIMIT_CHOICES, section.limit);
}

/** The periods a section with a period offers; empty for a section without one. */
export function daysChoices(section: HomeSection): number[] {
  return section.days === null ? [] : withDefault(DAYS_CHOICES, section.days);
}

/** A record section (not profile) of the catalog, or undefined. */
export function findRecordSection(type: string): HomeSection | undefined {
  const section = findHomeSection(type);
  return section && section.type !== 'profile' ? section : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The valid part of a stored or submitted document: known record sections only, and only
 * values among the section's choices.
 */
export function parseHomePreferences(raw: unknown): HomePreferences {
  if (!isPlainObject(raw)) return {};
  const out: HomePreferences = {};
  for (const [type, value] of Object.entries(raw)) {
    const section = findRecordSection(type);
    if (!section || !isPlainObject(value)) continue;
    const pref: SectionPreference = {};
    if (typeof value.limit === 'number' && limitChoices(section).includes(value.limit)) pref.limit = value.limit;
    if (typeof value.days === 'number' && daysChoices(section).includes(value.days)) pref.days = value.days;
    if (pref.limit !== undefined || pref.days !== undefined) out[type] = pref;
  }
  return out;
}

/** The settings of `section` once the user's preferences are applied. */
export function sectionSettings(section: HomeSection, prefs: HomePreferences): SectionSettings {
  const pref = prefs[section.type] ?? {};
  return {
    limit: pref.limit ?? section.limit ?? 10,
    days: section.days === null ? null : pref.days ?? section.days,
    customized: pref.limit !== undefined || pref.days !== undefined,
  };
}

/** The user's stored preferences, cleaned. */
export async function readHomePreferences(userId: string): Promise<HomePreferences> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { home_preferences: true } });
  return parseHomePreferences(row?.home_preferences);
}

/** The settings of section `type` for `userId`; the defaults for an unknown section. */
export async function readSectionSettings(userId: string, type: string): Promise<SectionSettings> {
  const section = findRecordSection(type);
  if (!section) return { limit: 10, days: null, customized: false };
  return sectionSettings(section, await readHomePreferences(userId));
}
