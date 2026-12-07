import type { ChatMessageEntry } from '../ui/src/components/chat/lib/turns/types';
import { projectTurnRecords } from '../ui/src/components/chat/lib/turns/projectTurnRecords';
import { deriveMessageRole } from '../ui/src/components/chat/message/messageRole';
import { computeAssistantTps, computeAssistantTpsByStep, formatAssistantTps, type AssistantTpsInput } from '../ui/src/components/chat/message/assistantTps';
import { computeCacheHitRate } from '../ui/src/stores/utils/tokenUtils';
import { sumContextTokenRecord } from '../ui/src/sync/context-token-baseline';
import { record, text } from './model';

export type ContextUsageEntry = ChatMessageEntry & { contextAuthority?: { origin: 'projection' | 'stream'; slim?: boolean }; contextReceived?: Record<string, unknown> };
export type ContextUsageScope = { hostID: string; generation: number; sessionID: string; directory: string };
export type ContextUsageProvider = { id: string; name?: string; models: { id: string; name?: string; limit?: { context?: number } }[] };
export type ContextUsageSnapshot = { scope: ContextUsageScope; session: { id: string; title?: string; time?: { created?: number } }; /** Canonical raw info+parts, oldest→newest, exactly the loaded Web repository window. */ messages: ContextUsageEntry[]; providers: ContextUsageProvider[] };
export type ContextUsageTokens = { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; total: number };
type Buckets = { user: number; assistant: number; tool: number; other: number };
const zero = (): Buckets => ({ user: 0, assistant: 0, tool: 0, other: 0 });
const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const count = (v: unknown) => finite(v) ? v as number : 0;
const tokenCandidate = (e: ContextUsageEntry) => { const info = record(e.info); return info.tokens !== undefined ? info.tokens : record(e.parts.find(p => record(p).tokens !== undefined)).tokens; };

/** Same legacy number/part fallback as Web overview; the token sum itself stays shared. */
export function contextUsageTokens(entry: ContextUsageEntry): ContextUsageTokens {
  const c = tokenCandidate(entry), src = record(c), cache = record(src.cache);
  const input = count(src.input), output = count(src.output), reasoning = count(src.reasoning), cacheRead = count(cache.read), cacheWrite = count(cache.write);
  return { input, output, reasoning, cacheRead, cacheWrite, total: typeof c === 'number' ? count(c) : sumContextTokenRecord({ input, output, reasoning, cache: { read: cacheRead, write: cacheWrite } }) };
}
export function contextUsageKnownTokens(entry: ContextUsageEntry) {
  const src = tokenCandidate(entry), u = record(src), cache = record(u.cache);
  return { input: finite(u.input), output: finite(u.output), reasoning: finite(u.reasoning), cacheRead: finite(cache.read), cacheWrite: finite(cache.write), total: finite(src) || [u.input, u.output, u.reasoning, cache.read, cache.write].every(finite) };
}

// Web's context composition is explicitly a character/4 estimate, not measured token usage.
const length = (v: unknown): number => typeof v === 'string' ? v.length : typeof v === 'number' || typeof v === 'boolean' ? String(v).length : Array.isArray(v) ? v.reduce((s, i) => s + length(i), 0) : v && typeof v === 'object' ? Object.values(v).reduce<number>((s, i) => s + length(i), 0) : 0;
const firstString = (...vals: unknown[]) => (vals.find(v => typeof v === 'string' && v.trim()) as string) ?? '';

function contribution(entry: ContextUsageEntry) {
  const role = deriveMessageRole(entry.info), bucket: keyof Buckets = role.isUser ? 'user' : role.role === 'assistant' ? 'assistant' : role.role === 'tool' ? 'tool' : 'other', chars = zero();
  for (const part of entry.parts) {
    const p = record(part), call = record(p.call), src = record(p.source);
    if (p.type === 'reasoning') chars.assistant += length(p.text) + length(p.content);
    else if (p.type === 'tool' || bucket === 'tool') chars.tool += length(p.input) + length(p.output) + length(p.error) + length(call.input) + length(call.output) + length(call.error) + length(p.raw) + Math.round(length(p.metadata) * .25) + Math.round(length(p.state) * .1);
    else chars[bucket] += firstString(p.text, p.content, p.value, src.value, record(src.text).value).length;
  }
  const info = record(entry.info);
  return { role: role.role, isUser: role.isUser, chars, tokens: contextUsageTokens(entry), cost: role.role === 'assistant' ? count(info.cost) : 0, known: contextUsageKnownTokens(entry), costKnown: finite(info.cost), partial: entry.contextAuthority?.origin === 'stream' || entry.contextAuthority?.slim === true };
}
type Contribution = ReturnType<typeof contribution>;
type TurnUsage = { ids: string[]; finalID?: string; rate: number | null; generated: number; duration: number; settled: boolean };
export type ContextUsageView = {
  sessionTitle?: string; createdAt: number | null; lastActivityAt: number | null; messagesCount: number; userMessagesCount: number; assistantMessagesCount: number;
  providerModel: { providerName: string; modelName: string; contextLimit: number | null }; tokenBreakdown: ContextUsageTokens; usagePercent: number;
  cacheHitRate: ReturnType<typeof computeCacheHitRate>; totalAssistantCost: number; sessionTpsLabel: string | null; lastAssistantTpsLabel: string | null;
  breakdown: Buckets; breakdownTotal: number; contextLimit: number | null;
};
export const contextUsageScopeKey = (s: ContextUsageScope) => JSON.stringify([s.hostID, s.generation, s.directory, s.sessionID]);
export const contextUsageEntryStructureKey = (e: ContextUsageEntry) => { const info = record(e.info); return JSON.stringify([deriveMessageRole(e.info).role, ...['parentID', 'nativeType', 'clientRole', 'userMessageMarker', 'origin', 'source'].map(f => info[f])]); };

/** Page-local incremental projection. Drafts are not an input; text/token patches touch one turn only. */
export function createContextUsageOwner(scope: ContextUsageScope, options: { showAssistantTps: boolean; current: () => boolean; changed?: () => void }) {
  const captured = Object.freeze({ ...scope }), key = contextUsageScopeKey(captured);
  const entries = new Map<string, ContextUsageEntry>(), contributions = new Map<string, Contribution>(), positions = new Map<string, number>();
  const turnByMessage = new Map<string, string>(), turns = new Map<string, TurnUsage>(), tps = new Map<string, string>();
  let snapshot: Pick<ContextUsageSnapshot, 'session'> | undefined, order: string[] = [], reversed: string[] = [], chars = zero();
  let users = 0, assistants = 0, cost = 0, unknownCosts = 0, partial = 0, contextID: string | undefined, systemID: string | undefined, latestAssistantID: string | undefined;
  let generated = 0, duration = 0, loading = false, error = '', alive = true, showTps = options.showAssistantTps;
  let providerIndex = new Map<string, ContextUsageView['providerModel']>();
  const operations = { messageVisits: 0, turnVisits: 0, resets: 0, jsonBuilds: 0 };
  const current = () => alive && options.current(), notify = () => options.changed?.();
  const clearMaps = () => { entries.clear(); contributions.clear(); positions.clear(); turnByMessage.clear(); turns.clear(); tps.clear(); };
  const add = (v: Contribution, sign: 1 | -1) => {
    for (const b of ['user', 'assistant', 'tool', 'other'] as const) chars[b] += sign * v.chars[b];
    users += sign * Number(v.isUser); assistants += sign * Number(v.role === 'assistant'); cost += sign * v.cost;
    unknownCosts += sign * Number(v.role === 'assistant' && !v.costKnown); partial += sign * Number(v.partial);
  };
  const updateTurn = (id: string, ids: string[]) => {
    const prev = turns.get(id); if (prev?.settled) { generated -= prev.generated; duration -= prev.duration; }
    ids.forEach(mid => tps.delete(mid)); operations.turnVisits += ids.length;
    // Membership was fixed by the initial authoritative projection. Structural changes use reset().
    const turn = projectTurnRecords(ids.map(mid => entries.get(mid)!)).turns[0];
    const steps: AssistantTpsInput[] = (turn?.assistantMessages ?? []).map(({ info }) => ({ createdAt: info.time.created, streamedAt: info.time.streamed, outputTokens: info.tokens?.output, reasoningTokens: info.tokens?.reasoning }));
    const rates = computeAssistantTpsByStep(steps);
    rates.forEach((rate, idx) => { if (rate !== null) tps.set(turn!.assistantMessageIds[idx], formatAssistantTps(rate)); });
    const rate = rates.at(-1) ?? null;
    const next: TurnUsage = { ids, finalID: turn?.assistantMessageIds.at(-1), rate, generated: steps.reduce((s, x) => s + count(x.outputTokens) + count(x.reasoningTokens), 0), duration: steps.reduce((s, x) => s + Math.max(0, (x.streamedAt ?? 0) - (x.createdAt ?? 0)), 0), settled: !!turn && turn.completionDisposition !== 'active' && rate !== null };
    turns.set(id, next);
    if (next.settled) { generated += next.generated; duration += next.duration; }
  };
  const rebuildTurns = (messages: ContextUsageEntry[]) => {
    for (const turn of projectTurnRecords(messages).turns) {
      const ids = [...(turn.userMessage ? [turn.userMessage.info.id] : []), ...turn.assistantMessageIds];
      ids.forEach(mid => turnByMessage.set(mid, turn.turnId));
      updateTurn(turn.turnId, ids);
    }
  };
  const validate = (e: ContextUsageEntry) => { if (!e.info.id || e.info.sessionID !== captured.sessionID) throw new Error('Context overview message escaped captured session'); };
  const updateMarker = (cur: string | undefined, id: string, matches: boolean, findLatest: () => string | undefined) =>
    matches && (!cur || positions.get(id)! >= positions.get(cur)!) ? id : cur === id && !matches ? findLatest() : cur;

  function reset(value: ContextUsageSnapshot) {
    if (!current()) return;
    if (contextUsageScopeKey(value.scope) !== key || value.session.id !== captured.sessionID) throw new Error('Context overview snapshot escaped captured scope');
    const seen = new Set<string>();
    for (const e of value.messages) { validate(e); if (seen.has(e.info.id)) throw new Error('Duplicate context overview message'); seen.add(e.info.id); }
    clearMaps();
    chars = zero(); users = assistants = cost = unknownCosts = partial = generated = duration = 0; contextID = systemID = latestAssistantID = undefined;
    snapshot = { session: value.session }; order = value.messages.map(e => e.info.id); reversed = [...order].reverse(); operations.resets++;
    value.messages.forEach((e, i) => {
      operations.messageVisits++; entries.set(e.info.id, e); positions.set(e.info.id, i);
      const item = contribution(e); contributions.set(e.info.id, item); add(item, 1);
      if (item.role === 'assistant') { latestAssistantID = e.info.id; if (item.tokens.total > 0) contextID = e.info.id; }
      if (item.isUser && typeof record(e.info).system === 'string') systemID = e.info.id;
    });
    providerIndex = new Map();
    for (const p of value.providers) for (const m of p.models) providerIndex.set(JSON.stringify([p.id, m.id]), { providerName: p.name || p.id || '-', modelName: m.name || m.id || '-', contextLimit: typeof m.limit?.context === 'number' ? m.limit.context : null });
    if (showTps) rebuildTurns(value.messages);
    loading = false; error = ''; notify();
  }
  function patch(value: { scope: ContextUsageScope; entries: ContextUsageEntry[] }) {
    if (!current()) return;
    if (!snapshot || contextUsageScopeKey(value.scope) !== key) throw new Error('Context overview patch escaped captured scope');
    for (const e of value.entries) {
      validate(e);
      const before = contributions.get(e.info.id);
      if (!before || before.role !== deriveMessageRole(e.info).role) throw new Error('Structural context overview changes require reset');
      if (contextUsageEntryStructureKey(entries.get(e.info.id)!) !== contextUsageEntryStructureKey(e)) throw new Error('Structural context overview identity changes require reset');
    }
    const dirtyTurns = new Set<string>();
    for (const e of value.entries) {
      if (entries.get(e.info.id) === e) continue;
      operations.messageVisits++; add(contributions.get(e.info.id)!, -1);
      const item = contribution(e); add(item, 1); entries.set(e.info.id, e); contributions.set(e.info.id, item);
      contextID = updateMarker(contextID, e.info.id, item.role === 'assistant' && item.tokens.total > 0, () => reversed.find(id => contributions.get(id)!.role === 'assistant' && contributions.get(id)!.tokens.total > 0));
      systemID = updateMarker(systemID, e.info.id, item.isUser && typeof record(e.info).system === 'string', () => reversed.find(id => contributions.get(id)!.isUser && typeof record(entries.get(id)!.info).system === 'string'));
      const turnID = turnByMessage.get(e.info.id); if (turnID) dirtyTurns.add(turnID);
    }
    dirtyTurns.forEach(id => updateTurn(id, turns.get(id)!.ids));
    error = ''; loading = false; notify();
  }
  function view(): ContextUsageView | undefined {
    if (!snapshot) return;
    const context = contextID ? entries.get(contextID) : undefined;
    const tokens = contextID ? contributions.get(contextID)!.tokens : { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    const pid = text(record(context?.info).providerID), mid = text(record(context?.info).modelID);
    const model = providerIndex.get(JSON.stringify([pid, mid])) ?? { providerName: pid || '-', modelName: mid || '-', contextLimit: null };
    const system = systemID ? text(record(entries.get(systemID)!.info).system) : '';
    const breakdown = { user: order.length ? Math.ceil((chars.user + system.length) / 4) : 0, assistant: Math.ceil(chars.assistant / 4), tool: Math.ceil(chars.tool / 4), other: 0 };
    breakdown.other = Math.max(0, tokens.input - breakdown.user - breakdown.assistant - breakdown.tool);
    const contextTurn = contextID ? turns.get(turnByMessage.get(contextID) ?? '') : undefined;
    const rate = computeAssistantTps([{ createdAt: 0, streamedAt: duration, outputTokens: generated }]);
    return {
      sessionTitle: snapshot.session.title, messagesCount: order.length, userMessagesCount: users, assistantMessagesCount: assistants,
      createdAt: snapshot.session.time?.created ?? entries.get(order[0])?.info.time?.created ?? null,
      lastActivityAt: entries.get(order.at(-1)!)?.info.time?.created ?? snapshot.session.time?.created ?? null,
      providerModel: model, contextLimit: model.contextLimit, tokenBreakdown: tokens,
      usagePercent: model.contextLimit && model.contextLimit > 0 ? Math.min(999, tokens.total / model.contextLimit * 100) : 0,
      cacheHitRate: computeCacheHitRate({ input: tokens.input, cache: { read: tokens.cacheRead, write: tokens.cacheWrite } }), totalAssistantCost: cost,
      sessionTpsLabel: showTps && rate !== null ? formatAssistantTps(rate) : null, lastAssistantTpsLabel: contextTurn?.finalID ? tps.get(contextTurn.finalID) ?? null : null,
      breakdown, breakdownTotal: breakdown.user + breakdown.assistant + breakdown.tool + breakdown.other,
    };
  }
  return {
    scope: captured, reset, patch, view, order: () => reversed, message: (id: string) => entries.get(id), tps: (id: string) => tps.get(id) ?? null,
    known() {
      const latest = contributions.get(contextID ?? latestAssistantID ?? ''), empty = !!snapshot && assistants === 0;
      const tokens = latest?.known ?? { input: empty, output: empty, reasoning: empty, cacheRead: empty, cacheWrite: empty, total: empty };
      return { tokens, cost: !!snapshot && unknownCosts === 0, composition: tokens.input && partial === 0, partial: partial > 0 || unknownCosts > 0 || Object.values(tokens).some(k => !k) };
    },
    setShowAssistantTps(value: boolean) {
      if (!current() || value === showTps) return;
      showTps = value; turns.clear(); turnByMessage.clear(); tps.clear(); generated = duration = 0;
      if (value && snapshot) rebuildTurns(order.map(id => entries.get(id)!));
      notify();
    },
    json(id: string) { const e = entries.get(id); if (!e) return ''; operations.jsonBuilds++; return JSON.stringify(e.contextReceived ?? { info: e.info, parts: e.parts }, null, 2); },
    state: () => ({ loading, error, resolved: !!snapshot }), operations: () => ({ ...operations }),
    loading() { if (current()) { loading = true; error = ''; notify(); } },
    failed(cause: unknown) { if (current()) { loading = false; error = cause instanceof Error ? cause.message : String(cause); notify(); } },
    dispose() { alive = false; clearMaps(); providerIndex.clear(); snapshot = undefined; order = []; reversed = []; },
  };
}
export type ContextUsageOwner = ReturnType<typeof createContextUsageOwner>;

/** Narrow JSON boundary for a canonical root-owner snapshot, never a slim native Message cast. */
export function contextUsageSnapshotFrom(value: unknown): ContextUsageSnapshot {
  const root = record(value), scope = record(root.scope), session = record(root.session);
  const valid = [scope.hostID, scope.directory, scope.sessionID, session.id].every(i => typeof i === 'string' && i.length > 0)
    && Number.isSafeInteger(scope.generation) && scope.sessionID === session.id && Array.isArray(root.messages) && Array.isArray(root.providers)
    && root.messages.every(raw => { const e = record(raw), info = record(e.info); return typeof info.id === 'string' && !!info.id && info.sessionID === scope.sessionID && typeof info.role === 'string' && !!info.time && typeof info.time === 'object' && Array.isArray(e.parts) && e.parts.every(p => typeof record(p).type === 'string' && typeof record(p).id === 'string'); })
    && root.providers.every(raw => { const p = record(raw); return typeof p.id === 'string' && Array.isArray(p.models) && p.models.every(m => typeof record(m).id === 'string'); });
  if (!valid) throw new Error('Invalid canonical context overview snapshot');
  return value as ContextUsageSnapshot;
}
