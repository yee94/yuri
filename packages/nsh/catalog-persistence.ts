import { signal, Storage } from 'nsh';
import { list, record, text, type Connection, type Row } from './model';
import type { RemoteRuntimeTarget } from './runtime';
import { nativeCatalogCache } from './catalog-cache';

const STORAGE_PREFIX = 'nsh:catalog-cache:v1:';
const MAX_DIRECTORIES = 12;
const MAX_SESSIONS = 64;
const MAX_PARTITION_BYTES = 384 * 1024;
const FLUSH_DELAY_MS = 150;
const PREFERENCE_KEYS = ['favoriteModels', 'recentModels', 'hiddenModels', 'providerOrder', 'defaultVariant', 'defaultModel', 'defaultAgent'] as const;

type PersistedProviders = { providers: Row[]; partial: false; complete: true };
type PersistedDirectoryEntry = {
  updatedAt: number;
  providers?: PersistedProviders;
  agents?: Row[];
  opencode?: { defaultAgent?: string; defaultModel?: string };
};
type PersistedSessionEntry = {
  updatedAt: number;
  selection: Row;
};
type PersistedScopeBucket = {
  preferences?: Row;
  directories: Record<string, PersistedDirectoryEntry>;
  sessions: Record<string, PersistedSessionEntry>;
};
type PersistedPartition = {
  version: 1;
  savedAt: number;
  scopes: Record<string, PersistedScopeBucket>;
};

export const catalogHydrationRevision = signal(0);

const partitions = new Map<string, PersistedPartition>();
const hydrateFlights = new Map<string, Promise<void>>();
const hydratedPartitions = new Set<string>();
const writeLanes = new Map<string, Promise<void>>();
const flushTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Stable cache scope keyed by Host + authorization (plus remote target when remote).
 * Intentionally excludes the short-lived foreground runtime lease so same-Host
 * background/foreground transitions preserve confirmed catalogs and selections.
 */
export function stableCatalogScope(connection: Pick<Connection, 'id' | 'authorizationID'> | null | undefined, remote?: RemoteRuntimeTarget): string | undefined {
  if (!connection?.id) return undefined;
  return remote
    ? JSON.stringify(['remote', connection.id, connection.authorizationID ?? null, remote.hubId, remote.hostId, remote.instanceId])
    : JSON.stringify(['host', connection.id, connection.authorizationID ?? null]);
}

function partitionFromScope(scope: string | undefined): string | undefined {
  if (!scope) return undefined;
  try {
    const parsed: unknown = JSON.parse(scope);
    if (!Array.isArray(parsed) || (parsed[0] !== 'host' && parsed[0] !== 'remote') || typeof parsed[1] !== 'string' || !parsed[1]) return undefined;
    const authorizationID = typeof parsed[2] === 'string' && parsed[2] ? parsed[2] : null;
    return JSON.stringify([parsed[1], authorizationID]);
  } catch {
    return undefined;
  }
}

const storageKey = (partition: string) => `${STORAGE_PREFIX}${encodeURIComponent(partition)}`;

function compactModel(raw: Row): Row {
  const result: Row = {};
  if (text(raw.id)) result.id = text(raw.id);
  if (text(raw.name)) result.name = text(raw.name);
  if (text(raw.displayName)) result.displayName = text(raw.displayName);
  if (text(raw.label)) result.label = text(raw.label);
  if (text(raw.status)) result.status = text(raw.status);
  if (text(raw.release_date)) result.release_date = text(raw.release_date);
  const limit = record(raw.limit);
  if (typeof limit.context === 'number' || typeof limit.output === 'number') {
    result.limit = {
      ...(typeof limit.context === 'number' && Number.isFinite(limit.context) ? { context: limit.context } : {}),
      ...(typeof limit.output === 'number' && Number.isFinite(limit.output) ? { output: limit.output } : {}),
    };
  }
  const capabilities = record(raw.capabilities);
  if (Object.keys(capabilities).length > 0) {
    const input = record(capabilities.input);
    const output = record(capabilities.output);
    const compacted: Row = {};
    if (typeof capabilities.toolcall === 'boolean') compacted.toolcall = capabilities.toolcall;
    if (typeof capabilities.reasoning === 'boolean') compacted.reasoning = capabilities.reasoning;
    if (Object.keys(input).length > 0) compacted.input = input;
    if (Object.keys(output).length > 0) compacted.output = output;
    if (Object.keys(compacted).length > 0) result.capabilities = compacted;
  }
  const variants = record(raw.variants);
  const variantKeys = Object.keys(variants);
  if (variantKeys.length > 0) {
    // Variant keys drive the effort picker; avoid storing bulky per-variant config blobs.
    result.variants = Object.fromEntries(variantKeys.map(key => [key, {}]));
  }
  return result;
}

export function compactPersistedProviders(providers: readonly Row[]): Row[] {
  const result: Row[] = [];
  for (const provider of providers) {
    const id = text(provider.id);
    if (!id) continue;
    const rawModels = record(provider.models);
    const models: Record<string, Row> = {};
    for (const [modelKey, modelValue] of Object.entries(rawModels)) {
      const modelRow = record(modelValue);
      if (Object.keys(modelRow).length === 0) continue;
      models[modelKey] = compactModel(modelRow);
    }
    result.push({
      id,
      ...(text(provider.name) ? { name: text(provider.name) } : {}),
      models,
    });
  }
  return result;
}

export function compactPersistedPreferences(value: Row): Row {
  const picked: Row = {};
  for (const name of PREFERENCE_KEYS) {
    if (value[name] !== undefined) picked[name] = value[name];
  }
  return picked;
}

export function compactPersistedSessionSelection(value: Row): Row {
  const model = record(value.model);
  const providerID = text(model.providerID);
  const modelID = text(model.id);
  const variant = text(model.variant);
  const agent = text(value.agent);
  return {
    ...(text(value.id) ? { id: text(value.id) } : {}),
    ...(agent ? { agent } : {}),
    ...(providerID && modelID ? { model: { providerID, id: modelID, ...(variant ? { variant } : {}) } } : {}),
  };
}

function emptyPartition(): PersistedPartition {
  return { version: 1, savedAt: Date.now(), scopes: {} };
}

function parsePartition(raw: string | null): PersistedPartition | null {
  if (!raw) return null;
  try {
    const parsed = record(JSON.parse(raw));
    if (parsed.version !== 1) return null;
    const rawScopes = record(parsed.scopes);
    const scopes: Record<string, PersistedScopeBucket> = {};
    for (const [scopeKey, scopeValue] of Object.entries(rawScopes)) {
      const bucket = record(scopeValue);
      const rawDirs = record(bucket.directories);
      const directories: Record<string, PersistedDirectoryEntry> = {};
      for (const [dir, entryValue] of Object.entries(rawDirs)) {
        const entry = record(entryValue);
        const next: PersistedDirectoryEntry = { updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0 };
        const providers = record(entry.providers);
        if (providers.complete === true && Array.isArray(providers.providers)) {
          next.providers = { providers: list(providers.providers), partial: false, complete: true };
        }
        if (Array.isArray(entry.agents)) next.agents = list(entry.agents);
        const opencode = record(entry.opencode);
        if (text(opencode.defaultAgent) || text(opencode.defaultModel)) {
          next.opencode = {
            ...(text(opencode.defaultAgent) ? { defaultAgent: text(opencode.defaultAgent) } : {}),
            ...(text(opencode.defaultModel) ? { defaultModel: text(opencode.defaultModel) } : {}),
          };
        }
        if (next.providers || next.agents || next.opencode) directories[dir] = next;
      }
      const rawSessions = record(bucket.sessions);
      const sessions: Record<string, PersistedSessionEntry> = {};
      for (const [sessionKey, sessionValue] of Object.entries(rawSessions)) {
        const entry = record(sessionValue);
        const selection = compactPersistedSessionSelection(record(entry.selection));
        if (Object.keys(selection).length > 0) {
          sessions[sessionKey] = { updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0, selection };
        }
      }
      const preferences = bucket.preferences && typeof bucket.preferences === 'object' && !Array.isArray(bucket.preferences)
        ? compactPersistedPreferences(record(bucket.preferences))
        : undefined;
      scopes[scopeKey] = { ...(preferences ? { preferences } : {}), directories, sessions };
    }
    return { version: 1, savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(), scopes };
  } catch {
    return null;
  }
}

function prunePartition(partition: PersistedPartition) {
  for (const bucket of Object.values(partition.scopes)) {
    const dirEntries = Object.entries(bucket.directories).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    if (dirEntries.length > MAX_DIRECTORIES) {
      bucket.directories = Object.fromEntries(dirEntries.slice(0, MAX_DIRECTORIES));
    }
    const sessionEntries = Object.entries(bucket.sessions).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    if (sessionEntries.length > MAX_SESSIONS) {
      bucket.sessions = Object.fromEntries(sessionEntries.slice(0, MAX_SESSIONS));
    }
  }
  let encoded = JSON.stringify(partition);
  while (encoded.length * 2 > MAX_PARTITION_BYTES) {
    let oldest: { scope: string; kind: 'dir' | 'session'; key: string; updatedAt: number } | undefined;
    for (const [scope, bucket] of Object.entries(partition.scopes)) {
      for (const [dir, entry] of Object.entries(bucket.directories)) {
        if (!oldest || entry.updatedAt < oldest.updatedAt) oldest = { scope, kind: 'dir', key: dir, updatedAt: entry.updatedAt };
      }
      for (const [sessionKey, entry] of Object.entries(bucket.sessions)) {
        if (!oldest || entry.updatedAt < oldest.updatedAt) oldest = { scope, kind: 'session', key: sessionKey, updatedAt: entry.updatedAt };
      }
    }
    if (!oldest) break;
    const bucket = partition.scopes[oldest.scope];
    if (oldest.kind === 'dir') delete bucket.directories[oldest.key];
    else delete bucket.sessions[oldest.key];
    encoded = JSON.stringify(partition);
  }
  return encoded;
}

function seedPartitionIntoMemory(partition: PersistedPartition): boolean {
  let seeded = false;
  for (const [scope, bucket] of Object.entries(partition.scopes)) {
    if (bucket.preferences) {
      const prefKey = JSON.stringify([scope, null, 'preferences']);
      if (nativeCatalogCache.seed(prefKey, bucket.preferences)) seeded = true;
    }
    for (const [directory, entry] of Object.entries(bucket.directories)) {
      if (entry.providers) {
        if (nativeCatalogCache.seed(JSON.stringify([scope, directory, 'providers']), entry.providers)) seeded = true;
      }
      if (entry.agents) {
        if (nativeCatalogCache.seed(JSON.stringify([scope, directory, 'agents']), entry.agents)) seeded = true;
      }
      if (entry.opencode) {
        if (nativeCatalogCache.seed(JSON.stringify([scope, directory, 'opencode']), entry.opencode)) seeded = true;
      }
    }
    for (const [sessionKey, entry] of Object.entries(bucket.sessions)) {
      if (nativeCatalogCache.seed(sessionKey, entry.selection)) seeded = true;
    }
  }
  return seeded;
}

function enqueueWrite(partitionKey: string, work: () => Promise<void>) {
  const previous = writeLanes.get(partitionKey) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(work).catch(() => {});
  writeLanes.set(partitionKey, next);
  void next.finally(() => { if (writeLanes.get(partitionKey) === next) writeLanes.delete(partitionKey); });
  return next;
}

function scheduleFlush(partitionKey: string) {
  if (typeof Storage?.setItem !== 'function') return;
  const existing = flushTimers.get(partitionKey);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    flushTimers.delete(partitionKey);
    void flushPartition(partitionKey);
  }, FLUSH_DELAY_MS);
  flushTimers.set(partitionKey, timer);
}

function flushPartition(partitionKey: string): Promise<void> {
  if (typeof Storage?.setItem !== 'function') return Promise.resolve();
  const existing = flushTimers.get(partitionKey);
  if (existing) { clearTimeout(existing); flushTimers.delete(partitionKey); }
  const snapshot = partitions.get(partitionKey);
  if (!snapshot) return Promise.resolve();
  snapshot.savedAt = Date.now();
  const encoded = prunePartition(snapshot);
  if (encoded.length * 2 > MAX_PARTITION_BYTES) return Promise.resolve();
  return enqueueWrite(partitionKey, () => Storage.setItem(storageKey(partitionKey), encoded));
}

function ensureBucket(partitionKey: string, scope: string): PersistedScopeBucket {
  let partition = partitions.get(partitionKey);
  if (!partition) {
    partition = emptyPartition();
    partitions.set(partitionKey, partition);
  }
  let bucket = partition.scopes[scope];
  if (!bucket) {
    bucket = { directories: {}, sessions: {} };
    partition.scopes[scope] = bucket;
  }
  return bucket;
}

export function hydratePersistedCatalog(connection: Pick<Connection, 'id' | 'authorizationID'> | null | undefined): Promise<void> {
  if (!connection?.id || typeof Storage?.getItem !== 'function') return Promise.resolve();
  const partitionKey = JSON.stringify([connection.id, connection.authorizationID ?? null]);
  if (hydratedPartitions.has(partitionKey)) {
    const existing = partitions.get(partitionKey);
    if (existing && seedPartitionIntoMemory(existing)) catalogHydrationRevision.set(catalogHydrationRevision() + 1);
    return Promise.resolve();
  }
  const active = hydrateFlights.get(partitionKey);
  if (active) return active;
  let flight!: Promise<void>;
  flight = (async () => {
    try {
      const raw = await Storage.getItem(storageKey(partitionKey));
      const parsed = parsePartition(raw);
      hydratedPartitions.add(partitionKey);
      if (!parsed) return;
      const existing = partitions.get(partitionKey);
      if (existing) {
        // Merge persisted entries under any fresher in-memory writes made before hydration completed.
        for (const [scope, bucket] of Object.entries(parsed.scopes)) {
          const target = ensureBucket(partitionKey, scope);
          if (!target.preferences && bucket.preferences) target.preferences = bucket.preferences;
          for (const [dir, entry] of Object.entries(bucket.directories)) {
            const current = target.directories[dir];
            if (!current) target.directories[dir] = entry;
            else {
              if (!current.providers && entry.providers) current.providers = entry.providers;
              if (!current.agents && entry.agents) current.agents = entry.agents;
              if (!current.opencode && entry.opencode) current.opencode = entry.opencode;
            }
          }
          for (const [sessionKey, entry] of Object.entries(bucket.sessions)) {
            if (!target.sessions[sessionKey]) target.sessions[sessionKey] = entry;
          }
        }
      } else {
        partitions.set(partitionKey, parsed);
      }
      if (seedPartitionIntoMemory(parsed)) {
        catalogHydrationRevision.set(catalogHydrationRevision() + 1);
      }
    } catch {
      // Malformed or unavailable persisted catalog falls back cleanly to live reads.
    } finally {
      if (hydrateFlights.get(partitionKey) === flight) hydrateFlights.delete(partitionKey);
    }
  })();
  hydrateFlights.set(partitionKey, flight);
  return flight;
}

export function persistCatalogProviders(scope: string | undefined, directory: string, providers: readonly Row[]) {
  const partitionKey = partitionFromScope(scope);
  if (!partitionKey || !scope) return;
  const bucket = ensureBucket(partitionKey, scope);
  const compacted = compactPersistedProviders(providers);
  bucket.directories[directory] = {
    ...(bucket.directories[directory] ?? { updatedAt: Date.now() }),
    updatedAt: Date.now(),
    providers: { providers: compacted, partial: false, complete: true },
  };
  scheduleFlush(partitionKey);
}

export function persistCatalogAgents(scope: string | undefined, directory: string, agents: readonly Row[]) {
  const partitionKey = partitionFromScope(scope);
  if (!partitionKey || !scope) return;
  const bucket = ensureBucket(partitionKey, scope);
  bucket.directories[directory] = {
    ...(bucket.directories[directory] ?? { updatedAt: Date.now() }),
    updatedAt: Date.now(),
    agents: [...agents],
  };
  scheduleFlush(partitionKey);
}

export function persistCatalogPreferences(scope: string | undefined, preferences: Row) {
  const partitionKey = partitionFromScope(scope);
  if (!partitionKey || !scope) return;
  const bucket = ensureBucket(partitionKey, scope);
  bucket.preferences = compactPersistedPreferences(preferences);
  scheduleFlush(partitionKey);
}

export function persistCatalogOpencode(scope: string | undefined, directory: string, opencode: { defaultAgent?: string; defaultModel?: string }) {
  const partitionKey = partitionFromScope(scope);
  if (!partitionKey || !scope) return;
  const bucket = ensureBucket(partitionKey, scope);
  bucket.directories[directory] = {
    ...(bucket.directories[directory] ?? { updatedAt: Date.now() }),
    updatedAt: Date.now(),
    opencode: { ...opencode },
  };
  scheduleFlush(partitionKey);
}

export function persistSessionSelection(scope: string | undefined, selectionKey: string, selection: Row) {
  const partitionKey = partitionFromScope(scope);
  if (!partitionKey || !scope) return;
  const compacted = compactPersistedSessionSelection(selection);
  if (Object.keys(compacted).length === 0) return;
  const bucket = ensureBucket(partitionKey, scope);
  bucket.sessions[selectionKey] = { updatedAt: Date.now(), selection: compacted };
  scheduleFlush(partitionKey);
}

export function flushPersistedCatalog() {
  for (const partitionKey of [...flushTimers.keys()]) {
    void flushPartition(partitionKey);
  }
}

export async function retirePersistedCatalogAuthorization(connectionID: string, authorizationID: string) {
  const partitionKey = JSON.stringify([connectionID, authorizationID]);
  const timer = flushTimers.get(partitionKey);
  if (timer) { clearTimeout(timer); flushTimers.delete(partitionKey); }
  partitions.delete(partitionKey);
  hydratedPartitions.delete(partitionKey);
  if (typeof Storage?.removeItem !== 'function') return;
  await enqueueWrite(partitionKey, () => Storage.removeItem(storageKey(partitionKey)));
}
