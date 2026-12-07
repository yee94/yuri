import { batch, cleanup, computed, effect, lifecycle, List, platform, signal, Text, untracked, View, type Point, type Signal } from 'nsh';
import { AlertDialog, Button, Input } from 'nsh/base';
import { isAvailable as isDesktopAvailable, Menu, type MenuItem } from 'nsh/desktop';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
import { readSessionWorktreeMetadata } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { AssistantAvatar } from './assistants-avatar-live';
import { Icon } from './Icon';
import { t } from './i18n';
import { id as randomId, messagesFrom, nameOf, record, text, type Message, type Project, type Row, type Session } from './model';
import { isProjectsAttentionEvent, projectsAttention } from './projects-attention';
import { NativeProjectIcon } from './projects-icon';
import { native, query, sessionPath } from './runtime';
import { app, captureHostRequest, invalidateSessionHistoryValidation, refresh, run, sessionWork, subscribeRuntimeEvents } from './state';
import {
  desktopBumpSessionSync,
  desktopOpenAddProject,
  desktopOpenMainTab,
  desktopOpenNewSession,
  desktopOpenPluginPage,
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopOpenSettings,
  desktopOpenShortcutsHelp,
  desktopShowToast,
  desktopState,
  desktopToggleSessionPinned,
  schedulePersistDesktopLayout,
} from './desktop-state';
import {
  desktopGuiPluginPages,
  resolveDesktopPluginIcon,
} from './desktop-gui-plugins';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopBusyRing,
  DesktopModalOverlay,
  desktopConfigureDisclosureLayout,
} from './desktop-motion';
import {
  desktopModHintsVisible,
  desktopSessionSlotNumber,
  desktopVisibleSessionSlots,
} from './desktop-shortcuts';
import {
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassKbdStyle,
  desktopGlassModalStyle,
  desktopGlassTaskCardHoverBg,
  desktopGlassTaskCardStyle,
  desktopPalette,
  desktopSidebarSurfaceStyle,
} from './desktop-theme';
import { DesktopSidebarTopBar } from './desktop-titlebar';
import { NativeShimmerText } from './text-motion';
import { readSessionTitleGeneration } from './text-motion-model';

type MenuIconName = keyof typeof iconSpriteData;
const menuIconCache = new Map<string, string>();
function menuIcon(name: MenuIconName): string | undefined {
  const cached = menuIconCache.get(name);
  if (cached) return cached;
  const body = iconSpriteData[name];
  if (!body) return undefined;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const uri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  menuIconCache.set(name, uri);
  return uri;
}

type DesktopSessionFolder = {
  id: string;
  name: string;
  sessionIds: string[];
  parentId?: string | null;
  createdAt?: number;
};

type DesktopFoldersPayload = {
  foldersMap: Record<string, DesktopSessionFolder[]>;
  collapsedFolderIds: string[];
  updatedAt?: number;
};

function buildDesktopExportFilename(sessionTitle?: string | null): string {
  const base = sessionTitle?.trim() || 'session';
  const safe = base
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const date = new Date().toISOString().split('T')[0];
  return `${safe || 'session'}-${date}.md`;
}

function formatDesktopMessageTimestamp(timestamp?: number): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${date.toLocaleDateString()} ${hours}:${minutes}`;
}

function formatDesktopSessionMarkdown(messages: readonly Message[], sessionTitle?: string | null): string {
  const title = sessionTitle?.trim() || 'Session';
  const date = new Date().toISOString().split('T')[0];
  const header = `# ${title}\n\n*Exported on ${date}*\n\n---\n\n`;
  const blocks = messages
    .map(msg => {
      const body = msg.text.trim();
      if (!body) return '';
      const role = msg.role === 'user' ? 'User' : 'Assistant';
      const ts = formatDesktopMessageTimestamp(msg.time?.created);
      const model =
        msg.role !== 'user'
          ? msg.providerID && msg.modelID
            ? `${msg.providerID}/${msg.modelID}`
            : msg.modelID || msg.providerID || ''
          : '';
      const details = ts && model ? `${ts} (${model})` : ts || model;
      const msgHeader = details ? `**${role}**\n\n*${details}*` : `**${role}**`;
      return `${msgHeader}\n\n${body}`;
    })
    .filter(Boolean);
  return header + blocks.join('\n\n---\n\n');
}

function createSessionTitleGeneratingSignal(session: () => Session) {
  const expiredDeadline = signal(0);
  effect(() => {
    const { active, expiresAt } = readSessionTitleGeneration(session().metadata);
    if (!active || expiresAt <= 0) return;
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      untracked(() => expiredDeadline.set(expiresAt));
      return;
    }
    const timer = setTimeout(() => {
      expiredDeadline.set(expiresAt);
    }, remaining);
    return () => clearTimeout(timer);
  });
  return computed(() => {
    const { active, expiresAt } = readSessionTitleGeneration(session().metadata);
    return active && expiresAt > Date.now() && expiredDeadline() !== expiresAt;
  });
}

const normalizePath = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '') || '/';

function formatShortPath(directory: string): string {
  const norm = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return '/';
  return norm.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
}

function formatRelativeCompact(updatedMs: number): string {
  if (!Number.isFinite(updatedMs) || updatedMs <= 0) return '';
  const diff = Math.max(0, Date.now() - updatedMs);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const week = 7 * day;
  const month = 30 * day;
  const year = 365 * day;
  if (diff < minute) return t('common.relative.justNow');
  if (diff < hour) {
    return t('common.relative.minutesAgoCompact', { count: Math.max(1, Math.floor(diff / minute)) });
  }
  if (diff < day) {
    return t('common.relative.hoursAgoCompact', { count: Math.floor(diff / hour) });
  }
  if (diff < week) {
    return t('common.relative.daysAgoCompact', { count: Math.floor(diff / day) });
  }
  if (diff < 5 * week) {
    return t('common.relative.weeksAgoCompact', { count: Math.floor(diff / week) });
  }
  if (diff < year) {
    return t('common.relative.monthsAgoCompact', { count: Math.floor(diff / month) });
  }
  return t('common.relative.yearsAgoCompact', { count: Math.floor(diff / year) });
}

function readSessionBranch(session: Session): string {
  const wt = readSessionWorktreeMetadata(session);
  if (wt?.branch?.trim()) return wt.branch.trim();
  const meta = record(session.metadata);
  const yuri = record(meta.yuri);
  const direct = text(yuri.branch).trim() || text(meta.branch).trim();
  return direct && direct !== 'HEAD' ? direct : '';
}

function readSessionBusyChangedAt(session: Session): number | undefined {
  const status = record(record(record(session.metadata).yuri).sessionStatus);
  if (status.type !== 'busy') return undefined;
  return typeof status.changedAt === 'number' && Number.isFinite(status.changedAt) && status.changedAt > 0
    ? status.changedAt
    : undefined;
}

/** Matches Electron `formatRunElapsed` (`taskRunElapsed.ts`): `45s`, `2m`, `1h5m`. */
export function formatDesktopRunElapsed(elapsedMs: number): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h${remMinutes}m` : `${hours}h`;
}

/** Tick every second under 1 minute, then every 15 seconds (matching Electron). */
export function desktopRunElapsedRefreshMs(elapsedMs: number): number {
  return elapsedMs < 60_000 ? 1_000 : 15_000;
}

/** Formats Line 3 branch footer like Electron (`branch · folder`) when folder adds context. */
export function formatDesktopTaskBranchLabel(branch: string, directory: string): string {
  const trimmed = branch.trim();
  if (!trimmed) return '';
  const folder = nameOf(directory).trim();
  if (!folder || folder === trimmed) return trimmed;
  return `${trimmed} · ${folder}`;
}

function createKeyValueMap<T>() {
  const signals = new Map<string, Signal<T | undefined>>();
  const values = new Map<string, T>();

  function set(key: string, value: T | undefined) {
    if (value === undefined) {
      if (!values.has(key)) return;
      values.delete(key);
      signals.get(key)?.set(undefined);
      return;
    }
    if (values.get(key) === value) return;
    values.set(key, value);
    signals.get(key)?.set(value);
  }

  function syncEntries(nextEntries: Iterable<readonly [string, T]>) {
    const next = new Map<string, T>();
    for (const [k, v] of nextEntries) next.set(k, v);
    batch(() => {
      for (const k of [...values.keys()]) {
        if (!next.has(k)) {
          values.delete(k);
          signals.get(k)?.set(undefined);
        }
      }
      for (const [k, v] of next) {
        if (values.get(k) !== v) {
          values.set(k, v);
          signals.get(k)?.set(v);
        }
      }
    });
  }

  function read(key: string): T | undefined {
    let entry = signals.get(key);
    if (!entry) {
      entry = signal<T | undefined>(values.get(key));
      signals.set(key, entry);
    }
    return entry();
  }

  function clear() {
    batch(() => {
      for (const k of [...values.keys()]) {
        signals.get(k)?.set(undefined);
      }
      values.clear();
    });
    signals.clear();
  }

  return { set, syncEntries, read, clear };
}

/**
 * Isolated per-row running timer (`◌ 运行 2m`) so live ticking updates only this row's
 * status text without re-rendering any sibling rows or the sidebar list.
 */
function DesktopTaskRunElapsed(props: {
  startedAt: () => number | undefined;
  active: () => boolean;
  color: () => string;
  highlightColor: () => string;
}) {
  const now = signal(Date.now());
  effect(() => {
    const start = props.startedAt();
    const active = props.active() && lifecycle() !== 'background';
    if (start === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const current = Date.now();
      now.set(current);
      if (!active) return;
      const elapsed = Math.max(0, current - start);
      const step = desktopRunElapsedRefreshMs(elapsed);
      const delay = step === 1_000 ? Math.max(100, 1_000 - (elapsed % 1_000)) : step;
      timer = setTimeout(tick, delay);
    };
    tick();
    return () => clearTimeout(timer);
  });

  const label = computed(() => {
    const start = props.startedAt();
    if (start === undefined) return t('miniChat.status.busy');
    const duration = formatDesktopRunElapsed(Math.max(0, now() - start));
    return t('sessions.sidebar.task.runningFor', { duration });
  });

  const spinning = () => props.active() && lifecycle() !== 'background';

  return (
    <View
      testID="desktop-task-running-elapsed"
      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}
    >
      <DesktopBusyRing size={11} color={props.color()} active={spinning()} />
      <NativeShimmerText
        active={spinning()}
        text={label()}
        shimmerBaseColor={props.color()}
        highlightColor={props.highlightColor()}
        style={{
          fontSize: 11,
          fontWeight: '500',
          color: props.color(),
          fontVariant: ['tabular-nums'],
          flexShrink: 0,
        }}
      />
    </View>
  );
}

type SidebarListItem =
  | { kind: 'section-header'; key: string; label: string }
  | { kind: 'project-header'; key: string; project: Project; count: number }
  | { kind: 'project-session'; key: string; session: Session; depth: number }
  | { kind: 'show-more'; key: string; projectId: string; remaining: number }
  | { kind: 'task-card'; key: string; session: Session }
  | { kind: 'empty-projects'; key: string }
  | { kind: 'empty-tasks'; key: string };

const asSectionHeader = (entry: SidebarListItem) =>
  entry.kind === 'section-header' ? entry : null;
const asProjectHeader = (entry: SidebarListItem) =>
  entry.kind === 'project-header' ? entry : null;
const asProjectSession = (entry: SidebarListItem) =>
  entry.kind === 'project-session' ? entry : null;
const asShowMore = (entry: SidebarListItem) =>
  entry.kind === 'show-more' ? entry : null;
const asTaskCard = (entry: SidebarListItem) =>
  entry.kind === 'task-card' ? entry : null;

function createKeyFlagSet() {
  const flags = new Map<string, Signal<boolean>>();
  const active = new Set<string>();

  function sync(nextKeys: Iterable<string>) {
    const next = new Set<string>();
    for (const key of nextKeys) next.add(key);

    batch(() => {
      for (const key of active) {
        if (!next.has(key)) {
          active.delete(key);
          flags.get(key)?.set(false);
        }
      }
      for (const key of next) {
        if (!active.has(key)) {
          active.add(key);
          flags.get(key)?.set(true);
        }
      }
    });
  }

  function syncSingle(nextKey: string | null | undefined) {
    if (nextKey && active.size === 1 && active.has(nextKey)) return;
    if (!nextKey && active.size === 0) return;

    batch(() => {
      for (const key of active) {
        if (key !== nextKey) {
          active.delete(key);
          flags.get(key)?.set(false);
        }
      }
      if (nextKey && !active.has(nextKey)) {
        active.add(nextKey);
        flags.get(nextKey)?.set(true);
      }
    });
  }

  function read(key: string): boolean {
    let entry = flags.get(key);
    if (!entry) {
      entry = signal(active.has(key));
      flags.set(key, entry);
    }
    return entry();
  }

  function clear() {
    flags.clear();
    active.clear();
  }

  return { sync, syncSingle, read, clear };
}

export function DesktopSidebar(props: {
  onOpenFiles?: (directory: string) => void;
  onOpenChanges?: (directory: string) => void;
  onOpenMiniChat?: (session: Session) => void;
}) {
  const p = () => desktopPalette();
  const projectVisibleLimits = signal<Record<string, number>>({});
  const foldersPayload = signal<DesktopFoldersPayload>({ foldersMap: {}, collapsedFolderIds: [] });
  const syncingSessionIds = signal<ReadonlySet<string>>(new Set());
  const newFolderTarget = signal<Session | null>(null);
  const newFolderName = signal('');
  const newFolderBusy = signal(false);

  // O(1) key-indexed row flags so switching sessions, busy status, unread, pin, rename, or collapse
  // notifies only the 1-2 affected cells instead of fanning out across every row.
  const activeSessionFlags = createKeyFlagSet();
  const busySessionFlags = createKeyFlagSet();
  const unreadSessionFlags = createKeyFlagSet();
  const pinnedSessionFlags = createKeyFlagSet();
  const renamingSessionFlags = createKeyFlagSet();
  const collapsedProjectFlags = createKeyFlagSet();
  const activeProjectFlags = createKeyFlagSet();
  const runStartTimes = createKeyValueMap<number>();
  const observedRunStarts = new Map<string, number>();
  const dirBranches = createKeyValueMap<string | null>();
  const loadedDirBranches = new Set<string>();
  const inFlightDirBranches = new Set<string>();

  effect(() => {
    app.connection();
    observedRunStarts.clear();
    loadedDirBranches.clear();
    inFlightDirBranches.clear();
    untracked(() => {
      runStartTimes.clear();
      dirBranches.clear();
    });
  });

  const attentionScopeKey = computed(() => app.connection()?.id ?? null);

  async function loadSessionFolders() {
    const scopeKey = untracked(attentionScopeKey);
    if (!scopeKey) {
      foldersPayload.set({ foldersMap: {}, collapsedFolderIds: [] });
      return;
    }
    try {
      const req = captureHostRequest();
      const raw = record(await req('/api/session-folders'));
      if (untracked(attentionScopeKey) !== scopeKey) return;
      const mapRaw = record(raw.foldersMap);
      const foldersMap: Record<string, DesktopSessionFolder[]> = {};
      for (const [scopeDir, entries] of Object.entries(mapRaw)) {
        if (!Array.isArray(entries)) continue;
        const parsed: DesktopSessionFolder[] = [];
        for (const item of entries) {
          const r = record(item);
          const fid = text(r.id);
          const fname = text(r.name);
          if (!fid || !fname) continue;
          const sessionIds = Array.isArray(r.sessionIds)
            ? r.sessionIds.filter((v): v is string => typeof v === 'string')
            : [];
          parsed.push({
            id: fid,
            name: fname,
            sessionIds,
            parentId: typeof r.parentId === 'string' ? r.parentId : null,
            createdAt: typeof r.createdAt === 'number' ? r.createdAt : undefined,
          });
        }
        foldersMap[scopeDir] = parsed;
      }
      const collapsedFolderIds = Array.isArray(raw.collapsedFolderIds)
        ? raw.collapsedFolderIds.filter((v): v is string => typeof v === 'string')
        : [];
      foldersPayload.set({
        foldersMap,
        collapsedFolderIds,
        updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined,
      });
    } catch {
      // Folders API is optional on legacy hosts.
    }
  }

  effect(() => {
    const scopeKey = attentionScopeKey();
    if (!scopeKey) {
      unreadSessionFlags.sync([]);
      foldersPayload.set({ foldersMap: {}, collapsedFolderIds: [] });
      return;
    }
    projectsAttention.activate(scopeKey);
    const syncUnreadFlags = () => {
      unreadSessionFlags.sync(Object.keys(projectsAttention.snapshot(scopeKey).unseenBySession));
    };
    syncUnreadFlags();
    const unobserve = projectsAttention.observe(scopeKey, syncUnreadFlags);
    const req = captureHostRequest();
    const isCurrent = () => app.connection()?.id === scopeKey;
    projectsAttention.refreshUnread(scopeKey, req, isCurrent, () => {
      desktopShowToast(t('sessions.sidebar.session.menu.markUnreadFailed'), 'error');
    });
    void loadSessionFolders();
    const unsubEvents = subscribeRuntimeEvents(event => {
      if (!isCurrent() || !isProjectsAttentionEvent(event)) return;
      if (event.type === 'yuri:session-unread-changed' || event.type === 'yuri:event-stream-ready' || event.type === 'reconnected') {
        projectsAttention.refreshUnread(scopeKey, req, isCurrent);
        return;
      }
      const sessions = untracked(() => app.sessions());
      const work = untracked(() => sessionWork());
      const targetId = text(record(event.body).sessionID) || text(record(record(event.body).info).id);
      const match =
        sessions.find(s => s.id === targetId) ??
        (targetId ? work.identities.get(targetId) : undefined);
      if (match) projectsAttention.ingest(scopeKey, event, match);
    });
    cleanup(() => {
      unobserve();
      unsubEvents();
    });
  });

  effect(() => {
    const chat = desktopState.activeChat();
    const id =
      desktopState.activeMainTab() === 'chat' && chat?.kind === 'session' ? chat.id : null;
    activeSessionFlags.syncSingle(id);
    const scopeKey = attentionScopeKey();
    if (scopeKey) {
      projectsAttention.setViewedSession(scopeKey, id);
    }
  });

  effect(() => {
    const work = sessionWork();
    const busySet = new Set<string>();
    for (const id of work.executing) busySet.add(id);
    for (const id of work.running) busySet.add(id);
    const now = Date.now();
    for (const id of [...observedRunStarts.keys()]) {
      if (!busySet.has(id)) observedRunStarts.delete(id);
    }
    const startEntries: Array<readonly [string, number]> = [];
    for (const id of busySet) {
      const observed = observedRunStarts.get(id) ?? now;
      observedRunStarts.set(id, observed);
      const startedAt = work.executionStartedAt.get(id) ?? work.runStartedAt.get(id) ?? observed;
      startEntries.push([id, startedAt]);
    }
    busySessionFlags.sync(busySet);
    runStartTimes.syncEntries(startEntries);
  });

  effect(() => {
    pinnedSessionFlags.sync(desktopState.pinnedSessionIds());
  });

  effect(() => {
    renamingSessionFlags.syncSingle(desktopState.renamingSessionId());
  });

  effect(() => {
    collapsedProjectFlags.sync(desktopState.collapsedProjects());
  });

  effect(() => {
    activeProjectFlags.syncSingle(desktopState.activeProjectId());
  });

  cleanup(() => {
    activeSessionFlags.clear();
    busySessionFlags.clear();
    unreadSessionFlags.clear();
    pinnedSessionFlags.clear();
    renamingSessionFlags.clear();
    collapsedProjectFlags.clear();
    activeProjectFlags.clear();
    runStartTimes.clear();
    observedRunStarts.clear();
    dirBranches.clear();
    loadedDirBranches.clear();
    inFlightDirBranches.clear();
  });

  const searchQuery = () => desktopState.sidebarSearchQuery().trim().toLowerCase();

  const assistantUnreadCount = computed(() => {
    let total = 0;
    for (const bot of app.bots()) {
      const count = Number(record(bot).unreadCount ?? 0);
      if (Number.isFinite(count) && count > 0) total += count;
    }
    return total;
  });

  const navAssistantContact = computed<Row | null>(() => {
    let best: Row | null = null;
    let bestTime = Number.NEGATIVE_INFINITY;
    for (const bot of app.bots()) {
      if (bot.enabled === false) continue;
      const raw = record(bot.latestMessagePreview).createdAt;
      const time = typeof raw === 'number' && Number.isFinite(raw) ? raw : Number.NEGATIVE_INFINITY;
      if (!best || time > bestTime) {
        best = bot;
        bestTime = time;
      }
    }
    return best;
  });

  const anyAssistantWorking = computed(() =>
    app.bots().some(bot => bot.working === true || !!bot.activeContactTurn),
  );

  // Sort once on app.sessions() change; never re-sort on filter keystrokes.
  const allSortedSessions = computed(() =>
    [...app.sessions()].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0)),
  );

  const sortedSessions = computed(() => {
    const q = searchQuery();
    const list = allSortedSessions();
    if (!q) return list;
    return list.filter(
      s => s.title.toLowerCase().includes(q) || s.directory.toLowerCase().includes(q),
    );
  });

  const pinnedSessions = computed(() => {
    const pinned = desktopState.pinnedSessionIds();
    return sortedSessions().filter(s => pinned.has(s.id));
  });

  const activeTaskSessions = computed(() => {
    const pinned = desktopState.pinnedSessionIds();
    return sortedSessions().filter(s => !pinned.has(s.id)).slice(0, 30);
  });

  const settledTaskSessions = computed(() => {
    const pinned = desktopState.pinnedSessionIds();
    return sortedSessions().filter(s => !pinned.has(s.id)).slice(30, 80);
  });

  // Pre-index project paths in O(P) so grouping sessions is O(P + S) instead of O(P * S).
  const projectIndex = computed(() => {
    const projects = app.projects();
    const byDir = new Map<string, string>();
    const byId = new Map<string, Project>();
    for (const project of projects) {
      byId.set(project.id, project);
      byDir.set(normalizePath(project.path), project.id);
      for (const extra of project.paths ?? []) {
        byDir.set(normalizePath(extra), project.id);
      }
    }
    return { projects, byDir, byId };
  });

  const projectGroups = computed(() => {
    const { projects, byDir, byId } = projectIndex();
    const sessions = sortedSessions();
    const q = searchQuery();
    const buckets = new Map<string, Session[]>();
    for (const project of projects) buckets.set(project.id, []);
    for (const session of sessions) {
      const pid =
        (session.projectID && byId.has(session.projectID) ? session.projectID : undefined) ??
        byDir.get(normalizePath(session.directory));
      if (pid) buckets.get(pid)?.push(session);
    }
    const result: Array<{ project: Project; sessions: Session[] }> = [];
    for (const project of projects) {
      const owned = buckets.get(project.id) ?? [];
      if (!q || owned.length > 0 || project.name.toLowerCase().includes(q)) {
        result.push({ project, sessions: owned });
      }
    }
    return result;
  });

  const sidebarItems = computed<SidebarListItem[]>(() => {
    const view = desktopState.sidebarView();
    if (view === 'projects') {
      const items: SidebarListItem[] = [];
      const pinned = pinnedSessions();
      if (pinned.length > 0) {
        items.push({
          kind: 'section-header',
          key: 'hdr:pinned',
          label: t('directoryTree.section.pinned'),
        });
        for (const s of pinned) {
          items.push({ kind: 'project-session', key: `pin:${s.id}`, session: s, depth: 0 });
        }
      }
      const groups = projectGroups();
      if (groups.length === 0) {
        items.push({ kind: 'empty-projects', key: 'empty-projects' });
        return items;
      }
      const collapsed = desktopState.collapsedProjects();
      const limits = projectVisibleLimits();
      const q = searchQuery();
      for (const { project, sessions } of groups) {
        items.push({
          kind: 'project-header',
          key: `proj:${project.id}`,
          project,
          count: sessions.length,
        });
        if (!collapsed.has(project.id)) {
          const limit = limits[project.id] ?? 5;
          const visible = q ? sessions : sessions.slice(0, limit);
          for (const s of visible) {
            items.push({ kind: 'project-session', key: `ses:${s.id}`, session: s, depth: 1 });
          }
          const remaining = q ? 0 : sessions.length - visible.length;
          if (remaining > 0) {
            items.push({
              kind: 'show-more',
              key: `more:${project.id}`,
              projectId: project.id,
              remaining,
            });
          }
        }
      }
      return items;
    }

    const items: SidebarListItem[] = [];
    const pinned = pinnedSessions();
    const active = activeTaskSessions();
    if (pinned.length === 0 && active.length === 0) {
      return [{ kind: 'empty-tasks', key: 'empty-tasks' }];
    }
    if (pinned.length > 0) {
      items.push({
        kind: 'section-header',
        key: 'hdr:pinned-tasks',
        label: t('directoryTree.section.pinned'),
      });
      for (const s of pinned) {
        items.push({ kind: 'task-card', key: `pin:${s.id}`, session: s });
      }
    }
    for (const s of active) {
      items.push({ kind: 'task-card', key: `task:${s.id}`, session: s });
    }
    return items;
  });

  // Top-9 logically visible sidebar sessions matching exact visual top-to-bottom order
  const visibleSessionSlots = computed<readonly Session[]>(() => {
    const result: Session[] = [];
    const seen = new Set<string>();
    const push = (session: Session) => {
      if (result.length >= 9 || seen.has(session.id)) return;
      seen.add(session.id);
      result.push(session);
    };
    for (const item of sidebarItems()) {
      if (item.kind === 'project-session' || item.kind === 'task-card') {
        push(item.session);
        if (result.length >= 9) return result;
      }
    }
    if (desktopState.sidebarView() === 'tasks' && desktopState.settledShelfOpen()) {
      for (const s of settledTaskSessions()) {
        push(s);
        if (result.length >= 9) return result;
      }
    }
    return result;
  });

  effect(() => {
    const next = visibleSessionSlots();
    const prev = untracked(desktopVisibleSessionSlots);
    if (prev.length === next.length && prev.every((s, idx) => s.id === next[idx]?.id)) {
      return;
    }
    desktopVisibleSessionSlots.set(next);
  });

  // Lazily resolve current git branch once per unique task directory (matches Electron & NSH mobile).
  effect(() => {
    if (desktopState.sidebarView() !== 'tasks' || !desktopState.sidebarOpen() || !app.connection()) {
      return;
    }
    const items = sidebarItems();
    const pendingDirs: string[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (item.kind !== 'task-card') continue;
      if (readSessionBranch(item.session)) continue;
      const rawDir = item.session.directory?.trim();
      if (!rawDir) continue;
      const key = normalizePath(rawDir);
      if (seen.has(key) || loadedDirBranches.has(key) || inFlightDirBranches.has(key)) continue;
      seen.add(key);
      pendingDirs.push(rawDir);
    }
    if (pendingDirs.length === 0) return;
    const req = captureHostRequest();
    for (const directory of pendingDirs) {
      const key = normalizePath(directory);
      inFlightDirBranches.add(key);
      void req(`/api/git/status?${query(directory)}&mode=light`)
        .then(raw => {
          const result = record(raw);
          const isGitRepository = result.isGitRepository !== false;
          const current = isGitRepository ? text(result.current).trim() : '';
          const branch = current && current !== 'HEAD' ? current : null;
          loadedDirBranches.add(key);
          dirBranches.set(key, branch);
        })
        .catch(() => {
          // Leave unloaded so a later reconnect can retry cleanly.
        })
        .finally(() => {
          inFlightDirBranches.delete(key);
        });
    }
  });

  cleanup(() => {
    desktopVisibleSessionSlots.set([]);
  });

  const formatSlotBadge = (slot: number) =>
    platform?.os === 'macos' ? `⌘${slot}` : `Ctrl+${slot}`;

  async function commitRename(session: Session) {
    if (desktopState.renamingSessionId() !== session.id) return;
    const nextTitle = desktopState.renameDraft().trim();
    desktopState.renamingSessionId.set(null);
    if (!nextTitle || nextTitle === session.title) return;
    const req = captureHostRequest();
    await run(async () => {
      await req(`/api/session/${encodeURIComponent(session.id)}?${query(session.directory)}`, 'PATCH', {
        title: nextTitle,
      });
      app.sessions.set(
        app.sessions().map(s => (s.id === session.id ? { ...s, title: nextTitle } : s)),
      );
      const cur = desktopState.activeChat();
      if (cur?.kind === 'session' && cur.id === session.id) {
        desktopState.activeChat.set({ ...cur, title: nextTitle });
      }
    });
  }

  function resolveProjectForSession(session: Session): Project | undefined {
    const { byDir, byId } = projectIndex();
    if (session.projectID) {
      const direct = byId.get(session.projectID);
      if (direct) return direct;
    }
    let dir = normalizePath(session.directory);
    while (dir) {
      const pid = byDir.get(dir);
      if (pid) return byId.get(pid);
      const slash = dir.lastIndexOf('/');
      if (slash <= 0) break;
      dir = dir.slice(0, slash);
    }
    return undefined;
  }

  function resolveFolderScope(directory: string): { scopeKey: string; folders: DesktopSessionFolder[] } {
    const map = foldersPayload().foldersMap;
    if (Object.hasOwn(map, directory)) {
      return { scopeKey: directory, folders: map[directory] ?? [] };
    }
    const norm = normalizePath(directory);
    for (const [key, list] of Object.entries(map)) {
      if (normalizePath(key) === norm) {
        return { scopeKey: key, folders: list };
      }
    }
    return { scopeKey: directory, folders: [] };
  }

  async function saveSessionFolders(mutate: (current: DesktopFoldersPayload) => DesktopFoldersPayload) {
    const req = captureHostRequest();
    await run(async () => {
      const raw = record(await req('/api/session-folders'));
      const fresh: DesktopFoldersPayload = {
        foldersMap: (raw.foldersMap && typeof raw.foldersMap === 'object' && !Array.isArray(raw.foldersMap)
          ? raw.foldersMap
          : {}) as Record<string, DesktopSessionFolder[]>,
        collapsedFolderIds: Array.isArray(raw.collapsedFolderIds)
          ? raw.collapsedFolderIds.filter((v): v is string => typeof v === 'string')
          : [],
      };
      const updated = mutate(fresh);
      const payload: DesktopFoldersPayload = {
        ...updated,
        updatedAt: Date.now(),
      };
      await req('/api/session-folders', 'POST', payload);
      foldersPayload.set(payload);
    });
  }

  async function assignSessionToFolder(session: Session, folderId: string | null) {
    await saveSessionFolders(current => {
      const map = { ...current.foldersMap };
      const existingKey =
        Object.keys(map).find(k => normalizePath(k) === normalizePath(session.directory)) ??
        session.directory;
      const list = (map[existingKey] ?? []).map(folder => {
        const cleaned = folder.sessionIds.filter(sid => sid !== session.id);
        return folder.id === folderId
          ? { ...folder, sessionIds: [...cleaned, session.id] }
          : { ...folder, sessionIds: cleaned };
      });
      map[existingKey] = list;
      return { ...current, foldersMap: map };
    });
  }

  async function submitCreateFolder() {
    const target = newFolderTarget();
    const trimmed = newFolderName().trim();
    if (!target || !trimmed || newFolderBusy()) return;
    newFolderBusy.set(true);
    try {
      const createdId = `folder_${randomId()}`;
      await saveSessionFolders(current => {
        const map = { ...current.foldersMap };
        const existingKey =
          Object.keys(map).find(k => normalizePath(k) === normalizePath(target.directory)) ??
          target.directory;
        const cleaned = (map[existingKey] ?? []).map(folder => ({
          ...folder,
          sessionIds: folder.sessionIds.filter(sid => sid !== target.id),
        }));
        map[existingKey] = [
          ...cleaned,
          {
            id: createdId,
            name: trimmed,
            sessionIds: [target.id],
            parentId: null,
            createdAt: Date.now(),
          },
        ];
        return { ...current, foldersMap: map };
      });
      newFolderTarget.set(null);
      newFolderName.set('');
    } finally {
      newFolderBusy.set(false);
    }
  }

  async function exportSessionMarkdown(session: Session) {
    if (!session.directory) {
      desktopShowToast(t('sessions.sidebar.session.export.nothingToExport'), 'error');
      return;
    }
    try {
      const req = captureHostRequest();
      const raw = await req(`${sessionPath(session.id, 'message')}?${query(session.directory)}&limit=500`);
      const page = messagesFrom(raw, false, 500);
      if (page.messages.length === 0) {
        desktopShowToast(t('sessions.sidebar.session.export.nothingToExport'), 'error');
        return;
      }
      const markdown = formatDesktopSessionMarkdown(page.messages, session.title);
      const filename = buildDesktopExportFilename(session.title);
      const res = await native<{ saved?: boolean; cancelled?: boolean; path?: string }>('desktop.saveFile', {
        filename,
        content: markdown,
      });
      if (res?.saved) {
        desktopShowToast(t('sessions.sidebar.session.export.success'), 'success');
      }
    } catch {
      desktopShowToast(t('common.unavailable'), 'error');
    }
  }

  async function syncSessionMessages(session: Session) {
    if (!session.directory || syncingSessionIds().has(session.id)) return;
    const next = new Set(syncingSessionIds());
    next.add(session.id);
    syncingSessionIds.set(next);
    try {
      const req = captureHostRequest();
      invalidateSessionHistoryValidation({
        kind: 'session',
        id: session.id,
        directory: session.directory,
        title: session.title,
      });
      await req(`${sessionPath(session.id, 'message')}?${query(session.directory)}&limit=20&order=desc`);
      desktopBumpSessionSync(session.id);
      desktopShowToast(t('sessions.sidebar.session.menu.refreshTranscriptSuccess'), 'success');
    } catch {
      desktopShowToast(t('sessions.sidebar.session.menu.refreshTranscriptFailed'), 'error');
    } finally {
      const done = new Set(syncingSessionIds());
      done.delete(session.id);
      syncingSessionIds.set(done);
    }
  }

  async function archiveSession(session: Session, unarchive = false) {
    const req = captureHostRequest();
    await run(async () => {
      await req(`/api/yuri/sessions/${encodeURIComponent(session.id)}/archive`, 'PUT', {
        directory: session.directory,
        archivedAt: unarchive ? 0 : Date.now(),
      });
      if (!unarchive) {
        app.sessions.set(app.sessions().filter(s => s.id !== session.id));
        const cur = desktopState.activeChat();
        if (cur?.kind === 'session' && cur.id === session.id) {
          desktopOpenNewSession();
        }
      }
      void refresh();
    });
  }

  async function deleteSession(session: Session) {
    const result = await AlertDialog.show({
      title: t('sessions.sidebar.dialogs.deleteSession.titleAction'),
      description: session.title || session.id,
      actions: [
        { id: 'delete', label: t('sessions.sidebar.bulkActions.delete'), role: 'destructive' },
        { id: 'cancel', label: t('sessions.sidebar.dialogs.cancel'), role: 'cancel' },
      ],
    });
    if (result.action !== 'delete') return;
    const req = captureHostRequest();
    await run(async () => {
      await req(`/api/session/${encodeURIComponent(session.id)}?${query(session.directory)}`, 'DELETE');
      app.sessions.set(app.sessions().filter(s => s.id !== session.id));
      const cur = desktopState.activeChat();
      if (cur?.kind === 'session' && cur.id === session.id) {
        desktopOpenNewSession();
      }
    });
  }

  function showSessionContextMenu(session: Session, at?: Point) {
    if (!isDesktopAvailable) return;
    const pinned = desktopState.pinnedSessionIds().has(session.id);
    const scopeKey = attentionScopeKey();
    const unread = scopeKey
      ? (projectsAttention.snapshot(scopeKey).unseenBySession[session.id] ?? 0) > 0
      : false;
    const busy =
      sessionWork().executing.has(session.id) || sessionWork().running.has(session.id);
    const syncing = syncingSessionIds().has(session.id);
    const { folders } = resolveFolderScope(session.directory);
    const currentFolder = folders.find(f => f.sessionIds.includes(session.id));

    const folderSubmenu: (MenuItem | null | undefined | false)[] = [
      ...(folders.length === 0
        ? [{ label: t('sessions.sidebar.folders.none'), disabled: true }]
        : folders.map(folder => ({
            label: folder.name,
            checked: currentFolder?.id === folder.id,
            onSelect: () => {
              void assignSessionToFolder(
                session,
                currentFolder?.id === folder.id ? null : folder.id,
              );
            },
          }))),
      { type: 'separator' },
      {
        label: t('sessions.sidebar.folders.newFolderEllipsis'),
        icon: menuIcon('add'),
        onSelect: () => {
          newFolderName.set('');
          newFolderTarget.set(session);
        },
      },
      currentFolder && {
        label: t('sessions.sidebar.folders.removeFromFolder'),
        icon: menuIcon('close'),
        destructive: true,
        onSelect: () => {
          void assignSessionToFolder(session, null);
        },
      },
    ];

    const items: (MenuItem | null | undefined | false)[] = [
      {
        label: pinned ? t('sessions.sidebar.session.menu.unpin') : t('sessions.sidebar.session.menu.pin'),
        icon: menuIcon(pinned ? 'unpin' : 'pushpin'),
        onSelect: () => desktopToggleSessionPinned(session.id),
      },
      !session.parentID && {
        label: unread
          ? t('sessions.sidebar.session.menu.markRead')
          : t('sessions.sidebar.session.menu.markUnread'),
        icon: menuIcon(unread ? 'mail-open' : 'mail'),
        onSelect: () => {
          if (!scopeKey) return;
          if (unread) {
            projectsAttention.markSessionViewed(scopeKey, session.id);
          } else {
            projectsAttention.markSessionUnread(scopeKey, session.id);
          }
        },
      },
      {
        label: t('sessions.sidebar.session.menu.rename'),
        icon: menuIcon('pencil-ai'),
        onSelect: () => {
          desktopState.renameDraft.set(session.title);
          desktopState.renamingSessionId.set(session.id);
        },
      },
      {
        label: t('sessions.sidebar.session.menu.exportMarkdown'),
        icon: menuIcon('download'),
        disabled: !session.directory,
        onSelect: () => {
          void exportSessionMarkdown(session);
        },
      },
      {
        label: t('sessions.sidebar.session.menu.refreshTranscript'),
        icon: menuIcon('refresh'),
        disabled: !session.directory || busy || syncing,
        onSelect: () => {
          void syncSessionMessages(session);
        },
      },
      { type: 'separator' },
      !!session.directory && {
        label: t('sessions.sidebar.folders.moveToFolder'),
        icon: menuIcon('folder'),
        submenu: folderSubmenu,
      },
      {
        label: t('sessions.sidebar.session.menu.openMiniChatWindow'),
        icon: menuIcon('window'),
        disabled: !session.directory,
        onSelect: () => {
          if (props.onOpenMiniChat) props.onOpenMiniChat(session);
          else desktopOpenSession(session);
        },
      },
      { type: 'separator' },
      {
        label: t('sessions.sidebar.bulkActions.archive'),
        icon: menuIcon('inbox-archive'),
        onSelect: () => {
          void archiveSession(session, false);
        },
      },
      {
        label: t('sessions.sidebar.bulkActions.delete'),
        icon: menuIcon('delete-bin'),
        destructive: true,
        onSelect: () => {
          void deleteSession(session);
        },
      },
    ];
    void Menu.popup(items, at);
  }

  function showProjectContextMenu(project: Project, at?: Point) {
    if (!isDesktopAvailable) return;
    const items: MenuItem[] = [
      {
        label: t('sessions.sidebar.header.actions.newSession'),
        icon: menuIcon('add'),
        onSelect: () => desktopOpenNewSession(project, project.path),
      },
      {
        label: t('layout.rightSidebar.files'),
        icon: menuIcon('file-text'),
        onSelect: () => {
          desktopState.activeProjectId.set(project.id);
          desktopState.draftDirectory.set(project.path);
          if (props.onOpenFiles) props.onOpenFiles(project.path);
          else desktopOpenRightSidebar('files');
        },
      },
      {
        label: t('layout.rightSidebar.git'),
        icon: menuIcon('git-branch'),
        onSelect: () => {
          desktopState.activeProjectId.set(project.id);
          desktopState.draftDirectory.set(project.path);
          if (props.onOpenChanges) props.onOpenChanges(project.path);
          else desktopOpenRightSidebar('git');
        },
      },
      { type: 'separator' },
      {
        label: t('sessions.sidebar.footer.actions.settings'),
        icon: menuIcon('settings-3'),
        onSelect: () => desktopOpenSettings({ page: 'projects', directory: project.path }),
      },
    ];
    void Menu.popup(items, at);
  }

  function toggleProjectCollapsed(projectId: string) {
    const next = new Set(desktopState.collapsedProjects());
    if (next.has(projectId)) next.delete(projectId);
    else next.add(projectId);
    desktopState.collapsedProjects.set(next);
    schedulePersistDesktopLayout();
  }

  function collapseAllProjects() {
    desktopState.collapsedProjects.set(new Set(app.projects().map(item => item.id)));
    schedulePersistDesktopLayout();
  }

  function expandAllProjects() {
    desktopState.collapsedProjects.set(new Set());
    schedulePersistDesktopLayout();
  }

  function compositeOverSidebar(baseHex: string, overlay: string): string {
    const hexMatch = /^#([0-9a-f]{6})/i.exec(baseHex.trim());
    const rgbaMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(overlay.trim());
    if (!hexMatch || !rgbaMatch) return baseHex;
    const br = parseInt(hexMatch[1].slice(0, 2), 16);
    const bg = parseInt(hexMatch[1].slice(2, 4), 16);
    const bb = parseInt(hexMatch[1].slice(4, 6), 16);
    const r = Number(rgbaMatch[1]);
    const g = Number(rgbaMatch[2]);
    const b = Number(rgbaMatch[3]);
    const a = rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4]);
    const mr = Math.round(r * a + br * (1 - a));
    const mg = Math.round(g * a + bg * (1 - a));
    const mb = Math.round(b * a + bb * (1 - a));
    const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
    return `#${toHex(mr)}${toHex(mg)}${toHex(mb)}`;
  }

  function DesktopSessionHoverActions(actionProps: {
    session: () => Session;
    pinned: () => boolean;
    visible: () => boolean;
    isActive: () => boolean;
    top?: number;
    bottom?: number;
    height?: number;
    onAction?: () => void;
  }) {
    const iconBtnStyle = () => ({
      width: 20,
      height: 20,
      borderRadius: 4,
      alignItems: 'center' as const,
      justifyContent: 'center' as const,
      backgroundColor: 'transparent',
      transitionDuration: '0ms' as const,
    });
    const pillBg = () =>
      p().dark ? 'rgba(28, 28, 32, 0.88)' : 'rgba(255, 255, 255, 0.90)';
    return (
      <View
        style={{
          position: 'absolute',
          right: 8,
          top: actionProps.top ?? 0,
          ...(actionProps.height !== undefined
            ? { height: actionProps.height }
            : { bottom: actionProps.bottom ?? 0 }),
          zIndex: 2,
          opacity: actionProps.visible() ? 1 : 0,
          pointerEvents: actionProps.visible() ? 'auto' : 'none',
          backgroundColor: pillBg(),
          borderRadius: 7,
          ...(platform.os === 'android'
            ? {}
            : platform.os === 'macos'
              ? { borderCurve: 'continuous' as const }
              : {}),
          borderWidth: 0.5,
          borderColor: p().divider,
          paddingHorizontal: 3,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 1,
          transitionDuration: '0ms',
        }}
      >
        <Button
          accessibilityLabel={
            actionProps.pinned()
              ? t('sessions.sidebar.session.menu.unpin')
              : t('sessions.sidebar.session.menu.pin')
          }
          style={iconBtnStyle()}
          hoverStyle={{ backgroundColor: p().selection }}
          onPress={() => {
            actionProps.onAction?.();
            desktopToggleSessionPinned(actionProps.session().id);
          }}
        >
          <Icon
            name={actionProps.pinned() ? 'pushpin-2-fill' : 'pushpin'}
            size={12}
            color={actionProps.pinned() ? p().foreground : p().mutedForeground}
          />
        </Button>
        <Button
          accessibilityLabel={t('sessions.sidebar.bulkActions.archive')}
          style={iconBtnStyle()}
          hoverStyle={{ backgroundColor: p().selection }}
          onPress={() => {
            actionProps.onAction?.();
            void archiveSession(actionProps.session(), false);
          }}
        >
          <Icon name="inbox-archive" size={12} color={p().mutedForeground} />
        </Button>
        <Button
          accessibilityLabel={t('sessions.sidebar.session.menu.label')}
          style={iconBtnStyle()}
          hoverStyle={{ backgroundColor: p().selection }}
          onPress={() => {
            actionProps.onAction?.();
            showSessionContextMenu(actionProps.session());
          }}
        >
          <Icon name="more-2" size={12} color={p().mutedForeground} />
        </Button>
      </View>
    );
  }

  function DesktopTaskCardRow(rowProps: { session: () => Session }) {
    const hovered = signal(false);
    const sessionId = computed(() => rowProps.session().id);
    effect(() => {
      sessionId();
      hovered.set(false);
    });
    const isActive = computed(() => activeSessionFlags.read(sessionId()));
    const isRenaming = computed(() => renamingSessionFlags.read(sessionId()));
    const busy = computed(() => busySessionFlags.read(sessionId()));
    const runStartedAt = computed(() => {
      const liveStart = runStartTimes.read(sessionId());
      const persistedStart = readSessionBusyChangedAt(rowProps.session());
      if (liveStart !== undefined && persistedStart !== undefined) {
        return Math.min(liveStart, persistedStart);
      }
      return persistedStart ?? liveStart;
    });
    const unread = computed(() => unreadSessionFlags.read(sessionId()));
    const pinned = computed(() => pinnedSessionFlags.read(sessionId()));
    const isTitleGenerating = createSessionTitleGeneratingSignal(rowProps.session);
    const slot = computed(() =>
      desktopModHintsVisible() ? desktopSessionSlotNumber(sessionId()) : null,
    );
    const project = computed(() => resolveProjectForSession(rowProps.session()));
    const projectLabel = computed(
      () =>
        project()?.name ||
        nameOf(rowProps.session().directory) ||
        t('sessions.sidebar.task.unassigned'),
    );
    const resolvedBranch = computed(() => {
      const explicit = readSessionBranch(rowProps.session());
      if (explicit) return explicit;
      const dir = rowProps.session().directory?.trim();
      return dir ? dirBranches.read(normalizePath(dir)) ?? '' : '';
    });
    const branchLabel = computed(() =>
      formatDesktopTaskBranchLabel(resolvedBranch(), rowProps.session().directory),
    );
    const shortPath = computed(() => formatShortPath(rowProps.session().directory));
    const footerMutedColor = () =>
      isActive()
        ? p().dark
          ? 'rgba(237, 237, 237, 0.58)'
          : 'rgba(33, 33, 33, 0.62)'
        : p().dark
          ? 'rgba(255, 255, 255, 0.46)'
          : 'rgba(33, 33, 33, 0.52)';

    return (
      <View
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onContextMenu={e => {
          hovered.set(false);
          showSessionContextMenu(rowProps.session(), e.pagePosition);
        }}
        style={{
          position: 'relative',
          width: '100%',
          minWidth: 0,
          height: 78,
          flexShrink: 0,
          overflow: 'hidden',
          marginVertical: 3,
          paddingHorizontal: 11,
          paddingVertical: 8,
          flexDirection: 'column',
          gap: 4,
          ...desktopGlassTaskCardStyle(isActive()),
          transitionProperty: 'background-color',
          transitionDuration: '120ms',
          transitionTimingFunction: 'ease-out',
        }}
        hoverStyle={{ backgroundColor: desktopGlassTaskCardHoverBg(isActive()) }}
      >
        {/* Line 1: [ProjectIcon 13px] project-name | [BusyRing + 运行 Xm] or relative time (zero-bounce opacity fade on hover) */}
        <View
          style={{
            height: 18,
            width: '100%',
            minWidth: 0,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <Button
            style={{
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
            }}
            onPress={() => desktopOpenSession(rowProps.session())}
          >
            <View style={{ flexShrink: 0 }}>
              <If
                when={project()}
                else={<Icon name="folder" size={13} color={p().mutedForeground} />}
              >
                {proj => (
                  <NativeProjectIcon
                    project={proj()}
                    active={isActive()}
                    size={13}
                    fallback={<Icon name="folder" size={13} color={p().mutedForeground} />}
                  />
                )}
              </If>
            </View>
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 12,
                color: isActive()
                  ? p().dark
                    ? 'rgba(237, 237, 237, 0.80)'
                    : 'rgba(33, 33, 33, 0.78)'
                  : p().mutedForeground,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {projectLabel()}
            </Text>
          </Button>

          <View
            style={{
              flexShrink: 0,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 4,
              opacity: hovered() || slot() !== null ? 0 : 1,
              transitionDuration: '0ms',
            }}
          >
            <If
              when={busy()}
              else={() => (
                <>
                  <If when={unread()}>
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: p().info,
                        flexShrink: 0,
                      }}
                    />
                  </If>
                  <If when={!!rowProps.session().updated}>
                    <Text
                      style={{
                        fontSize: 11,
                        color: p().mutedForeground,
                        fontVariant: ['tabular-nums'],
                      }}
                    >
                      {formatRelativeCompact(rowProps.session().updated)}
                    </Text>
                  </If>
                </>
              )}
            >
              <DesktopTaskRunElapsed
                startedAt={runStartedAt}
                active={() => !hovered() && slot() === null && desktopState.sidebarOpen()}
                color={() => p().info}
                highlightColor={() => p().foreground}
              />
            </If>
          </View>
        </View>

        {/* Line 2: Session title (or inline rename input) */}
        <If
          when={!isRenaming()}
          else={() => (
            <Input
              value={desktopState.renameDraft()}
              onChange={e => desktopState.renameDraft.set(e.value)}
              onSubmit={() => { void commitRename(rowProps.session()); }}
              onBlur={() => { void commitRename(rowProps.session()); }}
              captureKeys={['escape']}
              onKeyDown={e => {
                if (e.key === 'Escape') {
                  desktopState.renamingSessionId.set(null);
                  desktopState.renameDraft.set('');
                }
              }}
              autoFocus
              style={{
                width: '100%',
                height: 24,
                fontSize: 13,
                paddingHorizontal: 6,
                borderRadius: 5,
                borderWidth: 1,
                borderColor: p().primary,
                backgroundColor: p().background,
                color: p().foreground,
              }}
            />
          )}
        >
          <Button
            testID={`desktop-session-row-${sessionId()}`}
            style={{
              flex: 1,
              width: '100%',
              minWidth: 0,
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: 4,
            }}
            onPress={() => desktopOpenSession(rowProps.session())}
          >
            <NativeShimmerText
              active={isTitleGenerating()}
              text={rowProps.session().title || t('sessions.switcher.draftTitle')}
              shimmerBaseColor={p().mutedForeground}
              highlightColor={isActive() ? p().selectionForeground : p().foreground}
              style={{
                width: '100%',
                fontSize: 13.5,
                lineHeight: 20,
                fontWeight: isActive() ? '500' : '400',
                color: isActive() ? p().selectionForeground : p().sidebarInk,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            />

            {/* Line 3: [git-branch 11.5px] branch · folder OR [folder 11.5px] ~/short-path */}
            <View
              style={{
                height: 16,
                width: '100%',
                minWidth: 0,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <Icon
                name={branchLabel() ? 'git-branch' : 'folder'}
                size={11.5}
                color={footerMutedColor()}
              />
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: 11,
                  color: footerMutedColor(),
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              >
                {branchLabel() || shortPath()}
              </Text>
              <If when={pinned()}>
                <Icon name="pushpin-2-fill" size={10} color={footerMutedColor()} />
              </If>
            </View>
          </Button>
        </If>

        <If when={slot()}>
          {n => (
            <View
              testID={'desktop-session-slot-' + n()}
              style={{
                position: 'absolute',
                right: 10,
                top: 7,
                zIndex: 3,
                height: 18,
                paddingHorizontal: 5,
                pointerEvents: 'none',
                ...desktopGlassKbdStyle(),
              }}
            >
              <Text style={{ fontSize: 10.5, fontWeight: '600', color: p().foreground }}>
                {formatSlotBadge(n())}
              </Text>
            </View>
          )}
        </If>

        <DesktopSessionHoverActions
          session={rowProps.session}
          pinned={pinned}
          isActive={isActive}
          visible={() => hovered() && !isRenaming() && !desktopModHintsVisible()}
          top={7}
          height={22}
          onAction={() => hovered.set(false)}
        />
      </View>
    );
  }

  function DesktopSessionRow(rowProps: { session: () => Session; depth: () => number }) {
    const hovered = signal(false);
    const sessionId = computed(() => rowProps.session().id);
    effect(() => {
      sessionId();
      hovered.set(false);
    });
    const isActive = computed(() => activeSessionFlags.read(sessionId()));
    const isRenaming = computed(() => renamingSessionFlags.read(sessionId()));
    const busy = computed(() => busySessionFlags.read(sessionId()));
    const unread = computed(() => unreadSessionFlags.read(sessionId()));
    const pinned = computed(() => pinnedSessionFlags.read(sessionId()));
    const isTitleGenerating = createSessionTitleGeneratingSignal(rowProps.session);
    const slot = computed(() =>
      desktopModHintsVisible() ? desktopSessionSlotNumber(sessionId()) : null,
    );
    const branch = computed(() => readSessionBranch(rowProps.session()));
    const padLeft = () => {
      const depth = rowProps.depth();
      return depth === 0 ? 8 : depth === 1 ? 28 : 28 + (depth - 1) * 14;
    };

    return (
      <View
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onContextMenu={e => {
          hovered.set(false);
          showSessionContextMenu(rowProps.session(), e.pagePosition);
        }}
        style={{
          position: 'relative',
          width: '100%',
          minWidth: 0,
          height: branch() ? 46 : 32,
          flexShrink: 0,
          overflow: 'hidden',
          marginVertical: 1.5,
          paddingLeft: padLeft(),
          paddingRight: 8,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          ...desktopGlassTaskCardStyle(isActive(), 9),
        }}
        hoverStyle={{ backgroundColor: desktopGlassTaskCardHoverBg(isActive()) }}
      >
        <If
          when={!isRenaming()}
          else={() => (
            <Input
              value={desktopState.renameDraft()}
              onChange={e => desktopState.renameDraft.set(e.value)}
              onSubmit={() => { void commitRename(rowProps.session()); }}
              onBlur={() => { void commitRename(rowProps.session()); }}
              captureKeys={['escape']}
              onKeyDown={e => {
                if (e.key === 'Escape') {
                  desktopState.renamingSessionId.set(null);
                  desktopState.renameDraft.set('');
                }
              }}
              autoFocus
              style={{
                flex: 1,
                height: 24,
                fontSize: 13,
                paddingHorizontal: 6,
                borderRadius: 5,
                borderWidth: 1,
                borderColor: p().primary,
                backgroundColor: p().background,
                color: p().foreground,
              }}
            />
          )}
        >
          <Button
            testID={`desktop-session-row-${sessionId()}`}
            style={{
              flex: 1,
              height: '100%',
              minWidth: 0,
              overflow: 'hidden',
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
            }}
            onPress={() => desktopOpenSession(rowProps.session())}
          >
            <View style={{ flex: 1, minWidth: 0, flexDirection: 'column', justifyContent: 'center', gap: 2 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <If when={!busy() && unread()}>
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      backgroundColor: p().primary,
                      flexShrink: 0,
                    }}
                  />
                </If>
                <If when={!busy() && pinned()}>
                  <View style={{ flexShrink: 0 }}>
                    <Icon name="pushpin" size={12} color={p().mutedForeground} />
                  </View>
                </If>
                <NativeShimmerText
                  active={isTitleGenerating()}
                  text={rowProps.session().title || t('sessions.switcher.draftTitle')}
                  shimmerBaseColor={p().mutedForeground}
                  highlightColor={isActive() ? p().selectionForeground : p().foreground}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 13,
                    fontWeight: isActive() ? '500' : '400',
                    color: isActive() ? p().selectionForeground : p().sidebarInk,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                />
              </View>
              <If when={!!branch()}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, minWidth: 0 }}>
                  <Icon name="git-branch" size={11} color={p().mutedForeground} />
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 11,
                      color: p().mutedForeground,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {branch()}
                  </Text>
                </View>
              </If>
            </View>
            <View
              style={{
                flexShrink: 0,
                flexDirection: 'row',
                alignItems: 'center',
                opacity: hovered() || slot() !== null ? 0 : 1,
                transitionDuration: '0ms',
              }}
            >
              <If
                when={busy()}
                else={() => (
                  <If when={!!rowProps.session().updated}>
                    <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                      {formatRelativeCompact(rowProps.session().updated)}
                    </Text>
                  </If>
                )}
              >
                <DesktopBusyRing
                  size={14}
                  color={p().primary}
                  active={!hovered() && slot() === null && desktopState.sidebarOpen()}
                />
              </If>
            </View>
          </Button>
        </If>

        <If when={slot()}>
          {n => (
            <View
              style={{
                position: 'absolute',
                right: 8,
                top: 0,
                bottom: 0,
                zIndex: 3,
                justifyContent: 'center',
                pointerEvents: 'none',
              }}
            >
              <View
                testID={'desktop-session-slot-' + n()}
                style={{
                  height: 18,
                  paddingHorizontal: 5,
                  ...desktopGlassKbdStyle(),
                }}
              >
                <Text style={{ fontSize: 10.5, fontWeight: '600', color: p().foreground }}>
                  {formatSlotBadge(n())}
                </Text>
              </View>
            </View>
          )}
        </If>

        <DesktopSessionHoverActions
          session={rowProps.session}
          pinned={pinned}
          isActive={isActive}
          visible={() => hovered() && !isRenaming() && !desktopModHintsVisible()}
          onAction={() => hovered.set(false)}
        />
      </View>
    );
  }

  function DesktopProjectRowHeader(rowProps: { project: () => Project }) {
    const hovered = signal(false);
    const projectId = computed(() => rowProps.project().id);
    effect(() => {
      projectId();
      hovered.set(false);
    });
    const collapsed = computed(() => collapsedProjectFlags.read(projectId()));
    const isActiveProject = computed(() => activeProjectFlags.read(projectId()));
    return (
      <View
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onContextMenu={e => {
          hovered.set(false);
          showProjectContextMenu(rowProps.project(), e.pagePosition);
        }}
        style={{
          position: 'relative',
          width: '100%',
          minWidth: 0,
          height: 30,
          flexShrink: 0,
          overflow: 'hidden',
          marginTop: 2,
          flexDirection: 'row',
          alignItems: 'center',
          borderRadius: 8,
          paddingHorizontal: 6,
          gap: 6,
          backgroundColor: 'transparent',
        }}
        hoverStyle={{ backgroundColor: p().hover }}
      >
        <Button
          testID={`desktop-project-row-${projectId()}`}
          style={{
            flex: 1,
            height: '100%',
            minWidth: 0,
            overflow: 'hidden',
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
          }}
          onPress={() => {
            const id = projectId();
            desktopState.activeProjectId.set(id);
            toggleProjectCollapsed(id);
          }}
        >
          <View style={{ flexShrink: 0 }}>
            <Icon
              name={collapsed() ? 'arrow-right-s' : 'arrow-down-s'}
              size={14}
              color={p().mutedForeground}
            />
          </View>
          <View style={{ flexShrink: 0 }}>
            <NativeProjectIcon
              project={rowProps.project()}
              active={isActiveProject()}
              size={15}
              fallback={<Icon name="folder" size={14} color={p().mutedForeground} />}
            />
          </View>
          <Text
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 13,
              fontWeight: '500',
              color: p().sidebarInk,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          >
            {rowProps.project().name}
          </Text>
        </Button>
        <View
          style={{
            position: 'absolute',
            right: 4,
            top: 0,
            bottom: 0,
            zIndex: 2,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 2,
            paddingLeft: 14,
            backgroundImage: `linear-gradient(to right, transparent 0%, ${compositeOverSidebar(p().sidebar, p().hover)} 25%, ${compositeOverSidebar(p().sidebar, p().hover)} 100%)`,
            opacity: hovered() ? 1 : 0,
            pointerEvents: hovered() ? 'auto' : 'none',
            transitionDuration: '0ms',
          }}
        >
          <Button
            accessibilityLabel={t('sessions.sidebar.header.actions.newSession')}
            style={{
              width: 20,
              height: 20,
              borderRadius: 4,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: 'transparent',
              transitionDuration: '0ms',
            }}
            hoverStyle={{ backgroundColor: p().selection }}
            onPress={() => desktopOpenNewSession(rowProps.project(), rowProps.project().path)}
          >
            <Icon name="add" size={14} color={p().mutedForeground} />
          </Button>
          <Button
            accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')}
            style={{
              width: 20,
              height: 20,
              borderRadius: 4,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: 'transparent',
              transitionDuration: '0ms',
            }}
            hoverStyle={{ backgroundColor: p().selection }}
            onPress={() => {
              hovered.set(false);
              showProjectContextMenu(rowProps.project());
            }}
          >
            <Icon name="more-2" size={13} color={p().mutedForeground} />
          </Button>
        </View>
      </View>
    );
  }

  const navBtnStyle = (selected: boolean) => ({
    height: 32,
    paddingHorizontal: 8,
    borderRadius: 8,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: 8,
    backgroundColor: selected ? p().selection : 'transparent',
    ...DESKTOP_BTN_TRANSITION,
  });

  const footerBtnStyle = (active = false) => ({
    width: 28,
    height: 28,
    borderRadius: 6,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    backgroundColor: active ? p().selection : 'transparent',
    ...DESKTOP_BTN_TRANSITION,
  });

  return (
    <View
      testID="desktop-sidebar"
      style={{
        flex: 1,
        height: '100%',
        ...desktopSidebarSurfaceStyle(),
        borderRightWidth: 1,
        borderRightColor: p().divider,
        flexDirection: 'column',
      }}
    >
      <DesktopSidebarTopBar />

      <If when={desktopState.sidebarSearchOpen()}>
        <View style={{ paddingHorizontal: 12, paddingBottom: 6 }}>
          <View
            style={{
              height: 30,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: p().border,
              backgroundColor: p().background,
              flexDirection: 'row',
              alignItems: 'center',
              paddingHorizontal: 8,
              gap: 6,
            }}
          >
            <Icon name="search" size={14} color={p().mutedForeground} />
            <Input
              value={desktopState.sidebarSearchQuery()}
              onChange={e => desktopState.sidebarSearchQuery.set(e.value)}
              placeholder={t('sessions.sidebar.header.search.placeholder')}
              style={{ flex: 1, fontSize: 12, color: p().foreground }}
            />
            <Button
              accessibilityLabel={t('dialog.common.actions.close')}
              style={{
                width: 18,
                height: 18,
                borderRadius: 4,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              onPress={() => {
                desktopState.sidebarSearchQuery.set('');
                desktopState.sidebarSearchOpen.set(false);
              }}
            >
              <Icon name="close" size={12} color={p().mutedForeground} />
            </Button>
          </View>
        </View>
      </If>

      {/* Pinned primary navigation actions */}
      <View style={{ paddingHorizontal: 12, paddingVertical: 4, gap: 2, flexShrink: 0 }}>
        <Button
          testID="desktop-nav-new-session"
          style={navBtnStyle(false)}
          hoverStyle={{ backgroundColor: p().hover }}
          onPress={() => desktopOpenNewSession()}
        >
          <Icon name="chat-new" size={16} color={p().mutedForeground} />
          <Text style={{ fontSize: 13, color: p().sidebarInk, flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
            {t('sessions.sidebar.header.actions.newSession')}
          </Text>
        </Button>

        <Button
          testID="desktop-nav-schedules"
          style={navBtnStyle(desktopState.activeMainTab() === 'schedule')}
          hoverStyle={{ backgroundColor: p().hover }}
          activeStyle={{ backgroundColor: p().selection }}
          onPress={() => desktopOpenMainTab('schedule')}
        >
          <Icon
            name="time"
            size={16}
            color={desktopState.activeMainTab() === 'schedule' ? p().foreground : p().mutedForeground}
          />
          <Text style={{ fontSize: 13, color: p().sidebarInk, flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
            {t('sessions.sidebar.header.actions.scheduledTasks')}
          </Text>
        </Button>

        <If when={app.botsEnabled() || app.bots().length > 0}>
          <Button
            testID="desktop-nav-assistants"
            style={navBtnStyle(desktopState.activeMainTab() === 'assistant')}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={{ backgroundColor: p().selection }}
            onPress={() => desktopOpenMainTab('assistant')}
          >
            <If
              when={navAssistantContact()}
              else={() => (
                <Icon
                  name="robot-2"
                  size={16}
                  color={desktopState.activeMainTab() === 'assistant' ? p().foreground : p().mutedForeground}
                />
              )}
            >
              {bot => (
                <View
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: 4,
                    overflow: 'hidden',
                    flexShrink: 0,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <AssistantAvatar bot={bot()} size={16} active={desktopState.sidebarOpen()} />
                </View>
              )}
            </If>
            <Text style={{ fontSize: 13, color: p().sidebarInk, flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {t('assistants.title')}
            </Text>
            <If
              when={assistantUnreadCount() > 0}
              else={() => (
                <If when={anyAssistantWorking()}>
                  <View
                    accessibilityLabel={t('assistants.contact.working')}
                    style={{ flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}
                  >
                    <DesktopBusyRing size={13} color={p().primary} active={desktopState.sidebarOpen()} />
                  </View>
                </If>
              )}
            >
              <View
                style={{
                  minWidth: 16,
                  height: 16,
                  borderRadius: 8,
                  paddingHorizontal: 4,
                  backgroundColor: p().unreadBadge,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Text style={{ fontSize: 10, fontWeight: '600', color: '#FFFFFF' }}>
                  {assistantUnreadCount() > 99 ? '99+' : String(assistantUnreadCount())}
                </Text>
              </View>
            </If>
          </Button>
        </If>

        <Each of={desktopGuiPluginPages()} key={page => page.key}>
          {page => {
            const active = () =>
              desktopState.activeMainTab() === 'plugin' &&
              desktopState.activePluginPageKey() === page().key;
            return (
              <Button
                testID={'desktop-nav-plugin-' + page().key}
                style={navBtnStyle(active())}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={{ backgroundColor: p().selection }}
                onPress={() => desktopOpenPluginPage(page().key)}
              >
                <Icon
                  name={resolveDesktopPluginIcon(page().icon)}
                  size={16}
                  color={active() ? p().foreground : p().mutedForeground}
                />
                <Text
                  style={{
                    fontSize: 13,
                    color: p().sidebarInk,
                    flex: 1,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {page().title}
                </Text>
              </Button>
            );
          }}
        </Each>
      </View>

      {/* Section Header: Tasks | Projects pill switch */}
      <View
        style={{
          paddingHorizontal: 12,
          paddingTop: 8,
          paddingBottom: 6,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexShrink: 0,
        }}
      >
        <View
          style={{
            height: 28,
            borderRadius: 14,
            padding: 2,
            backgroundColor: p().dark ? 'rgba(255,255,255,0.07)' : 'rgba(33,33,33,0.07)',
            flexDirection: 'row',
            alignItems: 'center',
            gap: 2,
          }}
        >
          {(
            [
              ['tasks', 'list-check-2', t('sessions.sidebar.view.tasks')],
              ['projects', 'folder-3', t('mobile.tabs.projects')],
            ] as const
          ).map(([mode, icon, label]) => {
            const active = () => desktopState.sidebarView() === mode;
            return (
              <Button
                testID={`desktop-sidebar-view-${mode}`}
                style={{
                  height: 24,
                  paddingLeft: 7,
                  paddingRight: active() ? 10 : 7,
                  borderRadius: 12,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  backgroundColor: active()
                    ? p().dark
                      ? 'rgba(255, 255, 255, 0.14)'
                      : 'rgba(255, 255, 255, 0.86)'
                    : 'transparent',
                  ...(platform.os === 'android'
                    ? {}
                    : { boxShadow: active() && !p().dark ? '0 1px 2px rgba(0, 0, 0, 0.08)' : undefined }),
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{
                  backgroundColor: active()
                    ? p().dark
                      ? 'rgba(255, 255, 255, 0.16)'
                      : 'rgba(255, 255, 255, 0.92)'
                    : p().hover,
                }}
                onPress={() => {
                  desktopState.sidebarView.set(mode);
                  schedulePersistDesktopLayout();
                }}
              >
                <Icon
                  name={icon}
                  size={13}
                  color={active() ? p().foreground : p().mutedForeground}
                />
                <If when={active()}>
                  <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                    {label}
                  </Text>
                </If>
              </Button>
            );
          })}
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
          <If when={desktopState.sidebarView() === 'projects'}>
            <Button
              accessibilityLabel={t('sessions.sidebar.header.actions.sessionDisplayMode')}
              style={{
                width: 24,
                height: 24,
                borderRadius: 6,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              onPress={() => {
                if (isDesktopAvailable) {
                  void Menu.popup([
                    { label: t('sessions.sidebar.header.displayMode.collapseAll'), onSelect: collapseAllProjects },
                    { label: t('sessions.sidebar.header.displayMode.expandAll'), onSelect: expandAllProjects },
                  ]);
                } else if (desktopState.collapsedProjects().size > 0) {
                  expandAllProjects();
                } else {
                  collapseAllProjects();
                }
              }}
            >
              <Icon name="more-2" size={14} color={p().mutedForeground} />
            </Button>
          </If>
          <Button
            testID="desktop-sidebar-add-project"
            accessibilityLabel={t('sessions.sidebar.header.actions.addProject')}
            style={{
              width: 24,
              height: 24,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            onPress={() => desktopOpenAddProject()}
          >
            <Icon name="add" size={15} color={p().mutedForeground} />
          </Button>
        </View>
      </View>

      {/* Single flat virtualized <List> for the active sidebar view (projects OR tasks) */}
      <List
        testID="desktop-sidebar-list"
        style={{ flex: 1, width: '100%' }}
        contentStyle={{ paddingHorizontal: 10, paddingBottom: 16 }}
        estimatedItemSize={desktopState.sidebarView() === 'tasks' ? 84 : 34}
        each={sidebarItems()}
        keyExtractor={item => item.key}
      >
        {item => (
          <View style={{ width: '100%', minWidth: 0 }}>
            <If when={asSectionHeader(item())}>
              {row => (
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: '500',
                    color: p().mutedForeground,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                  }}
                >
                  {row().label}
                </Text>
              )}
            </If>
            <If when={asProjectHeader(item())}>
              {row => <DesktopProjectRowHeader project={() => row().project} />}
            </If>
            <If when={asProjectSession(item())}>
              {row => (
                <DesktopSessionRow
                  session={() => row().session}
                  depth={() => row().depth}
                />
              )}
            </If>
            <If when={asShowMore(item())}>
              {row => (
                <Button
                  testID={`desktop-project-show-more-${row().projectId}`}
                  style={{
                    width: '100%',
                    height: 28,
                    flexShrink: 0,
                    paddingLeft: 28,
                    paddingRight: 8,
                    borderRadius: 8,
                    flexDirection: 'row',
                    alignItems: 'center',
                  }}
                  hoverStyle={{ backgroundColor: p().hover }}
                  onPress={() => {
                    const pid = row().projectId;
                    const current = projectVisibleLimits()[pid] ?? 5;
                    projectVisibleLimits.set({
                      ...projectVisibleLimits(),
                      [pid]: current + 10,
                    });
                  }}
                >
                  <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                    {t('sessions.sidebar.group.showMore')}
                  </Text>
                </Button>
              )}
            </If>
            <If when={asTaskCard(item())}>
              {row => <DesktopTaskCardRow session={() => row().session} />}
            </If>
            <If when={item().kind === 'empty-projects'}>
              <If
                when={app.loading()}
                else={() => (
                  <View style={{ paddingVertical: 28, paddingHorizontal: 12, alignItems: 'center', gap: 10 }}>
                    <Text style={{ fontSize: 12, color: p().mutedForeground, textAlign: 'center' }}>
                      {t('mobile.sessions.empty.noProjectsTitle')}
                    </Text>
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
                      onPress={() => desktopOpenAddProject()}
                    >
                      <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                        {t('sessions.sidebar.header.actions.addProject')}
                      </Text>
                    </Button>
                  </View>
                )}
              >
                <View style={{ paddingVertical: 24, paddingHorizontal: 12, alignItems: 'center' }}>
                  <NativeShimmerText
                    active
                    text={t('common.loading')}
                    style={{ fontSize: 12, color: p().mutedForeground }}
                  />
                </View>
              </If>
            </If>
            <If when={item().kind === 'empty-tasks'}>
              <View style={{ paddingVertical: 28, paddingHorizontal: 12, alignItems: 'center', gap: 8 }}>
                <If
                  when={app.loading()}
                  else={() => (
                    <Text style={{ fontSize: 12, color: p().mutedForeground, textAlign: 'center' }}>
                      {t('sessions.sidebar.task.empty')}
                    </Text>
                  )}
                >
                  <NativeShimmerText
                    active
                    text={t('common.loading')}
                    style={{ fontSize: 12, color: p().mutedForeground }}
                  />
                </If>
              </View>
            </If>
          </View>
        )}
      </List>

      {/* Settled Tasks Shelf pinned outside main list directly above SidebarFooter */}
      <If when={desktopState.sidebarView() === 'tasks' && settledTaskSessions().length > 0}>
        <View
          testID="desktop-sidebar-settled-shelf"
          style={{
            flexShrink: 0,
            paddingHorizontal: 10,
            paddingBottom: 4,
            paddingTop: 4,
            borderTopWidth: 1,
            borderTopColor: p().divider,
          }}
        >
          <Button
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              paddingHorizontal: 8,
              paddingVertical: 6,
              borderRadius: 8,
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            onPress={() => {
              desktopConfigureDisclosureLayout(200);
              desktopState.settledShelfOpen.set(!desktopState.settledShelfOpen());
            }}
          >
            <View style={{ flexShrink: 0 }}>
              <Icon
                name={desktopState.settledShelfOpen() ? 'arrow-down-s' : 'arrow-right-s'}
                size={14}
                color={p().mutedForeground}
              />
            </View>
            <Icon name="archive" size={13} color={p().mutedForeground} />
            <Text style={{ fontSize: 12, color: p().mutedForeground, flex: 1 }}>
              {t('sessions.sidebar.task.shelf.settled')}
            </Text>
            <Text style={{ fontSize: 11, color: p().mutedForeground }}>
              {String(settledTaskSessions().length)}
            </Text>
          </Button>
          <If when={desktopState.settledShelfOpen()}>
            <List
              style={{
                height: Math.min(280, settledTaskSessions().length * 84),
                width: '100%',
              }}
              estimatedItemSize={84}
              each={settledTaskSessions()}
              keyExtractor={s => `settled:${s.id}`}
            >
              {session => <DesktopTaskCardRow session={session} />}
            </List>
          </If>
        </View>
      </If>

      {/* Bottom Footer matching Electron SidebarFooter (no top border, no extra refresh icon) */}
      <View
        testID="desktop-sidebar-footer"
        style={{
          flexShrink: 0,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'flex-start',
          paddingHorizontal: 10,
          paddingVertical: 8,
          gap: 4,
        }}
      >
        <Button
          testID="desktop-footer-settings"
          accessibilityLabel={t('sessions.sidebar.footer.actions.settings')}
          style={footerBtnStyle(desktopState.settingsOpen())}
          hoverStyle={{ backgroundColor: p().hover }}
          onPress={() => desktopOpenSettings()}
        >
          <Icon name="settings-3" size={16} color={p().mutedForeground} />
        </Button>
        <Button
          testID="desktop-footer-usage"
          accessibilityLabel={t('usageInsights.entry.tooltip')}
          style={footerBtnStyle(desktopState.activeMainTab() === 'usage')}
          hoverStyle={{ backgroundColor: p().hover }}
          onPress={() => desktopOpenMainTab('usage')}
        >
          <Icon
            name="bar-chart-2"
            size={16}
            color={desktopState.activeMainTab() === 'usage' ? p().foreground : p().mutedForeground}
          />
        </Button>
        <Button
          testID="desktop-footer-connections"
          accessibilityLabel={t('desktopHostSwitcher.title')}
          style={footerBtnStyle()}
          hoverStyle={{ backgroundColor: p().hover }}
          onPress={() => desktopOpenSettings({ page: 'instances' })}
        >
          <Icon name="server" size={16} color={p().mutedForeground} />
        </Button>
        <Button
          testID="desktop-footer-shortcuts"
          accessibilityLabel={t('sessions.sidebar.footer.actions.shortcuts')}
          style={footerBtnStyle(desktopState.shortcutsHelpOpen())}
          hoverStyle={{ backgroundColor: p().hover }}
          onPress={() => desktopOpenShortcutsHelp()}
        >
          <Icon name="question" size={16} color={p().mutedForeground} />
        </Button>
      </View>

      {/* Create Session Folder Modal (Liquid Glass) */}
      <DesktopModalOverlay
        testID="desktop-create-folder-dialog"
        open={() => newFolderTarget() !== null}
        onClose={() => {
          if (!newFolderBusy()) {
            newFolderTarget.set(null);
            newFolderName.set('');
          }
        }}
        zIndex={88}
        padding={24}
      >
        <View
          style={{
            ...desktopGlassModalStyle(20),
            width: 380,
            maxWidth: '90%',
            padding: 20,
            gap: 14,
          }}
        >
          <Text style={{ fontSize: 15, fontWeight: '600', color: p().foreground }}>
            {t('sessions.sidebar.folders.newFolderEllipsis')}
          </Text>
          <Input
            testID="desktop-create-folder-input"
            autoFocus
            value={newFolderName()}
            onChange={e => newFolderName.set(e.value)}
            onSubmit={() => { void submitCreateFolder(); }}
            placeholder={t('sessions.sidebar.folders.newFolderEllipsis')}
            style={{
              height: 36,
              paddingHorizontal: 10,
              borderRadius: 10,
              borderWidth: 0.5,
              borderColor: desktopGlassDividerColor(),
              backgroundColor: desktopGlassInsetFill(),
              color: p().foreground,
              fontSize: 13,
            }}
          />
          <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
            <Button
              style={{
                height: 32,
                paddingHorizontal: 14,
                borderRadius: 8,
                backgroundColor: 'transparent',
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => {
                newFolderTarget.set(null);
                newFolderName.set('');
              }}
            >
              <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                {t('sessions.sidebar.dialogs.cancel')}
              </Text>
            </Button>
            <Button
              testID="desktop-create-folder-confirm"
              disabled={newFolderBusy() || !newFolderName().trim()}
              style={{
                height: 32,
                paddingHorizontal: 14,
                borderRadius: 8,
                backgroundColor: p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: newFolderBusy() || !newFolderName().trim() ? 0.45 : 1,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => { void submitCreateFolder(); }}
            >
              <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                {t('desktopHostSwitcher.actions.add')}
              </Text>
            </Button>
          </View>
        </View>
      </DesktopModalOverlay>
    </View>
  );
}
