// The top page's only write: the signed-in user's own display settings (Issue #1517).
// Not a cell of the generated security matrix (that models generated entity operations); the
// same cases are checked here: no session, another user's row, invalid input, rate limit.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  findUnique: vi.fn(),
  update: vi.fn(),
  getSessionUserId: vi.fn(),
  enforceActionRateLimit: vi.fn(),
  invalidateHomeTags: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({ default: { user: { findUnique: m.findUnique, update: m.update } } }));
vi.mock('@/lib/authz', () => ({ getSessionUserId: m.getSessionUserId }));
vi.mock('@/lib/rate-limit/action', () => ({ enforceActionRateLimit: m.enforceActionRateLimit }));
vi.mock('@/lib/home/invalidate', () => ({ invalidateHomeTags: m.invalidateHomeTags }));
vi.mock('@/lib/home/catalog', () => {
  const sections = [
    { type: 'profile', limit: null, days: null, entities: [] },
    { type: 'assigned', limit: 10, days: null, entities: ['ticket'] },
    { type: 'recent', limit: 10, days: 14, entities: ['ticket'] },
  ];
  return { HOME_SECTIONS: sections, findHomeSection: (t: string) => sections.find((s) => s.type === t) };
});

import { resetHomePreferences, saveHomePreferences } from './preferences-actions';

beforeEach(() => {
  vi.clearAllMocks();
  m.getSessionUserId.mockResolvedValue('me');
  m.enforceActionRateLimit.mockResolvedValue(undefined);
  m.findUnique.mockResolvedValue({ home_preferences: { assigned: { limit: 20 } } });
});

describe('saveHomePreferences', () => {
  it('writes the merged settings to the session user\'s own row and expires their cache', async () => {
    expect(await saveHomePreferences('recent', { limit: 50, days: 30 })).toEqual({ ok: true });
    expect(m.update).toHaveBeenCalledWith({
      where: { id: 'me' },
      data: { home_preferences: { assigned: { limit: 20 }, recent: { limit: 50, days: 30 } } },
    });
    expect(m.invalidateHomeTags).toHaveBeenCalledWith(['home:user:me']);
  });

  it('takes no user id: the row written is always the session user\'s', async () => {
    // security-note: an extra argument naming another user is ignored by construction.
    const call = saveHomePreferences as unknown as (...args: unknown[]) => Promise<unknown>;
    await call('recent', { limit: 20, userId: 'someone-else' }, 'someone-else');
    expect(m.update.mock.calls[0][0].where).toEqual({ id: 'me' });
    expect(JSON.stringify(m.update.mock.calls[0][0].data)).not.toContain('someone-else');
  });

  it('refuses a caller without a session and writes nothing', async () => {
    m.getSessionUserId.mockResolvedValue(null);
    expect(await saveHomePreferences('recent', { limit: 20 })).toEqual({ ok: false, error: 'SESSION_REQUIRED' });
    expect(m.update).not.toHaveBeenCalled();
  });

  it('refuses when the write budget is spent', async () => {
    m.enforceActionRateLimit.mockRejectedValue(new Error('RATE_LIMITED'));
    expect(await saveHomePreferences('recent', { limit: 20 })).toEqual({ ok: false, error: 'RATE_LIMITED' });
    expect(m.update).not.toHaveBeenCalled();
  });

  it.each([
    ['profile', { limit: 20 }, 'INVALID_SECTION'],
    ['news', { limit: 20 }, 'INVALID_SECTION'],
    ['__proto__', { limit: 20 }, 'INVALID_SECTION'],
    ['constructor', { limit: 20 }, 'INVALID_SECTION'],
    ['recent', { limit: 1000 }, 'INVALID_VALUE'],
    ['recent', { days: 3 }, 'INVALID_VALUE'],
    ['assigned', { days: 14 }, 'INVALID_VALUE'],
  ])('refuses %s %o and writes nothing', async (section, values, error) => {
    expect(await saveHomePreferences(section, values)).toEqual({ ok: false, error });
    expect(m.update).not.toHaveBeenCalled();
  });

  it('drops the section when no value is given', async () => {
    await saveHomePreferences('assigned', {});
    expect(m.update.mock.calls[0][0].data).toEqual({ home_preferences: {} });
  });
});

describe('resetHomePreferences', () => {
  it('removes the section from the session user\'s settings', async () => {
    expect(await resetHomePreferences('assigned')).toEqual({ ok: true });
    expect(m.update).toHaveBeenCalledWith({ where: { id: 'me' }, data: { home_preferences: {} } });
  });

  it('refuses without a session and for an unknown section', async () => {
    m.getSessionUserId.mockResolvedValueOnce(null);
    expect(await resetHomePreferences('assigned')).toEqual({ ok: false, error: 'SESSION_REQUIRED' });
    expect(await resetHomePreferences('news')).toEqual({ ok: false, error: 'INVALID_SECTION' });
    expect(await resetHomePreferences('__proto__')).toEqual({ ok: false, error: 'INVALID_SECTION' });
    expect(await resetHomePreferences('constructor')).toEqual({ ok: false, error: 'INVALID_SECTION' });
    expect(m.update).not.toHaveBeenCalled();
  });
});
