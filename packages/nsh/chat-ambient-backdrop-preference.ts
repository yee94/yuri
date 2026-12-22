import { signal, Storage, untracked } from 'nsh';
import {
  chatAmbientBackdropSeedFromKey,
  isChatAmbientBackdropId,
  pickChatAmbientBackdropId,
  type ChatAmbientBackdropId,
  type ChatAmbientModelHint,
} from '../ui/src/lib/chatAmbientBackdrop';

const STORAGE_KEY = 'yuri.chatAmbientBackdropEnabled';
const SESSION_BACKDROPS_STORAGE_KEY = 'yuri.chatAmbientBackdropSessions.v1';
const MAX_PERSISTED_SESSION_BACKDROPS = 256;

const enabled = signal<boolean>(true);
const loaded = signal<boolean>(false);
let loading: Promise<void> | undefined;
let edited = false;

const sessionBackdrops = new Map<string, ChatAmbientBackdropId>();
const sessionBackdropsRevision = signal<number>(0);
let sessionsLoading: Promise<void> | undefined;
let sessionsLoaded = false;
let sessionsDirty = false;
let sessionWriteChain: Promise<void> = Promise.resolve();
let sessionWriteQueued = false;

function trimSessionBackdrops(): void {
  while (sessionBackdrops.size > MAX_PERSISTED_SESSION_BACKDROPS) {
    const oldest = sessionBackdrops.keys().next().value;
    if (oldest === undefined) break;
    sessionBackdrops.delete(oldest);
  }
}

function parsePersistedSessionBackdrops(raw: string | null): Array<readonly [string, ChatAmbientBackdropId]> {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const entries: Array<readonly [string, ChatAmbientBackdropId]> = [];
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const [key, sceneId] = item;
        if (typeof key === 'string' && key.trim().length > 0 && isChatAmbientBackdropId(sceneId)) {
          entries.push([key.trim(), sceneId]);
        }
      }
      return entries;
    }
    if (parsed && typeof parsed === 'object') {
      for (const [key, sceneId] of Object.entries(parsed as Record<string, unknown>)) {
        if (key.trim().length > 0 && isChatAmbientBackdropId(sceneId)) {
          entries.push([key.trim(), sceneId]);
        }
      }
    }
    return entries;
  } catch {
    return [];
  }
}

function schedulePersistSessionBackdrops(): void {
  if (!sessionsLoaded || sessionWriteQueued || typeof Storage?.setItem !== 'function') return;
  sessionWriteQueued = true;
  sessionWriteChain = sessionWriteChain
    .then(async () => {
      sessionWriteQueued = false;
      if (!sessionsDirty) return;
      sessionsDirty = false;
      const payload = JSON.stringify(Array.from(sessionBackdrops.entries()));
      await Storage.setItem(SESSION_BACKDROPS_STORAGE_KEY, payload);
    })
    .catch(() => {
      sessionWriteQueued = false;
    });
}

/**
 * Load persisted draft-to-session ambient backdrop bindings once.
 * Never throws; any in-memory bindings recorded before hydration completes take precedence.
 */
export function loadChatAmbientBackdropSessions(): Promise<void> {
  if (sessionsLoading) return sessionsLoading;
  if (typeof Storage?.getItem !== 'function') {
    sessionsLoaded = true;
    sessionsLoading = Promise.resolve();
    return sessionsLoading;
  }
  sessionsLoading = Storage.getItem(SESSION_BACKDROPS_STORAGE_KEY)
    .then(raw => {
      const persisted = parsePersistedSessionBackdrops(raw);
      if (persisted.length > 0) {
        const liveEntries = Array.from(sessionBackdrops.entries());
        const liveKeys = new Set(liveEntries.map(([key]) => key));
        let hydratedNewEntry = false;
        sessionBackdrops.clear();
        for (const [key, sceneId] of persisted) {
          if (liveKeys.has(key)) continue;
          sessionBackdrops.set(key, sceneId);
          hydratedNewEntry = true;
        }
        for (const [key, sceneId] of liveEntries) {
          sessionBackdrops.set(key, sceneId);
        }
        trimSessionBackdrops();
        if (hydratedNewEntry) {
          sessionBackdropsRevision.set(untracked(sessionBackdropsRevision) + 1);
        }
      }
      sessionsLoaded = true;
      if (sessionsDirty) schedulePersistSessionBackdrops();
    })
    .catch(() => {
      sessionsLoaded = true;
      if (sessionsDirty) schedulePersistSessionBackdrops();
    });
  return sessionsLoading;
}

/**
 * Bind a newly created session ID to the ambient backdrop scene already shown in
 * its new-session draft so transitioning to the chat view stays visually continuous.
 * Synchronous in memory and best-effort persisted to Storage so it never disrupts sending.
 */
export function bindChatAmbientBackdropSession(
  sessionKey: string | undefined,
  sceneId: ChatAmbientBackdropId | undefined,
): void {
  const key = sessionKey?.trim();
  if (!key || !sceneId || !isChatAmbientBackdropId(sceneId)) return;
  const existing = sessionBackdrops.get(key);
  sessionBackdrops.delete(key);
  sessionBackdrops.set(key, sceneId);
  trimSessionBackdrops();
  if (existing !== sceneId) {
    sessionBackdropsRevision.set(untracked(sessionBackdropsRevision) + 1);
  }
  sessionsDirty = true;
  if (sessionsLoaded) {
    schedulePersistSessionBackdrops();
  } else {
    void loadChatAmbientBackdropSessions();
  }
}

/**
 * Peek a draft-inherited or persisted ambient backdrop binding for a session ID.
 * Returns `undefined` when no explicit binding exists.
 */
export function peekBoundChatAmbientBackdropSession(sessionKey: string): ChatAmbientBackdropId | undefined {
  sessionBackdropsRevision();
  return sessionBackdrops.get(sessionKey);
}

/**
 * Resolve the ambient backdrop scene for a session ID, honoring any draft-inherited
 * binding before falling back to the deterministic session-ID hash (softly weighted
 * by `modelHint` when provided).
 */
export function resolveChatAmbientBackdropSession(
  sessionKey: string,
  modelHint?: ChatAmbientModelHint,
): ChatAmbientBackdropId {
  const bound = peekBoundChatAmbientBackdropSession(sessionKey);
  if (bound) return bound;
  return pickChatAmbientBackdropId(chatAmbientBackdropSeedFromKey(sessionKey), modelHint);
}

/**
 * Load the persisted device-level ambient backdrop preference once.
 * Defaults to `true` when unset or unreadable.
 */
export function loadChatAmbientBackdropPreference(): Promise<void> {
  return (loading ??= Storage.getItem(STORAGE_KEY)
    .then(value => {
      if (!edited && value !== null) {
        enabled.set(value !== 'false');
      }
      loaded.set(true);
    })
    .catch(() => {
      loaded.set(true);
    }));
}

/** Reactive mobile/device preference getter (defaults to enabled). */
export const chatAmbientBackdropEnabled = (): boolean => enabled();

/** Whether the initial Storage read has completed (avoids cold-start flash when disabled). */
export const chatAmbientBackdropLoaded = (): boolean => loaded();

/** Persist the mobile/device preference and publish immediately to all open conversation views. */
export async function setChatAmbientBackdropEnabled(next: boolean): Promise<void> {
  const prev = enabled();
  edited = true;
  enabled.set(next);
  loaded.set(true);
  try {
    await Storage.setItem(STORAGE_KEY, next ? 'true' : 'false');
  } catch (error) {
    enabled.set(prev);
    throw error;
  }
}
