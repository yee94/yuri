import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScopeLane, ScopeLaneController } from './kit/scope';
import type { RuntimeEvent, Row } from './model';
import type { RuntimeScope } from './runtime-scope';
import type { SwarmRoutesChangeEvent } from './swarm-bridge';
import type {
  SwarmOpenStreamHandle,
  SwarmRouterTransport,
  SwarmServiceRequest,
  SwarmServiceResponse,
  SwarmStreamCallbacks,
} from './swarm-service-router';
import { SwarmError, type SwarmIdentity, type SwarmNetworkEnvironment, type SwarmRoute, type SwarmStatus } from './swarm-types';
import { LOCAL_SOURCE_INSTANCE, type Task } from './task-center-core';

const { mockEnv } = vi.hoisted(() => {
  const hostListeners = new Map<string, Set<(payload: unknown) => void>>();
  const runtimeEventListeners = new Set<(event: RuntimeEvent, payload: Row) => void>();
  let currentObserver: (() => void) | null = null;
  let activeCleanups: Array<() => void> | null = null;
  const rootCleanups: Array<() => void> = [];

  const signal = <T,>(initial: T) => {
    let value = initial;
    const subs = new Set<() => void>();
    const read = () => {
      if (currentObserver) subs.add(currentObserver);
      return value;
    };
    read.set = (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const fn of [...subs]) fn();
    };
    read.update = (fn: (prev: T) => T) => read.set(fn(value));
    return read;
  };

  const computed = <T,>(fn: () => T) => () => fn();

  const untracked = <T,>(fn: () => T) => {
    const prev = currentObserver;
    currentObserver = null;
    try {
      return fn();
    } finally {
      currentObserver = prev;
    }
  };

  const effect = (fn: () => void) => {
    const localCleanups: Array<() => void> = [];
    let disposed = false;
    const run = () => {
      if (disposed) return;
      while (localCleanups.length) localCleanups.pop()?.();
      const prevObs = currentObserver;
      const prevCl = activeCleanups;
      currentObserver = run;
      activeCleanups = localCleanups;
      try {
        fn();
      } finally {
        currentObserver = prevObs;
        activeCleanups = prevCl;
      }
    };
    const disposeEffect = () => {
      disposed = true;
      while (localCleanups.length) localCleanups.pop()?.();
    };
    (activeCleanups ?? rootCleanups).push(disposeEffect);
    run();
  };

  const cleanup = (fn: () => void) => {
    (activeCleanups ?? rootCleanups).push(fn);
  };

  const lifecycleSig = signal<'active' | 'background'>('active');
  const runtimeScopeSig = signal<RuntimeScope | null>({ hostID: 'host-1', lease: 'lease-1' });
  const connectionSig = signal<{
    id: string;
    label: string;
    url: string;
    lastUsedAt: number;
    transport?: 'direct' | 'relay' | 'ssh';
    sshHostId?: string;
  } | null>({
    id: 'local',
    label: 'Local Yuri',
    url: 'http://127.0.0.1:3456',
    lastUsedAt: 1,
    transport: 'direct',
  });
  const swarmStatusSig = signal<SwarmStatus>({
    available: false,
    connected: false,
    accountState: 'unconfigured',
    devices: [],
    reason: 'unconfigured',
    vpnFree: true,
  });

  const platformState = { desktop: true, os: 'macos' };
  const hostParamsState = { desktop: true };

  return {
    mockEnv: {
      hostListeners,
      runtimeEventListeners,
      rootCleanups,
      signal,
      computed,
      untracked,
      effect,
      cleanup,
      lifecycleSig,
      runtimeScopeSig,
      connectionSig,
      swarmStatusSig,
      platformState,
      hostParamsState,
      nativeTransport: null as {
        transport: SwarmRouterTransport;
        startWatch: (service: string, major?: number) => Promise<void>;
        hasWatched?: (service: string) => boolean;
        subscribeRoutes?: (listener: (event: SwarmRoutesChangeEvent) => void) => () => void;
      } | null,
      emitHostEvent(name: string, payload: unknown) {
        for (const fn of [...(hostListeners.get(name) ?? [])]) fn(payload);
      },
      emitRuntimeEvent(event: RuntimeEvent, payload: Row) {
        for (const fn of [...runtimeEventListeners]) fn(event, payload);
      },
      runRootCleanups() {
        while (rootCleanups.length) rootCleanups.pop()?.();
      },
    },
  };
});

vi.mock('nsh', () => ({
  batch: (fn: () => void) => fn(),
  cleanup: mockEnv.cleanup,
  computed: mockEnv.computed,
  effect: mockEnv.effect,
  signal: mockEnv.signal,
  untracked: mockEnv.untracked,
  lifecycle: mockEnv.lifecycleSig,
  platform: mockEnv.platformState,
  host: {
    available: () => true,
    params: mockEnv.hostParamsState,
    on: (name: string, cb: (payload: unknown) => void) => {
      let set = mockEnv.hostListeners.get(name);
      if (!set) mockEnv.hostListeners.set(name, (set = new Set()));
      set.add(cb);
      return () => set?.delete(cb);
    },
  },
}));

vi.mock('./state', () => ({
  app: {
    runtimeScope: mockEnv.runtimeScopeSig,
    online: () => true,
    connection: mockEnv.connectionSig,
  },
  epoch: () => 1,
  swarmStatus: mockEnv.swarmStatusSig,
  getNativeSwarmTransport: () => mockEnv.nativeTransport,
  getSwarmServiceRouter: () => null,
  resolveActiveHostRuntime: () => null,
  hasActiveHostRuntime: () => false,
  subscribeRuntimeEvents: (fn: (event: RuntimeEvent, payload: Row) => void) => {
    mockEnv.runtimeEventListeners.add(fn);
    return () => mockEnv.runtimeEventListeners.delete(fn);
  },
}));

vi.mock('./task-center-local', () => ({
  createLocalTasks: () => ({
    tasks: () => [],
    command: async () => false,
  }),
}));

import { createTaskCenterHost } from './task-center-host';

const mobileIdentity: SwarmIdentity = {
  issuerId: 'iss-1',
  accountId: 'acc-1',
  networkId: 'net-1',
  appId: 'yuri',
  deviceId: 'dev-phone',
  instanceId: 'inst-phone',
};

const onlineEnv: SwarmNetworkEnvironment = {
  online: true,
  transportType: 'wifi',
  lanAllowed: true,
  relayAllowed: true,
  offlineDirectAllowed: false,
  externalVpnActive: false,
};

function makeFakeLane(
  initialScope: RuntimeScope | null,
  requestImpl: (path: string, method?: string, body?: unknown) => Promise<unknown>,
) {
  let activeScope = initialScope;
  let generation = 1;
  const retireListeners = new Set<(prev: ScopeLane | null) => void>();
  const laneListeners = new Set<(next: ScopeLane | null) => void>();

  const buildLane = (): ScopeLane | null => {
    if (!activeScope) return null;
    const captured = activeScope;
    const capturedGen = generation;
    return {
      scope: captured,
      generation: capturedGen,
      signal: new AbortController().signal,
      current: () =>
        activeScope?.hostID === captured.hostID &&
        activeScope?.lease === captured.lease &&
        generation === capturedGen,
      request: (path, method, body) => requestImpl(path, method, body),
      transaction: async () => ({}),
    };
  };

  const laneSig = mockEnv.signal<ScopeLane | null>(buildLane());

  const controller: ScopeLaneController = {
    lane: laneSig,
    current: () => laneSig()?.current() === true,
    displayCurrent: () => true,
    active: () => laneSig() !== null,
    identityKey: 'test-lane',
    capture: () => {
      const l = laneSig();
      if (!l) throw new Error('stale');
      return l;
    },
    onRetire: fn => {
      retireListeners.add(fn);
      return () => retireListeners.delete(fn);
    },
    onLane: fn => {
      laneListeners.add(fn);
      return () => laneListeners.delete(fn);
    },
  };

  return {
    controller,
    setScope(next: RuntimeScope | null) {
      const prev = laneSig();
      activeScope = next;
      generation++;
      const built = buildLane();
      laneSig.set(built);
      if (prev) for (const fn of retireListeners) fn(prev);
      for (const fn of laneListeners) fn(built);
    },
  };
}

function makeCatalogRoute(
  instanceId: string,
  mirrorReady = true,
  deviceId = 'dev-mac',
  pathKind: 'lan' | 'relay' = 'lan',
): SwarmRoute {
  return {
    offer: {
      id: `offer-${instanceId}-${pathKind}`,
      service: 'catalog',
      instanceId,
      deviceId,
      revision: '1',
      major: 1,
      expiresAt: Date.now() + 60_000,
      metadata: { mirrorReady },
    },
    path: pathKind,
    endpoint: pathKind === 'lan' ? '127.0.0.1:9000' : 'https://relay.invalid',
    observedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
}

async function flushMicrotasks(rounds = 12) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe('createTaskCenterHost (desktop)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockEnv.platformState.desktop = true;
    mockEnv.hostParamsState.desktop = true;
    mockEnv.lifecycleSig.set('active');
    mockEnv.runtimeScopeSig.set({ hostID: 'host-1', lease: 'lease-1' });
    mockEnv.connectionSig.set({
      id: 'local',
      label: 'Local Yuri',
      url: 'http://127.0.0.1:3456',
      lastUsedAt: 1,
      transport: 'direct',
    });
    mockEnv.hostListeners.clear();
    mockEnv.runtimeEventListeners.clear();
    mockEnv.nativeTransport = null;
  });

  afterEach(() => {
    mockEnv.runRootCleanups();
    vi.useRealTimers();
  });

  it('merges local + GW tasks, deduplicates GW echo of local task, sanitizes /local push, and avoids duplicate pushes', async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    const gwTasks: Task[] = [
      {
        id: 'client-update:1.2.0',
        sourceInstance: 'gw-self',
        deviceName: 'Mac mini',
        kind: 'client-update',
        state: 'running',
        updatedAt: 100,
        revision: 1,
        actions: [],
        progress: { completed: 20, total: 100, unit: 'percent' },
      },
      {
        id: 'mem-1',
        sourceInstance: 'gw-self',
        deviceName: 'Mac mini',
        kind: 'memory',
        state: 'running',
        updatedAt: 200,
        revision: 2,
        actions: [],
        phase: 'model_dispatched',
      },
    ];

    const lane = makeFakeLane({ hostID: 'host-1', lease: 'lease-1' }, async (path, method = 'GET', body) => {
      calls.push({ path, method, body });
      if (path === '/api/yuri/swarm/tasks' && method === 'GET') {
        return { tasks: gwTasks, partial: false };
      }
      if (path === '/api/yuri/swarm/tasks/local' && method === 'POST') {
        return { ok: true };
      }
      return {};
    });

    const localSig = mockEnv.signal<readonly Task[]>([
      {
        id: 'client-update:1.2.0',
        sourceInstance: LOCAL_SOURCE_INSTANCE,
        deviceName: 'Sensitive Local Name',
        kind: 'client-update',
        state: 'running',
        updatedAt: 150,
        revision: 2,
        actions: [],
        phase: 'downloading',
        progress: { completed: 64, total: 100, unit: 'percent' },
        detail: {
          sessionTitle: 'Secret Title Must Not Be Sent',
          sid: 'secret-sid',
        },
      },
    ]);

    const swarmCatalog = {
      status: () => ({
        available: true,
        connected: true,
        self: { ...mobileIdentity, deviceId: 'dev-self', instanceId: 'gw-self' },
        devices: [{ deviceId: 'dev-self', name: 'Mac mini', online: true, services: [] }],
        vpnFree: true,
      }),
      phase: () => 'connected' as const,
      accountScopeKey: () => 'acc-1',
      verifiedDeviceNames: () => new Map([['dev-self', 'Mac mini']]),
    };

    const hostCtrl = createTaskCenterHost({
      desktop: true,
      hostLane: lane.controller,
      swarmCatalog,
      createLocalTasks: () => ({ tasks: localSig, command: async () => true }),
      debounceMs: 50,
      localPushDebounceMs: 50,
      transientDelayMs: 0,
    });

    await flushMicrotasks();
    // Should have fetched GW tasks once
    expect(calls.filter(c => c.path === '/api/yuri/swarm/tasks')).toHaveLength(1);
    // Deduped GW echo of client-update:1.2.0; local authoritative row retained with verified deviceName
    expect(hostCtrl.tasks().map(t => `${t.sourceInstance}:${t.id}`)).toEqual([
      'local:client-update:1.2.0',
      'gw-self:mem-1',
    ]);
    expect(hostCtrl.tasks()[0]?.progress?.completed).toBe(64);
    expect(hostCtrl.tasks()[0]?.deviceName).toBe('Sensitive Local Name');

    // Wait for debounced /local push
    await vi.advanceTimersByTimeAsync(60);
    const localPushes = calls.filter(c => c.path === '/api/yuri/swarm/tasks/local');
    expect(localPushes).toHaveLength(1);
    const pushedBody = localPushes[0]?.body as { tasks: Task[] };
    expect(pushedBody.tasks).toHaveLength(1);
    expect(JSON.stringify(pushedBody)).not.toContain('Secret Title');
    expect(JSON.stringify(pushedBody)).not.toContain('secret-sid');
    expect(JSON.stringify(pushedBody)).not.toContain('Sensitive Local Name');

    // Tick updatedAt only without semantic change -> must NOT re-push /local!
    localSig.set([
      {
        ...localSig()[0]!,
        updatedAt: 999,
      },
    ]);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls.filter(c => c.path === '/api/yuri/swarm/tasks/local')).toHaveLength(1);

    // Advance progress + revision -> pushes once more
    localSig.set([
      {
        ...localSig()[0]!,
        revision: 3,
        progress: { completed: 80, total: 100, unit: 'percent' },
      },
    ]);
    await vi.advanceTimersByTimeAsync(60);
    expect(calls.filter(c => c.path === '/api/yuri/swarm/tasks/local')).toHaveLength(2);
  });

  it('refreshes on yuri:tasks-changed for matching scope only, deduplicates commands, and isolates host lane switches', async () => {
    let getCount = 0;
    const commandCalls: Array<{ body: unknown }> = [];
    let releaseCommand: (() => void) | null = null;
    const localCommand = vi.fn(async () => true);

    const lane = makeFakeLane({ hostID: 'host-1', lease: 'lease-1' }, async (path, method = 'GET', body) => {
      if (path === '/api/yuri/swarm/tasks' && method === 'GET') {
        getCount++;
        return {
          partial: false,
          tasks: [
            {
              id: 'batch-1',
              sourceInstance: 'gw-remote',
              deviceName: 'MacBook',
              kind: 'memory-backfill',
              state: getCount >= 2 ? 'paused' : 'running',
              updatedAt: 1000 + getCount,
              revision: getCount,
              actions: getCount >= 2 ? ['resume', 'cancel'] : ['pause', 'cancel'],
            },
          ],
        };
      }
      if (path === '/api/yuri/swarm/tasks/command' && method === 'POST') {
        commandCalls.push({ body });
        await new Promise<void>(resolve => { releaseCommand = resolve; });
        return { accepted: true };
      }
      return {};
    });

    const localTask: Task = {
      id: 'client-update:2.0',
      sourceInstance: LOCAL_SOURCE_INSTANCE,
      kind: 'client-update',
      state: 'failed',
      updatedAt: 900,
      revision: 1,
      actions: ['retry'],
    };

    let seq = 0;
    const hostCtrl = createTaskCenterHost({
      desktop: true,
      hostLane: lane.controller,
      createLocalTasks: () => ({ tasks: () => [localTask], command: localCommand }),
      debounceMs: 40,
      localPushDebounceMs: 40,
      transientDelayMs: 0,
      createCommandId: () => `cmd-${++seq}`,
    });

    await flushMicrotasks();
    expect(getCount).toBe(1);

    // Event from another lease must be ignored
    mockEnv.emitRuntimeEvent(
      { key: 'global', type: 'yuri:tasks-changed', directory: '', body: {} },
      { expectedHost: { hostID: 'host-1', lease: 'other-lease' } },
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(getCount).toBe(1);

    // Matching yuri:tasks-changed debounces into one GET
    mockEnv.emitRuntimeEvent(
      { key: 'global', type: 'yuri:session-index-changed', directory: '', body: {} },
      { expectedHost: { hostID: 'host-1', lease: 'lease-1' } },
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(getCount).toBe(1);
    mockEnv.emitRuntimeEvent(
      { key: 'global', type: 'yuri:tasks-changed', directory: '', body: {} },
      { expectedHost: { hostID: 'host-1', lease: 'lease-1' } },
    );
    mockEnv.emitRuntimeEvent(
      { key: 'global', type: 'yuri:tasks-changed', directory: '', body: {} },
      { expectedHost: { hostID: 'host-1', lease: 'lease-1' } },
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(getCount).toBe(2);

    // Dispatch local command -> routes directly to localTasks.command, not GW
    hostCtrl.command(localTask, 'retry');
    await flushMicrotasks();
    expect(localCommand).toHaveBeenCalledTimes(1);
    expect(commandCalls).toHaveLength(0);

    // Dispatch remote command twice while in-flight -> deduplicated to 1 POST
    const remoteTask = hostCtrl.tasks().find(t => t.id === 'batch-1')!;
    hostCtrl.command(remoteTask, 'resume');
    hostCtrl.command(remoteTask, 'resume');
    await flushMicrotasks();
    expect(commandCalls).toHaveLength(1);
    expect(commandCalls[0]?.body).toEqual({
      id: 'batch-1',
      sourceInstance: 'gw-remote',
      revision: 2,
      action: 'resume',
      commandId: 'cmd-1',
    });

    releaseCommand?.();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    expect(getCount).toBe(3);

    // A signed-out Host still owns installation retries through its authenticated Gateway.
    hostCtrl.command({ ...localTask, id: 'host-update:2.0', kind: 'host-update' }, 'retry');
    await flushMicrotasks();
    expect(localCommand).toHaveBeenCalledTimes(1);
    expect(commandCalls[1]?.body).toMatchObject({ id: 'host-update:2.0', sourceInstance: 'local', action: 'retry' });
    releaseCommand?.();
    await flushMicrotasks();

    // Switch host lane -> clears old remote tasks immediately while keeping local tasks available
    lane.setScope(null);
    expect(hostCtrl.tasks().map(t => t.id)).toEqual(['client-update:2.0']);
  });

  it('keeps local tasks available when GW is unreachable and marks unfinished remote tasks unknown while preserving terminal ones', async () => {
    let failGet = false;
    const lane = makeFakeLane({ hostID: 'host-1', lease: 'lease-1' }, async (path, method = 'GET') => {
      if (path === '/api/yuri/swarm/tasks' && method === 'GET') {
        if (failGet) throw new Error('network_down');
        return {
          partial: false,
          tasks: [
            { id: 'r-run', sourceInstance: 'gw-2', kind: 'swarm-sync', state: 'running', updatedAt: 100, revision: 1, actions: ['cancel'] },
            { id: 'r-done', sourceInstance: 'gw-2', kind: 'memory', state: 'completed', updatedAt: 90, revision: 1, actions: [] },
          ],
        };
      }
      return {};
    });

    const localTask: Task = {
      id: 'voice-download:whisper-base-int8',
      sourceInstance: LOCAL_SOURCE_INSTANCE,
      kind: 'voice-download',
      state: 'running',
      updatedAt: 200,
      revision: 1,
      actions: [],
      progress: { completed: 30, total: 100, unit: 'percent' },
    };

    const hostCtrl = createTaskCenterHost({
      desktop: true,
      hostLane: lane.controller,
      createLocalTasks: () => ({ tasks: () => [localTask], command: async () => false }),
      transientDelayMs: 0,
    });

    await flushMicrotasks();
    expect(hostCtrl.tasks().map(t => `${t.id}:${t.state}`)).toEqual([
      'voice-download:whisper-base-int8:running',
      'r-run:running',
      'r-done:completed',
    ]);

    // Transient GW outage -> local stays running, remote unfinished becomes unknown with empty actions, terminal stays completed
    failGet = true;
    hostCtrl.refresh();
    await flushMicrotasks();
    const after = hostCtrl.tasks();
    expect(after.find(t => t.id === 'voice-download:whisper-base-int8')?.state).toBe('running');
    expect(after.find(t => t.id === 'r-run')).toMatchObject({ state: 'unknown', actions: [] });
    expect(after.find(t => t.id === 'r-done')?.state).toBe('completed');
  });

  it('cleans up all listeners and timers on owner disposal', async () => {
    const lane = makeFakeLane({ hostID: 'host-1', lease: 'lease-1' }, async () => ({ tasks: [], partial: false }));
    createTaskCenterHost({
      desktop: true,
      hostLane: lane.controller,
      createLocalTasks: () => ({ tasks: () => [], command: async () => false }),
    });
    await flushMicrotasks();
    expect(mockEnv.runtimeEventListeners.size).toBeGreaterThan(0);

    mockEnv.runRootCleanups();
    expect(mockEnv.runtimeEventListeners.size).toBe(0);
    expect(mockEnv.hostListeners.get('desktop.swarm.authChanged')?.size ?? 0).toBe(0);
    expect(mockEnv.hostListeners.get('desktop.system.resume')?.size ?? 0).toBe(0);
  });

  it('delays surfacing short incremental tasks while closed, reveals immediately on setOpen(true), and handles /local clear & 403 backoff', async () => {
    const localPushes: Array<{ scope: string; count: number }> = [];
    let currentScopeId = 'host-1';
    let rejectLocal403 = false;

    const lane = makeFakeLane({ hostID: 'host-1', lease: 'lease-1' }, async (path, method = 'GET', body) => {
      if (path === '/api/yuri/swarm/tasks' && method === 'GET') {
        return {
          partial: false,
          tasks: [
            { id: 'sync-brief', sourceInstance: 'gw-1', kind: 'swarm-sync', state: 'running', updatedAt: 100, revision: 1, actions: [] },
          ],
        };
      }
      if (path === '/api/yuri/swarm/tasks/local' && method === 'POST') {
        if (rejectLocal403) throw Object.assign(new Error('HTTP 403: forbidden'), { status: 403 });
        localPushes.push({ scope: currentScopeId, count: ((body as { tasks: Task[] }).tasks ?? []).length });
        return { ok: true };
      }
      return {};
    });

    const localSig = mockEnv.signal<readonly Task[]>([
      { id: 'client-update:3.0', sourceInstance: LOCAL_SOURCE_INSTANCE, kind: 'client-update', state: 'running', updatedAt: 100, revision: 1, actions: [] },
    ]);

    const hostCtrl = createTaskCenterHost({
      desktop: true,
      hostLane: lane.controller,
      createLocalTasks: () => ({ tasks: localSig, command: async () => false }),
      localPushDebounceMs: 30,
      transientDelayMs: 500,
    });

    await flushMicrotasks();
    // client-update surfaces immediately; short swarm-sync is hidden until transientDelayMs or open
    expect(hostCtrl.tasks().map(t => t.id)).toEqual(['client-update:3.0']);

    // Opening reveals transient task immediately
    hostCtrl.setOpen(true);
    expect(hostCtrl.tasks().map(t => t.id)).toEqual(['client-update:3.0', 'sync-brief']);
    hostCtrl.setOpen(false);

    // After transientDelayMs elapses, swarm-sync remains visible even when closed
    await vi.advanceTimersByTimeAsync(520);
    expect(hostCtrl.tasks().map(t => t.id)).toEqual(['client-update:3.0', 'sync-brief']);

    // Local push sent non-empty once, then clearing local tasks sends one empty [] push to clear GW
    expect(localPushes).toEqual([{ scope: 'host-1', count: 1 }]);
    localSig.set([]);
    await vi.advanceTimersByTimeAsync(50);
    expect(localPushes).toEqual([
      { scope: 'host-1', count: 1 },
      { scope: 'host-1', count: 0 },
    ]);

    // Switching to a remote host that returns 403 on /local suppresses repeated pushes for that scope
    rejectLocal403 = true;
    currentScopeId = 'host-remote';
    localSig.set([
      { id: 'client-update:3.1', sourceInstance: LOCAL_SOURCE_INSTANCE, kind: 'client-update', state: 'running', updatedAt: 200, revision: 2, actions: [] },
    ]);
    lane.setScope({ hostID: 'host-remote', lease: 'lease-2' });
    await vi.advanceTimersByTimeAsync(60);
    const pushesBefore = localPushes.length;
    localSig.set([
      { id: 'client-update:3.1', sourceInstance: LOCAL_SOURCE_INSTANCE, kind: 'client-update', state: 'running', updatedAt: 210, revision: 3, actions: [] },
    ]);
    await vi.advanceTimersByTimeAsync(60);
    expect(localPushes.length).toBe(pushesBefore);
  });

  it('purges remote tasks on desktop 403 and authChanged without losing local tasks', async () => {
    let denied = false;
    const lane = makeFakeLane({ hostID: 'host-1', lease: 'lease-1' }, async (path, method = 'GET') => {
      if (path === '/api/yuri/swarm/tasks' && method === 'GET') {
        if (denied) throw Object.assign(new Error('HTTP 403: forbidden'), { status: 403 });
        return {
          partial: false,
          tasks: [
            { id: 'r-1', sourceInstance: 'gw-2', kind: 'memory', state: 'completed', updatedAt: 100, revision: 1, actions: [] },
          ],
        };
      }
      return {};
    });

    const localTask: Task = {
      id: 'client-update:local',
      sourceInstance: LOCAL_SOURCE_INSTANCE,
      kind: 'client-update',
      state: 'running',
      updatedAt: 200,
      revision: 1,
      actions: [],
    };

    const hostCtrl = createTaskCenterHost({
      desktop: true,
      hostLane: lane.controller,
      createLocalTasks: () => ({ tasks: () => [localTask], command: async () => false }),
      transientDelayMs: 0,
    });

    await flushMicrotasks();
    expect(hostCtrl.tasks().map(t => t.id)).toEqual(['client-update:local', 'r-1']);

    denied = true;
    hostCtrl.refresh();
    await flushMicrotasks();
    expect(hostCtrl.tasks().map(t => t.id)).toEqual(['client-update:local']);
  });

  it('blocks pushing local client-update and host-update to SSH or relay windows even when SSH uses loopback URL', async () => {
    const localPushes: Array<{ connectionId: string; tasks: Task[] }> = [];
    const lane = makeFakeLane({ hostID: 'ssh:dev-box', lease: 'remote-lease' }, async (path, method = 'GET', body) => {
      if (path === '/api/yuri/swarm/tasks' && method === 'GET') {
        return { partial: false, tasks: [] };
      }
      if (path === '/api/yuri/swarm/tasks/local' && method === 'POST') {
        localPushes.push({
          connectionId: mockEnv.connectionSig()?.id ?? 'none',
          tasks: (body as { tasks: Task[] }).tasks,
        });
        return { accepted: true };
      }
      return {};
    });

    // SSH tunnel uses 127.0.0.1 loopback URL — must still be recognized as remote!
    mockEnv.connectionSig.set({
      id: 'ssh:dev-box',
      label: 'Linux Dev',
      url: 'http://127.0.0.1:43456',
      lastUsedAt: 2,
      transport: 'ssh',
      sshHostId: 'dev-box',
    });

    const localSig = mockEnv.signal<readonly Task[]>([
      {
        id: 'client-update:2.0.0',
        sourceInstance: LOCAL_SOURCE_INSTANCE,
        kind: 'client-update',
        state: 'running',
        updatedAt: 100,
        revision: 1,
        actions: [],
        progress: { completed: 40, total: 100, unit: 'percent' },
      },
      {
        id: 'host-update:2.0.0',
        sourceInstance: LOCAL_SOURCE_INSTANCE,
        kind: 'host-update',
        state: 'running',
        updatedAt: 100,
        revision: 1,
        actions: [],
        progress: { completed: 15, total: 100, unit: 'percent' },
      },
    ]);

    createTaskCenterHost({
      desktop: true,
      hostLane: lane.controller,
      createLocalTasks: () => ({ tasks: localSig, command: async () => false }),
      localPushDebounceMs: 30,
      transientDelayMs: 0,
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(localPushes).toEqual([]);

    // Relay window must also never push local client/host updates
    mockEnv.connectionSig.set({
      id: 'relay-1',
      label: 'Home Mac',
      url: 'https://relay.invalid',
      lastUsedAt: 3,
      transport: 'relay',
    });
    lane.setScope({ hostID: 'relay-1', lease: 'relay-lease' });
    await vi.advanceTimersByTimeAsync(100);
    expect(localPushes).toEqual([]);

    // Voice download belonging to the remote SSH runtime is still allowed while client/host updates stay excluded
    mockEnv.connectionSig.set({
      id: 'ssh:dev-box',
      label: 'Linux Dev',
      url: 'http://127.0.0.1:43456',
      lastUsedAt: 4,
      transport: 'ssh',
      sshHostId: 'dev-box',
    });
    lane.setScope({ hostID: 'ssh:dev-box', lease: 'remote-lease-2' });
    localSig.set([
      ...localSig(),
      {
        id: 'voice-download:whisper-base-int8',
        sourceInstance: LOCAL_SOURCE_INSTANCE,
        kind: 'voice-download',
        state: 'running',
        updatedAt: 150,
        revision: 2,
        actions: [],
        detail: { modelID: 'whisper-base-int8' },
      },
    ]);
    await vi.advanceTimersByTimeAsync(100);
    expect(localPushes).toHaveLength(1);
    expect(localPushes[0]?.tasks.map(t => t.kind)).toEqual(['voice-download']);

    // Switching back to the local desktop runtime pushes permitted local updates normally
    mockEnv.connectionSig.set({
      id: 'local',
      label: 'Local Yuri',
      url: 'http://127.0.0.1:3456',
      lastUsedAt: 5,
      transport: 'direct',
    });
    lane.setScope({ hostID: 'local', lease: 'local-lease' });
    await vi.advanceTimersByTimeAsync(100);
    expect(localPushes).toHaveLength(2);
    expect(localPushes[1]?.tasks.map(t => t.kind).sort()).toEqual(['client-update', 'voice-download']);
  });
});

describe('createTaskCenterHost (mobile Tandem catalog /tasks & /tasks/command)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockEnv.platformState.desktop = false;
    mockEnv.hostParamsState.desktop = false;
    mockEnv.lifecycleSig.set('active');
    mockEnv.hostListeners.clear();
    mockEnv.runtimeEventListeners.clear();
    mockEnv.swarmStatusSig.set({
      available: true,
      connected: true,
      accountState: 'active',
      self: mobileIdentity,
      devices: [
        { deviceId: 'dev-mac', name: 'MacBook', online: true, mirrorReady: true, services: ['catalog', 'knowledge'] },
      ],
      vpnFree: true,
    });
  });

  afterEach(() => {
    mockEnv.runRootCleanups();
    vi.useRealTimers();
  });

  it('uses mirrorReady catalog routes for GET /tasks and POST /tasks/command, refreshes on watch events, and purges on revocation', async () => {
    const requests: Array<{ routeId: string; req: SwarmServiceRequest }> = [];
    const routeListeners = new Set<(event: SwarmRoutesChangeEvent) => void>();
    let activeStreamCallbacks: SwarmStreamCallbacks | null = null;
    let streamClosedCount = 0;

    const routes: SwarmRoute[] = [
      makeCatalogRoute('inst-unready', false, 'dev-unready'),
      makeCatalogRoute('inst-ready', true, 'dev-mac'),
    ];

    let fetchCount = 0;
    const transport: SwarmRouterTransport = {
      now: () => Date.now(),
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'catalog' ? routes : []),
      async request<T>(route: SwarmRoute, req: SwarmServiceRequest): Promise<SwarmServiceResponse<T>> {
        requests.push({ routeId: route.offer.instanceId, req });
        if ((req.path === '/tasks' || req.path === '/tasks?local=1') && req.method === 'GET') {
          fetchCount++;
          return {
            status: 200,
            headers: {},
            body: {
              partial: false,
              tasks: [
                {
                  id: 'bf-1',
                  sourceInstance: 'inst-ready',
                  deviceName: 'MacBook',
                  kind: 'memory-backfill',
                  state: fetchCount >= 2 ? 'paused' : 'running',
                  updatedAt: 5000 + fetchCount,
                  revision: fetchCount,
                  actions: fetchCount >= 2 ? ['resume', 'cancel'] : ['pause', 'cancel'],
                  progress: { completed: 10, total: 50, unit: 'sessions' },
                },
              ],
            } as T,
          };
        }
        if (req.path === '/tasks/command' && req.method === 'POST') {
          return { status: 200, headers: {}, body: { accepted: true } as T };
        }
        return { status: 404, headers: {}, body: {} as T };
      },
      openStream(_route, _req, callbacks): SwarmOpenStreamHandle {
        activeStreamCallbacks = callbacks;
        callbacks.onReady(routes[1]!);
        return {
          close() {
            streamClosedCount++;
            activeStreamCallbacks = null;
          },
        };
      },
      verifyAuthority: async () => ({ valid: true }),
    };

    mockEnv.nativeTransport = {
      transport,
      startWatch: async () => {},
      hasWatched: () => true,
      subscribeRoutes: fn => {
        routeListeners.add(fn);
        return () => routeListeners.delete(fn);
      },
    };

    const localTask: Task = {
      id: 'client-update:mobile-1',
      sourceInstance: LOCAL_SOURCE_INSTANCE,
      kind: 'client-update',
      state: 'running',
      updatedAt: 4000,
      revision: 1,
      actions: [],
      progress: { completed: 50, total: 100, unit: 'percent' },
    };

    const hostCtrl = createTaskCenterHost({
      desktop: false,
      createLocalTasks: () => ({ tasks: () => [localTask], command: async () => false }),
      debounceMs: 40,
      transientDelayMs: 0,
      createCommandId: () => 'mob-cmd-1',
    });

    await flushMicrotasks();
    // Only mirrorReady route selected, unready mirror skipped
    expect(requests.filter(r => r.req.path === '/tasks').map(r => r.routeId)).toEqual(['inst-ready']);
    expect(hostCtrl.tasks().map(t => t.id)).toEqual(['client-update:mobile-1', 'bf-1']);

    // Open panel -> subscribes watch stream; yuri:tasks-changed triggers debounced refresh
    hostCtrl.setOpen(true);
    await flushMicrotasks();
    expect(activeStreamCallbacks).not.toBeNull();
    activeStreamCallbacks!.onEvent({ type: 'yuri:tasks-changed', data: { revision: 2 } });
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchCount).toBeGreaterThanOrEqual(2);

    // Send command through catalog /tasks/command
    const remote = hostCtrl.tasks().find(t => t.id === 'bf-1')!;
    hostCtrl.command(remote, 'resume');
    await flushMicrotasks();
    const cmdReq = requests.find(r => r.req.path === '/tasks/command');
    expect(cmdReq?.routeId).toBe('inst-ready');
    expect(cmdReq?.req.service).toBe('catalog');
    expect(cmdReq?.req.body).toEqual({
      id: 'bf-1',
      sourceInstance: 'inst-ready',
      revision: remote.revision,
      action: 'resume',
      commandId: 'mob-cmd-1',
    });

    // Revocation -> immediately purges remote tasks and closes watch stream, local task remains
    mockEnv.swarmStatusSig.set({
      available: true,
      connected: false,
      accountState: 'revoked',
      devices: [],
      reason: 'revoked',
      vpnFree: true,
    });
    await flushMicrotasks();
    expect(hostCtrl.tasks().map(t => t.id)).toEqual(['client-update:mobile-1']);
    expect(streamClosedCount).toBeGreaterThanOrEqual(1);
  });

  it('does not blindly retry POST /tasks/command across nodes after HTTP 503', async () => {
    const commandRouteCalls: string[] = [];
    const routes: SwarmRoute[] = [
      makeCatalogRoute('inst-1', true, 'dev-1'),
      makeCatalogRoute('inst-2', true, 'dev-2'),
    ];
    const transport: SwarmRouterTransport = {
      now: () => Date.now(),
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'catalog' ? routes : []),
      async request<T>(route: SwarmRoute, req: SwarmServiceRequest): Promise<SwarmServiceResponse<T>> {
        if (req.path === '/tasks') {
          return {
            status: 200,
            headers: {},
            body: {
              partial: false,
              tasks: [
                { id: 'bf-2', sourceInstance: 'inst-1', kind: 'memory-backfill', state: 'running', updatedAt: 100, revision: 1, actions: ['pause'] },
              ],
            } as T,
          };
        }
        if (req.path === '/tasks/command') {
          commandRouteCalls.push(route.offer.instanceId);
          return { status: 503, headers: {}, body: { error: 'unavailable' } as T };
        }
        return { status: 404, headers: {}, body: {} as T };
      },
      openStream: () => ({ close() {} }),
      verifyAuthority: async () => ({ valid: true }),
    };

    mockEnv.nativeTransport = { transport, startWatch: async () => {}, hasWatched: () => true };
    const hostCtrl = createTaskCenterHost({
      desktop: false,
      createLocalTasks: () => ({ tasks: () => [], command: async () => false }),
      transientDelayMs: 0,
    });

    await flushMicrotasks();
    hostCtrl.command(hostCtrl.tasks()[0]!, 'pause');
    await flushMicrotasks();
    expect(commandRouteCalls).toEqual(['inst-1']);
  });

  it('fails over POST /tasks/command across paths of the SAME sourceInstance only, never across instances, degrades offline, refreshes on foreground resume, and isolates account switch', async () => {
    const routes: SwarmRoute[] = [
      makeCatalogRoute('inst-1', true, 'dev-1', 'lan'),
      makeCatalogRoute('inst-1', true, 'dev-1', 'relay'),
      makeCatalogRoute('inst-2', true, 'dev-2', 'lan'),
    ];
    let getCalls = 0;
    const cmdAttempts: Array<{ instanceId: string; path: string }> = [];
    let closedStreams = 0;

    const transport: SwarmRouterTransport = {
      now: () => Date.now(),
      identity: () => mockEnv.swarmStatusSig().self ?? null,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'catalog' ? routes : []),
      async request<T>(route: SwarmRoute, req: SwarmServiceRequest): Promise<SwarmServiceResponse<T>> {
        if (req.path === '/tasks') {
          getCalls++;
          return {
            status: 200,
            headers: {},
            body: {
              partial: false,
              tasks: [
                { id: 'bf-run', sourceInstance: 'inst-1', kind: 'memory-backfill', state: 'running', updatedAt: 500, revision: 1, actions: ['pause'] },
                { id: 'bf-done', sourceInstance: 'inst-1', kind: 'memory', state: 'completed', updatedAt: 400, revision: 1, actions: [] },
              ],
            } as T,
          };
        }
        if (req.path === '/tasks?local=1') {
          return {
            status: 200,
            headers: {},
            body: {
              partial: false,
              tasks: [
                { id: 'bf-two', sourceInstance: 'inst-2', kind: 'memory-backfill', state: 'running', updatedAt: 450, revision: 1, actions: ['pause'] },
              ],
            } as T,
          };
        }
        if (req.path === '/tasks/command') {
          cmdAttempts.push({ instanceId: route.offer.instanceId, path: route.path });
          if (route.offer.instanceId === 'inst-1' && route.path === 'lan') {
            throw new SwarmError('transportFailedBeforeDispatch', 'direct dial failed');
          }
          return { status: 200, headers: {}, body: { accepted: true } as T };
        }
        return { status: 404, headers: {}, body: {} as T };
      },
      openStream: () => ({
        close() {
          closedStreams++;
        },
      }),
      verifyAuthority: async () => ({ valid: true }),
    };

    mockEnv.nativeTransport = { transport, startWatch: async () => {}, hasWatched: () => true };

    const hostCtrl = createTaskCenterHost({
      desktop: false,
      createLocalTasks: () => ({ tasks: () => [], command: async () => false }),
      debounceMs: 30,
      transientDelayMs: 0,
    });

    await flushMicrotasks();
    expect(getCalls).toBe(1);
    expect(hostCtrl.tasks().map(t => `${t.sourceInstance}:${t.id}:${t.state}`)).toEqual([
      'inst-1:bf-run:running',
      'inst-2:bf-two:running',
      'inst-1:bf-done:completed',
    ]);

    // Pre-dispatch transport error on inst-1 LAN fails over to inst-1 Relay ONLY (never inst-2!)
    hostCtrl.command(hostCtrl.tasks().find(t => t.id === 'bf-run')!, 'pause');
    await flushMicrotasks();
    expect(cmdAttempts).toEqual([
      { instanceId: 'inst-1', path: 'lan' },
      { instanceId: 'inst-1', path: 'relay' },
    ]);

    // Command for inst-2 goes strictly to inst-2, never to inst-1
    cmdAttempts.length = 0;
    hostCtrl.command(hostCtrl.tasks().find(t => t.id === 'bf-two')!, 'pause');
    await flushMicrotasks();
    expect(cmdAttempts).toEqual([{ instanceId: 'inst-2', path: 'lan' }]);

    // Command for an instance with no ready route sends zero requests
    cmdAttempts.length = 0;
    hostCtrl.command(
      {
        id: 'bf-ghost',
        sourceInstance: 'inst-missing',
        kind: 'memory-backfill',
        state: 'running',
        updatedAt: 500,
        revision: 1,
        actions: ['pause'],
      },
      'pause',
    );
    await flushMicrotasks();
    expect(cmdAttempts).toEqual([]);

    // Background -> closes watch stream; foreground resume -> leads with fresh GET /tasks
    mockEnv.lifecycleSig.set('background');
    await flushMicrotasks();
    expect(closedStreams).toBeGreaterThanOrEqual(1);
    const beforeResumeGets = getCalls;
    mockEnv.lifecycleSig.set('active');
    await flushMicrotasks();
    expect(getCalls).toBeGreaterThan(beforeResumeGets);

    // Same-account transient disconnect -> preserves terminal, marks unfinished unknown with no actions
    mockEnv.swarmStatusSig.set({
      available: true,
      connected: false,
      accountState: 'active',
      self: mobileIdentity,
      devices: [],
      reason: 'offline',
      vpnFree: true,
    });
    await flushMicrotasks();
    expect(hostCtrl.tasks().find(t => t.id === 'bf-run')).toMatchObject({ state: 'unknown', actions: [] });
    expect(hostCtrl.tasks().find(t => t.id === 'bf-done')).toMatchObject({ state: 'completed', actions: [] });

    // Switching to another account immediately clears previous account tasks
    mockEnv.swarmStatusSig.set({
      available: true,
      connected: false,
      accountState: 'active',
      self: { ...mobileIdentity, accountId: 'acc-2' },
      devices: [],
      reason: 'offline',
      vpnFree: true,
    });
    await flushMicrotasks();
    expect(hostCtrl.tasks()).toEqual([]);
  });

  it('fans out GET /tasks?local=1 with bounded concurrency, overrides offline summaries without re-fetching primary, isolates peer failures, and purges revoked peer', async () => {
    const routes: SwarmRoute[] = [
      makeCatalogRoute('inst-a', true, 'dev-a'),
      makeCatalogRoute('inst-b', true, 'dev-b'),
      makeCatalogRoute('inst-c', true, 'dev-c'),
      makeCatalogRoute('inst-d', true, 'dev-d'),
      makeCatalogRoute('inst-e', true, 'dev-e'),
      makeCatalogRoute('inst-f', true, 'dev-f'),
    ];
    const reqLog: Array<{ instanceId: string; path: string }> = [];
    let activeLocal = 0;
    let maxConcurrentLocal = 0;
    const resolvers: Array<() => void> = [];

    const transport: SwarmRouterTransport = {
      now: () => Date.now(),
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'catalog' ? routes : []),
      async request<T>(route: SwarmRoute, req: SwarmServiceRequest): Promise<SwarmServiceResponse<T>> {
        reqLog.push({ instanceId: route.offer.instanceId, path: req.path });
        if (req.path === '/tasks') {
          return {
            status: 200,
            headers: {},
            body: {
              partial: true,
              tasks: [
                { id: 't-a', sourceInstance: 'inst-a', deviceName: 'A', kind: 'memory', state: 'running', updatedAt: 100, revision: 1, actions: [] },
                // Stale/offline Folio summaries for peers
                { id: 't-b', sourceInstance: 'inst-b', deviceName: 'B', kind: 'memory-backfill', state: 'unknown', updatedAt: 90, revision: 1, actions: [] },
                { id: 't-c', sourceInstance: 'inst-c', deviceName: 'C', kind: 'memory-backfill', state: 'running', updatedAt: 85, revision: 1, actions: ['pause'] },
                { id: 'fake-local', sourceInstance: 'local', kind: 'client-update', state: 'failed', updatedAt: 85, revision: 1, actions: ['retry'] },
                { id: 't-d', sourceInstance: 'inst-d', deviceName: 'D', kind: 'memory-backfill', state: 'unknown', updatedAt: 80, revision: 1, actions: [] },
                { id: 't-off', sourceInstance: 'inst-offline', deviceName: 'Offline', kind: 'memory', state: 'completed', updatedAt: 70, revision: 1, actions: [] },
              ],
            } as T,
          };
        }
        if (req.path === '/tasks?local=1') {
          activeLocal++;
          maxConcurrentLocal = Math.max(maxConcurrentLocal, activeLocal);
          await new Promise<void>(resolve => resolvers.push(resolve));
          activeLocal--;

          if (route.offer.instanceId === 'inst-b') {
            return {
              status: 200,
              headers: {},
              body: {
                partial: false,
                tasks: [
                  {
                    id: 't-b',
                    sourceInstance: 'inst-b',
                    deviceName: 'B',
                    kind: 'memory-backfill',
                    state: 'running',
                    updatedAt: 200,
                    revision: 2,
                    actions: ['pause', 'cancel'],
                    progress: { completed: 25, total: 50, unit: 'sessions' },
                  },
                  // Forged task claiming another sourceInstance must be dropped!
                  {
                    id: 'spoof',
                    sourceInstance: 'inst-a',
                    kind: 'memory',
                    state: 'failed',
                    updatedAt: 999,
                    revision: 99,
                    actions: [],
                  },
                ],
              } as T,
            };
          }
          if (route.offer.instanceId === 'inst-c') {
            // Single peer failure must not break other peers; preserves Folio summary for inst-c
            return { status: 503, headers: {}, body: { error: 'unavailable' } as T };
          }
          if (route.offer.instanceId === 'inst-d') {
            // Peer revoked -> must purge inst-d Folio summary without affecting others!
            return { status: 403, headers: {}, body: { error: 'forbidden' } as T };
          }
          return {
            status: 200,
            headers: {},
            body: { partial: false, tasks: [] } as T,
          };
        }
        return { status: 404, headers: {}, body: {} as T };
      },
      openStream: () => ({ close() {} }),
      verifyAuthority: async () => ({ valid: true }),
    };

    mockEnv.nativeTransport = { transport, startWatch: async () => {}, hasWatched: () => true };

    const hostCtrl = createTaskCenterHost({
      desktop: false,
      createLocalTasks: () => ({ tasks: () => [], command: async () => false }),
      transientDelayMs: 0,
    });

    await flushMicrotasks();
    // Bounded concurrency <= 4 across 5 peers
    expect(maxConcurrentLocal).toBeGreaterThan(1);
    expect(maxConcurrentLocal).toBeLessThanOrEqual(4);
    while (resolvers.length > 0) {
      const batch = resolvers.splice(0);
      for (const r of batch) r();
      await flushMicrotasks();
    }

    // Primary inst-a must NOT be re-queried with ?local=1
    expect(reqLog.filter(r => r.path === '/tasks').map(r => r.instanceId)).toEqual(['inst-a']);
    expect(reqLog.filter(r => r.path === '/tasks?local=1').map(r => r.instanceId)).not.toContain('inst-a');
    expect(reqLog.filter(r => r.path === '/tasks?local=1')).toHaveLength(5);

    const list = hostCtrl.tasks();
    // inst-b live task overrides Folio unknown summary with live progress and actions; spoof dropped
    expect(list.find(t => t.id === 't-b')).toMatchObject({
      sourceInstance: 'inst-b',
      state: 'running',
      actions: ['pause', 'cancel'],
      progress: { completed: 25, total: 50, unit: 'sessions' },
    });
    expect(list.find(t => t.id === 'spoof')).toBeUndefined();
    expect(list.find(t => t.id === 'fake-local')).toBeUndefined();
    // inst-c failed -> preserves Folio unknown summary
    expect(list.find(t => t.id === 't-c')).toMatchObject({ sourceInstance: 'inst-c', state: 'unknown', actions: [] });
    // inst-d revoked -> completely purged!
    expect(list.find(t => t.sourceInstance === 'inst-d')).toBeUndefined();
    // inst-a & inst-offline preserved
    expect(list.find(t => t.id === 't-a')).toMatchObject({ sourceInstance: 'inst-a', state: 'running' });
    expect(list.find(t => t.id === 't-off')).toMatchObject({ sourceInstance: 'inst-offline', state: 'completed' });
  });

  it('keeps /watch?scope=tasks per ready source when open, ignores plain catalog changed events, and refreshes only the changed source', async () => {
    const routes: SwarmRoute[] = [
      makeCatalogRoute('inst-a', true, 'dev-a'),
      makeCatalogRoute('inst-b', true, 'dev-b'),
    ];
    const routeListeners = new Set<(event: SwarmRoutesChangeEvent) => void>();
    const streamsByInstance = new Map<string, { path: string; callbacks: SwarmStreamCallbacks; closed: boolean }>();
    const reqLog: Array<{ instanceId: string; path: string }> = [];
    let bProgress = 10;

    const transport: SwarmRouterTransport = {
      now: () => Date.now(),
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'catalog' ? routes : []),
      async request<T>(route: SwarmRoute, req: SwarmServiceRequest): Promise<SwarmServiceResponse<T>> {
        reqLog.push({ instanceId: route.offer.instanceId, path: req.path });
        if (req.path === '/tasks') {
          return {
            status: 200,
            headers: {},
            body: {
              partial: false,
              tasks: [
                { id: 't-a', sourceInstance: 'inst-a', kind: 'memory', state: 'running', updatedAt: 100, revision: 1, actions: [] },
              ],
            } as T,
          };
        }
        if (req.path === '/tasks?local=1' && route.offer.instanceId === 'inst-b') {
          return {
            status: 200,
            headers: {},
            body: {
              partial: false,
              tasks: [
                {
                  id: 't-b',
                  sourceInstance: 'inst-b',
                  kind: 'memory-backfill',
                  state: 'running',
                  updatedAt: 200 + bProgress,
                  revision: bProgress,
                  actions: ['pause'],
                  progress: { completed: bProgress, total: 100, unit: 'sessions' },
                },
              ],
            } as T,
          };
        }
        return { status: 404, headers: {}, body: {} as T };
      },
      openStream(route, req, callbacks): SwarmOpenStreamHandle {
        const entry = { path: req.path, callbacks, closed: false };
        streamsByInstance.set(route.offer.instanceId, entry);
        callbacks.onReady(route);
        return {
          close() {
            entry.closed = true;
          },
        };
      },
      verifyAuthority: async () => ({ valid: true }),
    };

    mockEnv.nativeTransport = {
      transport,
      startWatch: async () => {},
      hasWatched: () => true,
      subscribeRoutes: fn => {
        routeListeners.add(fn);
        return () => routeListeners.delete(fn);
      },
    };

    const hostCtrl = createTaskCenterHost({
      desktop: false,
      createLocalTasks: () => ({ tasks: () => [], command: async () => false }),
      debounceMs: 40,
      transientDelayMs: 0,
    });

    await flushMicrotasks();
    // Closed panel watches only primary source
    expect([...streamsByInstance.keys()]).toEqual(['inst-a']);
    expect(streamsByInstance.get('inst-a')?.path).toBe('/watch?scope=tasks');

    // Open panel -> subscribes /watch?scope=tasks for both inst-a and inst-b
    hostCtrl.setOpen(true);
    await flushMicrotasks();
    expect(streamsByInstance.get('inst-a')?.path).toBe('/watch?scope=tasks');
    expect(streamsByInstance.get('inst-b')?.path).toBe('/watch?scope=tasks');

    reqLog.length = 0;

    // Plain catalog 'changed' event (projects/sessions) must NOT cause a refresh storm!
    streamsByInstance.get('inst-a')!.callbacks.onEvent({
      type: 'changed',
      data: { scope: 'catalog:space:sessions', keys: ['s1'] },
    });
    streamsByInstance.get('inst-a')!.callbacks.onEvent({
      type: 'changed',
      data: {},
    });
    // Route metadata churn with unchanged ready instance set must NOT cause a refresh storm!
    for (const fn of routeListeners) fn({ service: 'catalog', type: 'changed' });
    await vi.advanceTimersByTimeAsync(100);
    expect(reqLog).toEqual([]);

    // yuri:tasks-changed on inst-b refreshes ONLY inst-b via GET /tasks?local=1 (no primary GET /tasks!)
    bProgress = 45;
    streamsByInstance.get('inst-b')!.callbacks.onEvent({
      type: 'yuri:tasks-changed',
      data: {},
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(reqLog).toEqual([{ instanceId: 'inst-b', path: '/tasks?local=1' }]);
    expect(hostCtrl.tasks().find(t => t.id === 't-b')?.progress?.completed).toBe(45);
  });

  it('polls only uncovered ready sources while open if their watch closes, stops on close, and keeps other peers intact on single-peer command 403', async () => {
    const routes: SwarmRoute[] = [
      makeCatalogRoute('inst-a', true, 'dev-a'),
      makeCatalogRoute('inst-b', true, 'dev-b'),
    ];
    const reqLog: Array<{ instanceId: string; path: string; method: string }> = [];
    const watchCallbacks = new Map<string, SwarmStreamCallbacks>();
    let bProgress = 20;

    const transport: SwarmRouterTransport = {
      now: () => Date.now(),
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'catalog' ? routes : []),
      async request<T>(route: SwarmRoute, req: SwarmServiceRequest): Promise<SwarmServiceResponse<T>> {
        reqLog.push({ instanceId: route.offer.instanceId, path: req.path, method: req.method });
        if (req.path === '/tasks') {
          return {
            status: 200,
            headers: {},
            body: {
              partial: false,
              tasks: [
                { id: 't-a', sourceInstance: 'inst-a', kind: 'memory', state: 'running', updatedAt: 100, revision: 1, actions: [] },
              ],
            } as T,
          };
        }
        if (req.path === '/tasks?local=1' && route.offer.instanceId === 'inst-b') {
          return {
            status: 200,
            headers: {},
            body: {
              partial: false,
              tasks: [
                {
                  id: 't-b',
                  sourceInstance: 'inst-b',
                  kind: 'memory-backfill',
                  state: 'running',
                  updatedAt: 200 + bProgress,
                  revision: bProgress,
                  actions: ['pause'],
                  progress: { completed: bProgress, total: 100, unit: 'sessions' },
                },
              ],
            } as T,
          };
        }
        if (req.path === '/tasks/command' && route.offer.instanceId === 'inst-b') {
          return { status: 403, headers: {}, body: { accepted: false, code: 'forbidden' } as T };
        }
        return { status: 404, headers: {}, body: {} as T };
      },
      openStream(route, _req, callbacks): SwarmOpenStreamHandle {
        watchCallbacks.set(route.offer.instanceId, callbacks);
        callbacks.onReady(route);
        return { close() {} };
      },
      verifyAuthority: async () => ({ valid: true }),
    };

    mockEnv.nativeTransport = { transport, startWatch: async () => {}, hasWatched: () => true };

    const hostCtrl = createTaskCenterHost({
      desktop: false,
      createLocalTasks: () => ({ tasks: () => [], command: async () => false }),
      debounceMs: 30,
      transientDelayMs: 0,
      mobileOpenFallbackPollMs: 1_000,
    });

    await flushMicrotasks();
    hostCtrl.setOpen(true);
    await flushMicrotasks();
    reqLog.length = 0;

    // Both watches are ready -> zero fallback polling even after 2s
    await vi.advanceTimersByTimeAsync(2_100);
    expect(reqLog).toEqual([]);

    // inst-b watch drops -> fallback poll refreshes ONLY inst-b (never inst-a)
    bProgress = 60;
    watchCallbacks.get('inst-b')!.onClosed?.('unavailable');
    await vi.advanceTimersByTimeAsync(1_050);
    expect(reqLog).toEqual([{ instanceId: 'inst-b', path: '/tasks?local=1', method: 'GET' }]);
    expect(hostCtrl.tasks().find(t => t.id === 't-b')?.progress?.completed).toBe(60);

    // Closing the panel immediately stops fallback polling
    reqLog.length = 0;
    hostCtrl.setOpen(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(reqLog).toEqual([]);

    // Single-peer command 403 on inst-b re-verifies only inst-b and keeps inst-a intact
    const bTask = hostCtrl.tasks().find(t => t.id === 't-b')!;
    hostCtrl.command(bTask, 'pause');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    expect(hostCtrl.tasks().find(t => t.id === 't-a')).toMatchObject({ sourceInstance: 'inst-a', state: 'running' });
    expect(reqLog.filter(r => r.path === '/tasks?local=1').map(r => r.instanceId)).toEqual(['inst-b']);
  });
});
