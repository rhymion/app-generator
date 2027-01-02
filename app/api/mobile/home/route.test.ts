import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireMobileAuth: vi.fn(),
  enforceApiRateLimit: vi.fn(),
  findUnique: vi.fn(),
  loadProfile: vi.fn(),
  loadRecordSection: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({ default: { user: { findUnique: mocks.findUnique } } }));
// The real module pulls in next-auth; only the error shape matters here.
vi.mock('@/lib/api-auth', () => ({
  requireMobileAuth: mocks.requireMobileAuth,
  enforceApiRateLimit: mocks.enforceApiRateLimit,
  handleApiError: (error: { statusCode?: number; message: string }) =>
    Response.json({ error: error.message }, { status: error.statusCode ?? 500 }),
}));
vi.mock('@/lib/home/sections', () => ({ loadProfile: mocks.loadProfile, loadRecordSection: mocks.loadRecordSection }));
vi.mock('@/lib/home/catalog', () => {
  const HOME_SECTIONS = [
    { type: 'profile', limit: null, days: null, entities: [] },
    { type: 'approval_inbox', limit: 10, days: null, entities: [] },
    { type: 'recent', limit: 10, days: 14, entities: ['role', 'ticket', 'order'] },
  ];
  return { HOME_SECTIONS, findHomeSection: (type: string) => HOME_SECTIONS.find((s) => s.type === type) };
});

import { GET } from './route';

const request = new Request('http://localhost/api/mobile/home') as unknown as Parameters<typeof GET>[0];
const failure = (statusCode: number) => Object.assign(new Error('refused'), { statusCode });

describe('GET /api/mobile/home', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireMobileAuth.mockResolvedValue({ userId: 'u1', sessionId: 's1' });
    mocks.findUnique.mockResolvedValue({ name: 'Ada', home_preferences: { recent: { limit: 20, days: 30 } } });
    mocks.loadProfile.mockResolvedValue({ roles: [{ id: 'r1', name: 'Clerk' }], organizations: [] });
    mocks.loadRecordSection.mockResolvedValue([
      { entity: 'role', data: { readable: true, page: { rows: [{ id: 'a' }], total: 4, page: 0, pageSize: 20 }, candidateCount: 5 } },
      { entity: 'ticket', data: { readable: true, page: { rows: [], total: 0, page: 0, pageSize: 20 } } },
      { entity: 'order', data: { readable: false, candidateCount: 2 } },
    ]);
  });

  it('returns the declared sections in order, without empty entities and sections that list none', async () => {
    const res = await GET(request);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: 'Ada',
      sections: [
        { type: 'profile', profile: { roles: [{ id: 'r1', name: 'Clerk' }], organizations: [] } },
        {
          type: 'recent',
          days: 30,
          entities: [
            { entity: 'role', rows: [{ id: 'a' }], total: 4, hidden: 1 },
            { entity: 'order', rows: [], total: 0, hidden: 2 },
          ],
        },
      ],
    });
  });

  it('loads for the user of the token, with the saved page size and period', async () => {
    await GET(request);
    expect(mocks.loadProfile).toHaveBeenCalledWith('u1');
    expect(mocks.loadRecordSection).toHaveBeenCalledTimes(1);
    expect(mocks.loadRecordSection).toHaveBeenCalledWith(
      'u1', expect.objectContaining({ type: 'recent' }), { limit: 20, days: 30, customized: true });
    expect(mocks.enforceApiRateLimit).toHaveBeenCalledWith('u1', 'api:read');
  });

  it('reads nothing when the token is refused or the rate limit is spent', async () => {
    mocks.requireMobileAuth.mockRejectedValueOnce(failure(401));
    expect((await GET(request)).status).toBe(401);
    mocks.enforceApiRateLimit.mockRejectedValueOnce(failure(429));
    expect((await GET(request)).status).toBe(429);
    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(mocks.loadRecordSection).not.toHaveBeenCalled();
  });
});
