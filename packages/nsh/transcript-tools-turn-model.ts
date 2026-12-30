import type { Message, Row } from './model';
import { computeAssistantTps, formatAssistantTps } from '../ui/src/components/chat/message/assistantTps';
import { formatTurnDuration } from '../ui/src/components/chat/message/turnDurationFormat';
import { nativeBodyRows, nativeMessageEntry, nativeMessageRole, nativeRowTurns, type NativeBodyRow } from './transcript-body-model';
import type { TurnRecord } from '../ui/src/components/chat/lib/turns/types';
import { resolveTurnSettledForPresentation } from '../ui/src/components/chat/lib/activityExpansion';
import { isUserShellMessage } from '../ui/src/components/chat/lib/shellBridge';
import { readUserMessageHeaderIdentity, resolveAssistantHeaderModel, shouldShowPendingAssistantHeader } from '../ui/src/components/chat/lib/pendingAssistantHeader';
import { normalizeUserDisplayParts } from '../ui/src/components/chat/message/normalizeUserDisplayParts';
import { getProviderModelDisplayName, type DisplayProvider } from '../ui/src/lib/modelDisplay';
import { isRestartNotice, resolveAssistantErrorPresentation } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { isAssistantMessageCompleted } from '../ui/src/components/chat/lib/visibleSortedAssistants';
import { hasVisibleText } from '../ui/src/components/chat/message/partUtils';
import { hasConfirmedTerminalStop } from '../ui/src/components/chat/lib/turns/assistantMessageLifecycle';
import { getSessionCompactionCard } from '../ui/src/sync/session-compaction';
import { createParsedStatus, type AssistantRetryInfo } from '../ui/src/components/chat/lib/assistantStatusLabel';

export type NativeTurnPresentation = { header: boolean; footer: boolean; tps: string; duration: string; startedAt?: number; changes?: true };
export type NativeHeaderFallback = { active?: boolean; composer?: { providerId?: string; modelId?: string }; session?: { providerId?: string; modelId?: string }; agent?: string };
export type NativeReplyStatus = { turnID?: string; label: string; generic: boolean; turnStartedAt?: number; retry?: Pick<AssistantRetryInfo, 'attempt' | 'next'>; waiting?: true };
type NativeReplyStatusInput = {
  sending: boolean; pendingID?: string; live: boolean; sessionID: string; translate: Parameters<typeof createParsedStatus>[2]; retry?: Row | null; permission?: boolean; executionFailed?: boolean;
  /** The pending send is a new session's first message; it keeps the draft page's label until the reply starts. */ establishing?: boolean;
};

function turnPresentation(turn: TurnRecord | undefined, working: boolean) {
  const assistants = turn?.assistantMessages, last = assistants?.at(-1);
  if (!turn || !assistants || !last) return undefined;
  const settled = resolveTurnSettledForPresentation({ completionDisposition: turn.completionDisposition, isLastTurn: working, sessionIsWorking: working, hasConfirmedSettledAssistant: turn.hasConfirmedFinalBody });
  const duration = settled && turn.durationMs !== undefined ? formatTurnDuration(turn.durationMs) : '';
  const rate = settled ? computeAssistantTps(assistants.map(({ info }) => ({ createdAt: info.time?.created, streamedAt: info.time?.streamed, outputTokens: info.tokens?.output, reasoningTokens: info.tokens?.reasoning }))) : null;
  const error = resolveAssistantErrorPresentation(last.info.error, key => key);
  return {
    firstID: assistants[0]!.info.id, lastID: last.info.id, header: !(turn.userMessage && isUserShellMessage(turn.userMessage)),
    footer: settled && error?.variant !== 'error' && (last.parts.some(p => p.type === 'text' && hasVisibleText(p.text)) || !!last.info.error || isAssistantMessageCompleted(last)),
    tps: rate ? formatAssistantTps(rate) : '', duration, startedAt: duration ? turn.startedAt : undefined,
    changes: settled && turn.activityPresentationKind !== 'compaction' && turn.diffStats?.hasDiffs && (turn.turnDiffFromMessageId ? !!turn.turnIdleOutcome || isAssistantMessageCompleted(last) || last.info.finish === 'stop' || !!last.info.error : hasConfirmedTerminalStop(last.info.finish, last.parts) && !last.info.error),
  };
}

export function nativeRowTurnPresentation(row: NativeBodyRow, working: boolean) {
  const turn = turnPresentation(row.turn, working), tail = turn?.lastID === row.tail.id ? turn : undefined;
  return { header: turn?.firstID === row.head.id && turn.header, footer: tail?.footer, tps: tail?.tps, duration: tail?.duration, startedAt: tail?.startedAt, changes: tail?.changes };
}
/** Sequence is authoritative. Never consult mutable composer/session selections. */
export function nativeTurnPresentation(messages: readonly Message[], live = false, rows = nativeBodyRows(messages)): Map<string, NativeTurnPresentation> {
  const result = new Map<string, NativeTurnPresentation>(), turns = nativeRowTurns(rows);
  turns.forEach((turn, index) => {
    const p = turnPresentation(turn, live && index === turns.length - 1); if (!p) return;
    for (const id of turn.assistantMessageIds) {
      const last = id === p.lastID;
      result.set(id, { header: id === p.firstID && p.header, footer: last && p.footer, tps: last ? p.tps : '', duration: last ? p.duration : '', startedAt: last ? p.startedAt : undefined, ...(last && p.changes ? { changes: true } : {}) });
    }
  });
  return result;
}
export const nativeTurnModelName = (message: Pick<Message, 'modelID' | 'providerID'>, providers: readonly (DisplayProvider & { id?: unknown })[]) => getProviderModelDisplayName(providers.find(p => p?.id === message.providerID), message.modelID);
export const nativeUserActionsVisible = (row: NativeBodyRow) => nativeMessageRole(row.head) === 'user' && nativeMessageEntry(row.head).info.nativeType !== 'synthetic' && normalizeUserDisplayParts(nativeMessageEntry(row.head).parts).length > 0;
/** Matches Web mobile turn cadence: 0pt between rows within the same turn (split by restart notices / auto-compaction checkpoints), 28pt after a user message row, 32pt after a completed turn. */
export function nativeSessionRowGap(rows: readonly NativeBodyRow[], index: number, options?: { suppressTailGap?: boolean }): number {
  const row = rows[index], next = rows[index + 1];
  if (!row) return 0;
  if (row.head.role === 'user' && !isRestartNotice(nativeMessageEntry(row.head).info)) return 28;
  if (options?.suppressTailGap && index === rows.length - 1) return 0;
  return next && (next.turn && next.turn === row.turn || isRestartNotice(nativeMessageEntry(next.head).info)) ? 0 : 32;
}
/** True when a newly mounted assistant row has no rendered body parts or error yet and only takes over header + status. */
export function isEmptyInitialAssistantRow(row: NativeBodyRow | undefined): boolean {
  if (!row || row.head.role !== 'assistant') return false;
  return row.messages.every(m =>
    !m.text.trim() &&
    !m.reasoning.trim() &&
    m.tools.length === 0 &&
    m.cards.length === 0 &&
    m.files.length === 0 &&
    !m.error &&
    !m.projectionInfo?.error &&
    (!m.content || !m.content.some(p =>
      p.type === 'tool' ||
      p.type === 'file' ||
      p.type === 'card' ||
      p.type === 'compaction' ||
      ((p.type === 'text' || p.type === 'reasoning') && typeof p.text === 'string' && p.text.trim().length > 0))),
  );
}
export function hasNativeTurnErrorSource(row: NativeBodyRow, executionError?: string): boolean {
  return !!row.tail.error || !!row.tail.projectionInfo?.error || (row.isLastTurn && !!executionError);
}
export function nativeTurnInterruption(row: NativeBodyRow, translate: Parameters<typeof resolveAssistantErrorPresentation>[1], executionError?: string) {
  const last = row.turn?.assistantMessageIds.at(-1), atLast = !last || row.tail.id === last;
  const outcome = (nativeMessageRole(row.tail) === 'assistant' && atLast ? resolveAssistantErrorPresentation(nativeMessageEntry(row.tail).info.error, translate) : undefined) ?? (executionError && row.isLastTurn && atLast ? resolveAssistantErrorPresentation({ message: executionError }, translate) : undefined);
  return outcome?.variant === 'muted' ? { text: outcome.text, icon: outcome.icon } : undefined;
}
export function nativeTurnError(row: NativeBodyRow, translate: Parameters<typeof resolveAssistantErrorPresentation>[1], executionError?: string) {
  const last = row.turn?.assistantMessageIds.at(-1), atLast = !last || row.tail.id === last;
  const outcome = (nativeMessageRole(row.tail) === 'assistant' && atLast ? resolveAssistantErrorPresentation(nativeMessageEntry(row.tail).info.error, translate) : undefined) ?? (executionError && row.isLastTurn && atLast ? resolveAssistantErrorPresentation({ message: executionError }, translate) : undefined);
  if (!outcome || outcome.variant === 'muted') return undefined;
  return { text: outcome.text, rawMessage: outcome.rawMessage, detail: outcome.detail, icon: outcome.icon, variant: outcome.variant };
}
export const nativePendingHeader = (row: NativeBodyRow, live: boolean, hasStreaming: boolean) => !!row.turn?.userMessage && row.head.id === row.turn.userMessageId && !isUserShellMessage(row.turn.userMessage) && shouldShowPendingAssistantHeader({ isLastTurn: row.isLastTurn, sessionIsWorking: live, hasAssistantMessages: row.turn.assistantMessages.length > 0, activityPresentationKind: row.turn.activityPresentationKind, hasActiveStreamingMessage: hasStreaming });
/** A blank label allows a brief idle gap. Null is an authoritative dismissal. */
export function nativeSessionReplyStatus(row: NativeBodyRow | undefined, state: NativeReplyStatusInput): NativeReplyStatus | null {
  const turn = row?.turn, assistant = turn?.assistantMessages.at(-1), matchesSend = !!state.pendingID && turn?.userMessageId === state.pendingID;
  const checkpoint = row && nativeMessageRole(row.tail) === 'compaction' ? getSessionCompactionCard(nativeMessageEntry(row.tail).parts) : undefined;
  const startedAt = checkpoint?.reason === 'manual' ? row?.tail.time?.created : turn?.startedAt, turnStartedAt = typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0 ? startedAt : undefined;
  const turnID = turn?.turnId ?? row?.key, t = state.translate, specific = (key: Parameters<typeof t>[0]): NativeReplyStatus => ({ turnID, turnStartedAt, label: t(key), generic: false });
  const parsed = () => { const p = createParsedStatus(assistant?.parts ?? [], `${state.sessionID}:${assistant?.info.id ?? ''}`, t); return { turnID, turnStartedAt, label: p.statusText, generic: p.isGenericStatus }; };
  if (turn?.hasConfirmedFinalBody || turn?.turnIdleOutcome || checkpoint?.status === 'failed' || checkpoint?.reason === 'manual' && checkpoint.status === 'completed') return null;
  if (state.sending && !state.pendingID && !state.live) return specific('chat.assistantStatus.sendingMessage');
  if (state.live && state.retry && !state.permission) { const { attempt, at, next } = state.retry, dl = at ?? next; return { ...specific('chat.assistantStatus.retrying'), retry: { attempt: typeof attempt === 'number' && Number.isFinite(attempt) ? attempt : undefined, next: typeof dl === 'number' && Number.isFinite(dl) ? dl : undefined } }; }
  if (turn?.completionDisposition === 'abnormal' || row?.tail.error || row?.tail.projectionInfo?.error || state.executionFailed) return null;
  if (state.live && state.permission) return { ...specific('chat.assistantStatus.waitingForPermission'), waiting: true };
  if (checkpoint) return !state.live ? null : checkpoint.status === 'running' ? specific('chat.activity.compacting') : parsed();
  if (state.live && turn?.activityPresentationKind === 'compaction') return specific('chat.activity.compacting');
  if (matchesSend && !assistant && !state.live) return specific(state.establishing ? 'chat.emptyState.establishingConversation' : 'chat.assistantStatus.sendingMessage');
  return !state.live && !matchesSend ? { turnID, label: '', generic: false } : parsed();
}
/** A shown pending header survives status gaps until its assistant takes ownership. */
export function createNativePendingHeaders() {
  let shown = new Set<string>();
  return (rows: readonly NativeBodyRow[], live: boolean, hasStreaming: boolean): ReadonlySet<string> => (shown = new Set(rows.filter(r => r.turn?.userMessage && !r.turn.assistantMessages.length && r.turn.activityPresentationKind === 'default' && r.head.id === r.turn.userMessageId && !isUserShellMessage(r.turn.userMessage) && (shown.has(r.head.id) || nativePendingHeader(r, live, hasStreaming))).map(r => r.head.id)));
}
export function nativeTurnHeaderMessage(row: NativeBodyRow, fallback: NativeHeaderFallback = {}): Message {
  const assistant = row.turn?.assistantMessages[0], userIdentity = row.turn?.userMessage ? readUserMessageHeaderIdentity(row.turn.userMessage.info) : null, assistantIdentity = assistant ? readUserMessageHeaderIdentity(assistant.info) : null;
  const model = resolveAssistantHeaderModel({ assistantIdentity, userIdentity, composerSelection: fallback.composer ?? null, sessionSelection: fallback.session ?? null, allowComposerFallback: !assistant || fallback.active === true });
  return { ...row.head, modelID: model?.modelId, providerID: model?.providerId, agent: assistantIdentity?.agentName ?? userIdentity?.agentName ?? (assistant && fallback.active ? fallback.agent : undefined), variant: assistantIdentity?.variant ?? userIdentity?.variant };
}
