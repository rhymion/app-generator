import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  cacheCalls: [] as { keyParts: string[]; options: { tags: string[]; revalidate: number } }[],
  ticket: vi.fn(),
  order: vi.fn(),
  findUnique: vi.fn(),
  getAssociatedOrganizations: vi.fn(),
}));

vi.mock('next/cache', () => ({
  unstable_cache: (fn: () => Promise<unknown>, keyParts: string[], options: { tags: string[]; revalidate: number }) => {
    m.cacheCalls.push({ keyParts, options });
    // What Next's data cache does to a value: a JSON round trip.
    return async () => JSON.parse(JSON.stringify(await fn()));
  },
}));
vi.mock('@/lib/prisma', () => ({ default: { user: { findUnique: m.findUnique } } }));
vi.mock('@/lib/organization/associated_internal', () => ({ getAssociatedOrganizations: m.getAssociatedOrganizations }));
vi.mock('@/lib/home/sources', () => ({
  HOME_SOURCES: { ticket: m.ticket, order: m.order },
  HOME_ENTITY_MODELS: { ticket: 'ticket', order: 'purchase_order' },
}));

import { loadProfile, loadRecordSection, sectionTags } from './sections';

const recent = { type: 'recent' as const, limit: 10, days: 14, entities: ['ticket', 'order', 'ghost'] };

beforeEach(() => {
  vi.clearAllMocks();
  m.cacheCalls.length = 0;
});

describe('sectionTags', () => {
  it('tags an entry with its model, the authorization tag and the user', () => {
    expect(sectionTags('u1', 'recent', 'order')).toEqual(['home:model:purchase_order', 'home:authz', 'home:user:u1']);
  });

  it('adds the approval tag to the approval sections', () => {
    expect(sectionTags('u1', 'approval_inbox', 'order')).toContain('home:approval');
    expect(sectionTags('u1', 'assigned', 'ticket')).not.toContain('home:approval');
  });
});

describe('loadRecordSection', () => {
  it('reads every listed entity with the user\'s settings, keyed per user', async () => {
    const updated = new Date('2026-12-10T00:00:00Z');
    m.ticket.mockResolvedValue({ readable: true, page: { rows: [{ id: 't', updated_at: updated }], total: 1, page: 0, pageSize: 20 } });
    m.order.mockResolvedValue(null);

    const result = await loadRecordSection('u1', recent, { limit: 20, days: 30, customized: true });

    expect(m.ticket).toHaveBeenCalledWith('u1', 'recent', { page: 0, pageSize: 20 }, { days: 30 });
    // order shows nothing (null), ghost has no source.
    expect(result.map((r) => r.entity)).toEqual(['ticket']);
    const data = result[0].data;
    expect(data.readable && (data.page.rows[0] as { updated_at: Date }).updated_at).toEqual(updated);

    expect(m.cacheCalls.map((c) => c.keyParts)).toEqual([
      ['home-section', 'u1', 'recent', 'ticket', '20', '30'],
      ['home-section', 'u1', 'recent', 'order', '20', '30'],
    ]);
    expect(m.cacheCalls[0].options).toEqual({ tags: ['home:model:ticket', 'home:authz', 'home:user:u1'], revalidate: 60 });
  });

  it('gives the approval inbox a shorter time limit', async () => {
    m.order.mockResolvedValue({ readable: false, candidateCount: 2 });
    await loadRecordSection('u1', { type: 'approval_inbox', limit: 10, days: null, entities: ['order'] }, { limit: 10, days: null, customized: false });
    expect(m.cacheCalls[0].options.revalidate).toBe(30);
    expect(m.order).toHaveBeenCalledWith('u1', 'approval_inbox', { page: 0, pageSize: 10 }, { days: undefined });
  });
});

describe('loadProfile', () => {
  it('returns the user\'s roles and organizations by name, cached per user', async () => {
    m.findUnique.mockResolvedValue({ roles: [{ id: 'r1', name: 'Admin' }] });
    m.getAssociatedOrganizations.mockResolvedValue([{ id: 'o2', name: 'Zeta', extra: 1 }, { id: 'o1', name: 'Alpha' }]);
    expect(await loadProfile('u1')).toEqual({
      roles: [{ id: 'r1', name: 'Admin' }],
      organizations: [{ id: 'o1', name: 'Alpha' }, { id: 'o2', name: 'Zeta' }],
    });
    expect(m.cacheCalls[0].keyParts).toEqual(['home-profile', 'u1']);
    expect(m.cacheCalls[0].options.tags).toEqual(['home:authz', 'home:user:u1']);
  });
});
