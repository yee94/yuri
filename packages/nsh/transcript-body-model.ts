import { unique } from 'radashi';
import { record, text, type Message, type Row } from './model';
import type { Part } from '../ui/src/lib/opencode/v2-types';
import { resolveActivityExpansionDisposition, resolveDefaultActivityExpanded, resolveTurnActivityPresentation } from '../ui/src/components/chat/lib/activityExpansion';
import { filterVisibleParts, hasVisibleText } from '../ui/src/components/chat/message/partUtils';
import { collectConsecutiveProcessTools, isProcessSuccessorPart, isProcessGroupActive, summarizeProcessTools, summarizeUsedToolDiffs } from '../ui/src/components/chat/message/parts/processToolGrouping';
import { getToolPartLineDiffTotals } from '../ui/src/components/chat/message/parts/toolDiffUtils';
import { isProcessGroupTool, isSkillGroupTool, isToolPartActive, normalizeContextToolName } from '../ui/src/components/chat/message/parts/toolRenderUtils';
import { collectConsecutiveSkillTools, getSkillNameFromToolPart, summarizeSkillNames } from '../ui/src/components/chat/message/parts/skillToolGrouping';
import { isTaskToolName } from '../ui/src/components/chat/message/parts/taskToolModel';
import { projectTurnRecords } from '../ui/src/components/chat/lib/turns/projectTurnRecords';
import { projectTurnIndexes } from '../ui/src/components/chat/lib/turns/projectTurnIndexes';
import type { ChatMessageEntry, TurnRecord } from '../ui/src/components/chat/lib/turns/types';
import { getNormalizedMessageForDisplay } from '../ui/src/components/chat/lib/messageDisplayNormalization';
import { normalizeUserDisplayParts } from '../ui/src/components/chat/message/normalizeUserDisplayParts';
import { isRestartNotice, retireSupersededRestartNotices } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { splitTimelineRenderEntries } from '../ui/src/components/chat/lib/turns/timelineRenderEntries';
import { activityTaskAvatarSeeds, slimActivityMessageIds } from '../ui/src/components/chat/message/parts/activityHeaderModel';
import { projectionToolTime } from '../ui/src/sync/session-tool-content';
import { getSessionCompactionCard } from '../ui/src/sync/session-compaction';
import { normalizeProjectionToolName, normalizeSessionProjectionMessage } from '../ui/src/sync/context-usage-projection';
import { assistantReplyExcerpts } from './assistants-presentation';
import { sameContactLocalDay } from '../ui/src/components/assistants/contactMessageTime';

export type NativeBodyRow = { key: string; head: Message; tail: Message; messages: Message[]; startedAt?: number; isLastTurn: boolean; turn?: TurnRecord; contactReplies?: ReadonlyMap<string, string>; contact?: { date?: number; joinedBefore: boolean; joinedAfter: boolean } };
export type NativeBodyPart = { key: string; messageID: string; source: Row; projection: Part };
export type NativeBodyNode =
  | { kind: 'part'; key: string; part: NativeBodyPart }
  | { kind: 'process'; key: string; parts: NativeBodyPart[]; active: boolean; counts: ReturnType<typeof summarizeProcessTools>; diffs: ReturnType<typeof summarizeUsedToolDiffs> }
  | { kind: 'skill'; key: string; parts: NativeBodyPart[]; active: boolean; names: ReturnType<typeof summarizeSkillNames> }
  /** Adjacent subagent calls (parallel delegation); a lone call stays a plain part. */
  | { kind: 'agents'; key: string; parts: NativeBodyPart[] };

// Immutable Message identity owns adaptation; WeakMap entries leave with their source.
const entries = new WeakMap<Message, ChatMessageEntry>(), contactEntries = new WeakMap<Message, NativeBodyPart[]>();
const reuseRows = (next: NativeBodyRow[], prev: NativeBodyRow[]) => next.length === prev.length && next.every((r, i) => r === prev[i]) ? prev : next;
const contactDate = (m: Message) => { const ts = m.time?.created ?? m.contextRaw?.createdAt, d = typeof ts === 'number' ? new Date(ts) : undefined; return d && Number.isFinite(d.getTime()) ? d : undefined; };
const sameContactSender = (l?: Message, r?: Message) => !!l && !!r && !l.error && !r.error && !!l.contextRaw?.turnID && l.contextRaw.turnID === r.contextRaw?.turnID && l.role === r.role && l.contextRaw.role === r.contextRaw?.role && l.contextRaw.fromAssistantID === r.contextRaw?.fromAssistantID;
const isTaskPart = (p: NativeBodyPart) => p.projection.type === 'tool' && isTaskToolName(p.projection.tool);

export function nativeMessageEntry(message: Message): ChatMessageEntry {
  const cached = entries.get(message); if (cached) return cached;
  const raw = message.projectionInfo ?? {}, nativeType = text(raw.nativeType) || text(raw.type), sessionID = text(raw.sessionID);
  const info = { ...raw, id: message.id, sessionID, role: message.role === 'compaction' ? 'assistant' : message.role, metadata: message.role === 'assistant' ? undefined : raw.metadata, ...(nativeType ? { nativeType } : {}), ...(message.role === 'compaction' ? { clientRole: 'compaction' } : {}), modelID: message.modelID, providerID: message.providerID, agent: message.agent, model: { modelID: message.modelID, providerID: message.providerID, variant: message.variant }, finish: message.finish, error: raw.error || (message.error ? { message: message.error } : undefined), time: message.time ?? {}, tokens: message.tokens };
  const baseParts = sourceParts(message).map((s, i) => projectPart(message, s, i).projection);
  const shellExit = typeof raw.exit === 'number' && Number.isFinite(raw.exit) ? raw.exit : null;
  const shellStatus = raw.status === 'running' ? 'running' : raw.status === 'pending' ? 'pending' : (raw.status === 'exited' || raw.status === undefined) && shellExit === 0 ? 'completed' : 'error';
  const shellID = text(raw.shellID) || undefined;
  const parts = nativeType === 'shell' ? [{ id: `${message.id}:text:0`, sessionID, messageID: message.id, type: 'text', text: text(raw.command), shellAction: { command: text(raw.command), output: text(record(raw.output).output), status: shellStatus, exit: shellExit, ...(shellID ? { shellID } : {}) } } as Part] : nativeType === 'synthetic' ? baseParts.map(p => ({ ...p, synthetic: true })) : baseParts;
  const entry = getNormalizedMessageForDisplay({ info: info as ChatMessageEntry['info'], parts });
  entries.set(message, entry); return entry;
}
export const nativeMessageRole = (message: Message): string => { const info = nativeMessageEntry(message).info; return info.clientRole ?? info.role; };
export const nativeRowTurns = (rows: readonly NativeBodyRow[]): TurnRecord[] => unique(rows.flatMap(r => r.turn ? [r.turn] : []));

type TailProjectionState = {
  messages: readonly Message[];
  changesKey: string;
  prefixMessageCount: number;
  prefixRowCount: number;
  lastTurn: TurnRecord;
  previousTurnSettled: boolean;
  lastTurnClosedExecution: boolean;
};

const tailProjectionCache = new WeakMap<readonly NativeBodyRow[], TailProjectionState>();

function changesSignature(changes?: { sessionDirectory: string; workspaceDirectories: readonly string[]; retainSettledChanges?: boolean }): string {
  return changes ? `${changes.sessionDirectory}\0${changes.workspaceDirectories.join('\0')}` : '';
}

function appendTurnRows(rows: NativeBodyRow[], turn: TurnRecord, isLastTurn: boolean, sourceByID: ReadonlyMap<string, Message>) {
  for (const entry of turn.messages) {
    if (entry.message.info.nativeType === 'synthetic' && !isRestartNotice(entry.message.info) && !normalizeUserDisplayParts(entry.message.parts).length) continue;
    const message = sourceByID.get(entry.messageId)!, previous = rows.at(-1);
    if (entry.role === 'assistant' && previous && nativeMessageRole(previous.head) === 'assistant' && previous.turn === turn) {
      previous.messages.push(message); previous.tail = message;
    } else rows.push({ key: message.id, head: message, tail: message, messages: [message], startedAt: turn.startedAt, isLastTurn, turn });
  }
}

function tryTailOnlyBodyRows(
  messages: readonly Message[],
  previousRows: NativeBodyRow[],
  changes: { sessionDirectory: string; workspaceDirectories: readonly string[]; retainSettledChanges?: boolean } | undefined,
  sig: string,
): NativeBodyRow[] | null {
  const prev = tailProjectionCache.get(previousRows);
  if (!prev || prev.changesKey !== sig || !prev.previousTurnSettled) return null;
  const count = messages.length;
  if (count === 0) return null;
  if (count > prev.messages.length) {
    // Fast path for appending a new user turn (e.g. optimistic send) after a settled turn:
    // avoids re-running projectTurnRecords over hundreds of settled historical turns / huge snapshot.files.
    if (!prev.lastTurnClosedExecution || prev.lastTurn.completionDisposition === 'active') return null;
    for (let i = 0; i < prev.messages.length; i++) if (messages[i] !== prev.messages[i]) return null;
    const appended = messages.slice(prev.messages.length);
    const first = appended[0];
    if (!first || first.role !== 'user' || first.projectionInfo?.nativeType === 'synthetic') return null;
    if (appended.some(m => m.projectionInfo?.precededByTurnIdle || m.projectionInfo?.turnIdle)) return null;
    const appendedEntries = retireSupersededRestartNotices(appended.map(nativeMessageEntry));
    const appendedProjection = projectTurnRecords(appendedEntries, {
      showTextJustificationActivity: true,
      showTurnChangedFiles: !!changes,
      sessionDirectory: changes?.sessionDirectory,
      workspaceDirectories: changes?.workspaceDirectories,
    });
    if (appendedProjection.turns.length !== 1 || (appendedProjection.ungroupedMessageIds?.size ?? 0) > 0) return null;
    const nextTurn = appendedProjection.turns[0]!;
    if (changes && (nextTurn.turnIdleOutcome !== undefined || !!nextTurn.diffStats?.hasDiffs)) return null;
    const appendedSourceByID = new Map<string, Message>();
    for (let i = 0; i < appended.length; i++) appendedSourceByID.set(appended[i]!.id, appended[i]!);
    const appendedRows: NativeBodyRow[] = [];
    appendTurnRows(appendedRows, nextTurn, true, appendedSourceByID);
    if (appendedRows.length === 0) return null;
    const prefixRows = previousRows.map(row => row.isLastTurn ? { ...row, isLastTurn: false } : row);
    const result = prefixRows.concat(appendedRows);
    tailProjectionCache.set(result, {
      messages,
      changesKey: sig,
      prefixMessageCount: prev.messages.length,
      prefixRowCount: prefixRows.length,
      lastTurn: nextTurn,
      previousTurnSettled: true,
      lastTurnClosedExecution: nextTurn.turnIdleOutcome !== undefined || (!prev.lastTurn.turnIdleOutcome && nextTurn.completionDisposition !== 'active'),
    });
    return result;
  }
  if (count !== prev.messages.length) return null;
  if (prev.prefixMessageCount < 0 || prev.prefixMessageCount >= count) return null;
  const lastIdx = count - 1;
  const prevTail = prev.messages[lastIdx]!, nextTail = messages[lastIdx]!;
  if (nextTail === prevTail) {
    for (let i = 0; i < lastIdx; i++) if (messages[i] !== prev.messages[i]) return null;
    return previousRows;
  }
  if (nextTail.id !== prevTail.id || nextTail.role !== 'assistant' || prevTail.role !== 'assistant') return null;
  if (nextTail.projectionInfo !== prevTail.projectionInfo || nextTail.finish !== prevTail.finish) return null;
  for (let i = 0; i < lastIdx; i++) if (messages[i] !== prev.messages[i]) return null;

  const tailMessages = messages.slice(prev.prefixMessageCount);
  const tailEntries = retireSupersededRestartNotices(tailMessages.map(nativeMessageEntry));
  const prevTailProjection = projectTurnIndexes([prev.lastTurn]);
  const tailProjection = projectTurnRecords(tailEntries, {
    showTextJustificationActivity: true,
    showTurnChangedFiles: !!changes,
    sessionDirectory: changes?.sessionDirectory,
    workspaceDirectories: changes?.workspaceDirectories,
    previousProjection: prevTailProjection,
  });
  if (tailProjection.turns.length !== 1 || (tailProjection.ungroupedMessageIds?.size ?? 0) > 0) return null;
  const nextTurn = tailProjection.turns[0]!;
  if (nextTurn.turnId !== prev.lastTurn.turnId) return null;
  if (nextTurn.completionDisposition !== prev.lastTurn.completionDisposition) return null;
  if (changes && (nextTurn.completionDisposition !== 'active' || !!nextTurn.turnIdleOutcome || !!nextTurn.diffStats?.hasDiffs)) return null;

  const tailSourceByID = new Map<string, Message>();
  for (let i = 0; i < tailMessages.length; i++) {
    const m = tailMessages[i]!;
    tailSourceByID.set(m.id, m);
  }
  const tailRows: NativeBodyRow[] = [];
  appendTurnRows(tailRows, nextTurn, true, tailSourceByID);

  const prevTailByMessage = new Map<string, NativeBodyRow>();
  for (let i = prev.prefixRowCount; i < previousRows.length; i++) {
    const row = previousRows[i]!;
    for (const message of row.messages) prevTailByMessage.set(message.id, row);
  }
  const usedKeys = new Set<string>();
  const stableTail = tailRows.map(row => {
    const previous = prevTailByMessage.get(row.head.id) ?? row.messages.map(message => prevTailByMessage.get(message.id)).find(Boolean);
    if (!previous || usedKeys.has(previous.key)) return row;
    if (row.head.id !== previous.key && tailSourceByID.has(previous.key) && !row.messages.some(message => message.id === previous.key)) return row;
    usedKeys.add(previous.key);
    row.key = previous.key;
    return row.turn === previous.turn && row.startedAt === previous.startedAt && row.isLastTurn === previous.isLastTurn && row.messages.length === previous.messages.length && row.messages.every((message, index) => message === previous.messages[index]) ? previous : row;
  });

  if (prev.prefixRowCount + stableTail.length === previousRows.length
    && stableTail.every((row, index) => row === previousRows[prev.prefixRowCount + index])) {
    return previousRows;
  }
  const result = prev.prefixRowCount > 0 ? previousRows.slice(0, prev.prefixRowCount).concat(stableTail) : stableTail;
  tailProjectionCache.set(result, {
    messages,
    changesKey: sig,
    prefixMessageCount: prev.prefixMessageCount,
    prefixRowCount: prev.prefixRowCount,
    lastTurn: nextTurn,
    previousTurnSettled: prev.previousTurnSettled,
    lastTurnClosedExecution: prev.lastTurnClosedExecution,
  });
  return result;
}
/** Never fabricate a merged Message id. Header and actions retain real source records. */
export function nativeBodyRows(messages: readonly Message[], previousRows: NativeBodyRow[] = [], assistantID?: string, changes?: { sessionDirectory: string; workspaceDirectories: readonly string[]; retainSettledChanges?: boolean }): NativeBodyRow[] {
  if (assistantID) {
    const prev = new Map(previousRows.map(r => [r.key, r])), visible = messages.filter(m => m.error || contactParts(m).length > 0), replies = assistantReplyExcerpts(visible, assistantID), dates = visible.map(contactDate), sameDay = (a?: Date, b?: Date) => !a || !b || sameContactLocalDay(a, b);
    return reuseRows(visible.map((m, i) => {
      const prior = prev.get(m.id), ex = replies.get(m.id), day = dates[i], joinedBefore = sameContactSender(visible[i - 1], m) && sameDay(day, dates[i - 1]), joinedAfter = sameContactSender(m, visible[i + 1]) && sameDay(day, dates[i + 1]), date = day && (!dates[i - 1] || !sameContactLocalDay(day, dates[i - 1]!)) ? day.getTime() : undefined;
      return prior?.head === m && prior.contactReplies?.get(m.id) === ex && prior.contact?.date === date && prior.contact?.joinedBefore === joinedBefore && prior.contact?.joinedAfter === joinedAfter ? prior : { key: m.id, head: m, tail: m, messages: [m], isLastTurn: false, contact: { date, joinedBefore, joinedAfter }, ...(ex === undefined ? {} : { contactReplies: new Map([[m.id, ex]]) }) };
    }), previousRows);
  }
  const sig = changesSignature(changes);
  if (previousRows.length > 0) {
    const fast = tryTailOnlyBodyRows(messages, previousRows, changes, sig);
    if (fast) return fast;
  }
  const rows: NativeBodyRow[] = [], mapped = retireSupersededRestartNotices(messages.map(nativeMessageEntry)), sourceByID = new Map(messages.map(m => [m.id, m])), prevProj = previousRows.length ? projectTurnIndexes(nativeRowTurns(previousRows)) : undefined;
  const proj = projectTurnRecords(mapped, { showTextJustificationActivity: true, showTurnChangedFiles: !!changes, sessionDirectory: changes?.sessionDirectory, workspaceDirectories: changes?.workspaceDirectories, previousProjection: prevProj });
  const tl = splitTimelineRenderEntries({ messages: mapped, turns: proj.turns, ungroupedMessageIds: proj.ungroupedMessageIds ?? new Set(), streamingTurns: [], lastTurnId: proj.turns.at(-1)?.turnId ?? null });
  for (const item of tl.tail.length ? tl.history.concat(tl.tail) : tl.history) {
    if (item.kind === 'ungrouped') { const m = sourceByID.get(item.message.info.id)!; rows.push({ key: m.id, head: m, tail: m, messages: [m], isLastTurn: false }); continue; }
    const p = item.turn, prior = changes?.retainSettledChanges && !p.diffStats?.hasDiffs && !p.turnIdleOutcome ? prevProj?.indexes.turnById.get(p.turnId) : undefined;
    // An idle marker on a newly loaded older page can disable the legacy diff
    // fallback globally. Keep the settled diff for the exact same turn content.
    const turn = prior?.turnDiffFromMessageId && !prior.turnIdleOutcome && prior.messages === p.messages && prior.completionDisposition === p.completionDisposition && p.completionDisposition === 'normal' ? prior : p;
    appendTurnRows(rows, turn, item.isLastTurn, sourceByID);
  }
  const prevByMsg = new Map(previousRows.flatMap(r => r.messages.map(m => [m.id, r] as const))), usedKeys = new Set<string>();
  const result = reuseRows(rows.map(row => {
    const prev = prevByMsg.get(row.head.id) ?? row.messages.map(m => prevByMsg.get(m.id)).find(Boolean);
    // A split keeps the old key only on the fragment containing its identity.
    if (!prev || usedKeys.has(prev.key) || (row.head.id !== prev.key && sourceByID.has(prev.key) && !row.messages.some(m => m.id === prev.key))) return row;
    usedKeys.add(prev.key); row.key = prev.key;
    return row.turn === prev.turn && row.startedAt === prev.startedAt && row.isLastTurn === prev.isLastTurn && row.messages.length === prev.messages.length && row.messages.every((m, i) => m === prev.messages[i]) ? prev : row;
  }), previousRows);
  const lastTurn = proj.turns.at(-1);
  if (lastTurn && lastTurn.messages.length > 0 && result.length > 0) {
    const prefixMessageCount = messages.length - lastTurn.messages.length;
    if (prefixMessageCount >= 0 && lastTurn.messages.every((entry, idx) => entry.order === prefixMessageCount + idx)) {
      let prefixRowCount = result.length;
      while (prefixRowCount > 0 && result[prefixRowCount - 1]!.turn === lastTurn) prefixRowCount--;
      const tailClean = prefixRowCount < result.length
        && result.slice(0, prefixRowCount).every(row => row.turn !== lastTurn && !row.isLastTurn)
        && result.slice(prefixRowCount).every(row => row.messages.some(m => m.id === row.key));
      if (tailClean) {
        const prevTurn = proj.turns.length >= 2 ? proj.turns[proj.turns.length - 2] : undefined;
        const previousTurnSettled = !prevTurn || prevTurn.completionDisposition !== 'active' || lastTurn.assistantMessages.length > 0;
        const hasAnyIdleMarker = proj.turns.some(turn => turn.turnIdleOutcome !== undefined);
        const lastTurnClosedExecution = lastTurn.turnIdleOutcome !== undefined || (!hasAnyIdleMarker && lastTurn.completionDisposition !== 'active');
        tailProjectionCache.set(result, {
          messages,
          changesKey: sig,
          prefixMessageCount,
          prefixRowCount,
          lastTurn,
          previousTurnSettled,
          lastTurnClosedExecution,
        });
      }
    }
  }
  return result;
}
function sourceParts(m: Message): Row[] {
  if (m.role === 'compaction' || m.projectionInfo?.clientRole === 'compaction') {
    const cp = getSessionCompactionCard(m.content), raw = !cp ? m.cards.find(c => c.type === 'compaction') : undefined;
    if (cp) return [cp]; if (raw) return normalizeSessionProjectionMessage(text(m.projectionInfo?.sessionID), { ...raw, id: m.id })?.parts ?? [raw];
  }
  const files = m.files.filter(p => !m.content?.includes(p)).map(p => ({ ...p, type: 'file' }));
  if (m.content?.length) return [...m.content, ...m.cards.filter(p => !m.content!.includes(p)), ...files];
  // Legacy/contact records have no raw content order. Never use this fallback when it exists.
  return [...(m.text ? [{ type: 'text', text: m.text }] : []), ...(m.reasoning ? [{ type: 'reasoning', text: m.reasoning }] : []), ...m.tools, ...m.cards, ...files];
}
export function contactParts(message: Message): NativeBodyPart[] {
  const cached = contactEntries.get(message); if (cached) return cached;
  const parts = sourceParts(message).flatMap((s, i) => (s.type === 'card' && ['session', 'assistant', 'schedule'].includes(text(s.cardType)) || s.type === 'file' || s.type === 'text' && !!text(s.text).trim() && !/^(?:yuri|oc)\.settle\./.test(text(s.text).trim())) ? [projectPart(message, s, i)] : []);
  contactEntries.set(message, parts); return parts;
}
/** Returns all projected parts for a message in authoritative source order with stable `part.key` identities. */
export function nativeMessageBodyParts(message: Message): NativeBodyPart[] {
  return sourceParts(message).map((s, i) => projectPart(message, s, i));
}
function projectPart(message: Message, source: Row, index: number): NativeBodyPart {
  const key = `${message.id}:${text(source.id) || `${text(source.type)}:${typeof source.ordinal === 'number' ? source.ordinal : index}`}`, base = { id: key, messageID: message.id, sessionID: '' };
  let projection: Part;
  if (source.type === 'text' || source.type === 'reasoning') projection = { ...source, ...base, type: source.type, text: text(source.text) };
  else if (source.type === 'tool') { const state = record(source.state), rawTool = text(source.name).trim() || text(source.tool).trim(), tool = normalizeContextToolName(rawTool) ? (normalizeProjectionToolName(rawTool) ?? rawTool) : 'tool'; projection = { ...source, ...base, type: 'tool', callID: text(source.callID) || key, tool, state: { ...state, status: text(state.status), input: state.input, ...(source.time !== undefined ? { time: projectionToolTime(source.time) } : {}) }, metadata: record(source.metadata) }; }
  else if (source.type === 'file') {
    const filename = text(source.filename) || text(source.name);
    const fileSource = record(source.source);
    const url = text(source.url) || text(source.uri) || (fileSource.type === 'uri' ? text(fileSource.uri) : '');
    projection = { ...source, ...base, type: 'file', mime: text(source.mime), url, ...(filename ? { filename } : {}) } as Part;
  } else {
    projection = { ...source, ...base } as Part;
  }
  return { key, messageID: message.id, source, projection };
}
function nodes(parts: NativeBodyPart[], live: boolean): NativeBodyNode[] {
  const result: NativeBodyNode[] = [], successor: boolean[] = Array(parts.length + 1).fill(false), toolNameOf = (e: NativeBodyPart) => e.projection.type === 'tool' ? e.projection.tool : undefined;
  for (let i = parts.length - 1; i >= 0; i--) { const p = parts[i]!.projection; successor[i] = successor[i + 1]! || isProcessSuccessorPart({ type: p.type, toolName: p.type === 'tool' ? p.tool : undefined }); }
  for (let i = 0; i < parts.length;) {
    const part = parts[i]!, tool = toolNameOf(part);
    if (tool && isProcessGroupTool(tool)) { const g = collectConsecutiveProcessTools(parts, i, toolNameOf), proj = g.items.map(p => p.projection); result.push({ kind: 'process', key: `process:${part.key}`, parts: g.items, active: isProcessGroupActive({ parts: proj, hasFollowingOtherType: successor[g.end]!, isTurnLive: live }), counts: summarizeProcessTools(proj.map(p => p.type === 'tool' ? p.tool : '')), diffs: summarizeUsedToolDiffs(proj) }); i = g.end; }
    else if (tool && isSkillGroupTool(tool)) {
      const g = collectConsecutiveSkillTools(parts, i, toolNameOf);
      result.push(g.items.length === 1 ? { kind: 'part', key: part.key, part } : {
        kind: 'skill', key: `skill:${part.key}`, parts: g.items, active: g.items.some(e => isToolPartActive(e.projection)), names: summarizeSkillNames(g.items.map(e => getSkillNameFromToolPart(e.projection))),
      });
      i = g.end;
    }
    else if (isTaskPart(part)) { let end = i + 1; while (end < parts.length && isTaskPart(parts[end]!)) end++; result.push(end - i > 1 ? { kind: 'agents', key: `agents:${part.key}`, parts: parts.slice(i, end) } : { kind: 'part', key: part.key, part }); i = end; }
    else { result.push({ kind: 'part', key: part.key, part }); i++; }
  }
  return result;
}
const messagePartsCache = new WeakMap<Message, NativeBodyPart[]>();
function messageBodyParts(message: Message): NativeBodyPart[] {
  const cached = messagePartsCache.get(message);
  if (cached) return cached;
  const source = new Map(sourceParts(message).map((part, index) => { const projected = projectPart(message, part, index); return [projected.key, projected] as const; }));
  const entry = nativeMessageEntry(message);
  const parts = nativeMessageRole(message) === 'user' ? normalizeUserDisplayParts(entry.parts) : entry.parts;
  const result = parts.map(projection => {
    const original = source.get(projection.id);
    const originalSource = original?.source ?? projection as unknown as Row;
    const projectedShell = (projection as unknown as { shellAction?: unknown }).shellAction;
    const nextSource = projection.type === 'text' && (projection.text !== originalSource.text || projectedShell !== undefined)
      ? { ...originalSource, text: projection.text, ...(projectedShell !== undefined ? { shellAction: projectedShell } : {}) }
      : originalSource;
    return { key: projection.id, messageID: message.id, projection, source: nextSource };
  });
  messagePartsCache.set(message, result);
  return result;
}
type NativeBodyPlanResult = ReturnType<typeof computeNativeBodyPlan>;
const bodyPlanCache = new WeakMap<NativeBodyRow, Map<string, NativeBodyPlanResult>>();
function computeNativeBodyPlan(row: NativeBodyRow, options: { live?: boolean; showReasoning?: boolean; mode?: 'sorted' | 'live'; activityMode?: 'collapsed' | 'summary' }) {
  const all = row.messages.length === 1 ? messageBodyParts(row.messages[0]!) : row.messages.flatMap(messageBodyParts);
  const visible = all.filter(part => {
    if (part.source.type === 'text') return hasVisibleText(text(part.source.text)) || (typeof part.source.shellAction === 'object' && part.source.shellAction !== null);
    if (part.source.type === 'reasoning') return options.showReasoning !== false && hasVisibleText(text(part.source.text));
    return !['step-start', 'step-finish'].includes(text(part.source.type));
  });
  const turn = row.turn ?? projectTurnRecords(row.messages.map(nativeMessageEntry), { showTextJustificationActivity: true }).turns[0];
  const activityIDs = new Set(turn?.activityParts.map(p => p.part.id)), rowIDs = new Set(row.messages.map(m => m.id)), rowActivity = turn?.activityParts.filter(p => rowIDs.has(p.messageId)) ?? [];
  const compaction = turn?.activityPresentationKind === 'compaction' && nativeMessageRole(row.head) !== 'compaction';
  const hasActivity = options.mode !== 'live' && (compaction && !turn.assistantMessages.length && (turn.completionDisposition !== 'active' || row.isLastTurn && options.live === true) || nativeMessageRole(row.head) === 'assistant' && !!(compaction || rowActivity.length));
  const activityParts = hasActivity ? visible.filter(p => activityIDs.has(p.key)) : [], inline = hasActivity ? visible.filter(p => !activityIDs.has(p.key)) : visible;
  const disposition = turn?.completionDisposition ?? 'abnormal', presentation = resolveTurnActivityPresentation({ completionDisposition: disposition, isLastTurn: row.isLastTurn, sessionIsWorking: options.live === true }), live = presentation.completionDisposition === 'active';
  const expansion = resolveActivityExpansionDisposition({ isLastTurn: row.isLastTurn, turnCompletionDisposition: disposition, headerPresentationDisposition: presentation.completionDisposition, hasAssistantMessages: (turn?.assistantMessages.length ?? 0) > 0 });
  const byMessage = new Map<string, NativeBodyPart[]>(); if (options.mode === 'live') for (const p of inline) (byMessage.get(p.messageID) ?? byMessage.set(p.messageID, []).get(p.messageID)!).push(p);
  let headerAdded = 0, headerRemoved = 0;
  for (let i = 0; i < rowActivity.length; i++) {
    const item = rowActivity[i]!;
    if (item.kind !== 'tool') continue;
    const d = getToolPartLineDiffTotals(item.part);
    headerAdded += d.added;
    headerRemoved += d.removed;
  }
  return {
    activity: nodes(activityParts, live), inline: options.mode === 'live' ? [...byMessage.values()].flatMap(p => nodes(p, live)) : nodes(inline, live),
    hasActivity: hasActivity && (compaction || rowActivity.length > 0), compaction, active: live, foldInline: compaction && options.mode !== 'live',
    header: { agents: activityTaskAvatarSeeds(rowActivity), diffs: { added: headerAdded, removed: headerRemoved } },
    materializationMessageIDs: slimActivityMessageIds(rowActivity), locked: live, durationMs: turn?.durationMs,
    defaultExpanded: (row.isLastTurn && options.live === true) || resolveDefaultActivityExpanded(expansion, options.activityMode ?? 'collapsed', { isLastTurn: row.isLastTurn, hasConfirmedFinalBody: turn?.hasConfirmedFinalBody ?? false }),
  };
}
export function nativeBodyPlan(row: NativeBodyRow, options: { live?: boolean; showReasoning?: boolean; mode?: 'sorted' | 'live'; activityMode?: 'collapsed' | 'summary' } = {}): NativeBodyPlanResult {
  const key = `${options.live === true ? 1 : 0}:${options.showReasoning === false ? 0 : 1}:${options.mode ?? ''}:${options.activityMode ?? 'collapsed'}`;
  let byKey = bodyPlanCache.get(row);
  if (byKey) {
    const cached = byKey.get(key);
    if (cached) return cached;
  } else {
    byKey = new Map();
    bodyPlanCache.set(row, byKey);
  }
  const result = computeNativeBodyPlan(row, options);
  byKey.set(key, result);
  return result;
}

/** Same user clipboard text as Web: visible parts only; durable `[skill:]` and `@` text stay literal. */
export function nativeUserCopyText(message: Message): string {
  const parts = filterVisibleParts(normalizeUserDisplayParts(nativeMessageEntry(message).parts))
    .flatMap(p => p.type === 'text' ? [p as typeof p & { shellAction?: { command?: string; output?: string } }] : []);
  const shell = (key: 'command' | 'output') => parts.map(p => p.shellAction?.[key]?.trim() ?? '').filter(Boolean);
  const outputs = shell('output');
  if (outputs.length) return outputs.join('\n\n');
  const commands = shell('command');
  return commands.length ? commands.join('\n') : parts.map(p => p.text.trim()).filter(Boolean).join('\n').replace(/\n\s*\n+/g, '\n');
}
