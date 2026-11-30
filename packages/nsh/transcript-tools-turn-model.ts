import type { Message } from './model';
import { computeAssistantTps, formatAssistantTps } from '../ui/src/components/chat/message/assistantTps';
import { formatTurnDuration } from '../ui/src/components/chat/message/turnDurationFormat';
import { nativeBodyRows, nativeMessageEntry, nativeMessageRole, nativeRowTurns, type NativeBodyRow } from './transcript-body-model';
import type { TurnRecord } from '../ui/src/components/chat/lib/turns/types';
import { resolveTurnSettledForPresentation } from '../ui/src/components/chat/lib/activityExpansion';
import { isUserShellMessage } from '../ui/src/components/chat/lib/shellBridge';
import { readUserMessageHeaderIdentity, resolveAssistantHeaderModel, shouldShowPendingAssistantHeader } from '../ui/src/components/chat/lib/pendingAssistantHeader';
import { normalizeUserDisplayParts } from '../ui/src/components/chat/message/normalizeUserDisplayParts';
import { getProviderModelDisplayName, type DisplayProvider } from '../ui/src/lib/modelDisplay';
import { resolveAssistantErrorPresentation } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { isAssistantMessageCompleted } from '../ui/src/components/chat/lib/visibleSortedAssistants';
import { hasVisibleText } from '../ui/src/components/chat/message/partUtils';
import { hasConfirmedTerminalStop } from '../ui/src/components/chat/lib/turns/assistantMessageLifecycle';
import { getSessionCompactionCard } from '../ui/src/sync/session-compaction';

export type NativeTurnPresentation = { header: boolean; footer: boolean; tps: string; duration: string; changes?: true };

function turnPresentation(turn: TurnRecord | undefined, working: boolean) {
  if (!turn) return undefined;
  const assistants = turn.assistantMessages, last = assistants.at(-1);
  if (!last) return undefined;
  const settled = resolveTurnSettledForPresentation({ completionDisposition: turn.completionDisposition, isLastTurn: working, sessionIsWorking: working, hasConfirmedSettledAssistant: turn.hasConfirmedFinalBody });
  const duration = settled && turn.durationMs !== undefined ? formatTurnDuration(turn.durationMs) : '';
  const rate = settled ? computeAssistantTps(assistants.map(({ info }) => ({ createdAt: info.time?.created, streamedAt: info.time?.streamed, outputTokens: info.tokens?.output, reasoningTokens: info.tokens?.reasoning }))) : null;
  const error = resolveAssistantErrorPresentation(last.info.error, key => key);
  const footer = settled && error?.variant !== 'error' && (last.parts.some(part => part.type === 'text' && hasVisibleText(part.text)) || !!last.info.error || isAssistantMessageCompleted(last));
  const changes = settled && turn.activityPresentationKind !== 'compaction' && turn.diffStats?.hasDiffs && (turn.turnDiffFromMessageId
    ? !!turn.turnIdleOutcome || isAssistantMessageCompleted(last) || last.info.finish === 'stop' || !!last.info.error
    : hasConfirmedTerminalStop(last.info.finish, last.parts) && !last.info.error);
  return {
    firstID: assistants[0]!.info.id, lastID: last.info.id, header: !(turn.userMessage && isUserShellMessage(turn.userMessage)),
    footer, tps: rate ? formatAssistantTps(rate) : '', duration, changes,
  };
}

export function nativeRowTurnPresentation(row: NativeBodyRow, working: boolean) {
  const turn = turnPresentation(row.turn, working);
  const tail = turn?.lastID === row.tail.id ? turn : undefined;
  return { header: turn?.firstID === row.head.id && turn.header, footer: tail?.footer, tps: tail?.tps, duration: tail?.duration, changes: tail?.changes };
}

/** Sequence is authoritative. Never consult mutable composer/session selections. */
export function nativeTurnPresentation(messages: readonly Message[], live = false, rows = nativeBodyRows(messages)): Map<string, NativeTurnPresentation> {
  const result = new Map<string, NativeTurnPresentation>();
  const turns = nativeRowTurns(rows);
  for (const [index, turn] of turns.entries()) {
    const presentation = turnPresentation(turn, live && index === turns.length - 1);
    if (!presentation) continue;
    for (const id of turn.assistantMessageIds) {
      const last = id === presentation.lastID;
      result.set(id, { header: id === presentation.firstID && presentation.header, footer: last && presentation.footer,
        tps: last ? presentation.tps : '', duration: last ? presentation.duration : '', ...(last && presentation.changes ? { changes: true } : {}) });
    }
  }
  return result;
}

export type NativeHeaderFallback = { active?: boolean; composer?: { providerId?: string; modelId?: string }; session?: { providerId?: string; modelId?: string }; agent?: string };
export function nativeTurnModelName(message: Pick<Message, 'modelID' | 'providerID'>, providers: readonly (DisplayProvider & { id?: unknown })[]) {
  return getProviderModelDisplayName(providers.find(provider => provider?.id === message.providerID), message.modelID);
}
export function nativeUserActionsVisible(row: NativeBodyRow) {
  return nativeMessageRole(row.head) === 'user' && nativeMessageEntry(row.head).info.nativeType !== 'synthetic' && normalizeUserDisplayParts(nativeMessageEntry(row.head).parts).length > 0;
}
export function nativeTurnErrorPresentation(row: NativeBodyRow, translate: Parameters<typeof resolveAssistantErrorPresentation>[1], executionError?: string) {
  const last = row.turn?.assistantMessageIds.at(-1);
  const inline = nativeMessageRole(row.tail) === 'assistant' && (!last || row.tail.id === last)
    ? resolveAssistantErrorPresentation(nativeMessageEntry(row.tail).info.error, translate) : undefined;
  return inline ?? (executionError && row.isLastTurn && (!last || row.tail.id === last)
    ? resolveAssistantErrorPresentation({ message: executionError }, translate) : undefined);
}
export function nativePendingHeader(row: NativeBodyRow, live: boolean, hasStreaming: boolean) {
  const turn = row.turn;
  return !!turn?.userMessage && row.head.id === turn.userMessageId && !isUserShellMessage(turn.userMessage) && shouldShowPendingAssistantHeader({
    isLastTurn: row.isLastTurn, sessionIsWorking: live, hasAssistantMessages: turn.assistantMessages.length > 0,
    activityPresentationKind: turn.activityPresentationKind, hasActiveStreamingMessage: hasStreaming,
  });
}

export function nativeSessionReplyStatus(row: NativeBodyRow | undefined, state: { sending: boolean; pendingID?: string; live: boolean }): 'sending' | 'working' | 'compacting' | null {
  const turn = row?.turn;
  const matchesSend = !!state.pendingID && turn?.userMessageId === state.pendingID;
  if (state.sending && !state.pendingID && !state.live) return 'sending';
  const checkpoint = row && nativeMessageRole(row.tail) === 'compaction' ? getSessionCompactionCard(nativeMessageEntry(row.tail).parts) : undefined;
  if (checkpoint) {
    if (!state.live || checkpoint.status === 'failed') return null;
    if (checkpoint.status === 'running') return 'compacting';
    return checkpoint.reason === 'auto' ? 'working' : null;
  }
  const settled = turn?.hasConfirmedFinalBody || turn?.completionDisposition === 'abnormal' || row?.tail.error;
  if (settled) return null;
  if (state.live && turn?.activityPresentationKind === 'compaction') return 'compacting';
  if (matchesSend && !turn?.assistantMessages.length && !state.live) return 'sending';
  if (state.live || matchesSend) return 'working';
  return null;
}

/** A shown pending header survives status gaps until its assistant takes ownership. */
export function createNativePendingHeaders() {
  let shown = new Set<string>();
  return (rows: readonly NativeBodyRow[], live: boolean, hasStreaming: boolean): ReadonlySet<string> => {
    const next = new Set<string>();
    for (const row of rows) {
      const turn = row.turn;
      if (!turn?.userMessage || turn.assistantMessages.length || turn.activityPresentationKind !== 'default' || row.head.id !== turn.userMessageId || isUserShellMessage(turn.userMessage)) continue;
      if (shown.has(row.head.id) || nativePendingHeader(row, live, hasStreaming)) next.add(row.head.id);
    }
    shown = next;
    return next;
  };
}
export function nativeTurnHeaderMessage(row: NativeBodyRow, fallback: NativeHeaderFallback = {}): Message {
  const assistant = row.turn?.assistantMessages[0];
  const userIdentity = row.turn?.userMessage ? readUserMessageHeaderIdentity(row.turn.userMessage.info) : null;
  const assistantIdentity = assistant ? readUserMessageHeaderIdentity(assistant.info) : null;
  const model = resolveAssistantHeaderModel({ assistantIdentity, userIdentity, composerSelection: fallback.composer ?? null,
    sessionSelection: fallback.session ?? null, allowComposerFallback: !assistant || fallback.active === true });
  return { ...row.head, modelID: model?.modelId, providerID: model?.providerId,
    agent: assistantIdentity?.agentName ?? userIdentity?.agentName ?? (assistant && fallback.active ? fallback.agent : undefined),
    variant: assistantIdentity?.variant ?? userIdentity?.variant };
}
