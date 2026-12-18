import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  approvalInboxIds: vi.fn(),
  mySubmissionIds: vi.fn(),
  myDecisions: vi.fn(),
}));

vi.mock('@/lib/home/catalog', () => {
  const sections = [
    { type: 'profile', limit: null, days: null, entities: [] },
    { type: 'assigned', limit: 10, days: null, entities: ['ticket', 'team_ticket', 'both_ticket', 'unscoped'] },
    { type: 'recent', limit: 10, days: 14, entities: ['ticket', 'note'] },
    { type: 'approval_inbox', limit: 10, days: null, entities: ['order'] },
    { type: 'my_submissions', limit: 10, days: null, entities: ['order'] },
    { type: 'my_decisions', limit: 10, days: 7, entities: ['order'] },
  ];
  return {
    HOME_SECTIONS: sections,
    findHomeSection: (type: string) => sections.find((s) => s.type === type),
  };
});
vi.mock('@/lib/home/approvals', () => m);
vi.mock('@/lib/_access_scope', () => {
  const none = {
    should_filter_by_org: false, org_relationship_optional: false, has_assignee_id: false, has_assignees: false,
    is_self_only: false, self_only_admin_bypass: false, filter_values: {},
  };
  return {
    ENTITY_ACCESS_SCOPES: {
      ticket: { ...none, has_assignee_id: true },
      team_ticket: { ...none, has_assignees: true },
      both_ticket: { ...none, has_assignee_id: true, has_assignees: true },
      unscoped: none,
    },
  };
});

import { homeScopeFor } from './scope';

const NOW = new Date('2026-12-16T00:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('homeScopeFor', () => {
  it('returns null for an unknown section, profile, or an entity the section does not list', async () => {
    expect(await homeScopeFor('ticket', 'news', 'u1')).toBeNull();
    expect(await homeScopeFor('ticket', 'profile', 'u1')).toBeNull();
    expect(await homeScopeFor('note', 'assigned', 'u1')).toBeNull();
    expect(await homeScopeFor('ticket', 'approval_inbox', 'u1')).toBeNull();
  });

  it('assigned: rows assigned to the user, newest first', async () => {
    expect(await homeScopeFor('ticket', 'assigned', 'u1')).toEqual({
      scope: { where: [{ assignee_id: 'u1' }], orderBy: [{ updated_at: 'desc' }] },
    });
  });

  it('assigned: members of an assignees relation (Issue #1521)', async () => {
    expect(await homeScopeFor('team_ticket', 'assigned', 'u1')).toEqual({
      scope: { where: [{ assignees: { some: { id: 'u1' } } }], orderBy: [{ updated_at: 'desc' }] },
    });
  });

  it('assigned: assignee_id or a member of assignees when the entity has both', async () => {
    expect(await homeScopeFor('both_ticket', 'assigned', 'u1')).toEqual({
      scope: {
        where: [{ OR: [{ assignee_id: 'u1' }, { assignees: { some: { id: 'u1' } } }] }],
        orderBy: [{ updated_at: 'desc' }],
      },
    });
  });

  it('assigned: null for an entity with no way to assign a user', async () => {
    expect(await homeScopeFor('unscoped', 'assigned', 'u1')).toBeNull();
  });

  it('recent: rows the user created or last updated within the section’s days', async () => {
    expect(await homeScopeFor('note', 'recent', 'u1', { now: NOW })).toEqual({
      scope: {
        where: [
          { OR: [{ creator_id: 'u1' }, { updater_id: 'u1' }] },
          { updated_at: { gte: new Date(NOW.getTime() - 14 * DAY) } },
        ],
        orderBy: [{ updated_at: 'desc' }],
      },
    });
  });

  it('recent: a days option replaces the default period', async () => {
    const result = await homeScopeFor('note', 'recent', 'u1', { now: NOW, days: 30 });
    expect(result?.scope.where[1]).toEqual({ updated_at: { gte: new Date(NOW.getTime() - 30 * DAY) } });
  });

  it('approval_inbox: the approvables the user can act on, with their count', async () => {
    m.approvalInboxIds.mockResolvedValue(['a1', 'a2']);
    expect(await homeScopeFor('order', 'approval_inbox', 'u1')).toEqual({
      scope: { where: [{ approvable_id: { in: ['a1', 'a2'] } }], orderBy: [{ updated_at: 'desc' }] },
      candidateCount: 2,
    });
    expect(m.approvalInboxIds).toHaveBeenCalledWith('order', 'u1');
  });

  it('my_submissions: the user’s approvables still in review', async () => {
    m.mySubmissionIds.mockResolvedValue([]);
    expect(await homeScopeFor('order', 'my_submissions', 'u1')).toEqual({
      scope: { where: [{ approvable_id: { in: [] } }], orderBy: [{ updated_at: 'desc' }] },
      candidateCount: 0,
    });
  });

  it('my_decisions: decisions since the section’s days', async () => {
    m.myDecisions.mockResolvedValue(new Map([['a3', { outcome: 'approved', decidedAt: NOW }]]));
    const result = await homeScopeFor('order', 'my_decisions', 'u1', { now: NOW });
    expect(m.myDecisions).toHaveBeenCalledWith('order', 'u1', new Date(NOW.getTime() - 7 * DAY));
    expect(result?.scope.where).toEqual([{ approvable_id: { in: ['a3'] } }]);
    expect(result?.candidateCount).toBe(1);
  });
});
