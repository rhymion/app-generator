import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  findMany: vi.fn(),
  getUserRoleIds: vi.fn(),
  getAssociatedOrganizations: vi.fn(),
  resolveApprovableOrganizations: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({ default: { approval_request: { findMany: m.findMany } } }));
vi.mock('@/lib/authz', () => ({ getUserRoleIds: m.getUserRoleIds }));
vi.mock('@/lib/organization/associated_internal', () => ({
  getAssociatedOrganizations: m.getAssociatedOrganizations,
}));
vi.mock('@/lib/approval_request/resolve_target', () => ({
  resolveApprovableOrganizations: m.resolveApprovableOrganizations,
}));

import {
  approvalInboxIds,
  isInReview,
  latestRounds,
  myDecisions,
  mySubmissionIds,
  roundDecision,
} from './approvals';

const t = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute));
function row(approvable_id: string, round_id: string, status: string, created: number, updated = created, flow = 'f1') {
  return { approvable_id, round_id, status, created_at: t(created), updated_at: t(updated), approval_flow_id: flow };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('round helpers', () => {
  it('latestRounds keeps only the round of each approvable’s newest request', () => {
    const rounds = latestRounds([
      row('a', 'r1', 'rejected', 1),
      row('a', 'r2', 'pending', 5),
      row('a', 'r2', 'approved', 4, 6, 'f0'),
      row('b', 'r9', 'approved', 2),
    ]);
    expect(rounds.get('a')?.map((r) => r.round_id)).toEqual(['r2', 'r2']);
    expect(rounds.get('b')?.map((r) => r.status)).toEqual(['approved']);
  });

  it('a round is in review while something is pending and nothing closed it', () => {
    expect(isInReview([row('a', 'r', 'approved', 1), row('a', 'r', 'pending', 1)])).toBe(true);
    expect(isInReview([row('a', 'r', 'pending', 1), row('a', 'r', 'rejected', 1)])).toBe(false);
    expect(isInReview([row('a', 'r', 'pending', 1), row('a', 'r', 'withdrawn', 1)])).toBe(false);
    expect(isInReview([row('a', 'r', 'approved', 1)])).toBe(false);
  });

  it('a rejection decides a round, a terminal one first; otherwise all approved does', () => {
    expect(roundDecision([row('a', 'r', 'approved', 1, 3), row('a', 'r', 'approved', 1, 7)]))
      .toEqual({ outcome: 'approved', decidedAt: t(7) });
    expect(roundDecision([row('a', 'r', 'rejected', 1, 2), row('a', 'r', 'withdrawn', 1, 4)]))
      .toEqual({ outcome: 'rejected', decidedAt: t(4) });
    expect(roundDecision([row('a', 'r', 'rejected', 1), row('a', 'r', 'terminal_rejected', 1)])?.outcome)
      .toBe('terminal_rejected');
    expect(roundDecision([row('a', 'r', 'approved', 1), row('a', 'r', 'pending', 1)])).toBeNull();
    expect(roundDecision([row('a', 'r', 'withdrawn', 1)])).toBeNull();
    expect(roundDecision([])).toBeNull();
  });
});

describe('the user’s submissions', () => {
  it('reads only the user’s approvables of the entity', async () => {
    m.findMany.mockResolvedValue([]);
    await mySubmissionIds('order', 'u1');
    expect(m.findMany.mock.calls[0][0].where).toEqual({
      approval_flow: { entity_name: 'order' },
      approvable: { creator_id: 'u1' },
    });
  });

  it('mySubmissionIds lists the approvables whose latest round is in review', async () => {
    m.findMany.mockResolvedValue([
      row('a', 'r1', 'rejected', 1),
      row('a', 'r2', 'pending', 5),
      row('b', 'r3', 'pending', 2),
      row('b', 'r4', 'approved', 6),
    ]);
    expect(await mySubmissionIds('order', 'u1')).toEqual(['a']);
  });

  it('myDecisions lists rounds decided since the given time, with the outcome', async () => {
    m.findMany.mockResolvedValue([
      row('a', 'r1', 'approved', 1, 10),
      row('b', 'r2', 'rejected', 1, 2),
      row('c', 'r3', 'pending', 1, 20),
    ]);
    const decisions = await myDecisions('order', 'u1', t(5));
    expect([...decisions]).toEqual([['a', { outcome: 'approved', decidedAt: t(10) }]]);
  });
});

describe('approvalInboxIds', () => {
  beforeEach(() => {
    m.getUserRoleIds.mockResolvedValue(['approver']);
    m.getAssociatedOrganizations.mockResolvedValue([{ id: 'org-a' }]);
  });

  function pending(approvable_id: string, round_id: string, preceded: string[] = []) {
    return { approvable_id, round_id, approval_flow: { preceded_by: preceded.map((id) => ({ id })) } };
  }

  it('asks nothing when the user holds no role', async () => {
    m.getUserRoleIds.mockResolvedValue([]);
    expect(await approvalInboxIds('order', 'u1')).toEqual([]);
    expect(m.findMany).not.toHaveBeenCalled();
  });

  it('looks for pending requests of the entity whose approver role the user holds', async () => {
    m.findMany.mockResolvedValueOnce([]);
    await approvalInboxIds('order', 'u1');
    expect(m.findMany.mock.calls[0][0].where).toEqual({
      status: 'pending',
      approval_flow: { entity_name: 'order', approver_role_id: { in: ['approver'] } },
    });
  });

  it('keeps a request whose preceding flows of the same round are approved, in the user’s organization', async () => {
    m.findMany
      .mockResolvedValueOnce([pending('a', 'r2', ['f0']), pending('b', 'r1', ['f0']), pending('c', 'r1')])
      .mockResolvedValueOnce([
        row('a', 'r2', 'approved', 5, 5, 'f0'),
        row('a', 'r2', 'pending', 5, 5, 'f1'),
        row('b', 'r1', 'pending', 1, 1, 'f0'),
        row('b', 'r1', 'pending', 1, 1, 'f1'),
        row('c', 'r1', 'pending', 1, 1, 'f1'),
      ]);
    m.resolveApprovableOrganizations.mockResolvedValue(new Map([
      ['a', { scoped: true, organizationId: 'org-a' }],
      ['c', { scoped: false }],
    ]));
    // b: its preceding flow f0 is still pending.
    expect(await approvalInboxIds('order', 'u1')).toEqual(['a', 'c']);
    expect(m.resolveApprovableOrganizations).toHaveBeenCalledWith(expect.anything(), 'order', ['a', 'c']);
  });

  it('drops a pending request of an earlier round', async () => {
    m.findMany
      .mockResolvedValueOnce([pending('a', 'r1')])
      .mockResolvedValueOnce([row('a', 'r1', 'pending', 1), row('a', 'r2', 'rejected', 5)]);
    expect(await approvalInboxIds('order', 'u1')).toEqual([]);
    expect(m.resolveApprovableOrganizations).not.toHaveBeenCalled();
  });

  it('drops a record of another organization or one that is gone, keeps one without an organization', async () => {
    m.findMany
      .mockResolvedValueOnce([pending('a', 'r'), pending('b', 'r'), pending('c', 'r')])
      .mockResolvedValueOnce([row('a', 'r', 'pending', 1), row('b', 'r', 'pending', 1), row('c', 'r', 'pending', 1)]);
    m.resolveApprovableOrganizations.mockResolvedValue(new Map([
      ['a', { scoped: true, organizationId: 'org-b' }],
      ['c', { scoped: true, organizationId: null }],
    ]));
    expect(await approvalInboxIds('order', 'u1')).toEqual(['c']);
  });
});
