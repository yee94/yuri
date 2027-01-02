import { isSettledHistoryMessage } from './history-cache';
import { record, text, type Message, type Row } from './model';
import type { SwarmSessionOpenResult } from './swarm-catalog-client';

const SWARM_TRANSCRIPT_CACHE_MAX_ENTRIES = 48;
const SWARM_TRANSCRIPT_CACHE_MAX_BYTES = 12 * 1024 * 1024;
const SWARM_TRANSCRIPT_CACHE_MAX_ITEM_BYTES = 4 * 1024 * 1024;

export const SWARM_MOBILE_HISTORY_NAMESPACE = '__yuri_swarm_mobile__';
export const SWARM_MOBILE_DURABLE_MAX_MESSAGES = 40;
const SWARM_PREFETCH_MAX_CONCURRENT_HOVER = 2;
const SWARM_PREFETCH_COOLDOWN_MS = 3_000;
const NON_FINAL_FINISHES = new Set(['tool-calls', 'error', 'content-filter', 'unknown']);
const RUNNING_TOOL_STATES = new Set(['pending', 'running', 'queued', 'in_progress']);

export type SwarmTranscriptCacheSurface = 'desktop' | 'mobile';

export type SwarmTranscriptCacheKey = Readonly<{
  surface: SwarmTranscriptCacheSurface;
  accountScope: string;
  hostId: string;
  lease: string;
  deviceId: string;
  instanceId: string;
  sid: string;
  writerEpoch: number;
}>;

export type SwarmTranscriptSessionPartition = Omit<SwarmTranscriptCacheKey, 'writerEpoch'>;

export type SwarmTranscriptScopeFilter = Readonly<{
  surface?: SwarmTranscriptCacheSurface;
  accountScope?: string;
  hostId?: string;
  lease?: string;
}>;

/**
 * Full authoritative transcript page snapshot cached in memory for Swarm SWR.
 * Deliberately excludes live/running state (`liveState`, `busy`, `permissions`, `forms`,
 * `inbox`, `streamingMessageIDs`, `eventCut`, `readOnly`, `streamState`).
 */
export type SwarmTranscriptCacheEntry = Readonly<{
  sid: string;
  writerEpoch: number;
  contentRevision: number;
  pageDigest?: string;
  messages: readonly Message[];
  next: string | null;
  hasLoadedOlder: boolean;
  sourceDeviceName?: string;
  updatedAt: number;
}>;

type NormalizedKey = Readonly<{
  serialized: string;
  surface: SwarmTranscriptCacheSurface;
  accountScope: string;
  hostId: string;
  lease: string;
  deviceId: string;
  instanceId: string;
  sid: string;
  writerEpoch: number;
}>;

type StoredRecord = {
  key: NormalizedKey;
  entry: SwarmTranscriptCacheEntry;
  bytes: number;
};

function cleanToken(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeEpoch(value: number): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function normalizeKey(input: SwarmTranscriptCacheKey): NormalizedKey | null {
  const accountScope = cleanToken(input.accountScope);
  const hostId = cleanToken(input.hostId);
  const lease = cleanToken(input.lease);
  const deviceId = cleanToken(input.deviceId);
  const instanceId = cleanToken(input.instanceId);
  const sid = cleanToken(input.sid);
  const writerEpoch = normalizeEpoch(input.writerEpoch);
  if (!accountScope || !hostId || !lease || !deviceId || !instanceId || !sid || writerEpoch === null) {
    return null;
  }
  const serialized = JSON.stringify([
    input.surface,
    accountScope,
    hostId,
    lease,
    deviceId,
    instanceId,
    sid,
    writerEpoch,
  ]);
  return {
    serialized,
    surface: input.surface,
    accountScope,
    hostId,
    lease,
    deviceId,
    instanceId,
    sid,
    writerEpoch,
  };
}

function estimateRowBytes(row: Row, depth = 0): number {
  if (depth > 3) return 64;
  let bytes = 64;
  for (const [k, v] of Object.entries(row)) {
    bytes += k.length * 2 + 16;
    if (typeof v === 'string') {
      bytes += v.length * 2;
    } else if (Array.isArray(v)) {
      bytes += 32;
      for (const item of v) {
        if (typeof item === 'string') bytes += item.length * 2;
        else if (item && typeof item === 'object') bytes += estimateRowBytes(item as Row, depth + 1);
        else bytes += 16;
      }
    } else if (v && typeof v === 'object') {
      bytes += estimateRowBytes(v as Row, depth + 1);
    } else {
      bytes += 16;
    }
  }
  return bytes;
}

function estimateEntryBytes(key: NormalizedKey, entry: SwarmTranscriptCacheEntry): number {
  let bytes = key.serialized.length * 2 + 256;
  if (entry.pageDigest) bytes += entry.pageDigest.length * 2;
  if (entry.next) bytes += entry.next.length * 2;
  if (entry.sourceDeviceName) bytes += entry.sourceDeviceName.length * 2;
  for (const msg of entry.messages) {
    bytes += 256;
    bytes += (msg.id.length + msg.role.length + msg.text.length + msg.reasoning.length + msg.error.length) * 2;
    if (msg.agent) bytes += msg.agent.length * 2;
    if (msg.modelID) bytes += msg.modelID.length * 2;
    if (msg.providerID) bytes += msg.providerID.length * 2;
    for (const tool of msg.tools) bytes += estimateRowBytes(tool);
    for (const card of msg.cards) bytes += estimateRowBytes(card);
    for (const file of msg.files) bytes += estimateRowBytes(file);
    if (msg.contextRaw) bytes += estimateRowBytes(msg.contextRaw);
  }
  return bytes;
}

export function createSwarmTranscriptCache(options?: {
  maxEntries?: number;
  maxBytes?: number;
  maxItemBytes?: number;
}) {
  const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? SWARM_TRANSCRIPT_CACHE_MAX_ENTRIES));
  const maxBytes = Math.max(1024, Math.floor(options?.maxBytes ?? SWARM_TRANSCRIPT_CACHE_MAX_BYTES));
  const maxItemBytes = Math.max(1024, Math.floor(options?.maxItemBytes ?? SWARM_TRANSCRIPT_CACHE_MAX_ITEM_BYTES));

  const records = new Map<string, StoredRecord>();
  let totalBytes = 0;

  function removeSerialized(serialized: string): boolean {
    const existing = records.get(serialized);
    if (!existing) return false;
    records.delete(serialized);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
    return true;
  }

  function evictToLimits(): void {
    while (records.size > maxEntries || totalBytes > maxBytes) {
      const oldestKey = records.keys().next().value;
      if (oldestKey === undefined) break;
      removeSerialized(oldestKey);
    }
  }

  function get(key: SwarmTranscriptCacheKey): SwarmTranscriptCacheEntry | null {
    const norm = normalizeKey(key);
    if (!norm) return null;
    const hit = records.get(norm.serialized);
    if (!hit) return null;
    records.delete(norm.serialized);
    records.set(norm.serialized, hit);
    return hit.entry;
  }

  function set(key: SwarmTranscriptCacheKey, entry: SwarmTranscriptCacheEntry): boolean {
    const norm = normalizeKey(key);
    if (!norm) return false;
    if (entry.sid !== norm.sid || entry.writerEpoch !== norm.writerEpoch) return false;
    const previous = records.get(norm.serialized);
    if (previous && previous.entry.contentRevision > entry.contentRevision) return false;
    const normalizedDigest = typeof entry.pageDigest === 'string' && entry.pageDigest.trim() ? entry.pageDigest.trim() : undefined;
    const storedEntry: SwarmTranscriptCacheEntry = {
      sid: norm.sid,
      writerEpoch: norm.writerEpoch,
      contentRevision: Number.isFinite(entry.contentRevision) ? entry.contentRevision : 0,
      ...(normalizedDigest ? { pageDigest: normalizedDigest } : {}),
      messages: [...entry.messages],
      next: entry.next,
      hasLoadedOlder: entry.hasLoadedOlder === true,
      ...(entry.sourceDeviceName ? { sourceDeviceName: entry.sourceDeviceName } : {}),
      updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now(),
    };
    const bytes = estimateEntryBytes(norm, storedEntry);
    removeSerialized(norm.serialized);
    if (bytes > maxItemBytes || bytes > maxBytes) {
      return false;
    }
    records.set(norm.serialized, { key: norm, entry: storedEntry, bytes });
    totalBytes += bytes;
    evictToLimits();
    return true;
  }

  function clearPageDigest(key: SwarmTranscriptCacheKey): void {
    const norm = normalizeKey(key);
    if (!norm) return;
    const hit = records.get(norm.serialized);
    if (!hit || hit.entry.pageDigest === undefined) return;
    const { pageDigest: _dropped, ...rest } = hit.entry;
    hit.entry = rest;
  }

  function invalidateSession(partition: SwarmTranscriptSessionPartition, keepWriterEpoch?: number): number {
    const accountScope = cleanToken(partition.accountScope);
    const hostId = cleanToken(partition.hostId);
    const lease = cleanToken(partition.lease);
    const deviceId = cleanToken(partition.deviceId);
    const instanceId = cleanToken(partition.instanceId);
    const sid = cleanToken(partition.sid);
    if (!accountScope || !hostId || !lease || !deviceId || !instanceId || !sid) return 0;
    let removed = 0;
    for (const [serialized, rec] of [...records.entries()]) {
      if (
        rec.key.surface === partition.surface &&
        rec.key.accountScope === accountScope &&
        rec.key.hostId === hostId &&
        rec.key.lease === lease &&
        rec.key.deviceId === deviceId &&
        rec.key.instanceId === instanceId &&
        rec.key.sid === sid &&
        (keepWriterEpoch === undefined || rec.key.writerEpoch !== keepWriterEpoch)
      ) {
        if (removeSerialized(serialized)) removed++;
      }
    }
    return removed;
  }

  function invalidateScope(filter: SwarmTranscriptScopeFilter): number {
    const hasAccount = filter.accountScope !== undefined;
    const hasHost = filter.hostId !== undefined;
    const hasLease = filter.lease !== undefined;
    const hasSurface = filter.surface !== undefined;
    if (!hasAccount && !hasHost && !hasLease && !hasSurface) return 0;
    const accountScope = hasAccount ? cleanToken(filter.accountScope) : undefined;
    const hostId = hasHost ? cleanToken(filter.hostId) : undefined;
    const lease = hasLease ? cleanToken(filter.lease) : undefined;
    if ((hasAccount && !accountScope) || (hasHost && !hostId) || (hasLease && !lease)) return 0;
    let removed = 0;
    for (const [serialized, rec] of [...records.entries()]) {
      if (
        (!hasSurface || rec.key.surface === filter.surface) &&
        (!hasAccount || rec.key.accountScope === accountScope) &&
        (!hasHost || rec.key.hostId === hostId) &&
        (!hasLease || rec.key.lease === lease)
      ) {
        if (removeSerialized(serialized)) removed++;
      }
    }
    return removed;
  }

  function clear(): void {
    records.clear();
    totalBytes = 0;
  }

  function has(key: SwarmTranscriptCacheKey): boolean {
    const norm = normalizeKey(key);
    return norm !== null && records.has(norm.serialized);
  }

  function hasPartition(partition: SwarmTranscriptSessionPartition): boolean {
    const accountScope = cleanToken(partition.accountScope);
    const hostId = cleanToken(partition.hostId);
    const lease = cleanToken(partition.lease);
    const deviceId = cleanToken(partition.deviceId);
    const instanceId = cleanToken(partition.instanceId);
    const sid = cleanToken(partition.sid);
    if (!accountScope || !hostId || !lease || !deviceId || !instanceId || !sid) return false;
    for (const rec of records.values()) {
      if (
        rec.key.surface === partition.surface &&
        rec.key.accountScope === accountScope &&
        rec.key.hostId === hostId &&
        rec.key.lease === lease &&
        rec.key.deviceId === deviceId &&
        rec.key.instanceId === instanceId &&
        rec.key.sid === sid
      ) {
        return true;
      }
    }
    return false;
  }

  function stats(): Readonly<{ entries: number; bytes: number }> {
    return { entries: records.size, bytes: totalBytes };
  }

  return {
    get,
    has,
    hasPartition,
    set,
    clearPageDigest,
    invalidateSession,
    invalidateScope,
    clear,
    stats,
  };
}

export type SwarmTranscriptCache = ReturnType<typeof createSwarmTranscriptCache>;

export type MobileSwarmHistoryKeyInput = Readonly<{
  accountScope: string;
  membershipEpoch: number;
  deviceId: string;
  instanceId: string;
  sid: string;
  writerEpoch: number;
}>;

export type ParsedMobileSwarmHistoryKey = Readonly<{
  accountScope: string;
  membershipEpoch: number;
  deviceId: string;
  instanceId: string;
  sid: string;
  writerEpoch: number;
}>;

/**
 * Builds a strictly isolated durable history-cache key for visited mobile Swarm sessions.
 * Partitions by namespace, verified account scope + membership epoch, writer device, writer
 * instance, sid, and writer epoch so cross-account / cross-device / cross-epoch reads never collide.
 */
export function mobileSwarmHistoryCacheKey(input: MobileSwarmHistoryKeyInput): string | null {
  const accountScope = cleanToken(input.accountScope);
  const deviceId = cleanToken(input.deviceId);
  const instanceId = cleanToken(input.instanceId);
  const sid = cleanToken(input.sid);
  const membershipEpoch = normalizeEpoch(input.membershipEpoch);
  const writerEpoch = normalizeEpoch(input.writerEpoch);
  if (!accountScope || !deviceId || !instanceId || !sid || membershipEpoch === null || writerEpoch === null) {
    return null;
  }
  return JSON.stringify([
    SWARM_MOBILE_HISTORY_NAMESPACE,
    `${accountScope}#m${membershipEpoch}`,
    deviceId,
    instanceId,
    sid,
    writerEpoch,
  ]);
}

export function parseMobileSwarmHistoryCacheKey(key: string): ParsedMobileSwarmHistoryKey | null {
  if (typeof key !== 'string' || !key.startsWith('[')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 6) return null;
  if (parsed[0] !== SWARM_MOBILE_HISTORY_NAMESPACE) return null;
  const authPart = typeof parsed[1] === 'string' ? parsed[1] : '';
  const deviceId = cleanToken(typeof parsed[2] === 'string' ? parsed[2] : '');
  const instanceId = cleanToken(typeof parsed[3] === 'string' ? parsed[3] : '');
  const sid = cleanToken(typeof parsed[4] === 'string' ? parsed[4] : '');
  const writerEpoch = typeof parsed[5] === 'number' ? normalizeEpoch(parsed[5]) : null;
  const mMatch = /^(.*)#m(\d+)$/.exec(authPart);
  if (!mMatch || !deviceId || !instanceId || !sid || writerEpoch === null) return null;
  const accountScope = cleanToken(mMatch[1]);
  const membershipEpoch = normalizeEpoch(Number(mMatch[2]));
  if (!accountScope || membershipEpoch === null) return null;
  return {
    accountScope,
    membershipEpoch,
    deviceId,
    instanceId,
    sid,
    writerEpoch,
  };
}

export function matchesMobileSwarmHistoryAccount(key: string, accountScope?: string): boolean {
  const parsed = parseMobileSwarmHistoryCacheKey(key);
  if (!parsed) return false;
  if (accountScope === undefined) return true;
  const cleanAccount = cleanToken(accountScope);
  return Boolean(cleanAccount) && parsed.accountScope === cleanAccount;
}

export function matchesMobileSwarmHistorySession(
  key: string,
  partition: Readonly<{ accountScope: string; deviceId: string; instanceId: string; sid: string }>,
  keepWriterEpoch?: number,
): boolean {
  const parsed = parseMobileSwarmHistoryCacheKey(key);
  if (!parsed) return false;
  const accountScope = cleanToken(partition.accountScope);
  const deviceId = cleanToken(partition.deviceId);
  const instanceId = cleanToken(partition.instanceId);
  const sid = cleanToken(partition.sid);
  if (!accountScope || !deviceId || !instanceId || !sid) return false;
  return (
    parsed.accountScope === accountScope &&
    parsed.deviceId === deviceId &&
    parsed.instanceId === instanceId &&
    parsed.sid === sid &&
    (keepWriterEpoch === undefined || parsed.writerEpoch !== keepWriterEpoch)
  );
}

function hasRunningTool(m: Message): boolean {
  const inspect = (parts: readonly Row[] | undefined): boolean => {
    if (!Array.isArray(parts)) return false;
    for (const part of parts) {
      if (part.type !== 'tool') continue;
      const state = record(part.state);
      const status = text(state.status).trim().toLowerCase();
      if (status && RUNNING_TOOL_STATES.has(status)) return true;
    }
    return false;
  };
  return inspect(m.tools) || inspect(m.content);
}

/**
 * Mobile durable Swarm persistence allowlist: settled user/assistant text only.
 * Excludes streaming/unsettled messages, errors, running tools, tool outputs, files, reasoning,
 * and runtime metadata.
 */
export function isSettledSwarmTextMessage(
  m: Message,
  streamingIds?: ReadonlySet<string>,
): boolean {
  if (!m.id || m.contextLive === true) return false;
  if (streamingIds?.has(m.id)) return false;
  if (m.role !== 'user' && m.role !== 'assistant') return false;
  if (m.role === 'user') return m.text.length > 0;
  if (m.error) return false;
  if (hasRunningTool(m)) return false;
  const finish = typeof m.finish === 'string' ? m.finish.trim() : '';
  if (finish && NON_FINAL_FINISHES.has(finish)) return false;
  const settled = isSettledHistoryMessage(m) || (finish.length > 0 && !NON_FINAL_FINISHES.has(finish));
  if (!settled) return false;
  return m.text.length > 0;
}

export function projectSettledSwarmTextMessages(
  messages: readonly Message[],
  streamingIds?: ReadonlySet<string>,
  maxMessages = SWARM_MOBILE_DURABLE_MAX_MESSAGES,
): Message[] {
  const settled: Message[] = [];
  for (const m of messages) {
    if (!isSettledSwarmTextMessage(m, streamingIds)) continue;
    const created = m.time?.created;
    const completed = m.time?.completed;
    const time =
      (typeof created === 'number' && Number.isFinite(created)) ||
      (typeof completed === 'number' && Number.isFinite(completed))
        ? {
            ...(typeof created === 'number' && Number.isFinite(created) ? { created } : {}),
            ...(typeof completed === 'number' && Number.isFinite(completed) ? { completed } : {}),
          }
        : undefined;
    settled.push({
      id: m.id,
      role: m.role,
      text: m.text,
      reasoning: '',
      tools: [],
      cards: [],
      files: [],
      error: '',
      ...(m.finish ? { finish: m.finish } : {}),
      ...(time ? { time } : {}),
    });
  }
  const bound = Math.max(1, Math.floor(maxMessages));
  return settled.length > bound ? settled.slice(settled.length - bound) : settled;
}

export type SwarmTranscriptPrefetchMode = 'hover' | 'press';

type NormalizedPartition = Readonly<{
  serialized: string;
  surface: SwarmTranscriptCacheSurface;
  accountScope: string;
  hostId: string;
  lease: string;
  deviceId: string;
  instanceId: string;
  sid: string;
}>;

function normalizePartition(input: SwarmTranscriptSessionPartition): NormalizedPartition | null {
  const accountScope = cleanToken(input.accountScope);
  const hostId = cleanToken(input.hostId);
  const lease = cleanToken(input.lease);
  const deviceId = cleanToken(input.deviceId);
  const instanceId = cleanToken(input.instanceId);
  const sid = cleanToken(input.sid);
  if (!accountScope || !hostId || !lease || !deviceId || !instanceId || !sid) return null;
  const serialized = JSON.stringify([input.surface, accountScope, hostId, lease, deviceId, instanceId, sid]);
  return {
    serialized,
    surface: input.surface,
    accountScope,
    hostId,
    lease,
    deviceId,
    instanceId,
    sid,
  };
}

function classifyPrefetchError(err: unknown): 'not_found' | 'revoked' | 'transient' {
  const r = record(err);
  const code = text(r.code).trim().toLowerCase();
  const status = typeof r.status === 'number' ? r.status : undefined;
  if (code === 'not_found' || status === 404) return 'not_found';
  if (
    code === 'revoked' ||
    code === 'denied' ||
    code === 'unauthorized' ||
    code === 'forbidden' ||
    status === 401 ||
    status === 403
  ) {
    return 'revoked';
  }
  return 'transient';
}

type PrefetchFlight = {
  writerEpoch?: number;
  partition: NormalizedPartition;
  promise: Promise<SwarmSessionOpenResult>;
  invalidated: boolean;
};

export type SwarmTranscriptPrefetchRequest = Readonly<{
  partition: SwarmTranscriptSessionPartition;
  writerEpoch?: number;
  mode: SwarmTranscriptPrefetchMode;
  fetcher: () => Promise<SwarmSessionOpenResult>;
  isStillValid?: () => boolean;
  onRevoked?: () => void;
  onNotFound?: () => void;
}>;

export function createSwarmTranscriptPrefetcher(
  cache: SwarmTranscriptCache,
  options?: {
    maxConcurrentHover?: number;
    cooldownMs?: number;
    now?: () => number;
  },
) {
  const maxConcurrentHover = Math.max(1, Math.floor(options?.maxConcurrentHover ?? SWARM_PREFETCH_MAX_CONCURRENT_HOVER));
  const cooldownMs = Math.max(0, Math.floor(options?.cooldownMs ?? SWARM_PREFETCH_COOLDOWN_MS));
  const now = options?.now ?? (() => Date.now());
  const flights = new Map<string, PrefetchFlight>();
  const cooldowns = new Map<string, number>();

  function pruneCooldowns(ts: number): void {
    for (const [k, until] of cooldowns) {
      if (until <= ts) cooldowns.delete(k);
    }
  }

  function hasMemoryHit(norm: NormalizedPartition, writerEpoch?: number): boolean {
    const validEpoch = typeof writerEpoch === 'number' ? normalizeEpoch(writerEpoch) : null;
    if (validEpoch !== null) {
      return cache.has({ ...norm, writerEpoch: validEpoch });
    }
    return cache.hasPartition(norm);
  }

  function prefetch(input: SwarmTranscriptPrefetchRequest): Promise<SwarmSessionOpenResult | null> {
    const norm = normalizePartition(input.partition);
    if (!norm) return Promise.resolve(null);
    if (input.isStillValid && !input.isStillValid()) return Promise.resolve(null);

    // Memory-first: when the latest page is already cached in memory, skip speculative prefetch.
    if (hasMemoryHit(norm, input.writerEpoch)) return Promise.resolve(null);

    // Deduplicate concurrent hover/press intents on the same session partition.
    const existing = flights.get(norm.serialized);
    if (existing && !existing.invalidated) {
      if (existing.writerEpoch === input.writerEpoch) return existing.promise.catch(() => null);
      existing.invalidated = true;
      flights.delete(norm.serialized);
    }

    const ts = now();
    pruneCooldowns(ts);
    if (input.mode === 'hover') {
      if (flights.size >= maxConcurrentHover) return Promise.resolve(null);
      const until = cooldowns.get(norm.serialized) ?? 0;
      if (until > ts) return Promise.resolve(null);
    }

    const flight: PrefetchFlight = {
      writerEpoch: input.writerEpoch,
      partition: norm,
      invalidated: false,
      promise: Promise.resolve() as unknown as Promise<SwarmSessionOpenResult>,
    };

    const rawPromise = (async () => input.fetcher())()
      .then(res => {
        if (!flight.invalidated && (!input.isStillValid || input.isStillValid())) {
          if (!res.readOnly) {
            cache.set(
              {
                surface: norm.surface,
                accountScope: norm.accountScope,
                hostId: norm.hostId,
                lease: norm.lease,
                deviceId: norm.deviceId,
                instanceId: norm.instanceId,
                sid: norm.sid,
                writerEpoch: res.writerEpoch,
              },
              {
                sid: res.sid,
                writerEpoch: res.writerEpoch,
                contentRevision: res.contentRevision,
                ...(res.pageDigest ? { pageDigest: res.pageDigest } : {}),
                messages: res.messages,
                next: res.next,
                hasLoadedOlder: false,
                ...(res.sourceDeviceName ? { sourceDeviceName: res.sourceDeviceName } : {}),
                updatedAt: now(),
              },
            );
          } else if (cooldownMs > 0) {
            cooldowns.set(norm.serialized, now() + cooldownMs);
          }
        }
        return res;
      })
      .catch(err => {
        if (!flight.invalidated) {
          const kind = classifyPrefetchError(err);
          if (kind === 'not_found') {
            cache.invalidateSession(norm);
            input.onNotFound?.();
          } else if (kind === 'revoked') {
            cache.invalidateScope({
              surface: norm.surface,
              accountScope: norm.accountScope,
              ...(norm.surface === 'desktop' ? { hostId: norm.hostId } : {}),
            });
            input.onRevoked?.();
          }
          if (cooldownMs > 0) {
            cooldowns.set(norm.serialized, now() + cooldownMs);
          }
        }
        throw err;
      })
      .finally(() => {
        if (flights.get(norm.serialized) === flight) {
          flights.delete(norm.serialized);
        }
      });

    flight.promise = rawPromise;
    flights.set(norm.serialized, flight);
    // Attach silent rejection handler for speculative callers while preserving rejection for formal open joiners.
    return rawPromise.catch(() => null);
  }

  function joinInflight(partition: SwarmTranscriptSessionPartition, writerEpoch?: number): Promise<SwarmSessionOpenResult> | null {
    const norm = normalizePartition(partition);
    if (!norm) return null;
    const hit = flights.get(norm.serialized);
    if (!hit || hit.invalidated || (writerEpoch !== undefined && hit.writerEpoch !== writerEpoch)) return null;
    return hit.promise;
  }

  function dropSession(partition: SwarmTranscriptSessionPartition): number {
    const norm = normalizePartition(partition);
    if (!norm) return 0;
    cooldowns.delete(norm.serialized);
    const hit = flights.get(norm.serialized);
    if (!hit) return 0;
    hit.invalidated = true;
    flights.delete(norm.serialized);
    return 1;
  }

  function dropScope(filter: SwarmTranscriptScopeFilter): number {
    const hasAccount = filter.accountScope !== undefined;
    const hasHost = filter.hostId !== undefined;
    const hasLease = filter.lease !== undefined;
    const hasSurface = filter.surface !== undefined;
    if (!hasAccount && !hasHost && !hasLease && !hasSurface) return 0;
    const accountScope = hasAccount ? cleanToken(filter.accountScope) : undefined;
    const hostId = hasHost ? cleanToken(filter.hostId) : undefined;
    const lease = hasLease ? cleanToken(filter.lease) : undefined;
    if ((hasAccount && !accountScope) || (hasHost && !hostId) || (hasLease && !lease)) return 0;

    const matches = (p: NormalizedPartition) =>
      (!hasSurface || p.surface === filter.surface) &&
      (!hasAccount || p.accountScope === accountScope) &&
      (!hasHost || p.hostId === hostId) &&
      (!hasLease || p.lease === lease);

    let removed = 0;
    for (const [k, flight] of [...flights.entries()]) {
      if (matches(flight.partition)) {
        flight.invalidated = true;
        flights.delete(k);
        removed++;
      }
    }
    for (const k of [...cooldowns.keys()]) {
      try {
        const arr = JSON.parse(k) as unknown[];
        if (
          Array.isArray(arr) &&
          arr.length === 7 &&
          (!hasSurface || arr[0] === filter.surface) &&
          (!hasAccount || arr[1] === accountScope) &&
          (!hasHost || arr[2] === hostId) &&
          (!hasLease || arr[3] === lease)
        ) {
          cooldowns.delete(k);
        }
      } catch {
        cooldowns.delete(k);
      }
    }
    return removed;
  }

  function clear(): void {
    for (const flight of flights.values()) {
      flight.invalidated = true;
    }
    flights.clear();
    cooldowns.clear();
  }

  function stats(): Readonly<{ inflight: number; cooldowns: number }> {
    pruneCooldowns(now());
    return { inflight: flights.size, cooldowns: cooldowns.size };
  }

  return {
    prefetch,
    joinInflight,
    dropSession,
    dropScope,
    clear,
    stats,
  };
}

const sharedSwarmTranscriptCache = createSwarmTranscriptCache();
const sharedSwarmTranscriptPrefetcher = createSwarmTranscriptPrefetcher(sharedSwarmTranscriptCache);

export const getSwarmTranscriptCache = sharedSwarmTranscriptCache.get;
export const setSwarmTranscriptCache = sharedSwarmTranscriptCache.set;
export const clearSwarmTranscriptPageDigest = sharedSwarmTranscriptCache.clearPageDigest;
export const invalidateSwarmTranscriptSession = (
  partition: SwarmTranscriptSessionPartition,
  keepWriterEpoch?: number,
): number => {
  sharedSwarmTranscriptPrefetcher.dropSession(partition);
  return sharedSwarmTranscriptCache.invalidateSession(partition, keepWriterEpoch);
};
export const invalidateSwarmTranscriptScope = (filter: SwarmTranscriptScopeFilter): number => {
  sharedSwarmTranscriptPrefetcher.dropScope(filter);
  return sharedSwarmTranscriptCache.invalidateScope(filter);
};
export const clearSwarmTranscriptCache = (): void => {
  sharedSwarmTranscriptPrefetcher.clear();
  sharedSwarmTranscriptCache.clear();
};
export const swarmTranscriptCacheStats = sharedSwarmTranscriptCache.stats;
export const prefetchSwarmTranscript = sharedSwarmTranscriptPrefetcher.prefetch;
export const joinSwarmTranscriptOpenFlight = sharedSwarmTranscriptPrefetcher.joinInflight;
export const dropSwarmTranscriptOpenFlight = sharedSwarmTranscriptPrefetcher.dropSession;
export const swarmTranscriptPrefetchStats = sharedSwarmTranscriptPrefetcher.stats;

export type MobileSwarmDurableHistoryAdapter = Readonly<{
  read: (key: string | null) => Promise<Message[] | undefined>;
  write: (key: string | null, messages: readonly Message[], current: () => boolean) => Promise<void>;
  flush: (key?: string | null) => void;
  invalidateAccount: (accountScope?: string) => Promise<void>;
  invalidateSession: (
    partition: Readonly<{ accountScope: string; deviceId: string; instanceId: string; sid: string }>,
    keepWriterEpoch?: number,
  ) => Promise<void>;
}>;

let mobileSwarmDurableBackend: MobileSwarmDurableHistoryAdapter | null = null;

export function registerMobileSwarmDurableHistoryBackend(
  backend: MobileSwarmDurableHistoryAdapter | null,
): void {
  mobileSwarmDurableBackend = backend;
}

export function readMobileSwarmDurableTranscript(key: string | null): Promise<Message[] | undefined> {
  return mobileSwarmDurableBackend ? mobileSwarmDurableBackend.read(key) : Promise.resolve(undefined);
}

export function writeMobileSwarmDurableTranscript(
  key: string | null,
  messages: readonly Message[],
  current: () => boolean,
): Promise<void> {
  return mobileSwarmDurableBackend ? mobileSwarmDurableBackend.write(key, messages, current) : Promise.resolve();
}

export function flushMobileSwarmDurableTranscript(key?: string | null): void {
  mobileSwarmDurableBackend?.flush(key);
}

export function invalidateMobileSwarmDurableTranscriptByAccount(accountScope?: string): Promise<void> {
  return mobileSwarmDurableBackend ? mobileSwarmDurableBackend.invalidateAccount(accountScope) : Promise.resolve();
}

export function invalidateMobileSwarmDurableTranscriptBySession(
  partition: Readonly<{ accountScope: string; deviceId: string; instanceId: string; sid: string }>,
  keepWriterEpoch?: number,
): Promise<void> {
  return mobileSwarmDurableBackend
    ? mobileSwarmDurableBackend.invalidateSession(partition, keepWriterEpoch)
    : Promise.resolve();
}
