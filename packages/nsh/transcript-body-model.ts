import { record, text, type Message, type Row } from './model';
import type { Part } from '../ui/src/lib/opencode/v2-types';
import { resolveActivityExpansionDisposition, resolveDefaultActivityExpanded, resolveTurnActivityPresentation } from '../ui/src/components/chat/lib/activityExpansion';
import { hasVisibleText } from '../ui/src/components/chat/message/partUtils';
import { collectConsecutiveProcessTools, isProcessSuccessorPart, isProcessGroupActive, summarizeProcessTools, summarizeUsedToolDiffs } from '../ui/src/components/chat/message/parts/processToolGrouping';
import { isProcessGroupTool, isSkillGroupTool, isToolPartActive, normalizeContextToolName } from '../ui/src/components/chat/message/parts/toolRenderUtils';
import { collectConsecutiveSkillTools, getSkillNameFromToolPart, summarizeSkillNames } from '../ui/src/components/chat/message/parts/skillToolGrouping';
import { isTaskToolName } from '../ui/src/components/chat/message/parts/taskToolModel';
import { projectTurnRecords } from '../ui/src/components/chat/lib/turns/projectTurnRecords';
import { projectTurnIndexes } from '../ui/src/components/chat/lib/turns/projectTurnIndexes';
import type { ChatMessageEntry, TurnRecord } from '../ui/src/components/chat/lib/turns/types';
import { getNormalizedMessageForDisplay } from '../ui/src/components/chat/lib/messageDisplayNormalization';
import { normalizeUserDisplayParts } from '../ui/src/components/chat/message/normalizeUserDisplayParts';
import { isRestartNotice } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { splitTimelineRenderEntries } from '../ui/src/components/chat/lib/turns/timelineRenderEntries';
import { activityTaskAvatarSeeds, slimActivityMessageIds } from '../ui/src/components/chat/message/parts/activityHeaderModel';
import { projectionToolTime } from '../ui/src/sync/session-tool-content';
import { getSessionCompactionCard } from '../ui/src/sync/session-compaction';
import { normalizeProjectionToolName, normalizeSessionProjectionMessage } from '../ui/src/sync/context-usage-projection';
import { assistantReplyExcerpts } from './assistants-presentation';
import { sameContactLocalDay } from '../ui/src/components/assistants/contactMessageTime';

export type NativeBodyRow = { key: string; head: Message; tail: Message; messages: Message[]; startedAt?: number; isLastTurn: boolean; turn?: TurnRecord; contactReplies?: ReadonlyMap<string, string>;
  contact?: { date?: number; joinedBefore: boolean; joinedAfter: boolean } };
export type NativeBodyPart = { key: string; messageID: string; source: Row; projection: Part };
export type NativeBodyNode = { kind: 'part'; key: string; part: NativeBodyPart } | { kind: 'process'; key: string; parts: NativeBodyPart[]; active: boolean; counts: ReturnType<typeof summarizeProcessTools>; diffs: ReturnType<typeof summarizeUsedToolDiffs> } | { kind: 'skill'; key: string; parts: NativeBodyPart[]; active: boolean; names: ReturnType<typeof summarizeSkillNames> }
  /** Adjacent subagent calls (parallel delegation); a lone call stays a plain part. */
  | { kind: 'agents'; key: string; parts: NativeBodyPart[] };

// Immutable Message identity owns adaptation; WeakMap entries leave with their source.
const entries = new WeakMap<Message, ChatMessageEntry>();
export function nativeMessageEntry(message: Message): ChatMessageEntry {
  const cached = entries.get(message);
  if (cached) return cached;
  const raw = message.projectionInfo ?? {};
  const nativeType = text(raw.nativeType) || text(raw.type);
  const info = { ...raw, id: message.id, sessionID: text(raw.sessionID), role: message.role === 'compaction' ? 'assistant' : message.role,
    metadata: message.role === 'assistant' ? undefined : raw.metadata,
    ...(nativeType ? { nativeType } : {}), ...(message.role === 'compaction' ? { clientRole: 'compaction' } : {}),
    modelID: message.modelID, providerID: message.providerID, agent: message.agent,
    model: { modelID: message.modelID, providerID: message.providerID, variant: message.variant },
    finish: message.finish, error: raw.error || (message.error ? { message: message.error } : undefined), time: message.time ?? {}, tokens: message.tokens };
  let parts = sourceParts(message).map((source, index) => projectPart(message, source, index).projection);
  if (nativeType === 'synthetic') parts = parts.map(part => ({ ...part, synthetic: true }));
  if (nativeType === 'shell') parts = [{ id: `${message.id}:text:0`, sessionID: info.sessionID, messageID: message.id, type: 'text', text: text(raw.command), shellAction: { command: text(raw.command), output: text(record(raw.output).output), status: raw.status === 'running' ? 'running' : raw.exit === 0 ? 'completed' : 'error' } } as Part];
  const entry = getNormalizedMessageForDisplay({ info: info as ChatMessageEntry['info'], parts });
  entries.set(message, entry);
  return entry;
}
export function nativeMessageRole(message: Message): string {
  const info = nativeMessageEntry(message).info;
  return info.clientRole ?? info.role;
}
export function nativeRowTurns(rows: readonly NativeBodyRow[]): TurnRecord[] {
  const turns = new Set<TurnRecord>();
  for (const row of rows) if (row.turn) turns.add(row.turn);
  return [...turns];
}
/** Never fabricate a merged Message id. Header and actions retain real source records. */
export function nativeBodyRows(messages: readonly Message[], previousRows: NativeBodyRow[] = [], assistantID?: string, changes?: { sessionDirectory: string; workspaceDirectories: readonly string[]; retainSettledChanges?: boolean }): NativeBodyRow[] {
  const rows: NativeBodyRow[] = [];
  if (assistantID) {
    const previous = new Map(previousRows.map(row => [row.key, row]));
    const visible = messages.filter(message => message.error || contactParts(message).length > 0);
    const replies = assistantReplyExcerpts(visible, assistantID);
    const dates = visible.map(contactDate);
    const result = visible.map((message, index) => {
      const prior = previous.get(message.id), excerpt = replies.get(message.id);
      const day = dates[index];
      const joinedBefore = sameContactSender(visible[index - 1], message) && (!day || !dates[index - 1] || sameContactLocalDay(day, dates[index - 1]!));
      const joinedAfter = sameContactSender(message, visible[index + 1]) && (!day || !dates[index + 1] || sameContactLocalDay(day, dates[index + 1]!));
      const date = day && (!dates[index - 1] || !sameContactLocalDay(day, dates[index - 1]!)) ? day.getTime() : undefined;
      if (prior?.head === message && prior.contactReplies?.get(message.id) === excerpt && prior.contact?.date === date
        && prior.contact?.joinedBefore === joinedBefore && prior.contact?.joinedAfter === joinedAfter) return prior;
      return { key: message.id, head: message, tail: message, messages: [message], isLastTurn: false,
        contact: { date, joinedBefore, joinedAfter },
        ...(excerpt === undefined ? {} : { contactReplies: new Map([[message.id, excerpt]]) }) };
    });
    return result.length === previousRows.length && result.every((row, index) => row === previousRows[index]) ? previousRows : result;
  }
  const entries = messages.map(nativeMessageEntry);
  const previousProjection = previousRows.length ? projectTurnIndexes(nativeRowTurns(previousRows)) : undefined;
  const projection = projectTurnRecords(entries, { showTextJustificationActivity: true, showTurnChangedFiles: !!changes,
    sessionDirectory: changes?.sessionDirectory, workspaceDirectories: changes?.workspaceDirectories, previousProjection });
  const sourceByID = new Map<string, Message>();
  for (const message of messages) sourceByID.set(message.id, message);
  const timeline = splitTimelineRenderEntries({ messages: entries, turns: projection.turns,
    ungroupedMessageIds: projection.ungroupedMessageIds ?? new Set(), streamingTurns: [], lastTurnId: projection.turns.at(-1)?.turnId ?? null });
  for (const item of timeline.tail.length ? timeline.history.concat(timeline.tail) : timeline.history) {
    if (item.kind === 'ungrouped') {
      const message = sourceByID.get(item.message.info.id)!;
      rows.push({ key: message.id, head: message, tail: message, messages: [message], isLastTurn: false });
      continue;
    }
    const projected = item.turn;
    const prior = changes?.retainSettledChanges && !projected.diffStats?.hasDiffs && !projected.turnIdleOutcome
      ? previousProjection?.indexes.turnById.get(projected.turnId) : undefined;
    // An idle marker on a newly loaded older page can disable the legacy diff
    // fallback globally. Keep the settled diff for the exact same turn content.
    const turn = prior?.turnDiffFromMessageId && !prior.turnIdleOutcome && prior.messages === projected.messages
      && prior.completionDisposition === projected.completionDisposition && projected.completionDisposition === 'normal'
      ? prior : projected;
    for (const entry of turn.messages) {
      const message = sourceByID.get(entry.messageId)!;
      if (entry.message.info.nativeType === 'synthetic' && !isRestartNotice(entry.message.info) && normalizeUserDisplayParts(entry.message.parts).length === 0) continue;
      const previous = rows.at(-1);
      if (entry.role === 'assistant' && previous && nativeMessageRole(previous.head) === 'assistant' && previous.turn === turn) {
        previous.messages.push(message); previous.tail = message;
      } else rows.push({ key: message.id, head: message, tail: message, messages: [message], startedAt: turn.startedAt, isLastTurn: item.isLastTurn, turn });
    }
  }
  const previousByMessage = new Map<string, NativeBodyRow>();
  for (const row of previousRows) {
    for (const message of row.messages) previousByMessage.set(message.id, row);
  }
  const usedKeys = new Set<string>();
  const stable = rows.map(row => {
    const previous = previousByMessage.get(row.head.id) ?? row.messages.map(message => previousByMessage.get(message.id)).find(Boolean);
    if (!previous || usedKeys.has(previous.key)) return row;
    // A split keeps the old key only on the fragment containing its identity.
    if (row.head.id !== previous.key && sourceByID.has(previous.key) && !row.messages.some(message => message.id === previous.key)) return row;
    usedKeys.add(previous.key);
    row.key = previous.key;
    return row.turn === previous.turn && row.startedAt === previous.startedAt && row.isLastTurn === previous.isLastTurn && row.messages.length === previous.messages.length && row.messages.every((message, index) => message === previous.messages[index]) ? previous : row;
  });
  return stable.length === previousRows.length && stable.every((row, index) => row === previousRows[index]) ? previousRows : stable;
}
function sourceParts(message: Message): Row[] {
  if (message.role === 'compaction') {
    const checkpoint = getSessionCompactionCard(message.content);
    if (checkpoint) return [checkpoint];
    const raw = message.cards.find(card => card.type === 'compaction');
    if (raw) return normalizeSessionProjectionMessage(text(message.projectionInfo?.sessionID), { ...raw, id: message.id })?.parts ?? [raw];
  }
  const files = message.files.filter(part => !message.content?.includes(part)).map(part => ({ ...part, type: 'file' }));
  if (message.content?.length) return [...message.content, ...message.cards.filter(part => !message.content!.includes(part)), ...files];
  // Legacy/contact records have no raw content order. Never use this fallback when it exists.
  return [...(message.text ? [{ type: 'text', text: message.text }] : []), ...(message.reasoning ? [{ type: 'reasoning', text: message.reasoning }] : []), ...message.tools, ...message.cards, ...files];
}
const contactEntries = new WeakMap<Message, NativeBodyPart[]>();
function contactDate(message: Message) {
  const timestamp = message.time?.created ?? message.contextRaw?.createdAt;
  const date = typeof timestamp === 'number' ? new Date(timestamp) : undefined;
  return date && Number.isFinite(date.getTime()) ? date : undefined;
}
function sameContactSender(left?: Message, right?: Message) {
  if (!left || !right || left.error || right.error) return false;
  const a = left.contextRaw, b = right.contextRaw;
  return !!a?.turnID && a.turnID === b?.turnID && left.role === right.role && a.role === b?.role && a.fromAssistantID === b?.fromAssistantID;
}
export function contactParts(message: Message): NativeBodyPart[] {
  const cached = contactEntries.get(message);
  if (cached) return cached;
  const parts = sourceParts(message).flatMap((source, index) => {
    if (source.type === 'card' && ['session', 'assistant', 'schedule'].includes(text(source.cardType)) || source.type === 'file') return [projectPart(message, source, index)];
    const body = text(source.text).trim();
    return source.type === 'text' && body && !/^(?:yuri|oc)\.settle\./.test(body) ? [projectPart(message, source, index)] : [];
  });
  contactEntries.set(message, parts);
  return parts;
}
function projectPart(message: Message, source: Row, index: number): NativeBodyPart {
  const key = `${message.id}:${text(source.id) || `${text(source.type)}:${typeof source.ordinal === 'number' ? source.ordinal : index}`}`;
  const base = { id: key, messageID: message.id, sessionID: '' };
  let projection: Part;
  if (source.type === 'text') projection = { ...source, ...base, type: 'text', text: text(source.text) };
  else if (source.type === 'reasoning') projection = { ...source, ...base, type: 'reasoning', text: text(source.text) };
  else if (source.type === 'tool') {
    const state = record(source.state);
    const rawTool = text(source.name).trim() || text(source.tool).trim();
    const toolName = normalizeContextToolName(rawTool) ? (normalizeProjectionToolName(rawTool) ?? rawTool) : 'tool';
    projection = { ...source, ...base, type: 'tool', callID: text(source.callID) || key, tool: toolName, state: { ...state, status: text(state.status), input: state.input, ...(source.time !== undefined ? { time: projectionToolTime(source.time) } : {}) }, metadata: record(source.metadata) };
  } else if (source.type === 'file') projection = { ...source, ...base, type: 'file', mime: text(source.mime), url: text(source.url) || text(source.uri) };
  else projection = { ...source, ...base } as Part;
  return { key, messageID: message.id, source, projection };
}
const isTaskPart = (part: NativeBodyPart) => part.projection.type === 'tool' && isTaskToolName(part.projection.tool);
function nodes(parts: NativeBodyPart[], live: boolean): NativeBodyNode[] {
  const result: NativeBodyNode[] = [];
  const successor: boolean[] = [];
  successor[parts.length] = false;
  for (let index = parts.length - 1; index >= 0; index--) {
    const part = parts[index]!.projection;
    successor[index] = successor[index + 1]! || isProcessSuccessorPart({ type: part.type, toolName: part.type === 'tool' ? part.tool : undefined });
  }
  for (let index = 0; index < parts.length;) {
    const part = parts[index]!;
    if (part.projection.type === 'tool' && isProcessGroupTool(part.projection.tool)) {
      const group = collectConsecutiveProcessTools(parts, index, entry => entry.projection.type === 'tool' ? entry.projection.tool : undefined);
      const projected = group.items.map(part => part.projection);
      const following = successor[group.end]!;
      result.push({ kind: 'process', key: `process:${part.key}`, parts: group.items,
        active: isProcessGroupActive({ parts: projected, hasFollowingOtherType: following, isTurnLive: live }),
        counts: summarizeProcessTools(projected.map(part => part.type === 'tool' ? part.tool : '')), diffs: summarizeUsedToolDiffs(projected) });
      index = group.end;
    } else if (part.projection.type === 'tool' && isSkillGroupTool(part.projection.tool)) {
      const group = collectConsecutiveSkillTools(parts, index, entry => entry.projection.type === 'tool' ? entry.projection.tool : undefined);
      result.push({ kind: 'skill', key: `skill:${part.key}`, parts: group.items,
        active: group.items.some(entry => isToolPartActive(entry.projection)), names: summarizeSkillNames(group.items.map(entry => getSkillNameFromToolPart(entry.projection))) });
      index = group.end;
    } else if (isTaskPart(part)) {
      let end = index + 1;
      while (end < parts.length && isTaskPart(parts[end]!)) end++;
      if (end - index > 1) result.push({ kind: 'agents', key: `agents:${part.key}`, parts: parts.slice(index, end) });
      else result.push({ kind: 'part', key: part.key, part });
      index = end;
    } else { result.push({ kind: 'part', key: part.key, part }); index++; }
  }
  return result;
}
export function nativeBodyPlan(row: NativeBodyRow, options: { live?: boolean; showReasoning?: boolean; mode?: 'sorted' | 'live'; activityMode?: 'collapsed' | 'summary' } = {}) {
  const all = row.messages.flatMap(message => {
    const source = new Map(sourceParts(message).map((part, index) => { const projected = projectPart(message, part, index); return [projected.key, projected] as const; }));
    const entry = nativeMessageEntry(message);
    const parts = nativeMessageRole(message) === 'user' ? normalizeUserDisplayParts(entry.parts) : entry.parts;
    return parts.map(projection => {
      const original = source.get(projection.id);
      const originalSource = original?.source ?? projection as unknown as Row;
      return { key: projection.id, messageID: message.id, projection,
        source: projection.type === 'text' && projection.text !== originalSource.text ? { ...originalSource, text: projection.text } : originalSource };
    });
  });
  const visible = all.filter(part => {
    if (part.source.type === 'text') return hasVisibleText(text(part.source.text));
    if (part.source.type === 'reasoning') return options.showReasoning !== false && hasVisibleText(text(part.source.text));
    return !['step-start', 'step-finish'].includes(text(part.source.type));
  });
  const turn = row.turn ?? projectTurnRecords(row.messages.map(nativeMessageEntry), { showTextJustificationActivity: true }).turns[0];
  const activityIDs = new Set(turn?.activityParts.map(part => part.part.id));
  const rowMessageIDs = new Set(row.messages.map(message => message.id));
  const rowActivity = turn?.activityParts.filter(part => rowMessageIDs.has(part.messageId)) ?? [];
  const compaction = turn?.activityPresentationKind === 'compaction' && nativeMessageRole(row.head) !== 'compaction';
  const hasCompactionPlaceholder = compaction && !turn.assistantMessages.length && (turn.completionDisposition !== 'active' || row.isLastTurn && options.live === true);
  const hasActivity = options.mode !== 'live' && (hasCompactionPlaceholder || nativeMessageRole(row.head) === 'assistant' && !!(compaction || rowActivity.length));
  const activityParts = hasActivity ? visible.filter(part => activityIDs.has(part.key)) : [];
  const inline = hasActivity ? visible.filter(part => !activityIDs.has(part.key)) : visible;
  const confirmed = turn?.hasConfirmedFinalBody ?? false;
  const disposition = turn?.completionDisposition ?? 'abnormal';
  const presentation = resolveTurnActivityPresentation({ completionDisposition: disposition, isLastTurn: row.isLastTurn, sessionIsWorking: options.live === true });
  const live = presentation.completionDisposition === 'active';
  const expansion = resolveActivityExpansionDisposition({ isLastTurn: row.isLastTurn, turnCompletionDisposition: disposition, headerPresentationDisposition: presentation.completionDisposition, hasAssistantMessages: (turn?.assistantMessages.length ?? 0) > 0 });
  let inlineNodes: NativeBodyNode[];
  if (options.mode === 'live') {
    const byMessage = new Map<string, NativeBodyPart[]>();
    for (const part of inline) {
      const bucket = byMessage.get(part.messageID);
      if (bucket) bucket.push(part); else byMessage.set(part.messageID, [part]);
    }
    inlineNodes = [...byMessage.values()].flatMap(parts => nodes(parts, live));
  } else inlineNodes = nodes(inline, live);
  return { activity: nodes(activityParts, live), inline: inlineNodes, hasActivity: hasActivity && (compaction || rowActivity.length > 0), compaction, active: live, foldInline: compaction && options.mode !== 'live',
    header: { agents: activityTaskAvatarSeeds(rowActivity), diffs: summarizeUsedToolDiffs(rowActivity.filter(part => part.kind === 'tool').map(part => part.part)) },
    materializationMessageIDs: slimActivityMessageIds(rowActivity),
    locked: live, defaultExpanded: (row.isLastTurn && options.live === true) || resolveDefaultActivityExpanded(expansion, options.activityMode ?? 'collapsed', { isLastTurn: row.isLastTurn, hasConfirmedFinalBody: confirmed }),
    durationMs: turn?.durationMs };
}
