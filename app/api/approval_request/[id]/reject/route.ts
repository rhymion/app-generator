import { NextRequest, NextResponse } from 'next/server';
import { invalidateHomeTags } from '@/lib/home/invalidate';
import { requireCaller, handleApiError } from '@/lib/api-auth';
import { enforceApiRateLimit } from '@/lib/api-auth';
import { ApiError } from '@/lib/api-auth';
import prisma from '@/lib/prisma';
import { getUserRoleIds } from '@/lib/authz';
import { isApproverInTargetOrganization } from '@/lib/approval_request/org-check';
import { resolveApprovableOrganization } from '@/lib/approval_request/resolve_target';
import { assertApprovalOrder } from '@/lib/approval_request/order-check';
import { isTerminalReject, dispatchOnRejected } from '@/lib/approval_request/on_rejected_dispatch';
import { dispatchBeforeReject } from '@/lib/approval_request/on_before_reject_dispatch';
import { getApprovalRequestRecipient, homeTagsForApproval } from '@/lib/approval_request/actions_internal';
import { notify } from '@/lib/_notifier';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    // cmd_648: dual-auth — X-API-Key/Authorization header when present,
    // session cookie otherwise (see app/api/search/route.ts).
    const { userId } = await requireCaller(request);
    await enforceApiRateLimit(userId);

    const req = await prisma.approval_request.findUnique({
      where: { id },
      select: {
        round_id: true,
        approvable_id: true,
        approval_flow: { select: { approver_role_id: true, entity_name: true } },
      },
    });
    if (!req?.approval_flow) throw new ApiError(404, 'Approval request not found');

    const roleIds = await getUserRoleIds(userId);
    if (!roleIds.includes(req.approval_flow.approver_role_id)) {
      throw new ApiError(403, 'Access denied: not a member of the approver role');
    }
    // The approver role says who may approve; the target record's organization
    // says whose records. Reported as "not found", like an out-of-scope record
    // elsewhere in the API.
    if (!(await isApproverInTargetOrganization(userId, id, resolveApprovableOrganization))) {
      throw new ApiError(404, 'Approval request not found');
    }

    await assertApprovalOrder(id);

    const terminal = isTerminalReject(req.approval_flow.entity_name);
    const newStatus = terminal ? 'terminal_rejected' : 'rejected';
    // approval_history.post_status is a separate legacy Int snapshot column (out of scope).
    const newStatusOrdinal = terminal ? 3 : 2;

    const body = await request.json().catch(() => ({}));
    const message: string | undefined = body?.message || undefined;
    const reason: string | undefined = body?.reason || undefined;
    const reasonKind: number | undefined =
      (typeof body?.reason_kind === 'number') ? body.reason_kind : undefined;

    const updated = await prisma.$transaction(async (tx) => {
      // cmd_923b: pre-rejection dispatch, before any write in this
      // transaction -- a throw here rejects the rejection attempt entirely.
      if (req.approvable_id) {
        await dispatchBeforeReject(tx, req.approval_flow.entity_name, req.approvable_id, userId);
      }
      const result = await tx.approval_request.update({
        where: { id },
        data: { status: newStatus },
        select: {
          id: true,
          status: true,
          approvable_id: true,
          approval_flow: { select: { entity_name: true } },
        },
      });
      await tx.approval_history.create({
        data: { approval_request_id: id, pre_status: 0, post_status: newStatusOrdinal, message: message ?? null, creator_id: userId, reason_kind: reasonKind ?? null },
      });

      // cmd_844 PD-2 (cmd_863c fix: unconditional on terminal-ness -- see
      // lib/approval_request/actions_core.ts's rejectApprovalRequest() for
      // the full rationale, mirrored here): a rejection closes this whole
      // round -- any other still-pending row in the same round (a later
      // stage that never got its turn) is auto-cancelled to 'withdrawn'
      // (the existing status value reused, not a new 'cancelled' one).
      // Previously skipped for a terminal rejection, which left a
      // terminally-rejected round's still-pending sibling row orphaned at
      // 'pending' forever -- the entity's own on_rejected dispatch writes
      // the ENTITY's field, never another approval_request row's status.
      const siblingPending = await tx.approval_request.findMany({
        where: {
          approvable_id: result.approvable_id,
          round_id: req.round_id,
          status: 'pending',
          id: { not: id },
        },
        select: { id: true },
      });
      if (siblingPending.length > 0) {
        await tx.approval_request.updateMany({
          where: { id: { in: siblingPending.map((r) => r.id) } },
          data: { status: 'withdrawn' },
        });
        // pre_status is 0 ('pending') for every row here -- guaranteed by
        // the status: 'pending' filter above, not a stale hardcode.
        await tx.approval_history.createMany({
          data: siblingPending.map((r) => ({
            approval_request_id: r.id,
            pre_status: 0,
            post_status: 4,
            message: null,
            creator_id: userId,
          })),
        });
      }

      // on_rejected dispatch
      const approvableData = await tx.approvable.findUnique({
        where: { id: result.approvable_id },
        select: { id: true, approved_at: true },
      });

      if (reason && approvableData) {
        await tx.approvable.update({
          where: { id: approvableData.id },
          data: { rejection_reason: reason },
        });
      }

      if (terminal) {
        // Symmetric to the O-5 guard on approve: idempotency via approved_at
        const alreadyFired = approvableData?.approved_at != null;
        if (!alreadyFired && approvableData) {
          await tx.approvable.update({
            where: { id: approvableData.id },
            data: { approved_at: new Date() },
          });
          await dispatchOnRejected(tx, result.approval_flow.entity_name, approvableData.id, userId);
        }
      } else {
        // Non-terminal: dispatch every time (set_fields side effect)
        if (approvableData) {
          await dispatchOnRejected(tx, result.approval_flow.entity_name, approvableData.id, userId);
        }
      }
      return result;
    }, { isolationLevel: 'Serializable' });
    // cmd_479: mirrors lib/approval_request/actions.ts's rejectApprovalRequest()
    // post-transaction notify block — see the approve route's comment for why
    // this REST path needs its own copy of it.
    const { recipientId, entityName, href } = await getApprovalRequestRecipient(id);
    if (recipientId && recipientId !== userId) {
      notify(recipientId, 'approval_responded', {
        title: `Your ${entityName ?? 'request'} was rejected`,
        href,
        approvalRequestId: id,
        // cmd_539: was hard-coded to 'rejected' even for a terminal
        // rejection — the notification fired either way, but its payload
        // misreported the actual outcome.
        status: newStatus,
        message: message ?? null,
      });
    }
    // The top page's approval sections and the entity's lists are stale now (Issue #1517).
    await invalidateHomeTags(await homeTagsForApproval({ requestId: id }));
    return NextResponse.json(updated);
  } catch (error) {
    return handleApiError(error);
  }
}
