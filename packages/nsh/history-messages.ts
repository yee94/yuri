import { messageFrom, record, text, type Message, type Row } from './model';
import { mergeTranscriptOrder } from '../ui/src/sync/transcript-order';
import { projectionToolOutput, projectionToolTime } from '../ui/src/sync/session-tool-content';

const TERMINAL_TOOL_STATUSES = new Set(['completed', 'error', 'failed', 'aborted', 'timeout', 'cancelled']), isBodyPart = (p: Row) => p.type === 'text' || p.type === 'reasoning';
const toolStatusRank = (s: string) => { const n = s.trim().toLowerCase(); return TERMINAL_TOOL_STATUSES.has(n) ? 3 : n === 'running' ? 2 : n === 'pending' || n === 'streaming' ? 1 : 0; };
const hasRichToolInput = (v: unknown) => typeof v === 'string' ? v.length > 0 : !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0;
const toolPartKeys = (part: Row) => { const id = text(part.id), callID = text(part.callID); return id && callID && callID !== id ? [id, callID] : id ? [id] : callID ? [callID] : []; };
const projectContentFields = (content: Row[]) => ({ content, text: content.filter(p => p.type === 'text').map(p => text(p.text)).join('\n\n'), reasoning: content.filter(p => p.type === 'reasoning').map(p => text(p.text)).join('\n'), tools: content.filter(p => p.type === 'tool') });
const indexLiveTools = <V,>(parts: readonly Row[], valueOf: (p: Row, i: number) => V) => { const map = new Map<string, V>(); parts.forEach((p, i) => { if (p.type === 'tool') for (const k of toolPartKeys(p)) if (!map.has(k)) map.set(k, valueOf(p, i)); }); return map; };
function mergeOpenToolPart(incoming: Row, live: Row): Row {
  const incState = record(incoming.state), liveState = record(live.state), name = text(live.name).trim() || text(live.tool).trim() || text(incoming.name).trim() || text(incoming.tool).trim();
  const incStatus = text(incState.status), liveStatus = text(liveState.status), liveHigher = toolStatusRank(liveStatus) >= toolStatusRank(incStatus), status = liveHigher ? (liveStatus || incStatus) : incStatus;
  const input = hasRichToolInput(liveState.input) ? liveState.input : hasRichToolInput(incState.input) ? incState.input : incState.input !== undefined ? incState.input : (liveHigher && liveState.input !== '' ? liveState.input : undefined);
  const liveOut = projectionToolOutput(liveState), liveHasOut = typeof liveOut === 'string' && liveOut.length > 0, liveHasContent = Array.isArray(liveState.content) && liveState.content.length > 0;
  const incMeta = record(incState.metadata), liveMeta = record(liveState.metadata), metadata = Object.keys(incMeta).length || Object.keys(liveMeta).length ? { ...incMeta, ...liveMeta } : undefined;
  const incClock = incoming.time !== undefined ? projectionToolTime(incoming.time) : record(incState.time), liveClock = live.time !== undefined ? projectionToolTime(live.time) : record(liveState.time);
  const start = typeof liveClock.start === 'number' ? liveClock.start : typeof incClock.start === 'number' ? incClock.start : undefined, end = typeof liveClock.end === 'number' ? liveClock.end : typeof incClock.end === 'number' ? incClock.end : undefined;
  const time = start !== undefined || end !== undefined ? { ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) } : undefined;
  const error = liveState.error ?? incState.error, { content: incContent, ...incRest } = incState, { input: _li, ...liveRest } = liveState, { slim: _s, time: _it, ...incBase } = incoming, { time: _lt, ...liveBase } = live;
  return { ...incBase, ...liveBase, ...(name ? { name } : {}), state: { ...incRest, ...liveRest, ...(status ? { status } : {}), ...(input !== undefined ? { input } : {}), ...(liveHasOut ? {} : incState.output !== undefined ? { output: incState.output } : {}), ...(!liveHasOut && !liveHasContent && Array.isArray(incContent) ? { content: incContent } : {}), ...(error !== undefined ? { error } : {}), ...(metadata ? { metadata } : {}), ...(time ? { time } : {}) } };
}
/** Backfill authoritative identity, earlier parts, and missing tool names from GET under a newer live stream overlay. */
export function reconcileStreamOverlay(incoming: Message, live: Message): Message {
  if (incoming === live || incoming.role !== 'assistant' || live.role !== 'assistant' || incoming.id !== live.id || !Array.isArray(live.content)) return live;
  const incomingParts = incoming.content ?? [], liveParts = live.content ?? [], liveByBody = new Map<string, number>(), liveByTool = indexLiveTools(liveParts, (_p, i) => i), consumed = new Set<number>(), content: Row[] = [];
  const nextOrd = (ord: { text: number; reasoning: number }, p: Row) => { const k = p.type as 'text' | 'reasoning', n = typeof p.ordinal === 'number' ? p.ordinal : ord[k]; ord[k] = Math.max(ord[k], n + 1); return `${k}:${n}`; };
  const liveOrd = { text: 0, reasoning: 0 }, incOrd = { text: 0, reasoning: 0 };
  liveParts.forEach((p, i) => { if (isBodyPart(p)) liveByBody.set(nextOrd(liveOrd, p), i); });
  for (const part of incomingParts) {
    if (isBodyPart(part)) { const i = liveByBody.get(nextOrd(incOrd, part)); if (i !== undefined && !consumed.has(i)) { consumed.add(i); const lp = liveParts[i]!; content.push(text(lp.text).length > 0 || lp.streamEnded === true || !text(part.text).length ? lp : part); } else content.push(part); }
    else if (part.type === 'tool') { const i = toolPartKeys(part).map(k => liveByTool.get(k)).find(idx => idx !== undefined && !consumed.has(idx)); if (i !== undefined) { consumed.add(i); content.push(mergeOpenToolPart(part, liveParts[i]!)); } else content.push(part); }
    else content.push(part);
  }
  liveParts.forEach((p, i) => { if (!consumed.has(i)) content.push(p); });
  const pick = <K extends 'modelID' | 'providerID' | 'modelName' | 'variant' | 'agent'>(k: K) => (live[k] || incoming[k] ? { [k]: live[k] || incoming[k] } : {});
  const merged: Message = {
    ...incoming, ...live, ...pick('modelID'), ...pick('providerID'), ...pick('modelName'), ...pick('variant'), ...pick('agent'),
    ...(incoming.time || live.time ? { time: { ...incoming.time, ...live.time } } : {}), ...(live.tokens || incoming.tokens ? { tokens: live.tokens ?? incoming.tokens } : {}),
    ...(incoming.projectionInfo || live.projectionInfo ? { projectionInfo: { ...incoming.projectionInfo, ...live.projectionInfo } } : {}),
    contextRaw: live.contextOrigin === 'stream' && incoming.contextRaw ? incoming.contextRaw : (live.contextRaw ?? incoming.contextRaw),
    ...projectContentFields(content), cards: live.cards.length ? live.cards : incoming.cards, files: live.files.length ? live.files : incoming.files,
  };
  return JSON.stringify(merged) === JSON.stringify(live) ? live : merged;
}
/** History persists streamed text only at its end event, so an unsettled snapshot must not withdraw text already shown live. */
export function retainStreamedBody(live: Message | undefined, incoming: Message): Message {
  if (!live?.content?.length || live === incoming || incoming.role !== 'assistant' || incoming.finish || incoming.error || incoming.time?.completed !== undefined) return incoming;
  const key = (p: Row) => `${p.type}:${p.ordinal}`, shown = new Map(live.content.filter(p => isBodyPart(p) && text(p.text)).map(p => [key(p), p])), liveTools = indexLiveTools(live.content, p => p);
  if (!shown.size && !liveTools.size) return incoming;
  let changed = false;
  const content = (incoming.content ?? []).map(part => {
    if (isBodyPart(part)) {
      const old = shown.get(key(part)); if (!old) return part; shown.delete(key(part));
      const val = text(part.text), streamed = text(old.text);
      if (streamed.length <= val.length || !streamed.startsWith(val)) return part;
      changed = true; return { ...part, text: streamed, ...(old.streamEnded === true ? { streamEnded: true } : {}) };
    }
    if (part.type === 'tool') { const old = toolPartKeys(part).map(k => liveTools.get(k)).find(Boolean), merged = old ? mergeOpenToolPart(part, old) : undefined; if (merged && JSON.stringify(merged) !== JSON.stringify(part)) { changed = true; return merged; } }
    return part;
  });
  // The snapshot predates a streamed part entirely; inserting it would guess its place among tools.
  return shown.size ? live : changed ? { ...incoming, ...projectContentFields(content) } : incoming;
}
/** A slim summary may update metadata, but must not erase a previously exact-filled settled body. */
function retainFullActivity(previous: Message | undefined, incoming: Message): Message {
  return retainFullFiles(previous, retainFullContent(previous, incoming));
}
/** Native user attachments live in `files`; keep exact-filled bytes when a later slim page lists the same attachments. */
function retainFullFiles(previous: Message | undefined, incoming: Message): Message {
  if (!previous || !incoming.files.some(f => f.slim === true) || incoming.content?.some(p => p.type === 'file' && p.slim === true)) return incoming;
  if (previous.files.length !== incoming.files.length || previous.files.some(f => f.slim === true)) return incoming;
  return { ...incoming, files: previous.files };
}
function retainFullContent(previous: Message | undefined, incoming: Message): Message {
  if (!previous?.content?.length || !incoming.content?.some(p => p.slim === true)) return incoming;
  const key = (p: Row, i: number) => String(p.id || `${p.type}:${p.ordinal ?? i}`), known = new Map(previous.content.map((p, i) => [key(p, i), p]));
  let changed = false;
  const content = incoming.content.map((part, i) => {
    const old = known.get(key(part, i)); if (part.slim !== true || !old || old.slim === true || old.type !== part.type) return part;
    const nextState = record(part.state), oldState = record(old.state);
    if (JSON.stringify(part.time ?? nextState.time) !== JSON.stringify(old.time ?? oldState.time) || part.type === 'tool' && (nextState.status !== oldState.status || !['completed', 'error'].includes(String(nextState.status)))) return part;
    const { slim: _, ...summary } = part; changed = true;
    return { ...old, ...summary, ...(part.type === 'tool' ? { state: { ...oldState, ...nextState, ...('input' in oldState ? { input: oldState.input } : {}), ...(oldState.metadata || nextState.metadata ? { metadata: { ...record(oldState.metadata), ...record(nextState.metadata) } } : {}) } } : {}) };
  });
  if (!changed) return incoming;
  const parsed = messageFrom({ id: incoming.id, type: incoming.role, content, files: incoming.files.filter(f => !incoming.content!.includes(f)) })!;
  return { ...incoming, content: parsed.content, text: incoming.text || parsed.text, reasoning: parsed.reasoning, tools: parsed.tools, cards: parsed.cards, files: parsed.files };
}
/** Reconcile identity independently of order; a no-op read publishes nothing new. */
export function stableHistoryMessages(previous: Message[], incoming: Message[]): Message[] {
  const known = new Map(previous.map(m => [m.id, m])), seen = new Set<string>(), next: Message[] = [];
  for (const m of incoming) { if (seen.has(m.id)) continue; seen.add(m.id); const old = known.get(m.id), full = retainFullActivity(old, m); next.push(old && (old === full || JSON.stringify(old) === JSON.stringify(full)) ? old : full); }
  return next.length === previous.length && next.every((m, i) => m === previous[i]) ? previous : next;
}
/** Page order is authority. Disjoint pages need an explicit older/newer placement. */
export function mergeHistoryMessages(previous: Message[], incoming: Message[], older = false): Message[] {
  if (!incoming.length) return previous;
  const known = new Map(previous.map(m => [m.id, m])), order = incoming.some(m => known.has(m.id)) ? mergeTranscriptOrder(previous.map(m => m.id), incoming.map(m => m.id)) : (older ? [...incoming, ...previous] : [...previous, ...incoming]).map(m => m.id);
  for (const m of incoming) if (!older || !known.has(m.id)) known.set(m.id, m);
  return stableHistoryMessages(previous, order.map(id => known.get(id)!));
}
