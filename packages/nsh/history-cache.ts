import { record, type ChatTarget, type Connection, type Message, type MessagePage, type Row } from './model';
import { sessionDraftHost } from './runtime';
import type { NativeRevert } from './transcript-actions-core';
import type { HistoricalChange } from './chat-changes-model';

/** `provisional` rows were displayed from the live stream or a local send and have no Host page authority yet. */
type Snapshot = MessagePage & { revert: NativeRevert | null; provisional?: string[]; partial?: boolean };
type TurnChanges = Map<string, readonly HistoricalChange[]>;
const turnChangeStatuses = new Set(['added', 'deleted', 'modified', 'renamed']);
/** Disk keeps the card summary only. File bodies are read lazily when the sheet opens. */
function turnChangeSummary(file: HistoricalChange): HistoricalChange {
  return { path: file.path, additions: file.additions ?? 0, deletions: file.deletions ?? 0, ...(file.status ? { status: file.status } : {}), ...(file.isBinary === true ? { isBinary: true } : {}) };
}
function parseTurnChanges(value: unknown): TurnChanges {
  const result: TurnChanges = new Map();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [turn, rows] of Object.entries(value)) {
    if (!Array.isArray(rows)) continue;
    const files = rows.map(row => {
      const file = record(row);
      return typeof file.path === 'string' && file.path && typeof file.additions === 'number' && Number.isFinite(file.additions) && typeof file.deletions === 'number' && Number.isFinite(file.deletions)
        && (file.status === undefined || turnChangeStatuses.has(String(file.status))) ? turnChangeSummary(file as HistoricalChange) : undefined;
    });
    if (files.every(Boolean)) result.set(turn, files as HistoricalChange[]);
  }
  return result;
}
type Validation = { generation: number; at: number };
type Storage = { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void>; removeItem: (key: string) => Promise<void> };
type Entry = { key: string; slot: string; bytes: number };
type Index = { version: 1; entries: Entry[]; garbage: string[]; pending?: string; retired?: string[]; owners?: Record<string, string | null> };
const indexKey = 'nsh:history-cache:v1:index', prefix = 'nsh:history-cache:v1:record:';
function authorizationOf(key: string): string | undefined {
  try { const value: unknown = JSON.parse(key); if (Array.isArray(value) && typeof value[0] === 'string' && typeof value[1] === 'string') return JSON.stringify(value.slice(0, 2)); } catch { /* Legacy non-JSON keys have no authorization owner. */ }
}

/**
 * Authorization generation, not endpoint or short-lived runtime lease, partitions disk data. A remote session reads
 * through its own Hub lease, so its partition also carries the remote Host/instance identity; without it a remote
 * transcript would collide with a local session sharing its directory and id. The first two entries stay the
 * authorization pair, which is what exact retirement matches on.
 */
export function nativeHistoryCacheKey(connection: Connection | null, target: ChatTarget): string | null {
  if (!connection?.authorizationID) return null;
  const remote = target.remote;
  return remote
    ? JSON.stringify([connection.id, connection.authorizationID, target.kind, target.directory, target.id,
      sessionDraftHost(connection, connection.id, remote), remote.scopeGeneration ?? null])
    : JSON.stringify([connection.id, connection.authorizationID, target.kind, target.directory, target.id]);
}

/** Only a fully settled window may skip the Host read; unsettled rows are still displayed. */
export function isSettledHistoryMessage(message: Message): boolean {
  return message.contextLive !== true && (message.role === 'user' || message.role === 'compaction' || Number.isFinite(message.time?.completed));
}

export const isSettledHistorySnapshot = (snapshot: Pick<Snapshot, 'messages' | 'provisional'>): boolean =>
  !snapshot.provisional?.length && snapshot.messages.every(isSettledHistoryMessage);

/** Native Storage accounts its shared quota in UTF-8 bytes of keys and values. */
const utf8 = new TextEncoder();
// Inputs are JSON text, which escapes lone surrogates, so the native count is exact; a per-character
// JS loop over a megabyte record cost tens of milliseconds on every history page commit.
const utf8Bytes = (text: string): number => utf8.encode(text).length;

/** A seed is never live: the reopened Chat restores no stream overlay from it. */
function presentationRow(message: Message): Message {
  if (message.contextLive !== true) return message;
  const { contextLive: _live, ...row } = message;
  return row;
}

// Same tools and threshold as the Host's deferred tool output (session-turn-pages native-payload).
const deferredOutputTools = new Set(['read', 'grep', 'glob', 'list', 'webfetch']);
const largeToolOutput = 16 * 1024;
/** Disk only: settled bulky output (images included) is stored as the Host's slim part and materializes on demand. */
function deferredToolPart(part: Row): Row {
  if (part.type !== 'tool' || part.slim === true || !deferredOutputTools.has(String(part.name ?? part.tool))) return part;
  const state = record(part.state);
  if (state.status !== 'completed') return part;
  const { output, content, ...rest } = state;
  if ((JSON.stringify(output) ?? '').length + (JSON.stringify(content) ?? '').length < largeToolOutput) return part;
  return { ...part, slim: true, state: rest };
}
function durableMessage(message: Message): Message {
  if (message.role !== 'assistant' || !(Number(message.time?.completed) > 0) || !message.content?.some(part => deferredToolPart(part) !== part)) return message;
  const deferred = new Map<Row, Row>();
  const parts = <T,>(items: T): T => Array.isArray(items) ? items.map(item => {
    if (!item || typeof item !== 'object') return item;
    let next = deferred.get(item as Row);
    if (!next) { next = deferredToolPart(item as Row); deferred.set(item as Row, next); }
    return next;
  }) as T : items;
  const raw = message.contextRaw && typeof message.contextRaw === 'object' ? record(message.contextRaw) : undefined;
  const content = parts(message.content);
  return { ...message, content, tools: parts(message.tools), files: parts(message.files),
    contextContent: message.contextContent === message.content ? content : parts(message.contextContent),
    ...(raw ? { contextRaw: { ...raw, ...(Array.isArray(raw.parts) ? { parts: parts(raw.parts) } : {}), ...(Array.isArray(raw.content) ? { content: parts(raw.content) } : {}) } } : {}) };
}

/** The record form writes contextContent that is the content array itself once. */
const recordRow = (message: Message): Message => message.contextContent && message.contextContent === message.content ? { ...message, contextContent: undefined } : message;
// Unchanged rows keep their identity, so each row is measured and slimmed once instead of serializing the window per commit.
const memoryRowSizes = new WeakMap<Message, number>(), durableRows = new WeakMap<Message, Message>(), durableRowSizes = new WeakMap<Message, number>();
/** Approximate heap bytes. `tools`, `content`, `contextContent` and `contextRaw.parts` share part objects, so each object counts once. */
function heapSize(value: unknown, seen: Set<object>): number {
  if (typeof value === 'string') return value.length * 2 + 16;
  if (!value || typeof value !== 'object') return 8;
  if (seen.has(value)) return 8;
  seen.add(value);
  let size = 32;
  if (Array.isArray(value)) for (const item of value) size += heapSize(item, seen);
  else for (const [key, item] of Object.entries(value)) size += key.length * 2 + 8 + heapSize(item, seen);
  return size;
}
function memoryRowSize(message: Message): number {
  let bytes = memoryRowSizes.get(message);
  if (bytes === undefined) { bytes = heapSize(message, new Set()); memoryRowSizes.set(message, bytes); }
  return bytes;
}
function durableRow(message: Message): Message {
  let row = durableRows.get(message);
  if (!row) { row = durableMessage(message); durableRows.set(message, row); }
  return row;
}
/** UTF-8 bytes a durable row adds to its record, including its originalContentIDs entry. */
function durableRowSize(message: Message): number {
  let bytes = durableRowSizes.get(message);
  if (bytes === undefined) {
    bytes = utf8Bytes(JSON.stringify(recordRow(message)) ?? '') + 1 + (message.contextContent && message.contextContent === message.content ? utf8Bytes(JSON.stringify(message.id)) + 1 : 0);
    durableRowSizes.set(message, bytes);
  }
  return bytes;
}

/** Presentation seeds only. createChat remains the sole message/stream/cursor authority. */
// NSH Storage refuses writes past 5 MiB for the whole app; history leaves room for drafts and settings.
const durableHistoryBytes = 3 * 1024 * 1024;
export function createNativeHistoryCache(storage: Storage, limits: { sessions: number; bytes: number; durableSessions: number; durableBytes?: number } = { sessions: 12, bytes: 64 * 1024 * 1024, durableSessions: 150 }, options: { durableDelay?: number } = {}) {
  const durableBytes = limits.durableBytes ?? Math.min(limits.bytes, durableHistoryBytes), durableEntryBytes = Math.floor(durableBytes / 2);
  const memory = new Map<string, { snapshot: Snapshot; bytes: number; validation?: Validation }>();
  // Settled turn diffs are immutable for a turn-changes signature. They live beside the snapshot
  // so a cached transcript and its Changes cards present together.
  const turnChanges = new Map<string, TurnChanges>();
  const turnChangeFlushes = new Map<string, ReturnType<typeof setTimeout>>();
  const turnChangeLimit = 200;
  const revisions = new Map<string, number>();
  const retired = new Set<string>();
  const isRetired = (key: string) => retired.has(authorizationOf(key) ?? '');
  let tail: Promise<unknown> = Promise.resolve(), nextSlot = 0, nextRevision = 0;
  let clearFlight: Promise<void> | undefined, clearVersion = 0;
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.catch(() => {}).then(work); tail = result; return result;
  }
  // Disk writes of one session wait for a quiet period, so an opening fill or a burst of commits
  // serializes once after the transition instead of on every page. Memory is always immediate.
  const durableGates = new Map<string, (flushed: boolean) => void>();
  function durableGate(key: string, current: () => boolean): Promise<() => boolean> {
    if (!options.durableDelay) return Promise.resolve(current);
    // The superseded write runs at once and drops itself on the per-key revision.
    durableGates.get(key)?.(false);
    return new Promise(resolve => {
      const release = (flushed: boolean) => {
        clearTimeout(timer);
        if (durableGates.get(key) === release) durableGates.delete(key);
        // A flush runs before the runtime suspends or the Chat closes: it keeps the currency it has now.
        resolve(flushed && current() ? () => true : current);
      };
      const timer = setTimeout(() => release(false), options.durableDelay);
      durableGates.set(key, release);
    });
  }
  async function readIndex(): Promise<Index> {
    const raw = await storage.getItem(indexKey);
    if (raw === null) return { version: 1, entries: [], garbage: [] };
    const value = record(JSON.parse(raw));
    const validEntry = (entry: unknown): entry is Entry => { const e = record(entry); return typeof e.key === 'string' && typeof e.slot === 'string' && e.slot.startsWith(prefix) && typeof e.bytes === 'number' && e.bytes >= 0; };
    if (value.version !== 1 || !Array.isArray(value.entries) || !value.entries.every(validEntry) || !Array.isArray(value.garbage) || value.garbage.some(slot => typeof slot !== 'string' || !slot.startsWith(prefix)) || value.pending !== undefined && (typeof value.pending !== 'string' || !value.pending.startsWith(prefix))) throw Error('invalid-history-cache-index');
    if (value.retired !== undefined && (!Array.isArray(value.retired) || value.retired.some(pair => typeof pair !== 'string' || authorizationOf(pair) !== pair))) throw Error('invalid-history-cache-retirements');
    if (value.owners !== undefined && (!value.owners || typeof value.owners !== 'object' || Array.isArray(value.owners) || Object.entries(value.owners).some(([slot, pair]) => !slot.startsWith(prefix) || pair !== null && (typeof pair !== 'string' || authorizationOf(pair) !== pair)))) throw Error('invalid-history-cache-owners');
    const index = value as Index;
    for (const pair of index.retired ?? []) retired.add(pair);
    return index;
  }
  async function clean(index: Index) {
    const garbage = [...new Set([...index.garbage, ...(index.pending ? [index.pending] : [])])];
    const failed = new Map<string, unknown>(), owners: Record<string, string | null> = {};
    for (const slot of garbage) {
      let owner = index.owners?.[slot];
      // Old v1 journals have no owner. Recover from the record before deleting;
      // unreadable/malformed records remain unknown, never proof of exact completion.
      if (owner === undefined) {
        try {
          const raw = await storage.getItem(slot);
          if (raw !== null) {
            const value = record(JSON.parse(raw));
            if (value.version === 1 && typeof value.key === 'string') owner = authorizationOf(value.key) ?? null;
          }
        } catch { /* Deletion may still succeed; only failed slots need an owner. */ }
      }
      try { await storage.removeItem(slot); }
      catch (error) { failed.set(slot, error); if (owner !== undefined) owners[slot] = owner; }
    }
    if (garbage.length) {
      index.garbage = [...failed.keys()]; index.owners = owners; delete index.pending;
      // ACK depends on this journal write, including when every deletion succeeded.
      await storage.setItem(indexKey, JSON.stringify(index));
    }
    return failed;
  }
  function garbageOwners(index: Index, entries: Entry[]): Record<string, string | null> {
    return { ...index.owners, ...Object.fromEntries(entries.map(entry => [entry.slot, authorizationOf(entry.key) ?? null])) };
  }
  /** The newest rows within `bytes`; a cut window has no known older cursor, like a partial durable record. */
  function newestWithin(snapshot: Snapshot, bytes: number): { snapshot: Snapshot; bytes: number } {
    let total = 256, start = snapshot.messages.length;
    while (start > 0 && total + memoryRowSize(snapshot.messages[start - 1]) <= bytes) total += memoryRowSize(snapshot.messages[--start]);
    if (start === 0) return { snapshot, bytes: total };
    const messages = snapshot.messages.slice(start), kept = new Set(messages.map(message => message.id));
    const provisional = snapshot.provisional?.filter(id => kept.has(id));
    return { snapshot: { ...snapshot, messages, cursor: null, complete: false, partial: true, provisional: provisional?.length ? provisional : undefined }, bytes: total };
  }
  function retain(key: string, snapshot: Snapshot, bytes: number, validation?: Validation) {
    memory.delete(key);
    // Re-entering must not page a loaded window in again, so the latest entry stays whole and older sessions are
    // evicted first. Only a window past the whole budget keeps its newest rows.
    if (bytes > limits.bytes) {
      ({ snapshot, bytes } = newestWithin(snapshot, limits.bytes)); validation = undefined;
      if (!snapshot.messages.length) return;
    }
    memory.set(key, { snapshot, bytes, validation });
    let total = [...memory.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    for (const [old, entry] of memory) {
      if (memory.size <= limits.sessions && total <= limits.bytes) break;
      total -= entry.bytes; memory.delete(old);
    }
  }
  function turnChangesOf(key: string): TurnChanges {
    let entry = turnChanges.get(key);
    if (entry) turnChanges.delete(key);
    else entry = new Map();
    turnChanges.set(key, entry);
    for (const old of turnChanges.keys()) {
      if (turnChanges.size <= limits.sessions * 2) break;
      if (old !== key) dropTurnChanges(old);
    }
    return entry;
  }
  function trimTurnChanges(entry: TurnChanges) {
    for (const old of entry.keys()) { if (entry.size <= turnChangeLimit) break; entry.delete(old); }
  }
  function dropTurnChanges(key: string) {
    turnChanges.delete(key);
    const flush = turnChangeFlushes.get(key);
    if (flush !== undefined) clearTimeout(flush);
    turnChangeFlushes.delete(key);
  }
  function persistedTurnChanges(key: string) {
    const entry = turnChanges.get(key);
    return entry?.size ? Object.fromEntries([...entry].map(([turn, files]) => [turn, files.map(turnChangeSummary)])) : undefined;
  }
  /** The durable record within its per-session share; an oversized window keeps its newest messages. */
  function durableRecord(data: Snapshot, serializeRecord: (value: Snapshot) => string): { raw: string; bytes: number } | undefined {
    const slotBytes = 64, rows = data.messages.map(durableRow);
    // Measure from the newest row and serialize only what is kept; the whole window is never serialized to be cut.
    let budget = durableEntryBytes - slotBytes - 64 - utf8Bytes(serializeRecord({ ...data, messages: [], provisional: undefined })) - utf8Bytes(JSON.stringify(data.provisional ?? []));
    let start = rows.length;
    while (start > 0) {
      const size = durableRowSize(rows[start - 1]);
      if (size > budget) break;
      budget -= size; start--;
    }
    if (start === rows.length) return;
    const messages = rows.slice(start), kept = new Set(messages.map(message => message.id));
    const provisional = data.provisional?.filter(id => kept.has(id));
    // A suffix has no known older cursor; the next newest Host page supplies one.
    const value = start === 0 ? { ...data, messages } : { ...data, messages, cursor: null, complete: false, partial: true, provisional: provisional?.length ? provisional : undefined };
    const raw = serializeRecord(value);
    return { raw, bytes: utf8Bytes(raw) + slotBytes };
  }
  const api = {
    /** Capture before peek/read; recheck synchronously at the consumer's seed write. */
    captureRead(key: string | null): () => boolean {
      const version = clearVersion;
      return () => !!key && version === clearVersion && !isRetired(key);
    },
    peek(key: string | null): Snapshot | undefined {
      if (!key || isRetired(key)) return;
      const entry = memory.get(key);
      if (entry) { memory.delete(key); memory.set(key, entry); }
      return entry?.snapshot;
    },
    validation(key: string | null): Validation | undefined { return key ? memory.get(key)?.validation : undefined; },
    markValidated(key: string, snapshot: Snapshot, validation?: Validation) {
      const entry = memory.get(key);
      if (entry && entry.snapshot.cursor === snapshot.cursor && entry.snapshot.complete === snapshot.complete
        && entry.snapshot.revert === snapshot.revert && entry.snapshot.messages.length === snapshot.messages.length
        && entry.snapshot.messages.every((row, index) => row === snapshot.messages[index])) entry.validation = validation;
    },
    invalidateValidation(key: string | null) {
      const entry = key ? memory.get(key) : undefined;
      if (entry) entry.validation = undefined;
    },
    async read(key: string | null): Promise<Snapshot | undefined> {
      if (!key || isRetired(key)) return;
      const revision = revisions.get(key), version = clearVersion;
      return serialize(async () => {
        if (version !== clearVersion) return;
        const index = await readIndex(); await clean(index);
        if (version !== clearVersion || isRetired(key)) return;
        const entry = index.entries.find(entry => entry.key === key);
        if (!entry) return;
        const raw = await storage.getItem(entry.slot);
        if (version !== clearVersion || raw === null || raw.length * 2 > limits.bytes || revisions.get(key) !== revision) return;
        const value = record(JSON.parse(raw)), snapshot = record(value.snapshot);
        const objectRows = (items: unknown) => Array.isArray(items) && items.every(item => item !== null && typeof item === 'object' && !Array.isArray(item));
        const validMessage = (item: unknown) => { const m = record(item); return typeof m.id === 'string' && !!m.id && ['user', 'assistant', 'compaction'].includes(String(m.role)) && typeof m.text === 'string' && typeof m.reasoning === 'string' && typeof m.error === 'string' && ['tools', 'cards', 'files'].every(field => objectRows(m[field])) && (m.content === undefined || objectRows(m.content)); };
        if (value.version !== 1 || value.key !== key || !Array.isArray(snapshot.messages) || !snapshot.messages.every(validMessage) || new Set(snapshot.messages.map(item => record(item).id)).size !== snapshot.messages.length || !(snapshot.cursor === null || typeof snapshot.cursor === 'string') || typeof snapshot.complete !== 'boolean' || snapshot.revert !== null && typeof record(snapshot.revert).messageID !== 'string') return;
        if (snapshot.provisional !== undefined && (!Array.isArray(snapshot.provisional) || snapshot.provisional.some(id => typeof id !== 'string'))) return;
        if (snapshot.partial !== undefined && snapshot.partial !== true) return;
        const result = snapshot as Snapshot;
        const originalContent = new Set(Array.isArray(value.originalContentIDs) ? value.originalContentIDs : []);
        for (const message of result.messages) if (originalContent.has(message.id)) message.contextContent = message.content;
        index.entries = [...index.entries.filter(e => e !== entry), entry]; await storage.setItem(indexKey, JSON.stringify(index));
        if (version !== clearVersion || isRetired(key) || revisions.get(key) !== revision) return;
        const restored = parseTurnChanges(value.turnChanges);
        if (restored.size) {
          const entry = turnChangesOf(key);
          for (const [turn, files] of restored) if (!entry.has(turn)) entry.set(turn, files);
          trimTurnChanges(entry);
        }
        if (!memory.has(key) && result.messages.length) retain(key, result, raw.length * 2);
        return result;
      });
    },
    write(key: string | null, snapshot: Snapshot, current: () => boolean, validation?: Validation): Promise<void> {
      if (!key || isRetired(key) || !current()) return Promise.resolve();
      const revision = ++nextRevision, version = clearVersion; revisions.set(key, revision);
      // Serialization happens only after successful history/exact-fill commits, never per token/input.
      // Keep the whole displayed window, including a running tail, so a reopen shows what was left.
      const messages = snapshot.messages.map(presentationRow);
      const known = new Set(messages.map(message => message.id));
      const provisional = snapshot.provisional?.filter(id => known.has(id));
      const { provisional: _provisional, ...rest } = snapshot;
      const data: Snapshot = { ...rest, messages, ...(provisional?.length ? { provisional } : {}) };
      const turns = persistedTurnChanges(key);
      // contextContent that is the content array itself is written once and restored on read.
      const serializeRecord = (value: Snapshot) => JSON.stringify({ version: 1, key,
        snapshot: { ...value, messages: value.messages.map(recordRow) },
        originalContentIDs: value.messages.filter(message => message.contextContent && message.contextContent === message.content).map(message => message.id), turnChanges: turns });
      const bytes = messages.reduce((sum, message) => sum + memoryRowSize(message), 256);
      retain(key, data, bytes, isSettledHistorySnapshot(snapshot) ? validation : undefined);
      const work = durableGate(key, current).then(writable => serialize(async () => {
        if (version !== clearVersion || isRetired(key) || !writable() || revisions.get(key) !== revision) return;
        // Only the newest queued revision serializes; a burst of page commits writes once.
        const durable = durableRecord(data, serializeRecord);
        if (!durable) return;
        const index = await readIndex(); await clean(index);
        if (version !== clearVersion || isRetired(key) || !writable() || revisions.get(key) !== revision) return;
        const reserved = new Set([...index.entries.map(entry => entry.slot), ...index.garbage, ...(index.pending ? [index.pending] : [])]);
        let slot: string;
        do { slot = `${prefix}${Date.now().toString(36)}-${++nextSlot}-${Math.random().toString(36).slice(2)}`; } while (reserved.has(slot));
        // The shared Storage quota rejects a write before anything is evicted, so make room first.
        // The previous record of this session stays readable until the new one commits, unless only it can make room.
        const kept = index.entries.filter(entry => entry.key !== key), evicted: Entry[] = [];
        let previous = index.entries.filter(entry => entry.key === key);
        let total = [...kept, ...previous].reduce((sum, entry) => sum + entry.bytes, durable.bytes);
        while (kept.length && (kept.length + 1 > limits.durableSessions || total > durableBytes)) { const entry = kept.shift()!; total -= entry.bytes; evicted.push(entry); }
        if (total > durableBytes) { evicted.push(...previous); previous = []; }
        // Journal the candidate before writing it. A crash or failed commit leaves only garbage to clean.
        const candidate: Index = { ...index, entries: [...kept, ...previous], pending: slot, garbage: [...new Set([...index.garbage, ...evicted.map(entry => entry.slot)])],
          owners: { ...garbageOwners(index, evicted), [slot]: authorizationOf(key) ?? null } };
        await storage.setItem(indexKey, JSON.stringify(candidate));
        let journal = candidate;
        if (evicted.length) {
          const failed: string[] = [];
          for (const entry of evicted) { try { await storage.removeItem(entry.slot); } catch { failed.push(entry.slot); } }
          journal = { ...candidate, garbage: [...new Set([...index.garbage, ...failed])] };
          await storage.setItem(indexKey, JSON.stringify(journal));
        }
        await storage.setItem(slot, durable.raw);
        if (version !== clearVersion || isRetired(key) || !writable() || revisions.get(key) !== revision) { await clean(journal); return; }
        const { pending: _pending, ...committed } = journal;
        const next: Index = { ...committed, entries: [...kept, { key, slot, bytes: durable.bytes }],
          garbage: [...new Set([...committed.garbage, ...previous.map(entry => entry.slot)])], owners: { ...committed.owners, ...garbageOwners(index, previous) } };
        await storage.setItem(indexKey, JSON.stringify(next));
        if (next.garbage.length) await clean(next);
      }));
      return work.finally(() => { if (revisions.get(key) === revision) revisions.delete(key); });
    },
    /** Writes the pending disk record now: before the runtime suspends and when a Chat closes. */
    flushDurable(key?: string | null) {
      for (const [pending, release] of [...durableGates]) if (key === undefined || pending === key) release(true);
    },
    peekTurnChanges(key: string | null, turn: string): readonly HistoricalChange[] | undefined {
      if (!key || isRetired(key)) return;
      return turnChanges.get(key)?.get(turn);
    },
    /** Memory is immediate. Disk joins the retained snapshot record, coalesced per session. */
    rememberTurnChanges(key: string | null, turn: string, files: readonly HistoricalChange[]) {
      if (!key || isRetired(key)) return;
      const entry = turnChangesOf(key);
      entry.delete(turn); entry.set(turn, files); trimTurnChanges(entry);
      if (turnChangeFlushes.has(key)) return;
      const version = clearVersion;
      turnChangeFlushes.set(key, setTimeout(() => {
        turnChangeFlushes.delete(key);
        const retained = memory.get(key);
        // Without a retained snapshot, the next history write carries these entries.
        if (!retained || version !== clearVersion || isRetired(key) || !turnChanges.has(key)) return;
        // A newer history write supersedes this one through the per-key revision.
        void api.write(key, retained.snapshot, () => true, retained.validation).catch(() => {});
      }, 300));
    },
    invalidate(key: string | null): Promise<void> {
      if (!key) return Promise.resolve();
      const revision = ++nextRevision; revisions.set(key, revision); memory.delete(key);
      const work = serialize(async () => {
        const index = await readIndex(); await clean(index);
        const removed = index.entries.filter(entry => entry.key === key);
        const next: Index = { ...index, entries: index.entries.filter(entry => entry.key !== key), garbage: [...new Set([...index.garbage, ...removed.map(entry => entry.slot)])], owners: garbageOwners(index, removed) };
        await storage.setItem(indexKey, JSON.stringify(next)); await clean(next);
      });
      return work.finally(() => { if (revisions.get(key) === revision) revisions.delete(key); });
    },
    retireAuthorization(connectionID: string, authorizationID: string): Promise<void> {
      if (typeof connectionID !== 'string' || !connectionID || typeof authorizationID !== 'string' || !authorizationID) return Promise.reject(Error('invalid-history-cache-authorization'));
      const pair = JSON.stringify([connectionID, authorizationID]);
      retired.add(pair);
      for (const key of memory.keys()) if (authorizationOf(key) === pair) memory.delete(key);
      for (const key of [...turnChanges.keys()]) if (authorizationOf(key) === pair) dropTurnChanges(key);
      return serialize(async () => {
        const index = await readIndex();
        const removed = index.entries.filter(entry => authorizationOf(entry.key) === pair);
        const next: Index = { ...index, entries: index.entries.filter(entry => authorizationOf(entry.key) !== pair), retired: [...new Set([...(index.retired ?? []), pair])], garbage: [...new Set([...index.garbage, ...removed.map(entry => entry.slot)])], owners: garbageOwners(index, removed) };
        // Tombstone and deletion journal must be durable before any physical deletion.
        await storage.setItem(indexKey, JSON.stringify(next));
        const failed = await clean(next);
        for (const [slot, error] of failed) if (next.owners?.[slot] === undefined || next.owners[slot] === pair) throw error;
      });
    },
    /** Explicit, confirmed local history cleanup; never an authorization retirement ACK. */
    clear(): Promise<void> {
      if (clearFlight) return clearFlight;
      clearVersion++; memory.clear();
      for (const key of [...turnChanges.keys()]) dropTurnChanges(key);
      const work = serialize(async () => {
        const index = await readIndex();
        const next: Index = { ...index, entries: [], garbage: [...new Set([...index.garbage, ...index.entries.map(entry => entry.slot)])], owners: garbageOwners(index, index.entries) };
        await storage.setItem(indexKey, JSON.stringify(next));
        const failed = await clean(next);
        if (failed.size) throw failed.values().next().value;
      });
      clearFlight = work.finally(() => { clearFlight = undefined; });
      return clearFlight;
    },
    clearMemory() { memory.clear(); for (const key of [...turnChanges.keys()]) dropTurnChanges(key); },
  };
  return api;
}
