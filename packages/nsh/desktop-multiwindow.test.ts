import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  type ContextImpl<T> = {
    (): T;
    Provider: (props: { value: T; children?: unknown }) => unknown;
  };

  const storageMap = new Map<string, string>();
  function signal<T>(initial: T) {
    let value = initial;
    const read = (() => value) as { (): T; set: (next: T) => void; update: (fn: (prev: T) => T) => void };
    read.set = (next: T) => {
      value = next;
    };
    read.update = (fn: (prev: T) => T) => {
      value = fn(value);
    };
    return read;
  }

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
    computed: <T>(fn: () => T) => fn,
    effect: () => {},
    batch: <T>(fn: () => T) => fn(),
    untracked: <T>(fn: () => T) => fn(),
    cleanup: () => {},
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
      storageMap.clear();
    },
    makeContext,
  };
});

vi.mock('nsh', () => ({
  signal: (...args: unknown[]) => (hoisted.rt.signal as any)(...args),
  computed: (...args: unknown[]) => (hoisted.rt.computed as any)(...args),
  effect: (...args: unknown[]) => (hoisted.rt.effect as any)(...args),
  batch: (...args: unknown[]) => (hoisted.rt.batch as any)(...args),
  untracked: (...args: unknown[]) => (hoisted.rt.untracked as any)(...args),
  cleanup: (...args: unknown[]) => (hoisted.rt.cleanup as any)(...args),
  context: hoisted.makeContext,
  colorScheme: () => 'dark' as const,
  locale: () => 'zh-CN',
  setColorScheme: () => {},
  token: () => '#1a1a1a',
  platform: { os: 'macos', desktop: true },
  host: { params: { desktop: true }, on: () => () => {} },
  Storage: {
    getItem: (key: string) => hoisted.rt.Storage.getItem(key),
    setItem: (key: string, value: string) => hoisted.rt.Storage.setItem(key, value),
    removeItem: (key: string) => hoisted.rt.Storage.removeItem(key),
  },
}));

vi.mock('./desktop-motion', () => ({
  desktopConfigureDisclosureLayout: () => {},
}));

import {
  createDesktopWindowState,
  DESKTOP_WINDOW_SESSION_STORAGE_KEY,
  desktopCollapsedProjectKeys,
  desktopOpenCommandPalette,
  desktopOpenContextTab,
  desktopOpenMainTab,
  desktopOpenSession,
  desktopOpenSettings,
  desktopPinnedSessionKeys,
  desktopResetForHostSwitch,
  desktopState,
  desktopToggleProjectCollapsed,
  desktopToggleSessionPinned,
  DesktopWindowStateProvider,
  desktopZoomIn,
  desktopZoomOut,
  disposeDesktopWindowState,
  freezeDesktopWindowSessionForQuit,
  getDesktopWindowState,
  getFocusedDesktopWindowId,
  hydrateDesktopLayout,
  isDesktopWindowSessionFrozen,
  listDesktopWindowIds,
  persistDesktopWindowSession,
  planDesktopWindowRestore,
  readPersistedDesktopWindowSession,
  runWithDesktopWindowState,
  setDesktopState,
  setDesktopWindowSessionRestoring,
  setFocusedDesktopWindowId,
  unfreezeDesktopWindowSession,
  useDesktopWindowState,
} from './desktop-state';

function resetAllWindows() {
  unfreezeDesktopWindowSession();
  setDesktopWindowSessionRestoring(false);
  setFocusedDesktopWindowId(null);
  for (const id of [...listDesktopWindowIds()]) {
    disposeDesktopWindowState(id);
  }
  createDesktopWindowState('main');
}

describe('Desktop multi-window state isolation and transparent routing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hoisted.resetRuntime();
    resetAllWindows();
  });

  afterEach(() => {
    resetAllWindows();
    vi.useRealTimers();
  });

  it('isolates sessions, tabs, panels, modals, zoom, pins, and bound connections across windows', () => {
    const winMain = createDesktopWindowState('main', { initialConnectionId: 'local' });
    const win2 = createDesktopWindowState('main-2', { initialConnectionId: 'relay-1' });
    const win3 = createDesktopWindowState('main-3', { initialConnectionId: 'ssh:devbox' });

    expect(listDesktopWindowIds()).toEqual(['main', 'main-2', 'main-3']);
    expect(winMain.boundConnectionId()).toBe('local');
    expect(win2.boundConnectionId()).toBe('relay-1');
    expect(win3.boundConnectionId()).toBe('ssh:devbox');

    runWithDesktopWindowState('main', () => {
      desktopOpenSession({ id: 'ses-local', title: 'Local Work', directory: '/local/repo', updated: 10 });
      desktopOpenContextTab({ id: 'file:a', kind: 'file', title: 'a.ts', directory: '/local/repo', path: 'a.ts' });
      desktopZoomIn();
      desktopToggleProjectCollapsed('proj-1');
      desktopToggleSessionPinned('ses-local');
    });

    runWithDesktopWindowState('main-2', () => {
      desktopOpenMainTab('usage');
      desktopOpenSettings({ page: 'providers' });
      desktopZoomOut();
      desktopToggleSessionPinned('ses-relay');
    });

    runWithDesktopWindowState('main-3', () => {
      desktopOpenSession({ id: 'ses-ssh', title: 'SSH Prod', directory: '/srv/app', updated: 20 });
      desktopOpenCommandPalette(true);
    });

    // Window 1 state
    expect(winMain.state.activeChat()?.id).toBe('ses-local');
    expect(winMain.state.activeMainTab()).toBe('chat');
    expect(winMain.state.contextTabs().map(t => t.id)).toEqual(['file:a']);
    expect(winMain.state.settingsOpen()).toBe(false);
    expect(winMain.state.commandPaletteOpen()).toBe(false);
    expect(winMain.state.zoomFactor()).toBe(1.1);
    expect(winMain.collapsedProjectKeys.has('proj-1')).toBe(true);
    expect(winMain.pinnedSessionKeys.has('ses-local')).toBe(true);
    expect(winMain.pinnedSessionKeys.has('ses-relay')).toBe(false);

    // Window 2 state
    expect(win2.state.activeChat()).toBeNull();
    expect(win2.state.activeMainTab()).toBe('usage');
    expect(win2.state.contextTabs()).toEqual([]);
    expect(win2.state.settingsOpen()).toBe(true);
    expect(win2.state.zoomFactor()).toBe(0.9);
    expect(win2.collapsedProjectKeys.has('proj-1')).toBe(false);
    expect(win2.pinnedSessionKeys.has('ses-relay')).toBe(true);
    expect(win2.pinnedSessionKeys.has('ses-local')).toBe(false);

    // Window 3 state
    expect(win3.state.activeChat()?.id).toBe('ses-ssh');
    expect(win3.state.commandPaletteOpen()).toBe(true);
    expect(win3.state.settingsOpen()).toBe(false);
    expect(win3.state.zoomFactor()).toBe(1);

    // Host switch reset on window 3 does not touch window 1 or window 2
    runWithDesktopWindowState('main-3', () => desktopResetForHostSwitch());
    expect(win3.state.activeChat()).toBeNull();
    expect(winMain.state.activeChat()?.id).toBe('ses-local');
    expect(win2.state.activeMainTab()).toBe('usage');
  });

  it('resolves routing precedence: explicit stack > NSH context > focused window > default main', () => {
    const winMain = createDesktopWindowState('main', { initialConnectionId: 'local' });
    const win2 = createDesktopWindowState('main-2', { initialConnectionId: 'relay-1' });
    const win3 = createDesktopWindowState('main-3', { initialConnectionId: 'ssh:devbox' });

    // 4. Default falls back to 'main'
    expect(useDesktopWindowState().windowId).toBe('main');
    desktopOpenSession({ id: 'ses-main', title: 'Main', directory: '/main', updated: 1 });
    expect(winMain.state.activeChat()?.id).toBe('ses-main');

    // 3. Focused window routes top-level helpers when no Provider or stack is active
    setFocusedDesktopWindowId('main-2');
    expect(getFocusedDesktopWindowId()).toBe('main-2');
    expect(useDesktopWindowState().windowId).toBe('main-2');
    desktopOpenSession({ id: 'ses-focus-2', title: 'Focused 2', directory: '/w2', updated: 2 });
    expect(win2.state.activeChat()?.id).toBe('ses-focus-2');
    expect(winMain.state.activeChat()?.id).toBe('ses-main');
    expect(desktopState.activeChat()?.id).toBe('ses-focus-2');

    // 2. NSH Context Provider overrides focused window
    const observed = DesktopWindowStateProvider({
      value: win3,
      children: () => {
        const viaContext = useDesktopWindowState().windowId;
        desktopToggleSessionPinned('ses-ctx-3');
        // 1. Explicit runWithDesktopWindowState overrides NSH Context Provider
        const viaStack = runWithDesktopWindowState('main', () => {
          desktopToggleProjectCollapsed('proj-main-stack');
          return useDesktopWindowState().windowId;
        });
        return { viaContext, viaStack } as any;
      },
    }) as unknown as { viaContext: string; viaStack: string };

    expect(observed).toEqual({ viaContext: 'main-3', viaStack: 'main' });
    expect(win3.pinnedSessionKeys.has('ses-ctx-3')).toBe(true);
    expect(win2.pinnedSessionKeys.has('ses-ctx-3')).toBe(false);
    expect(winMain.collapsedProjectKeys.has('proj-main-stack')).toBe(true);

    // Focused window disposal falls back cleanly to 'main'
    disposeDesktopWindowState('main-2');
    expect(getDesktopWindowState('main-2')).toBeUndefined();
    expect(listDesktopWindowIds()).toEqual(['main', 'main-3']);
    expect(getFocusedDesktopWindowId()).toBe('main');
    expect(useDesktopWindowState().windowId).toBe('main');
    expect(desktopCollapsedProjectKeys.has('proj-main-stack')).toBe(true);
    expect(desktopPinnedSessionKeys.has('ses-ctx-3')).toBe(false);
  });

  it('preserves legacy main storage key and inherits main layout defaults for new windows', async () => {
    hoisted.rt.Storage._map.set(
      'yuri.nsh.desktop.layout.v1',
      JSON.stringify({ sidebarWidth: 320, sidebarView: 'tasks', zoomFactor: 1.2 }),
    );

    await hydrateDesktopLayout();
    expect(desktopState.sidebarWidth()).toBe(320);
    expect(desktopState.sidebarView()).toBe('tasks');
    expect(desktopState.zoomFactor()).toBe(1.2);

    const win2 = createDesktopWindowState('main-2');
    expect(win2.layoutStorageKey).toBe('yuri.nsh.desktop.layout.v1:main-2');
    expect(win2.state.sidebarWidth()).toBe(320);
    expect(win2.state.sidebarView()).toBe('tasks');
    expect(win2.state.zoomFactor()).toBe(1.2);

    // Changing win2 zoom persists only to win2's key, never clobbering main's legacy key
    runWithDesktopWindowState('main-2', () => {
      setDesktopState('sidebarWidth', 280);
      desktopZoomOut();
    });
    await vi.advanceTimersByTimeAsync(250);

    const mainSaved = JSON.parse(hoisted.rt.Storage._map.get('yuri.nsh.desktop.layout.v1')!);
    const win2Saved = JSON.parse(hoisted.rt.Storage._map.get('yuri.nsh.desktop.layout.v1:main-2')!);
    expect(mainSaved.zoomFactor).toBe(1.2);
    expect(win2Saved.zoomFactor).toBe(1.1);
    expect(win2Saved.sidebarWidth).toBe(280);
  });
});

describe('Multi-window session persistence, quit-freeze protection, and restart restore plan', () => {
  beforeEach(() => {
    hoisted.resetRuntime();
    resetAllWindows();
  });

  afterEach(() => {
    resetAllWindows();
  });

  it('survives full Quit -> sequential window close -> restart restore across local, relay, and SSH windows', async () => {
    const winMain = createDesktopWindowState('main', {
      initialConnectionId: 'local',
      placement: { x: 100, y: 80, width: 1280, height: 800 },
    });
    const win2 = createDesktopWindowState('main-2', {
      initialConnectionId: 'relay-1',
      placement: { x: 240, y: 120, width: 1180, height: 760 },
    });
    const win3 = createDesktopWindowState('main-3', {
      initialConnectionId: 'ssh:devbox',
      placement: { x: 380, y: 160, width: 1100, height: 740 },
    });

    runWithDesktopWindowState(winMain, () => {
      desktopOpenSession({
        kind: 'session',
        id: 'ses-local-1',
        title: 'Local Feature',
        directory: '/Users/dev/yuri',
      });
    });

    runWithDesktopWindowState(win2, () => {
      desktopOpenSession({
        kind: 'session',
        id: 'ses-relay-remote',
        title: 'Remote Studio',
        directory: '/srv/studio',
        remote: { hubId: 'hub-1', hostId: 'host-2', instanceId: 'inst-3', scopeGeneration: 'gen-9' },
      });
    });

    runWithDesktopWindowState(win3, () => {
      desktopOpenSession({
        kind: 'assistant',
        id: 'bot-devbox',
        title: 'Devbox Assistant',
        directory: '/home/dev/work',
      });
      desktopOpenMainTab('assistant');
    });

    // Step 1: User triggers Quit -> freeze captures all 3 windows atomically.
    await freezeDesktopWindowSessionForQuit();
    expect(isDesktopWindowSessionFrozen()).toBe(true);

    // Step 2: OS closes windows one by one during shutdown; subsequent persists MUST be ignored.
    disposeDesktopWindowState('main-3');
    await persistDesktopWindowSession();
    disposeDesktopWindowState('main-2');
    await persistDesktopWindowSession();
    disposeDesktopWindowState('main');
    await persistDesktopWindowSession();

    expect(listDesktopWindowIds()).toEqual([]);

    // Verify Storage still holds all 3 windows intact.
    const rawStored = hoisted.rt.Storage._map.get(DESKTOP_WINDOW_SESSION_STORAGE_KEY);
    expect(rawStored).toBeTruthy();

    // Step 3: Simulate app restart.
    unfreezeDesktopWindowSession();
    expect(isDesktopWindowSessionFrozen()).toBe(false);

    // During startup restore, persistDesktopWindowSession must be suppressed so partial
    // window mounting cannot overwrite the saved multi-window session.
    setDesktopWindowSessionRestoring(true);
    createDesktopWindowState('main', { initialConnectionId: 'local' });
    await persistDesktopWindowSession();
    setDesktopWindowSessionRestoring(false);

    const saved = await readPersistedDesktopWindowSession();
    expect(saved).toHaveLength(3);

    // Step 4: Plan restore when local + relay-1 are saved connections and devbox is a saved SSH host
    // (SSH tunnel is disconnected after restart so 'ssh:devbox' is NOT yet in availableConnectionIds).
    const plan = planDesktopWindowRestore(saved, ['local', 'relay-1'], ['devbox']);
    expect(plan).toHaveLength(3);

    expect(plan[0]).toEqual({
      windowId: 'main',
      connectionId: 'local',
      mainTab: 'chat',
      activeChat: {
        kind: 'session',
        id: 'ses-local-1',
        title: 'Local Feature',
        directory: '/Users/dev/yuri',
      },
      placement: { x: 100, y: 80, width: 1280, height: 800 },
      needsSshConnect: false,
      fallbackApplied: false,
    });

    expect(plan[1]).toEqual({
      windowId: 'main-2',
      connectionId: 'relay-1',
      mainTab: 'chat',
      activeChat: {
        kind: 'session',
        id: 'ses-relay-remote',
        title: 'Remote Studio',
        directory: '/srv/studio',
        remote: { hubId: 'hub-1', hostId: 'host-2', instanceId: 'inst-3', scopeGeneration: 'gen-9' },
      },
      placement: { x: 240, y: 120, width: 1180, height: 760 },
      needsSshConnect: false,
      fallbackApplied: false,
    });

    expect(plan[2]).toEqual({
      windowId: 'main-3',
      connectionId: 'ssh:devbox',
      mainTab: 'assistant',
      activeChat: {
        kind: 'assistant',
        id: 'bot-devbox',
        title: 'Devbox Assistant',
        directory: '/home/dev/work',
      },
      placement: { x: 380, y: 160, width: 1100, height: 740 },
      needsSshConnect: true,
      sshHostId: 'devbox',
      fallbackApplied: false,
    });
  });

  it('keeps the saved local workspace while the managed server starts', () => {
    const activeChat = { kind: 'session' as const, id: 'ses-local', title: 'Local chat', directory: '/workspace/local' };
    expect(planDesktopWindowRestore([{ windowId: 'main', connectionId: 'local', activeChat }], ['relay-alive'])).toEqual([
      { windowId: 'main', connectionId: 'local', activeChat, needsSshConnect: false, fallbackApplied: false },
    ]);
  });

  it('deduplicates windowIds, promotes main to first slot, and safely falls back deleted connections', () => {
    const plan = planDesktopWindowRestore(
      [
        {
          windowId: 'main-2',
          connectionId: 'deleted-relay',
          mainTab: 'chat',
          activeChat: { kind: 'session', id: 'stale-ses', title: 'Stale', directory: '/stale' },
          placement: { x: 50, y: 50 },
        },
        {
          windowId: 'main-2', // duplicate windowId must be dropped
          connectionId: 'local',
          mainTab: 'usage',
        },
        {
          windowId: 'main',
          connectionId: 'ssh:removed-host',
          mainTab: 'schedule',
          activeChat: { kind: 'session', id: 'gone-ssh', title: 'Gone', directory: '/gone' },
          placement: { x: 10, y: 10 },
        },
      ],
      ['local', 'relay-alive'],
      ['other-ssh'],
    );

    expect(plan).toHaveLength(2);
    // 'main' is promoted to index 0 and falls back to 'local' since 'removed-host' is deleted
    expect(plan[0]).toEqual({
      windowId: 'main',
      connectionId: 'local',
      mainTab: 'schedule',
      activeChat: null,
      placement: { x: 10, y: 10 },
      needsSshConnect: false,
      fallbackApplied: true,
    });
    // 'main-2' also falls back safely to 'local'
    expect(plan[1]).toEqual({
      windowId: 'main-2',
      connectionId: 'local',
      mainTab: 'chat',
      activeChat: null,
      placement: { x: 50, y: 50 },
      needsSshConnect: false,
      fallbackApplied: true,
    });

    // When no 'main' exists in saved entries, the first window becomes 'main' and preserves its connection
    const noMainPlan = planDesktopWindowRestore(
      [{ windowId: 'win-only', connectionId: 'relay-alive', mainTab: 'usage' }],
      ['relay-alive'],
      [],
    );
    expect(noMainPlan).toEqual([
      {
        windowId: 'main',
        connectionId: 'relay-alive',
        mainTab: 'usage',
        needsSshConnect: false,
        fallbackApplied: false,
      },
    ]);

    // Empty saved entries still produce a single default 'main' window
    const emptyPlan = planDesktopWindowRestore([], ['relay-only'], []);
    expect(emptyPlan).toEqual([
      {
        windowId: 'main',
        connectionId: 'relay-only',
        needsSshConnect: false,
        fallbackApplied: false,
      },
    ]);
  });
});
