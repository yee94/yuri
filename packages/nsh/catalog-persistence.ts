import { signal, Storage } from 'nsh';
import { modelCost, modelHasReasoning, modelHasToolCall, modelReleased, normalizeModelModalities, rawModelVariants } from './chat-models-helpers';
import { list, record, text, type Connection, type Row } from './model';
import type { RemoteRuntimeTarget } from './runtime';
import { nativeCatalogCache } from './catalog-cache';

const STORAGE_PREFIX = 'nsh:catalog-cache:v1:';
const MAX_DIRECTORIES = 12, MAX_SESSIONS = 64, MAX_PARTITION_BYTES = 384 * 1024, FLUSH_DELAY_MS = 150;
const MODEL_TEXT_KEYS = ['id', 'name', 'displayName', 'label', 'status', 'release_date'] as const;
const PREFERENCE_KEYS = ['favoriteModels', 'recentModels', 'hiddenModels', 'providerOrder', 'defaultVariant', 'defaultModel', 'defaultAgent'] as const;
const DIR_FIELDS = ['providers', 'agents', 'opencode'] as const;

type PersistedDirectoryEntry = { updatedAt: number; providers?: { providers: Row[]; partial: false; complete: true }; agents?: Row[]; opencode?: { defaultAgent?: string; defaultModel?: string } };
type PersistedScopeBucket = { preferences?: Row; directories: Record<string, PersistedDirectoryEntry>; sessions: Record<string, { updatedAt: number; selection: Row }> };
type PersistedPartition = { version: 1; savedAt: number; scopes: Record<string, PersistedScopeBucket> };
type PartitionSlot = { data?: PersistedPartition; hydrated: boolean; hydrateFlight?: Promise<void>; writeLane?: Promise<void>; flushTimer?: ReturnType<typeof setTimeout> };

export const catalogHydrationRevision = signal(0);
const slots = new Map<string, PartitionSlot>();
const slotFor = (key: string) => slots.get(key) ?? (slots.set(key, { hydrated: false }), slots.get(key)!);
const storageKey = (partition: string) => `${STORAGE_PREFIX}${encodeURIComponent(partition)}`;
const hasKeys = (row: Row) => Object.keys(row).length > 0;
const finiteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const pickText = (src: Row, keys: readonly string[]): Row => Object.fromEntries(keys.flatMap(k => text(src[k]) ? [[k, text(src[k])]] : []));
const mapEntries = <T>(src: unknown, parse: (value: unknown, key: string) => T | undefined): Record<string, T> =>
  Object.fromEntries(Object.entries(record(src)).flatMap(([k, v]) => { const item = parse(v, k); return item === undefined ? [] : [[k, item]]; }));

/**
 * Stable cache scope keyed by Host + authorization (plus remote target when remote).
 * Intentionally excludes the short-lived foreground runtime lease so same-Host
 * background/foreground transitions preserve confirmed catalogs and selections.
 */
export const stableCatalogScope = (connection: Pick<Connection, 'id' | 'authorizationID'> | null | undefined, remote?: RemoteRuntimeTarget): string | undefined =>
  !connection?.id ? undefined : JSON.stringify(remote ? ['remote', connection.id, connection.authorizationID ?? null, remote.hubId, remote.hostId, remote.instanceId] : ['host', connection.id, connection.authorizationID ?? null]);

function partitionFromScope(scope: string | undefined): string | undefined {
  if (!scope) return undefined;
  try { const p: unknown = JSON.parse(scope); return Array.isArray(p) && (p[0] === 'host' || p[0] === 'remote') && typeof p[1] === 'string' && p[1] ? JSON.stringify([p[1], typeof p[2] === 'string' && p[2] ? p[2] : null]) : undefined; }
  catch { return undefined; }
}

function compactModel(raw: Row): Row {
  const result = pickText(raw, MODEL_TEXT_KEYS), limit = record(raw.limit), caps = record(raw.capabilities), modalities = record(raw.modalities), variantKeys = rawModelVariants(raw.variants);
  if (typeof limit.context === 'number' || typeof limit.output === 'number')
    result.limit = { ...(finiteNum(limit.context) ? { context: limit.context } : {}), ...(finiteNum(limit.output) ? { output: limit.output } : {}) };
  if (hasKeys(caps) || hasKeys(modalities) || typeof raw.tool_call === 'boolean' || typeof raw.reasoning === 'boolean') {
    const inputMap = normalizeModelModalities(caps.input ?? modalities.input);
    const outputMap = normalizeModelModalities(caps.output ?? modalities.output);
    const compacted: Row = {
      ...(typeof caps.toolcall === 'boolean' || typeof caps.tools === 'boolean' || typeof raw.tool_call === 'boolean' ? { toolcall: modelHasToolCall(raw) } : {}),
      ...(typeof caps.reasoning === 'boolean' || typeof raw.reasoning === 'boolean' ? { reasoning: modelHasReasoning(raw) } : {}),
      ...(inputMap ? { input: inputMap } : {}),
      ...(outputMap ? { output: outputMap } : {}),
    };
    if (hasKeys(compacted)) result.capabilities = compacted;
  }
  const released = modelReleased(raw);
  if (released !== undefined) result.time = { released };
  const cost = modelCost(raw);
  if (cost) result.cost = cost;
  // Variant keys drive the effort picker; avoid storing bulky per-variant config blobs.
  if (variantKeys.length) result.variants = Object.fromEntries(variantKeys.map(k => [k, {}]));
  return result;
}

export const compactPersistedProviders = (providers: readonly Row[]): Row[] => providers.flatMap(p =>
  text(p.id) ? [{ id: text(p.id), ...(text(p.name) ? { name: text(p.name) } : {}), models: mapEntries(p.models, v => hasKeys(record(v)) ? compactModel(record(v)) : undefined) }] : []);
export const compactPersistedPreferences = (value: Row): Row => Object.fromEntries(PREFERENCE_KEYS.flatMap(k => value[k] === undefined ? [] : [[k, value[k]]]));
export function compactPersistedSessionSelection(value: Row): Row {
  const m = record(value.model), providerID = text(m.providerID), modelID = text(m.id), variant = text(m.variant);
  return { ...pickText(value, ['id', 'agent']), ...(providerID && modelID ? { model: { providerID, id: modelID, ...(variant ? { variant } : {}) } } : {}) };
}

function parsePartition(raw: string | null): PersistedPartition | null {
  if (!raw) return null;
  try {
    const parsed = record(JSON.parse(raw));
    if (parsed.version !== 1) return null;
    const parseDir = (val: unknown): PersistedDirectoryEntry | undefined => {
      const e = record(val), p = record(e.providers), oc = pickText(record(e.opencode), ['defaultAgent', 'defaultModel']);
      const next: PersistedDirectoryEntry = {
        updatedAt: typeof e.updatedAt === 'number' ? e.updatedAt : 0,
        ...(p.complete === true && Array.isArray(p.providers) ? { providers: { providers: list(p.providers), partial: false, complete: true } } : {}),
        ...(Array.isArray(e.agents) ? { agents: list(e.agents) } : {}), ...(hasKeys(oc) ? { opencode: oc as PersistedDirectoryEntry['opencode'] } : {}),
      };
      return next.providers || next.agents || next.opencode ? next : undefined;
    };
    const scopes = mapEntries(parsed.scopes, sv => {
      const b = record(sv), prefs = b.preferences && typeof b.preferences === 'object' && !Array.isArray(b.preferences) ? compactPersistedPreferences(record(b.preferences)) : undefined;
      const sessions = mapEntries(b.sessions, val => { const e = record(val), selection = compactPersistedSessionSelection(record(e.selection)); return hasKeys(selection) ? { updatedAt: typeof e.updatedAt === 'number' ? e.updatedAt : 0, selection } : undefined; });
      return { ...(prefs ? { preferences: prefs } : {}), directories: mapEntries(b.directories, parseDir), sessions };
    });
    return { version: 1, savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(), scopes };
  } catch { return null; }
}

const trimRecord = <T extends { updatedAt: number }>(map: Record<string, T>, max: number): Record<string, T> =>
  Object.keys(map).length > max ? Object.fromEntries(Object.entries(map).sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, max)) : map;

function prunePartition(partition: PersistedPartition): string {
  for (const b of Object.values(partition.scopes)) { b.directories = trimRecord(b.directories, MAX_DIRECTORIES); b.sessions = trimRecord(b.sessions, MAX_SESSIONS); }
  let encoded = JSON.stringify(partition);
  while (encoded.length * 2 > MAX_PARTITION_BYTES) {
    let oldest: { map: Record<string, { updatedAt: number }>; key: string; updatedAt: number } | undefined;
    for (const b of Object.values(partition.scopes)) for (const map of [b.directories, b.sessions]) for (const [key, e] of Object.entries(map))
      if (!oldest || e.updatedAt < oldest.updatedAt) oldest = { map, key, updatedAt: e.updatedAt };
    if (!oldest) break;
    delete oldest.map[oldest.key]; encoded = JSON.stringify(partition);
  }
  return encoded;
}

function seedAndBump(partition: PersistedPartition) {
  let seeded = false;
  const seed = (key: string, value: unknown) => { if (nativeCatalogCache.seed(key, value)) seeded = true; };
  for (const [scope, b] of Object.entries(partition.scopes)) {
    if (b.preferences) seed(JSON.stringify([scope, null, 'preferences']), b.preferences);
    for (const [dir, e] of Object.entries(b.directories)) for (const f of DIR_FIELDS) if (e[f]) seed(JSON.stringify([scope, dir, f]), e[f]);
    for (const [sk, e] of Object.entries(b.sessions)) seed(sk, e.selection);
  }
  if (seeded) catalogHydrationRevision.set(catalogHydrationRevision() + 1);
}

const cancelFlush = (slot: PartitionSlot) => { if (slot.flushTimer) { clearTimeout(slot.flushTimer); slot.flushTimer = undefined; } };
const enqueueWrite = (slot: PartitionSlot, work: () => Promise<void>) => {
  const next = (slot.writeLane ?? Promise.resolve()).catch(() => {}).then(work).catch(() => {});
  slot.writeLane = next; void next.finally(() => { if (slot.writeLane === next) slot.writeLane = undefined; }); return next;
};
const ensureBucket = (partitionKey: string, scope: string) => ((slotFor(partitionKey).data ??= { version: 1, savedAt: Date.now(), scopes: {} }).scopes[scope] ??= { directories: {}, sessions: {} });

function flushPartition(partitionKey: string): Promise<void> {
  const slot = slots.get(partitionKey);
  if (!slot || typeof Storage?.setItem !== 'function') return Promise.resolve();
  cancelFlush(slot);
  if (!slot.data) return Promise.resolve();
  slot.data.savedAt = Date.now();
  const encoded = prunePartition(slot.data);
  return encoded.length * 2 > MAX_PARTITION_BYTES ? Promise.resolve() : enqueueWrite(slot, () => Storage.setItem(storageKey(partitionKey), encoded));
}

function updateBucket(scope: string | undefined, write: (bucket: PersistedScopeBucket) => void) {
  const partitionKey = partitionFromScope(scope);
  if (!partitionKey || !scope) return;
  write(ensureBucket(partitionKey, scope));
  if (typeof Storage?.setItem !== 'function') return;
  const slot = slotFor(partitionKey); cancelFlush(slot);
  slot.flushTimer = setTimeout(() => { slot.flushTimer = undefined; void flushPartition(partitionKey); }, FLUSH_DELAY_MS);
}
const updateDirectory = (scope: string | undefined, dir: string, patch: Partial<Omit<PersistedDirectoryEntry, 'updatedAt'>>) =>
  updateBucket(scope, b => { b.directories[dir] = { ...(b.directories[dir] ?? { updatedAt: 0 }), updatedAt: Date.now(), ...patch }; });

export function hydratePersistedCatalog(connection: Pick<Connection, 'id' | 'authorizationID'> | null | undefined): Promise<void> {
  if (!connection?.id || typeof Storage?.getItem !== 'function') return Promise.resolve();
  const partitionKey = JSON.stringify([connection.id, connection.authorizationID ?? null]), slot = slotFor(partitionKey);
  if (slot.hydrated) { if (slot.data) seedAndBump(slot.data); return Promise.resolve(); }
  if (slot.hydrateFlight) return slot.hydrateFlight;
  let flight!: Promise<void>;
  flight = (async () => {
    try {
      const parsed = parsePartition(await Storage.getItem(storageKey(partitionKey)));
      slot.hydrated = true;
      if (!parsed) return;
      if (slot.data) {
        // Merge persisted entries under any fresher in-memory writes made before hydration completed.
        for (const [scope, b] of Object.entries(parsed.scopes)) {
          const target = ensureBucket(partitionKey, scope); target.preferences ??= b.preferences;
          for (const [dir, e] of Object.entries(b.directories)) { const cur = target.directories[dir]; if (!cur) target.directories[dir] = e; else for (const f of DIR_FIELDS) (cur as Row)[f] ??= e[f]; }
          for (const [sk, e] of Object.entries(b.sessions)) target.sessions[sk] ??= e;
        }
      } else slot.data = parsed;
      seedAndBump(parsed);
    } catch { /* Malformed or unavailable persisted catalog falls back cleanly to live reads. */ }
    finally { if (slot.hydrateFlight === flight) slot.hydrateFlight = undefined; }
  })();
  return slot.hydrateFlight = flight;
}

export const persistCatalogProviders = (scope: string | undefined, dir: string, providers: readonly Row[]) => updateDirectory(scope, dir, { providers: { providers: compactPersistedProviders(providers), partial: false, complete: true } });
export const persistCatalogAgents = (scope: string | undefined, dir: string, agents: readonly Row[]) => updateDirectory(scope, dir, { agents: [...agents] });
export const persistCatalogPreferences = (scope: string | undefined, preferences: Row) => updateBucket(scope, b => { b.preferences = compactPersistedPreferences(preferences); });
export const persistCatalogOpencode = (scope: string | undefined, dir: string, opencode: { defaultAgent?: string; defaultModel?: string }) => updateDirectory(scope, dir, { opencode: { ...opencode } });
export const persistSessionSelection = (scope: string | undefined, selectionKey: string, selection: Row) => { const c = compactPersistedSessionSelection(selection); if (hasKeys(c)) updateBucket(scope, b => { b.sessions[selectionKey] = { updatedAt: Date.now(), selection: c }; }); };
export const flushPersistedCatalog = () => { for (const [key, slot] of slots) if (slot.flushTimer) void flushPartition(key); };
export async function retirePersistedCatalogAuthorization(connectionID: string, authorizationID: string) {
  const partitionKey = JSON.stringify([connectionID, authorizationID]), slot = slotFor(partitionKey);
  cancelFlush(slot); slot.data = undefined; slot.hydrated = false;
  if (typeof Storage?.removeItem === 'function') await enqueueWrite(slot, () => Storage.removeItem(storageKey(partitionKey)));
}
