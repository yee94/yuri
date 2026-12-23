import { shake } from 'radashi';
import { batch, Clipboard, cleanup, computed, effect, host, Overlay, platform, Scroll, signal, Text, untracked, View } from 'nsh';
import { Button, Popover, Terminal, type TerminalRef } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createDebouncedCallback, createInterval, createKeySet, createStore, createTimeout } from './kit';
import { record, sessionWorkLifecycleEvent, text } from './model';
import { app, sessionWork, subscribeRuntimeEvents } from './state';
import type { RemoteRuntimeTarget } from './runtime';
import { nativeAppearance } from './appearance';
import { desktopAddConversationQuote } from './desktop-selection';
import {
  computeTerminalTokenAnchor,
  extractTerminalPathCandidates,
  type ResolvedTerminalFileTarget,
  type TerminalCellHoverPayload,
  type TerminalCellPressPayload,
} from './desktop-terminal-file-link';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopSpinner,
  desktopCloseButtonHoverStyle,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  desktopInsertComposerPath,
  desktopRevalidateGitStatus,
  desktopTerminalScopeKey,
  hasPendingDesktopShellLogRequest,
  subscribeDesktopShellLogRequests,
  useDesktopWindowState,
  type DesktopShellLogRequest,
  useDesktopWindowActions,
} from './desktop-state';
import {
  desktopColorWithAlpha,
  desktopElevatedPaneStyle,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import {
  isDesktopTerminalFocused,
  setDesktopTerminalFocused,
  subscribeDesktopShortcutCommand,
} from './desktop-shortcuts';
import {
  createDesktopShellLogStream,
  fetchWorkspaceShells,
  formatShellBytes,
  formatShellDuration,
  stopWorkspaceShell,
  summarizeShellCommand,
  type DesktopShellSummary,
  type ShellLogSnapshotMeta,
  type ShellLogStatus,
  type ShellLogStreamController,
} from './desktop-shell-log';

type DesktopTerminalTab = {
  id: string;
  kind: 'pty' | 'shellLog';
  scopeKey: string;
  sessionId: string | null;
  title: string;
  directory: string;
  remote?: RemoteRuntimeTarget;
  status: 'connecting' | 'reconnecting' | 'ready' | 'closed' | 'error';
  error?: string;
  shellLog?: {
    shellId: string;
    command: string;
    cwd: string;
    shellStatus: ShellLogStatus;
    exitCode: number | null;
    pid: number | null;
    startedAt: number | null;
    completedAt: number | null;
    cursor: number;
    size: number;
    truncated: boolean;
    stopping?: boolean;
    hasLoadedOnce?: boolean;
    fallbackOutput?: string;
  };
};

let termCounter = 0;
const MAX_PENDING_PTY_CHUNKS = 128;
const FOCUS_RECLAIM_TIMEOUT_MS = 500;

function pathBasename(value: string): string {
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || value;
}

/**
 * Electron-aligned Bottom Terminal Dock powered by NSH 0.8.0's native Rust `Terminal` (vte):
 * - Interactive PTY tabs wired to Yuri Gateway's authenticated WS v2 PTY backend (`bun-terminal`).
 * - Read-only Background Shell Preview tabs streaming full history + live tail from OpenCode `/api/shell/:id/output`.
 */
export function DesktopTerminalDock() {
  const {
    desktopCurrentDirectory,
    desktopOpenFileAtLocation,
    desktopShowToast,
    desktopState,
    desktopToggleBottomTerminal,
    schedulePersistDesktopLayout,
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const ownerWindowId = useDesktopWindowState().windowId;
  const [dock, setDock] = createStore<{
    tabs: DesktopTerminalTab[];
    activeIdByScope: Record<string, string | null>;
    shellsMenuOpen: boolean;
    shellsLoading: boolean;
    workspaceShells: DesktopShellSummary[];
    recentShells: DesktopShellSummary[];
    copiedKey: string | null;
  }>({
    tabs: [],
    activeIdByScope: {},
    shellsMenuOpen: false,
    shellsLoading: false,
    workspaceShells: [],
    recentShells: [],
    copiedKey: null,
  });
  const nowTick = signal(Date.now());
  const hoveredTabs = createKeySet<string>();
  const stoppingShellIds = createKeySet<string>();
  const endedShellIds = new Set<string>();
  const alive = createActive(undefined, false);
  const focusTimer = createTimeout();
  const connectTimer = createTimeout();
  const copyTimer = createTimeout();
  const refs = new Map<string, TerminalRef>();
  const pendingBuffers = new Map<string, string[]>();
  const lastSizeByTab = new Map<string, { cols: number; rows: number }>();
  const pendingResizes = new Map<
    string,
    { sessionId: string; cols: number; rows: number; remote?: RemoteRuntimeTarget }
  >();
  const pendingConnects = new Map<string, { cwd: string; dueAt: number }>();
  const shellLogControllers = new Map<string, ShellLogStreamController>();
  const scopeTabSeq = new Map<string, number>();
  let connEpoch = 0;
  let reclaimingFocus = false;
  let focusLostWhileReclaiming = false;
  const reclaimTimer = createTimeout();
  let suppressAutoFocusScope: string | null = null;
  const fileActionMenu = signal<ResolvedTerminalFileTarget | null>(null);
  let fileResolveSeq = 0;
  let hoverResolveSeq = 0;
  let lastHoveredTermId = 0;
  let linkModifierDown = false;
  let lastSurfaceMouseUp: { tabId: string; pageX: number; pageY: number; ts: number } | null = null;
  let lastSurfaceHoveredTabId: string | null = null;
  const hoverLinkCache = new Map<
    string,
    { span: { startCol: number; endCol: number } | null; expiresAt: number }
  >();

  function flushTerminalHoverVisual(tabId?: string | null) {
    const id = tabId ?? untracked(activeId);
    if (!id) return;
    refs.get(id)?.write('');
  }

  function setNativeHoverLink(
    termId: number,
    span: { row: number; startCol: number; endCol: number } | null,
    tabId?: string | null,
  ) {
    if (!termId || !host.available()) return;
    void host
      .call('desktop.terminal.setHoverLink', { termId, span })
      .then(() => {
        if (alive()) flushTerminalHoverVisual(tabId);
      })
      .catch(() => {});
  }

  function clearTerminalHoverLink() {
    hoverResolveSeq += 1;
    if (lastHoveredTermId > 0) {
      const id = lastHoveredTermId;
      lastHoveredTermId = 0;
      setNativeHoverLink(id, null);
    }
  }

  function dismissFileActionMenu() {
    fileResolveSeq += 1;
    if (untracked(fileActionMenu) !== null) {
      fileActionMenu.set(null);
    }
  }

  // A tab handoff (close, switch, spawn) briefly leaves the dock without focus; hold the terminal-focused
  // state until the focus actually returns (`onFocusIn`), not for a fixed frame that a late `onFocusOut` can outlive.
  function beginFocusReclaim() {
    if (!reclaimingFocus) focusLostWhileReclaiming = false;
    reclaimingFocus = true;
    reclaimTimer.schedule(() => {
      if (!reclaimingFocus) return;
      const lost = focusLostWhileReclaiming;
      endFocusReclaim();
      if (lost) setDesktopTerminalFocused(false, ownerWindowId);
    }, FOCUS_RECLAIM_TIMEOUT_MS);
  }

  function endFocusReclaim() {
    reclaimingFocus = false;
    focusLostWhileReclaiming = false;
    reclaimTimer.clear();
  }

  const hasLiveShellTimer = computed(() =>
    dock.shellsMenuOpen() ||
    dock.tabs().some(tab => tab.kind === 'shellLog' && tab.shellLog?.shellStatus === 'running'),
  );
  createInterval(() => nowTick.set(Date.now()), () => (hasLiveShellTimer() ? 1000 : false), { active: alive });

  const selectedRemote = computed(() => {
    const activeChat = desktopState.activeChat();
    if (activeChat) return activeChat.remote;
    return typeof desktopState.draftRemoteProject === 'function'
      ? desktopState.draftRemoteProject()?.remote
      : undefined;
  });
  const currentRemoteTarget = () => untracked(selectedRemote);
  const hostKey = (remote?: RemoteRuntimeTarget) =>
    JSON.stringify(remote ? [remote.hubId, remote.hostId, remote.instanceId, remote.scopeGeneration] : null);
  const shellHost = computed(() => hostKey(selectedRemote()));

  function encodeRemoteTargetPayload(remote?: RemoteRuntimeTarget): Record<string, unknown> | undefined {
    if (!remote) return undefined;
    return shake({
      hubId: remote.hubId,
      hostId: remote.hostId,
      instanceId: remote.instanceId,
      ...(remote.scopeGeneration === undefined ? {} : { scopeGeneration: remote.scopeGeneration }),
    });
  }

  const flushResizes = createDebouncedCallback(() => {
    if (!alive() || !host.available()) {
      pendingResizes.clear();
      return;
    }
    const scope = app.runtimeScope();
    const entries = [...pendingResizes.values()];
    pendingResizes.clear();
    for (const { sessionId, cols, rows, remote } of entries) {
      const remoteTarget = encodeRemoteTargetPayload(remote);
      void host
        .call('terminal.resize', {
          expectedHost: scope,
          sessionId,
          cols,
          rows,
          ...(remoteTarget ? { remoteTarget } : {}),
        })
        .catch(() => {});
    }
  }, 60);

  function patchTabs(
    match: (item: DesktopTerminalTab) => boolean,
    patch: Partial<DesktopTerminalTab> | ((item: DesktopTerminalTab) => DesktopTerminalTab),
  ) {
    setDock('tabs', prev =>
      prev.map(item => {
        if (!match(item)) return item;
        return typeof patch === 'function' ? patch(item) : { ...item, ...patch };
      }),
    );
  }

  function rememberRecentShell(entry: DesktopShellSummary) {
    setDock('recentShells', prev => {
      const filtered = prev.filter(item => item.id !== entry.id);
      return [entry, ...filtered].slice(0, 24);
    });
  }

  function markWorkspaceShellEnded(
    shellId: string,
    nextStatus: 'exited' | 'cancelled',
    exitCode?: number | null,
  ) {
    if (!shellId) return;
    endedShellIds.add(shellId);
    if (endedShellIds.size > 512) {
      const oldest = endedShellIds.values().next().value;
      if (oldest) endedShellIds.delete(oldest);
    }
    const endedAt = Date.now();
    const existingWorkspace = untracked(dock.workspaceShells).find(item => item.id === shellId);
    const existingRecent = untracked(dock.recentShells).find(item => item.id === shellId);
    const existingTab = untracked(dock.tabs).find(
      item => item.kind === 'shellLog' && hostKey(item.remote) === untracked(shellHost) && item.shellLog?.shellId === shellId,
    );
    if (existingWorkspace) {
      setDock('workspaceShells', prev => prev.filter(item => item.id !== shellId));
    }
    const base = existingWorkspace ?? existingRecent;
    if (base) {
      rememberRecentShell({
        ...base,
        status: nextStatus,
        exitCode: exitCode !== undefined ? exitCode : base.exitCode,
        completedAt: base.completedAt ?? endedAt,
      });
    } else if (existingTab?.shellLog) {
      const sl = existingTab.shellLog;
      rememberRecentShell({
        id: shellId,
        directory: existingTab.directory,
        command: sl.command || existingTab.title,
        cwd: sl.cwd || existingTab.directory,
        status: nextStatus,
        exitCode: exitCode !== undefined ? exitCode : sl.exitCode,
        pid: sl.pid,
        startedAt: sl.startedAt,
        completedAt: sl.completedAt ?? endedAt,
        sessionID: '',
        fallbackOutput: sl.fallbackOutput,
      });
    }
  }

  async function hostRuntimeRequest(path: string, method = 'GET', body?: unknown, remote: RemoteRuntimeTarget | null = currentRemoteTarget() ?? null): Promise<unknown> {
    const scope = app.runtimeScope();
    if (!scope || !host.available()) throw new Error('Runtime unavailable');
    const verb = method.toUpperCase();
    const raw = remote
      ? await host.call('runtime.remoteRequest', shake({
          expectedHost: scope,
          remoteTarget: encodeRemoteTargetPayload(remote),
          path,
          method: verb,
          body,
        }))
      : await host.call('runtime.request', shake({
          expectedHost: scope,
          path,
          method: verb,
          body,
        }));
    const res = record(raw);
    if (
      typeof res.status === 'number' &&
      Number.isInteger(res.status) &&
      res.status >= 100 &&
      res.status <= 599 &&
      Object.prototype.hasOwnProperty.call(res, 'body')
    ) {
      if (res.status >= 200 && res.status < 300) return res.body;
      const errBody = record(res.body);
      throw Object.assign(
        new Error(`HTTP ${res.status}: ${text(errBody.message) || text(errBody.error) || 'Request failed'}`),
        { status: res.status },
      );
    }
    return raw;
  }

  function scheduleNextPendingConnect() {
    connectTimer.clear();
    if (!pendingConnects.size) return;
    let earliest = Infinity;
    for (const entry of pendingConnects.values()) {
      if (entry.dueAt < earliest) earliest = entry.dueAt;
    }
    connectTimer.schedule(() => {
      if (!alive()) return;
      const now = Date.now();
      const ready: Array<[string, string]> = [];
      for (const [id, entry] of pendingConnects) {
        if (entry.dueAt <= now) {
          pendingConnects.delete(id);
          ready.push([id, entry.cwd]);
        }
      }
      for (const [id, cwd] of ready) void connectTab(id, cwd);
      scheduleNextPendingConnect();
    }, Math.max(0, earliest - Date.now()));
  }

  function clearScheduledWork() {
    focusTimer.clear();
    connectTimer.clear();
    copyTimer.clear();
    pendingConnects.clear();
    flushResizes.cancel();
    pendingResizes.clear();
    lastSizeByTab.clear();
    for (const ctrl of shellLogControllers.values()) {
      ctrl.dispose();
    }
    shellLogControllers.clear();
  }

  function detachAllTabs() {
    if (!host.available()) return;
    for (const tab of untracked(dock.tabs)) {
      if (tab.kind === 'pty' && tab.sessionId) {
        void host.call('terminal.detach', { sessionId: tab.sessionId }).catch(() => {});
      }
    }
  }

  const directory = computed(() => desktopCurrentDirectory(app.projects()));
  const scopeKey = computed(() =>
    desktopTerminalScopeKey(desktopState.activeChat(), desktopState.draftDirectory()),
  );
  const currentTabs = computed(() => {
    const scope = scopeKey();
    return dock.tabs().filter(item => item.scopeKey === scope && (item.kind !== 'shellLog' || hostKey(item.remote) === shellHost()));
  });
  const activeId = computed(() => {
    const scope = scopeKey();
    const scoped = currentTabs();
    const preferred = dock.activeIdByScope()[scope] ?? null;
    if (preferred && scoped.some(item => item.id === preferred)) return preferred;
    return scoped[0]?.id ?? null;
  });
  const activeTab = computed(() => {
    const id = activeId();
    return currentTabs().find(item => item.id === id) ?? currentTabs()[0] ?? null;
  });

  // Live background shells from sessionWork + workspace /api/shell + remembered recent shells
  const liveSessionShells = computed<DesktopShellSummary[]>(() => {
    if (selectedRemote()) return [];
    const work = typeof sessionWork === 'function' ? sessionWork() : null;
    if (!work) return [];
    const activeChat = desktopState.activeChat();
    const curDir = directory();
    return work.shells
      .filter(s => (!activeChat || s.sessionID === activeChat.id || s.directory === curDir))
      .map(s => ({
        id: s.id,
        directory: s.directory || curDir,
        command: s.command || '',
        cwd: s.directory || curDir,
        status: 'running' as const,
        exitCode: null,
        pid: null,
        startedAt: s.startedAt ?? null,
        completedAt: null,
        sessionID: s.sessionID,
      }));
  });

  // Remember live shells as they appear so exiting shells stay accessible in recent history
  effect(() => {
    const live = liveSessionShells();
    if (!live.length) return;
    untracked(() => {
      for (const s of live) rememberRecentShell(s);
    });
  });

  const mergedBackgroundShells = computed(() => {
    const byId = new Map<string, DesktopShellSummary>();
    for (const item of dock.recentShells()) {
      byId.set(item.id, { ...item, status: item.status === 'running' ? 'exited' : item.status });
    }
    for (const item of dock.workspaceShells()) {
      if (item.status === 'running' && endedShellIds.has(item.id)) continue;
      byId.set(item.id, item);
    }
    for (const item of liveSessionShells()) {
      if (endedShellIds.has(item.id)) continue;
      const prev = byId.get(item.id);
      byId.set(item.id, {
        ...prev,
        ...item,
        command: item.command || prev?.command || '',
        startedAt: item.startedAt ?? prev?.startedAt ?? null,
      });
    }
    // Also reflect authoritative live status from any open shellLog tabs
    for (const tab of dock.tabs()) {
      if (tab.kind !== 'shellLog' || !tab.shellLog || hostKey(tab.remote) !== shellHost()) continue;
      const sl = tab.shellLog;
      const prev = byId.get(sl.shellId);
      byId.set(sl.shellId, {
        id: sl.shellId,
        directory: tab.directory,
        command: sl.command || prev?.command || tab.title,
        cwd: sl.cwd || tab.directory,
        status: sl.shellStatus,
        exitCode: sl.exitCode,
        pid: sl.pid,
        startedAt: sl.startedAt ?? prev?.startedAt ?? null,
        completedAt: sl.completedAt ?? prev?.completedAt ?? null,
        sessionID: prev?.sessionID ?? '',
      });
    }
    const list = [...byId.values()];
    list.sort((a, b) => {
      const aRun = a.status === 'running' ? 0 : 1;
      const bRun = b.status === 'running' ? 0 : 1;
      if (aRun !== bRun) return aRun - bRun;
      return (b.startedAt ?? 0) - (a.startedAt ?? 0);
    });
    return list;
  });

  const runningBackgroundShellCount = computed(
    () => mergedBackgroundShells().filter(item => item.status === 'running').length,
  );

  let shellRead = 0;
  let previousShellHost = untracked(shellHost);
  effect(() => {
    const next = shellHost();
    if (next === previousShellHost) return;
    previousShellHost = next;
    shellRead++;
    endedShellIds.clear();
    stoppingShellIds.clear();
    setDock({ workspaceShells: [], recentShells: [], shellsMenuOpen: false, shellsLoading: false });
  });
  async function refreshWorkspaceShells() {
    if (!alive() || !host.available() || !app.runtimeScope()) return;
    const read = ++shellRead;
    const dir = untracked(directory);
    setDock('shellsLoading', true);
    try {
      const list = await fetchWorkspaceShells(hostRuntimeRequest, dir);
      if (!alive() || read !== shellRead) return;
      setDock('workspaceShells', list);
      for (const item of list) rememberRecentShell(item);
    } catch {
      // Keep last known shells on transient error
    } finally {
      if (alive() && read === shellRead) setDock('shellsLoading', false);
    }
  }

  function setActiveIdForScope(scope: string, tabId: string | null) {
    setDock('activeIdByScope', prev => {
      if (tabId === null) {
        if (!(scope in prev)) return prev;
        const next = { ...prev };
        delete next[scope];
        return next;
      }
      if (prev[scope] === tabId) return prev;
      return { ...prev, [scope]: tabId };
    });
  }

  function writeToTabById(tabId: string, data: string, capChunks: number | null = MAX_PENDING_PTY_CHUNKS) {
    const ref = refs.get(tabId);
    if (ref) {
      ref.write(data);
    } else {
      const buf = pendingBuffers.get(tabId) ?? [];
      if (capChunks !== null && buf.length >= capChunks) buf.shift();
      buf.push(data);
      pendingBuffers.set(tabId, buf);
    }
  }

  function writeToTab(sessionId: string, data: string) {
    const tab = untracked(dock.tabs).find(item => item.kind === 'pty' && item.sessionId === sessionId);
    if (!tab) return;
    writeToTabById(tab.id, data, MAX_PENDING_PTY_CHUNKS);
  }

  function copyWithFeedback(key: string, value: string) {
    if (!value) return;
    void Clipboard.writeText(value)
      .then(() => {
        if (!alive()) return;
        setDock('copiedKey', key);
        copyTimer.schedule(() => {
          if (alive()) setDock('copiedKey', null);
        }, 1600);
      })
      .catch(() => {});
  }

  const unsub = host.on('terminal.event', raw => {
    if (!alive()) return;
    const msg = record(raw);
    const sid = text(msg.sessionId);
    const hostID = text(msg.hostID);
    const activeHostID = app.connection()?.id;
    if (hostID && activeHostID && hostID !== activeHostID) return;
    const ev = record(msg.event);
    const evType = text(ev.type);
    if (!sid) return;
    if (evType === 'ready' || evType === 'connected') {
      const target = untracked(dock.tabs).find(item => item.kind === 'pty' && item.sessionId === sid);
      if (target && target.status !== 'ready') {
        patchTabs(item => item.kind === 'pty' && item.sessionId === sid, { status: 'ready', error: undefined });
        const measured = lastSizeByTab.get(target.id);
        if (measured && (target.status === 'reconnecting' || measured.cols !== 100 || measured.rows !== 24)) {
          scheduleResize(target.id, sid, measured.cols, measured.rows, true);
        }
        if (
          untracked(activeTab)?.id === target.id &&
          desktopState.bottomTerminalOpen() &&
          desktopState.activeMainTab() === 'chat' &&
          suppressAutoFocusScope !== untracked(scopeKey)
        ) {
          refs.get(target.id)?.focus();
        }
      }
    } else if (evType === 'data' || evType === 'output') {
      const chunk = text(ev.data);
      const target = untracked(dock.tabs).find(item => item.kind === 'pty' && item.sessionId === sid);
      if (target && target.status === 'connecting') {
        patchTabs(item => item.kind === 'pty' && item.sessionId === sid, { status: 'ready', error: undefined });
      }
      if (chunk) writeToTab(sid, chunk);
    } else if (evType === 'reconnecting') {
      patchTabs(
        item => item.kind === 'pty' && item.sessionId === sid && (item.status === 'ready' || item.status === 'connecting'),
        { status: 'reconnecting' },
      );
    } else if (evType === 'error') {
      const errText = text(ev.message) || text(ev.code) || t('terminalView.error.startSessionFailed');
      if (ev.fatal === true) {
        patchTabs(item => item.kind === 'pty' && item.sessionId === sid, { status: 'error', error: errText });
      }
    } else if (evType === 'closed' || evType === 'exit') {
      patchTabs(item => item.kind === 'pty' && item.sessionId === sid, { status: 'closed' });
    }
  });
  cleanup(unsub);

  function addTerminalFileToChat(target: ResolvedTerminalFileTarget) {
    dismissFileActionMenu();
    const inserted = desktopInsertComposerPath(
      { path: target.path, directory: target.kind === 'directory' },
      ownerWindowId,
    );
    if (!inserted) {
      const label = target.line
        ? `${target.relativePath}:${target.line}${target.column ? `:${target.column}` : ''}`
        : target.relativePath;
      desktopAddConversationQuote(label, undefined, { windowId: ownerWindowId });
    }
  }

  function openTerminalFilePreview(target: ResolvedTerminalFileTarget) {
    dismissFileActionMenu();
    if (target.kind !== 'file') return;
    const workspaceDir = untracked(directory) || target.cwd;
    const activeChat = untracked(desktopState.activeChat);
    const remote = activeChat?.kind === 'session' ? activeChat.remote : undefined;
    desktopOpenFileAtLocation({
      directory: target.cwd || workspaceDir,
      path: target.path,
      ...(remote ? { remote } : {}),
      ...(target.line !== undefined
        ? {
            line: Math.max(0, target.line - 1),
            column: target.column !== undefined ? Math.max(0, target.column - 1) : 0,
          }
        : {}),
    });
  }

  function parseCellPressPayload(raw: unknown): TerminalCellPressPayload | null {
    const obj = record(raw);
    const lineText = text(obj.lineText);
    const row = typeof obj.row === 'number' && Number.isFinite(obj.row) ? obj.row : -1;
    const col = typeof obj.col === 'number' && Number.isFinite(obj.col) ? obj.col : -1;
    const cellWidth = typeof obj.cellWidth === 'number' && Number.isFinite(obj.cellWidth) ? obj.cellWidth : 0;
    const lineHeight = typeof obj.lineHeight === 'number' && Number.isFinite(obj.lineHeight) ? obj.lineHeight : 0;
    const positionX = typeof obj.positionX === 'number' && Number.isFinite(obj.positionX) ? obj.positionX : 0;
    const positionY = typeof obj.positionY === 'number' && Number.isFinite(obj.positionY) ? obj.positionY : 0;
    const pageX = typeof obj.pageX === 'number' && Number.isFinite(obj.pageX) ? obj.pageX : 0;
    const pageY = typeof obj.pageY === 'number' && Number.isFinite(obj.pageY) ? obj.pageY : 0;
    const clicks = typeof obj.clicks === 'number' && Number.isFinite(obj.clicks) ? obj.clicks : 0;
    if (row < 0 || col < 0 || !lineText || cellWidth <= 0 || lineHeight <= 0) return null;
    return {
      row,
      col,
      lineText,
      cellWidth,
      lineHeight,
      positionX,
      positionY,
      pageX,
      pageY,
      clicks,
      platformMod: obj.platformMod === true,
      controlMod: obj.controlMod === true,
      altMod: obj.altMod === true,
      shiftMod: obj.shiftMod === true,
      alternateScreen: obj.alternateScreen === true,
      osc7Cwd: typeof obj.osc7Cwd === 'string' && obj.osc7Cwd.trim() ? obj.osc7Cwd.trim() : null,
    };
  }

  const unsubCellPress = host.on('desktop.terminal.cellPress', raw => {
    if (!alive()) return;
    if (!untracked(desktopState.bottomTerminalOpen) || untracked(desktopState.activeMainTab) !== 'chat') return;
    const payload = parseCellPressPayload(raw);
    const hasLinkModifier =
      payload !== null &&
      (platform.os === 'macos'
        ? payload.platformMod && !payload.controlMod && !payload.altMod && !payload.shiftMod
        : payload.controlMod && !payload.platformMod && !payload.altMod && !payload.shiftMod);
    if (!payload || payload.clicks !== 1 || payload.alternateScreen || !hasLinkModifier) {
      dismissFileActionMenu();
      return;
    }
    const stamp = lastSurfaceMouseUp;
    const currentTab = untracked(activeTab);
    if (
      !stamp ||
      !currentTab ||
      stamp.tabId !== currentTab.id ||
      Date.now() - stamp.ts > 500 ||
      Math.abs(stamp.pageX - payload.pageX) > 3.5 ||
      Math.abs(stamp.pageY - payload.pageY) > 3.5
    ) {
      return;
    }
    lastSurfaceMouseUp = null;

    const candidates = extractTerminalPathCandidates(payload.lineText, payload.col);
    if (candidates.length === 0) {
      dismissFileActionMenu();
      return;
    }

    const seq = ++fileResolveSeq;
    const myEpoch = connEpoch;
    const tabId = currentTab.id;
    const workspaceDir = untracked(directory) || currentTab.directory;
    const fallbackCwd =
      currentTab.kind === 'shellLog'
        ? currentTab.shellLog?.cwd || currentTab.directory
        : currentTab.directory;

    void hostRuntimeRequest('/api/terminal/resolve-path', 'POST', {
      ...(currentTab.kind === 'pty' && currentTab.sessionId ? { sessionId: currentTab.sessionId } : {}),
      cwd: fallbackCwd,
      ...(payload.osc7Cwd ? { osc7Cwd: payload.osc7Cwd } : {}),
      workspaceDirectory: workspaceDir,
      candidates: candidates.map(c => ({
        raw: c.raw,
        index: c.index,
        ...(c.line !== undefined ? { line: c.line } : {}),
        ...(c.column !== undefined ? { column: c.column } : {}),
      })),
    })
      .then(resultRaw => {
        if (!alive() || myEpoch !== connEpoch || seq !== fileResolveSeq) return;
        if (untracked(activeTab)?.id !== tabId) return;
        const res = record(resultRaw);
        if (res.found !== true || typeof res.path !== 'string' || !res.path) {
          fileActionMenu.set(null);
          return;
        }
        const matchedIndex =
          typeof res.candidateIndex === 'number' && Number.isInteger(res.candidateIndex)
            ? res.candidateIndex
            : 0;
        const matchedCandidate = candidates[matchedIndex] ?? candidates[0]!;
        const anchor = computeTerminalTokenAnchor(payload, matchedCandidate);
        const resolvedLine =
          typeof res.line === 'number' && Number.isFinite(res.line) && res.line > 0
            ? Math.floor(res.line)
            : matchedCandidate.line;
        const resolvedColumn =
          typeof res.column === 'number' && Number.isFinite(res.column) && res.column > 0
            ? Math.floor(res.column)
            : matchedCandidate.column;
        fileActionMenu.set({
          tabId,
          cwd: text(res.cwd) || fallbackCwd,
          path: res.path,
          relativePath: text(res.relativePath) || res.path,
          displayLabel: matchedCandidate.display,
          kind: res.kind === 'directory' ? 'directory' : 'file',
          ...(resolvedLine !== undefined ? { line: resolvedLine } : {}),
          ...(resolvedColumn !== undefined ? { column: resolvedColumn } : {}),
          anchor,
        });
      })
      .catch(() => {
        if (alive() && seq === fileResolveSeq) {
          fileActionMenu.set(null);
        }
      });
  });
  cleanup(unsubCellPress);

  function parseCellHoverPayload(raw: unknown): TerminalCellHoverPayload | null {
    const obj = record(raw);
    const termId = typeof obj.termId === 'number' && Number.isFinite(obj.termId) ? obj.termId : 0;
    const active = obj.active === true;
    const row = typeof obj.row === 'number' && Number.isFinite(obj.row) ? obj.row : -1;
    const col = typeof obj.col === 'number' && Number.isFinite(obj.col) ? obj.col : -1;
    const lineText = text(obj.lineText);
    if (termId <= 0) return null;
    return {
      termId,
      active,
      row,
      col,
      lineText,
      alternateScreen: obj.alternateScreen === true,
      osc7Cwd: typeof obj.osc7Cwd === 'string' && obj.osc7Cwd.trim() ? obj.osc7Cwd.trim() : null,
    };
  }

  const unsubModifiers = host.on('desktop.modifiers', raw => {
    if (!alive() || !host.available()) return;
    const msg = record(raw);
    const nextDown = platform.os === 'macos' ? msg.command === true : msg.control === true;
    if (nextDown === linkModifierDown) return;
    linkModifierDown = nextDown;
    if (!nextDown) {
      clearTerminalHoverLink();
    }
    if (
      !nextDown ||
      (untracked(desktopState.bottomTerminalOpen) &&
        untracked(desktopState.activeMainTab) === 'chat' &&
        lastSurfaceHoveredTabId !== null &&
        lastSurfaceHoveredTabId === untracked(activeTab)?.id)
    ) {
      void host
        .call('desktop.terminal.hoverModifier', { active: nextDown })
        .then(() => {
          if (alive() && !nextDown) flushTerminalHoverVisual();
        })
        .catch(() => {});
    }
  });
  cleanup(unsubModifiers);

  const unsubCellHover = host.on('desktop.terminal.cellHover', raw => {
    if (!alive()) return;
    const payload = parseCellHoverPayload(raw);
    if (!payload) return;
    if (!payload.active) {
      if (lastHoveredTermId === payload.termId) {
        hoverResolveSeq += 1;
        lastHoveredTermId = 0;
      }
      return;
    }
    if (!untracked(desktopState.bottomTerminalOpen) || untracked(desktopState.activeMainTab) !== 'chat') return;
    const currentTab = untracked(activeTab);
    if (!currentTab || lastSurfaceHoveredTabId !== currentTab.id) return;

    lastHoveredTermId = payload.termId;
    if (payload.alternateScreen || payload.row < 0 || payload.col < 0 || !payload.lineText) {
      hoverResolveSeq += 1;
      setNativeHoverLink(payload.termId, null);
      return;
    }

    const candidates = extractTerminalPathCandidates(payload.lineText, payload.col);
    if (candidates.length === 0) {
      hoverResolveSeq += 1;
      setNativeHoverLink(payload.termId, null);
      return;
    }

    const workspaceDir = untracked(directory) || currentTab.directory;
    const fallbackCwd =
      currentTab.kind === 'shellLog'
        ? currentTab.shellLog?.cwd || currentTab.directory
        : currentTab.directory;
    const cacheKey = `${currentTab.id}\0${payload.osc7Cwd ?? fallbackCwd}\0${candidates.map(c => `${c.raw}:${c.startCol}-${c.endCol}`).join('|')}`;
    const nowTs = Date.now();
    const cached = hoverLinkCache.get(cacheKey);
    if (cached && cached.expiresAt > nowTs) {
      hoverResolveSeq += 1;
      setNativeHoverLink(
        payload.termId,
        cached.span
          ? {
              row: payload.row,
              startCol: cached.span.startCol,
              endCol: cached.span.endCol,
            }
          : null,
      );
      return;
    }
    if (cached) hoverLinkCache.delete(cacheKey);

    const seq = ++hoverResolveSeq;
    const myEpoch = connEpoch;
    const tabId = currentTab.id;
    const termId = payload.termId;

    void hostRuntimeRequest('/api/terminal/resolve-path', 'POST', {
      ...(currentTab.kind === 'pty' && currentTab.sessionId ? { sessionId: currentTab.sessionId } : {}),
      cwd: fallbackCwd,
      ...(payload.osc7Cwd ? { osc7Cwd: payload.osc7Cwd } : {}),
      workspaceDirectory: workspaceDir,
      candidates: candidates.map(c => ({
        raw: c.raw,
        index: c.index,
        ...(c.line !== undefined ? { line: c.line } : {}),
        ...(c.column !== undefined ? { column: c.column } : {}),
      })),
    })
      .then(resultRaw => {
        if (!alive() || myEpoch !== connEpoch || seq !== hoverResolveSeq) return;
        if (untracked(activeTab)?.id !== tabId || lastSurfaceHoveredTabId !== tabId) return;
        const res = record(resultRaw);
        if (hoverLinkCache.size >= 128) {
          const oldest = hoverLinkCache.keys().next().value;
          if (oldest !== undefined) hoverLinkCache.delete(oldest);
        }
        if (res.found !== true || typeof res.path !== 'string' || !res.path) {
          hoverLinkCache.set(cacheKey, { span: null, expiresAt: Date.now() + 2000 });
          setNativeHoverLink(termId, null);
          return;
        }
        const matchedIndex =
          typeof res.candidateIndex === 'number' && Number.isInteger(res.candidateIndex)
            ? res.candidateIndex
            : 0;
        const matchedCandidate = candidates[matchedIndex] ?? candidates[0]!;
        hoverLinkCache.set(cacheKey, {
          span: {
            startCol: matchedCandidate.startCol,
            endCol: matchedCandidate.endCol,
          },
          expiresAt: Date.now() + 3000,
        });
        setNativeHoverLink(termId, {
          row: payload.row,
          startCol: matchedCandidate.startCol,
          endCol: matchedCandidate.endCol,
        });
      })
      .catch(() => {
        if (alive() && seq === hoverResolveSeq) {
          setNativeHoverLink(termId, null);
        }
      });
  });
  cleanup(unsubCellHover);

  async function connectTab(localId: string, cwd: string) {
    const myEpoch = connEpoch;
    const isTabLive = () =>
      alive() && myEpoch === connEpoch && untracked(dock.tabs).some(tab => tab.id === localId);
    const scope = app.runtimeScope();
    if (!scope || !host.available()) {
      if (!alive() || myEpoch !== connEpoch) return;
      patchTabs(item => item.id === localId, {
        status: 'error',
        error: t('terminalView.error.startSessionFailed'),
      });
      return;
    }

    const tabRecord = untracked(dock.tabs).find(tab => tab.id === localId);
    const remoteTarget = encodeRemoteTargetPayload(tabRecord?.remote);
    const size = lastSizeByTab.get(localId) ?? { cols: 100, rows: 24 };
    let createdSessionId = '';
    try {
      const created = record(
        await host.call('terminal.create', {
          expectedHost: scope,
          cwd,
          cols: size.cols,
          rows: size.rows,
          ...(remoteTarget ? { remoteTarget } : {}),
        }),
      );
      const sid = text(created.sessionId) || text(created.id) || text(record(created.data).sessionId);
      createdSessionId = sid;
      if (!isTabLive()) {
        if (sid && host.available()) {
          void host
            .call('terminal.close', {
              expectedHost: scope,
              sessionId: sid,
              ...(remoteTarget ? { remoteTarget } : {}),
            })
            .catch(() => undefined);
        }
        return;
      }
      if (!sid) throw new Error('terminal_create_failed');
      patchTabs(item => item.id === localId, { sessionId: sid, error: undefined });
      await host.call('terminal.attach', {
        expectedHost: scope,
        sessionId: sid,
        ...(remoteTarget ? { remoteTarget } : {}),
      });
      if (!isTabLive()) {
        if (host.available()) {
          void host
            .call('terminal.close', {
              expectedHost: scope,
              sessionId: sid,
              ...(remoteTarget ? { remoteTarget } : {}),
            })
            .catch(() => undefined);
        }
        return;
      }
      patchTabs(item => item.id === localId && item.status === 'connecting', {
        status: 'ready',
        error: undefined,
      });
      const measured = lastSizeByTab.get(localId);
      if (measured && (measured.cols !== size.cols || measured.rows !== size.rows)) {
        scheduleResize(localId, sid, measured.cols, measured.rows, true);
      }
      if (
        untracked(activeTab)?.id === localId &&
        desktopState.bottomTerminalOpen() &&
        desktopState.activeMainTab() === 'chat' &&
        suppressAutoFocusScope !== untracked(scopeKey)
      ) {
        refs.get(localId)?.focus();
      }
    } catch (err) {
      if (!isTabLive()) {
        if (createdSessionId && host.available()) {
          void host
            .call('terminal.close', {
              expectedHost: scope,
              sessionId: createdSessionId,
              ...(remoteTarget ? { remoteTarget } : {}),
            })
            .catch(() => undefined);
        }
        return;
      }
      patchTabs(item => item.id === localId, {
        status: 'error',
        error: String(err).includes('terminal_create_http_501')
          ? t('terminalView.error.startSessionFailed')
          : err instanceof Error ? err.message : String(err),
      });
    }
  }

  function scheduleFocusTab(tabId: string, targetScope: string, delayMs = 16) {
    focusTimer.schedule(() => {
      if (
        !alive() ||
        !desktopState.bottomTerminalOpen() ||
        desktopState.activeMainTab() !== 'chat' ||
        untracked(scopeKey) !== targetScope ||
        suppressAutoFocusScope === targetScope ||
        untracked(activeId) !== tabId
      ) {
        return;
      }
      refs.get(tabId)?.focus();
    }, delayMs);
  }

  async function spawnTab(targetScope = untracked(scopeKey)) {
    const cwd = directory() || '.';
    const localId = `term-${++termCounter}`;
    const nextSeq = (scopeTabSeq.get(targetScope) ?? 0) + 1;
    scopeTabSeq.set(targetScope, nextSeq);
    const shouldFocus =
      targetScope === untracked(scopeKey) &&
      suppressAutoFocusScope !== targetScope;
    if (shouldFocus) {
      beginFocusReclaim();
      setDesktopTerminalFocused(true, ownerWindowId);
    }
    const capturedRemote = currentRemoteTarget();
    const nextTab: DesktopTerminalTab = {
      id: localId,
      kind: 'pty',
      scopeKey: targetScope,
      sessionId: null,
      title: `${t('layout.mainTab.terminal')} ${nextSeq}`,
      directory: cwd,
      ...(capturedRemote ? { remote: capturedRemote } : {}),
      status: 'connecting',
    };
    setDock(prev => ({
      ...prev,
      tabs: [...prev.tabs, nextTab],
      activeIdByScope: { ...prev.activeIdByScope, [targetScope]: localId },
    }));
    if (shouldFocus) {
      scheduleFocusTab(localId, targetScope, 16);
    }
    pendingConnects.set(localId, { cwd, dueAt: Date.now() + 180 });
    scheduleNextPendingConnect();
  }

  function startShellLogStreamForTab(tabId: string, req: DesktopShellLogRequest) {
    shellLogControllers.get(tabId)?.dispose();
    const myEpoch = connEpoch;
    const ctrl = createDesktopShellLogStream({
      id: req.id,
      directory: req.directory,
      initialCommand: req.command,
      fallbackOutput: req.fallbackOutput,
      // A stream (including DELETE) must never follow the currently focused chat.
      request: (path, method, body) => hostRuntimeRequest(path, method, body, req.remote ?? null),
      onReset: () => {
        pendingBuffers.delete(tabId);
        refs.get(tabId)?.reset();
      },
      onChunk: data => {
        if (!alive() || myEpoch !== connEpoch) return;
        // Never cap pending history chunks before <Terminal> ref mounts
        writeToTabById(tabId, data, null);
      },
      onMeta: (meta: ShellLogSnapshotMeta) => {
        if (!alive() || myEpoch !== connEpoch) return;
        const nextTitle = req.title || summarizeShellCommand(meta.command, 'Agent Shell');
        patchTabs(
          item => item.id === tabId,
          item => ({
            ...item,
            title: nextTitle,
            status: 'ready',
            error: meta.error,
            shellLog: {
              shellId: req.id,
              command: meta.command || item.shellLog?.command || '',
              cwd: meta.cwd || item.shellLog?.cwd || req.directory,
              shellStatus: meta.status,
              exitCode: meta.exitCode,
              pid: meta.pid,
              startedAt: meta.startedAt ?? item.shellLog?.startedAt ?? null,
              completedAt: meta.completedAt ?? item.shellLog?.completedAt ?? null,
              cursor: meta.cursor,
              size: meta.size,
              truncated: meta.truncated,
              stopping: meta.status !== 'running' ? false : item.shellLog?.stopping,
              hasLoadedOnce: true,
              fallbackOutput: item.shellLog?.fallbackOutput ?? req.fallbackOutput,
            },
          }),
        );
        if (hostKey(req.remote) !== untracked(shellHost)) return;
        rememberRecentShell({
          id: req.id,
          directory: req.directory,
          command: meta.command || req.command || '',
          cwd: meta.cwd || req.directory,
          status: meta.status,
          exitCode: meta.exitCode,
          pid: meta.pid,
          startedAt: meta.startedAt,
          completedAt: meta.completedAt,
          sessionID: '',
          fallbackOutput: req.fallbackOutput,
        });
        if (meta.status !== 'running') {
          markWorkspaceShellEnded(req.id, meta.status === 'cancelled' ? 'cancelled' : 'exited', meta.exitCode);
        }
      },
    });
    shellLogControllers.set(tabId, ctrl);
  }

  function openShellLogTab(req: DesktopShellLogRequest) {
    const targetScope = req.scopeKey || untracked(scopeKey);
    const isCurrentScope = targetScope === untracked(scopeKey);
    if (isCurrentScope) {
      suppressAutoFocusScope = null;
      beginFocusReclaim();
      setDesktopTerminalFocused(true, ownerWindowId);
    }
    const existing = untracked(dock.tabs).find(
      item => item.kind === 'shellLog' && item.scopeKey === targetScope && hostKey(item.remote) === hostKey(req.remote) && item.shellLog?.shellId === req.id,
    );
    if (existing) {
      setActiveIdForScope(targetScope, existing.id);
      if (req.fallbackOutput && existing.shellLog && !existing.shellLog.fallbackOutput) {
        patchTabs(
          item => item.id === existing.id,
          item => (item.shellLog ? { ...item, shellLog: { ...item.shellLog, fallbackOutput: req.fallbackOutput } } : item),
        );
      }
      if (existing.shellLog?.shellStatus === 'unavailable') {
        startShellLogStreamForTab(existing.id, {
          ...req,
          directory: existing.directory || req.directory || untracked(directory) || '.',
          command: req.command || existing.shellLog.command,
          fallbackOutput: req.fallbackOutput ?? existing.shellLog.fallbackOutput,
        });
      }
      if (isCurrentScope) {
        refs.get(existing.id)?.focus();
        scheduleFocusTab(existing.id, targetScope, 32);
      }
      return;
    }

    const localId = `shell-log-${++termCounter}`;
    const initialCommand = req.command?.trim() || '';
    const title = req.title?.trim() || summarizeShellCommand(initialCommand, 'Agent Shell');
    const nextTab: DesktopTerminalTab = {
      id: localId,
      kind: 'shellLog',
      remote: req.remote,
      scopeKey: targetScope,
      sessionId: null,
      title,
      directory: req.directory || untracked(directory) || '.',
      status: 'ready',
      shellLog: {
        shellId: req.id,
        command: initialCommand,
        cwd: req.directory || untracked(directory) || '.',
        shellStatus: 'running',
        exitCode: null,
        pid: null,
        startedAt: null,
        completedAt: null,
        cursor: 0,
        size: 0,
        truncated: false,
        hasLoadedOnce: false,
        fallbackOutput: req.fallbackOutput,
      },
    };
    setDock(prev => ({
      ...prev,
      tabs: [...prev.tabs, nextTab],
      activeIdByScope: { ...prev.activeIdByScope, [targetScope]: localId },
    }));
    startShellLogStreamForTab(localId, { ...req, directory: nextTab.directory });
    if (isCurrentScope) {
      scheduleFocusTab(localId, targetScope, 32);
    }
  }

  async function stopShellLogTab(tab: DesktopTerminalTab) {
    if (tab.kind !== 'shellLog' || !tab.shellLog || tab.shellLog.stopping) return;
    const ctrl = shellLogControllers.get(tab.id);
    if (!ctrl) return;
    const shellId = tab.shellLog.shellId;
    stoppingShellIds.add(shellId);
    patchTabs(
      item => item.id === tab.id,
      item => (item.shellLog ? { ...item, shellLog: { ...item.shellLog, stopping: true } } : item),
    );
    const ok = await ctrl.stop();
    if (!alive()) return;
    stoppingShellIds.delete(shellId);
    if (ok) {
      if (hostKey(tab.remote) !== untracked(shellHost)) return;
      markWorkspaceShellEnded(shellId, 'cancelled');
      void refreshWorkspaceShells();
      return;
    }
    patchTabs(
      item => item.id === tab.id,
      item => (item.shellLog ? { ...item, shellLog: { ...item.shellLog, stopping: false } } : item),
    );
    if (typeof desktopShowToast === 'function') {
      desktopShowToast(t('chat.workStatus.shell.stopFailed'), 'error');
    }
  }

  async function stopBackgroundShellRow(item: DesktopShellSummary) {
    if (item.status !== 'running' || stoppingShellIds.has(item.id)) return;
    const matchingTab = untracked(dock.tabs).find(
      tab => tab.kind === 'shellLog' && hostKey(tab.remote) === untracked(shellHost) && tab.shellLog?.shellId === item.id,
    );
    if (matchingTab) {
      await stopShellLogTab(matchingTab);
      return;
    }
    const owner = untracked(shellHost);
    const remoteTarget = currentRemoteTarget() ?? null;
    const pinnedRequest = (path: string, method = 'GET', body?: unknown) =>
      hostRuntimeRequest(path, method, body, remoteTarget);
    stoppingShellIds.add(item.id);
    const ok = typeof stopWorkspaceShell === 'function'
      ? await stopWorkspaceShell(pinnedRequest, item.id, item.directory)
      : await pinnedRequest(
          `/api/shell/${encodeURIComponent(item.id)}${item.directory ? `?location%5Bdirectory%5D=${encodeURIComponent(item.directory)}` : ''}`,
          'DELETE',
        ).then(() => true, () => false);
    if (!alive()) return;
    stoppingShellIds.delete(item.id);
    if (owner !== untracked(shellHost)) return;
    if (ok) {
      markWorkspaceShellEnded(item.id, 'cancelled');
      void refreshWorkspaceShells();
    } else if (typeof desktopShowToast === 'function') {
      desktopShowToast(t('chat.workStatus.shell.stopFailed'), 'error');
    }
  }

  async function copyShellLogOutput(tab: DesktopTerminalTab) {
    const ref = refs.get(tab.id);
    if (!ref) return;
    try {
      const content = await ref.text();
      if (content) copyWithFeedback(`output:${tab.id}`, content);
    } catch {
      // ignore
    }
  }

  async function restartTab(tab: DesktopTerminalTab) {
    if (tab.kind === 'shellLog') {
      shellLogControllers.get(tab.id)?.reload();
      return;
    }
    if (pendingConnects.delete(tab.id)) scheduleNextPendingConnect();
    pendingResizes.delete(tab.id);
    if (tab.sessionId && host.available()) {
      const remoteTarget = encodeRemoteTargetPayload(tab.remote);
      void host
        .call('terminal.close', {
          expectedHost: app.runtimeScope(),
          sessionId: tab.sessionId,
          ...(remoteTarget ? { remoteTarget } : {}),
        })
        .catch(() => undefined);
    }
    refs.get(tab.id)?.reset();
    pendingBuffers.delete(tab.id);
    patchTabs(item => item.id === tab.id, {
      sessionId: null,
      status: 'connecting',
      error: undefined,
    });
    await connectTab(tab.id, tab.directory || directory() || '.');
  }

  function closeTerminalDock() {
    endFocusReclaim();
    focusTimer.clear();
    setDesktopTerminalFocused(false, ownerWindowId);
    batch(() => {
      desktopState.bottomTerminalOpen.set(false);
      desktopState.bottomTerminalExpanded.set(false);
    });
    schedulePersistDesktopLayout();
  }

  async function closeTab(tab: DesktopTerminalTab) {
    const tabScope = tab.scopeKey;
    const isCurrentScope = tabScope === untracked(scopeKey);
    const currentScopeActiveId = untracked(dock.activeIdByScope)[tabScope] ?? (isCurrentScope ? untracked(activeId) : null);
    const wasActive = currentScopeActiveId === tab.id;
    const wasFocused = isCurrentScope && untracked(() => isDesktopTerminalFocused(ownerWindowId));
    shellLogControllers.get(tab.id)?.dispose();
    shellLogControllers.delete(tab.id);
    refs.delete(tab.id);
    pendingBuffers.delete(tab.id);
    lastSizeByTab.delete(tab.id);
    hoveredTabs.delete(tab.id);
    if (pendingConnects.delete(tab.id)) scheduleNextPendingConnect();
    pendingResizes.delete(tab.id);
    const remaining = untracked(dock.tabs).filter(item => item.id !== tab.id);
    const scopeRemaining = remaining.filter(item => item.scopeKey === tabScope);
    const nextScopeActiveId = wasActive ? (scopeRemaining.at(-1)?.id ?? null) : currentScopeActiveId;
    if (scopeRemaining.length > 0 && wasActive && wasFocused) {
      beginFocusReclaim();
    }
    setDock(prev => {
      const nextMap = { ...prev.activeIdByScope };
      if (scopeRemaining.length === 0) {
        delete nextMap[tabScope];
      } else if (wasActive) {
        nextMap[tabScope] = nextScopeActiveId;
      }
      return {
        ...prev,
        tabs: remaining,
        activeIdByScope: nextMap,
      };
    });
    if (tab.kind === 'pty' && tab.sessionId && host.available()) {
      const remoteTarget = encodeRemoteTargetPayload(tab.remote);
      void host
        .call('terminal.close', {
          expectedHost: app.runtimeScope(),
          sessionId: tab.sessionId,
          ...(remoteTarget ? { remoteTarget } : {}),
        })
        .catch(() => {});
    }
    if (scopeRemaining.length === 0) {
      if (isCurrentScope) closeTerminalDock();
    } else if (isCurrentScope && wasActive && wasFocused && nextScopeActiveId) {
      refs.get(nextScopeActiveId)?.focus();
      scheduleFocusTab(nextScopeActiveId, tabScope, 16);
    }
  }

  function scheduleResize(tabId: string, sessionId: string | null, cols: number, rows: number, force = false) {
    const prev = lastSizeByTab.get(tabId);
    if (!force && prev && prev.cols === cols && prev.rows === rows) return;
    lastSizeByTab.set(tabId, { cols, rows });
    const pendingConnect = pendingConnects.get(tabId);
    if (pendingConnect && !sessionId) {
      pendingConnects.delete(tabId);
      scheduleNextPendingConnect();
      void connectTab(tabId, pendingConnect.cwd);
      return;
    }
    if (!sessionId || !host.available()) return;
    const tabRecord = untracked(dock.tabs).find(item => item.id === tabId);
    pendingResizes.set(tabId, { sessionId, cols, rows, remote: tabRecord?.remote });
    flushResizes.run();
  }

  // Keep workspace background shells warm while the dock is visible so the header pill & history stay accurate
  effect(() => {
    const open = desktopState.bottomTerminalOpen();
    const visible = desktopState.activeMainTab() === 'chat';
    const dir = directory();
    shellHost();
    const scope = app.runtimeScope();
    if (!open || !visible || !scope || !dir) return;
    untracked(() => {
      void refreshWorkspaceShells();
    });
  });

  // Subscribe to window-scoped requests to open read-only background shell preview tabs
  if (typeof subscribeDesktopShellLogRequests === 'function') {
    cleanup(
      subscribeDesktopShellLogRequests(ownerWindowId, req => {
        if (!alive()) return;
        openShellLogTab(req);
      }),
    );
  }

  // Keep open shell preview tabs & workspace shell counts in sync with real-time shell lifecycle events
  if (typeof subscribeRuntimeEvents === 'function') {
    cleanup(
      subscribeRuntimeEvents(rawEvent => {
        if (!alive()) return;
        const event = typeof sessionWorkLifecycleEvent === 'function' ? sessionWorkLifecycleEvent(rawEvent) : rawEvent;
        if (event.type === 'shell.exited' || event.type === 'shell.deleted') {
          const shellId = text(event.body.id);
          if (!shellId) return;
          const rawExit = event.body.exit;
          const exitCode = typeof rawExit === 'number' && Number.isFinite(rawExit) ? rawExit : null;
          const isKilled = event.type === 'shell.deleted' || text(event.body.status).toLowerCase() === 'killed';
          const nextStatus: 'cancelled' | 'exited' = isKilled ? 'cancelled' : 'exited';
          stoppingShellIds.delete(shellId);
          if (!currentRemoteTarget()) markWorkspaceShellEnded(shellId, nextStatus, exitCode);
          for (const tab of untracked(dock.tabs)) {
            if (tab.kind === 'shellLog' && !tab.remote && tab.shellLog?.shellId === shellId) {
              shellLogControllers.get(tab.id)?.markExternalExit?.({ status: nextStatus, exitCode });
            }
          }
          return;
        }
        if (event.type === 'shell.created') {
          const activeChat = untracked(desktopState.activeChat);
          const isRemote = activeChat?.kind === 'session' && Boolean(activeChat.remote);
          if (!isRemote && untracked(desktopState.bottomTerminalOpen) && untracked(desktopState.activeMainTab) === 'chat') {
            void refreshWorkspaceShells();
          }
        }
      }),
    );
  }

  // Clear terminal tabs when Host connection switches
  let lastConnKey = '';
  effect(() => {
    const conn = app.connection();
    const key = conn ? `${conn.id}:${conn.authorizationID ?? ''}` : '';
    if (lastConnKey && key !== lastConnKey) {
      connEpoch++;
      shellRead++;
      untracked(() => {
        dismissFileActionMenu();
        clearTerminalHoverLink();
        hoverLinkCache.clear();
        lastSurfaceMouseUp = null;
        lastSurfaceHoveredTabId = null;
        clearScheduledWork();
        detachAllTabs();
        setDock.reset();
        scopeTabSeq.clear();
        hoveredTabs.clear();
        stoppingShellIds.clear();
        endedShellIds.clear();
        refs.clear();
        pendingBuffers.clear();
      });
    }
    lastConnKey = key;
  });

  let prevTerminalOpen = false;
  let prevTerminalScope = untracked(scopeKey);
  effect(() => {
    const open = desktopState.bottomTerminalOpen();
    const visible = desktopState.activeMainTab() === 'chat';
    const expanded = desktopState.bottomTerminalExpanded();
    const scope = scopeKey();
    const curId = activeId();
    const scopeChanged = scope !== prevTerminalScope;
    const justOpened = open && !prevTerminalOpen;
    prevTerminalOpen = open;
    prevTerminalScope = scope;
    focusTimer.clear();
    untracked(() => {
      const currentMenu = fileActionMenu();
      if (currentMenu && (!open || !visible || scopeChanged || currentMenu.tabId !== curId)) {
        dismissFileActionMenu();
      }
      if (!open || !visible || scopeChanged || (lastSurfaceHoveredTabId && lastSurfaceHoveredTabId !== curId)) {
        clearTerminalHoverLink();
      }
    });
    if (!open || !visible) {
      untracked(() => {
        suppressAutoFocusScope = null;
        endFocusReclaim();
        setDesktopTerminalFocused(false, ownerWindowId);
        if (curId) refs.get(curId)?.node?.blur();
      });
      return;
    }
    if (expanded) {
      suppressAutoFocusScope = null;
    } else if (scopeChanged) {
      // Restoring a session's open terminal must not steal focus from the newly active session's composer.
      suppressAutoFocusScope = scope;
      endFocusReclaim();
      setDesktopTerminalFocused(false, ownerWindowId);
    } else if (justOpened) {
      suppressAutoFocusScope = null;
    }
    untracked(() => {
      const pendingShell =
        typeof hasPendingDesktopShellLogRequest === 'function' && hasPendingDesktopShellLogRequest(ownerWindowId);
      if (currentTabs().length === 0 && !pendingShell) {
        void spawnTab(scope);
      } else if (curId && suppressAutoFocusScope !== scope) {
        scheduleFocusTab(curId, scope, 16);
      }
    });
  });

  cleanup(
    subscribeDesktopShortcutCommand((cmd, targetWindowId) => {
      if (!alive()) return;
      if (targetWindowId && targetWindowId !== ownerWindowId) return;
      if (cmd === 'open-new-terminal') {
        suppressAutoFocusScope = null;
        const targetScope = untracked(scopeKey);
        void spawnTab(targetScope);
        if (!desktopState.bottomTerminalOpen()) {
          batch(() => {
            desktopState.bottomTerminalOpen.set(true);
            desktopState.activeMainTab.set('chat');
          });
          schedulePersistDesktopLayout();
        }
        return;
      }
      if (!desktopState.bottomTerminalOpen()) return;
      if (cmd === 'close-terminal-tab') {
        const current = untracked(activeTab);
        if (current) {
          void closeTab(current);
        } else {
          closeTerminalDock();
        }
        return;
      }
      if (cmd === 'new-terminal-tab') {
        suppressAutoFocusScope = null;
        void spawnTab();
        return;
      }
      if (cmd === 'previous-terminal-tab' || cmd === 'next-terminal-tab') {
        suppressAutoFocusScope = null;
        const scope = untracked(scopeKey);
        const list = untracked(currentTabs);
        if (list.length <= 1) return;
        const idx = list.findIndex(item => item.id === untracked(activeId));
        const delta = cmd === 'next-terminal-tab' ? 1 : -1;
        const nextTab = list[((idx >= 0 ? idx : 0) + delta + list.length) % list.length];
        if (nextTab) {
          beginFocusReclaim();
          setDesktopTerminalFocused(true, ownerWindowId);
          setActiveIdForScope(scope, nextTab.id);
          refs.get(nextTab.id)?.focus();
          scheduleFocusTab(nextTab.id, scope, 16);
        }
      }
    }),
  );

  cleanup(() => {
    dismissFileActionMenu();
    clearTerminalHoverLink();
    hoverLinkCache.clear();
    lastSurfaceMouseUp = null;
    lastSurfaceHoveredTabId = null;
    endFocusReclaim();
    setDesktopTerminalFocused(false, ownerWindowId);
    clearScheduledWork();
    detachAllTabs();
    scopeTabSeq.clear();
    hoveredTabs.clear();
    stoppingShellIds.clear();
    endedShellIds.clear();
    refs.clear();
    pendingBuffers.clear();
  });

  function ShellStatusDot(dotProps: {
    status: () => ShellLogStatus;
    exitCode: () => number | null;
  }) {
    const isRunning = () => dotProps.status() === 'running';
    const isSuccess = () =>
      dotProps.status() === 'exited' && (dotProps.exitCode() === null || dotProps.exitCode() === 0);
    const isCancelled = () => dotProps.status() === 'cancelled';
    const alertColor = () =>
      dotProps.status() === 'unavailable' ? (p().warning ?? '#F59E0B') : p().error;
    return (
      <If
        when={isRunning()}
        else={
          <If
            when={isSuccess()}
            else={
              <If
                when={isCancelled()}
                else={<Icon name="alert" size={12} color={alertColor()} />}
              >
                <Icon name="stop-circle" size={12} color={p().mutedForeground} />
              </If>
            }
          >
            <Icon name="check" size={12} color={p().success ?? '#34C759'} />
          </If>
        }
      >
        <View
          style={{
            width: 12,
            height: 12,
            borderRadius: 6,
            backgroundColor: desktopColorWithAlpha(p().success ?? '#34C759', 0.2),
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}
        >
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: p().success ?? '#34C759',
            }}
          />
        </View>
      </If>
    );
  }

  function shellStatusMeta(status: ShellLogStatus, exitCode: number | null) {
    const successColor = p().success ?? '#34C759';
    const warningColor = p().warning ?? '#F59E0B';
    if (status === 'running') {
      return {
        label: t('chat.usedGroup.running'),
        fg: successColor,
        bg: desktopColorWithAlpha(successColor, 0.14),
      };
    }
    if (status === 'exited' && (exitCode === null || exitCode === 0)) {
      return {
        label: exitCode === 0 ? `${t('chat.workStatus.shell.exited')} · 0` : t('chat.workStatus.shell.exited'),
        fg: successColor,
        bg: desktopColorWithAlpha(successColor, 0.12),
      };
    }
    if (status === 'exited') {
      return {
        label: `exit ${exitCode}`,
        fg: p().error,
        bg: desktopColorWithAlpha(p().error, 0.14),
      };
    }
    if (status === 'cancelled') {
      return {
        label: t('chat.workStatus.shell.stopped'),
        fg: p().mutedForeground,
        bg: desktopColorWithAlpha(p().mutedForeground, 0.14),
      };
    }
    return {
      label: t('chat.workStatus.shell.outputUnavailable'),
      fg: warningColor,
      bg: desktopColorWithAlpha(warningColor, 0.14),
    };
  }

  return (
    <View
      testID="desktop-terminal-dock"
      onPressDown={() => {
        suppressAutoFocusScope = null;
        endFocusReclaim();
        setDesktopTerminalFocused(true, ownerWindowId);
      }}
      onFocusIn={() => {
        suppressAutoFocusScope = null;
        endFocusReclaim();
        setDesktopTerminalFocused(true, ownerWindowId);
      }}
      onFocusOut={() => {
        if (reclaimingFocus) {
          focusLostWhileReclaiming = true;
          return;
        }
        setDesktopTerminalFocused(false, ownerWindowId);
        desktopRevalidateGitStatus(ownerWindowId);
      }}
      style={{
        flex: 1,
        backgroundColor: p().background,
        paddingHorizontal: 8,
        paddingBottom: 8,
        paddingTop: 4,
        flexDirection: 'column',
      }}
    >
      <View
        style={{
          flex: 1,
          ...(typeof desktopElevatedPaneStyle === 'function'
            ? desktopElevatedPaneStyle(14)
            : { borderRadius: 14, backgroundColor: p().card }),
          overflow: 'hidden',
          flexDirection: 'column',
        }}
      >
      {/* Terminal Dock Header Bar */}
      <View
        style={{
          height: 36,
          flexShrink: 0,
          paddingHorizontal: 12,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <Scroll
            horizontal
            style={{ flexShrink: 1, minWidth: 0 }}
            contentStyle={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Each of={currentTabs()} key={tab => tab.id}>
                {tabAccessor => {
                  const tab = () => tabAccessor();
                  const selected = () => activeTab()?.id === tab().id;
                  const connecting = () =>
                    tab().kind === 'pty' && (tab().status === 'connecting' || tab().status === 'reconnecting');
                  const isShellLog = () => tab().kind === 'shellLog';
                  return (
                    <View
                      onMouseEnter={() => hoveredTabs.add(tab().id)}
                      onMouseLeave={() => hoveredTabs.delete(tab().id)}
                      style={{
                        height: 26,
                        maxWidth: isShellLog() ? 240 : 210,
                        flexShrink: 0,
                        overflow: 'hidden',
                        paddingLeft: 4,
                        paddingRight: 4,
                        borderRadius: 6,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 4,
                        backgroundColor: selected()
                          ? p().selection
                          : hoveredTabs.has(tab().id)
                            ? p().hover
                            : 'transparent',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                    >
                      <Button
                        testID={`desktop-terminal-tab-${tab().id}`}
                        style={{
                          height: 24,
                          flexShrink: 1,
                          minWidth: 0,
                          paddingHorizontal: 4,
                          backgroundColor: 'transparent',
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 5,
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: 'transparent' }}
                        activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                        onPress={() => {
                          suppressAutoFocusScope = null;
                          beginFocusReclaim();
                          setDesktopTerminalFocused(true, ownerWindowId);
                          const current = tab();
                          setActiveIdForScope(current.scopeKey, current.id);
                          refs.get(current.id)?.focus();
                          scheduleFocusTab(current.id, current.scopeKey, 16);
                        }}
                      >
                        <If
                          when={isShellLog()}
                          else={
                            <If
                              when={connecting()}
                              else={
                                <Icon
                                  name="terminal-box"
                                  size={12}
                                  color={selected() ? p().foreground : p().mutedForeground}
                                />
                              }
                            >
                              <DesktopSpinner
                                size={12}
                                color={selected() ? p().foreground : p().mutedForeground}
                              />
                            </If>
                          }
                        >
                          <ShellStatusDot
                            status={() => tab().shellLog?.shellStatus ?? 'running'}
                            exitCode={() => tab().shellLog?.exitCode ?? null}
                          />
                        </If>
                        <Text
                          style={{
                            fontSize: 12,
                            fontFamily: isShellLog() ? 'monospace' : undefined,
                            color: selected() ? p().foreground : p().mutedForeground,
                            flexShrink: 1,
                            minWidth: 0,
                            maxWidth: isShellLog() ? 165 : 145,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {tab().title}
                        </Text>
                        <If when={isShellLog()}>
                          <Icon name="lock" size={10} color={p().mutedForeground} />
                        </If>
                      </Button>
                      <Button
                        accessibilityLabel={t('terminalView.tabs.closeTabTitle')}
                        style={{
                          width: 16,
                          height: 16,
                          flexShrink: 0,
                          borderRadius: 4,
                          alignItems: 'center',
                          justifyContent: 'center',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: p().hover }}
                        activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                        onPress={() => { void closeTab(tab()); }}
                      >
                        <Icon name="close" size={11} color={p().mutedForeground} />
                      </Button>
                    </View>
                  );
                }}
              </Each>
            </View>
          </Scroll>

          <Button
            testID="desktop-terminal-new-tab"
            accessibilityLabel={t('terminalView.tabs.newTabTitle')}
            style={{
              width: 26,
              height: 26,
              flexShrink: 0,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringTransition(),
            }}
            hoverStyle={desktopIconSpringHoverStyle()}
            activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
            onPress={() => {
              suppressAutoFocusScope = null;
              void spawnTab();
            }}
          >
            <Icon name="add" size={14} color={p().mutedForeground} />
          </Button>
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          {/* Background Shells Quick-Switcher Popover */}
          <Popover
            open={dock.shellsMenuOpen()}
            placement="top"
            align="end"
            offset={6}
            margin={12}
            closeOnEscape
            closeOnPressOutside
            onOpenChange={e => {
              setDock('shellsMenuOpen', e.open);
              if (e.open) void refreshWorkspaceShells();
            }}
            popupStyle={{
              ...(typeof desktopGlassPopoverStyle === 'function'
                ? desktopGlassPopoverStyle(14)
                : { backgroundColor: p().card, borderRadius: 14, borderWidth: 1, borderColor: p().border }),
              width: 340,
              maxWidth: '90%',
              maxHeight: 320,
              overflow: 'hidden',
              flexDirection: 'column',
              ...DESKTOP_GLASS_POPOVER_TRANSITION,
            }}
            popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
            popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
            trigger={
              <Button
                testID="desktop-terminal-bg-shells-trigger"
                accessibilityLabel={t('chat.workStatus.section.shells')}
                style={{
                  height: 26,
                  paddingHorizontal: 8,
                  borderRadius: 7,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 5,
                  backgroundColor:
                    runningBackgroundShellCount() > 0
                      ? desktopColorWithAlpha(p().success ?? '#34C759', 0.12)
                      : dock.shellsMenuOpen()
                        ? p().selection
                        : 'transparent',
                  borderWidth: runningBackgroundShellCount() > 0 ? 1 : 0,
                  borderColor: desktopColorWithAlpha(p().success ?? '#34C759', 0.25),
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{
                  backgroundColor:
                    runningBackgroundShellCount() > 0
                      ? desktopColorWithAlpha(p().success ?? '#34C759', 0.18)
                      : p().hover,
                }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={() => {
                  const next = !dock.shellsMenuOpen();
                  setDock('shellsMenuOpen', next);
                  if (next) void refreshWorkspaceShells();
                }}
              >
                <If
                  when={runningBackgroundShellCount() > 0}
                  else={<Icon name="history" size={13} color={p().mutedForeground} />}
                >
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      backgroundColor: p().success ?? '#34C759',
                    }}
                  />
                </If>
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: '500',
                    color: runningBackgroundShellCount() > 0 ? (p().success ?? '#34C759') : p().mutedForeground,
                  }}
                >
                  {runningBackgroundShellCount() > 0
                    ? `${runningBackgroundShellCount()} ${t('chat.workStatus.section.shells')}`
                    : t('chat.workStatus.section.shells')}
                </Text>
              </Button>
            }
          >
            <View testID="desktop-terminal-bg-shells-popover" style={{ flexDirection: 'column', maxHeight: 320 }}>
              <View
                style={{
                  height: 36,
                  paddingHorizontal: 12,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  borderBottomWidth: 1,
                  borderBottomColor:
                    typeof desktopGlassDividerColor === 'function' ? desktopGlassDividerColor() : p().border,
                }}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Icon name="terminal" size={13} color={p().mutedForeground} />
                  <Text style={{ fontSize: 12, fontWeight: '600', color: p().foreground }}>
                    {t('chat.workStatus.section.shells')}
                  </Text>
                </View>
                <Button
                  accessibilityLabel="Refresh background shells"
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: 6,
                    alignItems: 'center',
                    justifyContent: 'center',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: typeof desktopGlassHoverFill === 'function' ? desktopGlassHoverFill() : p().hover }}
                  onPress={() => { void refreshWorkspaceShells(); }}
                >
                  <If when={dock.shellsLoading()} else={<Icon name="refresh" size={12} color={p().mutedForeground} />}>
                    <DesktopSpinner size={12} color={p().mutedForeground} />
                  </If>
                </Button>
              </View>
              <Scroll style={{ maxHeight: 276 }} contentStyle={{ padding: 6, gap: 2 }}>
                <If
                  when={mergedBackgroundShells().length > 0}
                  else={
                    <View style={{ paddingVertical: 20, paddingHorizontal: 12, alignItems: 'center', gap: 6 }}>
                      <Icon name="terminal" size={18} color={p().mutedForeground} />
                      <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                        {t('chat.toolPart.noOutputProduced')}
                      </Text>
                    </View>
                  }
                >
                  <Each of={mergedBackgroundShells()} key={item => item.id}>
                    {itemAccessor => {
                      const item = () => itemAccessor();
                      const duration = () => formatShellDuration(item().startedAt, item().completedAt, nowTick());
                      const isStoppingRow = () => stoppingShellIds.has(item().id);
                      return (
                        <View
                          style={{
                            paddingLeft: 8,
                            paddingRight: 4,
                            paddingVertical: 4,
                            borderRadius: 8,
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 4,
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={{
                            backgroundColor:
                              typeof desktopGlassHoverFill === 'function' ? desktopGlassHoverFill() : p().hover,
                          }}
                        >
                          <Button
                            testID={`desktop-terminal-bg-shell-row-${item().id}`}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              paddingVertical: 3,
                              paddingRight: 4,
                              borderRadius: 6,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 8,
                            }}
                            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                            onPress={() => {
                              const cur = item();
                              setDock('shellsMenuOpen', false);
                              openShellLogTab({
                                remote: currentRemoteTarget(),
                                id: cur.id,
                                directory: cur.directory,
                                command: cur.command,
                                fallbackOutput: cur.fallbackOutput,
                              });
                            }}
                          >
                            <ShellStatusDot status={() => item().status} exitCode={() => item().exitCode} />
                            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                              <Text
                                style={{
                                  fontSize: 12,
                                  fontFamily: 'monospace',
                                  color: p().foreground,
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {item().command || t('chat.workStatus.shell.untitled')}
                              </Text>
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                <Text
                                  style={{
                                    fontSize: 10,
                                    color: p().mutedForeground,
                                    numberOfLines: 1,
                                    textOverflow: 'ellipsis',
                                    flexShrink: 1,
                                  }}
                                >
                                  {pathBasename(item().cwd || item().directory)}
                                </Text>
                                <If when={!!duration()}>
                                  <Text style={{ fontSize: 10, color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
                                    {duration()}
                                  </Text>
                                </If>
                              </View>
                            </View>
                            <Icon name="eye" size={13} color={p().mutedForeground} />
                          </Button>
                          <If when={item().status === 'running'}>
                            <Button
                              testID={`desktop-terminal-bg-shell-stop-${item().id}`}
                              accessibilityLabel={
                                isStoppingRow() ? t('chat.workStatus.shell.stopping') : t('chat.workStatus.shell.stop')
                              }
                              disabled={isStoppingRow()}
                              style={{
                                width: 24,
                                height: 24,
                                borderRadius: 6,
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                                opacity: isStoppingRow() ? 0.72 : 1,
                                ...DESKTOP_BTN_TRANSITION,
                              }}
                              hoverStyle={{ backgroundColor: desktopColorWithAlpha(p().error, 0.14) }}
                              activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
                              onPress={() => {
                                void stopBackgroundShellRow(item());
                              }}
                            >
                              <If
                                when={isStoppingRow()}
                                else={<Icon name="stop-circle" size={13} color={p().mutedForeground} />}
                              >
                                <DesktopSpinner size={12} color={p().error} />
                              </If>
                            </Button>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </If>
              </Scroll>
            </View>
          </Popover>

          <Button
            accessibilityLabel={
              desktopState.bottomTerminalExpanded()
                ? t('terminalView.bottomDock.restoreAria')
                : t('terminalView.bottomDock.expandAria')
            }
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringTransition(),
            }}
            hoverStyle={desktopIconSpringHoverStyle()}
            activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
            onPress={() => {
              desktopState.bottomTerminalExpanded.set(!desktopState.bottomTerminalExpanded());
            }}
          >
            <Icon
              name={desktopState.bottomTerminalExpanded() ? 'fullscreen-exit' : 'fullscreen'}
              size={15}
              color={p().mutedForeground}
            />
          </Button>
          <Button
            testID="desktop-terminal-close"
            accessibilityLabel={t('terminalView.bottomDock.closeAria')}
            style={{
              width: 28,
              height: 28,
              borderRadius: 7,
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringTransition(),
            }}
            hoverStyle={desktopCloseButtonHoverStyle(false)}
            activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
            onPress={desktopToggleBottomTerminal}
          >
            <Icon name="close" size={15} color={p().mutedForeground} />
          </Button>
        </View>
      </View>

      {/* Active Terminal Viewport */}
      <View
        testID="desktop-terminal-viewport"
        onPressDown={() => {
          endFocusReclaim();
          setDesktopTerminalFocused(true, ownerWindowId);
        }}
        style={{
          flex: 1,
          paddingLeft: 16,
          paddingRight: 6,
          paddingTop: 8,
          paddingBottom: 12,
          backgroundColor: p().background,
        }}
      >
        <Each of={dock.tabs()} key={tab => tab.id}>
          {tabAccessor => {
            const tab = () => tabAccessor();
            const isSelected = () => tab().scopeKey === scopeKey() && activeTab()?.id === tab().id;
            const isShellLog = () => tab().kind === 'shellLog';
            const shellLog = () => tab().shellLog;
            const badge = () =>
              shellStatusMeta(
                shellLog()?.shellStatus ?? 'running',
                shellLog()?.exitCode ?? null,
              );
            const shellDuration = () =>
              formatShellDuration(
                shellLog()?.startedAt ?? null,
                shellLog()?.completedAt ?? null,
                nowTick(),
              );
            const showEmptyShellOverlay = () =>
              isShellLog() && (shellLog()?.size ?? 0) === 0;
            return (
              <View style={{ flex: 1, position: 'relative', display: isSelected() ? 'flex' : 'none', flexDirection: 'column' }}>
                {/* Refined Read-Only Background Shell Console Bar */}
                <If when={isShellLog()}>
                  <View
                    testID={`desktop-shell-log-bar-${tab().id}`}
                    style={{
                      height: 34,
                      flexShrink: 0,
                      marginBottom: 8,
                      marginRight: 10,
                      paddingHorizontal: 10,
                      borderRadius: 9,
                      backgroundColor: desktopColorWithAlpha(p().card, 0.9),
                      borderWidth: 1,
                      borderColor: p().border,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    {/* Status Pill */}
                    <View
                      style={{
                        height: 20,
                        paddingHorizontal: 7,
                        borderRadius: 999,
                        backgroundColor: badge().bg,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 5,
                        flexShrink: 0,
                      }}
                    >
                      <ShellStatusDot
                        status={() => shellLog()?.shellStatus ?? 'running'}
                        exitCode={() => shellLog()?.exitCode ?? null}
                      />
                      <Text style={{ fontSize: 11, fontWeight: '600', color: badge().fg }}>
                        {badge().label}
                      </Text>
                    </View>

                    {/* Read-Only Micro Chip */}
                    <View
                      accessibilityLabel={t('chat.workStatus.shell.readOnly')}
                      style={{
                        height: 20,
                        paddingHorizontal: 6,
                        borderRadius: 6,
                        backgroundColor: desktopColorWithAlpha(p().mutedForeground, 0.1),
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 3,
                        flexShrink: 0,
                      }}
                    >
                      <Icon name="lock" size={10} color={p().mutedForeground} />
                      <Text style={{ fontSize: 10, fontWeight: '500', color: p().mutedForeground }}>
                        Read-only
                      </Text>
                    </View>

                    {/* Command Strip (click to copy) */}
                    <Button
                      accessibilityLabel={t('chat.toolPart.shell.copyCommand')}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        height: 24,
                        paddingHorizontal: 6,
                        borderRadius: 6,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 5,
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: p().hover }}
                      onPress={() => copyWithFeedback(`cmd:${tab().id}`, shellLog()?.command || '')}
                    >
                      <Text style={{ fontSize: 11, fontFamily: 'monospace', color: p().mutedForeground }}>$</Text>
                      <Text
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: 11,
                          fontFamily: 'monospace',
                          color: p().foreground,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {shellLog()?.command || t('chat.workStatus.shell.untitled')}
                      </Text>
                      <If when={dock.copiedKey() === `cmd:${tab().id}`}>
                        <Icon name="check" size={11} color={p().success ?? '#34C759'} />
                      </If>
                    </Button>

                    {/* Live Metrics (Bytes + Duration) */}
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      <If when={(shellLog()?.size ?? 0) > 0}>
                        <Text style={{ fontSize: 10, color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
                          {formatShellBytes(shellLog()?.size ?? 0)}
                        </Text>
                      </If>
                      <If when={!!shellDuration()}>
                        <Text style={{ fontSize: 10, color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
                          {shellDuration()}
                        </Text>
                      </If>
                    </View>

                    {/* Copy Full Output */}
                    <Button
                      testID={`desktop-shell-log-copy-${tab().id}`}
                      accessibilityLabel="Copy output"
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 6,
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: p().hover }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={() => { void copyShellLogOutput(tab()); }}
                    >
                      <Icon
                        name={dock.copiedKey() === `output:${tab().id}` ? 'check' : 'file-copy'}
                        size={12}
                        color={dock.copiedKey() === `output:${tab().id}` ? (p().success ?? '#34C759') : p().mutedForeground}
                      />
                    </Button>

                    {/* Reload Full History from Byte 0 (hidden once stopped because server deletes output file) */}
                    <If when={shellLog()?.shellStatus !== 'cancelled'}>
                      <Button
                        testID={`desktop-shell-log-reload-${tab().id}`}
                        accessibilityLabel="Reload full history"
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: 6,
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: p().hover }}
                        activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                        onPress={() => { void restartTab(tab()); }}
                      >
                        <Icon name="refresh" size={12} color={p().mutedForeground} />
                      </Button>
                    </If>

                    {/* Stop Running Process */}
                    <If when={shellLog()?.shellStatus === 'running'}>
                      <Button
                        testID={`desktop-shell-log-stop-${tab().id}`}
                        disabled={shellLog()?.stopping === true}
                        style={{
                          height: 22,
                          paddingHorizontal: 8,
                          borderRadius: 6,
                          backgroundColor: desktopColorWithAlpha(p().error, 0.14),
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 4,
                          flexShrink: 0,
                          opacity: shellLog()?.stopping === true ? 0.72 : 1,
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: desktopColorWithAlpha(p().error, 0.22) }}
                        activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                        onPress={() => { void stopShellLogTab(tab()); }}
                      >
                        <If
                          when={shellLog()?.stopping === true}
                          else={<Icon name="stop-circle" size={12} color={p().error} />}
                        >
                          <DesktopSpinner size={11} color={p().error} />
                        </If>
                        <Text style={{ fontSize: 11, fontWeight: '500', color: p().error }}>
                          {shellLog()?.stopping === true
                            ? t('chat.workStatus.shell.stopping')
                            : t('chat.workStatus.shell.stop')}
                        </Text>
                      </Button>
                    </If>
                  </View>
                </If>

                {/* PTY Connecting Overlay */}
                <If when={!isShellLog() && (tab().status === 'connecting' || tab().status === 'reconnecting')}>
                  <View
                    style={{
                      position: 'absolute',
                      top: 0,
                      right: 0,
                      bottom: 0,
                      left: 0,
                      zIndex: 5,
                      pointerEvents: 'none',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexDirection: 'row',
                      gap: 8,
                    }}
                  >
                    <DesktopSpinner size={12} color={p().mutedForeground} />
                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                      {tab().status === 'reconnecting'
                        ? t('layout.browserProvider.status.reconnecting')
                        : t('mobile.connect.connecting')}
                    </Text>
                  </View>
                </If>

                {/* Read-Only Empty Output State Overlay */}
                <If when={showEmptyShellOverlay()}>
                  <View
                    style={{
                      position: 'absolute',
                      top: 42,
                      right: 0,
                      bottom: 0,
                      left: 0,
                      zIndex: 5,
                      pointerEvents: 'none',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexDirection: 'row',
                      gap: 8,
                    }}
                  >
                    <If
                      when={shellLog()?.shellStatus === 'running'}
                      else={<Icon name="terminal" size={13} color={p().mutedForeground} />}
                    >
                      <DesktopSpinner size={12} color={p().mutedForeground} />
                    </If>
                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                      {shellLog()?.shellStatus === 'running'
                        ? t('chat.workStatus.shell.noOutput')
                        : shellLog()?.shellStatus === 'unavailable'
                          ? t('chat.workStatus.shell.outputUnavailable')
                          : t('chat.toolPart.noOutputProduced')}
                    </Text>
                  </View>
                </If>

                {/* PTY Exited Banner */}
                <If when={!isShellLog() && tab().status === 'closed'}>
                  <View
                    style={{
                      flexShrink: 0,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      marginBottom: 8,
                      borderRadius: 8,
                      backgroundColor: p().card,
                      borderWidth: 1,
                      borderColor: p().border,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    }}
                  >
                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                      {t('terminalView.error.sessionEnded')}
                    </Text>
                    <Button
                      style={{
                        height: 24,
                        paddingHorizontal: 10,
                        borderRadius: 6,
                        backgroundColor: p().buttonSolid,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={() => { void restartTab(tab()); }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: '500', color: p().foreground }}>
                        {t('terminalView.actions.hardRestart')}
                      </Text>
                    </Button>
                  </View>
                </If>

                {/* PTY Error State */}
                <If when={!isShellLog() && tab().status === 'error'}>
                  <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                    <Text style={{ fontSize: 13, color: p().error }}>{tab().error || t('terminalView.error.startSessionFailed')}</Text>
                    <Button
                      style={{
                        height: 30,
                        paddingHorizontal: 12,
                        borderRadius: 8,
                        backgroundColor: p().buttonSolid,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={() => { void restartTab(tab()); }}
                    >
                      <Text style={{ fontSize: 12, color: p().foreground }}>
                        {t('terminalView.actions.retry')}
                      </Text>
                    </Button>
                  </View>
                </If>

                {/* Native NSH <Terminal> Surface (shared by interactive PTY and read-only Shell Log) */}
                <If when={isShellLog() || tab().status !== 'error'}>
                  <Terminal
                    testID={`desktop-terminal-surface-${tab().id}`}
                    ref={r => {
                      refs.set(tab().id, r);
                      const queued = pendingBuffers.get(tab().id);
                      if (queued?.length) {
                        for (const chunk of queued) r.write(chunk);
                        pendingBuffers.delete(tab().id);
                      }
                      if (
                        isSelected() &&
                        desktopState.bottomTerminalOpen() &&
                        desktopState.activeMainTab() === 'chat' &&
                        suppressAutoFocusScope !== untracked(scopeKey)
                      ) {
                        r.focus();
                      }
                    }}
                    scrollback={10000}
                    fontSize={nativeAppearance.current()?.terminalFontSize ?? 12}
                    lineHeight={Math.round((nativeAppearance.current()?.terminalFontSize ?? 12) * 1.55)}
                    cursorStyle={
                      isShellLog()
                        ? { width: 0, height: 0, backgroundColor: 'transparent' }
                        : { width: 2, backgroundColor: p().foreground }
                    }
                    style={{ flex: 1, backgroundColor: p().background }}
                    onMouseMove={() => {
                      lastSurfaceHoveredTabId = tab().id;
                    }}
                    onMouseLeave={() => {
                      if (lastSurfaceHoveredTabId === tab().id) {
                        lastSurfaceHoveredTabId = null;
                        clearTerminalHoverLink();
                      }
                    }}
                    onMouseUp={e => {
                      if (e.button !== 'left') return;
                      lastSurfaceMouseUp = {
                        tabId: tab().id,
                        pageX: e.pagePosition.x,
                        pageY: e.pagePosition.y,
                        ts: Date.now(),
                      };
                    }}
                    onTitleChange={e => {
                      if (isShellLog()) return;
                      const nextTitle = e.title?.trim();
                      if (!nextTitle) return;
                      patchTabs(item => item.id === tab().id, { title: nextTitle });
                    }}
                    onData={e => {
                      dismissFileActionMenu();
                      clearTerminalHoverLink();
                      hoverLinkCache.clear();
                      const current = tab();
                      if (
                        current.kind !== 'pty' ||
                        !current.sessionId ||
                        current.status === 'reconnecting' ||
                        current.status === 'closed' ||
                        current.status === 'error' ||
                        !host.available()
                      ) {
                        return;
                      }
                      const remoteTarget = encodeRemoteTargetPayload(current.remote);
                      void host
                        .call('terminal.input', {
                          expectedHost: app.runtimeScope(),
                          sessionId: current.sessionId,
                          data: e.data,
                          ...(remoteTarget ? { remoteTarget } : {}),
                        })
                        .catch(() => {});
                    }}
                    onResize={e => {
                      dismissFileActionMenu();
                      const current = tab();
                      if (current.kind !== 'pty') return;
                      scheduleResize(current.id, current.sessionId, e.cols, e.rows);
                    }}
                  />
                </If>
              </View>
            );
          }}
        </Each>
      </View>
      </View>

      <If when={fileActionMenu() !== null}>
        <Overlay
          testID="desktop-terminal-file-action-menu"
          anchor={fileActionMenu()?.anchor ?? { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } }}
          placement="top"
          align="center"
          offset={8}
          margin={8}
          onCancel={dismissFileActionMenu}
          onPressOutside={dismissFileActionMenu}
        >
          <View
            testID="desktop-terminal-file-action-pill"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 2,
              padding: 2,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: p().border,
              backgroundColor: p().elevated,
              ...(platform.os === 'android'
                ? {}
                : {
                    boxShadow: p().dark
                      ? '0 4px 14px rgba(0, 0, 0, 0.40), 0 1px 3px rgba(0, 0, 0, 0.24)'
                      : '0 4px 12px rgba(0, 0, 0, 0.10), 0 1px 2px rgba(0, 0, 0, 0.06)',
                  }),
            }}
          >
            <Button
              testID="desktop-terminal-file-add-to-chat"
              accessibilityLabel={t('chat.textSelection.actions.addToChat')}
              style={{
                height: 24,
                paddingHorizontal: 8,
                borderRadius: 6,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 5,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => {
                const current = untracked(fileActionMenu);
                if (current) addTerminalFileToChat(current);
              }}
            >
              <Icon name="chat-3" size={12} color={p().mutedForeground} />
              <Text style={{ fontSize: 12, color: p().foreground, lineHeight: 16 }}>
                {t('chat.textSelection.actions.addToChat')}
              </Text>
            </Button>

            <If when={fileActionMenu()?.kind === 'file'}>
              <View
                accessible={false}
                style={{
                  width: 1,
                  height: 12,
                  backgroundColor: p().border,
                  flexShrink: 0,
                }}
              />
              <Button
                testID="desktop-terminal-file-open-preview"
                accessibilityLabel={t('chat.messageBody.actions.openPreview')}
                style={{
                  height: 24,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 5,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={() => {
                  const current = untracked(fileActionMenu);
                  if (current) openTerminalFilePreview(current);
                }}
              >
                <Icon name="eye" size={12} color={p().mutedForeground} />
                <Text style={{ fontSize: 12, color: p().foreground, lineHeight: 16 }}>
                  {t('chat.messageBody.actions.openPreview')}
                </Text>
              </Button>
            </If>
          </View>
        </Overlay>
      </If>
    </View>
  );
}
