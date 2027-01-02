import { unique } from 'radashi';
import { record, type ChatTarget, type Connection, type Message, type MessagePage, type Row } from './model';
import { sessionDraftHost } from './runtime';
import type { NativeRevert } from './transcript-actions-core';
import type { HistoricalChange } from './chat-changes-model';

/** `provisional` rows were displayed from the live stream or a local send and have no Host page authority yet. */
type Snapshot = MessagePage & { revert: NativeRevert | null; provisional?: string[]; partial?: boolean };
type TurnChanges = Map<string, readonly HistoricalChange[]>;
type Validation = { generation: number; at: number };
type Storage = { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void>; removeItem: (key: string) => Promise<void> };
type Entry = { key: string; slot: string; bytes: number };
type Index = { version: 1; entries: Entry[]; garbage: string[]; pending?: string; retired?: string[]; owners?: Record<string, string | null> };

const indexKey = 'nsh:history-cache:v1:index', prefix = 'nsh:history-cache:v1:record:', turnChangeStatuses = new Set(['added', 'deleted', 'modified', 'renamed']);
// Settled bulky outputs materialize on demand via exact-fill; keep `edit` inline for immediate diff access.
const deferredOutputTools = new Set(['read', 'grep', 'glob', 'list', 'webfetch', 'skill', 'bash', 'shell', 'websearch', 'execute']), largeToolOutput = 16 * 1024;
// NSH Storage refuses writes past 5 MiB for the whole app; history leaves room for drafts and settings.
const durableHistoryBytes = 3 * 1024 * 1024;
/** Native Storage accounts its shared quota in UTF-8 bytes of keys and values. */
const utf8 = new TextEncoder();
const utf8ChunkChars = 4096;
const utf8Scratch = typeof utf8.encodeInto === 'function' ? new Uint8Array(utf8ChunkChars * 3 + 4) : null;
// Inputs are JSON text, which escapes lone surrogates, so the native count is exact; encodeInto into a
// reusable scratch buffer avoids allocating megabyte temporary Uint8Arrays on every commit.
const utf8Bytes = (text: string): number => {
  if (!text.length) return 0;
  if (!utf8Scratch) return utf8.encode(text).length;
  if (text.length <= utf8ChunkChars) {
    const { read, written } = utf8.encodeInto(text, utf8Scratch);
    return read === text.length ? written : utf8.encode(text).length;
  }
  let offset = 0, total = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + utf8ChunkChars);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    const chunk = text.slice(offset, end);
    const { read, written } = utf8.encodeInto(chunk, utf8Scratch);
    total += read === chunk.length ? written : utf8.encode(chunk).length;
    offset = end;
  }
  return total;
};
const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v), isObjArr = (items: unknown) => Array.isArray(items) && items.every(isRec);
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v), isValidSlot = (v: unknown): v is string => typeof v === 'string' && v.startsWith(prefix);
const uniq = <T,>(items: T[]) => unique(items), touch = <K, V>(map: Map<K, V>, k: K, v: V) => { map.delete(k); map.set(k, v); return v; };
const trimMap = <K, V>(map: Map<K, V>, max: number, drop: (k: K) => void) => { for (const old of map.keys()) { if (map.size <= max) break; drop(old); } };
const memo = <V,>(map: WeakMap<Message, V>, m: Message, fn: (m: Message) => V): V => map.get(m) ?? map.set(m, fn(m)).get(m)!;
/** Disk keeps the card summary only. File bodies are read lazily when the sheet opens. */
const turnChangeSummary = (f: HistoricalChange): HistoricalChange => ({ path: f.path, additions: f.additions ?? 0, deletions: f.deletions ?? 0, ...(f.status ? { status: f.status } : {}), ...(f.isBinary === true ? { isBinary: true } : {}) });
const validPair = (p: unknown) => typeof p === 'string' && authorizationOf(p) === p;

function parseTurnChanges(value: unknown): TurnChanges {
  const result: TurnChanges = new Map();
  if (!isRec(value)) return result;
  for (const [turn, rows] of Object.entries(value)) {
    if (!Array.isArray(rows)) continue;
    const files = rows.map(row => { const f = record(row); return typeof f.path === 'string' && f.path && isFiniteNum(f.additions) && isFiniteNum(f.deletions) && (f.status === undefined || turnChangeStatuses.has(String(f.status))) ? turnChangeSummary(f as HistoricalChange) : undefined; });
    if (files.every(Boolean)) result.set(turn, files as HistoricalChange[]);
  }
  return result;
}
const authorizationOf = (key: string): string | undefined => { try { const v: unknown = JSON.parse(key); return Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string' ? JSON.stringify(v.slice(0, 2)) : undefined; } catch { /* Legacy non-JSON keys have no authorization owner. */ return undefined; } };

/**
 * Authorization generation, not endpoint or short-lived runtime lease, partitions disk data. A remote session reads
 * through its own Hub lease, so its partition also carries the remote Host/instance identity; without it a remote
 * transcript would collide with a local session sharing its directory and id. The first two entries stay the
 * authorization pair, which is what exact retirement matches on.
 */
export const nativeHistoryCacheKey = (connection: Connection | null, target: ChatTarget): string | null =>
  !connection?.authorizationID ? null : JSON.stringify([connection.id, connection.authorizationID, target.kind, target.directory, target.id, ...(target.remote ? [sessionDraftHost(connection, connection.id, target.remote), target.remote.scopeGeneration ?? null] : [])]);

/** Only a fully settled window may skip the Host read; unsettled rows are still displayed. */
export const isSettledHistoryMessage = (m: Message): boolean => m.contextLive !== true && (m.role === 'user' || m.role === 'compaction' || Number.isFinite(m.time?.completed));
export const isSettledHistorySnapshot = (s: Pick<Snapshot, 'messages' | 'provisional'>): boolean => !s.provisional?.length && s.messages.every(isSettledHistoryMessage);
/** A seed is never live: the reopened Chat restores no stream overlay from it. */
const presentationRow = (m: Message): Message => { if (m.contextLive !== true) return m; const { contextLive: _, ...row } = m; return row; };

/** Disk only: settled bulky output (images included) is stored as the Host's slim part and materializes on demand. */
function deferredToolPart(part: Row): Row {
  if (part.type !== 'tool' || part.slim === true || !deferredOutputTools.has(String(part.name ?? part.tool))) return part;
  const state = record(part.state); if (state.status !== 'completed') return part;
  const { output, content, ...rest } = state;
  // JSON string escaping can only increase the length. Skip copying already large outputs.
  if (!(typeof output === 'string' && output.length >= largeToolOutput)) {
    const size = (JSON.stringify(output) ?? '').length;
    if (size < largeToolOutput && size + (JSON.stringify(content) ?? '').length < largeToolOutput) return part;
  }
  return { ...part, slim: true, state: rest };
}
const durableSnapshotFilesLimit = 50;
function slimSnapshotRecord(value: unknown): Row | undefined {
  if (!isRec(value) || !Array.isArray(value.files) || value.files.length <= durableSnapshotFilesLimit) return undefined;
  const fileCount = typeof value.fileCount === 'number' && Number.isFinite(value.fileCount) && value.fileCount > value.files.length ? value.fileCount : value.files.length;
  return { ...value, files: value.files.slice(0, durableSnapshotFilesLimit), fileCount, filesTruncated: true };
}
function durableMessage(message: Message): Message {
  const slimProjSnap = slimSnapshotRecord(message.projectionInfo?.snapshot);
  const raw = isRec(message.contextRaw) ? message.contextRaw : undefined;
  const slimRawSnap = slimSnapshotRecord(raw?.snapshot);
  const slimRawInfoSnap = isRec(raw?.info) ? slimSnapshotRecord(raw.info.snapshot) : undefined;
  let deferred: Map<Row, Row> | undefined;
  let deferTools = false;
  if (message.role === 'assistant' && Number(message.time?.completed) > 0 && message.content) {
    for (const part of message.content) {
      if (part.type !== 'tool') continue;
      const slim = deferredToolPart(part);
      (deferred ??= new Map()).set(part, slim);
      if (slim !== part) deferTools = true;
    }
  }
  if (!deferTools && !slimProjSnap && !slimRawSnap && !slimRawInfoSnap) return message;
  const parts = <T,>(items: T): T => deferTools && Array.isArray(items)
    ? items.map(item => isRec(item) && item.type === 'tool' ? (deferred?.get(item) ?? deferredToolPart(item)) : item) as T : items;
  const content = parts(message.content);
  const nextRaw = raw ? {
    ...raw,
    ...(deferTools && Array.isArray(raw.parts) ? { parts: parts(raw.parts) } : {}),
    ...(deferTools && Array.isArray(raw.content) ? { content: parts(raw.content) } : {}),
    ...(slimRawSnap ? { snapshot: slimRawSnap } : {}),
    ...(slimRawInfoSnap && isRec(raw.info) ? { info: { ...raw.info, snapshot: slimRawInfoSnap } } : {}),
  } : undefined;
  return {
    ...message,
    content,
    tools: parts(message.tools),
    files: parts(message.files),
    contextContent: message.contextContent === message.content ? content : parts(message.contextContent),
    ...(slimProjSnap && message.projectionInfo ? { projectionInfo: { ...message.projectionInfo, snapshot: slimProjSnap } } : {}),
    ...(nextRaw ? { contextRaw: nextRaw } : {}),
  };
}

type CompactRawField = 'parts' | 'content' | 'files';
type DurableRowSerialized = {
  json: string;
  bytes: number;
  origContent: boolean;
  derivedTools: boolean;
  derivedFiles: boolean;
  derivedText: boolean;
  derivedReasoning: boolean;
  compactRawFields?: readonly CompactRawField[];
};

function joinContentByType(content: readonly Row[], kind: 'text' | 'reasoning', separator: string): string {
  let result = '', seen = 0;
  for (let i = 0; i < content.length; i++) {
    const part = content[i]!;
    if (part.type !== kind) continue;
    const value = typeof part.text === 'string' ? part.text : '';
    result = seen === 0 ? value : result + separator + value;
    seen++;
  }
  return result;
}

function derivedFromContent(content: readonly Row[] | undefined, subset: readonly Row[] | undefined, kind: 'tool' | 'file'): boolean {
  if (!Array.isArray(content) || !Array.isArray(subset)) return false;
  let si = 0;
  for (let i = 0; i < content.length; i++) {
    const part = content[i]!;
    if (part.type !== kind) continue;
    if (subset[si++] !== part) return false;
  }
  return si === subset.length;
}

function matchesContentWithoutOrdinal(rawPart: Row, contentPart: Row): boolean {
  if (rawPart === contentPart) return false;
  if (rawPart.ordinal !== undefined || contentPart.ordinal === undefined) return false;
  const rawKeys = Object.keys(rawPart), contentKeys = Object.keys(contentPart);
  if (contentKeys.length !== rawKeys.length + 1) return false;
  for (let i = 0; i < rawKeys.length; i++) {
    const k = rawKeys[i]!;
    if (rawPart[k] !== contentPart[k]) return false;
  }
  return true;
}

function compactRawPartList(rawList: unknown[], content: readonly Row[], contentIndex: Map<Row, number>): unknown[] | undefined {
  let deduped = false;
  const out = new Array<unknown>(rawList.length);
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (isRec(item)) {
      const idx = contentIndex.get(item);
      if (idx !== undefined) {
        out[i] = idx;
        deduped = true;
        continue;
      }
      if (i < content.length && matchesContentWithoutOrdinal(item, content[i]!)) {
        out[i] = [i];
        deduped = true;
        continue;
      }
    }
    out[i] = item;
  }
  return deduped ? out : undefined;
}

function expandRawPartList(rawList: unknown[], content: readonly Row[]): Row[] | undefined {
  const out = new Array<Row>(rawList.length);
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (typeof item === 'number') {
      if (!Number.isInteger(item) || item < 0 || item >= content.length) return undefined;
      out[i] = content[item]!;
      continue;
    }
    if (Array.isArray(item) && item.length === 1 && typeof item[0] === 'number') {
      const idx = item[0];
      if (!Number.isInteger(idx) || idx < 0 || idx >= content.length) return undefined;
      const { ordinal: _o, ...rest } = content[idx]!;
      out[i] = rest;
      continue;
    }
    if (!isRec(item)) return undefined;
    out[i] = item;
  }
  return out;
}

/** Deduplicates `contextContent`, `tools`, `files`, `text`, `reasoning`, and `contextRaw.{parts,content,files}` against `content`/`files` on disk. */
function serializeDurableRow(m: Message): DurableRowSerialized {
  const origContent = Boolean(m.contextContent && m.contextContent === m.content);
  const derivedTools = derivedFromContent(m.content, m.tools, 'tool');
  const derivedFiles = m.files.length > 0 && derivedFromContent(m.content, m.files, 'file');
  const derivedText = Boolean(m.text && Array.isArray(m.content) && m.content.length > 0 && joinContentByType(m.content, 'text', '\n\n') === m.text);
  const derivedReasoning = Boolean(m.reasoning && Array.isArray(m.content) && m.content.length > 0 && joinContentByType(m.content, 'reasoning', '\n') === m.reasoning);
  let nextRaw: Row | undefined;
  let compactRawFields: CompactRawField[] | undefined;
  if (isRec(m.contextRaw)) {
    if (Array.isArray(m.content) && m.content.length > 0) {
      let contentIndex: Map<Row, number> | undefined;
      for (const field of ['parts', 'content'] as const) {
        const rawList = m.contextRaw[field];
        if (!Array.isArray(rawList) || rawList.length === 0) continue;
        if (!contentIndex) {
          contentIndex = new Map();
          for (let i = 0; i < m.content.length; i++) contentIndex.set(m.content[i]!, i);
        }
        const compacted = compactRawPartList(rawList, m.content, contentIndex);
        if (compacted) {
          nextRaw ??= { ...m.contextRaw };
          nextRaw[field] = compacted;
          (compactRawFields ??= []).push(field);
        }
      }
    }
    if (Array.isArray(m.files) && m.files.length > 0 && Array.isArray(m.contextRaw.files) && m.contextRaw.files.length > 0) {
      const fileIndex = new Map<Row, number>();
      for (let i = 0; i < m.files.length; i++) fileIndex.set(m.files[i]!, i);
      const compacted = compactRawPartList(m.contextRaw.files, m.files, fileIndex);
      if (compacted) {
        nextRaw ??= { ...m.contextRaw };
        nextRaw.files = compacted;
        (compactRawFields ??= []).push('files');
      }
    }
  }
  const compact = origContent || derivedTools || derivedFiles || derivedText || derivedReasoning || nextRaw
    ? {
        ...m,
        ...(origContent ? { contextContent: undefined } : {}),
        ...(derivedTools ? { tools: undefined } : {}),
        ...(derivedFiles ? { files: undefined } : {}),
        ...(derivedText ? { text: undefined } : {}),
        ...(derivedReasoning ? { reasoning: undefined } : {}),
        ...(nextRaw ? { contextRaw: nextRaw } : {}),
      }
    : m;
  const json = JSON.stringify(compact) ?? '';
  const idBytes = utf8Bytes(JSON.stringify(m.id)) + 1;
  const extraBytes =
    (origContent ? idBytes : 0) +
    (derivedTools ? idBytes : 0) +
    (derivedFiles ? idBytes : 0) +
    (derivedText ? idBytes : 0) +
    (derivedReasoning ? idBytes : 0) +
    (compactRawFields ? idBytes + compactRawFields.length * 10 + 4 : 0);
  return {
    json,
    bytes: utf8Bytes(json) + 1 + extraBytes,
    origContent,
    derivedTools,
    derivedFiles,
    derivedText,
    derivedReasoning,
    ...(compactRawFields ? { compactRawFields } : {}),
  };
}

// Unchanged rows keep their identity, so each row is measured, slimmed and serialized once per commit.
const memoryRowSizes = new WeakMap<Message, number>(), durableRows = new WeakMap<Message, Message>(), durableSerialized = new WeakMap<Message, DurableRowSerialized>();
/** Approximate heap bytes. `tools`, `content`, `contextContent` and `contextRaw.parts` share part objects, so each object counts once. */
const heapSize = (value: unknown, seen: Set<object>): number => {
  if (typeof value === 'string') return value.length * 2 + 16;
  if (!value || typeof value !== 'object' || seen.has(value)) return 8;
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > 256 && typeof value[0] === 'string') {
      let sample = 0;
      const step = Math.max(1, Math.floor(value.length / 64));
      let count = 0;
      for (let i = 0; i < value.length; i += step) {
        const item = value[i];
        sample += typeof item === 'string' ? item.length * 2 + 16 : 64;
        count++;
      }
      return 32 + Math.round((sample / Math.max(1, count)) * value.length);
    }
    let total = 32;
    for (let i = 0; i < value.length; i++) total += heapSize(value[i], seen);
    return total;
  }
  let total = 32;
  for (const [k, item] of Object.entries(value)) total += k.length * 2 + 8 + heapSize(item, seen);
  return total;
};
const memoryRowSize = (m: Message) => memo(memoryRowSizes, m, row => heapSize(row, new Set())), durableRow = (m: Message) => memo(durableRows, m, durableMessage);
/** Cached serialized JSON + UTF-8 byte cost a durable row adds to its record. */
const durableRowEntry = (m: Message) => memo(durableSerialized, m, serializeDurableRow);
const sliceTail = (s: Snapshot, messages: Message[]): Snapshot => { const kept = new Set(messages.map(m => m.id)), provisional = s.provisional?.filter(id => kept.has(id)); return { ...s, messages, cursor: null, complete: false, partial: true, provisional: provisional?.length ? provisional : undefined }; };
const isValidMessage = (item: unknown) => { const m = record(item); return typeof m.id === 'string' && !!m.id && ['user', 'assistant', 'compaction'].includes(String(m.role)) && typeof m.text === 'string' && typeof m.reasoning === 'string' && typeof m.error === 'string' && ['tools', 'cards', 'files'].every(f => isObjArr(m[f])) && (m.content === undefined || isObjArr(m.content)); };

/** Presentation seeds only. createChat remains the sole message/stream/cursor authority. */
export function createNativeHistoryCache(storage: Storage, limits: { sessions: number; bytes: number; durableSessions: number; durableBytes?: number } = { sessions: 12, bytes: 64 * 1024 * 1024, durableSessions: 150 }, options: { durableDelay?: number } = {}) {
  const durableBytes = limits.durableBytes ?? Math.min(limits.bytes, durableHistoryBytes), durableEntryBytes = Math.floor(durableBytes / 2);
  const memory = new Map<string, { snapshot: Snapshot; bytes: number; validation?: Validation }>(), revisions = new Map<string, number>(), retired = new Set<string>(), durableGates = new Map<string, (flushed: boolean) => void>();
  // Settled turn diffs are immutable for a turn-changes signature. They live beside the snapshot
  // so a cached transcript and its Changes cards present together.
  const turnChanges = new Map<string, TurnChanges>(), turnChangeFlushes = new Map<string, ReturnType<typeof setTimeout>>();
  const isRetired = (key: string) => retired.has(authorizationOf(key) ?? '');
  let tail: Promise<unknown> = Promise.resolve(), nextSlot = 0, nextRevision = 0, clearFlight: Promise<void> | undefined, clearVersion = 0;

  const serialize = <T,>(work: () => Promise<T>): Promise<T> => (tail = tail.catch(() => {}).then(work)) as Promise<T>;
  const saveIndex = (index: Index) => storage.setItem(indexKey, JSON.stringify(index));
  const garbageOwners = (index: Index, entries: Entry[]): Record<string, string | null> => ({ ...index.owners, ...Object.fromEntries(entries.map(e => [e.slot, authorizationOf(e.key) ?? null])) });
  // Disk writes of one session wait for a quiet period, so an opening fill or a burst of commits
  // serializes once after the transition instead of on every page. Memory is always immediate.
  function durableGate(key: string, current: () => boolean): Promise<() => boolean> {
    if (!options.durableDelay) return Promise.resolve(current);
    // The superseded write runs at once and drops itself on the per-key revision.
    durableGates.get(key)?.(false);
    return new Promise(resolve => {
      const release = (flushed: boolean) => { clearTimeout(timer); if (durableGates.get(key) === release) durableGates.delete(key); /* A flush runs before the runtime suspends or the Chat closes: it keeps the currency it has now. */ resolve(flushed && current() ? () => true : current); };
      const timer = setTimeout(() => release(false), options.durableDelay); durableGates.set(key, release);
    });
  }
  async function readIndex(): Promise<Index> {
    const raw = await storage.getItem(indexKey);
    if (raw === null) return { version: 1, entries: [], garbage: [] };
    const v = record(JSON.parse(raw)), validEntry = (e: unknown): e is Entry => { const r = record(e); return typeof r.key === 'string' && isValidSlot(r.slot) && typeof r.bytes === 'number' && r.bytes >= 0; };
    if (v.version !== 1 || !Array.isArray(v.entries) || !v.entries.every(validEntry) || !Array.isArray(v.garbage) || v.garbage.some(s => !isValidSlot(s)) || v.pending !== undefined && !isValidSlot(v.pending)) throw Error('invalid-history-cache-index');
    if (v.retired !== undefined && (!Array.isArray(v.retired) || v.retired.some(p => !validPair(p)))) throw Error('invalid-history-cache-retirements');
    if (v.owners !== undefined && (!isRec(v.owners) || Object.entries(v.owners).some(([s, p]) => !isValidSlot(s) || p !== null && !validPair(p)))) throw Error('invalid-history-cache-owners');
    const index = v as Index; for (const pair of index.retired ?? []) retired.add(pair);
    return index;
  }
  async function clean(index: Index) {
    const garbage = uniq([...index.garbage, ...(index.pending ? [index.pending] : [])]), failed = new Map<string, unknown>(), owners: Record<string, string | null> = {};
    for (const slot of garbage) {
      let owner = index.owners?.[slot];
      // Old v1 journals have no owner. Recover from the record before deleting;
      // unreadable/malformed records remain unknown, never proof of exact completion.
      if (owner === undefined) try { const raw = await storage.getItem(slot); if (raw !== null) { const v = record(JSON.parse(raw)); if (v.version === 1 && typeof v.key === 'string') owner = authorizationOf(v.key) ?? null; } } catch { /* Deletion may still succeed; only failed slots need an owner. */ }
      try { await storage.removeItem(slot); } catch (error) { failed.set(slot, error); if (owner !== undefined) owners[slot] = owner; }
    }
    // ACK depends on this journal write, including when every deletion succeeded.
    if (garbage.length) { index.garbage = [...failed.keys()]; index.owners = owners; delete index.pending; await saveIndex(index); }
    return failed;
  }
  async function dropFromIndex(predicate: (entry: Entry) => boolean, extra?: (index: Index) => Partial<Index>) {
    const index = await readIndex(), removed = index.entries.filter(predicate);
    const next: Index = { ...index, ...extra?.(index), entries: index.entries.filter(e => !predicate(e)), garbage: uniq([...index.garbage, ...removed.map(e => e.slot)]), owners: garbageOwners(index, removed) };
    // Tombstone and deletion journal must be durable before any physical deletion.
    await saveIndex(next); return { next, failed: await clean(next) };
  }
  function retain(key: string, snapshot: Snapshot, bytes: number, validation?: Validation) {
    memory.delete(key);
    // Re-entering must not page a loaded window in again, so the latest entry stays whole and older sessions are
    // evicted first. Only a window past the whole budget keeps its newest rows.
    if (bytes > limits.bytes) {
      let total = 256, start = snapshot.messages.length;
      while (start > 0 && total + memoryRowSize(snapshot.messages[start - 1]) <= limits.bytes) total += memoryRowSize(snapshot.messages[--start]);
      snapshot = start === 0 ? snapshot : sliceTail(snapshot, snapshot.messages.slice(start)); bytes = total; validation = undefined;
      if (!snapshot.messages.length) return;
    }
    memory.set(key, { snapshot, bytes, validation });
    let total = [...memory.values()].reduce((s, e) => s + e.bytes, 0);
    for (const [old, entry] of memory) { if (memory.size <= limits.sessions && total <= limits.bytes) break; total -= entry.bytes; memory.delete(old); }
  }
  const dropTurnChanges = (key: string) => { turnChanges.delete(key); clearTimeout(turnChangeFlushes.get(key)); turnChangeFlushes.delete(key); };
  const turnChangesOf = (key: string): TurnChanges => { const e = touch(turnChanges, key, turnChanges.get(key) ?? new Map<string, readonly HistoricalChange[]>()); trimMap(turnChanges, limits.sessions * 2, old => { if (old !== key) dropTurnChanges(old); }); return e; };
  /** The durable record within its per-session share; an oversized window keeps its newest messages. */
  function durableRecord(key: string, data: Snapshot, turns: Record<string, HistoricalChange[]> | undefined): { raw: string; bytes: number } | undefined {
    const slotBytes = 64, kept: { row: Message; entry: DurableRowSerialized }[] = [];
    const { messages: _all, provisional: _prov, ...baseMeta } = data;
    const envelopeOverhead = utf8Bytes(JSON.stringify({ version: 1, key, snapshot: { ...baseMeta, messages: [] }, turnChanges: turns })) + utf8Bytes(JSON.stringify(data.provisional ?? [])) + 128;
    // Measure from the newest row and serialize only what is kept; the whole window is never serialized to be cut.
    let budget = durableEntryBytes - slotBytes - envelopeOverhead;
    for (let i = data.messages.length - 1; i >= 0 && budget > 0; i--) {
      const row = durableRow(data.messages[i]), entry = durableRowEntry(row);
      if (entry.bytes > budget) break;
      budget -= entry.bytes;
      kept.push({ row, entry });
    }
    if (!kept.length) return;
    kept.reverse();
    // A suffix has no known older cursor; the next newest Host page supplies one.
    const rows = kept.map(k => k.row);
    const snap = rows.length === data.messages.length ? { ...data, messages: rows } : sliceTail(data, rows);
    const { messages: _m, ...snapMeta } = snap;
    const metaJson = JSON.stringify(snapMeta);
    const rowsJson = kept.map(k => k.entry.json).join(',');
    const snapshotJson = metaJson.length > 2
      ? `{"messages":[${rowsJson}],${metaJson.slice(1)}`
      : `{"messages":[${rowsJson}]}`;
    const originalContentIDs: string[] = [], derivedToolsIDs: string[] = [], derivedFilesIDs: string[] = [], derivedTextIDs: string[] = [], derivedReasoningIDs: string[] = [];
    let compactRaw: Record<string, readonly CompactRawField[]> | undefined;
    for (let i = 0; i < kept.length; i++) {
      const { row, entry } = kept[i]!;
      if (entry.origContent) originalContentIDs.push(row.id);
      if (entry.derivedTools) derivedToolsIDs.push(row.id);
      if (entry.derivedFiles) derivedFilesIDs.push(row.id);
      if (entry.derivedText) derivedTextIDs.push(row.id);
      if (entry.derivedReasoning) derivedReasoningIDs.push(row.id);
      if (entry.compactRawFields) (compactRaw ??= {})[row.id] = entry.compactRawFields;
    }
    const outer: Row = { version: 1, key };
    if (originalContentIDs.length) outer.originalContentIDs = originalContentIDs;
    if (derivedToolsIDs.length) outer.derivedToolsIDs = derivedToolsIDs;
    if (derivedFilesIDs.length) outer.derivedFilesIDs = derivedFilesIDs;
    if (derivedTextIDs.length) outer.derivedTextIDs = derivedTextIDs;
    if (derivedReasoningIDs.length) outer.derivedReasoningIDs = derivedReasoningIDs;
    if (compactRaw) outer.compactRaw = compactRaw;
    if (turns !== undefined) outer.turnChanges = turns;
    const outerJson = JSON.stringify(outer);
    const raw = `${outerJson.slice(0, -1)},"snapshot":${snapshotJson}}`;
    return { raw, bytes: utf8Bytes(raw) + slotBytes };
  }
  const api = {
    /** Capture before peek/read; recheck synchronously at the consumer's seed write. */
    captureRead: (key: string | null): () => boolean => { const v = clearVersion; return () => !!key && v === clearVersion && !isRetired(key); },
    peek(key: string | null): Snapshot | undefined { if (!key || isRetired(key)) return; const e = memory.get(key); return e ? touch(memory, key, e).snapshot : undefined; },
    validation: (key: string | null): Validation | undefined => key ? memory.get(key)?.validation : undefined,
    markValidated(key: string, s: Snapshot, validation?: Validation) { const e = memory.get(key); if (e && e.snapshot.cursor === s.cursor && e.snapshot.complete === s.complete && e.snapshot.revert === s.revert && e.snapshot.messages.length === s.messages.length && e.snapshot.messages.every((r, i) => r === s.messages[i])) e.validation = validation; },
    invalidateValidation(key: string | null) { const e = key ? memory.get(key) : undefined; if (e) e.validation = undefined; },
    async read(key: string | null): Promise<Snapshot | undefined> {
      if (!key || isRetired(key)) return;
      const revision = revisions.get(key), version = clearVersion;
      return serialize(async () => {
        if (version !== clearVersion) return;
        const index = await readIndex(); await clean(index);
        const entry = version === clearVersion && !isRetired(key) ? index.entries.find(e => e.key === key) : undefined, raw = entry ? await storage.getItem(entry.slot) : null;
        if (!entry || version !== clearVersion || raw === null || raw.length * 2 > limits.bytes || revisions.get(key) !== revision) return;
        const value = record(JSON.parse(raw)), s = record(value.snapshot);
        if (value.version !== 1 || value.key !== key || !Array.isArray(s.messages)) return;
        const orig = new Set(Array.isArray(value.originalContentIDs) ? value.originalContentIDs : []);
        const derivedTools = new Set(Array.isArray(value.derivedToolsIDs) ? value.derivedToolsIDs : []);
        const derivedFiles = new Set(Array.isArray(value.derivedFilesIDs) ? value.derivedFilesIDs : []);
        const derivedText = new Set(Array.isArray(value.derivedTextIDs) ? value.derivedTextIDs : []);
        const derivedReasoning = new Set(Array.isArray(value.derivedReasoningIDs) ? value.derivedReasoningIDs : []);
        const compactRaw = isRec(value.compactRaw) ? value.compactRaw : undefined;
        // Rehydrate deduplicated fields before structural validation so restored messages share part references.
        for (const item of s.messages) {
          if (!isRec(item) || typeof item.id !== 'string') return;
          if (derivedTools.has(item.id)) {
            if (!isObjArr(item.content)) return;
            item.tools = (item.content as Row[]).filter(p => p.type === 'tool');
          }
          if (derivedFiles.has(item.id)) {
            if (!isObjArr(item.content)) return;
            item.files = (item.content as Row[]).filter(p => p.type === 'file');
          }
          if (derivedText.has(item.id)) {
            if (!isObjArr(item.content)) return;
            item.text = joinContentByType(item.content as Row[], 'text', '\n\n');
          }
          if (derivedReasoning.has(item.id)) {
            if (!isObjArr(item.content)) return;
            item.reasoning = joinContentByType(item.content as Row[], 'reasoning', '\n');
          }
          const rawFields = compactRaw?.[item.id];
          if (rawFields !== undefined) {
            if (!Array.isArray(rawFields) || !isRec(item.contextRaw)) return;
            for (const field of rawFields) {
              if (field !== 'parts' && field !== 'content' && field !== 'files') return;
              const rawList = item.contextRaw[field];
              const source = field === 'files' ? item.files : item.content;
              if (!Array.isArray(rawList) || !isObjArr(source)) return;
              const expanded = expandRawPartList(rawList, source as Row[]);
              if (!expanded) return;
              item.contextRaw[field] = expanded;
            }
          }
        }
        if (!s.messages.every(isValidMessage) || new Set(s.messages.map(i => record(i).id)).size !== s.messages.length || !(s.cursor === null || typeof s.cursor === 'string') || typeof s.complete !== 'boolean' || s.revert !== null && typeof record(s.revert).messageID !== 'string' || s.provisional !== undefined && (!Array.isArray(s.provisional) || s.provisional.some(id => typeof id !== 'string')) || s.partial !== undefined && s.partial !== true) return;
        const result = s as Snapshot;
        for (const m of result.messages) if (orig.has(m.id)) m.contextContent = m.content;
        if (index.entries[index.entries.length - 1] !== entry) {
          index.entries = [...index.entries.filter(e => e !== entry), entry]; await saveIndex(index);
        }
        if (version !== clearVersion || isRetired(key) || revisions.get(key) !== revision) return;
        const restored = parseTurnChanges(value.turnChanges);
        if (restored.size) { const tc = turnChangesOf(key); for (const [t, f] of restored) if (!tc.has(t)) tc.set(t, f); trimMap(tc, 200, old => tc.delete(old)); }
        if (!memory.has(key) && result.messages.length) retain(key, result, raw.length * 2);
        return result;
      });
    },
    /** Memory-only opportunistic seed (e.g., sidebar hover prefetch). Never overwrites an existing memory entry or touches disk. */
    retainMemory(key: string | null, snapshot: Snapshot, current: () => boolean, validation?: Validation): boolean {
      if (!key || isRetired(key) || !current() || memory.has(key)) return false;
      const messages = snapshot.messages.map(presentationRow);
      if (!messages.length && !snapshot.complete) return false;
      const data: Snapshot = { ...snapshot, messages, provisional: undefined };
      retain(key, data, messages.reduce((s, m) => s + memoryRowSize(m), 256), isSettledHistorySnapshot(data) ? validation : undefined);
      return true;
    },
    write(key: string | null, snapshot: Snapshot, current: () => boolean, validation?: Validation): Promise<void> {
      if (!key || isRetired(key) || !current()) return Promise.resolve();
      const revision = ++nextRevision, version = clearVersion; revisions.set(key, revision);
      // Serialization happens only after successful history/exact-fill commits, never per token/input.
      // Keep the whole displayed window, including a running tail, so a reopen shows what was left.
      const messages = snapshot.messages.map(presentationRow), known = new Set(messages.map(m => m.id)), provisional = snapshot.provisional?.filter(id => known.has(id)), { provisional: _p, ...rest } = snapshot;
      const data: Snapshot = { ...rest, messages, ...(provisional?.length ? { provisional } : {}) }, tc = turnChanges.get(key), turns = tc?.size ? Object.fromEntries([...tc].map(([t, f]) => [t, f.map(turnChangeSummary)])) : undefined;
      retain(key, data, messages.reduce((s, m) => s + memoryRowSize(m), 256), isSettledHistorySnapshot(snapshot) ? validation : undefined);
      const stale = (writable: () => boolean) => version !== clearVersion || isRetired(key) || !writable() || revisions.get(key) !== revision;
      return durableGate(key, current).then(writable => serialize(async () => {
        if (stale(writable)) return;
        // Only the newest queued revision serializes; a burst of page commits writes once.
        const durable = durableRecord(key, data, turns); if (!durable) return;
        const index = await readIndex(); await clean(index); if (stale(writable)) return;
        const reserved = new Set([...index.entries.map(e => e.slot), ...index.garbage, ...(index.pending ? [index.pending] : [])]);
        let slot: string; do { slot = `${prefix}${Date.now().toString(36)}-${++nextSlot}-${Math.random().toString(36).slice(2)}`; } while (reserved.has(slot));
        // The shared Storage quota rejects a write before anything is evicted, so make room first.
        // The previous record of this session stays readable until the new one commits, unless only it can make room.
        const kept = index.entries.filter(e => e.key !== key), evicted: Entry[] = [];
        let previous = index.entries.filter(e => e.key === key), total = [...kept, ...previous].reduce((s, e) => s + e.bytes, durable.bytes);
        while (kept.length && (kept.length + 1 > limits.durableSessions || total > durableBytes)) { const e = kept.shift()!; total -= e.bytes; evicted.push(e); }
        if (total > durableBytes) { evicted.push(...previous); previous = []; }
        // Journal the candidate before writing it. A crash or failed commit leaves only garbage to clean.
        let journal: Index = { ...index, entries: [...kept, ...previous], pending: slot, garbage: uniq([...index.garbage, ...evicted.map(e => e.slot)]), owners: { ...garbageOwners(index, evicted), [slot]: authorizationOf(key) ?? null } };
        await saveIndex(journal);
        if (evicted.length) { const failed: string[] = []; for (const e of evicted) try { await storage.removeItem(e.slot); } catch { failed.push(e.slot); } await saveIndex(journal = { ...journal, garbage: uniq([...index.garbage, ...failed]) }); }
        await storage.setItem(slot, durable.raw); if (stale(writable)) { await clean(journal); return; }
        const { pending: _pending, ...committed } = journal, next: Index = { ...committed, entries: [...kept, { key, slot, bytes: durable.bytes }], garbage: uniq([...committed.garbage, ...previous.map(e => e.slot)]), owners: { ...committed.owners, ...garbageOwners(index, previous) } };
        await saveIndex(next); if (next.garbage.length) await clean(next);
      })).finally(() => { if (revisions.get(key) === revision) revisions.delete(key); });
    },
    /** Writes the pending disk record now: before the runtime suspends and when a Chat closes. */
    flushDurable(key?: string | null) { for (const [p, release] of [...durableGates]) if (key === undefined || p === key) release(true); },
    peekTurnChanges: (key: string | null, turn: string): readonly HistoricalChange[] | undefined => !key || isRetired(key) ? undefined : turnChanges.get(key)?.get(turn),
    /** Memory is immediate. Disk joins the retained snapshot record, coalesced per session. */
    rememberTurnChanges(key: string | null, turn: string, files: readonly HistoricalChange[]) {
      if (!key || isRetired(key)) return;
      const entry = turnChangesOf(key); touch(entry, turn, files); trimMap(entry, 200, old => entry.delete(old));
      if (turnChangeFlushes.has(key)) return;
      const version = clearVersion;
      turnChangeFlushes.set(key, setTimeout(() => {
        turnChangeFlushes.delete(key); const retained = memory.get(key);
        // Without a retained snapshot, the next history write carries these entries.
        // A newer history write supersedes this one through the per-key revision.
        if (retained && version === clearVersion && !isRetired(key) && turnChanges.has(key)) void api.write(key, retained.snapshot, () => true, retained.validation).catch(() => {});
      }, 300));
    },
    invalidate(key: string | null): Promise<void> { if (!key) return Promise.resolve(); const rev = ++nextRevision; revisions.set(key, rev); memory.delete(key); return serialize(async () => { await dropFromIndex(e => e.key === key); }).finally(() => { if (revisions.get(key) === rev) revisions.delete(key); }); },
    invalidateMatching(predicate: (key: string) => boolean): Promise<void> {
      const bumped = new Map<string, number>();
      const keys = new Set<string>([...memory.keys(), ...revisions.keys(), ...durableGates.keys(), ...turnChanges.keys()]);
      for (const k of keys) {
        if (!predicate(k)) continue;
        const rev = ++nextRevision;
        revisions.set(k, rev);
        bumped.set(k, rev);
        memory.delete(k);
        dropTurnChanges(k);
        durableGates.get(k)?.(false);
      }
      return serialize(async () => {
        await dropFromIndex(e => predicate(e.key));
      }).finally(() => {
        for (const [k, rev] of bumped) {
          if (revisions.get(k) === rev) revisions.delete(k);
        }
      });
    },
    retireAuthorization(connectionID: string, authorizationID: string): Promise<void> {
      if (typeof connectionID !== 'string' || !connectionID || typeof authorizationID !== 'string' || !authorizationID) return Promise.reject(Error('invalid-history-cache-authorization'));
      const pair = JSON.stringify([connectionID, authorizationID]); retired.add(pair);
      for (const k of memory.keys()) if (authorizationOf(k) === pair) memory.delete(k);
      for (const k of [...turnChanges.keys()]) if (authorizationOf(k) === pair) dropTurnChanges(k);
      return serialize(async () => { const { next, failed } = await dropFromIndex(e => authorizationOf(e.key) === pair, index => ({ retired: uniq([...(index.retired ?? []), pair]) })); for (const [slot, error] of failed) if (next.owners?.[slot] === undefined || next.owners[slot] === pair) throw error; });
    },
    /** Explicit, confirmed local history cleanup; never an authorization retirement ACK. */
    clear(): Promise<void> { if (clearFlight) return clearFlight; clearVersion++; api.clearMemory(); return clearFlight = serialize(async () => { const { failed } = await dropFromIndex(() => true); if (failed.size) throw failed.values().next().value; }).finally(() => { clearFlight = undefined; }); },
    clearMemory() { memory.clear(); for (const k of [...turnChanges.keys()]) dropTurnChanges(k); },
  };
  return api;
}
