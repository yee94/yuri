import { messageFrom, record, text, type Message, type Row } from './model';
import { mergeTranscriptOrder } from '../ui/src/sync/transcript-order';
import { projectionToolOutput, projectionToolTime } from '../ui/src/sync/session-tool-content';

function toolStatusRank(status: string): number {
  const normalized = status.trim().toLowerCase();
  if (['completed', 'error', 'failed', 'aborted', 'timeout', 'cancelled'].includes(normalized)) return 3;
  if (normalized === 'running') return 2;
  if (normalized === 'pending' || normalized === 'streaming') return 1;
  return 0;
}

function hasRichToolInput(value: unknown): boolean {
  if (typeof value === 'string') return value.length > 0;
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
}

function toolPartKeys(part: Row): string[] {
  const keys: string[] = [];
  const id = text(part.id), callID = text(part.callID);
  if (id) keys.push(id);
  if (callID && callID !== id) keys.push(callID);
  return keys;
}

function mergeOpenToolPart(incoming: Row, live: Row): Row {
  const incomingState = record(incoming.state), liveState = record(live.state);
  const incomingName = text(incoming.name).trim() || text(incoming.tool).trim();
  const liveName = text(live.name).trim() || text(live.tool).trim();
  const name = liveName || incomingName;
  const incomingStatus = text(incomingState.status), liveStatus = text(liveState.status);
  const status = toolStatusRank(liveStatus) >= toolStatusRank(incomingStatus) ? (liveStatus || incomingStatus) : incomingStatus;
  const input = hasRichToolInput(liveState.input) ? liveState.input
    : hasRichToolInput(incomingState.input) ? incomingState.input
    : incomingState.input !== undefined ? incomingState.input
    : (toolStatusRank(liveStatus) >= toolStatusRank(incomingStatus) && liveState.input !== '' ? liveState.input : undefined);
  const liveOutput = projectionToolOutput(liveState);
  const liveHasOutput = typeof liveOutput === 'string' && liveOutput.length > 0;
  const liveHasContent = Array.isArray(liveState.content) && liveState.content.length > 0;
  const incomingMeta = record(incomingState.metadata), liveMeta = record(liveState.metadata);
  const metadata = Object.keys(incomingMeta).length || Object.keys(liveMeta).length ? { ...incomingMeta, ...liveMeta } : undefined;
  const incomingClock = incoming.time !== undefined ? projectionToolTime(incoming.time) : record(incomingState.time);
  const liveClock = live.time !== undefined ? projectionToolTime(live.time) : record(liveState.time);
  const start = typeof liveClock.start === 'number' ? liveClock.start : (typeof incomingClock.start === 'number' ? incomingClock.start : undefined);
  const end = typeof liveClock.end === 'number' ? liveClock.end : (typeof incomingClock.end === 'number' ? incomingClock.end : undefined);
  const time = start !== undefined || end !== undefined ? { ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) } : undefined;
  const error = liveState.error ?? incomingState.error;
  const { content: incomingContent, ...incomingStateRest } = incomingState;
  const { input: _liveInput, ...liveStateRest } = liveState;
  const nextState: Row = {
    ...incomingStateRest,
    ...liveStateRest,
    ...(status ? { status } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(liveHasOutput ? {} : incomingState.output !== undefined ? { output: incomingState.output } : {}),
    ...(!liveHasOutput && !liveHasContent && Array.isArray(incomingContent) ? { content: incomingContent } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(metadata ? { metadata } : {}),
    ...(time ? { time } : {}),
  };
  const { slim: _incomingSlim, time: _incomingTime, ...incomingBase } = incoming;
  const { time: _liveTime, ...liveBase } = live;
  return { ...incomingBase, ...liveBase, ...(name ? { name } : {}), state: nextState };
}

/** Backfill authoritative identity, earlier parts, and missing tool names from GET under a newer live stream overlay. */
export function reconcileStreamOverlay(incoming: Message, live: Message): Message {
  if (incoming === live || incoming.role !== 'assistant' || live.role !== 'assistant' || incoming.id !== live.id || !Array.isArray(live.content)) return live;
  const incomingParts = incoming.content ?? [], liveParts = live.content ?? [];
  const liveByBody = new Map<string, number>();
  const liveByTool = new Map<string, number>();
  const liveOrdinals = { text: 0, reasoning: 0 };
  liveParts.forEach((part, index) => {
    if (part.type === 'text' || part.type === 'reasoning') {
      const ordinal = typeof part.ordinal === 'number' ? part.ordinal : liveOrdinals[part.type];
      liveOrdinals[part.type] = Math.max(liveOrdinals[part.type], ordinal + 1);
      liveByBody.set(`${part.type}:${ordinal}`, index);
    } else if (part.type === 'tool') {
      for (const key of toolPartKeys(part)) if (!liveByTool.has(key)) liveByTool.set(key, index);
    }
  });
  const consumed = new Set<number>();
  const incomingOrdinals = { text: 0, reasoning: 0 };
  const content: Row[] = [];
  for (const part of incomingParts) {
    if (part.type === 'text' || part.type === 'reasoning') {
      const ordinal = typeof part.ordinal === 'number' ? part.ordinal : incomingOrdinals[part.type];
      incomingOrdinals[part.type] = Math.max(incomingOrdinals[part.type], ordinal + 1);
      const liveIndex = liveByBody.get(`${part.type}:${ordinal}`);
      if (liveIndex !== undefined && !consumed.has(liveIndex)) {
        consumed.add(liveIndex);
        const livePart = liveParts[liveIndex]!;
        content.push(text(livePart.text).length > 0 || livePart.streamEnded === true || text(part.text).length === 0 ? livePart : part);
      } else {
        content.push(part);
      }
      continue;
    }
    if (part.type === 'tool') {
      const liveIndex = toolPartKeys(part).map(key => liveByTool.get(key)).find(index => index !== undefined && !consumed.has(index));
      if (liveIndex !== undefined) {
        consumed.add(liveIndex);
        content.push(mergeOpenToolPart(part, liveParts[liveIndex]!));
      } else {
        content.push(part);
      }
      continue;
    }
    content.push(part);
  }
  liveParts.forEach((part, index) => { if (!consumed.has(index)) content.push(part); });
  const mergedTime = incoming.time || live.time ? { ...incoming.time, ...live.time } : undefined;
  const mergedProjectionInfo = incoming.projectionInfo || live.projectionInfo
    ? { ...incoming.projectionInfo, ...live.projectionInfo } : undefined;
  const merged: Message = {
    ...incoming,
    ...live,
    ...(live.modelID || incoming.modelID ? { modelID: live.modelID || incoming.modelID } : {}),
    ...(live.providerID || incoming.providerID ? { providerID: live.providerID || incoming.providerID } : {}),
    ...(live.modelName || incoming.modelName ? { modelName: live.modelName || incoming.modelName } : {}),
    ...(live.variant || incoming.variant ? { variant: live.variant || incoming.variant } : {}),
    ...(live.agent || incoming.agent ? { agent: live.agent || incoming.agent } : {}),
    ...(mergedTime ? { time: mergedTime } : {}),
    ...(live.tokens || incoming.tokens ? { tokens: live.tokens ?? incoming.tokens } : {}),
    ...(mergedProjectionInfo ? { projectionInfo: mergedProjectionInfo } : {}),
    contextRaw: live.contextOrigin === 'stream' && incoming.contextRaw ? incoming.contextRaw : (live.contextRaw ?? incoming.contextRaw),
    content,
    text: content.filter(part => part.type === 'text').map(part => text(part.text)).join('\n\n'),
    reasoning: content.filter(part => part.type === 'reasoning').map(part => text(part.text)).join('\n'),
    tools: content.filter(part => part.type === 'tool'),
    cards: live.cards.length ? live.cards : incoming.cards,
    files: live.files.length ? live.files : incoming.files,
  };
  return JSON.stringify(merged) === JSON.stringify(live) ? live : merged;
}

/** History persists streamed text only at its end event, so an unsettled snapshot must not withdraw text already shown live. */
export function retainStreamedBody(live: Message | undefined, incoming: Message): Message {
  if (!live?.content?.length || live === incoming || incoming.role !== 'assistant' || incoming.finish || incoming.error || incoming.time?.completed !== undefined) return incoming;
  const body = (part: Row) => part.type === 'text' || part.type === 'reasoning';
  const key = (part: Row) => `${part.type}:${part.ordinal}`;
  const shown = new Map(live.content.filter(part => body(part) && text(part.text)).map(part => [key(part), part]));
  const liveTools = new Map<string, Row>();
  for (const part of live.content) {
    if (part.type !== 'tool') continue;
    for (const toolKey of toolPartKeys(part)) if (!liveTools.has(toolKey)) liveTools.set(toolKey, part);
  }
  if (!shown.size && !liveTools.size) return incoming;
  let changed = false;
  const content = (incoming.content ?? []).map(part => {
    if (body(part)) {
      const old = shown.get(key(part));
      if (!old) return part;
      shown.delete(key(part));
      const value = text(part.text), streamed = text(old.text);
      if (streamed.length <= value.length || !streamed.startsWith(value)) return part;
      changed = true;
      return { ...part, text: streamed, ...(old.streamEnded === true ? { streamEnded: true } : {}) };
    }
    if (part.type === 'tool') {
      const old = toolPartKeys(part).map(toolKey => liveTools.get(toolKey)).find(Boolean);
      if (!old) return part;
      const merged = mergeOpenToolPart(part, old);
      if (JSON.stringify(merged) === JSON.stringify(part)) return part;
      changed = true;
      return merged;
    }
    return part;
  });
  // The snapshot predates a streamed part entirely; inserting it would guess its place among tools.
  if (shown.size) return live;
  if (!changed) return incoming;
  return { ...incoming, content,
    text: content.filter(part => part.type === 'text').map(part => text(part.text)).join('\n\n'),
    reasoning: content.filter(part => part.type === 'reasoning').map(part => text(part.text)).join('\n'),
    tools: content.filter(part => part.type === 'tool') };
}

/** A slim summary may update metadata, but must not erase a previously exact-filled settled body. */
function retainFullActivity(previous: Message | undefined, incoming: Message): Message {
  if (!previous?.content?.length || !incoming.content?.some(part => part.slim === true)) return incoming;
  const key = (part: Row, index: number) => String(part.id || `${part.type}:${part.ordinal ?? index}`);
  const known = new Map(previous.content.map((part, index) => [key(part, index), part]));
  let changed = false;
  const content = incoming.content.map((part, index) => {
    const old = known.get(key(part, index));
    if (part.slim !== true || !old || old.slim === true || old.type !== part.type) return part;
    const nextState = record(part.state), oldState = record(old.state);
    if (JSON.stringify(part.time ?? nextState.time) !== JSON.stringify(old.time ?? oldState.time)) return part;
    if (part.type === 'tool' && (nextState.status !== oldState.status || !['completed', 'error'].includes(String(nextState.status)))) return part;
    const { slim: _slim, ...summary } = part;
    changed = true;
    return { ...old, ...summary, ...(part.type === 'tool' ? { state: { ...oldState, ...nextState,
      ...('input' in oldState ? { input: oldState.input } : {}),
      ...(oldState.metadata || nextState.metadata ? { metadata: { ...record(oldState.metadata), ...record(nextState.metadata) } } : {}),
    } } : {}) };
  });
  if (!changed) return incoming;
  const externalFiles = incoming.files.filter(file => !incoming.content!.includes(file));
  const parsed = messageFrom({ id: incoming.id, type: incoming.role, content, files: externalFiles })!;
  return { ...incoming, content: parsed.content, text: incoming.text || parsed.text, reasoning: parsed.reasoning, tools: parsed.tools, cards: parsed.cards, files: parsed.files };
}

/** Reconcile identity independently of order; a no-op read publishes nothing new. */
export function stableHistoryMessages(previous: Message[], incoming: Message[]): Message[] {
  const known = new Map(previous.map(message => [message.id, message]));
  const seen = new Set<string>();
  const next: Message[] = [];
  for (const message of incoming) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    const old = known.get(message.id), full = retainFullActivity(old, message);
    next.push(old && (old === full || JSON.stringify(old) === JSON.stringify(full)) ? old : full);
  }
  return next.length === previous.length && next.every((message, index) => message === previous[index]) ? previous : next;
}

/** Page order is authority. Disjoint pages need an explicit older/newer placement. */
export function mergeHistoryMessages(previous: Message[], incoming: Message[], older = false): Message[] {
  if (!incoming.length) return previous;
  const known = new Map(previous.map(message => [message.id, message]));
  const overlap = incoming.some(message => known.has(message.id));
  const order = overlap
    ? mergeTranscriptOrder(previous.map(message => message.id), incoming.map(message => message.id))
    : (older ? [...incoming, ...previous] : [...previous, ...incoming]).map(message => message.id);
  for (const message of incoming) if (!older || !known.has(message.id)) known.set(message.id, message);
  return stableHistoryMessages(previous, order.map(id => known.get(id)!));
}
