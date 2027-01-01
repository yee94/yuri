import { shake } from 'radashi';
import * as nshModule from 'nsh';
import { batch, host, signal, untracked, type Accessor, type Context, type JSX, type Signal } from 'nsh';
import { buildSessionWorkspaceMetadataPatch } from '../ui/src/lib/workspacePaths';
import { indexSessionCheckouts, type SessionCheckout } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { hydratePersistedCatalog } from './catalog-persistence';
import {
  list,
  projectOrderFrom,
  projectsFrom,
  record,
  runtimeEventDataFrom,
  sessionsFrom,
  sessionTitleUpdate,
  sessionWorkLifecycleEvent,
  text,
  unwrap,
  type ChatTarget,
  type Connection,
  type Project,
  type ProjectSortOrder,
  type Row,
  type RuntimeEvent,
  type Session,
} from './model';
import { createProjectsAttention, createProjectsAttentionSource, isProjectsAttentionEvent, projectsAttention } from './projects-attention';
import { onPermissionAutoAcceptEvent } from './permission-auto-accept';
import { onQuestionDelegateEvent } from './question-delegate-store';
import { bindRemoteRequest, bindRequest, invalidateActiveSessionRead, native, type ConnectionSnapshot, type RemoteRuntimeTarget } from './runtime';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { applySessionLiveEvent, applySessionMove, indexSessionDirectoryPagination, isSessionLiveUpdateEvent, mergeDirectoryPagedSessions, sessionCatalogFrom, stabilizeSessions, type SessionCatalogIssues, type SessionIndexDirectoryPagination } from './session-catalog';
import { sessionIndexPath } from './session-index-read';
import { createSessionWork, emptySessionWork } from './session-work';
import {
  registerActiveHostRuntimeResolver,
  report,
  resumeChatOperations,
  type ActiveHostRuntime,
  type CapturedHostOperation,
  type NotificationCatalogState,
  type SessionWorkSnapshot,
} from './state';
import { invalidateNativeVoiceSettings } from './voice-settings';

type Domain = 'projects' | 'sessions' | 'bots' | 'tasks';
type DomainStatus = 'unknown' | 'pending' | 'complete' | 'failed';
type CatalogAuthorityScope = Readonly<{
  hostID: string;
  generation: number;
  authorizationID: string | null;
  runtimeScope: RuntimeScope | null;
}>;
type HostEventSubscriber = (event: RuntimeEvent, payload: Row) => void;

export type HostPoolConnectionSnapshot = ConnectionSnapshot & {
  leases?: Readonly<Record<string, RuntimeScope | null | undefined>>;
};

export type HostRuntimeInstance = ActiveHostRuntime & Readonly<{
  acquire: () => () => void;
  ready: () => boolean;
  createSession: (project: Project) => Promise<ChatTarget>;
  attention: ReturnType<typeof createProjectsAttention>;
  refCount: () => number;
  disposed: () => boolean;
}>;

const DOMAINS: Domain[] = ['projects', 'sessions', 'bots', 'tasks'];
const unknownDomains = (): Record<Domain, DomainStatus> => ({
  projects: 'unknown',
  sessions: 'unknown',
  bots: 'unknown',
  tasks: 'unknown',
});

const errText = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

const assertCompleteList = (raw: Row, field: string, itemValid: (item: Row) => boolean, message: string) => {
  const items = raw[field];
  if (!Array.isArray(items) || raw.partial === true || raw.complete === false || items.some(v => !itemValid(record(v)))) {
    throw new Error(message);
  }
  return items;
};

function createTimer() {
  let handle: ReturnType<typeof setTimeout> | undefined;
  return {
    active: () => handle !== undefined,
    clear() {
      if (handle !== undefined) {
        clearTimeout(handle);
        handle = undefined;
      }
    },
    schedule(fn: () => void, ms: number) {
      this.clear();
      handle = setTimeout(() => {
        handle = undefined;
        fn();
      }, Math.max(0, ms));
    },
  };
}

function createBackoffRetry(baseMs: number, maxMs: number, work: () => Promise<boolean | void>) {
  const timer = createTimer();
  let delay = baseMs;
  const attempt = async (guard: () => boolean) => {
    timer.clear();
    if (!guard()) return;
    try {
      if ((await work()) !== false) {
        delay = baseMs;
        return;
      }
    } catch {
      /* Retry continues while host remains active. */
    }
    if (!guard() || timer.active()) return;
    const wait = delay;
    delay = Math.min(delay * 2, maxMs);
    timer.schedule(() => {
      if (guard()) void attempt(guard);
    }, wait);
  };
  return {
    attempt,
    reset() {
      timer.clear();
      delay = baseMs;
    },
    clear: timer.clear,
  };
}

function catalogDomainsForEvent(event: RuntimeEvent): Domain[] {
  if (event.key !== 'global') return [];
  if (
    event.type === 'yuri:assistants-changed' ||
    event.type === 'assistants-changed' ||
    event.type === 'yuri:contact-turn-start' ||
    event.type === 'contact-turn-start' ||
    event.type === 'yuri:contact-turn-end' ||
    event.type === 'contact-turn-end'
  ) {
    return ['bots'];
  }
  if (event.type === 'yuri:session-index-changed' || event.type === 'session.moved') return ['sessions'];
  if (event.type === 'yuri:session-work' && sessionWorkLifecycleEvent(event).type === 'session.moved') return ['sessions'];
  if (event.type === 'yuri:project-order-changed' || event.type === 'yuri:worktree-topology-changed') return ['projects'];
  return [];
}

function readSessionMovePayload(event: RuntimeEvent): { sessionID: string; directory: string; projectID?: string } | null {
  if (event.type !== 'session.moved') return null;
  const info = record(event.body.info);
  const sessionID =
    text(event.body.sessionID) || text(event.body.sessionId) || text(info.sessionID) || text(info.id) || text(event.body.id);
  const directory = text(record(event.body.location).directory) || text(event.body.directory) || text(info.directory) || event.directory;
  if (!sessionID || !directory) return null;
  const projectID = text(event.body.projectID) || text(info.projectID) || undefined;
  return shake({ sessionID, directory, projectID: projectID || undefined });
}

function parseSnapshot(value: unknown): {
  connections: Connection[];
  selected: string | null;
  runtimeScope: RuntimeScope | null;
  leases: Map<string, RuntimeScope>;
} | null {
  const f = record(value);
  if (!Array.isArray(f.connections)) return null;
  const connections: Connection[] = [];
  for (const item of f.connections) {
    const c = record(item);
    if (typeof c.id !== 'string' || !c.id || typeof c.url !== 'string' || !c.url) continue;
    connections.push(c as Connection);
  }
  const selected = typeof f.selected === 'string' && f.selected ? f.selected : null;
  const runtimeScope = runtimeScopeFrom(f.runtimeScope);
  const leases = new Map<string, RuntimeScope>();
  const rawLeases = record(f.leases);
  for (const [id, rawScope] of Object.entries(rawLeases)) {
    const parsed = runtimeScopeFrom(rawScope);
    if (parsed && parsed.hostID === id) {
      leases.set(id, parsed);
    }
  }
  if (runtimeScope && selected && runtimeScope.hostID === selected && !leases.has(selected)) {
    leases.set(selected, runtimeScope);
  }
  return { connections, selected, runtimeScope, leases };
}

function sameCatalogScope(a: CatalogAuthorityScope | null, b: CatalogAuthorityScope | null): boolean {
  return (
    !!a &&
    !!b &&
    a.hostID === b.hostID &&
    a.generation === b.generation &&
    a.authorizationID === b.authorizationID &&
    sameRuntimeScope(a.runtimeScope, b.runtimeScope)
  );
}

// ---- HostRuntime Context & Synchronous Scope Stack ----

function createOptionalNshContext<T>(defaultValue: T): Context<T> | null {
  try {
    const create = (nshModule as { context?: <V>(v: V) => Context<V> }).context;
    return typeof create === 'function' ? create(defaultValue) : null;
  } catch {
    return null;
  }
}

type HostRuntimeContextValue =
  | HostRuntimeInstance
  | null
  | (() => HostRuntimeInstance | null);

const HostRuntimeContext = createOptionalNshContext<HostRuntimeContextValue>(null);
const hostRuntimeStack: Array<HostRuntimeInstance | null> = [];
let fallbackHostRuntimeResolver: (() => HostRuntimeInstance | null) | null = null;
let resolvingFallbackHostRuntime = false;

export function registerDesktopHostRuntimeFallback(
  resolver: (() => HostRuntimeInstance | null) | null,
): () => void {
  const prev = fallbackHostRuntimeResolver;
  fallbackHostRuntimeResolver = resolver;
  return () => {
    if (fallbackHostRuntimeResolver === resolver) {
      fallbackHostRuntimeResolver = prev;
    }
  };
}

export function runWithHostRuntime<T>(runtime: HostRuntimeInstance | null, fn: () => T): T {
  hostRuntimeStack.push(runtime);
  try {
    return fn();
  } finally {
    hostRuntimeStack.pop();
  }
}

export function useHostRuntime(): HostRuntimeInstance | null {
  if (hostRuntimeStack.length > 0) {
    return hostRuntimeStack[hostRuntimeStack.length - 1] ?? null;
  }
  if (HostRuntimeContext) {
    try {
      const value = HostRuntimeContext();
      const resolved = typeof value === 'function' ? (value() ?? null) : (value ?? null);
      if (typeof value === 'function' || resolved) return resolved;
    } catch {
      // Ignore context lookup outside a component tree.
    }
  }
  if (fallbackHostRuntimeResolver && !resolvingFallbackHostRuntime) {
    resolvingFallbackHostRuntime = true;
    try {
      return fallbackHostRuntimeResolver() ?? null;
    } catch {
      return null;
    } finally {
      resolvingFallbackHostRuntime = false;
    }
  }
  return null;
}

export function HostRuntimeProvider(props: {
  value: HostRuntimeContextValue;
  children?: JSX.Element;
}): JSX.Element {
  if (HostRuntimeContext) {
    return HostRuntimeContext.Provider(props);
  }
  return (props.children ?? null) as JSX.Element;
}

export function installDesktopHostRuntimeResolver(): () => void {
  return registerActiveHostRuntimeResolver(useHostRuntime);
}

// ---- Multi-Active HostRuntime Pool ----

type InternalHostEntry = {
  readonly connectionId: string;
  readonly instance: HostRuntimeInstance;
  readonly streamKey: string;
  isActive: () => boolean;
  syncFromPool: (connection: Connection | null, lease: RuntimeScope | null) => void;
  recoverTransport: (options?: { force?: boolean }) => void;
  markTransportOffline: () => void;
  handleEvent: (event: RuntimeEvent, envelope: Row) => void;
  handleDisconnected: (envelope: Row) => void;
  dispose: () => void;
};

function createDesktopHostPool() {
  const entries = new Map<string, InternalHostEntry>();
  const latestConnections = new Map<string, Connection>();
  const latestLeases = new Map<string, RuntimeScope>();
  const connectionVersions = new Map<string, Signal<number>>();
  const disposedIds = new Set<string>();
  let latestSelected: string | null = null;
  let latestSelectedScope: RuntimeScope | null = null;

  function versionSignal(connectionId: string): Signal<number> {
    let sig = connectionVersions.get(connectionId);
    if (!sig) {
      sig = signal(0);
      connectionVersions.set(connectionId, sig);
    }
    return sig;
  }

  function bumpConnectionVersion(connectionId: string): void {
    const sig = connectionVersions.get(connectionId);
    if (sig) {
      sig.set(untracked(sig) + 1);
    }
  }

  let stopEventListener: (() => void) | undefined;
  let stopEventsListener: (() => void) | undefined;
  let stopDisconnectedListener: (() => void) | undefined;
  let stopVoiceSettingsListener: (() => void) | undefined;
  let stopSshStatusListener: (() => void) | undefined;
  let stopSystemResumeListener: (() => void) | undefined;

  function resolveTargetEntry(envelope: Row): InternalHostEntry | undefined {
    const expected = runtimeScopeFrom(envelope.expectedHost);
    if (expected) {
      const byHost = entries.get(expected.hostID);
      if (byHost && sameRuntimeScope(expected, untracked(byHost.instance.runtimeScope))) {
        return byHost;
      }
      return undefined;
    }
    const rawKey = typeof envelope.key === 'string' ? envelope.key : '';
    if (rawKey.startsWith('global:')) {
      return entries.get(rawKey.slice('global:'.length));
    }
    return undefined;
  }

  function normalizeEventKey(rawKey: unknown, entry: InternalHostEntry): RuntimeEvent['key'] | null {
    if (rawKey === 'chat' || typeof rawKey === 'string' && rawKey.startsWith('chat:')) return 'chat';
    if (rawKey === 'global' || rawKey === entry.streamKey) return 'global';
    return null;
  }

  function ensureHostListeners() {
    if (stopEventListener) return;
    if (typeof host?.on !== 'function') return;

    stopEventListener = host.on('runtime.event', payload => {
      const envelope = record(payload);
      const target = resolveTargetEntry(envelope);
      if (!target) return;
      const key = normalizeEventKey(envelope.key, target);
      if (!key) return;
      const event: RuntimeEvent | null =
        envelope.type === 'reconnected'
          ? { key, type: 'reconnected', body: {}, directory: '' }
          : typeof envelope.data === 'string'
            ? runtimeEventDataFrom(key, envelope.data)
            : null;
      if (!event) return;
      target.handleEvent(event, envelope);
    });

    stopEventsListener = host.on('runtime.events', payload => {
      const envelope = record(payload);
      const target = resolveTargetEntry(envelope);
      if (!target) return;
      const key = normalizeEventKey(envelope.key, target);
      if (!key || !Array.isArray(envelope.items) || !envelope.items.length) return;
      batch(() => {
        for (const item of envelope.items as unknown[]) {
          if (typeof item !== 'string') continue;
          const event = runtimeEventDataFrom(key, item);
          if (event) target.handleEvent(event, envelope);
        }
      });
    });

    stopDisconnectedListener = host.on('runtime.disconnected', payload => {
      const envelope = record(payload);
      const target = resolveTargetEntry(envelope);
      if (!target) return;
      target.handleDisconnected(envelope);
    });

    stopVoiceSettingsListener = host.on('voiceSettings.changed', () => {
      invalidateNativeVoiceSettings();
    });

    stopSshStatusListener = host.on('desktop.ssh.status', payload => {
      const outer = record(payload);
      const data = outer.status && typeof outer.status === 'object' ? record(outer.status) : outer;
      const hostId = typeof data.id === 'string' ? data.id.trim() : '';
      if (!hostId) return;
      const connId =
        typeof data.connectionId === 'string' && data.connectionId.trim()
          ? data.connectionId.trim()
          : `ssh:${hostId}`;
      const entry = entries.get(connId);
      if (!entry || !entry.isActive()) return;
      if (data.phase === 'error' || data.phase === 'disconnected') {
        entry.markTransportOffline();
        return;
      }
      const bg = record(data.backgroundUpdate);
      const upgraded = bg.state === 'succeeded';
      const reconnectedWhileOffline =
        data.phase === 'connected' && (!untracked(entry.instance.online) || untracked(entry.instance.authExpired));
      if (!upgraded && !reconnectedWhileOffline) return;
      const prevEpoch = untracked(entry.instance.epoch);
      void native<unknown>('connection.list')
        .then(snap => {
          applyPoolSnapshot(snap);
          const nextEntry = entries.get(connId);
          if (nextEntry && untracked(nextEntry.instance.epoch) === prevEpoch) {
            nextEntry.recoverTransport({ force: true });
          }
          resumeChatOperations();
        })
        .catch(() => {
          entries.get(connId)?.recoverTransport({ force: true });
          resumeChatOperations();
        });
    });

    stopSystemResumeListener = host.on('desktop.system.resume', () => {
      const activeRemoteIds = [...entries.values()]
        .filter(entry => entry.isActive() && entry.connectionId !== 'local')
        .map(entry => entry.connectionId);
      if (!activeRemoteIds.length) return;
      const prevEpochs = new Map(
        activeRemoteIds.map(id => [id, untracked(entries.get(id)!.instance.epoch)] as const),
      );
      void native<unknown>('connection.list')
        .then(snap => {
          applyPoolSnapshot(snap);
          for (const id of activeRemoteIds) {
            const nextEntry = entries.get(id);
            if (nextEntry && nextEntry.isActive() && untracked(nextEntry.instance.epoch) === prevEpochs.get(id)) {
              nextEntry.recoverTransport({ force: true });
            }
          }
          resumeChatOperations();
        })
        .catch(() => {
          for (const id of activeRemoteIds) {
            entries.get(id)?.recoverTransport({ force: true });
          }
          resumeChatOperations();
        });
    });
  }

  function maybeTeardownHostListeners() {
    for (const entry of entries.values()) {
      if (entry.isActive()) return;
    }
    stopEventListener?.();
    stopEventsListener?.();
    stopDisconnectedListener?.();
    stopVoiceSettingsListener?.();
    stopSshStatusListener?.();
    stopSystemResumeListener?.();
    stopEventListener = undefined;
    stopEventsListener = undefined;
    stopDisconnectedListener = undefined;
    stopVoiceSettingsListener = undefined;
    stopSshStatusListener = undefined;
    stopSystemResumeListener = undefined;
  }

  function applyPoolSnapshot(raw: unknown) {
    const parsed = parseSnapshot(raw);
    if (!parsed) return;
    latestConnections.clear();
    for (const conn of parsed.connections) {
      latestConnections.set(conn.id, conn);
    }
    latestLeases.clear();
    for (const [id, scope] of parsed.leases) {
      latestLeases.set(id, scope);
    }
    latestSelected = parsed.selected;
    latestSelectedScope = parsed.runtimeScope;

    for (const [id, entry] of [...entries]) {
      const nextConn = latestConnections.get(id);
      if (!nextConn) {
        entry.dispose();
        entries.delete(id);
        disposedIds.add(id);
      } else {
        const nextLease = latestLeases.get(id) ?? (latestSelected === id ? latestSelectedScope : null);
        entry.syncFromPool(nextConn, nextLease);
      }
    }

    // If a connection whose runtime was previously disposed appears in the pool (for example,
    // `local` after local server boot or `ssh:<hostId>` after tunnel reconnect during startup restore),
    // notify reactive subscribers so windows re-bind to a fresh live HostRuntimeInstance.
    const revivedIds: string[] = [];
    for (const conn of parsed.connections) {
      if (disposedIds.has(conn.id)) {
        disposedIds.delete(conn.id);
        revivedIds.push(conn.id);
      }
    }
    if (revivedIds.length > 0) {
      batch(() => {
        for (const id of revivedIds) {
          bumpConnectionVersion(id);
        }
      });
    }

    maybeTeardownHostListeners();
  }

  function createHostEntry(connectionId: string): InternalHostEntry {
    const streamKey = `global:${connectionId}`;
    const initialConnection = latestConnections.get(connectionId) ?? null;
    const initialLease =
      latestLeases.get(connectionId) ?? (latestSelected === connectionId ? latestSelectedScope : null);

    const connectionSig = signal<Connection | null>(initialConnection ? { ...initialConnection } : null);
    const runtimeScopeSig = signal<RuntimeScope | null>(initialLease);
    const onlineSig = signal(false);
    const loadingSig = signal(false);
    const authExpiredSig = signal(false);
    const relayAuthFailedSig = signal(false);
    const everConnectedSig = signal(false);
    const projectsSig = signal<Project[]>([]);
    const projectLayoutOrderSig = signal<readonly string[] | undefined>(undefined);
    const projectSortOrderSig = signal<ProjectSortOrder | undefined>(undefined);
    const activeProjectIdSig = signal<string | null>(null);
    const sessionsSig = signal<Session[]>([]);
    const botsSig = signal<Row[]>([]);
    const botsEnabledSig = signal(false);
    const tasksSig = signal<Row[]>([]);
    const sessionWorkSig = signal<SessionWorkSnapshot>(emptySessionWork);
    const sessionIndexCheckoutsSig = signal<ReadonlyMap<string, SessionCheckout>>(new Map());
    const sessionIndexDirectoriesSig = signal<ReadonlyMap<string, SessionIndexDirectoryPagination>>(new Map());
    const sessionIndexPinsSig = signal<readonly string[]>([]);
    const sessionIndexSupportsTaskSettleSig = signal(false);
    const notificationCatalogAuthority = signal<NotificationCatalogState>({
      scope: null,
      refreshGeneration: 0,
      complete: false,
      domains: unknownDomains(),
      error: null,
    });
    const epochSig = signal(1);
    const readySig = signal(false);

    const catalogSources: {
      projects?: readonly Project[];
      sessions?: readonly Session[];
      bots?: readonly Row[];
      tasks?: readonly Row[];
    } = {};
    const catalogDomainRevisions: Record<Domain, number> = { projects: 0, sessions: 0, bots: 0, tasks: 0 };
    const dirtyDomains = new Set<Domain>();
    const eventSubscribers = new Set<HostEventSubscriber>();
    // Rust replaces a stream with the same (host, key). Give each physical
    // subscription a unique key, independent of which window leaves first.
    const chatStreams = new Map<string, {
      scope: RuntimeScope; path: string; mode: string; ownerID: string;
      subscribers: Set<string>; ready: boolean; started?: Promise<void>;
    }>();
    function closeChatStream(key: string) {
      const entry = chatStreams.get(key);
      if (!entry) return;
      chatStreams.delete(key);
      void native('runtime.stop', { key, ownerID: entry.ownerID, expectedHost: entry.scope }).catch(() => {});
    }
    const acquireChatStream: NonNullable<ActiveHostRuntime['acquireChatStream']> = (scope, path, mode, subscriber) => {
      const existing = [...chatStreams].find(([, s]) => sameRuntimeScope(s.scope, scope) && s.path === path && s.mode === mode);
      const key = existing?.[0] ?? `chat:${subscriber}`;
      if (!existing) chatStreams.set(key, { scope, path, mode, ownerID: subscriber, subscribers: new Set(), ready: false });
      const entry = chatStreams.get(key)!;
      entry.subscribers.add(subscriber);
      return {
        key, ownerID: entry.ownerID, ready: entry.ready,
        async start() {
          if (chatStreams.get(key) !== entry || !entry.subscribers.has(subscriber)) return;
          entry.started ??= native<void>('runtime.stream', { key, ownerID: entry.ownerID, expectedHost: scope, path, mode })
            .catch(error => { entry.started = undefined; throw error; });
          await entry.started;
        },
        release() {
          if (entry.subscribers.delete(subscriber) && !entry.subscribers.size) closeChatStream(key);
        },
      };
    };

    let refCount = 0;
    let disposed = false;
    let activationSeq = 0;
    let connectivityRevision = 0;
    let globalDisconnected = false;
    let catalogRefreshGeneration = 0;
    let refreshFlight: Promise<void> | undefined;
    let liveEventsDuringSessionsFetch: RuntimeEvent[] | null = null;
    // A window bound directly to a Relay PC receives chat details independently
    // of its global index. Keep only unconfirmed titles for this runtime lease.
    const pendingTitles = new Map<string, { directory: string; title: string; updated: number; previous: string; indexed: boolean }>();
    const adoptSessionTitle: NonNullable<ActiveHostRuntime['adoptSessionTitle']> = (scope, target, title, updated) => {
      if (disposed || !sameRuntimeScope(scope, untracked(runtimeScopeSig))) return;
      const { id, directory } = target;
      const sessions = untracked(sessionsSig);
      const index = sessions.findIndex(row => row.id === id);
      const row = sessions[index];
      if (row && (row.directory !== directory || row.title === title || (Number.isFinite(updated) && row.updated > updated))) return;
      const prior = pendingTitles.get(id);
      if (prior && prior.updated > updated) return;
      pendingTitles.set(id, { directory, title, updated, previous: prior?.previous ?? row?.title ?? target.title, indexed: !!row });
      // First send can finish title generation before the index admits the row.
      if (!row) return;
      const next = sessions.slice();
      next[index] = { ...row, title };
      indexReceipt = undefined;
      catalogSources.sessions = next;
      sessionsSig.set(next);
    };
    // The displayed catalog already owns the projection. Never retain its wire copy in the desktop pool.
    let indexReceipt: { tag: string; pins: readonly string[] } | undefined;
    let activeWork: ReturnType<typeof createSessionWork> | undefined;
    const attention = createProjectsAttention(false);
    let activeAttention: ReturnType<typeof createProjectsAttentionSource> | undefined;
    let activeAttentionScope: string | undefined;
    let activeStreamScope: RuntimeScope | null = null;
    let transportOpened = false;

    const catalogFallbackTimer = createTimer();
    const catalogDebounceTimer = createTimer();
    const streamRetry = createBackoffRetry(1000, 30_000, async () => {
      const scope = untracked(runtimeScopeSig);
      if (!scope) return false;
      await native('runtime.stream', {
        path: '/api/yuri/events',
        key: streamKey,
        expectedHost: scope,
      });
    });

    const getEpoch = () => epochSig();
    const bumpEpoch = () => {
      indexReceipt = undefined;
      pendingTitles.clear();
      epochSig.set(untracked(epochSig) + 1);
    };

    const currentCatalogScope = (): CatalogAuthorityScope | null => {
      const c = untracked(connectionSig);
      if (!c) return null;
      return {
        hostID: c.id,
        generation: untracked(epochSig),
        authorizationID: typeof c.authorizationID === 'string' ? c.authorizationID : null,
        runtimeScope: untracked(runtimeScopeSig),
      };
    };

    const retireCatalog = () => {
      catalogRefreshGeneration++;
      indexReceipt = undefined;
      for (const domain of DOMAINS) delete catalogSources[domain];
      liveEventsDuringSessionsFetch = null;
      for (const d of DOMAINS) catalogDomainRevisions[d]++;
      notificationCatalogAuthority.set({
        scope: null,
        refreshGeneration: catalogRefreshGeneration,
        complete: false,
        domains: unknownDomains(),
        error: null,
      });
    };

    const invalidateCatalog = (changed: readonly Domain[]) => {
      if (!changed.length) return;
      const previous = untracked(notificationCatalogAuthority);
      const next = { ...previous.domains };
      for (const d of changed) {
        catalogDomainRevisions[d]++;
        next[d] = 'unknown';
      }
      notificationCatalogAuthority.set({ ...previous, domains: next, complete: false });
    };

    const notificationCatalog: Accessor<NotificationCatalogState> = () => {
      const receipt = notificationCatalogAuthority();
      if (!receipt.complete) return receipt;
      const domainValues: Record<Domain, unknown> = {
        projects: projectsSig(),
        sessions: sessionsSig(),
        bots: botsSig(),
        tasks: tasksSig(),
      };
      const stale = DOMAINS.filter(d => catalogSources[d] !== domainValues[d]);
      if (!stale.length) return receipt;
      const status = { ...receipt.domains };
      for (const d of stale) status[d] = 'unknown';
      return { ...receipt, domains: status, complete: false };
    };

    const captureHostRequest = () => {
      const scope = untracked(runtimeScopeSig);
      if (scope) return bindRequest(scope);
      return async () => { throw new Error('scope_required'); };
    };

    const captureHostOperation = (remote?: RemoteRuntimeTarget): CapturedHostOperation => {
      const scope = runtimeScopeFrom(untracked(runtimeScopeSig));
      const capturedEpoch = untracked(epochSig);
      const conn = untracked(connectionSig);
      const hostID = conn?.id;
      const origin = conn?.url;
      const authorizationID = conn?.authorizationID;
      const admitted = !disposed && untracked(readySig) && !!conn && !!scope;
      const current = () =>
        admitted &&
        !disposed &&
        readySig() &&
        capturedEpoch === epochSig() &&
        hostID === connectionSig()?.id &&
        origin === connectionSig()?.url &&
        authorizationID === connectionSig()?.authorizationID &&
        sameRuntimeScope(scope, runtimeScopeSig());
      const send = remote ? bindRemoteRequest(scope, remote) : bindRequest(scope);
      return Object.freeze({
        scope,
        generation: capturedEpoch,
        current,
        request: async (path: string, method = 'GET', body?: unknown) => {
          if (!current()) throw new Error('host_operation_stale');
          const value = await send(path, method, body);
          if (!current()) throw new Error('host_operation_stale');
          return value;
        },
      });
    };

    async function refresh(): Promise<void> {
      if (disposed || !untracked(readySig) || !untracked(connectionSig) || !untracked(runtimeScopeSig)) return;
      if (refreshFlight) return refreshFlight;

      const startedEpoch = untracked(epochSig);
      const capturedScope = untracked(runtimeScopeSig);
      const request = bindRequest(capturedScope);
      const scope = currentCatalogScope();
      const turn = ++catalogRefreshGeneration;
      const connectivityAtStart = connectivityRevision;
      const selected = dirtyDomains.size ? [...dirtyDomains] : DOMAINS;
      dirtyDomains.clear();

      const prev = untracked(notificationCatalogAuthority);
      const samePrev = sameCatalogScope(scope, prev.scope);
      const status: Record<Domain, DomainStatus> = samePrev ? { ...prev.domains } : unknownDomains();
      const revisions = { ...catalogDomainRevisions };
      let sessionIssues: SessionCatalogIssues | undefined = samePrev ? prev.sessionIssues : undefined;
      selected.forEach(d => {
        status[d] = 'pending';
      });
      notificationCatalogAuthority.set(shake({
        scope,
        refreshGeneration: turn,
        complete: false,
        domains: { ...status },
        error: null,
        sessionIssues: sessionIssues || undefined,
      }));

      const aliveScope = () =>
        !disposed &&
        startedEpoch === untracked(epochSig) &&
        sameRuntimeScope(capturedScope, untracked(runtimeScopeSig));
      const catalogCurrent = () =>
        aliveScope() &&
        untracked(readySig) &&
        turn === catalogRefreshGeneration &&
        sameCatalogScope(scope, currentCatalogScope());
      const connectivityCurrent = () =>
        catalogCurrent() && connectivityAtStart === connectivityRevision && !globalDisconnected;

      loadingSig.set(true);

      const domainLoaders: Record<Domain, () => Promise<boolean | void>> = {
        projects: async () => {
          const raw = record(unwrap(await request('/api/config/settings')));
          assertCompleteList(raw, 'projects', v => !!text(v.id) && !!text(v.path), 'Invalid projects catalog');
          const value = projectsFrom(raw);
          const order = projectOrderFrom(raw);
          if (aliveScope()) {
            batch(() => {
              projectsSig.set(value);
              projectLayoutOrderSig.set(order.layoutOrder);
              projectSortOrderSig.set(order.sortOrder);
              activeProjectIdSig.set(text(raw.activeProjectId) || null);
            });
            catalogSources.projects = value;
          }
          if (connectivityCurrent()) {
            batch(() => {
              authExpiredSig.set(false);
              relayAuthFailedSig.set(false);
              everConnectedSig.set(true);
              onlineSig.set(true);
            });
          }
        },
        sessions: async () => {
          const pendingLiveEvents: RuntimeEvent[] = [];
          liveEventsDuringSessionsFetch = pendingLiveEvents;
          let raw: unknown;
          try {
            const receipt = indexReceipt;
            const reusable = () => receipt !== undefined && receipt === indexReceipt &&
              receipt.pins === untracked(sessionIndexPinsSig) && catalogSources.sessions === untracked(sessionsSig);
            const tag = reusable() ? receipt?.tag : undefined;
            raw = await request(sessionIndexPath(tag));
            if (!catalogCurrent()) return;
            const result = record(raw);
            if (tag && result.unchanged === true) {
              if (result.available === true && result.contentTag === tag && reusable()) {
                sessionIssues = undefined;
                return true;
              }
              raw = await request(sessionIndexPath());
            }
          } finally {
            if (liveEventsDuringSessionsFetch === pendingLiveEvents) {
              liveEventsDuringSessionsFetch = null;
            }
          }
          if (!catalogCurrent()) return;
          const prevSessions = untracked(sessionsSig);
          const value = sessionCatalogFrom(raw, prevSessions);
          let mergedSessions: readonly Session[] = value.sessions;
          for (const liveEvent of pendingLiveEvents) {
            mergedSessions = applySessionLiveEvent(mergedSessions, liveEvent);
          }
          const missing = pendingTitles.size && value.complete ? new Set(pendingTitles.keys()) : undefined;
          const stabilized = stabilizeSessions(prevSessions, mergedSessions, pendingTitles.size ? row => {
            const pending = pendingTitles.get(row.id);
            if (!pending) return row;
            missing?.delete(row.id);
            if (pending.directory !== row.directory || row.title === pending.title ||
                (Number.isFinite(pending.updated) && row.updated > pending.updated) ||
                (row.title !== pending.previous && row.updated >= pending.updated)) {
              pendingTitles.delete(row.id);
              return row;
            }
            pending.indexed = true;
            return { ...row, title: pending.title };
          } : undefined);
          missing?.forEach(id => {
            const pending = pendingTitles.get(id);
            if (pending?.indexed) pendingTitles.delete(id);
            else if (pending) pending.indexed = true; // Allow one in-flight snapshot before first admission.
          });
          const finalSessions = stabilized === prevSessions ? prevSessions : [...stabilized];
          const indexRecord = record(raw);
          const nextPins = Array.isArray(indexRecord.pinnedSessionIds)
            ? indexRecord.pinnedSessionIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
            : null;
          batch(() => {
            const prevCheckouts = untracked(sessionIndexCheckoutsSig);
            const dirEntries = list(indexRecord.directories);
            const nextCheckouts = indexSessionCheckouts(
              dirEntries.map(e => ({ directory: text(e.directory), checkout: e.checkout })),
              prevCheckouts,
            );
            if (nextCheckouts !== prevCheckouts) {
              sessionIndexCheckoutsSig.set(nextCheckouts);
            }
            const prevDirectories = untracked(sessionIndexDirectoriesSig);
            const nextDirectories = indexSessionDirectoryPagination(
              dirEntries.map(e => ({ directory: text(e.directory), hasMore: e.hasMore, nextCursor: e.nextCursor })),
              prevDirectories,
            );
            if (nextDirectories !== prevDirectories) {
              sessionIndexDirectoriesSig.set(nextDirectories);
            }
            if (nextPins) {
              const prevPins = untracked(sessionIndexPinsSig);
              if (nextPins.length !== prevPins.length || nextPins.some((v, idx) => prevPins[idx] !== v)) {
                sessionIndexPinsSig.set(nextPins);
              }
            }
            if (typeof indexRecord.supportsTaskSettle === 'boolean' && untracked(sessionIndexSupportsTaskSettleSig) !== indexRecord.supportsTaskSettle) {
              sessionIndexSupportsTaskSettleSig.set(indexRecord.supportsTaskSettle);
            }
            if (finalSessions !== prevSessions) {
              sessionsSig.set(finalSessions);
            }
          });
          if (finalSessions !== prevSessions) {
            activeWork?.setCatalog(finalSessions);
          }
          catalogSources.sessions = finalSessions;
          sessionIssues = value.issues;
          indexReceipt = undefined;
          if (nextPins && nextPins.length > 0) {
            const knownIds = new Set(finalSessions.map(s => s.id));
            const missingPins = nextPins.filter(id => !knownIds.has(id));
            if (missingPins.length > 0) {
              const fetchedResults = await Promise.allSettled(
                missingPins.map(async id => {
                  const res = record(await request(`/api/yuri/session-index/session/${encodeURIComponent(id)}`));
                  const rawSession = record(res.session);
                  const dir = text(record(rawSession.location).directory) || text(rawSession.directory);
                  if (!text(rawSession.id) || !dir) return null;
                  return sessionsFrom({ available: true, directories: [{ directory: dir, sessions: [rawSession] }] })[0] ?? null;
                }),
              );
              if (catalogCurrent()) {
                const fetched = fetchedResults.flatMap(r => (r.status === 'fulfilled' && r.value ? [r.value] : []));
                if (fetched.length > 0) {
                  const currentSessions = untracked(sessionsSig);
                  const merged = mergeDirectoryPagedSessions(currentSessions, fetched);
                  if (merged !== currentSessions) {
                    const nextSessions = [...merged];
                    sessionsSig.set(nextSessions);
                    activeWork?.setCatalog(nextSessions);
                    catalogSources.sessions = nextSessions;
                  }
                }
              }
              return value.complete;
            }
          }
          if (value.complete && !pendingLiveEvents.length && typeof indexRecord.contentTag === 'string' && indexRecord.contentTag) {
            indexReceipt = { tag: indexRecord.contentTag, pins: untracked(sessionIndexPinsSig) };
          }
          return value.complete;
        },
        bots: async () => {
          const value = record(await request('/api/yuri/assistants/snapshot'));
          assertCompleteList(value, 'assistants', i => !!text(i.id), 'Invalid assistants snapshot');
          if (aliveScope()) {
            const rows = list(value.assistants);
            batch(() => {
              botsSig.set(rows);
              botsEnabledSig.set(value.enabled === true);
            });
            catalogSources.bots = rows;
          }
        },
        tasks: async () => {
          const value = record(await request('/api/yuri/scheduled-tasks'));
          if (value.failedProjectIds !== undefined && !Array.isArray(value.failedProjectIds)) {
            throw new Error('Invalid scheduled tasks snapshot');
          }
          assertCompleteList(
            value,
            'tasks',
            i => typeof i.projectId === 'string' && !!text(record(i.task).id),
            'Invalid scheduled tasks snapshot',
          );
          if (!aliveScope()) return;
          const failed = new Set(Array.isArray(value.failedProjectIds) ? value.failedProjectIds : []);
          const merged = [...list(value.tasks), ...untracked(tasksSig).filter(i => failed.has(i.projectId))];
          tasksSig.set(merged);
          if (failed.size) throw new Error('部分项目的定时任务未能加载');
          catalogSources.tasks = merged;
        },
      };

      const loadDomain = async (domain: Domain) => {
        try {
          const complete = await domainLoaders[domain]();
          status[domain] =
            catalogDomainRevisions[domain] !== revisions[domain]
              ? 'unknown'
              : complete === false
                ? 'failed'
                : 'complete';
        } catch (failure) {
          status[domain] = catalogDomainRevisions[domain] === revisions[domain] ? 'failed' : 'unknown';
          throw failure;
        }
      };

      const flight = (async () => {
        const results = await Promise.allSettled(selected.map(loadDomain));
        if (!aliveScope()) return;
        for (const d of DOMAINS) {
          if (catalogDomainRevisions[d] !== revisions[d]) status[d] = 'unknown';
        }
        const failed = results.find(r => r.status === 'rejected');
        if (catalogCurrent()) {
          notificationCatalogAuthority.set(shake({
            scope,
            refreshGeneration: turn,
            complete: !dirtyDomains.size && DOMAINS.every(d => status[d] === 'complete'),
            domains: { ...status },
            error: failed?.status === 'rejected' ? errText(failed.reason) : null,
            sessionIssues: sessionIssues || undefined,
          }));
        }
        if (connectivityCurrent()) {
          const settings = results[selected.indexOf('projects')];
          const settingsStatus =
            settings?.status === 'rejected' ? (settings.reason as { status?: unknown } | null)?.status : undefined;
          batch(() => {
            if (settingsStatus === 401 || settingsStatus === 403) {
              authExpiredSig.set(true);
              relayAuthFailedSig.set(false);
            }
            const online =
              results.some(r => r.status === 'fulfilled') &&
              !untracked(authExpiredSig) &&
              !untracked(relayAuthFailedSig);
            if (online) everConnectedSig.set(true);
            onlineSig.set(online);
          });
        }
        if (failed?.status === 'rejected') throw failed.reason;
      })();

      refreshFlight = flight;
      try {
        await flight;
      } finally {
        if (refreshFlight === flight) refreshFlight = undefined;
        if (aliveScope()) {
          loadingSig.set(false);
          if (dirtyDomains.size && refCount > 0 && !catalogDebounceTimer.active()) {
            const followUpEpoch = untracked(epochSig);
            catalogDebounceTimer.schedule(() => {
              if (!disposed && refCount > 0 && followUpEpoch === untracked(epochSig)) {
                void refresh().catch(() => {});
              }
            }, 350);
          }
        }
      }
    }

    async function createSession(project: Project): Promise<ChatTarget> {
      const started = untracked(epochSig);
      const metadata = buildSessionWorkspaceMetadataPatch(project.id);
      const value = record(unwrap(await captureHostRequest()('/api/session', 'POST', shake({ location: { directory: project.path }, metadata: metadata || undefined }))));
      if (disposed || started !== untracked(epochSig)) throw new Error('Connection changed');
      if (!text(value.id)) throw new Error('Server returned no session ID');
      return { kind: 'session', id: text(value.id), title: text(value.title) || project.name, directory: project.path };
    }

    function stopTransport(options: { sendNativeStop?: boolean } = {}) {
      for (const key of chatStreams.keys()) closeChatStream(key);
      const sendNativeStop = options.sendNativeStop !== false;
      activationSeq++;
      catalogFallbackTimer.clear();
      catalogDebounceTimer.clear();
      streamRetry.clear();
      transportOpened = false;
      if (activeWork) {
        activeWork.dispose();
        activeWork = undefined;
      }
      if (activeAttention) {
        activeAttention.dispose();
        activeAttention = undefined;
      }
      if (activeAttentionScope) {
        attention.retire(activeAttentionScope);
        activeAttentionScope = undefined;
      }
      const prevStreamScope = activeStreamScope;
      activeStreamScope = null;
      connectivityRevision++;
      refreshFlight = undefined;
      onlineSig.set(false);
      if (sendNativeStop && prevStreamScope) {
        void native('runtime.stop', { key: streamKey, expectedHost: prevStreamScope }).catch(() => {});
      }
    }

    function activateAttentionScope(capturedEpoch: number, connId: string): string {
      const attentionKey = JSON.stringify([capturedEpoch, connId]);
      if (activeAttentionScope && activeAttentionScope !== attentionKey) {
        attention.retire(activeAttentionScope);
      }
      activeAttentionScope = attentionKey;
      attention.activate(attentionKey);
      return attentionKey;
    }

    function startTransportForScope(scope: RuntimeScope, token: number) {
      if (disposed || refCount <= 0 || token !== activationSeq) return;
      ensureHostListeners();
      const capturedEpoch = untracked(epochSig);
      const current = () =>
        !disposed &&
        refCount > 0 &&
        token === activationSeq &&
        untracked(readySig) &&
        capturedEpoch === untracked(epochSig) &&
        sameRuntimeScope(scope, untracked(runtimeScopeSig));

      activeStreamScope = scope;
      transportOpened = false;
      globalDisconnected = false;

      const work = createSessionWork({
        current,
        request: bindRequest(scope),
        invalidateActiveRead: () => invalidateActiveSessionRead(scope),
        onMissedCompletion: () => { if (activeAttentionScope) activeAttention?.refreshUnread(activeAttentionScope); },
        publish: v => sessionWorkSig.set(v),
        previous: untracked(sessionWorkSig),
      });
      work.setCatalog(untracked(sessionsSig));
      activeWork = work;
      void work.refresh();

      if (activeAttention) {
        activeAttention.dispose();
        activeAttention = undefined;
      }
      const attentionKey = activateAttentionScope(capturedEpoch, untracked(connectionSig)?.id ?? connectionId);
      activeAttention = createProjectsAttentionSource({
        attention,
        sessions: () => untracked(sessionsSig),
        request: bindRequest(scope),
        syncUnread: true,
        workSession: id => untracked(sessionWorkSig).identities.get(id),
        onUnreadWriteFailure: failure => report(failure),
        current: key => current() && key === attentionKey,
      });
      activeAttention.setActive(attentionKey, true);

      streamRetry.reset();
      void streamRetry.attempt(current);

      const triggerRefresh = () => {
        if (current()) void refresh().catch(() => {});
      };
      if (untracked(everConnectedSig)) {
        catalogFallbackTimer.schedule(triggerRefresh, 250);
      } else {
        triggerRefresh();
      }
    }

    async function activateAndStart() {
      const token = ++activationSeq;
      let resolvedConn: Connection | null = untracked(connectionSig) ?? latestConnections.get(connectionId) ?? null;
      let resolvedScope: RuntimeScope | null = null;

      try {
        const res = record(await native<Record<string, unknown>>('connection.activate', { id: connectionId }));
        if (disposed || refCount <= 0 || token !== activationSeq) return;
        if (res.snapshot) {
          applyPoolSnapshot(res.snapshot);
        }
        const connRow = record(res.connection);
        if (typeof connRow.id === 'string' && connRow.id === connectionId && typeof connRow.url === 'string') {
          resolvedConn = connRow as Connection;
          latestConnections.set(connectionId, resolvedConn);
        }
        const scopeFromActivate = runtimeScopeFrom(res.runtimeScope);
        if (scopeFromActivate && scopeFromActivate.hostID === connectionId) {
          resolvedScope = scopeFromActivate;
          latestLeases.set(connectionId, resolvedScope);
        }
      } catch {
        // Fallback for older hosts without `connection.activate`.
        resolvedScope =
          latestLeases.get(connectionId) ??
          (latestSelected === connectionId ? latestSelectedScope : null) ??
          untracked(runtimeScopeSig);
        if (!resolvedScope || !resolvedConn) {
          try {
            const snap = await native<unknown>('connection.list');
            if (disposed || refCount <= 0 || token !== activationSeq) return;
            applyPoolSnapshot(snap);
            resolvedConn = latestConnections.get(connectionId) ?? resolvedConn;
            resolvedScope =
              latestLeases.get(connectionId) ??
              (latestSelected === connectionId ? latestSelectedScope : null) ??
              resolvedScope;
          } catch {
            // Host unavailable; remain not-ready without throwing unhandled rejection.
          }
        }
      }

      if (disposed || refCount <= 0 || token !== activationSeq) return;
      if (!resolvedConn || !resolvedScope || resolvedScope.hostID !== connectionId) {
        batch(() => {
          readySig.set(false);
          onlineSig.set(false);
        });
        return;
      }

      const prevConn = untracked(connectionSig);
      const prevScope = untracked(runtimeScopeSig);
      const identityChanged =
        prevConn?.id !== resolvedConn.id ||
        prevConn?.url !== resolvedConn.url ||
        prevConn?.authorizationID !== resolvedConn.authorizationID;
      const scopeChanged = !sameRuntimeScope(prevScope, resolvedScope);

      batch(() => {
        if (identityChanged) {
          projectsSig.set([]);
          projectLayoutOrderSig.set(undefined);
          projectSortOrderSig.set(undefined);
          activeProjectIdSig.set(null);
          sessionsSig.set([]);
          botsSig.set([]);
          botsEnabledSig.set(false);
          tasksSig.set([]);
          sessionWorkSig.set(emptySessionWork);
          sessionIndexCheckoutsSig.set(new Map());
          sessionIndexDirectoriesSig.set(new Map());
          sessionIndexPinsSig.set([]);
          sessionIndexSupportsTaskSettleSig.set(false);
          authExpiredSig.set(false);
          relayAuthFailedSig.set(false);
          everConnectedSig.set(false);
          retireCatalog();
        }
        if (identityChanged || scopeChanged) {
          bumpEpoch();
        }
        connectionSig.set({ ...resolvedConn });
        runtimeScopeSig.set(resolvedScope);
        readySig.set(true);
        activateAttentionScope(untracked(epochSig), resolvedConn.id);
      });

      void hydratePersistedCatalog(resolvedConn);
      startTransportForScope(resolvedScope, token);
    }

    function syncFromPool(nextConn: Connection | null, nextLease: RuntimeScope | null) {
      if (disposed || !nextConn) return;
      const prevConn = untracked(connectionSig);
      const prevScope = untracked(runtimeScopeSig);
      const identityChanged =
        prevConn?.id !== nextConn.id ||
        prevConn?.url !== nextConn.url ||
        prevConn?.authorizationID !== nextConn.authorizationID;
      const effectiveLease = nextLease ?? (identityChanged ? null : prevScope);
      const scopeChanged = !sameRuntimeScope(prevScope, effectiveLease);
      const metaChanged =
        identityChanged ||
        prevConn?.label !== nextConn.label ||
        prevConn?.transport !== nextConn.transport ||
        prevConn?.sshHostId !== nextConn.sshHostId ||
        prevConn?.transportID !== nextConn.transportID;

      if (!metaChanged && !scopeChanged) return;

      const wasRunning = refCount > 0 && activeStreamScope !== null;
      if ((identityChanged || scopeChanged) && wasRunning) {
        stopTransport({ sendNativeStop: true });
      }

      batch(() => {
        if (identityChanged) {
          projectsSig.set([]);
          projectLayoutOrderSig.set(undefined);
          projectSortOrderSig.set(undefined);
          activeProjectIdSig.set(null);
          sessionsSig.set([]);
          botsSig.set([]);
          botsEnabledSig.set(false);
          tasksSig.set([]);
          sessionWorkSig.set(emptySessionWork);
          sessionIndexCheckoutsSig.set(new Map());
          sessionIndexDirectoriesSig.set(new Map());
          sessionIndexPinsSig.set([]);
          sessionIndexSupportsTaskSettleSig.set(false);
          authExpiredSig.set(false);
          relayAuthFailedSig.set(false);
          everConnectedSig.set(false);
          onlineSig.set(false);
          retireCatalog();
        }
        if (identityChanged || scopeChanged) {
          bumpEpoch();
        }
        connectionSig.set({ ...nextConn });
        if (scopeChanged) {
          runtimeScopeSig.set(effectiveLease);
          if (!effectiveLease) readySig.set(false);
        }
        if (refCount > 0 && (identityChanged || scopeChanged) && effectiveLease) {
          readySig.set(true);
          activateAttentionScope(untracked(epochSig), nextConn.id);
        }
      });

      if (identityChanged) {
        void hydratePersistedCatalog(nextConn);
      }

      if (refCount > 0 && (identityChanged || scopeChanged)) {
        if (effectiveLease) {
          const token = ++activationSeq;
          startTransportForScope(effectiveLease, token);
        } else {
          void activateAndStart();
        }
      }
    }

    function handleEvent(event: RuntimeEvent, envelope: Row) {
      if (disposed || refCount <= 0 || !untracked(readySig)) return;
      if (event.key === 'chat' && envelope.key !== 'chat') {
        const entry = chatStreams.get(text(envelope.key));
        if (!entry || entry.ownerID !== envelope.ownerID) return;
        if (event.type === 'reconnected') entry.ready = true;
        else if (event.type === 'session.step.started' || event.type.startsWith('session.execution.')) {
          activeWork?.verifyChatStatus(event);
        }
      }
      const scope = untracked(runtimeScopeSig);
      if (!scope) return;

      if (event.key === 'global') {
        const scheduleCatalogRefresh = (changed: Domain[]) => {
          if (!changed.length) return;
          invalidateCatalog(changed);
          changed.forEach(d => dirtyDomains.add(d));
          if (!catalogDebounceTimer.active()) {
            const startedEpoch = untracked(epochSig);
            catalogDebounceTimer.schedule(() => {
              if (!disposed && refCount > 0 && startedEpoch === untracked(epochSig)) {
                void refresh().catch(() => {});
              }
            }, 350);
          }
        };
        const applyOptimisticMove = (lifecycleEvent: RuntimeEvent) => {
          const moved = readSessionMovePayload(lifecycleEvent);
          if (!moved) return;
          const prev = untracked(sessionsSig);
          const next = applySessionMove(prev, moved.sessionID, moved.directory, { projectID: moved.projectID });
          if (next !== prev) sessionsSig.set([...next]);
        };
        const applyLiveSessionUpdate = (liveEvent: RuntimeEvent) => {
          if (!isSessionLiveUpdateEvent(liveEvent)) return;
          if (pendingTitles.size) {
            const update = sessionTitleUpdate(liveEvent);
            const pending = update && pendingTitles.get(update.id);
            if (update && pending && typeof update.title === 'string' && update.title !== pending.title) {
              if (update.title === pending.previous && !(typeof update.timestamp === 'number' && update.timestamp > pending.updated)) {
                if (liveEvent.type === 'session.renamed') return;
                liveEvent = { ...liveEvent, body: { ...liveEvent.body, info: { ...record(liveEvent.body.info), title: pending.title } } };
              } else pendingTitles.delete(update.id);
            }
          }
          liveEventsDuringSessionsFetch?.push(liveEvent);
          const prev = untracked(sessionsSig);
          const next = applySessionLiveEvent(prev, liveEvent);
          if (next !== prev) {
            const updated = [...next];
            indexReceipt = undefined;
            sessionsSig.set(updated);
            catalogSources.sessions = updated;
          }
        };
        if (event.type === 'yuri:session-work') {
          activeWork?.enableLiveEvents();
          const lifecycleEvent = sessionWorkLifecycleEvent(event);
          activeWork?.event(lifecycleEvent);
          applyOptimisticMove(lifecycleEvent);
          applyLiveSessionUpdate(lifecycleEvent);
          scheduleCatalogRefresh(catalogDomainsForEvent(event));
        } else if (event.type === 'yuri:event-stream-ready') {
          if (event.body.sessionWork === true) activeWork?.enableLiveEvents();
          if (!transportOpened) void activeWork?.refresh();
        } else if (event.type === 'yuri:session-work-ready') {
          activeWork?.enableLiveEvents();
          void activeWork?.refresh();
        } else if (event.type === 'yuri:speech-settings-changed' || (event.type === 'yuri:host-event' && record(event.body.payload).type === 'yuri:speech-settings-changed')) {
          invalidateNativeVoiceSettings();
        } else if (event.type === 'reconnected') {
          catalogFallbackTimer.clear();
          transportOpened = true;
          connectivityRevision++;
          globalDisconnected = false;
          void activeWork?.refresh();
          batch(() => {
            authExpiredSig.set(false);
            relayAuthFailedSig.set(false);
            onlineSig.set(false);
            invalidateCatalog(DOMAINS);
          });
          DOMAINS.forEach(d => dirtyDomains.add(d));
          void refresh().catch(() => {});
        } else {
          activeWork?.event(event);
          applyOptimisticMove(event);
          applyLiveSessionUpdate(event);
          scheduleCatalogRefresh(catalogDomainsForEvent(event));
        }
      }

      if (event.key === 'global' && activeAttention && activeAttentionScope) {
        const attentionEvent = sessionWorkLifecycleEvent(event);
        if (isProjectsAttentionEvent(attentionEvent)) {
          activeAttention.accept(activeAttentionScope, attentionEvent);
        }
      }

      if (event.key === 'global') {
        runWithHostRuntime(instance, () => onQuestionDelegateEvent(event));
        runWithHostRuntime(instance, () => onPermissionAutoAcceptEvent(event));
      }

      if (eventSubscribers.size > 0) {
        const snapshot = [...eventSubscribers];
        for (const subscriber of snapshot) {
          if (eventSubscribers.has(subscriber)) {
            try {
              subscriber(event, envelope);
            } catch {
              /* Subscriber errors must not interrupt host runtime event delivery. */
            }
          }
        }
      }
    }

    function handleDisconnected(envelope: Row) {
      if (disposed || refCount <= 0) return;
      const rawKey = envelope.key;
      const chat = chatStreams.get(text(rawKey));
      if (chat && chat.ownerID === envelope.ownerID) chat.ready = false;
      if (rawKey !== streamKey && rawKey !== 'global') return;
      transportOpened = false;
      connectivityRevision++;
      globalDisconnected = true;
      const reason = envelope.reason;
      batch(() => {
        onlineSig.set(false);
        if (reason === 'unauthorized' || reason === 'relay_auth') {
          authExpiredSig.set(reason === 'unauthorized');
          relayAuthFailedSig.set(reason === 'relay_auth');
        }
      });
    }

    function acquire(): () => void {
      if (disposed) return () => {};
      let released = false;
      refCount++;
      if (refCount === 1) {
        ensureHostListeners();
        void activateAndStart();
      }
      return () => {
        if (released) return;
        released = true;
        if (refCount > 0) refCount--;
        if (refCount === 0 && !disposed) {
          stopTransport({ sendNativeStop: true });
          maybeTeardownHostListeners();
        }
      };
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      refCount = 0;
      stopTransport({ sendNativeStop: true });
      eventSubscribers.clear();
      dirtyDomains.clear();
      batch(() => {
        bumpEpoch();
        readySig.set(false);
        runtimeScopeSig.set(null);
        onlineSig.set(false);
        loadingSig.set(false);
        sessionWorkSig.set(emptySessionWork);
        retireCatalog();
      });
    }

    const subscribeEvents = (handler: HostEventSubscriber): (() => void) => {
      if (disposed) return () => {};
      eventSubscribers.add(handler);
      return () => {
        eventSubscribers.delete(handler);
      };
    };

    const instance: HostRuntimeInstance = {
      connectionId,
      connection: connectionSig as Signal<Connection | null>,
      runtimeScope: runtimeScopeSig as Signal<RuntimeScope | null>,
      online: onlineSig as Signal<boolean>,
      loading: loadingSig as Signal<boolean>,
      authExpired: authExpiredSig as Signal<boolean>,
      relayAuthFailed: relayAuthFailedSig as Signal<boolean>,
      everConnectedForHost: everConnectedSig as Signal<boolean>,
      projects: projectsSig as Signal<Project[]>,
      projectLayoutOrder: projectLayoutOrderSig as Signal<readonly string[] | undefined>,
      projectSortOrder: projectSortOrderSig as Signal<ProjectSortOrder | undefined>,
      activeProjectId: activeProjectIdSig as Signal<string | null>,
      sessions: sessionsSig as Signal<Session[]>,
      adoptSessionTitle,
      bots: botsSig as Signal<Row[]>,
      botsEnabled: botsEnabledSig as Signal<boolean>,
      tasks: tasksSig as Signal<Row[]>,
      sessionWork: sessionWorkSig as Signal<SessionWorkSnapshot>,
      readChatActive: scope => sameRuntimeScope(scope, untracked(runtimeScopeSig)) ? activeWork?.readActive() : undefined,
      sessionIndexCheckouts: sessionIndexCheckoutsSig as Signal<ReadonlyMap<string, SessionCheckout>>,
      sessionIndexDirectories: sessionIndexDirectoriesSig as Signal<ReadonlyMap<string, SessionIndexDirectoryPagination>>,
      sessionIndexPins: sessionIndexPinsSig as Signal<readonly string[]>,
      sessionIndexSupportsTaskSettle: sessionIndexSupportsTaskSettleSig as Signal<boolean>,
      notificationCatalog,
      epoch: getEpoch,
      ready: () => !disposed && readySig(),
      captureHostOperation,
      captureHostRequest,
      refresh,
      createSession,
      attention,
      subscribeEvents,
      acquireChatStream,
      acquire,
      refCount: () => refCount,
      disposed: () => disposed,
    };

    function restartActiveChatStreams(scope: RuntimeScope) {
      for (const [key, entry] of chatStreams) {
        if (!entry.subscribers.size) continue;
        entry.scope = scope;
        entry.ready = false;
        entry.started = native<void>('runtime.stream', {
          key,
          ownerID: entry.ownerID,
          expectedHost: scope,
          path: entry.path,
          mode: entry.mode,
        }).catch(error => {
          if (chatStreams.get(key) === entry) entry.started = undefined;
          throw error;
        });
        void entry.started.catch(() => {});
      }
    }

    function markTransportOffline() {
      if (disposed || refCount <= 0) return;
      transportOpened = false;
      connectivityRevision++;
      globalDisconnected = true;
      onlineSig.set(false);
    }

    function recoverTransport(options?: { force?: boolean }) {
      if (disposed || refCount <= 0) return;
      const scope = untracked(runtimeScopeSig);
      if (!scope) {
        void activateAndStart();
        return;
      }
      if (options?.force || globalDisconnected || !untracked(onlineSig) || untracked(authExpiredSig)) {
        authExpiredSig.set(false);
        const token = ++activationSeq;
        startTransportForScope(scope, token);
        restartActiveChatStreams(scope);
      } else {
        void refresh().catch(() => {});
      }
    }

    return {
      connectionId,
      instance,
      streamKey,
      isActive: () => !disposed && refCount > 0,
      syncFromPool,
      recoverTransport,
      markTransportOffline,
      handleEvent,
      handleDisconnected,
      dispose,
    };
  }

  return {
    syncConnections(snapshot: unknown): void {
      applyPoolSnapshot(snapshot);
    },
    getOrCreate(connectionId: string): HostRuntimeInstance {
      // Subscribe reactive callers (e.g. DesktopWindowRoot's hostRuntime computed) so that
      // if a disposed host runtime is later revived in syncConnections, the caller re-binds.
      versionSignal(connectionId)();
      const existing = entries.get(connectionId);
      if (existing && !existing.instance.disposed()) {
        return existing.instance;
      }
      const created = createHostEntry(connectionId);
      entries.set(connectionId, created);
      return created.instance;
    },
    get(connectionId: string): HostRuntimeInstance | undefined {
      const existing = entries.get(connectionId);
      return existing && !existing.instance.disposed() ? existing.instance : undefined;
    },
    activeConnectionIds(): string[] {
      const ids: string[] = [];
      for (const [id, entry] of entries) {
        if (entry.isActive()) ids.push(id);
      }
      return ids;
    },
    selectedConnectionId(): string | null {
      return latestSelected;
    },
    disposeHost(connectionId: string): void {
      const existing = entries.get(connectionId);
      if (!existing) return;
      entries.delete(connectionId);
      disposedIds.add(connectionId);
      existing.dispose();
      maybeTeardownHostListeners();
    },
    disposeAll(): void {
      for (const [, entry] of [...entries]) {
        entry.dispose();
      }
      entries.clear();
      latestConnections.clear();
      latestLeases.clear();
      disposedIds.clear();
      connectionVersions.clear();
      latestSelected = null;
      latestSelectedScope = null;
      maybeTeardownHostListeners();
    },
  };
}

export const desktopHostPool = createDesktopHostPool();

export function resolveActiveProjectsAttention(): ReturnType<typeof createProjectsAttention> {
  return useHostRuntime()?.attention ?? projectsAttention;
}

/** Per-Host observer for a desktop window shell: delivers host-scoped events and catalog change notifications. */
export function observeHostRuntime(
  runtime: HostRuntimeInstance,
  onChange: () => void,
  onEvent?: (event: RuntimeEvent, scope: { hostID: string; generation: number }) => void,
): () => void {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stopEvents = runtime.subscribeEvents((event, payload) => {
    if (disposed || !runtime.ready()) return;
    const expected = runtimeScopeFrom(record(payload).expectedHost);
    if (expected && !sameRuntimeScope(expected, untracked(runtime.runtimeScope))) return;
    const hostID = untracked(runtime.connection)?.id ?? runtime.connectionId;
    const currentGen = untracked(runtime.epoch);
    if (onEvent && hostID) {
      try {
        onEvent(event, { hostID, generation: currentGen });
      } catch (error) {
        report(error);
      }
    }
    const changed = catalogDomainsForEvent(event);
    if (!changed.length || timer) return;
    const started = currentGen;
    timer = setTimeout(() => {
      timer = undefined;
      if (!disposed && started === untracked(runtime.epoch)) {
        onChange();
      }
    }, 120);
  });

  return () => {
    if (disposed) return;
    disposed = true;
    stopEvents();
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

// Install transparent resolver for desktop windows; returns null outside HostRuntimeProvider / runWithHostRuntime
// so mobile and single-host flows stay 100% unchanged.
installDesktopHostRuntimeResolver();
