import type { NewSessionDraftState } from '@/sync/session-ui-store';

export function getAntigravityDraftId(draft: NewSessionDraftState): string | null {
  if (!draft?.open || draft.parentID || draft.draftSubmitting || draft.draftEstablishing
    || draft.pendingWorktreeRequestId || draft.bootstrapPendingDirectory || draft.initialPrompt
    || draft.syntheticParts?.length || draft.targetFolderId || draft.title) return null;
  return draft.draftID;
}
