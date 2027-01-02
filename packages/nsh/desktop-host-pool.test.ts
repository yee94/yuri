import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  type ContextImpl<T> = {
    (): T;
    Provider: (props: { value: T; children?: unknown }) => unknown;
  };
  type Computation = {
    run: () => void;
    deps: Set<Set<Computation>>;
    cleanups: Array<() => void>;
    disposed: boolean;
  };

  let currentComp: Computation | null = null;
  let currentCleanups: Array<() => void> | null = null;
  let batchDepth = 0;
  const queued = new Set<Computation>();
  let rootCleanups: Array<() => void> = [];
  let eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  const storageMap = new Map<string, string>();
  let callHandler: (name: string, body: Record<string, unknown>) => Promise<unknown> = async () => ({});

  function flush() {
    if (batchDepth > 0) return;
    while (queued.size > 0) {
      const next = [...queued];
      queued.clear();
      for (const comp of next) {
        if (!comp.disposed) comp.run();
      }
    }
  }

  function signal<T>(initial: T, options?: { equals?: false | ((a: T, b: T) => boolean) }) {
    let value = initial;
    const subs = new Set<Computation>();
    const equals = options?.equals;
    const read = (() => {
      if (currentComp) {
        subs.add(currentComp);
        currentComp.deps.add(subs);
      }
      return value;
    }) as { (): T; set: (next: T) => void; update: (fn: (prev: T) => T) => void };
    read.set = (next: T) => {
      const same = equals === false ? false : equals ? equals(value, next) : Object.is(value, next);
      if (same) return;
      value = next;
      for (const sub of [...subs]) queued.add(sub);
      flush();
    };
    read.update = (fn: (prev: T) => T) => read.set(fn(value));
    return read;
  }

  function untracked<T>(fn: () => T): T {
    const prev = currentComp;
    currentComp = null;
    try {
      return fn();
    } finally {
      currentComp = prev;
    }
  }

  function batch<T>(fn: () => T): T {
    batchDepth++;
    try {
      return fn();
    } finally {
      batchDepth--;
      flush();
    }
  }

  function cleanup(fn: () => void) {
    if (currentCleanups) currentCleanups.push(fn);
    else rootCleanups.push(fn);
  }

  function runCleanups(list: Array<() => void>) {
    for (const fn of list.splice(0, list.length)) fn();
  }

  function detach(comp: Computation) {
    for (const set of comp.deps) set.delete(comp);
    comp.deps.clear();
  }

  function effect(fn: () => void | (() => void)) {
    const comp: Computation = {
      deps: new Set(),
      cleanups: [],
      disposed: false,
      run() {
        if (comp.disposed) return;
        runCleanups(comp.cleanups);
        detach(comp);
        const prevComp = currentComp;
        const prevCleanups = currentCleanups;
        currentComp = comp;
        currentCleanups = comp.cleanups;
        try {
          const ret = fn();
          if (typeof ret === 'function') comp.cleanups.push(ret);
        } finally {
          currentComp = prevComp;
          currentCleanups = prevCleanups;
        }
      },
    };
    cleanup(() => {
      comp.disposed = true;
      runCleanups(comp.cleanups);
      detach(comp);
      queued.delete(comp);
    });
    comp.run();
  }

  function computed<T>(fn: (prev: T | undefined) => T) {
    const out = signal<T>(undefined as T);
    let prev: T | undefined;
    effect(() => {
      prev = fn(prev);
      out.set(prev);
    });
    return () => out();
  }

  const lifecycleSig = signal<'active' | 'background' | 'inactive'>('active');

  function makeContext<T>(defaultValue: T): ContextImpl<T> {
    const stack: T[] = [];
    const read = (() => (stack.length > 0 ? stack[stack.length - 1]! : defaultValue)) as ContextImpl<T>;
    read.Provider = (props: { value: T; children?: unknown }) => {
      stack.push(props.value);
      try {
        return typeof props.children === 'function' ? (props.children as () => unknown)() : props.children;
      } finally {
        stack.pop();
      }
    };
    return read;
  }

  const rt = {
    signal,
    computed,
    effect,
    batch,
    untracked,
    cleanup,
    lifecycle: lifecycleSig,
    host: {
      on(event: string, listener: (payload: unknown) => void) {
        let set = eventListeners.get(event);
        if (!set) {
          set = new Set();
          eventListeners.set(event, set);
        }
        set.add(listener);
        return () => set!.delete(listener);
      },
      emit(event: string, payload: unknown) {
        eventListeners.get(event)?.forEach(fn => fn(payload));
      },
    },
    Storage: {
      _map: storageMap,
      getItem: async (key: string) => storageMap.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        storageMap.set(key, value);
      },
      removeItem: async (key: string) => {
        storageMap.delete(key);
      },
    },
  };

  return {
    rt,
    resetRuntime() {
      runCleanups(rootCleanups);
      queued.clear();
      eventListeners = new Map();
      storageMap.clear();
      lifecycleSig.set('active');
    },
    setCallHandler(fn: (name: string, body: Record<string, unknown>) => Promise<unknown>) {
      callHandler = fn;
    },
    call(name: string, body: Record<string, unknown>) {
      return callHandler(name, body);
    },
    makeContext,
  };
});

vi.mock('./confirm-dialog', () => ({
  showNativeConfirm: vi.fn(async () => ({ action: 'cancel' })),
}));

vi.mock('nsh', () => ({
  signal: (...args: unknown[]) => (hoisted.rt.signal as any)(...args),
  computed: (...args: unknown[]) => (hoisted.rt.computed as any)(...args),
  effect: (...args: unknown[]) => (hoisted.rt.effect as any)(...args),
  batch: (...args: unknown[]) => (hoisted.rt.batch as any)(...args),
  untracked: (...args: unknown[]) => (hoisted.rt.untracked as any)(...args),
  cleanup: (...args: unknown[]) => (hoisted.rt.cleanup as any)(...args),
  lifecycle: () => hoisted.rt.lifecycle(),
  locale: () => 'en',
  platform: { os: 'macos', desktop: true },
  context: hoisted.makeContext,
  host: {
    params: { desktop: true },
    available: () => true,
    call: (name: string, body: Record<string, unknown> = {}) => hoisted.call(name, body),
    on: (event: string, listener: (payload: unknown) => void) => hoisted.rt.host.on(event, listener),
  },
  Storage: {
    getItem: (key: string) => hoisted.rt.Storage.getItem(key),
    setItem: (key: string, value: string) => hoisted.rt.Storage.setItem(key, value),
    removeItem: (key: string) => hoisted.rt.Storage.removeItem(key),
  },
}));

import {
  desktopHostPool,
  HostRuntimeProvider,
  installDesktopHostRuntimeResolver,
  observeHostRuntime,
  registerDesktopHostRuntimeFallback,
  runWithHostRuntime,
  useHostRuntime,
} from './desktop-host-pool';
import { createScopeLane } from './kit/scope';
import { app, captureHostOperation, captureHostRequest, createChat, createSession, epoch, loadConnections, refresh } from './state';
import type { Connection } from './model';

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

const localConn: Connection = {
  id: 'local',
  label: 'Local Mac',
  url: 'http://127.0.0.1:3456',
  lastUsedAt: 100,
  transport: 'direct',
};

const sshConn: Connection = {
  id: 'ssh:prod',
  label: 'Prod SSH',
  url: 'http://127.0.0.1:45678',
  lastUsedAt: 200,
  transport: 'ssh',
  sshHostId: 'prod',
};

function createMultiHostMock() {
  const calls: Array<{ name: string; body: Record<string, unknown> }> = [];
  const leases = new Map<string, { hostID: string; lease: string }>([
    ['local', { hostID: 'local', lease: 'lease-local-1' }],
    ['ssh:prod', { hostID: 'ssh:prod', lease: 'lease-ssh-1' }],
  ]);
  const conns = new Map<string, Connection>([
    ['local', localConn],
    ['ssh:prod', sshConn],
  ]);
  let allowActivate = true;

  const handler = async (name: string, body: Record<string, unknown>): Promise<unknown> => {
    calls.push({ name, body });

    if (name === 'connection.activate') {
      if (!allowActivate) throw new Error('unknown_method: connection.activate');
      const id = String(body.id ?? '');
      const conn = conns.get(id);
      const scope = leases.get(id);
      if (!conn || !scope) throw new Error('connection_not_found');
      return {
        connection: conn,
        runtimeScope: scope,
        snapshot: {
          connections: [...conns.values()],
          selected: 'local',
          runtimeScope: leases.get('local') ?? null,
          leases: Object.fromEntries(leases.entries()),
        },
      };
    }

    if (name === 'connection.list') {
      return {
        connections: [...conns.values()],
        selected: 'local',
        runtimeScope: leases.get('local') ?? null,
        leases: Object.fromEntries(leases.entries()),
      };
    }

    if (name === 'runtime.stream' || name === 'runtime.stop') {
      return true;
    }

    if (name === 'runtime.request') {
      const expectedHost = body.expectedHost as { hostID?: string; lease?: string } | undefined;
      const hostID = expectedHost?.hostID ?? '';
      const path = String(body.path ?? '');
      const method = String(body.method ?? 'GET');

      if (hostID === 'local') {
        if (path === '/api/config/settings') {
          return {
            status: 200,
            body: {
              activeProjectId: 'proj-local',
              projects: [{ id: 'proj-local', name: 'Local Repo', path: '/Users/dev/local-repo' }],
            },
          };
        }
        if (path === '/api/yuri/session-index') {
          return {
            status: 200,
            body: {
              available: true,
              supportsTaskSettle: true,
              pinnedSessionIds: ['ses-local-1'],
              directories: [
                {
                  directory: '/Users/dev/local-repo',
                  sessions: [{ id: 'ses-local-1', title: 'Local Session', time: { updated: 1000 } }],
                },
              ],
            },
          };
        }
        if (path === '/api/yuri/assistants/snapshot') {
          return { status: 200, body: { enabled: true, assistants: [{ id: 'bot-local', name: 'Local Bot' }] } };
        }
        if (path === '/api/yuri/scheduled-tasks') {
          return { status: 200, body: { tasks: [], failedProjectIds: [] } };
        }
        if (path === '/api/session/active') {
          return { status: 200, body: { data: {} } };
        }
        if (path === '/api/session' && method === 'POST') {
          return { status: 200, body: { data: { id: 'ses-local-new', title: 'New Local' } } };
        }
        if (path === '/api/custom-ping') {
          return { status: 200, body: { from: 'local', lease: expectedHost?.lease } };
        }
      }

      if (hostID === 'ssh:prod') {
        if (path === '/api/config/settings') {
          return {
            status: 200,
            body: {
              activeProjectId: 'proj-prod',
              projects: [{ id: 'proj-prod', name: 'Prod Service', path: '/srv/prod-service' }],
            },
          };
        }
        if (path === '/api/yuri/session-index') {
          return {
            status: 200,
            body: {
              available: true,
              supportsTaskSettle: false,
              pinnedSessionIds: ['ses-prod-1'],
              directories: [
                {
                  directory: '/srv/prod-service',
                  sessions: [{ id: 'ses-prod-1', title: 'Prod Debug', time: { updated: 2000 } }],
                },
              ],
            },
          };
        }
        if (path === '/api/yuri/assistants/snapshot') {
          return { status: 200, body: { enabled: false, assistants: [] } };
        }
        if (path === '/api/yuri/scheduled-tasks') {
          return {
            status: 200,
            body: {
              tasks: [
                { projectId: 'proj-prod', task: { id: 'task-prod-1', name: 'Nightly Check' } },
                { projectId: '', task: { id: 'task-global', name: 'Global reminder' } },
              ],
              failedProjectIds: [],
            },
          };
        }
        if (path === '/api/session/active') {
          return { status: 200, body: { data: {} } };
        }
        if (path === '/api/session' && method === 'POST') {
          return { status: 200, body: { data: { id: 'ses-prod-new', title: 'New Prod' } } };
        }
        if (path === '/api/custom-ping') {
          return { status: 200, body: { from: 'ssh:prod', lease: expectedHost?.lease } };
        }
      }

      return { status: 404, body: { error: `unhandled ${hostID} ${path}` } };
    }

    return null;
  };

  return {
    calls,
    leases,
    conns,
    setAllowActivate(v: boolean) {
      allowActivate = v;
    },
    handler,
  };
}

describe('desktopHostPool multi-active HostRuntime pool', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hoisted.resetRuntime();
    desktopHostPool.disposeAll();
    installDesktopHostRuntimeResolver();
  });

  afterEach(() => {
    desktopHostPool.disposeAll();
    hoisted.resetRuntime();
    vi.useRealTimers();
  });

  it('does not dispatch settings reads from a window waiting for a Host lease', async () => {
    const dispatch = vi.fn(async () => ({ status: 200, body: {} }));
    hoisted.setCallHandler(dispatch);
    const waiting = desktopHostPool.getOrCreate('ssh:pending');
    const request = runWithHostRuntime(waiting, captureHostRequest);
    await expect(request('/api/config/settings')).rejects.toThrow('scope_required');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('reads one Relay suggestion per turn across both streams and rejects unrelated tips', async () => {
    const { createNextPrompt } = await import('./chat-next-prompt');
    const mock = createMultiHostMock();
    mock.conns.set('local', { ...mock.conns.get('local')!, transport: 'relay' });
    let reads = 0;
    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request' && body.path === '/api/yuri/session/s/next-prompt') {
        return { status: 200, body: { text: `Suggestion ${++reads}` } };
      }
      return mock.handler(name, body);
    });
    const rt = desktopHostPool.getOrCreate('local');
    const release = rt.acquire(); await flushMicrotasks(40);
    const target = { kind: 'session' as const, id: 's', directory: '/repo', title: 'test' };
    const chat = runWithHostRuntime(rt, () => createChat(target));
    createNextPrompt(chat, target, () => true);
    await flushMicrotasks();
    const wire = mock.calls.find(c => c.name === 'runtime.stream' && c.body.ownerID)!.body;
    const global = { key: 'global:local', expectedHost: wire.expectedHost };
    const tip = (stream: object, sessionID = 's', type = 'yuri:session-next-prompt-changed') =>
      hoisted.rt.host.emit('runtime.event', { ...stream, data: JSON.stringify({ type, properties: { sessionID } }) });
    hoisted.rt.host.emit('runtime.event', { ...wire, type: 'reconnected' });
    await vi.advanceTimersByTimeAsync(300);
    expect(reads).toBe(1);
    tip(global, 'other');
    tip({ ...global, expectedHost: { hostID: 'local', lease: 'old' } });
    expect(reads).toBe(1);
    tip(global); tip(wire);
    await flushMicrotasks();
    expect(reads).toBe(2);
    tip(wire, 's', 'session.execution.started');
    tip(wire, 's', 'session.execution.succeeded');
    tip(wire); await flushMicrotasks(); tip(global);
    expect(reads).toBe(3);
    hoisted.rt.host.emit('runtime.disconnected', wire);
    hoisted.rt.host.emit('runtime.event', { ...wire, type: 'reconnected' });
    await flushMicrotasks();
    expect(reads).toBe(4);
    chat.active.set(false); release();
  });

  it('shares desktop Relay chats, isolates directories and repairs a silent running session', async () => {
    const mock = createMultiHostMock();
    mock.conns.set('local', { ...mock.conns.get('local')!, transport: 'relay' });
    let advanced = false, reads = 0;
    hoisted.setCallHandler(async (name, body) => {
      const path = String(body.path);
      if (name === 'runtime.request' && path === '/api/session/active') return { status: 200, body: { s: { type: 'running' } } };
      if (name === 'runtime.request' && path.startsWith('/api/session/s/')) {
        if (!path.includes('/message?')) return { status: 200, body: [] };
        reads++;
        return { status: 200, body: { data: [{ id: advanced ? 'new' : 'old', type: 'user', text: 'test' }] } };
      }
      if (name === 'runtime.request' && path.startsWith('/api/session/s?')) return { status: 200, body: { id: 's' } };
      return mock.handler(name, body);
    });
    const rt = desktopHostPool.getOrCreate('local');
    const release = rt.acquire(); await flushMicrotasks(40);
    const open = (directory = '/repo') => runWithHostRuntime(rt, () => createChat({ kind: 'session', id: 's', title: 'test', directory }));
    const streams = (name = 'runtime.stream') => mock.calls.filter(c => c.name === name && c.body.ownerID).map(c => c.body);
    const first = open(); await flushMicrotasks();
    const wire = streams()[0]!;
    hoisted.rt.host.emit('runtime.event', { ...wire, type: 'reconnected' });
    await vi.advanceTimersByTimeAsync(300);
    const second = open(); await vi.advanceTimersByTimeAsync(300);
    expect(streams()).toHaveLength(1);
    expect(second.streamState()).toBe('live');
    const other = open('/other'); await flushMicrotasks();
    expect(streams()[1]?.key).not.toBe(wire.key);
    const data = JSON.stringify({ type: 'session.text.delta', data: { sessionID: 's', assistantMessageID: 'm', ordinal: 0, delta: 'hello' } });
    hoisted.rt.host.emit('runtime.events', { ...wire, items: [data] });
    await vi.advanceTimersByTimeAsync(100);
    for (const chat of [first, second]) expect(chat.messages().some(m => m.id === 'm')).toBe(true);
    expect(other.messages().some(m => m.id === 'm')).toBe(false);
    first.active.set(false); other.active.set(false); await flushMicrotasks();
    expect(streams('runtime.stop').map(s => s.key)).toEqual([streams()[1]?.key]);
    expect(second.busy()).toBe(true);
    reads = 0;
    for (let i = 0; i < 50; i++) {
      hoisted.rt.host.emit('runtime.event', { ...wire, data });
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(reads).toBe(0);
    expect(streams()).toHaveLength(2);
    advanced = true;
    await vi.advanceTimersByTimeAsync(12000); expect(reads).toBe(0);
    await vi.advanceTimersByTimeAsync(12000); expect(reads).toBe(1);
    expect(second.messages().some(m => m.id === 'new')).toBe(true);
    hoisted.rt.host.emit('runtime.disconnected', wire);
    expect(second.streamState()).toBe('disconnected');
    hoisted.rt.host.emit('runtime.event', { ...wire, type: 'reconnected' });
    expect(second.streamState()).toBe('live');
    second.active.set(false); await flushMicrotasks();
    expect(streams('runtime.stop').filter(s => s.key === wire.key)).toHaveLength(1);
    release();
  });

  it('routes concurrent direct sessions by id, rejects retired tickets and separates reasoning modes', async () => {
    const mock = createMultiHostMock();
    hoisted.setCallHandler(mock.handler);
    const rt = desktopHostPool.getOrCreate('local');
    const release = rt.acquire(); await flushMicrotasks(40);
    const open = (id: string, reasoning = true) => runWithHostRuntime(rt, () => createChat(
      { kind: 'session', id, title: id, directory: '/repo' }, { includeReasoning: () => reasoning },
    ));
    const streams = () => mock.calls.filter(c => c.name === 'runtime.stream' && c.body.ownerID).map(c => c.body);
    const a = open('a'), b = open('b'); await flushMicrotasks(40);
    expect(streams()).toHaveLength(1);
    const wire = streams()[0]!;
    const send = (ticket: Record<string, unknown>, sessionID: string, id: string) => hoisted.rt.host.emit('runtime.event', {
      ...ticket, data: JSON.stringify({ type: 'session.text.delta', data: { sessionID, assistantMessageID: id, ordinal: 0, delta: 'hello' } }),
    });
    hoisted.rt.host.emit('runtime.event', { ...wire, type: 'reconnected' });
    send(wire, 'a', 'one'); send(wire, 'b', 'two');
    await vi.advanceTimersByTimeAsync(50);
    expect(a.messages().map(m => m.id)).toEqual(['one']);
    expect(b.messages().map(m => m.id)).toEqual(['two']);
    a.active.set(false); b.active.set(false);
    const next = open('c'); open('d', false); await flushMicrotasks(40);
    expect(new Set(streams().map(s => s.key)).size).toBe(3);
    send(wire, 'c', 'retired'); send(streams()[1]!, 'c', 'current');
    await vi.advanceTimersByTimeAsync(50);
    expect(next.messages().map(m => m.id)).toEqual(['current']);
    release();
  });

  it('maintains isolated projects, sessions, runtimeScope, streams, and scope lanes for two concurrent hosts', async () => {
    const mock = createMultiHostMock();
    hoisted.setCallHandler(mock.handler);

    const localRt = desktopHostPool.getOrCreate('local');
    const sshRt = desktopHostPool.getOrCreate('ssh:prod');

    const releaseLocal = localRt.acquire();
    const releaseSsh = sshRt.acquire();
    await flushMicrotasks();

    expect(desktopHostPool.activeConnectionIds().sort()).toEqual(['local', 'ssh:prod']);

    expect(localRt.runtimeScope()).toEqual({ hostID: 'local', lease: 'lease-local-1' });
    expect(sshRt.runtimeScope()).toEqual({ hostID: 'ssh:prod', lease: 'lease-ssh-1' });

    expect(localRt.online()).toBe(true);
    expect(sshRt.online()).toBe(true);
    expect(localRt.projects().map(p => p.id)).toEqual(['proj-local']);
    expect(sshRt.projects().map(p => p.id)).toEqual(['proj-prod']);
    expect(localRt.sessions().map(s => s.id)).toEqual(['ses-local-1']);
    expect(sshRt.sessions().map(s => s.id)).toEqual(['ses-prod-1']);
    expect(localRt.botsEnabled()).toBe(true);
    expect(sshRt.botsEnabled()).toBe(false);
    expect(sshRt.tasks().map(row => row.projectId)).toEqual(['proj-prod', '']);
    expect(localRt.sessionIndexPins()).toEqual(['ses-local-1']);
    expect(sshRt.sessionIndexPins()).toEqual(['ses-prod-1']);

    // Verify independent SSE stream keys were opened for each host.
    const streamCalls = mock.calls.filter(c => c.name === 'runtime.stream');
    expect(streamCalls.map(c => c.body.key).sort()).toEqual(['global:local', 'global:ssh:prod']);

    // Verify transparent routing of state.ts exports via runWithHostRuntime.
    expect(runWithHostRuntime(localRt, () => app.connection()?.id)).toBe('local');
    expect(runWithHostRuntime(sshRt, () => app.connection()?.id)).toBe('ssh:prod');
    expect(runWithHostRuntime(localRt, () => app.projects()[0]?.name)).toBe('Local Repo');
    expect(runWithHostRuntime(sshRt, () => app.projects()[0]?.name)).toBe('Prod Service');
    expect(runWithHostRuntime(localRt, () => epoch())).toBe(localRt.epoch());

    // Verify createSession routes to the bound HostRuntimeInstance and carries workspaceId metadata.
    const createdSsh = await runWithHostRuntime(sshRt, () =>
      createSession({ id: 'ws_prod_multi', name: 'Prod Combo', path: '/srv/prod-service', paths: ['/srv/prod-service', '/srv/prod-shared'] }),
    );
    expect(createdSsh.id).toBe('ses-prod-new');
    const createSshCall = mock.calls.find(c => c.name === 'runtime.request' && c.body.path === '/api/session' && c.body.method === 'POST');
    expect(createSshCall?.body.body).toEqual({
      location: { directory: '/srv/prod-service' },
      metadata: { yuri: { workspaceId: 'ws_prod_multi' } },
    });

    // Empty project ID omits metadata rather than sending an empty workspaceId.
    const createdUnregistered = await runWithHostRuntime(localRt, () =>
      createSession({ id: '', name: 'Loose Dir', path: '/tmp/loose' }),
    );
    expect(createdUnregistered.id).toBe('ses-local-new');
    const createLocalCall = mock.calls.filter(c => c.name === 'runtime.request' && c.body.path === '/api/session' && c.body.method === 'POST').at(-1);
    expect(createLocalCall?.body.body).toEqual({ location: { directory: '/tmp/loose' } });

    // Verify createScopeLane locks onto the HostRuntimeInstance captured at creation time,
    // even when later executed inside another host's context or after the other host is disposed.
    const localLane = runWithHostRuntime(localRt, () => createScopeLane());
    const sshLane = runWithHostRuntime(sshRt, () => createScopeLane());

    expect(localLane.current()).toBe(true);
    expect(sshLane.current()).toBe(true);

    const localPing = await runWithHostRuntime(sshRt, () => localLane.capture().request('/api/custom-ping'));
    expect(localPing).toEqual({ from: 'local', lease: 'lease-local-1' });

    const sshPing = await runWithHostRuntime(localRt, () => sshLane.capture().request('/api/custom-ping'));
    expect(sshPing).toEqual({ from: 'ssh:prod', lease: 'lease-ssh-1' });

    // Verify HostRuntimeProvider NSH context routing.
    const fromProvider = HostRuntimeProvider({
      value: sshRt,
      children: () => ({
        ctxId: useHostRuntime()?.connectionId,
        routedProject: app.projects()[0]?.id,
      }) as any,
    }) as unknown as { ctxId: string; routedProject: string };
    expect(fromProvider).toEqual({ ctxId: 'ssh:prod', routedProject: 'proj-prod' });

    releaseLocal();
    releaseSsh();
  });

  it('shares a single HostRuntimeInstance across multiple windows via ref-counting with zero duplicate streams or fetches', async () => {
    const mock = createMultiHostMock();
    hoisted.setCallHandler(mock.handler);

    const rtA = desktopHostPool.getOrCreate('local');
    const rtB = desktopHostPool.getOrCreate('local');
    expect(rtA).toBe(rtB);

    const releaseWin1 = rtA.acquire();
    await flushMicrotasks();

    const activateCountAfterWin1 = mock.calls.filter(c => c.name === 'connection.activate').length;
    const streamCountAfterWin1 = mock.calls.filter(c => c.name === 'runtime.stream').length;
    const settingsCountAfterWin1 = mock.calls.filter(
      c => c.name === 'runtime.request' && c.body.path === '/api/config/settings',
    ).length;

    expect(rtA.refCount()).toBe(1);
    expect(activateCountAfterWin1).toBe(1);
    expect(streamCountAfterWin1).toBe(1);
    expect(settingsCountAfterWin1).toBe(1);

    // Second window acquires the same connection: zero extra activate, stream, or catalog fetches.
    const releaseWin2 = rtB.acquire();
    await flushMicrotasks();

    expect(rtA.refCount()).toBe(2);
    expect(mock.calls.filter(c => c.name === 'connection.activate')).toHaveLength(1);
    expect(mock.calls.filter(c => c.name === 'runtime.stream')).toHaveLength(1);
    expect(
      mock.calls.filter(c => c.name === 'runtime.request' && c.body.path === '/api/config/settings'),
    ).toHaveLength(1);

    // Releasing window 1 keeps the shared stream alive.
    releaseWin1();
    await flushMicrotasks();
    expect(rtA.refCount()).toBe(1);
    expect(mock.calls.filter(c => c.name === 'runtime.stop')).toHaveLength(0);
    expect(desktopHostPool.activeConnectionIds()).toEqual(['local']);

    // Idempotent duplicate release must not decrement refCount below 1.
    releaseWin1();
    expect(rtA.refCount()).toBe(1);

    // Releasing the last window stops only that connection's stream.
    releaseWin2();
    await flushMicrotasks();
    expect(rtA.refCount()).toBe(0);
    expect(desktopHostPool.activeConnectionIds()).toEqual([]);
    const stopCalls = mock.calls.filter(c => c.name === 'runtime.stop');
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]!.body).toEqual({
      key: 'global:local',
      expectedHost: { hostID: 'local', lease: 'lease-local-1' },
    });
  });

  it('isolates single-host disconnect and release without affecting other active hosts', async () => {
    const mock = createMultiHostMock();
    hoisted.setCallHandler(mock.handler);

    const localRt = desktopHostPool.getOrCreate('local');
    const sshRt = desktopHostPool.getOrCreate('ssh:prod');
    const releaseLocal = localRt.acquire();
    const releaseSsh = sshRt.acquire();
    await flushMicrotasks();

    expect(localRt.online()).toBe(true);
    expect(sshRt.online()).toBe(true);

    // Emit disconnect only for local host.
    hoisted.rt.host.emit('runtime.disconnected', {
      key: 'global:local',
      expectedHost: { hostID: 'local', lease: 'lease-local-1' },
      reason: 'unauthorized',
    });

    expect(localRt.online()).toBe(false);
    expect(localRt.authExpired()).toBe(true);
    // ssh:prod remains online and unaffected.
    expect(sshRt.online()).toBe(true);
    expect(sshRt.authExpired()).toBe(false);

    // Releasing local stops only global:local and leaves ssh:prod active.
    releaseLocal();
    await flushMicrotasks();
    expect(desktopHostPool.activeConnectionIds()).toEqual(['ssh:prod']);
    expect(sshRt.online()).toBe(true);
    expect(sshRt.refCount()).toBe(1);

    // Host-scoped requests on ssh:prod continue working seamlessly.
    const res = await runWithHostRuntime(sshRt, () => captureHostRequest()('/api/custom-ping'));
    expect(res).toEqual({ from: 'ssh:prod', lease: 'lease-ssh-1' });

    releaseSsh();
  });

  it('auto-retires removed connections on syncConnections and keeps remaining hosts healthy', async () => {
    const mock = createMultiHostMock();
    hoisted.setCallHandler(mock.handler);

    const localRt = desktopHostPool.getOrCreate('local');
    const sshRt = desktopHostPool.getOrCreate('ssh:prod');
    const releaseLocal = localRt.acquire();
    const releaseSsh = sshRt.acquire();
    await flushMicrotasks();

    const sshOp = runWithHostRuntime(sshRt, () => captureHostOperation());
    expect(sshOp.current()).toBe(true);

    // Sync snapshot with ssh:prod removed.
    desktopHostPool.syncConnections({
      connections: [localConn],
      selected: 'local',
      runtimeScope: { hostID: 'local', lease: 'lease-local-1' },
      leases: { local: { hostID: 'local', lease: 'lease-local-1' } },
    });
    await flushMicrotasks();

    expect(sshRt.disposed()).toBe(true);
    expect(sshRt.ready()).toBe(false);
    expect(sshRt.runtimeScope()).toBeNull();
    expect(sshOp.current()).toBe(false);
    expect(desktopHostPool.get('ssh:prod')).toBeUndefined();
    expect(desktopHostPool.activeConnectionIds()).toEqual(['local']);

    // Local host remains completely unaffected.
    expect(localRt.disposed()).toBe(false);
    expect(localRt.online()).toBe(true);
    expect(localRt.projects().map(p => p.id)).toEqual(['proj-local']);

    releaseLocal();
    releaseSsh();
  });

  it('gracefully falls back to synced leases when older hosts do not implement connection.activate', async () => {
    const mock = createMultiHostMock();
    mock.setAllowActivate(false);
    hoisted.setCallHandler(mock.handler);

    desktopHostPool.syncConnections({
      connections: [localConn, sshConn],
      selected: 'local',
      runtimeScope: { hostID: 'local', lease: 'lease-local-1' },
      leases: {
        local: { hostID: 'local', lease: 'lease-local-1' },
        'ssh:prod': { hostID: 'ssh:prod', lease: 'lease-ssh-1' },
      },
    });

    const sshRt = desktopHostPool.getOrCreate('ssh:prod');
    const release = sshRt.acquire();
    await flushMicrotasks();

    expect(sshRt.ready()).toBe(true);
    expect(sshRt.runtimeScope()).toEqual({ hostID: 'ssh:prod', lease: 'lease-ssh-1' });
    expect(sshRt.projects().map(p => p.id)).toEqual(['proj-prod']);

    await runWithHostRuntime(sshRt, () => refresh());
    expect(sshRt.online()).toBe(true);

    release();
  });

  it('repairs missed global work from a live chat only on the bound SSH host', async () => {
    const mock = createMultiHostMock();
    const id = 'ssh:devbox', expectedHost = { hostID: id, lease: 'ssh-lease' };
    mock.conns.set(id, { ...localConn, id, transport: 'ssh', url: 'http://localhost:41001' });
    mock.leases.set(id, expectedHost);
    let running = false, reads = 0;
    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request' && body.path === '/api/session/active' && (body.expectedHost as { hostID: string }).hostID === id) {
        reads++;
        return { status: 200, body: running ? { s: { type: 'running' } } : {} };
      }
      return mock.handler(name, body);
    });
    const local = desktopHostPool.getOrCreate('local'), ssh = desktopHostPool.getOrCreate(id);
    const releaseLocal = local.acquire(), releaseSSH = ssh.acquire();
    await flushMicrotasks(40);
    const wire = ssh.acquireChatStream!(expectedHost, '/api/event', 'auto', 'test-owner');
    try {
      await wire.start();
      const emit = (ownerID: string) => hoisted.rt.host.emit('runtime.event', {
        expectedHost, key: wire.key, ownerID, data: JSON.stringify({ type: 'session.step.started', properties: { sessionID: 's' } }),
      });
      reads = 0; running = true;
      emit('retired'); await vi.advanceTimersByTimeAsync(1000);
      expect(reads).toBe(0);
      emit(wire.ownerID); await vi.advanceTimersByTimeAsync(1000);
      expect(ssh.sessionWork().running.has('s')).toBe(true);
      expect(local.sessionWork().running.has('s')).toBe(false);
      for (let i = 0; i < 100; i++) emit(wire.ownerID);
      await vi.advanceTimersByTimeAsync(4000);
      expect(reads).toBe(1);
    } finally { wire.release(); releaseSSH(); releaseLocal(); }
  });

  it('keeps Relay starts and completions newer than an active request shared by other chats', async () => {
    const mock = createMultiHostMock();
    const id = 'relay-window', expectedHost = { hostID: id, lease: 'relay-lease' };
    mock.conns.set(id, { ...localConn, id, transport: 'relay', url: 'https://relay.invalid' });
    mock.leases.set(id, expectedHost);
    const active = '/api/session/active';
    let reads = 0, hold = false, finish!: () => void;
    let running = 'finishing';
    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request' && body.path === active) {
        reads++;
        const data = { [running]: { type: 'running' } };
        if (hold) await new Promise<void>(resolve => { finish = resolve; });
        return { status: 200, body: { data } };
      }
      return mock.handler(name, body);
    });
    const relay = desktopHostPool.getOrCreate(id), release = relay.acquire();
    try {
      await flushMicrotasks(40);
      expect([...relay.sessionWork().running]).toEqual(['finishing']);
      hold = true;
      const before = reads;
      const chats = [relay.captureHostRequest()(active), relay.captureHostRequest()(active)];
      expect(reads - before).toBe(1);
      hold = false;
      running = 'starting';
      const work = (sessionID: string, type: string) => JSON.stringify({
        type: 'yuri:session-work', properties: { type, created: 123, properties: { sessionID } },
      });
      hoisted.rt.host.emit('runtime.events', { key: `global:${id}`, expectedHost, items: [
        work('finishing', 'session.execution.succeeded'), work('starting', 'session.execution.started'),
        JSON.stringify({ type: 'yuri:session-index-changed' }),
      ] });
      await vi.advanceTimersByTimeAsync(800);
      expect([...relay.sessionWork().running]).toEqual(['starting']);
      finish(); await Promise.all(chats); await flushMicrotasks(40);
      expect([...relay.sessionWork().running]).toEqual(['starting']);
      expect(relay.sessionWork().runStartedAt.get('starting')).toBe(123);
    } finally { release(); }
  });

  it.each(['yuri:session-index-changed', 'reconnected'])('recovers missed work on %s without joining the pre-gap chat request', async type => {
    const mock = createMultiHostMock();
    const id = 'relay-gap', expectedHost = { hostID: id, lease: 'relay-lease' };
    mock.conns.set(id, { ...localConn, id, transport: 'relay', url: 'https://relay.invalid' });
    mock.leases.set(id, expectedHost);
    let reads = 0, resolveOld!: () => void;
    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request' && body.path === '/api/session/active') {
        const started = ++reads > 2;
        if (reads === 2) await new Promise<void>(resolve => { resolveOld = resolve; });
        return { status: 200, body: { data: started ? { recovered: { type: 'running' } } : {} } };
      }
      return mock.handler(name, body);
    });
    const relay = desktopHostPool.getOrCreate(id), release = relay.acquire();
    try {
      await flushMicrotasks(40);
      const old = relay.captureHostRequest()('/api/session/active');
      const payload = type === 'reconnected' ? { type } : { data: JSON.stringify({ type }) };
      hoisted.rt.host.emit('runtime.event', { key: `global:${id}`, expectedHost, ...payload });
      await vi.advanceTimersByTimeAsync(800);
      resolveOld(); await old; await flushMicrotasks(40);
      expect([...relay.sessionWork().running]).toEqual(['recovered']);
      expect(reads).toBe(3);
    } finally { release(); }
  });

  it('uses the foreground Relay chat status poll to recover silent background starts, finishes and unread', async () => {
    const mock = createMultiHostMock();
    const id = 'relay-silent';
    mock.conns.set(id, { ...localConn, id, transport: 'relay', url: 'https://relay.invalid' });
    mock.leases.set(id, { hostID: id, lease: 'relay-lease' });
    let running = false, completed = false, reads = 0, unreadReads = 0;
    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request' && body.path === '/api/session/active') {
        reads++;
        return { status: 200, body: { data: running ? { background: { type: 'running' } } : {} } };
      }
      if (name === 'runtime.request' && body.path === '/api/yuri/session-unread') {
        unreadReads++;
        const row = { directory: '/other', unreadCount: 1, manual: false, hasError: false, revision: 1 };
        return { status: 200, body: { revision: completed ? 1 : 0, sessions: completed ? { background: row } : {} } };
      }
      return mock.handler(name, body);
    });
    const relay = desktopHostPool.getOrCreate(id), release = relay.acquire();
    await flushMicrotasks(40);
    const chat = runWithHostRuntime(relay, () => createChat({ kind: 'session', id: 'visible', title: 'Viewing', directory: '/repo' }));
    try {
      await vi.advanceTimersByTimeAsync(500);
      const initialReads = reads, initialUnread = unreadReads;
      running = true;
      await vi.advanceTimersByTimeAsync(4000);
      expect(chat.busy()).toBe(false);
      expect([...relay.sessionWork().running]).toEqual(['background']);
      running = false; completed = true;
      await vi.advanceTimersByTimeAsync(4000);
      expect(relay.sessionWork().running.size).toBe(0);
      const key = JSON.stringify([relay.epoch(), id]);
      expect(relay.attention.snapshot(key).unseenBySession).toEqual({ background: 1 });
      await vi.advanceTimersByTimeAsync(12000);
      expect(reads - initialReads).toBe(5);
      expect(unreadReads - initialUnread).toBe(1);
    } finally { chat.active.set(false); release(); }
  });

  it('shares a single unread snapshot across Relay windows when reconnect also discovers a completion', async () => {
    const mock = createMultiHostMock();
    const id = 'relay-reconnected', expectedHost = { hostID: id, lease: 'relay-lease' };
    mock.conns.set(id, { ...localConn, id, transport: 'relay', url: 'https://relay.invalid' });
    mock.leases.set(id, expectedHost);
    let finished = false, unreadReads = 0;
    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request' && body.path === '/api/session/active') {
        return { status: 200, body: { data: finished ? {} : { s: { type: 'running' } } } };
      }
      if (name === 'runtime.request' && body.path === '/api/yuri/session-unread') {
        unreadReads++;
        const s = { directory: '/repo', unreadCount: 1, manual: false, hasError: false, revision: 1 };
        return { status: 200, body: { revision: finished ? 1 : 0, sessions: finished ? { s } : {} } };
      }
      return mock.handler(name, body);
    });
    const relay = desktopHostPool.getOrCreate(id), first = relay.acquire(), second = relay.acquire();
    try {
      await flushMicrotasks(40);
      expect(unreadReads).toBe(1);
      finished = true;
      hoisted.rt.host.emit('runtime.event', { key: `global:${id}`, expectedHost, type: 'reconnected' });
      await flushMicrotasks(40);
      expect(relay.sessionWork().running.size).toBe(0);
      expect(relay.attention.snapshot(JSON.stringify([relay.epoch(), id])).unseenBySession).toEqual({ s: 1 });
      expect(unreadReads).toBe(2);
    } finally { first(); second(); }
  });

  it('tracks Relay window work across bootstrap, single and batched root events with local focused', async () => {
    const mock = createMultiHostMock();
    const id = 'relay-1';
    const expectedHost = { hostID: id, lease: 'relay-lease' };
    mock.conns.set(id, { ...localConn, id, transport: 'relay', url: 'https://relay.invalid' });
    mock.leases.set(id, expectedHost);
    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request' && (body.expectedHost as { hostID: string }).hostID === id && body.path === '/api/session/active') {
        return { status: 200, body: { existing: { type: 'running' } } };
      }
      return mock.handler(name, body);
    });
    const local = desktopHostPool.getOrCreate('local');
    const relay = desktopHostPool.getOrCreate(id);
    const releaseLocal = local.acquire(), releaseRelay = relay.acquire();
    const unregister = registerDesktopHostRuntimeFallback(() => local);
    try {
      const bound = hoisted.rt.signal(relay);
      const running = hoisted.rt.computed(() => bound().sessionWork().running);
      await flushMicrotasks(30);
      expect(relay.ready()).toBe(true);
      expect([...running()]).toEqual(['existing']);
      const envelope = { key: `global:${id}`, expectedHost };
      const frame = (sessionID: string, type: string) => JSON.stringify({
        payload: { type: 'yuri:session-work', properties: { type, properties: { sessionID } } },
      });
      hoisted.rt.host.emit('runtime.event', { ...envelope, data: frame('next', 'session.execution.started') });
      await flushMicrotasks();
      expect([...running()]).toEqual(['existing', 'next']);
      bound.set(local);
      expect(running().size).toBe(0);
      bound.set(relay);
      hoisted.rt.host.emit('runtime.event', { ...envelope, expectedHost: { hostID: id, lease: 'old' }, data: frame('next', 'session.execution.succeeded') });
      await flushMicrotasks();
      expect(running().has('next')).toBe(true);
      hoisted.rt.host.emit('runtime.events', { ...envelope, items: ['existing', 'next'].map(s => frame(s, 'session.execution.succeeded')) });
      await flushMicrotasks();
      expect(running().size).toBe(0);
    } finally {
      unregister();
      releaseRelay();
      releaseLocal();
    }
  });

  it('observeHostRuntime delivers only events matching its bound host', async () => {
    const mock = createMultiHostMock();
    hoisted.setCallHandler(mock.handler);

    const localRt = desktopHostPool.getOrCreate('local');
    const sshRt = desktopHostPool.getOrCreate('ssh:prod');
    const releaseLocal = localRt.acquire();
    const releaseSsh = sshRt.acquire();
    await flushMicrotasks();

    const localChanges = vi.fn();
    const localEvents: string[] = [];
    const sshEvents: string[] = [];

    const stopLocalObs = observeHostRuntime(localRt, localChanges, ev => localEvents.push(ev.type));
    const stopSshObs = observeHostRuntime(sshRt, () => {}, ev => sshEvents.push(ev.type));

    hoisted.rt.host.emit('runtime.event', {
      key: 'global:local',
      expectedHost: { hostID: 'local', lease: 'lease-local-1' },
      data: JSON.stringify({ type: 'yuri:session-index-changed' }),
    });

    hoisted.rt.host.emit('runtime.event', {
      key: 'global:ssh:prod',
      expectedHost: { hostID: 'ssh:prod', lease: 'lease-ssh-1' },
      data: JSON.stringify({ type: 'yuri:project-order-changed' }),
    });

    expect(localEvents).toEqual(['yuri:session-index-changed']);
    expect(sshEvents).toEqual(['yuri:project-order-changed']);

    await vi.advanceTimersByTimeAsync(150);
    expect(localChanges).toHaveBeenCalledTimes(1);

    stopLocalObs();
    stopSshObs();
    releaseLocal();
    releaseSsh();
  });

  it('bootstraps and syncs session unread independently per host and across multiple desktop windows', async () => {
    const baseMock = createMultiHostMock();
    let localUnread = {
      revision: 1,
      sessions: {
        'local-s1': { directory: '/local/app', unreadCount: 1, manual: false, hasError: false, revision: 1 },
      },
    };
    let sshUnread = {
      revision: 1,
      sessions: {
        'ssh-s1': { directory: '/srv/prod', unreadCount: 1, manual: true, hasError: false, revision: 1 },
      },
    };
    const unreadWrites: Array<{ hostID: string; path: string; body: unknown }> = [];

    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request') {
        const expectedHost = body.expectedHost as { hostID?: string } | undefined;
        const hostID = expectedHost?.hostID ?? '';
        const reqPath = String(body.path ?? '');
        const method = String(body.method ?? 'GET');
        if (reqPath === '/api/yuri/session-unread' && method === 'GET') {
          return { status: 200, body: hostID === 'local' ? localUnread : sshUnread };
        }
        if (reqPath.startsWith('/api/yuri/session-unread/') && method === 'PUT') {
          unreadWrites.push({ hostID, path: reqPath, body: body.body });
          const sid = decodeURIComponent(reqPath.slice('/api/yuri/session-unread/'.length));
          const reqBody = body.body as { unread?: boolean };
          if (hostID === 'local') {
            const nextRev = localUnread.revision + 1;
            localUnread = {
              revision: nextRev,
              sessions: {
                ...localUnread.sessions,
                [sid]: {
                  directory: '/local/app',
                  unreadCount: reqBody.unread ? 1 : 0,
                  manual: Boolean(reqBody.unread),
                  hasError: false,
                  revision: nextRev,
                },
              },
            };
            return { status: 200, body: localUnread };
          }
          const nextRev = sshUnread.revision + 1;
          sshUnread = {
            revision: nextRev,
            sessions: {
              ...sshUnread.sessions,
              [sid]: {
                directory: '/srv/prod',
                unreadCount: reqBody.unread ? 1 : 0,
                manual: Boolean(reqBody.unread),
                hasError: false,
                revision: nextRev,
              },
            },
          };
          return { status: 200, body: sshUnread };
        }
      }
      return baseMock.handler(name, body);
    });

    const localRt = desktopHostPool.getOrCreate('local');
    const sshRt = desktopHostPool.getOrCreate('ssh:prod');
    const releaseLocal1 = localRt.acquire();
    const releaseLocal2 = localRt.acquire();
    const releaseSsh = sshRt.acquire();
    await flushMicrotasks(16);

    const localKey = JSON.stringify([localRt.epoch(), 'local']);
    const sshKey = JSON.stringify([sshRt.epoch(), 'ssh:prod']);

    // Both hosts bootstrap unread independently; activating ssh:prod never retires local.
    expect(localRt.attention.snapshot(localKey).unseenBySession).toEqual({ 'local-s1': 1 });
    expect(sshRt.attention.snapshot(sshKey).unseenBySession).toEqual({ 'ssh-s1': 1 });

    // Closing one of two windows sharing the same host preserves unread sync for the remaining window.
    releaseLocal2();
    await flushMicrotasks();

    // Window 1 views local-s1 -> writes PUT unread:false to local host.
    localRt.attention.setViewedSession(localKey, 'local-s1', 'main');
    await flushMicrotasks(16);
    expect(unreadWrites).toContainEqual({
      hostID: 'local',
      path: '/api/yuri/session-unread/local-s1',
      body: { unread: false, expectedRevision: 1 },
    });
    expect(localRt.attention.snapshot(localKey).unseenBySession).toEqual({});
    // ssh:prod remains untouched.
    expect(sshRt.attention.snapshot(sshKey).unseenBySession).toEqual({ 'ssh-s1': 1 });

    // Unfocusing window 1 (viewer 'main' -> null) prevents auto-clearing new remote completions while unfocused.
    localRt.attention.setViewedSession(localKey, null, 'main');
    localUnread = {
      revision: 3,
      sessions: {
        'local-s1': { directory: '/local/app', unreadCount: 1, manual: false, hasError: false, revision: 3 },
      },
    };
    hoisted.rt.host.emit('runtime.event', {
      key: 'global:local',
      expectedHost: { hostID: 'local', lease: 'lease-local-1' },
      data: JSON.stringify({ type: 'yuri:session-unread-changed', properties: { revision: 3, occurredAt: 100 } }),
    });
    await flushMicrotasks(16);
    expect(localRt.attention.snapshot(localKey).unseenBySession).toEqual({ 'local-s1': 1 });

    // Refocusing window 1 on local-s1 acknowledges revision 3 on the Host.
    localRt.attention.setViewedSession(localKey, 'local-s1', 'main');
    await flushMicrotasks(16);
    expect(unreadWrites).toContainEqual({
      hostID: 'local',
      path: '/api/yuri/session-unread/local-s1',
      body: { unread: false, expectedRevision: 3 },
    });
    expect(localRt.attention.snapshot(localKey).unseenBySession).toEqual({});

    // Explicit mark unread writes PUT { unread: true } to the Host.
    localRt.attention.markSessionUnread(localKey, 'local-s1');
    await flushMicrotasks(16);
    expect(unreadWrites).toContainEqual({
      hostID: 'local',
      path: '/api/yuri/session-unread/local-s1',
      body: { unread: true },
    });
    expect(localRt.attention.snapshot(localKey).unseenBySession).toEqual({ 'local-s1': 1 });

    releaseLocal1();
    releaseSsh();
  });

  it('forwards lazy children getter and reactive host accessor through HostRuntimeProvider, and resolves fallback outside synchronous context', async () => {
    const mock = createMultiHostMock();
    hoisted.setCallHandler(mock.handler);

    const localRt = desktopHostPool.getOrCreate('local');
    const sshRt = desktopHostPool.getOrCreate('ssh:prod');
    const releaseLocal = localRt.acquire();
    const releaseSsh = sshRt.acquire();
    await flushMicrotasks();

    // Verify HostRuntimeProvider does not eagerly read props.children before pushing context.
    let currentRuntime: typeof localRt | null = null;
    const providerProps = {
      value: () => currentRuntime,
      get children() {
        return (() => ({
          initialId: useHostRuntime()?.connectionId ?? null,
          readNow: () => ({
            id: useHostRuntime()?.connectionId ?? null,
            sessions: app.sessions().map(s => s.id),
          }),
        })) as any;
      },
    };
    const rendered = HostRuntimeProvider(providerProps) as unknown as {
      initialId: string | null;
      readNow: () => { id: string | null; sessions: string[] };
    };
    expect(rendered.initialId).toBeNull();

    // Switching the reactive accessor transitions HostRuntimeContext consumers without remounting.
    currentRuntime = sshRt;
    const insideAfterSwitch = HostRuntimeProvider({
      value: () => currentRuntime,
      children: (() => ({
        id: useHostRuntime()?.connectionId ?? null,
        sessions: app.sessions().map(s => s.id),
      })) as any,
    }) as unknown as { id: string | null; sessions: string[] };
    expect(insideAfterSwitch).toEqual({ id: 'ssh:prod', sessions: ['ses-prod-1'] });

    // Outside synchronous HostRuntimeProvider, registered fallback resolves the active desktop host,
    // while explicit runWithHostRuntime still takes precedence.
    expect(useHostRuntime()).toBeNull();
    const unregister = registerDesktopHostRuntimeFallback(() => localRt);
    try {
      expect(useHostRuntime()?.connectionId).toBe('local');
      expect(epoch()).toBe(localRt.epoch());
      expect(runWithHostRuntime(sshRt, () => useHostRuntime()?.connectionId)).toBe('ssh:prod');
    } finally {
      unregister();
    }
    expect(useHostRuntime()).toBeNull();

    releaseLocal();
    releaseSsh();
  });

  it('waits for index membership when a new Relay chat title arrives first', async () => {
    const mock = createMultiHostMock();
    mock.conns.set('local', { ...mock.conns.get('local')!, transport: 'relay' });
    const target = { id: 'early', directory: '/repo', title: 'New session' };
    let rows: Array<{ id: string; title: string; time: { updated: number } }> = [];
    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request' && body.path === '/api/yuri/session-index') {
        return { status: 200, body: { available: true, directories: [{ directory: target.directory, sessions: rows }] } };
      }
      return mock.handler(name, body);
    });
    const rt = desktopHostPool.getOrCreate('local');
    const release = rt.acquire();
    await flushMicrotasks(40);
    rt.adoptSessionTitle!(rt.runtimeScope()!, target, 'Generated', 2000);
    await rt.refresh();
    expect(rt.sessions()).toHaveLength(0);
    rows = [{ id: target.id, title: target.title, time: { updated: 1000 } }];
    await rt.refresh();
    expect(rt.sessions()[0]?.title).toBe('Generated');
    rows = [{ id: target.id, title: 'Generated', time: { updated: 2000 } }];
    await rt.refresh();
    rows = [{ id: target.id, title: 'Renamed', time: { updated: 3000 } }];
    await rt.refresh();
    expect(rt.sessions()[0]?.title).toBe('Renamed');
    release();
  });

  it('keeps a Relay chat title across late index and work events until a newer rename arrives', async () => {
    const mock = createMultiHostMock();
    mock.conns.set('local', { ...mock.conns.get('local')!, transport: 'relay' });
    hoisted.setCallHandler(mock.handler);
    const rt = desktopHostPool.getOrCreate('local');
    const release = rt.acquire();
    await flushMicrotasks(40);
    const original = rt.sessions()[0]!;
    const scope = rt.runtimeScope()!;
    const adopt = (title: string, updated: number, lease = scope) =>
      rt.adoptSessionTitle!(lease, original, title, updated);
    adopt('Retired', 2000, { ...scope, lease: 'retired' });
    expect(rt.sessions()[0]).toBe(original);
    adopt('Generated', 2000);
    const confirmed = rt.sessions();
    expect(confirmed[0]).toEqual({ ...original, title: 'Generated' });
    adopt('Generated', 2000);
    adopt('Late detail', 1500);
    await rt.refresh();
    expect(rt.sessions()).toBe(confirmed);
    const emit = (title: string, updated: number) => hoisted.rt.host.emit('runtime.event', {
      key: 'global:local', expectedHost: scope,
      data: JSON.stringify({ type: 'yuri:session-work', properties: {
        type: 'session.updated', properties: { info: { id: original.id, title, time: { updated } } },
      } }),
    });
    emit(original.title, original.updated);
    expect(rt.sessions()).toBe(confirmed);
    emit('Manual rename', 3000);
    expect(rt.sessions()[0]?.title).toBe('Manual rename');
    release();
  });

  it('applies live yuri:session-metadata and session.renamed immediately and preserves them across in-flight session-index refreshes', async () => {
    const baseMock = createMultiHostMock();
    let releaseIndexFetch: (() => void) | null = null;
    let blockNextIndex = false;

    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request' && body.path === '/api/yuri/session-index' && blockNextIndex) {
        blockNextIndex = false;
        await new Promise<void>(resolve => {
          releaseIndexFetch = resolve;
        });
      }
      return baseMock.handler(name, body);
    });

    const localRt = desktopHostPool.getOrCreate('local');
    const releaseLocal = localRt.acquire();
    await flushMicrotasks(24);

    expect(localRt.sessions().find(s => s.id === 'ses-local-1')?.title).toBe('Local Session');

    // Start a session-index refresh, then emit live yuri:session-metadata while the HTTP read is still in flight.
    blockNextIndex = true;
    const inflight = localRt.refresh();
    await flushMicrotasks(24);

    const deadline = Date.now() + 60_000;
    hoisted.rt.host.emit('runtime.event', {
      key: 'global:local',
      expectedHost: { hostID: 'local', lease: 'lease-local-1' },
      data: JSON.stringify({
        type: 'yuri:session-metadata',
        properties: {
          sessionID: 'ses-local-1',
          metadata: { yuri: { titleRefresh: { isGenerating: true, generationExpiresAt: deadline } } },
        },
      }),
    });

    expect(localRt.sessions().find(s => s.id === 'ses-local-1')?.metadata).toMatchObject({
      yuri: { titleRefresh: { isGenerating: true, generationExpiresAt: deadline } },
    });

    // When the stale in-flight session-index response completes, live metadata must remain intact.
    releaseIndexFetch?.();
    await inflight;
    expect(localRt.sessions().find(s => s.id === 'ses-local-1')?.metadata).toMatchObject({
      yuri: { titleRefresh: { isGenerating: true, generationExpiresAt: deadline } },
    });

    // Completion events update the title and clear isGenerating immediately.
    hoisted.rt.host.emit('runtime.event', {
      key: 'global:local',
      expectedHost: { hostID: 'local', lease: 'lease-local-1' },
      data: JSON.stringify({
        type: 'session.renamed',
        properties: { sessionID: 'ses-local-1', title: 'AI 摘要完成' },
      }),
    });
    hoisted.rt.host.emit('runtime.event', {
      key: 'global:local',
      expectedHost: { hostID: 'local', lease: 'lease-local-1' },
      data: JSON.stringify({
        type: 'yuri:session-metadata',
        properties: { sessionID: 'ses-local-1', metadata: { yuri: { titleRefresh: {} } } },
      }),
    });

    const settled = localRt.sessions().find(s => s.id === 'ses-local-1');
    expect(settled?.title).toBe('AI 摘要完成');
    expect((settled?.metadata?.yuri as { titleRefresh?: { isGenerating?: unknown } } | undefined)?.titleRefresh?.isGenerating).toBeUndefined();

    releaseLocal();
  });

  it('delivers global:<connectionId> yuri:session-order-changed and batched runtime.events to createRuntimeEvent on desktop', async () => {
    const mock = createMultiHostMock();
    hoisted.setCallHandler(mock.handler);
    const { createRuntimeEvent } = await import('./kit/primitives');
    const localRt = desktopHostPool.getOrCreate('local');
    const sshRt = desktopHostPool.getOrCreate('ssh:prod');
    const releaseLocal = localRt.acquire();
    const releaseSsh = sshRt.acquire();
    await flushMicrotasks();

    const received: string[] = [];
    const activeHost = hoisted.rt.signal(localRt);
    const unregister = registerDesktopHostRuntimeFallback(() => activeHost());
    try {
      createRuntimeEvent({ events: ['yuri:session-order-changed', 'reconnected'], debounceMs: 0 }, events => {
        received.push(...events.map(e => e.type));
      });

      // Single runtime.event on global:local arrives normalized as 'global'.
      hoisted.rt.host.emit('runtime.event', {
        key: 'global:local',
        expectedHost: { hostID: 'local', lease: 'lease-local-1' },
        data: JSON.stringify({ type: 'yuri:session-order-changed', properties: { occurredAt: 100 } }),
      });
      // Batched runtime.events on global:local also arrives.
      hoisted.rt.host.emit('runtime.events', {
        key: 'global:local',
        expectedHost: { hostID: 'local', lease: 'lease-local-1' },
        items: [JSON.stringify({ type: 'yuri:session-order-changed', properties: { occurredAt: 200 } })],
      });
      // Another host's event is isolated and not delivered to the local window subscriber.
      hoisted.rt.host.emit('runtime.event', {
        key: 'global:ssh:prod',
        expectedHost: { hostID: 'ssh:prod', lease: 'lease-ssh-1' },
        data: JSON.stringify({ type: 'yuri:session-order-changed', properties: { occurredAt: 300 } }),
      });

      expect(received).toEqual(['yuri:session-order-changed', 'yuri:session-order-changed']);
    } finally {
      unregister();
      releaseLocal();
      releaseSsh();
    }
  });

  it('hydrates persisted model/agent catalog into nativeCatalogCache when activating a desktop host', async () => {
    const { nativeCatalogCache } = await import('./catalog-cache');
    const { catalogHydrationRevision, stableCatalogScope } = await import('./catalog-persistence');
    nativeCatalogCache.clear();

    const hydratedConn = { ...localConn, id: 'cold-local', authorizationID: 'auth-cold-hydrate' };
    const scope = stableCatalogScope(hydratedConn)!;
    const partitionKey = JSON.stringify([hydratedConn.id, hydratedConn.authorizationID]);
    const storageKey = `nsh:catalog-cache:v1:${encodeURIComponent(partitionKey)}`;
    hoisted.rt.Storage._map.set(
      storageKey,
      JSON.stringify({
        version: 1,
        savedAt: Date.now(),
        scopes: {
          [scope]: {
            preferences: {
              recentModels: [{ providerID: 'codex', modelID: 'gpt-6.2-sol', variant: 'high' }],
            },
            directories: {
              '/local/app': {
                updatedAt: Date.now(),
                providers: {
                  providers: [{ id: 'codex', name: 'Codex', models: { 'gpt-6.2-sol': { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' } } }],
                  partial: false,
                  complete: true,
                },
                agents: [{ id: 'build', name: 'build', displayName: 'Build', mode: 'primary' }],
              },
            },
            sessions: {},
          },
        },
      }),
    );

    const revBefore = catalogHydrationRevision();
    const baseMock = createMultiHostMock();
    hoisted.setCallHandler(async (name, body) => {
      if (name === 'connection.activate' && body.id === hydratedConn.id) {
        return {
          connection: hydratedConn,
          runtimeScope: { hostID: hydratedConn.id, lease: 'lease-cold-1' },
        };
      }
      return baseMock.handler(name, body);
    });

    const coldRt = desktopHostPool.getOrCreate(hydratedConn.id);
    const releaseCold = coldRt.acquire();
    await flushMicrotasks(16);

    expect(catalogHydrationRevision()).toBeGreaterThan(revBefore);
    expect(nativeCatalogCache.peek(JSON.stringify([scope, null, 'preferences']))).toEqual({
      recentModels: [{ providerID: 'codex', modelID: 'gpt-6.2-sol', variant: 'high' }],
    });
    expect(nativeCatalogCache.peek(JSON.stringify([scope, '/local/app', 'providers']))).toMatchObject({
      complete: true,
      partial: false,
      providers: [{ id: 'codex', name: 'Codex' }],
    });
    expect(nativeCatalogCache.peek(JSON.stringify([scope, '/local/app', 'agents']))).toEqual([
      { id: 'build', name: 'build', displayName: 'Build', mode: 'primary' },
    ]);

    releaseCold();
  });

  it('re-binds reactive hostRuntime subscribers when a pending or disposed connection appears in syncConnections', async () => {
    const mock = createMultiHostMock();
    let localRegistered = false;
    hoisted.setCallHandler(async (name, body) => {
      if (!localRegistered && name === 'connection.activate' && body.id === 'local') {
        throw new Error('connection not found');
      }
      if (!localRegistered && name === 'connection.list') {
        return { connections: [], selected: null, runtimeScope: null, leases: {} };
      }
      return mock.handler(name, body);
    });

    const boundId = hoisted.rt.signal<string | null>('local');
    const hostRuntime = hoisted.rt.computed(() => {
      const id = boundId();
      return id ? desktopHostPool.getOrCreate(id) : null;
    });
    const observed: Array<ReturnType<typeof desktopHostPool.getOrCreate>> = [];
    hoisted.rt.effect(() => {
      const rt = hostRuntime();
      if (!rt) return;
      observed.push(rt);
      const release = rt.acquire();
      hoisted.rt.cleanup(() => release());
    });

    await flushMicrotasks(24);
    const initialRt = observed[0];
    expect(initialRt).toBeDefined();
    // Pending runtime was disposed after initial empty connection.list fallback.
    expect(initialRt!.disposed()).toBe(true);
    expect(initialRt!.connection()).toBeNull();
    // No infinite recreation loop while `local` is still absent.
    expect(observed).toHaveLength(1);

    // Local server finishes booting and registers `local` in native store.
    localRegistered = true;
    desktopHostPool.syncConnections({
      connections: [localConn],
      selected: 'local',
      runtimeScope: { hostID: 'local', lease: 'lease-local-1' },
      leases: { local: { hostID: 'local', lease: 'lease-local-1' } },
    });
    await flushMicrotasks(24);

    const revivedRt = hostRuntime();
    expect(revivedRt).not.toBeNull();
    expect(revivedRt).not.toBe(initialRt);
    expect(revivedRt!.disposed()).toBe(false);
    expect(revivedRt!.connection()?.id).toBe('local');
    expect(revivedRt!.online()).toBe(true);
    expect(revivedRt!.projects().map(p => p.id)).toEqual(['proj-local']);
    expect(observed).toHaveLength(2);
  });

  it('seamlessly reconnects an active SSH host runtime after backgroundUpdate succeeds with rotated lease', async () => {
    const mock = createMultiHostMock();
    let upgradedLease = false;
    hoisted.setCallHandler(async (name, body) => {
      if (name === 'connection.list' && upgradedLease) {
        return {
          connections: [
            localConn,
            { ...sshConn, authorizationID: 'auth-ssh-2' },
          ],
          selected: 'ssh:prod',
          runtimeScope: { hostID: 'ssh:prod', lease: 'lease-ssh-2' },
          leases: {
            local: { hostID: 'local', lease: 'lease-local-1' },
            'ssh:prod': { hostID: 'ssh:prod', lease: 'lease-ssh-2' },
          },
        };
      }
      return mock.handler(name, body);
    });

    const sshRt = desktopHostPool.getOrCreate('ssh:prod');
    const releaseSsh = sshRt.acquire();
    await flushMicrotasks(16);
    expect(sshRt.online()).toBe(true);

    // Simulate remote restart invalidating the old token / disconnecting SSE.
    hoisted.rt.host.emit('runtime.disconnected', {
      key: 'global:ssh:prod',
      expectedHost: { hostID: 'ssh:prod', lease: 'lease-ssh-1' },
      reason: 'unauthorized',
    });
    expect(sshRt.online()).toBe(false);
    expect(sshRt.authExpired()).toBe(true);

    // Native SSH manager completes upgrade and rotates credentials in ConnectionStore.
    upgradedLease = true;
    hoisted.rt.host.emit('desktop.ssh.status', {
      id: 'prod',
      phase: 'connected',
      connectionId: 'ssh:prod',
      remoteVersion: '0.4.0-beta.42',
      backgroundUpdate: { state: 'succeeded', from: '0.4.0-beta.20', to: '0.4.0-beta.42', progress: 100 },
      updatedAt: Date.now(),
    });
    await flushMicrotasks(24);

    expect(sshRt.runtimeScope()).toEqual({ hostID: 'ssh:prod', lease: 'lease-ssh-2' });
    expect(sshRt.authExpired()).toBe(false);
    expect(sshRt.online()).toBe(true);
    expect(mock.calls.some(c => c.name === 'runtime.stream' && (c.body.expectedHost as { lease?: string })?.lease === 'lease-ssh-2')).toBe(true);

    releaseSsh();
  });

  it('shares the existing session-index response with the task center without another read', async () => {
    const base = createMultiHostMock();
    let reads = 0;
    hoisted.setCallHandler(async (name, body) => {
      if (name !== 'runtime.request' || body.path !== '/api/yuri/session-index') return base.handler(name, body);
      reads++;
      const sync = { active: reads === 1, completed: reads === 1 ? 0 : 1, total: 1,
        pendingDirectories: reads === 1 ? ['/repo'] : [], completedDirectories: reads === 1 ? [] : ['/repo'], failedDirectories: [] };
      return { status: 200, body: { available: true, sync, directories: [{ directory: '/repo', sessions: [] }] } };
    });
    const rt = desktopHostPool.getOrCreate('local');
    const release = rt.acquire();
    try {
      await flushMicrotasks(24);
      expect(rt.indexProgress?.()).toEqual({ active: true, completed: 0, total: 1, pending: 1, failed: 0 });
      expect(reads).toBe(1);
      await rt.refresh();
      expect(rt.indexProgress?.()).toMatchObject({ active: false, completed: 1, total: 1 });
      expect(reads).toBe(2);
    } finally { release(); }
  });

  it('revalidates a complete desktop catalog without revisiting its rows and reloads after local changes', async () => {
    const base = createMultiHostMock();
    const path = '/api/yuri/session-index';
    const calls: string[] = [];
    let reads = 0, partial = false;
    hoisted.setCallHandler(async (name, body) => {
      if (name !== 'runtime.request' || !String(body.path).startsWith(path)) return base.handler(name, body);
      calls.push(String(body.path));
      if (body.path !== path) return { status: 200, body: { available: true, unchanged: true, contentTag: 'v1' } };
      const sessions = Array.from({ length: 20 }, (_, i) => ({
        id: `ses-${i}`, get title() { reads++; return `Session ${i}`; }, time: { updated: i + 1 },
      }));
      return { status: 200, body: { available: true, contentTag: 'v1', partial, pinnedSessionIds: [], directories: [{ directory: '/repo', sessions }] } };
    });
    const rt = desktopHostPool.getOrCreate('local');
    const release = rt.acquire();
    await flushMicrotasks(24);
    const first = rt.sessions(), initial = reads;
    expect(first).toHaveLength(20);
    expect(initial).toBeGreaterThan(0);
    await rt.refresh();
    expect(calls.at(-1)).toBe(`${path}?contentTag=v1`);
    expect(rt.sessions()).toBe(first);
    expect(reads).toBe(initial);
    rt.sessions.set([]);
    await rt.refresh();
    expect(calls.at(-1)).toBe(path);
    expect(rt.sessions()).toHaveLength(20);
    rt.sessionIndexPins.set(['optimistic']);
    partial = true;
    await rt.refresh();
    expect(calls.at(-1)).toBe(path);
    expect(rt.sessionIndexPins()).toEqual([]);
    expect(rt.notificationCatalog().domains.sessions).toBe('failed');
    partial = false;
    await rt.refresh();
    expect(calls.at(-1)).toBe(path);
    expect(rt.notificationCatalog().domains.sessions).toBe('complete');
    release();
  });

  it('replays live changes when the displayed catalog changes during a tag check', async () => {
    const base = createMultiHostMock();
    const path = '/api/yuri/session-index';
    let releaseCheck: (() => void) | undefined;
    let fullReads = 0;
    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request' && body.path === `${path}?contentTag=v1`) {
        await new Promise<void>(resolve => { releaseCheck = resolve; });
        return { status: 200, body: { available: true, unchanged: true, contentTag: 'v1' } };
      }
      if (name === 'runtime.request' && body.path === path) {
        fullReads++;
        return { status: 200, body: { available: true, contentTag: 'v1', directories: [
          { directory: '/repo', sessions: [{ id: 'ses-local-1', title: 'Before', time: { updated: 1 } }] },
        ] } };
      }
      return base.handler(name, body);
    });
    const rt = desktopHostPool.getOrCreate('local');
    const release = rt.acquire();
    await flushMicrotasks(24);
    const refresh = rt.refresh();
    await flushMicrotasks(24);
    expect(releaseCheck).toBeDefined();
    hoisted.rt.host.emit('runtime.event', {
      key: 'global:local', expectedHost: { hostID: 'local', lease: 'lease-local-1' },
      data: JSON.stringify({ type: 'session.renamed', properties: { sessionID: 'ses-local-1', title: 'After' } }),
    });
    releaseCheck!();
    await refresh;
    expect(fullReads).toBe(2);
    expect(rt.sessions()[0]?.title).toBe('After');
    release();
  });

  it('syncs sessionIndexPins across yuri:session-index-changed events and hydrates older pinned sessions missing from directory heads', async () => {
    const baseMock = createMultiHostMock();
    let serverPins = ['ses-local-1'];
    let revision = 1;

    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request') {
        const expectedHost = body.expectedHost as { hostID?: string } | undefined;
        const reqPath = String(body.path ?? '');
        if (expectedHost?.hostID === 'local' && reqPath.startsWith('/api/yuri/session-index')) {
          if (reqPath === '/api/yuri/session-index/session/ses-old-mobile-pin') {
            return {
              status: 200,
              body: {
                available: true,
                session: {
                  id: 'ses-old-mobile-pin',
                  title: 'Older Mobile Pinned Session',
                  directory: '/Users/dev/local-repo',
                  time: { created: 100, updated: 200 },
                },
              },
            };
          }
          if (reqPath === '/api/yuri/session-index' || reqPath.startsWith('/api/yuri/session-index?')) {
            return {
              status: 200,
              body: {
                available: true,
                contentTag: `tag-v${revision}`,
                supportsTaskSettle: true,
                pinnedSessionIds: serverPins,
                directories: [
                  {
                    directory: '/Users/dev/local-repo',
                    sessions: [{ id: 'ses-local-1', title: 'Local Session', time: { updated: 1000 } }],
                  },
                ],
              },
            };
          }
        }
      }
      return baseMock.handler(name, body);
    });

    const localRt = desktopHostPool.getOrCreate('local');
    const release = localRt.acquire();
    await flushMicrotasks(24);
    expect(localRt.sessionIndexPins()).toEqual(['ses-local-1']);

    // Another client (e.g. mobile) pins an older session outside the head page and unpins ses-local-1.
    serverPins = ['ses-old-mobile-pin'];
    revision = 2;
    hoisted.rt.host.emit('runtime.event', {
      key: 'global:local',
      expectedHost: { hostID: 'local', lease: 'lease-local-1' },
      data: JSON.stringify({ type: 'yuri:session-index-changed', properties: { revision: 2, occurredAt: 2000 } }),
    });
    await vi.advanceTimersByTimeAsync(400);
    await flushMicrotasks(24);

    expect(localRt.sessionIndexPins()).toEqual(['ses-old-mobile-pin']);
    expect(localRt.sessions().map(s => s.id)).toContain('ses-old-mobile-pin');
    expect(localRt.sessions().find(s => s.id === 'ses-old-mobile-pin')?.title).toBe('Older Mobile Pinned Session');

    // Mobile unpins it; desktop clears it on the next index event without local resurrection.
    serverPins = [];
    revision = 3;
    hoisted.rt.host.emit('runtime.event', {
      key: 'global:local',
      expectedHost: { hostID: 'local', lease: 'lease-local-1' },
      data: JSON.stringify({ type: 'yuri:session-index-changed', properties: { revision: 3, occurredAt: 3000 } }),
    });
    await vi.advanceTimersByTimeAsync(400);
    await flushMicrotasks(24);

    expect(localRt.sessionIndexPins()).toEqual([]);

    release();
  });

  it('keeps SSH unread markSessionViewed and markSessionUnread working after desktop.ssh.status recovery on same or rotated lease', async () => {
    const baseMock = createMultiHostMock();
    let rotated = false;
    let sshUnread = {
      revision: 1,
      sessions: {
        'ssh-s1': { directory: '/srv/prod', unreadCount: 1, manual: false, hasError: false, revision: 1 },
      },
    };
    const unreadWrites: Array<{ hostID: string; lease: string; path: string; body: unknown }> = [];

    hoisted.setCallHandler(async (name, body) => {
      if (name === 'connection.list' && rotated) {
        return {
          connections: [
            localConn,
            { ...sshConn, url: 'http://127.0.0.1:60341', authorizationID: 'auth-ssh-2' },
          ],
          selected: 'local',
          runtimeScope: { hostID: 'local', lease: 'lease-local-1' },
          leases: {
            local: { hostID: 'local', lease: 'lease-local-1' },
            'ssh:prod': { hostID: 'ssh:prod', lease: 'lease-ssh-2' },
          },
        };
      }
      if (name === 'runtime.request') {
        const expectedHost = body.expectedHost as { hostID?: string; lease?: string } | undefined;
        const hostID = expectedHost?.hostID ?? '';
        const lease = expectedHost?.lease ?? '';
        const reqPath = String(body.path ?? '');
        const method = String(body.method ?? 'GET');
        if (hostID === 'ssh:prod' && reqPath === '/api/yuri/session-unread' && method === 'GET') {
          return { status: 200, body: sshUnread };
        }
        if (hostID === 'ssh:prod' && reqPath.startsWith('/api/yuri/session-unread/') && method === 'PUT') {
          unreadWrites.push({ hostID, lease, path: reqPath, body: body.body });
          const sid = decodeURIComponent(reqPath.slice('/api/yuri/session-unread/'.length));
          const reqBody = body.body as { unread?: boolean; expectedRevision?: number };
          const cur = sshUnread.sessions[sid as keyof typeof sshUnread.sessions];
          if (!reqBody.unread && cur && reqBody.expectedRevision !== cur.revision) {
            return { status: 200, body: sshUnread };
          }
          const nextRev = sshUnread.revision + 1;
          sshUnread = {
            revision: nextRev,
            sessions: {
              ...sshUnread.sessions,
              [sid]: {
                directory: '/srv/prod',
                unreadCount: reqBody.unread ? 1 : 0,
                manual: Boolean(reqBody.unread),
                hasError: false,
                revision: nextRev,
              },
            },
          };
          return { status: 200, body: sshUnread };
        }
      }
      return baseMock.handler(name, body);
    });

    const sshRt = desktopHostPool.getOrCreate('ssh:prod');
    const releaseSsh = sshRt.acquire();
    await flushMicrotasks(16);

    const key1 = JSON.stringify([sshRt.epoch(), 'ssh:prod']);
    expect(sshRt.attention.snapshot(key1).unseenBySession).toEqual({ 'ssh-s1': 1 });

    // Case 1: Transient disconnect + desktop.ssh.status reconnect on the SAME lease (recoverTransport).
    hoisted.rt.host.emit('runtime.disconnected', {
      key: 'global:ssh:prod',
      expectedHost: { hostID: 'ssh:prod', lease: 'lease-ssh-1' },
      reason: 'eof',
    });
    hoisted.rt.host.emit('desktop.ssh.status', {
      id: 'prod',
      phase: 'connected',
      connectionId: 'ssh:prod',
      updatedAt: Date.now(),
    });
    await flushMicrotasks(24);

    const keyAfterSameLease = JSON.stringify([sshRt.epoch(), 'ssh:prod']);
    expect(sshRt.attention.snapshot(keyAfterSameLease).unseenBySession).toEqual({ 'ssh-s1': 1 });
    sshRt.attention.markSessionViewed(keyAfterSameLease, 'ssh-s1');
    await flushMicrotasks(16);
    expect(unreadWrites).toContainEqual({
      hostID: 'ssh:prod',
      lease: 'lease-ssh-1',
      path: '/api/yuri/session-unread/ssh-s1',
      body: { unread: false, expectedRevision: 1 },
    });
    expect(sshRt.attention.snapshot(keyAfterSameLease).unseenBySession).toEqual({});

    // Re-mark unread, then simulate SSH tunnel reconnect with a rotated lease + URL.
    sshRt.attention.markSessionUnread(keyAfterSameLease, 'ssh-s1');
    await flushMicrotasks(16);
    expect(sshRt.attention.snapshot(keyAfterSameLease).unseenBySession).toEqual({ 'ssh-s1': 1 });

    hoisted.rt.host.emit('runtime.disconnected', {
      key: 'global:ssh:prod',
      expectedHost: { hostID: 'ssh:prod', lease: 'lease-ssh-1' },
      reason: 'eof',
    });
    rotated = true;
    const streamCallsBefore = baseMock.calls.filter(
      c => c.name === 'runtime.stream' && (c.body.expectedHost as { lease?: string })?.lease === 'lease-ssh-2',
    ).length;
    hoisted.rt.host.emit('desktop.ssh.status', {
      id: 'prod',
      phase: 'connected',
      connectionId: 'ssh:prod',
      updatedAt: Date.now(),
    });
    await flushMicrotasks(24);

    const streamCallsAfter = baseMock.calls.filter(
      c => c.name === 'runtime.stream' && (c.body.expectedHost as { lease?: string })?.lease === 'lease-ssh-2',
    ).length;
    expect(streamCallsAfter - streamCallsBefore).toBe(1);

    const keyAfterRotate = JSON.stringify([sshRt.epoch(), 'ssh:prod']);
    expect(sshRt.attention.snapshot(keyAfterRotate).unseenBySession).toEqual({ 'ssh-s1': 1 });
    sshRt.attention.markSessionViewed(keyAfterRotate, 'ssh-s1');
    await flushMicrotasks(16);
    expect(unreadWrites).toContainEqual({
      hostID: 'ssh:prod',
      lease: 'lease-ssh-2',
      path: '/api/yuri/session-unread/ssh-s1',
      body: { unread: false, expectedRevision: 3 },
    });
    expect(sshRt.attention.snapshot(keyAfterRotate).unseenBySession).toEqual({});

    releaseSsh();
  });

  it('activates attention scope before flushing reactive epoch/connection updates so an already-open SSH session is marked read on connect', async () => {
    const baseMock = createMultiHostMock();
    let sshUnread = {
      revision: 5,
      sessions: {
        'ssh-s1': { directory: '/srv/prod', unreadCount: 2, manual: false, hasError: false, revision: 5 },
      },
    };
    const unreadWrites: Array<{ path: string; body: unknown }> = [];

    hoisted.setCallHandler(async (name, body) => {
      if (name === 'runtime.request') {
        const expectedHost = body.expectedHost as { hostID?: string } | undefined;
        const reqPath = String(body.path ?? '');
        const method = String(body.method ?? 'GET');
        if (expectedHost?.hostID === 'ssh:prod' && reqPath === '/api/yuri/session-unread' && method === 'GET') {
          return { status: 200, body: sshUnread };
        }
        if (expectedHost?.hostID === 'ssh:prod' && reqPath === '/api/yuri/session-unread/ssh-s1' && method === 'PUT') {
          unreadWrites.push({ path: reqPath, body: body.body });
          sshUnread = {
            revision: 6,
            sessions: {
              'ssh-s1': { directory: '/srv/prod', unreadCount: 0, manual: false, hasError: false, revision: 6 },
            },
          };
          return { status: 200, body: sshUnread };
        }
      }
      return baseMock.handler(name, body);
    });

    const sshRt = desktopHostPool.getOrCreate('ssh:prod');
    // Mirror DesktopSidebar's viewed-session effect running synchronously when epoch/connection/runtimeScope updates.
    hoisted.rt.effect(() => {
      sshRt.runtimeScope();
      const id = sshRt.connection()?.id;
      if (!id) return;
      const scopeKey = JSON.stringify([sshRt.epoch(), id]);
      sshRt.attention.setViewedSession(scopeKey, 'ssh-s1', 'main-2');
    });

    const releaseSsh = sshRt.acquire();
    await flushMicrotasks(24);

    const key = JSON.stringify([sshRt.epoch(), 'ssh:prod']);
    expect(unreadWrites).toContainEqual({
      path: '/api/yuri/session-unread/ssh-s1',
      body: { unread: false, expectedRevision: 5 },
    });
    expect(sshRt.attention.snapshot(key).unseenBySession).toEqual({});

    releaseSsh();
  });

  it('keeps a second SSH window chat editable and live when the first SSH connection rotates port/lease and triggers loadConnections()', async () => {
    let sshAUrl = 'http://127.0.0.1:51001';
    let sshALease = 'lease-ssh-a-1';
    const sshAConn = (): Connection => ({
      id: 'ssh:alpha',
      label: 'Alpha SSH',
      url: sshAUrl,
      lastUsedAt: 200,
      transport: 'ssh',
      sshHostId: 'alpha',
      authorizationID: 'auth-alpha-stable',
    });
    const sshBConn: Connection = {
      id: 'ssh:beta',
      label: 'Beta SSH',
      url: 'http://127.0.0.1:52001',
      lastUsedAt: 200,
      transport: 'ssh',
      sshHostId: 'beta',
      authorizationID: 'auth-beta-stable',
    };
    const buildSnapshot = () => ({
      connections: [sshAConn(), sshBConn],
      selected: 'ssh:alpha',
      runtimeScope: { hostID: 'ssh:alpha', lease: sshALease },
      leases: {
        'ssh:alpha': { hostID: 'ssh:alpha', lease: sshALease },
        'ssh:beta': { hostID: 'ssh:beta', lease: 'lease-ssh-b-1' },
      },
    });

    hoisted.setCallHandler(async (name, body) => {
      if (name === 'connection.list') return buildSnapshot();
      if (name === 'connection.activate') {
        const id = String(body.id ?? '');
        const snap = buildSnapshot();
        const conn = snap.connections.find(c => c.id === id) ?? null;
        const scope = snap.leases[id as keyof typeof snap.leases] ?? null;
        return { connection: conn, runtimeScope: scope, snapshot: snap };
      }
      if (name === 'runtime.stream' || name === 'runtime.stop') return {};
      if (name === 'runtime.request') {
        const reqPath = String(body.path ?? '');
        if (reqPath === '/api/projects') return { status: 200, body: { projects: [] } };
        if (reqPath.startsWith('/api/yuri/session-index')) return { status: 200, body: { sessions: [], total: 0 } };
        if (reqPath === '/api/session/active') return { status: 200, body: { sessions: [] } };
        if (reqPath === '/api/yuri/session-unread') return { status: 200, body: { revision: 1, sessions: {} } };
        if (reqPath.startsWith('/api/session/')) {
          if (reqPath.includes('/message')) return { status: 200, body: { messages: [] } };
          if (reqPath.includes('/inbox')) return { status: 200, body: { items: [] } };
          if (reqPath.includes('/permission')) return { status: 200, body: { permissions: [] } };
          if (reqPath.includes('/form')) return { status: 200, body: { forms: [] } };
          return { status: 200, body: { id: 'ses-1', title: 'Session', directory: '/srv/work' } };
        }
        return { status: 200, body: {} };
      }
      return {};
    });

    await loadConnections();
    desktopHostPool.syncConnections(buildSnapshot());

    const rtA = desktopHostPool.getOrCreate('ssh:alpha');
    const rtB = desktopHostPool.getOrCreate('ssh:beta');
    const releaseA = rtA.acquire();
    const releaseB = rtB.acquire();
    await flushMicrotasks(24);

    const chatA = runWithHostRuntime(rtA, () =>
      createChat({ kind: 'session', id: 'ses-a', title: 'Alpha Chat', directory: '/srv/alpha' }),
    );
    const chatB = runWithHostRuntime(rtB, () =>
      createChat({ kind: 'session', id: 'ses-b', title: 'Beta Chat', directory: '/srv/beta' }),
    );
    await flushMicrotasks(16);

    expect(chatA.authorityRetired()).toBe(false);
    expect(chatB.authorityRetired()).toBe(false);
    expect(chatB.setDraftText('before reconnect')).toBe(true);
    expect(chatB.draft()).toBe('before reconnect');

    // Simulate ssh:alpha tunnel reconnecting on a new loopback port & rotated lease (same authorizationID),
    // followed by loadConnections() (as triggered by SSH panel / window switch / lifecycle resume).
    sshAUrl = 'http://127.0.0.1:51999';
    sshALease = 'lease-ssh-a-2';
    await loadConnections();
    desktopHostPool.syncConnections(buildSnapshot());
    await flushMicrotasks(24);

    // Window B (ssh:beta) was NOT affected: its chat must NOT be retired by singleton adoptConnections().
    expect(chatB.authorityRetired()).toBe(false);
    expect(chatB.setDraftText('still editable after alpha reconnect')).toBe(true);
    expect(chatB.draft()).toBe('still editable after alpha reconnect');

    // Window A's old chat instance explicitly reports authorityRetired() === true so the shell/banner can remount it,
    // and a remounted chat on rtA is immediately editable again.
    expect(chatA.authorityRetired()).toBe(true);
    const chatARemounted = runWithHostRuntime(rtA, () =>
      createChat({ kind: 'session', id: 'ses-a', title: 'Alpha Chat', directory: '/srv/alpha' }),
    );
    await flushMicrotasks(16);
    expect(chatARemounted.authorityRetired()).toBe(false);
    expect(chatARemounted.setDraftText('typed after remount')).toBe(true);
    expect(chatARemounted.draft()).toBe('typed after remount');

    chatA.dispose();
    chatARemounted.dispose();
    chatB.dispose();
    releaseA();
    releaseB();
  });

  it('recovers active remote global and chat streams on desktop.system.resume even when online was still true', async () => {
    const baseMock = createMultiHostMock();
    hoisted.setCallHandler(baseMock.handler);

    const localRt = desktopHostPool.getOrCreate('local');
    const remoteRt = desktopHostPool.getOrCreate('ssh:prod');
    const releaseLocal = localRt.acquire();
    const releaseRemote = remoteRt.acquire();
    await flushMicrotasks(24);

    expect(remoteRt.online()).toBe(true);
    const scope = remoteRt.runtimeScope()!;
    const chatStream = remoteRt.acquireChatStream!(scope, '/api/event?directory=%2Fwork', 'sse', 'win-1:chat-1');
    await chatStream.start();
    await flushMicrotasks(12);

    const localStreamsBefore = baseMock.calls.filter(
      c => c.name === 'runtime.stream' && (c.body.expectedHost as { hostID?: string })?.hostID === 'local',
    ).length;
    const remoteGlobalBefore = baseMock.calls.filter(
      c => c.name === 'runtime.stream' && c.body.key === 'global:ssh:prod',
    ).length;
    const remoteChatBefore = baseMock.calls.filter(
      c => c.name === 'runtime.stream' && c.body.key === chatStream.key,
    ).length;

    // Emit native wake/network resume while ssh:prod still looks online (half-open TCP scenario).
    hoisted.rt.host.emit('desktop.system.resume', { reason: 'wake' });
    await flushMicrotasks(24);

    const localStreamsAfter = baseMock.calls.filter(
      c => c.name === 'runtime.stream' && (c.body.expectedHost as { hostID?: string })?.hostID === 'local',
    ).length;
    const remoteGlobalAfter = baseMock.calls.filter(
      c => c.name === 'runtime.stream' && c.body.key === 'global:ssh:prod',
    ).length;
    const remoteChatAfter = baseMock.calls.filter(
      c => c.name === 'runtime.stream' && c.body.key === chatStream.key,
    ).length;

    // Local runtime is untouched; remote runtime restarts both global and active chat streams.
    expect(localStreamsAfter).toBe(localStreamsBefore);
    expect(remoteGlobalAfter).toBeGreaterThan(remoteGlobalBefore);
    expect(remoteChatAfter).toBeGreaterThan(remoteChatBefore);

    chatStream.release();
    releaseLocal();
    releaseRemote();
  });

  it('marks active SSH runtime offline on desktop.ssh.status error and recovers when phase returns to connected', async () => {
    const baseMock = createMultiHostMock();
    hoisted.setCallHandler(baseMock.handler);

    const sshRt = desktopHostPool.getOrCreate('ssh:prod');
    const releaseSsh = sshRt.acquire();
    await flushMicrotasks(24);
    expect(sshRt.online()).toBe(true);

    // Tunnel drops unexpectedly -> Rust emits phase: 'error'.
    hoisted.rt.host.emit('desktop.ssh.status', {
      id: 'prod',
      phase: 'error',
      connectionId: 'ssh:prod',
      error: 'ssh_tunnel_closed',
      updatedAt: Date.now(),
    });
    expect(sshRt.online()).toBe(false);

    const streamsBefore = baseMock.calls.filter(
      c => c.name === 'runtime.stream' && c.body.key === 'global:ssh:prod',
    ).length;

    // Auto-reconnect brings tunnel back -> Rust emits phase: 'connected'.
    hoisted.rt.host.emit('desktop.ssh.status', {
      id: 'prod',
      phase: 'connected',
      connectionId: 'ssh:prod',
      updatedAt: Date.now(),
    });
    await flushMicrotasks(24);

    const streamsAfter = baseMock.calls.filter(
      c => c.name === 'runtime.stream' && c.body.key === 'global:ssh:prod',
    ).length;
    expect(streamsAfter).toBeGreaterThan(streamsBefore);

    releaseSsh();
  });
});
