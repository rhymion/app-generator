'use server';

import { approvalActions, homeTagsForApproval } from '@/lib/approval_request/actions_internal';
import { invalidateHomeTags } from '@/lib/home/invalidate';

// Only entry points that derive the acting user from the session belong in
// this module: every export of a module-level server-function file is
// registered as an independently callable endpoint. The recipient lookup
// (getApprovalRequestRecipient) is a helper for the approve/reject paths
// that have already checked the caller, so it lives in actions_internal.ts.

export async function approveApprovalRequest(id: string, message?: string): Promise<void> {
  await approvalActions.approveApprovalRequest(id, message);
  await invalidateHomeTags(await homeTagsForApproval({ requestId: id }));
}

export async function rejectApprovalRequest(
  id: string,
  message?: string,
  options?: { reason?: string; reasonKind?: number },
): Promise<void> {
  await approvalActions.rejectApprovalRequest(id, message, options);
  await invalidateHomeTags(await homeTagsForApproval({ requestId: id }));
}

// cmd_844: takes the approvable id, not a specific approval_request id --
// withdrawal is now round-scoped (see actions_core.ts's
// withdrawApprovalRequest doc).
export async function withdrawApprovalRequest(approvableId: string, message?: string): Promise<void> {
  await approvalActions.withdrawApprovalRequest(approvableId, message);
  await invalidateHomeTags(await homeTagsForApproval({ approvableId }));
}

