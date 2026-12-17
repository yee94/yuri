import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectsAttention, createProjectsAttentionSource } from './projects-attention';
import { registerNotificationCallOverride } from './notification-runtime';
import type { HostRuntimeInstance } from './desktop-host-pool';

const hoisted = vi.hoisted(() => {
  type Computation = {
    run: () => void;
    deps: Set<Set<Computation>>;
    cleanups: Array<() => void>;
    disposed: boolean;
  };

  let currentComp: Computation | null = null;
  let currentCleanups: Array<() => void> | null = null;
  const rootCleanups: Array<() => void> = [];
  const badges: number[] = [];

  function signal<T>(initial: T) {
    let value = initial;
    const subs = new Set<Computation>();
    const read = (() => {
      if (currentComp) {
        subs.add(currentComp);
        currentComp.deps.add(subs);
      }
      return value;
    }) as { (): T; set: (next: T) => void };
    read.set = (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const sub of [...subs]) {
        if (!sub.disposed) sub.run();
      }
    };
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

  function cleanup(fn: () => void) {
    if (currentCleanups) currentCleanups.push(fn);
    else rootCleanups.push(fn);
  }

  function effect(fn: () => void) {
    const comp: Computation = {
      deps: new Set(),
      cleanups: [],
      disposed: false,
      run() {
        for (const dep of comp.deps) dep.delete(comp);
        comp.deps.clear();
        for (const fn of comp.cleanups.splice(0)) fn();
        const prevComp = currentComp;
        const prevCleanups = currentCleanups;
        currentComp = comp;
        currentCleanups = comp.cleanups;
        try {
          fn();
        } finally {
          currentComp = prevComp;
          currentCleanups = prevCleanups;
        }
      },
    };
    comp.run();
    cleanup(() => {
      comp.disposed = true;
      for (const dep of comp.deps) dep.delete(comp);
      comp.deps.clear();
      for (const fn of comp.cleanups.splice(0)) fn();
    });
  }

  function reset() {
    for (const fn of rootCleanups.splice(0)) fn();
    badges.length = 0;
  }

  return { signal, untracked, cleanup, effect, badges, reset };
});

vi.mock('nsh', () => ({
  cleanup: hoisted.cleanup,
  effect: hoisted.effect,
  signal: hoisted.signal,
  untracked: hoisted.untracked,
  lifecycle: () => 'active',
  platform: { os: 'macos' },
  Storage: { getItem: async () => null, setItem: async () => {} },
  host: { on: () => () => {} },
  Notifications: {
    permission: vi.fn(async () => 'default'),
    requestPermission: vi.fn(async () => 'granted'),
    show: async () => true,
    setBadge: (count: number) => {
      hoisted.badges.push(count);
    },
    on: () => () => {},
  },
}));

vi.mock('nsh/desktop', () => ({
  focusedWindow: () => null,
  isAvailable: true,
}));

vi.mock('./desktop-host-pool', () => ({
  desktopHostPool: { selectedConnectionId: () => 'local', get: () => null },
  runWithHostRuntime: (_rt: unknown, fn: () => unknown) => fn(),
}));

vi.mock('./desktop-state', () => ({
  desktopOpenMainTab: () => {},
  desktopOpenSession: () => {},
  desktopRequestComposerFocus: () => {},
  getDesktopWindowState: () => null,
  listDesktopWindowIds: () => [],
  runWithDesktopWindowState: (_state: unknown, fn: () => unknown) => fn(),
}));

vi.mock('./desktop-window-manager', () => ({
  getDesktopWindowRef: () => null,
}));

vi.mock('./notification-runtime', () => ({
  registerNotificationCallOverride: vi.fn(),
}));

vi.mock('./runtime', () => ({
  native: async () => ({}),
}));

import { Notifications } from 'nsh';
import { installDesktopNotifications, observeDesktopNotificationHost } from './desktop-notifications';

describe('desktop-notifications unread badge scope key', () => {
  beforeEach(() => {
    hoisted.reset();
    vi.clearAllMocks();
  });

  afterEach(() => {
    hoisted.reset();
  });

  it('requests OS authorization when the Host uses the notification default, and honors explicit opt-out', async () => {
    let settings: object = { nativeNotificationsEnabled: false };
    const epoch = hoisted.signal(1);
    const readSettings = vi.fn(async () => settings);
    const runtime = {
      connectionId: 'local', connection: hoisted.signal({ id: 'local' }), epoch, online: hoisted.signal(true),
      sessions: hoisted.signal([]), attention: createProjectsAttention(), subscribeEvents: () => () => {}, captureHostRequest: () => readSettings,
    } as unknown as HostRuntimeInstance;

    installDesktopNotifications();
    const stopHost = observeDesktopNotificationHost(runtime);
    await Promise.resolve();
    expect(readSettings).toHaveBeenCalled();
    expect(Notifications.permission).not.toHaveBeenCalled();

    settings = {};
    epoch.set(2);
    await vi.waitFor(() => expect(Notifications.requestPermission).toHaveBeenCalledOnce());
    epoch.set(3);
    await Promise.resolve();
    expect(Notifications.requestPermission).toHaveBeenCalledOnce();
    stopHost();
  });

  it('never counts scheduled results in the Dock and shows their in-app dots only when enabled', async () => {
    const attention = createProjectsAttention(false);
    const lateSettings = Promise.withResolvers<object>();
    const online = hoisted.signal(true);
    let settings = Promise.resolve<object>({ notifyOnScheduledTasks: false });
    const runtime = {
      connectionId: 'local', connection: hoisted.signal({ id: 'local' }), epoch: hoisted.signal(1), online,
      sessions: hoisted.signal([{ id: 'ordinary' }, { id: 'task' }]), attention, subscribeEvents: () => () => {}, captureHostRequest: () => () => settings,
    } as unknown as HostRuntimeInstance;
    const key = JSON.stringify([1, 'local']);
    attention.activate(key);
    installDesktopNotifications();
    const stopHost = observeDesktopNotificationHost(runtime);
    const row = { directory: '/repo', manual: false, hasError: false, revision: 1, unreadCount: 1 };
    const source = createProjectsAttentionSource({ attention, sessions: () => [], syncUnread: true,
      workSession: id => ({ id, directory: '/repo' }),
      request: async path => path === '/api/yuri/session-unread' ? { revision: 1, sessions: {
        task: { ...row, scheduledTaskKey: '["","t1"]' }, ordinary: row,
      } } : path === '/api/yuri/session-unread/task' ? { revision: 2, sessions: { ordinary: row } } : [],
    });
    source.setActive(key, true);
    source.accept(key, { key: 'global', type: 'session.execution.succeeded', body: { sessionID: 'task' } });
    expect(hoisted.badges).toEqual([0]);
    await vi.waitFor(() => expect(attention.snapshot(key).unseenBySession).toEqual({ ordinary: 1 }));
    expect(hoisted.badges.at(-1)).toBe(1);
    expect(attention.snapshot(key).scheduledBySession).toEqual({});
    const configure = vi.mocked(registerNotificationCallOverride).mock.calls.at(-1)![0]!;
    await configure('notification.configure', { hostID: 'local', enabled: true, events: ['schedule'] });
    expect(hoisted.badges).toEqual([0, 1]);
    expect(attention.snapshot(key).scheduledBySession).toEqual({ task: '["","t1"]' });
    settings = lateSettings.promise;
    online.set(false);
    online.set(true);
    await configure('notification.configure', { hostID: 'local', enabled: true, events: [] });
    lateSettings.resolve({ notifyOnScheduledTasks: true });
    await lateSettings.promise;
    expect(hoisted.badges.at(-1)).toBe(1);
    expect(attention.snapshot(key).scheduledBySession).toEqual({});
    expect(attention.snapshot(key).unseenBySession).toEqual({ ordinary: 1 });
    attention.setViewedSession(key, 'task');
    await configure('notification.configure', { hostID: 'local', enabled: true, events: ['schedule'] });
    expect(hoisted.badges).toEqual([0, 1]);
    expect(attention.snapshot(key).scheduledBySession).toEqual({});
    expect(attention.snapshot(key).unseenBySession).toEqual({ ordinary: 1 });
    source.dispose();
    stopHost();
  });

  it('clears the Dock badge while Host notifications are turned off', async () => {
    const attention = createProjectsAttention();
    let settings = { nativeNotificationsEnabled: false };
    const epoch = hoisted.signal(1);
    const runtime = {
      connectionId: 'local', connection: hoisted.signal({ id: 'local' }), epoch, online: hoisted.signal(true),
      sessions: hoisted.signal([{ id: 'ses_3' }]), attention, subscribeEvents: () => () => {}, captureHostRequest: () => async () => settings,
    } as unknown as HostRuntimeInstance;
    const key = JSON.stringify([1, 'local']);
    attention.activate(key);
    attention.markSessionUnread(key, 'ses_1');

    installDesktopNotifications();
    const stopHost = observeDesktopNotificationHost(runtime);
    await vi.waitFor(() => expect(hoisted.badges.at(-1)).toBe(0));
    attention.markSessionUnread(key, 'ses_2');
    expect(hoisted.badges.at(-1)).toBe(0);

    settings = { nativeNotificationsEnabled: true };
    attention.activate(JSON.stringify([2, 'local']));
    attention.markSessionUnread(JSON.stringify([2, 'local']), 'ses_3');
    epoch.set(2);
    await vi.waitFor(() => expect(hoisted.badges.at(-1)).toBe(1));
    stopHost();
  });

  it('observes runtime.attention using JSON.stringify([epoch, connectionId]) and updates badge across epoch rotation', () => {
    const attention = createProjectsAttention();
    const epochSig = hoisted.signal(1);
    const connSig = hoisted.signal({ id: 'local', url: 'http://127.0.0.1:3456', label: 'Local' });
    const onlineSig = hoisted.signal(false);
    const sessions = hoisted.signal([{ id: 'ses_1' }, { id: 'ses_2' }, { id: 'ses_3', archivedAt: 1 }]);

    const runtime = {
      connectionId: 'local',
      connection: connSig,
      epoch: epochSig,
      online: onlineSig,
      sessions,
      attention,
      subscribeEvents: () => () => {},
      captureHostRequest: () => async () => ({}),
    } as unknown as HostRuntimeInstance;

    const key1 = JSON.stringify([1, 'local']);
    attention.activate(key1);
    attention.markSessionUnread(key1, 'ses_1');

    const disposeNotifications = installDesktopNotifications();
    const stopHost = observeDesktopNotificationHost(runtime);

    // Initial observation sees existing unread session under JSON.stringify([1, 'local'])
    // (installDesktopNotifications emits 0 before any host is attached, then 1 on attach)
    expect(hoisted.badges).toEqual([0, 1]);
    attention.markSessionUnread(key1, 'missing');
    expect(hoisted.badges).toEqual([0, 1]);
    attention.markSessionUnread(key1, 'ses_3');
    expect(hoisted.badges).toEqual([0, 1]);

    // Live unread changes propagate to Dock/Taskbar badge
    attention.markSessionUnread(key1, 'ses_2');
    expect(hoisted.badges).toEqual([0, 1, 2]);

    attention.markSessionViewed(key1, 'ses_1');
    expect(hoisted.badges).toEqual([0, 1, 2, 1]);
    sessions.set([{ id: 'ses_1' }, { id: 'ses_2' }, { id: 'ses_3' }]);
    expect(hoisted.badges.at(-1)).toBe(2);
    sessions.set([{ id: 'ses_1' }, { id: 'ses_2' }]);
    expect(hoisted.badges.at(-1)).toBe(1);
    attention.markSessionViewed(key1, 'ses_3');
    sessions.set([{ id: 'ses_1' }, { id: 'ses_2' }, { id: 'ses_3' }]);

    // Epoch rotation re-subscribes under JSON.stringify([2, 'local'])
    const key2 = JSON.stringify([2, 'local']);
    attention.activate(key2);
    epochSig.set(2);
    expect(hoisted.badges).toEqual([0, 1, 2, 1, 2, 1, 0]);

    attention.markSessionUnread(key2, 'ses_3');
    expect(hoisted.badges).toEqual([0, 1, 2, 1, 2, 1, 0, 1]);

    stopHost();
    disposeNotifications();
  });
});
