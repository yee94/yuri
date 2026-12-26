import { signal, untracked } from 'nsh';
import { isAvailable as isDesktopAvailable, Window, type WindowPlacement, type WindowRef } from 'nsh/desktop';
import type { ChatTarget, Connection } from './model';
import { flushAllDrafts } from './drafts';
import { native } from './runtime';
import { app, loadConnections } from './state';
import {
  collectOpenDesktopWindowSessionEntries,
  createDesktopWindowState,
  disposeDesktopWindowState,
  flushAllDesktopLayouts,
  freezeDesktopWindowSessionForQuit,
  getDesktopWindowState,
  getFocusedDesktopWindowId,
  listDesktopWindowIds,
  persistDesktopWindowSession,
  planDesktopWindowRestore,
  readPersistedDesktopWindowSession,
  setDesktopWindowSessionRestoring,
  setFocusedDesktopWindowId,
  unfreezeDesktopWindowSession,
  type DesktopWindowState,
  type DesktopMainTab,
  type PersistedDesktopWindowEntry,
  type PlannedDesktopWindowRestore,
} from './desktop-state';
import { desktopHostPool, type HostPoolConnectionSnapshot } from './desktop-host-pool';
import { connectSshHost, listSshHosts } from './desktop-ssh-core';

const MAIN_WINDOW_ID = 'main';

type DesktopInstanceChoice = Pick<Connection, 'id' | 'label' | 'url' | 'transport' | 'sshHostId'>;
const LOCAL_INSTANCE_CHOICE: DesktopInstanceChoice = { id: 'local', label: '', url: '' };

export function desktopInstanceChoices(): readonly DesktopInstanceChoice[] {
  const connections = app.connections();
  return connections.some(conn => conn.id === 'local') ? connections : [LOCAL_INSTANCE_CHOICE, ...connections];
}

const primaryWindowOpenSignal = signal(true);
const secondaryWindowIdsSignal = signal<string[]>([]);
let nextWindowSequence = 2;
let lastClosedWindow: PersistedDesktopWindowEntry | undefined;
let initialDesktopStartupDone = false;

const windowRefs = new Map<string, WindowRef>();
const miniChatOwners = new Map<string, string>(); // miniChatWindowId -> connectionId

export const primaryDesktopWindowOpen = primaryWindowOpenSignal;
export const secondaryDesktopWindowIds = secondaryWindowIdsSignal;
export function listOpenDesktopWindowIds(): string[] {
  const openIds: string[] = [];
  if (untracked(primaryWindowOpenSignal)) {
    openIds.push(MAIN_WINDOW_ID);
  }
  for (const id of untracked(secondaryWindowIdsSignal)) {
    if (id !== MAIN_WINDOW_ID && !openIds.includes(id)) {
      openIds.push(id);
    }
  }
  return openIds;
}
export function hasCompletedInitialDesktopStartup(): boolean {
  return initialDesktopStartupDone;
}
export function markInitialDesktopStartupCompleted(): void {
  initialDesktopStartupDone = true;
}

export function allocateDesktopWindowId(): string {
  const existing = new Set<string>([
    MAIN_WINDOW_ID,
    ...untracked(secondaryWindowIdsSignal),
    ...listDesktopWindowIds(),
  ]);
  while (existing.has(`main-${nextWindowSequence}`)) {
    nextWindowSequence++;
  }
  const id = `main-${nextWindowSequence}`;
  nextWindowSequence++;
  return id;
}

export function registerDesktopWindowRef(windowId: string, ref: WindowRef | null): void {
  if (!ref) {
    windowRefs.delete(windowId);
    return;
  }
  windowRefs.set(windowId, ref);
}

export function getDesktopWindowRef(windowId: string): WindowRef | null {
  return windowRefs.get(windowId) ?? (isDesktopAvailable ? Window.get(windowId) : null);
}

export function syncDesktopWindowPlacement(windowId: string, ref?: WindowRef | null): void {
  const winState = getDesktopWindowState(windowId);
  if (!winState) return;
  const targetRef = ref ?? getDesktopWindowRef(windowId);
  const placement = targetRef?.state()?.placement;
  if (placement) {
    winState.placement.set(placement);
  }
}

export function captureAllWindowPlacements(): void {
  for (const windowId of listDesktopWindowIds()) {
    syncDesktopWindowPlacement(windowId);
  }
}

export function registerMiniChatWindowOwner(winId: string, connectionId: string): void {
  miniChatOwners.set(winId, connectionId);
}

export function unregisterMiniChatWindowOwner(winId: string): void {
  miniChatOwners.delete(winId);
}

export function listMiniChatWindowOwners(): ReadonlyMap<string, string> {
  return miniChatOwners;
}

export function closeMiniChatWindowsForConnection(connectionId: string): string[] {
  const closed: string[] = [];
  for (const [winId, ownerConnId] of [...miniChatOwners.entries()]) {
    if (ownerConnId !== connectionId) continue;
    miniChatOwners.delete(winId);
    closed.push(winId);
    if (isDesktopAvailable) {
      try {
        Window.get(winId)?.close();
      } catch {
        // Window may already be closed.
      }
    }
  }
  return closed;
}

export async function syncHostPoolFromNative(): Promise<HostPoolConnectionSnapshot | null> {
  try {
    const raw = (await native('connection.list')) as HostPoolConnectionSnapshot | null;
    if (!raw || !Array.isArray(raw.connections)) return null;
    const prevIds = new Set(desktopHostPool.activeConnectionIds());
    desktopHostPool.syncConnections(raw);
    const nextIds = new Set(raw.connections.map((c: Connection) => c.id));
    for (const id of prevIds) {
      if (!nextIds.has(id)) {
        closeMiniChatWindowsForConnection(id);
      }
    }
    return raw;
  } catch {
    return null;
  }
}

export type OpenDesktopWindowOptions = {
  windowId?: string;
  connectionId?: string | null;
  mainTab?: DesktopMainTab;
  activeChat?: ChatTarget | null;
  placement?: unknown;
  persist?: boolean;
};

export function openNewDesktopWindow(options: OpenDesktopWindowOptions = {}): string {
  // After closePress the implicit NSH window is hidden, not destroyed. New
  // secondary windows can stay blank until its workspace is mounted again.
  const windowId = options.windowId?.trim() || (
    !untracked(primaryWindowOpenSignal) && isDesktopAvailable && Window.get(MAIN_WINDOW_ID)
      ? MAIN_WINDOW_ID
      : allocateDesktopWindowId()
  );
  const { connectionId: targetConnectionId = 'local' } = options;

  const winState = createDesktopWindowState(windowId, {
    initialConnectionId: targetConnectionId,
    ...(options.placement !== undefined ? { placement: options.placement } : {}),
  });
  if (targetConnectionId !== null && untracked(winState.boundConnectionId) !== targetConnectionId) {
    winState.boundConnectionId.set(targetConnectionId);
  }
  if (options.mainTab) {
    winState.setState('activeMainTab', options.mainTab);
  }
  if (options.activeChat !== undefined) {
    winState.setState({
      activeChat: options.activeChat,
      newSessionDraftOpen: options.activeChat === null,
    });
  }

  if (windowId !== MAIN_WINDOW_ID) {
    const currentList = untracked(secondaryWindowIdsSignal);
    if (!currentList.includes(windowId)) {
      secondaryWindowIdsSignal.set([...currentList, windowId]);
    } else if (isDesktopAvailable) {
      Window.get(windowId)?.focus();
    }
  } else {
    primaryWindowOpenSignal.set(true);
    if (isDesktopAvailable) {
      const mainRef = Window.get(MAIN_WINDOW_ID);
      if (mainRef) {
        if (options.placement) {
          try {
            mainRef.setPlacement(options.placement as WindowPlacement);
          } catch {
            // Placement may be stale on changed display topology.
          }
        }
        presentDesktopWindowRef(mainRef);
      }
    }
  }

  lastClosedWindow = undefined;
  setFocusedDesktopWindowId(windowId);
  if (options.persist !== false) {
    void persistDesktopWindowSession();
  }
  return windowId;
}

export function closeDesktopMainWindow(windowId: string): void {
  const openBeforeClose = listOpenDesktopWindowIds();
  const win = getDesktopWindowState(windowId);
  if (!win && !openBeforeClose.includes(windowId)) return;
  syncDesktopWindowPlacement(windowId);
  const openEntries = collectOpenDesktopWindowSessionEntries().filter(entry =>
    openBeforeClose.includes(entry.windowId),
  );
  lastClosedWindow =
    openBeforeClose.length === 1 && openBeforeClose[0] === windowId
      ? openEntries.find(entry => entry.windowId === windowId) ?? openEntries[0]
      : undefined;
  void win?.flushPersistLayout();
  windowRefs.delete(windowId);
  if (windowId === MAIN_WINDOW_ID) {
    primaryWindowOpenSignal.set(false);
  } else {
    const current = untracked(secondaryWindowIdsSignal);
    if (current.includes(windowId)) {
      secondaryWindowIdsSignal.set(current.filter(id => id !== windowId));
    }
  }
  disposeDesktopWindowState(windowId);
  void flushAllDrafts().catch(() => {});
  const remainingOpen = new Set(listOpenDesktopWindowIds());
  const remainingEntries = collectOpenDesktopWindowSessionEntries().filter(entry =>
    remainingOpen.has(entry.windowId),
  );
  void persistDesktopWindowSession(
    remainingEntries.length > 0 ? remainingEntries : lastClosedWindow ? [lastClosedWindow] : undefined,
  );
}

export async function switchDesktopWindowConnection(
  connectionId: string,
  winState: DesktopWindowState,
): Promise<void> {
  const id = connectionId.trim();
  const resolvedWindowId = winState.windowId;
  if (!id || getDesktopWindowState(resolvedWindowId) !== winState) return;
  const prevConnId = untracked(winState.boundConnectionId);

  if (id === 'local') {
    await native('desktop.localServer.ensure', {
      select: resolvedWindowId === MAIN_WINDOW_ID,
    }, { timeout: 0 });
  } else if (id.startsWith('ssh:')) {
    const sshHostId = id.slice('ssh:'.length).trim();
    if (sshHostId) {
      const sshRes = await connectSshHost(sshHostId, {
        select: false,
        reuseIfConnected: true,
        timeoutMs: 120_000,
      });
      if (sshRes.snapshot) {
        desktopHostPool.syncConnections(sshRes.snapshot as HostPoolConnectionSnapshot);
      }
    }
  }

  let snapshot: HostPoolConnectionSnapshot | null = null;
  try {
    const activated = (await native('connection.activate', { id })) as {
      snapshot?: HostPoolConnectionSnapshot;
    } | null;
    if (activated?.snapshot) {
      snapshot = activated.snapshot;
    }
  } catch {
    // Legacy host without connection.activate falls back to connection.select.
    if (resolvedWindowId === MAIN_WINDOW_ID) {
      await native('connection.select', { id }).catch(() => {});
    }
  }

  if (snapshot) {
    desktopHostPool.syncConnections(snapshot);
  } else {
    snapshot = await syncHostPoolFromNative();
  }
  if (id === 'local' && !snapshot?.connections.some(conn => conn.id === id)) {
    throw new Error('local_connection_unavailable');
  }

  // Keep global connection list fresh without forcing other windows off their bound hosts.
  await loadConnections().catch(() => {});

  if (getDesktopWindowState(resolvedWindowId) !== winState || untracked(winState.boundConnectionId) !== prevConnId) return;
  if (prevConnId !== id) {
    winState.boundConnectionId.set(id);
  }
  const rt = desktopHostPool.getOrCreate(id);
  void rt.refresh().catch(() => {});
  await persistDesktopWindowSession();
}

export async function handleDesktopQuitFreeze(): Promise<PersistedDesktopWindowEntry[]> {
  captureAllWindowPlacements();
  const openIds = new Set(listOpenDesktopWindowIds());
  const entries = collectOpenDesktopWindowSessionEntries().filter(entry => openIds.has(entry.windowId));
  if (!entries.length && lastClosedWindow) entries.push(lastClosedWindow);
  await Promise.all([
    freezeDesktopWindowSessionForQuit(entries),
    flushAllDesktopLayouts().catch(() => {}),
    flushAllDrafts().catch(() => {}),
  ]);
  return entries;
}

function presentDesktopWindowRef(ref: WindowRef): void {
  if (ref.state()?.minimized) {
    // `focus()` alone uses macOS direct_restore (deminiaturize + makeKeyWindow) without stepped Dock frames.
    ref.focus();
    return;
  }
  ref.show();
  ref.focus();
}

export function focusAnyOpenDesktopWindow(): string | null {
  if (!isDesktopAvailable) return null;
  const openIds = listOpenDesktopWindowIds();
  const preferredId = getFocusedDesktopWindowId();
  const candidates = [
    ...(preferredId && openIds.includes(preferredId) ? [preferredId] : []),
    ...openIds.filter(id => id !== preferredId),
  ];
  for (const id of candidates) {
    const ref = getDesktopWindowRef(id);
    if (ref) {
      presentDesktopWindowRef(ref);
      setFocusedDesktopWindowId(id);
      return id;
    }
  }

  // All workspace windows were closed (macOS keep-alive / Dock reopen): reopen the last closed workspace.
  // Reuse the hidden implicit main window when still alive so implicit.node stays anchored at ROOT_ID.
  const last = lastClosedWindow;
  const fallbackConnectionId =
    last?.connectionId ??
    untracked(app.connection)?.id ??
    desktopHostPool.activeConnectionIds()[0] ??
    'local';
  return openNewDesktopWindow({
    connectionId: fallbackConnectionId,
    ...(last?.mainTab ? { mainTab: last.mainTab } : {}),
    ...(last?.activeChat !== undefined ? { activeChat: last.activeChat as ChatTarget | null } : {}),
    ...(last?.placement !== undefined ? { placement: last.placement } : {}),
  });
}

export type DesktopRestoreExecutionResult = {
  plan: PlannedDesktopWindowRestore[];
  sshReconnectErrors: Record<string, string>;
};

/**
 * Restores all persisted main windows and their bound connections after a full Quit + relaunch.
 * - Normal saved connections (`local` / `direct` / `relay`) activate concurrently.
 * - Persisted `ssh:<hostId>` bindings automatically rebuild their SSH tunnel (with non-blocking remote
 *   version check & auto-upgrade handled by the Rust SSH manager) without blocking other windows.
 */
export async function restoreDesktopWindowSessionOnStartup(options: {
  ensureLocalReady: (forceSelect: boolean) => Promise<void>;
  connectRemotePrimary?: (conn: Connection) => Promise<void>;
}): Promise<DesktopRestoreExecutionResult> {
  unfreezeDesktopWindowSession();
  setDesktopWindowSessionRestoring(true);
  const sshReconnectErrors: Record<string, string> = {};

  try {
    const [savedEntries, rawSnapshot, sshListResult] = await Promise.all([
      readPersistedDesktopWindowSession(),
      syncHostPoolFromNative(),
      listSshHosts().catch(() => null),
    ]);

    const connections = rawSnapshot?.connections ?? untracked(app.connections);
    const availableConnectionIds = new Set(connections.map(c => c.id));
    const savedSshHostIds = rawSnapshot && sshListResult ? sshListResult.hosts.map(h => h.id) : null;

    // If there is no prior multi-window session yet, preserve legacy single-window startup semantics.
    if (savedEntries.length === 0) {
      const mainWin = createDesktopWindowState(MAIN_WINDOW_ID);
      setDesktopWindowSessionRestoring(false);
      const currentConn = rawSnapshot
        ? connections.find(c => c.id === rawSnapshot.selected)
        : untracked(app.connection);
      if (currentConn && currentConn.id !== 'local') {
        mainWin.boundConnectionId.set(currentConn.id);
        mainWin.reconcilePersistedWorkspaceConnection(currentConn.id);
        await options.connectRemotePrimary?.(currentConn);
      } else {
        await options.ensureLocalReady(!currentConn);
        const resolvedId = untracked(app.connection)?.id ?? 'local';
        mainWin.boundConnectionId.set(resolvedId);
        mainWin.reconcilePersistedWorkspaceConnection(resolvedId);
      }
      return {
        plan: [
          {
            windowId: MAIN_WINDOW_ID,
            connectionId: untracked(mainWin.boundConnectionId) ?? 'local',
            needsSshConnect: false,
            fallbackApplied: false,
          },
        ],
        sshReconnectErrors,
      };
    }

    const plan = planDesktopWindowRestore(savedEntries, availableConnectionIds, savedSshHostIds);
    const main = plan[0]!;
    const connectRemotePrimary = options.connectRemotePrimary;
    const sshItems = plan.filter(item => item.needsSshConnect && item.sshHostId);
    const uniqueSshHostIds = [...new Set(sshItems.map(item => item.sshHostId!))];

    // 1. Apply window states and open all restored windows immediately (so each window binds its host cleanly).
    const secondaryIds: string[] = [];
    for (const item of plan) {
      const winState = createDesktopWindowState(item.windowId, {
        initialConnectionId: item.connectionId,
        ...(item.placement !== undefined ? { placement: item.placement } : {}),
      });
      winState.boundConnectionId.set(item.connectionId);
      winState.reconcilePersistedWorkspaceConnection(item.connectionId, {
        clearMismatched: item.fallbackApplied,
      });
      if (item.mainTab) {
        winState.setState('activeMainTab', item.mainTab);
      }
      if (item.activeChat !== undefined) {
        winState.setState({
          activeChat: item.activeChat as ChatTarget | null,
          newSessionDraftOpen: item.activeChat === null,
        });
      }
      if (item.windowId === MAIN_WINDOW_ID) {
        if (isDesktopAvailable && item.placement) {
          try {
            Window.get(MAIN_WINDOW_ID)?.setPlacement(item.placement as WindowPlacement);
          } catch {
            // Placement may be stale on changed display topology.
          }
        }
      } else {
        secondaryIds.push(item.windowId);
      }
    }
    secondaryWindowIdsSignal.set(secondaryIds);
    // The full set is known. A window can close while SSH is still connecting.
    setDesktopWindowSessionRestoring(false);

    // 2. Boot local server (if needed) and rebuild SSH tunnels in parallel without blocking unrelated windows.
    const tasks: Array<Promise<unknown>> = [];
    if (main.connectionId === 'local') {
      tasks.push(options.ensureLocalReady(true));
    } else if (connectRemotePrimary && main.sshHostId) {
      const sshHost = sshListResult?.hosts.find(host => host.id === main.sshHostId);
      const connection = connections.find(c => c.id === main.connectionId) ?? {
        id: main.connectionId,
        label: sshHost?.label || sshHost?.host || main.sshHostId,
        url: '',
        transport: 'ssh' as const,
        sshHostId: main.sshHostId,
        lastUsedAt: 0,
      };
      tasks.push(connectRemotePrimary(connection));
    }

    for (const sshHostId of uniqueSshHostIds) {
      if (connectRemotePrimary && sshHostId === main.sshHostId) continue;
      tasks.push(
        connectSshHost(sshHostId, { select: false })
          .then(res => {
            if (res.snapshot) {
              desktopHostPool.syncConnections(res.snapshot as HostPoolConnectionSnapshot);
            }
          })
          .catch(err => {
            sshReconnectErrors[sshHostId] = err instanceof Error ? err.message : String(err);
          }),
      );
    }

    // Activate any already-saved non-local, non-ssh connections concurrently.
    const directOrRelayIds = [
      ...new Set(
        plan
          .map(item => item.connectionId)
          .filter(id => id !== 'local' && !id.startsWith('ssh:') && availableConnectionIds.has(id)),
      ),
    ];
    for (const connId of directOrRelayIds) {
      let activation = native('connection.activate', { id: connId })
        .then(res => {
          const snap = (res as { snapshot?: HostPoolConnectionSnapshot } | null)?.snapshot;
          if (snap) desktopHostPool.syncConnections(snap);
        })
        .catch(() => {});
      if (connectRemotePrimary && connId === main.connectionId) {
        const connection = connections.find(c => c.id === connId);
        if (connection) activation = activation.then(() => connectRemotePrimary(connection));
      }
      tasks.push(activation);
    }

    await Promise.allSettled(tasks);
    await syncHostPoolFromNative();
    await loadConnections().catch(() => {});

    // Trigger initial refresh on all restored bound hosts.
    const uniqueBoundIds = [...new Set(plan.map(item => item.connectionId))];
    for (const connId of uniqueBoundIds) {
      if (connectRemotePrimary && connId === main.connectionId && connId !== 'local') continue;
      const rt = desktopHostPool.getOrCreate(connId);
      void rt.refresh().catch(() => {});
    }

    return { plan, sshReconnectErrors };
  } finally {
    setDesktopWindowSessionRestoring(false);
    void persistDesktopWindowSession();
  }
}

export function resetDesktopWindowManagerForTest(): void {
  lastClosedWindow = undefined;
  initialDesktopStartupDone = false;
  primaryWindowOpenSignal.set(true);
  secondaryWindowIdsSignal.set([]);
  nextWindowSequence = 2;
  windowRefs.clear();
  miniChatOwners.clear();
}
