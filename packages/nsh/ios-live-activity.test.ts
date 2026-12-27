import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from './model';

type CatalogState = {
  complete: boolean;
  domains: { projects: string; sessions: string; bots: string; tasks: string };
};

type ExternalTap = { receipt: string; kind: 'session' | 'assistant' | 'schedule'; id: string; projectID?: string };

const h = vi.hoisted(() => {
  type Listener = () => void;
  let activeEffect: (() => void) | null = null;
  const signal = <T,>(initial: T) => {
    let value = initial;
    const subs = new Set<Listener>();
    const read = () => {
      if (activeEffect) subs.add(activeEffect);
      return value;
    };
    const write = (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const fn of [...subs]) fn();
    };
    return Object.assign(read, { set: write });
  };
  const effect = (fn: () => void) => {
    const run = () => {
      const prev = activeEffect;
      activeEffect = run;
      try { fn(); } finally { activeEffect = prev; }
    };
    run();
  };
  const untracked = <T,>(fn: () => T) => {
    const prev = activeEffect;
    activeEffect = null;
    try { return fn(); } finally { activeEffect = prev; }
  };

  const listeners = new Map<string, Set<(payload?: unknown) => void>>();
  const cleanups: Array<() => void> = [];

  const scope = signal<{ hostID: string; generation: number } | null>({ hostID: 'host-a', generation: 1 });
  const lease = signal<string | null>('lease-1');
  const appLifecycle = signal<'active' | 'background'>('active');
  const catalog = signal<CatalogState>({
    complete: false,
    domains: { projects: 'unknown', sessions: 'unknown', bots: 'unknown', tasks: 'unknown' },
  });
  const online = signal(true);
  const sessions = signal<Session[]>([]);
  const bots = signal<Array<Record<string, unknown>>>([]);
  const tasks = signal<Array<Record<string, unknown>>>([]);

  let pendingTap: ExternalTap | null = null;
  let peekGate: (() => Promise<void>) | null = null;
  let requestImpl: (path: string) => Promise<unknown> = async () => { throw new Error('unexpected request'); };
  let catalogReadyImpl: () => Promise<void> = async () => { throw new Error('notification_catalog_incomplete'); };
  let takeCalls = 0;

  return {
    signal,
    effect,
    untracked,
    listeners,
    cleanups,
    scope,
    lease,
    appLifecycle,
    catalog,
    online,
    sessions,
    bots,
    tasks,
    get pendingTap() { return pendingTap; },
    set pendingTap(v: ExternalTap | null) { pendingTap = v; },
    get peekGate() { return peekGate; },
    set peekGate(v: (() => Promise<void>) | null) { peekGate = v; },
    get requestImpl() { return requestImpl; },
    set requestImpl(v: (path: string) => Promise<unknown>) { requestImpl = v; },
    get catalogReadyImpl() { return catalogReadyImpl; },
    set catalogReadyImpl(v: () => Promise<void>) { catalogReadyImpl = v; },
    get takeCalls() { return takeCalls; },
    set takeCalls(v: number) { takeCalls = v; },
    emit(event: string, payload?: unknown) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(payload);
    },
    reset() {
      for (const fn of cleanups.splice(0)) fn();
      listeners.clear();
      scope.set({ hostID: 'host-a', generation: 1 });
      lease.set('lease-1');
      appLifecycle.set('active');
      catalog.set({ complete: false, domains: { projects: 'unknown', sessions: 'unknown', bots: 'unknown', tasks: 'unknown' } });
      online.set(true);
      sessions.set([]);
      bots.set([]);
      tasks.set([]);
      pendingTap = null;
      peekGate = null;
      takeCalls = 0;
      requestImpl = async () => { throw new Error('unexpected request'); };
      catalogReadyImpl = async () => { throw new Error('notification_catalog_incomplete'); };
    },
  };
});

vi.mock('nsh', () => ({
  cleanup: (fn: () => void) => { h.cleanups.push(fn); },
  effect: h.effect,
  host: {
    on: (name: string, fn: (payload?: unknown) => void) => {
      let set = h.listeners.get(name);
      if (!set) h.listeners.set(name, set = new Set());
      set.add(fn);
      return () => { set?.delete(fn); };
    },
  },
  lifecycle: () => h.appLifecycle(),
  platform: { os: 'ios' },
  signal: h.signal,
  untracked: h.untracked,
}));

vi.mock('./kit', () => ({
  createActive: () => {
    let alive = true;
    h.cleanups.push(() => { alive = false; });
    return () => alive;
  },
  createTimeout: () => ({ clear: () => {}, schedule: () => {} }),
}));

vi.mock('./notification-runtime', () => ({
  nativeNotificationAuthorization: () => 'auth-a',
  nativeNotificationScope: () => h.scope(),
}));

vi.mock('./runtime', () => ({
  native: async (name: string, input?: Record<string, unknown>) => {
    if (name === 'notification.external.peek') {
      if (h.peekGate) await h.peekGate();
      return h.pendingTap ? { ...h.pendingTap } : null;
    }
    if (name === 'notification.external.take') {
      h.takeCalls++;
      if (h.pendingTap && input?.receipt === h.pendingTap.receipt) {
        h.pendingTap = null;
        return true;
      }
      return false;
    }
    if (name === 'liveActivity.command') return { supported: false };
    throw new Error(`unexpected native call: ${name}`);
  },
}));

vi.mock('./state', () => ({
  app: {
    connection: () => ({ id: h.scope()?.hostID ?? 'host-a', authorizationID: 'auth-a' }),
    runtimeScope: () => (h.scope() && h.lease() ? { hostID: h.scope()!.hostID, lease: h.lease()! } : null),
    sessions: () => h.sessions(),
    bots: () => h.bots(),
    tasks: () => h.tasks(),
    online: () => h.online(),
    notificationCatalog: () => h.catalog(),
  },
  awaitNotificationCatalogReady: () => h.catalogReadyImpl(),
  captureHostRequest: () => (path: string) => h.requestImpl(path),
  epoch: () => h.scope()?.generation ?? 0,
  sessionWork: () => ({ authoritative: false, running: new Set<string>(), identities: new Map(), runStartedAt: new Map() }),
}));

vi.mock('./projects-attention', () => ({
  projectsAttention: {
    snapshot: () => ({ blockingByDirectory: {} }),
    observe: () => () => {},
  },
}));

import { installIosLiveActivity } from './ios-live-activity';

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

describe('installIosLiveActivity external tap recovery', () => {
  beforeEach(() => {
    h.reset();
  });

  it('opens a tapped Live Activity session immediately from app.sessions even when unrelated catalog domains are incomplete', async () => {
    h.sessions.set([{ id: 'ses_live_1', directory: '/repo/app', title: 'Fix bug', updated: 100 }]);
    h.catalog.set({ complete: false, domains: { projects: 'complete', sessions: 'failed', bots: 'complete', tasks: 'failed' } });
    h.pendingTap = { receipt: 'r-1', kind: 'session', id: 'ses_live_1' };
    const opened: unknown[] = [];

    installIosLiveActivity(target => opened.push(target));
    await flush();

    expect(opened).toEqual([{ kind: 'session', session: { id: 'ses_live_1', directory: '/repo/app', title: 'Fix bug', updated: 100 } }]);
    expect(h.takeCalls).toBe(1);
    expect(h.pendingTap).toBeNull();
  });

  it('fetches /api/session/:id directly when the tapped session is not yet in app.sessions or has duplicate cached rows', async () => {
    h.sessions.set([
      { id: 'ses_dup', directory: '/old', title: 'Old', updated: 1 },
      { id: 'ses_dup', directory: '/new', title: 'New', updated: 2 },
    ]);
    h.requestImpl = async path => {
      expect(path).toBe('/api/session/ses_dup');
      return { data: { id: 'ses_dup', directory: '/authoritative', title: 'Authoritative' } };
    };
    h.pendingTap = { receipt: 'r-2', kind: 'session', id: 'ses_dup' };
    const opened: unknown[] = [];

    installIosLiveActivity(target => opened.push(target));
    await flush();

    expect(opened).toEqual([{
      kind: 'session',
      session: { id: 'ses_dup', directory: '/authoritative', title: 'Authoritative', parentID: undefined, updated: 0 },
    }]);
    expect(h.pendingTap).toBeNull();
  });

  it('retries opening a tapped session after a transient network error once the app comes online', async () => {
    h.online.set(false);
    let attempts = 0;
    h.requestImpl = async path => {
      attempts++;
      if (attempts === 1) throw new Error('offline');
      expect(path).toBe('/api/session/ses_cold');
      return { data: { id: 'ses_cold', location: { directory: '/workspace/yuri' }, title: 'Cold launch session' } };
    };
    h.pendingTap = { receipt: 'r-3', kind: 'session', id: 'ses_cold' };
    const opened: unknown[] = [];

    installIosLiveActivity(target => opened.push(target));
    await flush();
    expect(opened).toEqual([]);
    expect(h.pendingTap).not.toBeNull();

    h.online.set(true);
    await flush();
    expect(opened).toEqual([{
      kind: 'session',
      session: { id: 'ses_cold', directory: '/workspace/yuri', title: 'Cold launch session', parentID: undefined, updated: 0 },
    }]);
    expect(h.pendingTap).toBeNull();
  });

  it('does not drop a scope change that happens while an earlier recovery is in flight', async () => {
    let releasePeek!: () => void;
    let firstPeek = true;
    h.peekGate = () => {
      if (!firstPeek) return Promise.resolve();
      firstPeek = false;
      return new Promise<void>(resolve => { releasePeek = resolve; });
    };
    h.sessions.set([{ id: 'ses_race', directory: '/repo/race', title: 'Race', updated: 50 }]);
    h.pendingTap = { receipt: 'r-4', kind: 'session', id: 'ses_race' };
    const opened: unknown[] = [];

    installIosLiveActivity(target => opened.push(target));
    // Scope rotates to generation 2 while first recover() is awaiting peek.
    h.scope.set({ hostID: 'host-a', generation: 2 });
    releasePeek();
    await flush();

    expect(opened).toEqual([{
      kind: 'session',
      session: { id: 'ses_race', directory: '/repo/race', title: 'Race', updated: 50 },
    }]);
    expect(h.pendingTap).toBeNull();
  });

  it('opens an assistant push target once bots domain is complete even if sessions domain failed', async () => {
    h.bots.set([{ id: 'bot_1', name: 'Helper' }]);
    h.catalog.set({ complete: false, domains: { projects: 'complete', sessions: 'failed', bots: 'unknown', tasks: 'complete' } });
    h.catalogReadyImpl = async () => {
      h.catalog.set({ complete: false, domains: { projects: 'complete', sessions: 'failed', bots: 'complete', tasks: 'complete' } });
      throw new Error('notification_catalog_incomplete');
    };
    h.pendingTap = { receipt: 'r-5', kind: 'assistant', id: 'bot_1' };
    const opened: unknown[] = [];

    installIosLiveActivity(target => opened.push(target));
    await flush();

    expect(opened).toEqual([{ kind: 'assistant', id: 'bot_1' }]);
    expect(h.pendingTap).toBeNull();
  });

  it('recovers a tap delivered while backgrounded once lifecycle becomes active with a foreground lease', async () => {
    h.appLifecycle.set('background');
    h.sessions.set([{ id: 'ses_bg', directory: '/repo/bg', title: 'Background tap', updated: 200 }]);
    const opened: unknown[] = [];

    installIosLiveActivity(target => opened.push(target));
    await flush();

    // Tap arrives before sceneWillEnterForeground activates the app and rotates the runtime lease.
    h.pendingTap = { receipt: 'r-6', kind: 'session', id: 'ses_bg' };
    h.emit('notification.external.available');
    await flush();
    expect(opened).toEqual([]);
    expect(h.pendingTap).not.toBeNull();

    // App foregrounds and rotates runtime lease.
    h.lease.set('lease-2');
    h.appLifecycle.set('active');
    await flush();

    expect(opened).toEqual([{
      kind: 'session',
      session: { id: 'ses_bg', directory: '/repo/bg', title: 'Background tap', updated: 200 },
    }]);
    expect(h.pendingTap).toBeNull();
  });
});
