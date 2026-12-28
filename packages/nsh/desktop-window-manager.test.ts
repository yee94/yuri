import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  type Listener<T> = (v: T) => void;
  function makeSignal<T>(initial: T) {
    let current = initial;
    const listeners = new Set<Listener<T>>();
    const read = () => current;
    read.set = (next: T) => {
      current = next;
      for (const fn of listeners) fn(current);
    };
    read.update = (fn: (prev: T) => T) => {
      read.set(fn(current));
    };
    return read;
  }

  const storageMap = new Map<string, string>();
  const nativeCalls: Array<{ name: string; body: Record<string, unknown> }> = [];
  const closedWindowIds: string[] = [];
  const shownWindowIds: string[] = [];
  const focusedWindowIds: string[] = [];
  const minimizedWindowIds = new Set<string>();
  const unavailableWindowIds = new Set<string>();
  const placementsByWindow = new Map<string, unknown>();
  const restoredPlacements = new Map<string, unknown>();
  const activePool = new Map<string, { connectionId: string; refreshed: number }>();

  const state = {
    nativeHandler: (async () => null) as (name: string, body: Record<string, unknown>) => Promise<unknown>,
  };

  return {
    makeSignal,
    storageMap,
    nativeCalls,
    closedWindowIds,
    shownWindowIds,
    focusedWindowIds,
    minimizedWindowIds,
    unavailableWindowIds,
    placementsByWindow,
    restoredPlacements,
    activePool,
    state,
    globalConnections: makeSignal<Array<Record<string, unknown>>>([]),
    globalConnection: makeSignal<Record<string, unknown> | null>(null),
    globalRuntimeScope: makeSignal<{ hostID: string; lease: string } | null>(null),
    globalOnline: makeSignal(true),
  };
});

vi.mock('nsh', () => ({
  signal: mocks.makeSignal,
  computed: (fn: () => unknown) => fn,
  effect: (fn: () => void) => fn(),
  cleanup: () => {},
  batch: (fn: () => void) => fn(),
  untracked: <T,>(fn: () => T) => fn(),
  platform: { os: 'macos', desktop: true },
  colorScheme: () => 'dark',
  reduceMotion: () => false,
  token: (name: string) => name,
  Storage: {
    getItem: async (k: string) => mocks.storageMap.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      mocks.storageMap.set(k, v);
    },
    removeItem: async (k: string) => {
      mocks.storageMap.delete(k);
    },
  },
  host: {
    available: () => true,
    on: () => () => {},
    params: {},
    call: async (name: string, body: Record<string, unknown> = {}) => {
      mocks.nativeCalls.push({ name, body });
      return await mocks.state.nativeHandler(name, body);
    },
  },
}));

vi.mock('nsh/desktop', () => ({
  isAvailable: true,
  Window: {
    get: (id: string) =>
      mocks.unavailableWindowIds.has(id)
        ? null
        : {
            id,
            state: () => ({
              placement: mocks.placementsByWindow.get(id),
              minimized: mocks.minimizedWindowIds.has(id),
            }),
            focus: () => {
              mocks.focusedWindowIds.push(id);
            },
            show: () => {
              mocks.shownWindowIds.push(id);
            },
            close: () => {
              mocks.closedWindowIds.push(id);
            },
            setPlacement: (p: unknown) => {
              mocks.restoredPlacements.set(id, p);
            },
          },
  },
}));

vi.mock('./desktop-motion', () => ({
  desktopConfigureDisclosureLayout: () => {},
}));

vi.mock('./runtime', () => ({
  native: async (name: string, body: Record<string, unknown> = {}) => {
    mocks.nativeCalls.push({ name, body });
    return await mocks.state.nativeHandler(name, body);
  },
  bindRequest: () => async () => ({}),
  bindRawRequest: () => async () => ({ status: 200, body: {} }),
  bindRemoteRequest: () => async () => ({}),
  bindRemoteRawRequest: () => async () => ({ status: 200, body: {} }),
}));

vi.mock('./state', () => ({
  app: {
    connections: mocks.globalConnections,
    connection: mocks.globalConnection,
    runtimeScope: mocks.globalRuntimeScope,
    online: mocks.globalOnline,
  },
  loadConnections: async () => {
    const snap = (await mocks.state.nativeHandler('connection.list', {})) as {
      connections?: Array<Record<string, unknown>>;
      selected?: string | null;
      runtimeScope?: { hostID: string; lease: string } | null;
    } | null;
    if (snap?.connections) {
      mocks.globalConnections.set(snap.connections);
      mocks.globalConnection.set(snap.connections.find(c => c.id === snap.selected) ?? null);
      mocks.globalRuntimeScope.set(snap.runtimeScope ?? null);
    }
  },
  registerActiveHostRuntimeResolver: () => () => {},
  subscribeRawRuntimeEvents: () => () => {},
}));

vi.mock('./desktop-host-pool', () => ({
  desktopHostPool: {
    activeConnectionIds: () => [...mocks.activePool.keys()],
    syncConnections: (snap: { connections?: Array<{ id: string }> }) => {
      const nextIds = new Set((snap?.connections ?? []).map(c => c.id));
      for (const id of [...mocks.activePool.keys()]) {
        if (!nextIds.has(id)) mocks.activePool.delete(id);
      }
    },
    getOrCreate: (id: string) => {
      let entry = mocks.activePool.get(id);
      if (!entry) {
        entry = { connectionId: id, refreshed: 0 };
        mocks.activePool.set(id, entry);
      }
      return {
        connectionId: id,
        refresh: async () => {
          entry!.refreshed++;
        },
      };
    },
    disposeAll: () => mocks.activePool.clear(),
  },
}));

import {
  closeDesktopMainWindow,
  focusAnyOpenDesktopWindow,
  handleDesktopQuitFreeze,
  openNewDesktopWindow,
  primaryDesktopWindowOpen,
  registerMiniChatWindowOwner,
  resetDesktopWindowManagerForTest,
  restoreDesktopWindowSessionOnStartup,
  secondaryDesktopWindowIds,
  switchDesktopWindowConnection,
  syncHostPoolFromNative,
} from './desktop-window-manager';
import {
  createDesktopWindowState,
  DESKTOP_WINDOW_SESSION_STORAGE_KEY,
  disposeDesktopWindowState,
  getDesktopWindowState,
  isDesktopWindowSessionFrozen,
  listDesktopWindowIds,
  persistDesktopWindowSession,
  readPersistedDesktopWindowSession,
  unfreezeDesktopWindowSession,
} from './desktop-state';
import { desktopHostPool } from './desktop-host-pool';

describe('desktop-window-manager multi-window, multi-host & quit/restart restoration', () => {
  beforeEach(() => {
    mocks.storageMap.clear();
    mocks.nativeCalls.length = 0;
    mocks.closedWindowIds.length = 0;
    mocks.shownWindowIds.length = 0;
    mocks.focusedWindowIds.length = 0;
    mocks.minimizedWindowIds.clear();
    mocks.unavailableWindowIds.clear();
    mocks.placementsByWindow.clear();
    mocks.restoredPlacements.clear();
    unfreezeDesktopWindowSession();
    resetDesktopWindowManagerForTest();
    desktopHostPool.disposeAll();
    for (const id of [...listDesktopWindowIds()]) {
      disposeDesktopWindowState(id);
    }
    mocks.globalConnections.set([]);
    mocks.globalConnection.set(null);
    mocks.globalRuntimeScope.set(null);
  });

  test.each(['main', 'main-2', 'main-3'])('individual closes restore only the last workspace (%s)', async last => {
    const ids = ['main', 'main-2', 'main-3'];
    for (const windowId of ids) {
      openNewDesktopWindow({ windowId, connectionId: 'local', activeChat: {
        kind: 'session', id: `chat-${windowId}`, title: windowId, directory: '/workspace',
      } });
    }
    for (const id of ids.filter(id => id !== last)) closeDesktopMainWindow(id);
    expect((await readPersistedDesktopWindowSession()).map(entry => entry.windowId)).toEqual([last]);
    closeDesktopMainWindow(last);
    await persistDesktopWindowSession();
    await handleDesktopQuitFreeze();
    expect(listDesktopWindowIds()).toEqual([]);
    mocks.state.nativeHandler = async name => name === 'connection.list' ? { connections: [] } : null;
    const { plan } = await restoreDesktopWindowSessionOnStartup({ ensureLocalReady: async () => {} });
    expect(plan.map(entry => [entry.windowId, entry.activeChat?.id])).toEqual([['main', `chat-${last}`]]);
    expect(secondaryDesktopWindowIds()).toEqual([]);
  });

  test('an abrupt restart and full quit both retain only the still-open windows', async () => {
    openNewDesktopWindow({ windowId: 'main' });
    const second = openNewDesktopWindow({ connectionId: 'relay-1' });
    const third = openNewDesktopWindow({ connectionId: 'local' });
    closeDesktopMainWindow('main');
    const live = await readPersistedDesktopWindowSession();
    expect(live.map(entry => entry.windowId)).toEqual([second, third]);
    await handleDesktopQuitFreeze();
    closeDesktopMainWindow(second);
    closeDesktopMainWindow(third);
    expect(await readPersistedDesktopWindowSession()).toEqual(live);
  });

  test('restores a remote primary window without starting Local from the primary window', async () => {
    const remote = { id: 'relay-1', label: 'Studio Box', url: 'wss://relay.example', lastUsedAt: 1, transport: 'relay' };
    const snapshot = { connections: [remote], selected: remote.id };
    mocks.storageMap.set(DESKTOP_WINDOW_SESSION_STORAGE_KEY, JSON.stringify([
      { windowId: 'main', connectionId: remote.id },
      { windowId: 'main-2', connectionId: 'local' },
    ]));
    mocks.state.nativeHandler = async name => {
      if (name === 'connection.list') return snapshot;
      if (name === 'connection.activate') return { snapshot };
      return null;
    };
    const ensureLocalReady = vi.fn(async () => {});
    const connectRemotePrimary = vi.fn(async () => {});

    await restoreDesktopWindowSessionOnStartup({ ensureLocalReady, connectRemotePrimary });

    expect(connectRemotePrimary).toHaveBeenCalledExactlyOnceWith(remote);
    expect(ensureLocalReady).not.toHaveBeenCalled();
    expect(getDesktopWindowState('main-2')?.boundConnectionId()).toBe('local');
  });

  test('full Quit freezes all 3 windows (local, relay, ssh) and relaunch restores every window + auto-reconnects SSH tunnel', async () => {
    const localConn = { id: 'local', label: 'This Computer', url: 'http://127.0.0.1:3456', lastUsedAt: 3, transport: 'direct' };
    const relayConn = { id: 'relay-1', label: 'Mac Studio', url: 'wss://relay.example', lastUsedAt: 2, transport: 'relay' };
    const sshConn = { id: 'ssh:devbox', label: 'DevBox', url: 'http://127.0.0.1:41001', lastUsedAt: 1, transport: 'ssh', sshHostId: 'devbox' };

    mocks.globalConnections.set([localConn, relayConn, sshConn]);
    mocks.globalConnection.set(localConn);

    // 1. Setup 3 concurrent windows bound to 3 distinct instances with distinct placements & chats
    const mainWin = createDesktopWindowState('main', { initialConnectionId: 'local' });
    mainWin.setState({
      activeMainTab: 'chat',
      activeChat: { kind: 'session', id: 'ses-local', title: 'Local Task', directory: '/local' },
    });
    mocks.placementsByWindow.set('main', { bounds: { x: 40, y: 40, width: 1200, height: 780 } });

    const win2Id = openNewDesktopWindow({
      connectionId: 'relay-1',
      mainTab: 'assistant',
      activeChat: null,
    });
    mocks.placementsByWindow.set(win2Id, { bounds: { x: 140, y: 120, width: 1180, height: 760 } });

    const win3Id = openNewDesktopWindow({
      connectionId: 'ssh:devbox',
      mainTab: 'chat',
      activeChat: { kind: 'session', id: 'ses-ssh', title: 'SSH Remote Build', directory: '/srv/app' },
    });
    mocks.placementsByWindow.set(win3Id, { bounds: { x: 260, y: 180, width: 1280, height: 820 } });

    // 2. Full Quit: freeze & persist snapshot, then simulate OS sequentially closing windows
    const frozenEntries = await handleDesktopQuitFreeze();
    expect(frozenEntries.map(e => [e.windowId, e.connectionId])).toEqual([
      ['main', 'local'],
      [win2Id, 'relay-1'],
      [win3Id, 'ssh:devbox'],
    ]);
    expect(isDesktopWindowSessionFrozen()).toBe(true);

    closeDesktopMainWindow(win3Id);
    closeDesktopMainWindow(win2Id);
    disposeDesktopWindowState('main');

    // Storage snapshot must still hold all 3 windows untouched after sequential closes
    const storedAfterQuit = JSON.parse(mocks.storageMap.get(DESKTOP_WINDOW_SESSION_STORAGE_KEY) || '[]');
    expect(storedAfterQuit).toHaveLength(3);

    // 3. Simulate cold relaunch (in-memory windows cleared, SSH tunnel not yet up)
    resetDesktopWindowManagerForTest();
    desktopHostPool.disposeAll();
    mocks.nativeCalls.length = 0;

    let sshTunnelUp = false;
    mocks.state.nativeHandler = async (name, body) => {
      if (name === 'connection.list') {
        const list = sshTunnelUp ? [localConn, relayConn, sshConn] : [localConn, relayConn];
        return {
          connections: list,
          selected: 'local',
          runtimeScope: { hostID: 'local', lease: 'lease-local' },
          leases: {
            local: { hostID: 'local', lease: 'lease-local' },
            'relay-1': { hostID: 'relay-1', lease: 'lease-relay-1' },
            ...(sshTunnelUp ? { 'ssh:devbox': { hostID: 'ssh:devbox', lease: 'lease-ssh' } } : {}),
          },
        };
      }
      if (name === 'desktop.ssh.list') {
        return {
          hosts: [{ id: 'devbox', label: 'DevBox', host: 'devbox.internal', autoUpgrade: true, createdAt: 1, updatedAt: 1 }],
          statuses: {},
        };
      }
      if (name === 'desktop.ssh.connect') {
        expect(body).toEqual({ id: 'devbox', select: false });
        sshTunnelUp = true;
        return {
          status: { id: 'devbox', phase: 'connected', localPort: 41001, connectionId: 'ssh:devbox', updatedAt: 10 },
          connection: sshConn,
          runtimeScope: { hostID: 'ssh:devbox', lease: 'lease-ssh' },
          snapshot: {
            connections: [localConn, relayConn, sshConn],
            selected: 'local',
            runtimeScope: { hostID: 'local', lease: 'lease-local' },
          },
        };
      }
      if (name === 'connection.activate') {
        const id = String(body.id);
        return {
          connection: id === 'relay-1' ? relayConn : localConn,
          runtimeScope: { hostID: id, lease: `lease-${id}` },
          snapshot: {
            connections: sshTunnelUp ? [localConn, relayConn, sshConn] : [localConn, relayConn],
            selected: 'local',
            runtimeScope: { hostID: 'local', lease: 'lease-local' },
          },
        };
      }
      return null;
    };

    const ensureLocalReady = vi.fn(async () => {});
    const restored = await restoreDesktopWindowSessionOnStartup({ ensureLocalReady });

    expect(ensureLocalReady).toHaveBeenCalledWith(true);
    expect(restored.sshReconnectErrors).toEqual({});
    expect(restored.plan.map(p => [p.windowId, p.connectionId, p.needsSshConnect])).toEqual([
      ['main', 'local', false],
      [win2Id, 'relay-1', false],
      [win3Id, 'ssh:devbox', true],
    ]);
    expect(secondaryDesktopWindowIds()).toEqual([win2Id, win3Id]);
    expect(getDesktopWindowState('main')?.boundConnectionId()).toBe('local');
    expect(getDesktopWindowState('main')?.state.activeChat()?.id).toBe('ses-local');
    expect(getDesktopWindowState(win2Id)?.boundConnectionId()).toBe('relay-1');
    expect(getDesktopWindowState(win2Id)?.state.activeMainTab()).toBe('assistant');
    expect(getDesktopWindowState(win3Id)?.boundConnectionId()).toBe('ssh:devbox');
    expect(getDesktopWindowState(win3Id)?.state.activeChat()?.id).toBe('ses-ssh');
    expect(mocks.restoredPlacements.get('main')).toEqual({ bounds: { x: 40, y: 40, width: 1200, height: 780 } });
    expect(mocks.nativeCalls.some(c => c.name === 'desktop.ssh.connect' && c.body.id === 'devbox')).toBe(true);
    expect(mocks.nativeCalls.some(c => c.name === 'connection.activate' && c.body.id === 'relay-1')).toBe(true);
  });

  test('a failed SSH inventory read must not persist a local replacement for a remote window', async () => {
    mocks.storageMap.set(DESKTOP_WINDOW_SESSION_STORAGE_KEY, JSON.stringify([
      { windowId: 'main', connectionId: 'local' },
      { windowId: 'main-2', connectionId: 'ssh:devbox', activeChat: { kind: 'session', id: 'remote', title: 'Build', directory: '/srv' } },
    ]));
    mocks.state.nativeHandler = async name => {
      if (name === 'connection.list') return { connections: [{ id: 'local', url: 'http://localhost' }], selected: 'local' };
      if (name === 'desktop.ssh.list' || name === 'desktop.ssh.connect') throw new Error('temporarily_unavailable');
      return null;
    };
    await restoreDesktopWindowSessionOnStartup({ ensureLocalReady: async () => {} });
    expect(getDesktopWindowState('main-2')?.boundConnectionId()).toBe('ssh:devbox');
    expect((await readPersistedDesktopWindowSession())[1]).toMatchObject({ connectionId: 'ssh:devbox', activeChat: { id: 'remote' } });
  });

  test('SSH reconnect failure on relaunch is isolated and never blocks restoring local or relay windows', async () => {
    const localConn = { id: 'local', label: 'This Computer', url: 'http://127.0.0.1:3456', lastUsedAt: 2, transport: 'direct' };
    const relayConn = { id: 'relay-1', label: 'Mac Studio', url: 'wss://relay.example', lastUsedAt: 1, transport: 'relay' };

    mocks.storageMap.set(
      DESKTOP_WINDOW_SESSION_STORAGE_KEY,
      JSON.stringify([
        { windowId: 'main', connectionId: 'local' },
        { windowId: 'main-2', connectionId: 'relay-1' },
        { windowId: 'main-3', connectionId: 'ssh:offline-box' },
      ]),
    );

    mocks.state.nativeHandler = async (name, body) => {
      if (name === 'connection.list') {
        return {
          connections: [localConn, relayConn],
          selected: 'local',
          runtimeScope: { hostID: 'local', lease: 'lease-local' },
        };
      }
      if (name === 'desktop.ssh.list') {
        return {
          hosts: [{ id: 'offline-box', label: 'Offline Box', host: 'offline.internal', createdAt: 1, updatedAt: 1 }],
          statuses: {},
        };
      }
      if (name === 'desktop.ssh.connect') {
        throw new Error('ssh_connection_refused');
      }
      if (name === 'connection.activate') {
        return {
          connection: relayConn,
          runtimeScope: { hostID: String(body.id), lease: 'lease-relay-1' },
          snapshot: { connections: [localConn, relayConn], selected: 'local', runtimeScope: { hostID: 'local', lease: 'lease-local' } },
        };
      }
      return null;
    };

    const ensureLocalReady = vi.fn(async () => {});
    const restored = await restoreDesktopWindowSessionOnStartup({ ensureLocalReady });

    expect(ensureLocalReady).toHaveBeenCalledWith(true);
    expect(restored.sshReconnectErrors).toEqual({ 'offline-box': 'ssh_connection_refused' });
    expect(secondaryDesktopWindowIds()).toEqual(['main-2', 'main-3']);
    expect(getDesktopWindowState('main')?.boundConnectionId()).toBe('local');
    expect(getDesktopWindowState('main-2')?.boundConnectionId()).toBe('relay-1');
    expect(getDesktopWindowState('main-3')?.boundConnectionId()).toBe('ssh:offline-box');
  });

  test('a delayed connection choice cannot reopen or retarget a closed window', async () => {
    const original = createDesktopWindowState('main-2', { initialConnectionId: 'local' });
    disposeDesktopWindowState('main-2');
    await switchDesktopWindowConnection('relay-1', original);
    expect(getDesktopWindowState('main-2')).toBeUndefined();
    const replacement = createDesktopWindowState('main-2', { initialConnectionId: 'local' });
    await switchDesktopWindowConnection('relay-1', original);
    expect(replacement.boundConnectionId()).toBe('local');
    expect(mocks.nativeCalls).toHaveLength(0);
  });

  test('switching a secondary window connection uses connection.activate without disturbing primary window or unrelated Mini Chats', async () => {
    const localConn = { id: 'local', label: 'This Computer', url: 'http://127.0.0.1:3456', lastUsedAt: 2, transport: 'direct' };
    const relayConn = { id: 'relay-1', label: 'Mac Studio', url: 'wss://relay.example', lastUsedAt: 1, transport: 'relay' };
    mocks.globalConnections.set([localConn, relayConn]);
    mocks.globalConnection.set(localConn);

    const mainWin = createDesktopWindowState('main', { initialConnectionId: 'local' });
    const secondId = openNewDesktopWindow({ connectionId: 'local' });

    mocks.state.nativeHandler = async (name, body) => {
      if (name === 'connection.activate') {
        return {
          connection: relayConn,
          runtimeScope: { hostID: String(body.id), lease: 'lease-relay' },
          snapshot: { connections: [localConn, relayConn], selected: 'local', runtimeScope: { hostID: 'local', lease: 'lease-local' } },
        };
      }
      if (name === 'connection.list') {
        return { connections: [localConn, relayConn], selected: 'local', runtimeScope: { hostID: 'local', lease: 'lease-local' } };
      }
      return null;
    };

    await switchDesktopWindowConnection('relay-1', getDesktopWindowState(secondId)!);
    expect(mainWin.boundConnectionId()).toBe('local');
    expect(getDesktopWindowState(secondId)?.boundConnectionId()).toBe('relay-1');
    expect(mocks.nativeCalls.some(c => c.name === 'connection.activate' && c.body.id === 'relay-1')).toBe(true);
    expect(mocks.nativeCalls.some(c => c.name === 'connection.select')).toBe(false);

    // Removing relay-1 closes only relay-1's Mini Chat, leaving local's Mini Chat intact
    desktopHostPool.getOrCreate('local');
    desktopHostPool.getOrCreate('relay-1');
    registerMiniChatWindowOwner('mini-chat:local:s1', 'local');
    registerMiniChatWindowOwner('mini-chat:relay-1:s2', 'relay-1');

    mocks.state.nativeHandler = async name => {
      if (name === 'connection.list') {
        return { connections: [localConn], selected: 'local', runtimeScope: { hostID: 'local', lease: 'lease-local' } };
      }
      return null;
    };
    await syncHostPoolFromNative();
    expect(mocks.closedWindowIds).toEqual(['mini-chat:relay-1:s2']);
  });

  test('handleDesktopQuitFreeze flushes pending debounced drafts before quit completes', async () => {
    const { openDraft } = await import('./drafts');
    const localConn = { id: 'local', label: 'This Computer', url: 'http://127.0.0.1:3456', lastUsedAt: 1, transport: 'direct' };
    mocks.globalConnections.set([localConn]);
    mocks.globalConnection.set(localConn);
    const mainWin = createDesktopWindowState('main', { initialConnectionId: 'local' });
    mainWin.setState({
      contextPanelOpen: true,
      rightSidebarOpen: false,
      contextTabs: [{ id: 'file:/repo/app.ts', kind: 'file', title: 'app.ts', directory: '/repo', path: '/repo/app.ts' }],
      activeContextTabId: 'file:/repo/app.ts',
    });

    const target = { kind: 'session' as const, id: 'ses_quit_draft', title: 'Quit Draft', directory: '/repo/app' };
    const draft = openDraft('local', target, { persistChatDraft: () => true });
    await draft.ready;
    draft.setDraftText('typed right before Cmd+Q');
    expect(mocks.storageMap.get(draft.key)).toBeUndefined();

    await handleDesktopQuitFreeze();
    const saved = mocks.storageMap.get(draft.key);
    expect(saved).toBeDefined();
    expect(JSON.parse(saved!).draft).toBe('typed right before Cmd+Q');

    const savedLayout = mocks.storageMap.get('yuri.nsh.desktop.layout.v1');
    expect(savedLayout).toBeDefined();
    const parsedLayout = JSON.parse(savedLayout!);
    expect(parsedLayout.contextPanelOpen).toBe(true);
    expect(parsedLayout.contextTabs.map((t: { id: string }) => t.id)).toEqual(['file:/repo/app.ts']);
    expect(parsedLayout.activeContextTabId).toBe('file:/repo/app.ts');
    await draft.close();
  });

  test('switchDesktopWindowConnection still calls desktop.ssh.connect (reuseIfConnected) when ssh:<id> is already persisted in app.connections', async () => {
    const localConn = { id: 'local', label: 'This Computer', url: 'http://127.0.0.1:3456', lastUsedAt: 2, transport: 'direct' };
    const staleSshConn = {
      id: 'ssh:devbox',
      label: 'DevBox',
      url: 'http://127.0.0.1:60038',
      lastUsedAt: 1,
      transport: 'ssh',
      sshHostId: 'devbox',
    };
    const refreshedSshConn = {
      ...staleSshConn,
      url: 'http://127.0.0.1:61234',
      lastUsedAt: 3,
    };
    mocks.globalConnections.set([localConn, staleSshConn]);
    mocks.globalConnection.set(localConn);

    const mainWin = createDesktopWindowState('main', { initialConnectionId: 'local' });

    mocks.state.nativeHandler = async (name, body) => {
      if (name === 'desktop.ssh.connect') {
        expect(body).toEqual({ id: 'devbox', select: false, reuseIfConnected: true });
        return {
          status: { id: 'devbox', phase: 'connected', localPort: 61234, connectionId: 'ssh:devbox', updatedAt: 20 },
          connection: refreshedSshConn,
          runtimeScope: { hostID: 'ssh:devbox', lease: 'lease-ssh-fresh' },
          snapshot: {
            connections: [localConn, refreshedSshConn],
            selected: 'local',
            runtimeScope: { hostID: 'local', lease: 'lease-local' },
            leases: {
              local: { hostID: 'local', lease: 'lease-local' },
              'ssh:devbox': { hostID: 'ssh:devbox', lease: 'lease-ssh-fresh' },
            },
          },
        };
      }
      if (name === 'connection.activate') {
        return {
          connection: refreshedSshConn,
          runtimeScope: { hostID: 'ssh:devbox', lease: 'lease-ssh-fresh' },
          snapshot: {
            connections: [localConn, refreshedSshConn],
            selected: 'local',
            runtimeScope: { hostID: 'local', lease: 'lease-local' },
            leases: {
              local: { hostID: 'local', lease: 'lease-local' },
              'ssh:devbox': { hostID: 'ssh:devbox', lease: 'lease-ssh-fresh' },
            },
          },
        };
      }
      if (name === 'connection.list') {
        return {
          connections: [localConn, refreshedSshConn],
          selected: 'local',
          runtimeScope: { hostID: 'local', lease: 'lease-local' },
        };
      }
      return null;
    };

    await switchDesktopWindowConnection('ssh:devbox', mainWin);
    expect(mocks.nativeCalls.some(c => c.name === 'desktop.ssh.connect' && c.body.id === 'devbox')).toBe(true);
    expect(mocks.nativeCalls.some(c => c.name === 'connection.activate' && c.body.id === 'ssh:devbox')).toBe(true);
    expect(mainWin.boundConnectionId()).toBe('ssh:devbox');
  });

  test('new windows reuse a hidden main before adding another secondary to a remote workspace', () => {
    openNewDesktopWindow({ windowId: 'main', connectionId: 'local' });
    const remote = openNewDesktopWindow({ connectionId: 'relay-1' });
    closeDesktopMainWindow('main');
    mocks.shownWindowIds.length = 0;
    expect(openNewDesktopWindow()).toBe('main');
    expect(mocks.shownWindowIds).toEqual(['main']);
    expect(getDesktopWindowState('main')?.boundConnectionId()).toBe('local');
    expect(getDesktopWindowState(remote)?.boundConnectionId()).toBe('relay-1');
    expect(openNewDesktopWindow()).not.toBe('main');
    closeDesktopMainWindow('main');
    expect(openNewDesktopWindow({ connectionId: 'relay-1' })).toBe('main');
    expect(getDesktopWindowState('main')?.boundConnectionId()).toBe('relay-1');
  });

  test('Dock reopen focuses open or minimized windows and reopens the last closed workspace when no windows remain', () => {
    const placement = { mode: 'normal', bounds: { x: 120, y: 80, width: 1320, height: 840 } };
    openNewDesktopWindow({
      windowId: 'main',
      connectionId: 'relay-1',
      mainTab: 'assistant',
      activeChat: { kind: 'session', id: 'ses-dock', title: 'Dock Session', directory: '/repo' },
      placement,
    });
    mocks.placementsByWindow.set('main', placement);

    // 1. Minimized window: Dock reopen focuses directly without redundant show() (macOS direct_restore).
    mocks.shownWindowIds.length = 0;
    mocks.focusedWindowIds.length = 0;
    mocks.minimizedWindowIds.add('main');
    expect(focusAnyOpenDesktopWindow()).toBe('main');
    expect(mocks.shownWindowIds).toEqual([]);
    expect(mocks.focusedWindowIds).toEqual(['main']);
    mocks.minimizedWindowIds.delete('main');

    // 2. Closing main while secondary stays open: Dock reopen focuses secondary, never hidden main.
    const secondId = openNewDesktopWindow({ connectionId: 'local' });
    closeDesktopMainWindow('main');
    expect(primaryDesktopWindowOpen()).toBe(false);
    mocks.shownWindowIds.length = 0;
    mocks.focusedWindowIds.length = 0;
    expect(focusAnyOpenDesktopWindow()).toBe(secondId);
    expect(mocks.shownWindowIds).toEqual([secondId]);
    expect(mocks.focusedWindowIds).toEqual([secondId]);

    // 3. Closing the last remaining window: Dock reopen reuses hidden main window with lastClosedWindow state.
    const secondPlacement = { mode: 'normal', bounds: { x: 200, y: 140, width: 1200, height: 780 } };
    mocks.placementsByWindow.set(secondId, secondPlacement);
    getDesktopWindowState(secondId)?.setState({
      activeMainTab: 'chat',
      activeChat: { kind: 'session', id: 'ses-last', title: 'Last Closed', directory: '/last' },
    });
    closeDesktopMainWindow(secondId);
    expect(listDesktopWindowIds()).toEqual([]);
    mocks.focusedWindowIds.length = 0;
    mocks.restoredPlacements.clear();

    // 3b. Even if a background global reader recreates `main` in windowRegistry while primary is closed,
    // Dock reopen must still recognize zero open windows and remount primary instead of showing a blank window.
    createDesktopWindowState('main');
    expect(listDesktopWindowIds()).toContain('main');
    expect(primaryDesktopWindowOpen()).toBe(false);

    const reopenedId = focusAnyOpenDesktopWindow();
    expect(reopenedId).toBe('main');
    expect(primaryDesktopWindowOpen()).toBe(true);
    expect(getDesktopWindowState('main')?.boundConnectionId()).toBe('local');
    expect(getDesktopWindowState('main')?.state.activeChat()?.id).toBe('ses-last');
    expect(mocks.restoredPlacements.get('main')).toEqual(secondPlacement);
    expect(mocks.focusedWindowIds).toContain('main');

    // 4. If main WindowRef is permanently unavailable, Dock reopen falls back to a fresh secondary window.
    closeDesktopMainWindow('main');
    mocks.unavailableWindowIds.add('main');
    const fallbackId = focusAnyOpenDesktopWindow();
    expect(fallbackId).not.toBeNull();
    expect(fallbackId).not.toBe('main');
    expect(secondaryDesktopWindowIds()).toContain(fallbackId);
    expect(getDesktopWindowState(fallbackId!)?.state.activeChat()?.id).toBe('ses-last');
  });

  test('keeps the macOS deferred-chrome Dock reopen guard in desktop/window-appearance/stage.mjs', () => {
    const directory = path.dirname(fileURLToPath(import.meta.url));
    const stageSource = readFileSync(path.join(directory, 'desktop/window-appearance/stage.mjs'), 'utf8');
    expect(stageSource).toContain("edit('nsh-platform-macos/src/app.rs'");
    expect(stageSource).toContain('surface.main_window.deferred_chrome.get()');
    expect(stageSource).toContain('show_host: !any_window_visible && !deferred_host_chrome');
  });
});
