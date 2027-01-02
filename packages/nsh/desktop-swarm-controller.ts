import { batch, cleanup, computed, effect, host, lifecycle, signal, untracked } from 'nsh';
import type { ScopeLane, ScopeLaneController } from './kit';
import type { Project, Session } from './model';
import { readSessionSourceDeviceFields, type SessionSourceDisplayContext } from './session-source-device';
import {
  EMPTY_SWARM_CATALOG_SNAPSHOT,
  EMPTY_SWARM_DESKTOP_PROJECTION,
  fetchSwarmCatalogSnapshot,
  parseSwarmCatalogWatchFrame,
  projectSwarmCatalogForDesktop,
  readGatewaySwarmStatus,
  subscribeSwarmGatewayStream,
  swarmAccountScopeKey,
  type SwarmCatalogSnapshot,
  type SwarmDesktopProjection,
} from './swarm-catalog-client';
import type { SwarmStatus } from './swarm-types';
import { invalidateSwarmTranscriptScope } from './swarm-transcript-cache';
import { canAdoptCatalogSnapshot } from './swarm-vector';

export const DESKTOP_SWARM_AUTH_CHANGED_EVENT = 'desktop.swarm.authChanged';

export type DesktopSwarmAuthPhase =
  | 'unknown'
  | 'unconfigured'
  | 'local_offline'
  | 'connected'
  | 'authorized_offline'
  | 'revoked';

const EXPLICIT_REVOCATION_REASONS = new Set([
  'revoked',
  'device_revoked',
  'unauthorized',
  'forbidden',
]);

const EXPLICIT_SIGNED_OUT_REASONS = new Set([
  'signed_out',
  'not_signed_in',
  'membership_expired',
  'rejected',
]);

const TRANSIENT_OFFLINE_REASONS = new Set([
  'gateway_unreachable',
  'directory_offline',
  'offline',
  'reconnecting',
  'unreachable',
  'timeout',
  'protocol_error',
  'network_error',
]);

function classifySwarmPhase(
  snap: Awaited<ReturnType<typeof readGatewaySwarmStatus>>,
  prevPhase: DesktopSwarmAuthPhase,
  hadAuthorizedSession: boolean,
): DesktopSwarmAuthPhase {
  const { status, fetchFailed } = snap;
  const reason = (status.reason ?? '').trim().toLowerCase();
  const accountState = (status.accountState ?? '').trim().toLowerCase();

  // 1. Status HTTP / transport failure: NEVER treat as confirmed unconfigured!
  if (fetchFailed || reason === 'gateway_unreachable') {
    if (prevPhase === 'revoked' || prevPhase === 'local_offline') return prevPhase;
    if (hadAuthorizedSession) return 'authorized_offline';
    return prevPhase === 'unconfigured' ? 'unconfigured' : 'unknown';
  }

  // 2. Explicit revocation (even on initial boot): clear data & NEVER fall back to legacy pairing.
  if (accountState === 'revoked' || EXPLICIT_REVOCATION_REASONS.has(reason)) {
    return 'revoked';
  }

  // 3. Connected with verified identity.
  if (status.available && status.connected && status.self) {
    return 'connected';
  }

  // 4. Explicit sign-out / expired / rejected AFTER prior authorization: clear data & NEVER auto-fallback to legacy pairing.
  if (
    hadAuthorizedSession &&
    (accountState === 'signed_out' ||
      accountState === 'expired' ||
      accountState === 'rejected' ||
      EXPLICIT_SIGNED_OUT_REASONS.has(reason))
  ) {
    return 'revoked';
  }

  // 5. Authorized temporary disconnect / directory offline: preserve authorized data read-only & NEVER fall back to legacy pairing.
  if (
    accountState === 'offline' ||
    TRANSIENT_OFFLINE_REASONS.has(reason) ||
    hadAuthorizedSession
  ) {
    if (prevPhase === 'revoked') return 'revoked';
    return hadAuthorizedSession ? 'authorized_offline' : 'local_offline';
  }

  // 6. Authoritative initial unconfigured / never-authorized signed-out: supports original local + explicit SSH.
  return 'unconfigured';
}

function hasCorruptPaginationMarker(missingScopes: readonly string[]): boolean {
  return missingScopes.some(
    scope =>
      scope.endsWith(':cursor_loop') ||
      scope.endsWith(':cursor_stalled') ||
      scope.endsWith(':truncated') ||
      scope.endsWith(':preserved'),
  );
}

function shouldAdoptDesktopSnapshot(
  prev: SwarmCatalogSnapshot,
  next: SwarmCatalogSnapshot,
  forceResync: boolean,
): boolean {
  if (next.error || !next.active) return false;
  if (hasCorruptPaginationMarker(next.missingScopes)) return false;
  if (prev.active) {
    if (!next.complete || next.missingScopes.length > 0) return false;
    if (Object.keys(prev.coverage).length > 0) {
      const decision = canAdoptCatalogSnapshot({
        candidateCoverage: next.coverage,
        seenCoverage: prev.coverage,
        revoked: false,
      });
      if (!decision.adopt) return false;
    } else if (!forceResync && next.revision > 0 && next.revision < prev.revision) {
      return false;
    }
  }
  return true;
}

const INITIAL_SWARM_STATUS: SwarmStatus = Object.freeze({
  available: false,
  connected: false,
  devices: Object.freeze([]),
  reason: 'disconnected',
  vpnFree: true,
});

const EMPTY_DEVICE_MAP: ReadonlyMap<string, string> = new Map();

let swarmWatchStreamSeq = 0;

export type DesktopSwarmCatalogControllerOptions = {
  hostLane: ScopeLaneController;
  alive: () => boolean;
  localProjects: () => readonly Project[];
  localSessions: () => readonly Session[];
  searchQuery?: () => string;
  syncRevision?: () => number;
  windowFocused?: () => boolean;
  refreshTriggers?: () => readonly unknown[];
  watchDebounceMs?: number;
  pendingPollIntervalMs?: number;
};

export type DesktopSwarmCatalogController = Readonly<{
  status: () => SwarmStatus;
  phase: () => DesktopSwarmAuthPhase;
  resolved: () => boolean;
  authenticated: () => boolean;
  offline: () => boolean;
  allowLegacyPairing: () => boolean;
  accountScopeKey: () => string;
  verifiedDeviceNames: () => ReadonlyMap<string, string>;
  sourceDeviceContext: () => SessionSourceDisplayContext | undefined;
  snapshot: () => SwarmCatalogSnapshot;
  projection: () => SwarmDesktopProjection;
  resolveLocalSourceDeviceName: (session: Session) => string | undefined;
  mutateCatalog: (payload: Record<string, unknown>) => Promise<boolean>;
  refresh: () => Promise<void>;
  refreshDevices: () => Promise<void>;
  dispose: () => void;
}>;

export function createDesktopSwarmCatalogController(
  options: DesktopSwarmCatalogControllerOptions,
): DesktopSwarmCatalogController {
  const watchDebounceMs = Math.max(0, options.watchDebounceMs ?? 120);
  const pendingPollIntervalMs = Math.max(20, options.pendingPollIntervalMs ?? 1_500);
  const statusSig = signal<SwarmStatus>(INITIAL_SWARM_STATUS);
  const authorizedStatusSig = signal<SwarmStatus | null>(null);
  const phaseSig = signal<DesktopSwarmAuthPhase>('unknown');
  const accountScopeKeySig = signal<string>('');
  const verifiedNamesSig = signal<ReadonlyMap<string, string>>(EMPTY_DEVICE_MAP);
  const baseContextSig = signal<SessionSourceDisplayContext | undefined>(undefined);
  const snapshotSig = signal<SwarmCatalogSnapshot>(EMPTY_SWARM_CATALOG_SNAPSHOT);

  let disposed = false;
  let refreshEpoch = 0;
  let hadAuthorizedSession = false;
  let hadPendingJoin = false;
  let activeFlight: Promise<void> | null = null;
  let pendingTrailingRefresh = false;
  let stopWatch: (() => void) | null = null;
  let watchScopeKey = '';
  let lastHostId = '';
  let initialRefreshScopeKey = '';
  let watchRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingPollTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingForceResync = false;

  const isPendingStatus = (status: SwarmStatus): boolean =>
    !status.connected && (status.accountState === 'pending' || Boolean(status.pendingJoinRequestId));

  const clearPendingPollTimer = () => {
    if (pendingPollTimer !== undefined) {
      clearTimeout(pendingPollTimer);
      pendingPollTimer = undefined;
    }
  };

  const schedulePendingPoll = () => {
    if (disposed || !options.alive() || !hadPendingJoin) return;
    if (pendingPollTimer !== undefined) return;
    pendingPollTimer = setTimeout(() => {
      pendingPollTimer = undefined;
      if (disposed || !options.alive() || !hadPendingJoin) return;
      void refresh();
    }, pendingPollIntervalMs);
  };

  const clearWatchTimer = () => {
    if (watchRefreshTimer !== undefined) {
      clearTimeout(watchRefreshTimer);
      watchRefreshTimer = undefined;
    }
  };

  const stopWatchStream = () => {
    clearWatchTimer();
    watchScopeKey = '';
    if (stopWatch) {
      const stop = stopWatch;
      stopWatch = null;
      stop();
    }
  };

  const purgeDesktopSwarmTranscripts = (accountKey?: string, hostId?: string) => {
    if (accountKey) invalidateSwarmTranscriptScope({ surface: 'desktop', accountScope: accountKey });
    if (hostId) invalidateSwarmTranscriptScope({ surface: 'desktop', hostId });
  };

  const resetState = () => {
    const prevAccount = untracked(accountScopeKeySig);
    const prevHostId = lastHostId;
    lastHostId = '';
    refreshEpoch++;
    pendingTrailingRefresh = false;
    hadAuthorizedSession = false;
    hadPendingJoin = false;
    initialRefreshScopeKey = '';
    clearPendingPollTimer();
    stopWatchStream();
    purgeDesktopSwarmTranscripts(prevAccount, prevHostId);
    batch(() => {
      statusSig.set(INITIAL_SWARM_STATUS);
      authorizedStatusSig.set(null);
      phaseSig.set('unknown');
      accountScopeKeySig.set('');
      verifiedNamesSig.set(EMPTY_DEVICE_MAP);
      baseContextSig.set(undefined);
      snapshotSig.set(EMPTY_SWARM_CATALOG_SNAPSHOT);
    });
  };

  const applyRevokedState = (nextStatus?: SwarmStatus) => {
    const prevAccount = untracked(accountScopeKeySig);
    const prevHostId = lastHostId;
    refreshEpoch++;
    hadPendingJoin = false;
    clearPendingPollTimer();
    stopWatchStream();
    purgeDesktopSwarmTranscripts(prevAccount, prevHostId);
    batch(() => {
      if (nextStatus) statusSig.set(nextStatus);
      else statusSig.set({ ...INITIAL_SWARM_STATUS, available: true, reason: 'revoked' });
      authorizedStatusSig.set(null);
      phaseSig.set('revoked');
      accountScopeKeySig.set('');
      verifiedNamesSig.set(EMPTY_DEVICE_MAP);
      baseContextSig.set(undefined);
      snapshotSig.set(EMPTY_SWARM_CATALOG_SNAPSHOT);
    });
  };

  const scheduleCatalogRefresh = (forceResync = false) => {
    if (disposed || !options.alive()) return;
    if (forceResync) pendingForceResync = true;
    clearWatchTimer();
    watchRefreshTimer = setTimeout(() => {
      watchRefreshTimer = undefined;
      const force = pendingForceResync;
      pendingForceResync = false;
      void refreshCatalogOnly(force);
    }, watchDebounceMs);
  };

  const ensureWatchStream = (lane: ScopeLane, status: SwarmStatus) => {
    if (disposed || !options.alive() || !lane.current() || !lane.scope || !status.available || !status.connected) {
      stopWatchStream();
      return;
    }
    const accountKey = swarmAccountScopeKey(status.self);
    const nextScopeKey = `${lane.scope.hostID}\0${lane.scope.lease}\0${accountKey}\0${status.self?.deviceId ?? ''}`;
    if (stopWatch && watchScopeKey === nextScopeKey) return;
    stopWatchStream();
    watchScopeKey = nextScopeKey;
    const key = `swarm-catalog:${++swarmWatchStreamSeq}`;
    stopWatch = subscribeSwarmGatewayStream({
      scope: lane.scope,
      key,
      path: '/api/yuri/swarm/catalog/watch',
      onData: (data, eventName) => {
        if (disposed || !lane.current()) return;
        const frame = parseSwarmCatalogWatchFrame(data, eventName);
        if (!frame) return;
        if (frame.event === 'changed') {
          scheduleCatalogRefresh(false);
        } else if (frame.event === 'resync_required') {
          scheduleCatalogRefresh(true);
        } else if (frame.event === 'ready' && !untracked(snapshotSig).active) {
          scheduleCatalogRefresh(true);
        }
      },
      onReconnected: () => {
        if (!disposed && lane.current()) scheduleCatalogRefresh(true);
      },
      onDisconnected: reason => {
        if (reason === 'unauthorized' || reason === 'revoked' || reason === 'forbidden') {
          applyRevokedState({ ...INITIAL_SWARM_STATUS, available: true, reason });
        }
      },
    });
  };

  async function refreshCatalogOnly(forceResync = false): Promise<void> {
    if (disposed || !options.alive()) return;
    const lane = untracked(() => options.hostLane.lane());
    const status = untracked(statusSig);
    if (!lane?.current() || !status.available || !status.connected) return;
    const myEpoch = refreshEpoch;
    const verified = untracked(verifiedNamesSig);
    const nextSnap = await fetchSwarmCatalogSnapshot(lane.request, status, verified);
    if (disposed || myEpoch !== refreshEpoch || !lane.current()) return;
    const prev = untracked(snapshotSig);
    if (!shouldAdoptDesktopSnapshot(prev, nextSnap, forceResync)) {
      return;
    }
    snapshotSig.set(nextSnap);
  }

  async function refresh(queueIfBusy = false, devicesOnly = false): Promise<void> {
    if (disposed || !options.alive()) return;
    if (activeFlight) {
      if (queueIfBusy) pendingTrailingRefresh = true;
      return activeFlight;
    }
    const lane = untracked(() => options.hostLane.lane());
    if (!lane?.current()) {
      resetState();
      return;
    }
    const myEpoch = ++refreshEpoch;
    const work = (async () => {
      const statusSnap = await readGatewaySwarmStatus(lane.request);
      if (disposed || myEpoch !== refreshEpoch || !lane.current()) return;
      const prevPhase = untracked(phaseSig);
      const nextPhase = classifySwarmPhase(statusSnap, prevPhase, hadAuthorizedSession);

      if (nextPhase === 'unknown') {
        // Initial status HTTP failure: do NOT claim unconfigured and do NOT enable legacy /api/hosts.
        statusSig.set(statusSnap.status);
        if (hadPendingJoin) {
          schedulePendingPoll();
        }
        return;
      }

      if (nextPhase === 'unconfigured' || nextPhase === 'local_offline') {
        stopWatchStream();
        const pendingNow = isPendingStatus(statusSnap.status);
        const transientOutageDuringPending =
          !pendingNow &&
          hadPendingJoin &&
          (statusSnap.fetchFailed ||
            nextPhase === 'local_offline' ||
            (statusSnap.status.reason ?? '').trim().toLowerCase() === 'directory_offline');
        if (pendingNow || transientOutageDuringPending) {
          hadPendingJoin = true;
          schedulePendingPoll();
        } else {
          hadPendingJoin = false;
          clearPendingPollTimer();
        }
        batch(() => {
          statusSig.set(statusSnap.status);
          authorizedStatusSig.set(null);
          phaseSig.set(nextPhase);
          accountScopeKeySig.set('');
          verifiedNamesSig.set(EMPTY_DEVICE_MAP);
          baseContextSig.set(undefined);
          snapshotSig.set(EMPTY_SWARM_CATALOG_SNAPSHOT);
        });
        return;
      }

      if (nextPhase === 'revoked') {
        applyRevokedState(statusSnap.status);
        return;
      }

      if (nextPhase === 'authorized_offline') {
        // Preserve already-authorized account scope, verified names, and read-only catalog snapshot!
        // Stop watch stream, block writes, and NEVER fall back to legacy /api/hosts.
        hadPendingJoin = false;
        clearPendingPollTimer();
        stopWatchStream();
        batch(() => {
          statusSig.set(statusSnap.status);
          phaseSig.set('authorized_offline');
        });
        return;
      }

      // nextPhase === 'connected'
      if (lane.scope?.hostID) lastHostId = lane.scope.hostID;
      hadPendingJoin = false;
      clearPendingPollTimer();
      const nextAccountKey = swarmAccountScopeKey(statusSnap.status.self);
      const prevAccountKey = untracked(accountScopeKeySig);
      const accountChanged = Boolean(prevAccountKey && prevAccountKey !== nextAccountKey);
      hadAuthorizedSession = true;
      if (accountChanged) {
        stopWatchStream();
        purgeDesktopSwarmTranscripts(prevAccountKey);
      }
      batch(() => {
        statusSig.set(statusSnap.status);
        authorizedStatusSig.set(statusSnap.status);
        phaseSig.set('connected');
        accountScopeKeySig.set(nextAccountKey);
        verifiedNamesSig.set(statusSnap.verifiedDeviceNames);
        baseContextSig.set(statusSnap.sourceDeviceContext);
        if (accountChanged) {
          snapshotSig.set(EMPTY_SWARM_CATALOG_SNAPSHOT);
        }
      });
      if (devicesOnly && !accountChanged && prevPhase === 'connected') return;
      const nextSnap = await fetchSwarmCatalogSnapshot(
        lane.request,
        statusSnap.status,
        statusSnap.verifiedDeviceNames,
      );
      if (disposed || myEpoch !== refreshEpoch || !lane.current()) return;
      if (shouldAdoptDesktopSnapshot(untracked(snapshotSig), nextSnap, accountChanged)) {
        snapshotSig.set(nextSnap);
      }
      ensureWatchStream(lane, statusSnap.status);
    })();
    activeFlight = work;
    try {
      await work;
    } finally {
      if (activeFlight === work) activeFlight = null;
      if (pendingTrailingRefresh && !disposed && options.alive()) {
        pendingTrailingRefresh = false;
        void refresh();
      }
    }
  }

  const stopRetire = options.hostLane.onRetire(() => {
    resetState();
  });

  const stopLane = options.hostLane.onLane(next => {
    if (!next) {
      resetState();
      return;
    }
    if (!disposed && options.alive()) {
      initialRefreshScopeKey = next.scope ? `${next.scope.hostID}\0${next.scope.lease}` : '';
      void refresh();
    }
  });

  const stopAuthChanged =
    typeof host?.on === 'function'
      ? host.on(DESKTOP_SWARM_AUTH_CHANGED_EVENT, payload => {
          if (disposed || !options.alive()) return;
          const lane = untracked(() => options.hostLane.lane());
          if (!lane?.current()) return;
          const eventHostId =
            payload && typeof payload === 'object' && typeof (payload as { hostID?: unknown }).hostID === 'string'
              ? ((payload as { hostID: string }).hostID).trim()
              : '';
          if (eventHostId && lane.scope?.hostID && eventHostId !== lane.scope.hostID) {
            return;
          }
          void refresh(true);
        })
      : () => {};

  const stopSystemResume =
    typeof host?.on === 'function'
      ? host.on('desktop.system.resume', () => {
          if (disposed || !options.alive()) return;
          const lane = untracked(() => options.hostLane.lane());
          if (!lane?.current()) return;
          void refresh(true);
        })
      : () => {};

  let lastSyncRevision = options.syncRevision ? untracked(options.syncRevision) : 0;
  let lastTriggerValues: readonly unknown[] | null = null;
  let lastWindowFocused: boolean | undefined;
  let lastLifecycleState: string | undefined;
  effect(() => {
    const isAlive = options.alive();
    const lane = options.hostLane.lane();
    const syncRev = options.syncRevision ? options.syncRevision() : 0;
    const focused = options.windowFocused ? Boolean(options.windowFocused()) : undefined;
    const triggerValues = options.refreshTriggers ? [...options.refreshTriggers()] : null;
    const life = typeof lifecycle === 'function' ? lifecycle() : 'active';
    untracked(() => {
      const triggersChanged =
        triggerValues !== null &&
        lastTriggerValues !== null &&
        (triggerValues.length !== lastTriggerValues.length ||
          triggerValues.some((val, idx) => !Object.is(val, lastTriggerValues![idx])));
      if (triggerValues !== null) lastTriggerValues = triggerValues;
      const focusedNow = lastWindowFocused === false && focused === true;
      if (focused !== undefined) lastWindowFocused = focused;
      const resumed = lastLifecycleState !== undefined && lastLifecycleState !== 'active' && life === 'active';
      lastLifecycleState = life;

      if (!isAlive || !lane?.current()) {
        clearPendingPollTimer();
        stopWatchStream();
        return;
      }
      if (hadPendingJoin && !untracked(statusSig).connected) {
        schedulePendingPoll();
      }
      const scopeKey = lane.scope ? `${lane.scope.hostID}\0${lane.scope.lease}` : '__default__';
      if (triggersChanged || focusedNow || resumed) {
        initialRefreshScopeKey = scopeKey;
        void refresh(true);
        return;
      }
      if (syncRev !== lastSyncRevision) {
        lastSyncRevision = syncRev;
        initialRefreshScopeKey = scopeKey;
        if (untracked(statusSig).connected) {
          void refreshCatalogOnly(true);
        } else {
          void refresh();
        }
        return;
      }
      if (initialRefreshScopeKey !== scopeKey) {
        initialRefreshScopeKey = scopeKey;
        if (!activeFlight) void refresh();
      } else if (untracked(statusSig).connected) {
        ensureWatchStream(lane, untracked(statusSig));
      }
    });
  });

  const projection = computed<SwarmDesktopProjection>(() => {
    const phase = phaseSig();
    const snap = snapshotSig();
    if (phase !== 'connected' && phase !== 'authorized_offline') {
      return EMPTY_SWARM_DESKTOP_PROJECTION;
    }
    const statusForProjection = phase === 'connected' ? statusSig() : authorizedStatusSig();
    if (!statusForProjection || !snap.active) {
      return EMPTY_SWARM_DESKTOP_PROJECTION;
    }
    return projectSwarmCatalogForDesktop({
      status: statusForProjection,
      verifiedDeviceNames: verifiedNamesSig(),
      projects: snap.projects,
      sessions: snap.sessions,
      tasks: snap.tasks,
      localProjects: options.localProjects(),
      localSessions: options.localSessions(),
      searchQuery: options.searchQuery?.() ?? '',
      offline: phase === 'authorized_offline',
    });
  });

  const sourceDeviceContext = computed<SessionSourceDisplayContext | undefined>(() => {
    const projCtx = projection().sourceDeviceContext;
    if (projCtx) return projCtx;
    return baseContextSig();
  });

  const resolveLocalSourceDeviceName = (session: Session): string | undefined => {
    const fromCatalog = projection().sourceDeviceNameByLocalSessionId.get(session.id);
    if (fromCatalog) return fromCatalog;
    return readSessionSourceDeviceFields(session).sourceDeviceName;
  };

  async function mutateCatalog(payload: Record<string, unknown>): Promise<boolean> {
    if (disposed) return false;
    const lane = untracked(() => options.hostLane.lane());
    if (!lane?.current() || untracked(phaseSig) !== 'connected') return false;
    try {
      await lane.request('/api/yuri/swarm/catalog/mutate', 'POST', payload);
      if (!disposed && lane.current()) {
        void refreshCatalogOnly(true);
      }
      return true;
    } catch {
      return false;
    }
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    refreshEpoch++;
    pendingTrailingRefresh = false;
    hadAuthorizedSession = false;
    hadPendingJoin = false;
    initialRefreshScopeKey = '';
    clearPendingPollTimer();
    stopWatchStream();
    stopAuthChanged();
    stopSystemResume();
    stopRetire();
    stopLane();
  };

  const resolved = computed(() => phaseSig() !== 'unknown');
  const authenticated = computed(() => {
    const p = phaseSig();
    return p === 'connected' || p === 'authorized_offline';
  });
  const offline = computed(() => phaseSig() === 'authorized_offline');
  const allowLegacyPairing = computed(() => phaseSig() === 'unconfigured');

  cleanup(dispose);

  return {
    status: statusSig,
    phase: phaseSig,
    resolved,
    authenticated,
    offline,
    allowLegacyPairing,
    accountScopeKey: accountScopeKeySig,
    verifiedDeviceNames: verifiedNamesSig,
    sourceDeviceContext,
    snapshot: snapshotSig,
    projection,
    resolveLocalSourceDeviceName,
    mutateCatalog,
    refresh,
    refreshDevices: () => refresh(false, true),
    dispose,
  };
}
