import type { ChatTarget } from './model';

/** Maximum number of DesktopChat native view subtrees kept warm per window (aligned with Electron). */
export const DESKTOP_RETAINED_CHAT_MAX_ENTRIES = 3;

export type DesktopRetainedChatEntry = Readonly<{
  /** Unique mount key including sessionSyncRevision so explicit reloads mount fresh. */
  mountKey: string;
  /** Logical session key (`kind:id:directory`) used to replace stale revisions in place. */
  sessionKey: string;
  target: ChatTarget;
}>;

export type DesktopRetainedChatPoolState = Readonly<{
  /** Stable-order list rendered by `<Each>` so cache hits never reorder native sibling views. */
  rendered: readonly DesktopRetainedChatEntry[];
  /** LRU order of `mountKey`s (oldest first, most recently used last). */
  lruKeys: readonly string[];
}>;

export const EMPTY_DESKTOP_RETAINED_CHAT_POOL: DesktopRetainedChatPoolState = Object.freeze({
  rendered: Object.freeze([]),
  lruKeys: Object.freeze([]),
});

export function desktopHostTransportScopeKey(
  conn: { id: string; url: string; authorizationID?: string | null } | null | undefined,
  scope: { hostID: string; lease: string } | null | undefined,
  epoch: number,
): string {
  if (!conn) return '';
  const lease = scope && scope.hostID === conn.id ? scope.lease : '';
  return `${conn.id}\0${conn.url}\0${conn.authorizationID ?? ''}\0${lease}\0${epoch}`;
}

export function desktopChatSessionKey(
  target: Pick<ChatTarget, 'kind' | 'id' | 'directory' | 'remote'>,
): string {
  if (!target.remote) return `${target.kind}:${target.id}:${target.directory}`;
  return `${target.kind}:${target.id}:${target.directory}:remote:${target.remote.hubId}:${target.remote.hostId}:${target.remote.instanceId}`;
}

export function desktopChatMountKey(
  target: Pick<ChatTarget, 'kind' | 'id' | 'directory' | 'remote'>,
  syncRevision: number,
  hostScopeKey = '',
): string {
  const base = `${desktopChatSessionKey(target)}:${syncRevision}`;
  const remotePart = target.remote ? `:gen:${target.remote.scopeGeneration ?? ''}` : '';
  const hostPart = hostScopeKey ? `:host:${hostScopeKey}` : '';
  return `${base}${remotePart}${hostPart}`;
}

/**
 * Drops warm retained entries belonging to a previous host transport scope (e.g. after an SSH
 * tunnel reconnects on a new loopback port or rotates its lease) so stale views are never reused.
 */
export function pruneDesktopRetainedChatsForHostScope(
  current: DesktopRetainedChatPoolState,
  hostScopeKey: string,
  revisions?: Readonly<Record<string, number>>,
): DesktopRetainedChatPoolState {
  if (!hostScopeKey || current.rendered.length === 0) return current;
  const suffix = `:host:${hostScopeKey}`;
  return retainMatchingChats(current, entry => revisions
    ? entry.mountKey === desktopChatMountKey(entry.target, revisions[entry.target.id] ?? 0, hostScopeKey)
    : entry.mountKey.endsWith(suffix));
}

export function releaseDeletedDesktopChat(
  current: DesktopRetainedChatPoolState,
  sessionID: string,
  activeMountKey: string,
): DesktopRetainedChatPoolState {
  return retainMatchingChats(current, entry => entry.mountKey === activeMountKey || entry.target.kind !== 'session'
    || !!entry.target.remote || entry.target.id !== sessionID);
}

function retainMatchingChats(current: DesktopRetainedChatPoolState, keep: (entry: DesktopRetainedChatEntry) => boolean) {
  if (current.rendered.every(keep)) return current;
  const kept = current.rendered.filter(keep);
  if (kept.length === 0) return EMPTY_DESKTOP_RETAINED_CHAT_POOL;
  const keptKeys = new Set(kept.map(entry => entry.mountKey));
  return {
    rendered: kept,
    lruKeys: current.lruKeys.filter(key => keptKeys.has(key)),
  };
}

/**
 * Reconciles the bounded LRU pool of warm `DesktopChat` views.
 *
 * - Cache hit (same `mountKey`): keeps `rendered` array reference and order identical
 *   so `<Each>` performs zero native view reordering and only toggles `display`.
 * - Same `sessionKey` with a new `mountKey` (`sessionSyncRevision` bump): replaces the
 *   stale entry in place without consuming an extra slot.
 * - Eviction: drops the least-recently-used inactive entry once size exceeds `maxEntries`.
 */
export function reconcileDesktopRetainedChats(
  current: DesktopRetainedChatPoolState,
  activeEntry: DesktopRetainedChatEntry | null,
  maxEntries = DESKTOP_RETAINED_CHAT_MAX_ENTRIES,
): DesktopRetainedChatPoolState {
  const limit = Math.max(1, Math.floor(maxEntries));
  if (!activeEntry) {
    if (current.rendered.length <= limit) return current;
    const keepKeys = new Set(current.lruKeys.slice(-limit));
    return {
      rendered: current.rendered.filter(entry => keepKeys.has(entry.mountKey)),
      lruKeys: current.lruKeys.filter(key => keepKeys.has(key)),
    };
  }

  const existingIndex = current.rendered.findIndex(entry => entry.mountKey === activeEntry.mountKey);
  if (existingIndex >= 0) {
    const alreadyMostRecent =
      current.lruKeys.length > 0 && current.lruKeys[current.lruKeys.length - 1] === activeEntry.mountKey;
    const nextLru = alreadyMostRecent
      ? current.lruKeys
      : [...current.lruKeys.filter(key => key !== activeEntry.mountKey), activeEntry.mountKey];
    if (current.rendered.length <= limit) {
      return alreadyMostRecent ? current : { rendered: current.rendered, lruKeys: nextLru };
    }
    const keepKeys = new Set(nextLru.slice(-limit));
    keepKeys.add(activeEntry.mountKey);
    return {
      rendered: current.rendered.filter(entry => keepKeys.has(entry.mountKey)),
      lruKeys: nextLru.filter(key => keepKeys.has(key)),
    };
  }

  // Replace any older sync-revision entry for the same logical session — or a prior
  // directory entry for the same moved session on the same host — in place.
  const isSameLogicalSession = (entry: DesktopRetainedChatEntry) =>
    entry.sessionKey === activeEntry.sessionKey ||
    (entry.target.kind === 'session' &&
      activeEntry.target.kind === 'session' &&
      entry.target.id === activeEntry.target.id &&
      (entry.target.remote?.hubId ?? null) === (activeEntry.target.remote?.hubId ?? null) &&
      (entry.target.remote?.hostId ?? null) === (activeEntry.target.remote?.hostId ?? null) &&
      (entry.target.remote?.instanceId ?? null) === (activeEntry.target.remote?.instanceId ?? null));
  const replaced = current.rendered.filter(entry => !isSameLogicalSession(entry));
  const removedKeys = new Set(
    current.rendered
      .filter(entry => isSameLogicalSession(entry))
      .map(entry => entry.mountKey),
  );
  const nextLru = [
    ...current.lruKeys.filter(key => !removedKeys.has(key) && key !== activeEntry.mountKey),
    activeEntry.mountKey,
  ];
  const nextRendered = [...replaced, activeEntry];

  if (nextRendered.length <= limit) {
    nextRendered.sort((left, right) => left.mountKey.localeCompare(right.mountKey));
    return { rendered: nextRendered, lruKeys: nextLru };
  }

  const evictedKeys = new Set<string>();
  const trimmedLru = [...nextLru];
  while (trimmedLru.length > limit) {
    const evictIdx = trimmedLru.findIndex(key => key !== activeEntry.mountKey);
    if (evictIdx < 0) break;
    const [evicted] = trimmedLru.splice(evictIdx, 1);
    if (evicted !== undefined) evictedKeys.add(evicted);
  }
  const trimmedRendered = nextRendered
    .filter(entry => !evictedKeys.has(entry.mountKey))
    .sort((left, right) => left.mountKey.localeCompare(right.mountKey));

  return {
    rendered: trimmedRendered,
    lruKeys: trimmedLru,
  };
}
