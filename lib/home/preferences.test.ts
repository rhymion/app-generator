import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ findUnique: vi.fn() }));

vi.mock('@/lib/prisma', () => ({ default: { user: { findUnique: m.findUnique } } }));
vi.mock('@/lib/home/catalog', () => {
  const sections = [
    { type: 'profile', limit: null, days: null, entities: [] },
    { type: 'assigned', limit: 10, days: null, entities: ['ticket'] },
    { type: 'recent', limit: 15, days: 14, entities: ['ticket'] },
  ];
  return { HOME_SECTIONS: sections, findHomeSection: (t: string) => sections.find((s) => s.type === t) };
});

import {
  daysChoices,
  findRecordSection,
  limitChoices,
  parseHomePreferences,
  readHomePreferences,
  readSectionSettings,
  sectionSettings,
} from './preferences';

beforeEach(() => vi.clearAllMocks());

describe('choices', () => {
  it('offer the fixed choices plus the section default, in order', () => {
    expect(limitChoices(findRecordSection('assigned')!)).toEqual([10, 20, 50]);
    expect(limitChoices(findRecordSection('recent')!)).toEqual([10, 15, 20, 50]);
    expect(daysChoices(findRecordSection('recent')!)).toEqual([7, 14, 30, 90]);
    expect(daysChoices(findRecordSection('assigned')!)).toEqual([]);
  });

  it('profile is not a record section', () => {
    expect(findRecordSection('profile')).toBeUndefined();
    expect(findRecordSection('news')).toBeUndefined();
  });
});

describe('parseHomePreferences', () => {
  it('keeps known record sections and offered values only', () => {
    expect(parseHomePreferences({
      recent: { limit: 20, days: 30 },
      assigned: { limit: 999, days: 30 },
      profile: { limit: 20 },
      news: { limit: 20 },
    })).toEqual({ recent: { limit: 20, days: 30 } });
  });

  it('ignores a malformed document', () => {
    expect(parseHomePreferences(null)).toEqual({});
    expect(parseHomePreferences([{ recent: { limit: 20 } }])).toEqual({});
    expect(parseHomePreferences({ recent: 'x' })).toEqual({});
    expect(parseHomePreferences({ recent: { limit: '20' } })).toEqual({});
  });
});

describe('sectionSettings', () => {
  it('uses the defaults without preferences', () => {
    expect(sectionSettings(findRecordSection('recent')!, {})).toEqual({ limit: 15, days: 14, customized: false });
    expect(sectionSettings(findRecordSection('assigned')!, {})).toEqual({ limit: 10, days: null, customized: false });
  });

  it('applies the user preference, and never a period to a section without one', () => {
    expect(sectionSettings(findRecordSection('recent')!, { recent: { days: 90 } }))
      .toEqual({ limit: 15, days: 90, customized: true });
    expect(sectionSettings(findRecordSection('assigned')!, { assigned: { limit: 50, days: 7 } }))
      .toEqual({ limit: 50, days: null, customized: true });
  });
});

describe('reading', () => {
  it('reads and cleans the stored document of the user', async () => {
    m.findUnique.mockResolvedValue({ home_preferences: { recent: { limit: 50, days: 3 } } });
    expect(await readHomePreferences('u1')).toEqual({ recent: { limit: 50 } });
    expect(m.findUnique).toHaveBeenCalledWith({ where: { id: 'u1' }, select: { home_preferences: true } });
  });

  it('falls back to the defaults for a missing user or an unknown section', async () => {
    m.findUnique.mockResolvedValue(null);
    expect(await readSectionSettings('u1', 'recent')).toEqual({ limit: 15, days: 14, customized: false });
    expect(await readSectionSettings('u1', 'news')).toEqual({ limit: 10, days: null, customized: false });
  });
});
