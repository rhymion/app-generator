import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  getModelPermissions: vi.fn(),
  getAssociatedOrganizations: vi.fn(),
  trySelfOnlyAdminBypass: vi.fn(),
}));

vi.mock('@/lib/authz', () => ({ getModelPermissions: m.getModelPermissions }));
vi.mock('@/lib/organization/associated_internal', () => ({
  getAssociatedOrganizations: m.getAssociatedOrganizations,
}));
vi.mock('@/lib/self_only', () => ({ trySelfOnlyAdminBypass: m.trySelfOnlyAdminBypass }));
vi.mock('@/lib/_access_scope', () => {
  const none = {
    should_filter_by_org: false, org_relationship_optional: false, has_assignee_id: false, has_assignees: false,
    is_self_only: false, self_only_admin_bypass: false, filter_values: {},
  };
  return {
    ENTITY_ACCESS_SCOPES: {
      plain: none,
      org_ticket: { ...none, should_filter_by_org: true, has_assignee_id: true },
      org_optional: { ...none, should_filter_by_org: true, org_relationship_optional: true },
      no_assignee: { ...none },
      team_ticket: { ...none, has_assignees: true },
      both_assignees: { ...none, has_assignee_id: true, has_assignees: true },
      self_only: { ...none, is_self_only: true },
      self_only_bypass: { ...none, is_self_only: true, self_only_admin_bypass: true },
      filtered: { ...none, filter_values: { status: [0, 1] } },
    },
  };
});

import { requireReadScope, tryReadScope, combineWhere } from './_read_scope';

const flags = (read: boolean) => ({ create: false, read, update: false, delete: false, import: false });
function grant(opts: { general?: boolean; creator?: boolean; assignee?: boolean }) {
  const read = !!(opts.general || opts.creator || opts.assignee);
  m.getModelPermissions.mockResolvedValue({
    userId: 'u1',
    permissions: {
      ...flags(read),
      general: flags(!!opts.general),
      creator: opts.creator === undefined ? null : flags(opts.creator),
      assignee: opts.assignee === undefined ? null : flags(opts.assignee),
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getAssociatedOrganizations.mockResolvedValue([{ id: 'org-a' }, { id: 'org-b' }]);
  m.trySelfOnlyAdminBypass.mockResolvedValue(false);
});

describe('requireReadScope / tryReadScope', () => {
  it('requireReadScope throws PERMISSION_DENIED without read permission', async () => {
    grant({});
    await expect(requireReadScope('plain', 'u1')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('tryReadScope returns null without read permission', async () => {
    grant({});
    expect(await tryReadScope('plain', 'u1')).toBeNull();
  });

  it('general read on an unscoped entity adds no clause', async () => {
    grant({ general: true });
    expect(await requireReadScope('plain', 'u1')).toEqual([]);
  });

  it('asks for the permissions of the given user', async () => {
    grant({ general: true });
    await tryReadScope('plain', 'u1');
    expect(m.getModelPermissions).toHaveBeenCalledWith('plain', 'u1');
  });

  it('fails closed for an entity without recorded scope facts', async () => {
    grant({ general: true });
    expect(await requireReadScope('unknown_entity', 'u1')).toEqual([{ id: '__no_access__' }]);
  });

  it('limits an organization-scoped entity to the user’s organizations', async () => {
    grant({ general: true });
    expect(await requireReadScope('org_ticket', 'u1')).toEqual([
      { organization_id: { in: ['org-a', 'org-b'] } },
    ]);
    expect(m.getAssociatedOrganizations).toHaveBeenCalledWith('u1');
  });

  it('lets rows without an organization through when the relationship is optional', async () => {
    grant({ general: true });
    expect(await requireReadScope('org_optional', 'u1')).toEqual([
      { OR: [{ organization_id: { in: ['org-a', 'org-b'] } }, { organization_id: null }] },
    ]);
  });

  it('Creator and Assignee read narrow to own and assigned rows', async () => {
    grant({ creator: true, assignee: true });
    expect(await requireReadScope('org_ticket', 'u1')).toEqual([
      { organization_id: { in: ['org-a', 'org-b'] } },
      { OR: [{ creator_id: 'u1' }, { assignee_id: 'u1' }] },
    ]);
  });

  it('Assignee read is ignored on an entity without assignee_id', async () => {
    grant({ assignee: true });
    expect(await requireReadScope('no_assignee', 'u1')).toEqual([{ id: '__no_access__' }]);
  });

  it('Assignee read on an entity with an assignees relation matches any member (Issue #1521)', async () => {
    grant({ assignee: true });
    expect(await requireReadScope('team_ticket', 'u1')).toEqual([
      { OR: [{ assignees: { some: { id: 'u1' } } }] },
    ]);
  });

  it('assignee_id and assignees both count, next to Creator read', async () => {
    grant({ creator: true, assignee: true });
    expect(await requireReadScope('both_assignees', 'u1')).toEqual([
      { OR: [{ creator_id: 'u1' }, { assignee_id: 'u1' }, { assignees: { some: { id: 'u1' } } }] },
    ]);
  });

  it('Creator read alone does not reach rows the user is only an assignee of', async () => {
    grant({ creator: true });
    expect(await requireReadScope('both_assignees', 'u1')).toEqual([{ OR: [{ creator_id: 'u1' }] }]);
  });

  it('x-self-only keeps rows to the viewer even with general read', async () => {
    grant({ general: true });
    expect(await requireReadScope('self_only', 'u1')).toEqual([{ creator_id: 'u1' }]);
    expect(m.trySelfOnlyAdminBypass).not.toHaveBeenCalled();
  });

  it('x-self-only admin bypass lifts the creator restriction only when granted', async () => {
    grant({ general: true });
    expect(await requireReadScope('self_only_bypass', 'u1')).toEqual([{ creator_id: 'u1' }]);
    m.trySelfOnlyAdminBypass.mockResolvedValue(true);
    expect(await requireReadScope('self_only_bypass', 'u1')).toEqual([]);
    expect(m.trySelfOnlyAdminBypass).toHaveBeenCalledWith('self_only_bypass', 'u1');
  });

  it('x-filter-values adds one IN clause per field', async () => {
    grant({ general: true });
    expect(await requireReadScope('filtered', 'u1')).toEqual([{ status: { in: [0, 1] } }]);
  });
});

describe('combineWhere', () => {
  it('returns undefined when there is nothing to AND', () => {
    expect(combineWhere([], undefined)).toBeUndefined();
  });

  it('returns a single clause unwrapped', () => {
    expect(combineWhere([{ a: 1 }], undefined)).toEqual({ a: 1 });
    expect(combineWhere([], { b: 2 })).toEqual({ b: 2 });
  });

  it('ANDs the access clauses with the extra condition last', () => {
    expect(combineWhere([{ a: 1 }], { b: 2 })).toEqual({ AND: [{ a: 1 }, { b: 2 }] });
  });
});
