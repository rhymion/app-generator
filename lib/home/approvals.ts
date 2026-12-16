// Which approvables of one entity belong in the top page's approval sections (Issue #1517).
//
// Each function returns the approvable ids, keyed to what the section shows about them. The
// caller turns the ids into a list scope (`approvable_id IN ids`), so the entity's own read
// scope still decides which of those records the user sees (lib/home/scope.ts).
//
// A "round" is one submission: every approval_request created by the same submit shares its
// round_id (docs/knowledge/appendix/approval-flow.md). Only the latest round of an approvable
// counts here; earlier rounds are history.
import prisma from '@/lib/prisma';
import { getUserRoleIds } from '@/lib/authz';
import { getAssociatedOrganizations } from '@/lib/organization/associated_internal';
import { resolveApprovableOrganizations } from '@/lib/approval_request/resolve_target';

type RoundRow = {
  approvable_id: string;
  round_id: string;
  status: string;
  created_at: Date;
  updated_at: Date;
};

export type ApprovalOutcome = 'approved' | 'rejected' | 'terminal_rejected';
export type ApprovalDecision = { outcome: ApprovalOutcome; decidedAt: Date };

/** The rows of each approvable's latest round: the round of its most recently created request. */
export function latestRounds<T extends RoundRow>(rows: T[]): Map<string, T[]> {
  const latest = new Map<string, T>();
  for (const row of rows) {
    const current = latest.get(row.approvable_id);
    if (!current || row.created_at > current.created_at) latest.set(row.approvable_id, row);
  }
  const out = new Map<string, T[]>();
  for (const row of rows) {
    if (latest.get(row.approvable_id)?.round_id !== row.round_id) continue;
    const list = out.get(row.approvable_id) ?? [];
    list.push(row);
    out.set(row.approvable_id, list);
  }
  return out;
}

const CLOSING_STATUSES = new Set(['rejected', 'terminal_rejected', 'withdrawn', 'split_invalidated']);

/** Still being reviewed: something is pending and nothing closed the round. */
export function isInReview(round: RoundRow[]): boolean {
  return round.some((r) => r.status === 'pending') && !round.some((r) => CLOSING_STATUSES.has(r.status));
}

/**
 * The decision of a round, or null when it has none: a rejection decides it (a terminal one
 * wins), otherwise every request approved does. A withdrawn or split round is not a decision.
 * The time is the last update of the round's requests.
 */
export function roundDecision(round: RoundRow[]): ApprovalDecision | null {
  if (round.length === 0) return null;
  const decidedAt = new Date(Math.max(...round.map((r) => r.updated_at.getTime())));
  if (round.some((r) => r.status === 'terminal_rejected')) return { outcome: 'terminal_rejected', decidedAt };
  if (round.some((r) => r.status === 'rejected')) return { outcome: 'rejected', decidedAt };
  if (round.every((r) => r.status === 'approved')) return { outcome: 'approved', decidedAt };
  return null;
}

async function submittedRounds(entityName: string, userId: string): Promise<Map<string, RoundRow[]>> {
  const rows = await prisma.approval_request.findMany({
    where: { approval_flow: { entity_name: entityName }, approvable: { creator_id: userId } },
    select: { approvable_id: true, round_id: true, status: true, created_at: true, updated_at: true },
  });
  return latestRounds(rows);
}

/** Approvables of `entityName` the user submitted that are still in review. */
export async function mySubmissionIds(entityName: string, userId: string): Promise<string[]> {
  const rounds = await submittedRounds(entityName, userId);
  return [...rounds].filter(([, round]) => isInReview(round)).map(([id]) => id);
}

/** Approvables of `entityName` the user submitted whose latest round was decided at or after `since`. */
export async function myDecisions(entityName: string, userId: string, since: Date): Promise<Map<string, ApprovalDecision>> {
  const rounds = await submittedRounds(entityName, userId);
  const out = new Map<string, ApprovalDecision>();
  for (const [id, round] of rounds) {
    const decision = roundDecision(round);
    if (decision && decision.decidedAt >= since) out.set(id, decision);
  }
  return out;
}

/**
 * Approvables of `entityName` the user can approve or reject now. The same rules the approve
 * and reject actions apply: a pending request of the latest round whose approver role the user
 * holds, every preceding flow of that round already approved (assertApprovalOrder), and the
 * record's organization one the user belongs to (isApproverInTargetOrganization; a record
 * without an organization, or of an entity without one, is not restricted).
 */
export async function approvalInboxIds(entityName: string, userId: string): Promise<string[]> {
  const roleIds = await getUserRoleIds(userId);
  if (roleIds.length === 0) return [];
  const pending = await prisma.approval_request.findMany({
    where: { status: 'pending', approval_flow: { entity_name: entityName, approver_role_id: { in: roleIds } } },
    select: {
      approvable_id: true,
      round_id: true,
      approval_flow: { select: { preceded_by: { select: { id: true } } } },
    },
  });
  if (pending.length === 0) return [];

  const approvableIds = [...new Set(pending.map((p) => p.approvable_id))];
  const all = await prisma.approval_request.findMany({
    where: { approvable_id: { in: approvableIds } },
    select: { approvable_id: true, round_id: true, approval_flow_id: true, status: true, created_at: true, updated_at: true },
  });
  const latest = latestRounds(all);
  const actionable = new Set<string>();
  for (const p of pending) {
    const round = latest.get(p.approvable_id);
    if (!round || round[0].round_id !== p.round_id) continue;
    const preceding = p.approval_flow?.preceded_by.map((f) => f.id) ?? [];
    const approvedFlows = new Set(round.filter((r) => r.status === 'approved').map((r) => r.approval_flow_id));
    if (preceding.every((fid) => approvedFlows.has(fid))) actionable.add(p.approvable_id);
  }
  if (actionable.size === 0) return [];

  const organizations = await resolveApprovableOrganizations(prisma, entityName, [...actionable]);
  const memberOf = new Set((await getAssociatedOrganizations(userId)).map((o) => o.id));
  return [...actionable].filter((id) => {
    const target = organizations.get(id);
    if (!target) return false; // the record is gone: fail closed
    return !target.scoped || target.organizationId === null || memberOf.has(target.organizationId);
  });
}
