import { batch, cleanup, colorScheme, computed, effect, Image, lifecycle, List, Overlay, platform, reduceMotion, Scroll, signal, Text, untracked, View, type ListRef, type Point, type PressEvent, type Signal, type ViewRef, type ViewStyle } from 'nsh';
import { Button, Input, Popover, Tab, Tabs } from 'nsh/base';
import { isAvailable as isDesktopAvailable, Menu, type MenuItem } from 'nsh/desktop';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { orderProjectsById, sortProjectEntries } from '../ui/src/lib/projectOrder';
import { buildSessionWorkspaceMetadataPatch, getWorkspacePaths, readSessionWorkspaceId } from '../ui/src/lib/workspacePaths';
import {
  readSessionWorktreeMetadata,
  type SessionCheckout,
} from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { nativeAppearance } from './appearance';
import { nativeWebThemeForVariant } from './appearance-core';
import { createLazyComponent } from './lazy-component';

const LazySidebarAssistantAvatar = createLazyComponent<
  Parameters<typeof import('./assistants-avatar-live').AssistantAvatar>[0]
>(() => import('./assistants-avatar-live').then(m => m.AssistantAvatar));
import { showNativeConfirm } from './confirm-dialog';
import { Icon } from './Icon';
import { t } from './i18n';
import {
  createActive,
  createInterval,
  createKeySet,
  createRuntimeEvent,
  createScopeLane,
  createStore,
  createTimeout,
  type ScopeLane,
  type ScopeLaneController,
} from './kit';
import { id as randomId, list, messagesFrom, nameOf, projectsFrom, record, sessionActivityAt, text, unwrap, type Message, type Project, type ProjectSortOrder, type RemoteProjectDraftTarget, type Row, type Session } from './model';
import { resolveActiveProjectsAttention } from './desktop-host-pool';
import { readProjectsBlocking, type ProjectsBlockingSnapshot } from './projects-attention-blocking';
import { NativeProjectIcon } from './projects-icon';
import { configuredProjectIcon } from './projects-presentation';
import { resolveProjectAccentColor } from './settings-projects-core';
import type { RemoteProjectEntry, RemoteProjectSessionTarget } from './projects-remote-catalog';
import { bindRemoteRequest, native, query, sessionPath } from './runtime';
import { app, epoch, invalidateSessionHistoryCache, projectLayoutOrder, projectSortOrder, refresh, run, sessionIndexCheckouts, sessionIndexPins, sessionIndexSupportsTaskSettle, sessionWork } from './state';
import {
  desktopBumpSessionSync,
  desktopOpenAddProject,
  desktopOpenMainTab,
  desktopOpenNewSession,
  desktopOpenPluginPage,
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopOpenAddDevice,
  desktopOpenSettings,
  desktopOpenShortcutsHelp,
  desktopShowToast,
  desktopState,
  desktopToggleSessionPinned,
  schedulePersistDesktopLayout,
  useDesktopWindowState,
} from './desktop-state';
import {
  desktopGuiPluginPages,
  resolveDesktopPluginIcon,
} from './desktop-gui-plugins';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DesktopBusyRing,
  DesktopModalOverlay,
  DesktopSpinner,
  desktopConfigureDisclosureLayout,
  desktopFloatingPillHoverStyle,
  desktopGlassPillHoverStyle,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  DesktopShortcutKbd,
  desktopModHintsVisible,
  desktopSessionSlotNumber,
  desktopVisibleSessionSlots,
  subscribeDesktopShortcutCommand,
} from './desktop-shortcuts';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopGlassPillStyle,
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassPopoverStyle,
  desktopGlassSidebarStyle,
  desktopGlassTaskCardHoverBg,
  desktopGlassTaskCardStyle,
  desktopPalette,
} from './desktop-theme';
import { DesktopTasksAllDoneEmpty } from './desktop-illustrations';
import { DesktopSidebarTopBar } from './desktop-titlebar';
import { buildRemoteSessionChatTarget, DesktopSidebarRemoteSection } from './desktop-sidebar-remote';
import { NativeShimmerText } from './text-motion';
import { createSessionTitleGeneratingSignal as createTitleGeneratingSignal } from './session-title-generation';
import { createSessionListMotion, SessionListAnimatedRow } from './session-list-motion';
import {
  archiveDesktopSessions,
  openDesktopSessionAfterArchive,
  provideDesktopSidebarSessionOrder,
  collectDesktopSessionDescendants,
  deleteDesktopSessionsWithUndo,
  desktopPendingDeletedSessionIds,
  unarchiveDesktopSession,
} from './desktop-session-mutations';
import { projectChevronStyle } from './projects-collapsible';
import {
  buildSessionReorderMutation,
  EMPTY_SESSION_ORDER_SNAPSHOT,
  orderPinnedSessions,
  orderScopedSessions,
  orderTaskSessions,
  parseSessionOrderSnapshot,
  PINNED_SESSION_ORDER_SCOPE,
  TASK_SESSION_ORDER_SCOPE,
  type SessionOrderSnapshot,
} from './session-order';
import { createDesktopSidebarDrag } from './desktop-sidebar-drag';
import {
  resolveDesktopSidebarFocusPlan,
  resolveDesktopSidebarSessionReorderTarget,
  scrollDesktopSidebarListRowIntoView,
  type DesktopSidebarFocusScope,
} from './desktop-sidebar-focus';
import { cachedCatalogFor } from './desktop-model-catalog';
import { nativeUserCopyText } from './transcript-body-model';
import { resolveDesktopSessionHoverModel, type DesktopSessionHoverModel } from './desktop-session-hover-core';
import { createSessionHoverCardController, DesktopSessionHoverCard } from './desktop-session-hover';
import { createSettingsClientUpdate, hasClientUpdateOffer } from './settings-client-update';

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

const EMPTY_FOLDERS_PAYLOAD: DesktopFoldersPayload = { foldersMap: {}, collapsedFolderIds: [] };

function parseFoldersPayload(rawValue: unknown): DesktopFoldersPayload {
  const raw = record(rawValue);
  const foldersMap: Record<string, DesktopSessionFolder[]> = {};
  for (const [scopeDir, entries] of Object.entries(record(raw.foldersMap))) {
    if (!Array.isArray(entries)) continue;
    const parsed: DesktopSessionFolder[] = [];
    for (const item of entries) {
      const r = record(item);
      const fid = text(r.id);
      const fname = text(r.name);
      if (!fid || !fname) continue;
      parsed.push({
        id: fid,
        name: fname,
        sessionIds: Array.isArray(r.sessionIds) ? r.sessionIds.filter((v): v is string => typeof v === 'string') : [],
        parentId: typeof r.parentId === 'string' ? r.parentId : null,
        createdAt: typeof r.createdAt === 'number' ? r.createdAt : undefined,
      });
    }
    foldersMap[scopeDir] = parsed;
  }
  return {
    foldersMap,
    collapsedFolderIds: Array.isArray(raw.collapsedFolderIds)
      ? raw.collapsedFolderIds.filter((v): v is string => typeof v === 'string')
      : [],
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined,
  };
}

function buildDesktopExportFilename(sessionTitle?: string | null): string {
  const base = sessionTitle?.trim() || 'session';
  const safe = base
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${safe || 'session'}-${new Date().toISOString().split('T')[0]}.md`;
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
      const body = (msg.role === 'user' ? nativeUserCopyText(msg) : msg.text).trim();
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
      return `${details ? `**${role}**\n\n*${details}*` : `**${role}**`}\n\n${body}`;
    })
    .filter(Boolean);
  return header + blocks.join('\n\n---\n\n');
}

function createSessionTitleGeneratingSignal(session: () => Session) {
  return createTitleGeneratingSignal(() => session().metadata);
}

const normalizePath = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '') || '/';

function formatShortPath(directory: string): string {
  const norm = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  return norm ? norm.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~') : '/';
}

function formatRelativeCompact(updatedMs: number): string {
  if (!Number.isFinite(updatedMs) || updatedMs <= 0) return '';
  const diff = Math.max(0, Date.now() - updatedMs);
  const minute = 60_000, hour = 60 * minute, day = 24 * hour, week = 7 * day, month = 30 * day, year = 365 * day;
  if (diff < minute) return t('common.relative.justNow');
  if (diff < hour) return t('common.relative.minutesAgoCompact', { count: Math.max(1, Math.floor(diff / minute)) });
  if (diff < day) return t('common.relative.hoursAgoCompact', { count: Math.floor(diff / hour) });
  if (diff < week) return t('common.relative.daysAgoCompact', { count: Math.floor(diff / day) });
  if (diff < 5 * week) return t('common.relative.weeksAgoCompact', { count: Math.floor(diff / week) });
  if (diff < year) return t('common.relative.monthsAgoCompact', { count: Math.floor(diff / month) });
  return t('common.relative.yearsAgoCompact', { count: Math.floor(diff / year) });
}

function readSessionBranch(session: Session): string {
  const wt = readSessionWorktreeMetadata(session);
  const dir = session.directory?.trim();
  const wtMatchesDir =
    !!wt &&
    (!dir || !wt.path || normalizePath(dir) === normalizePath(wt.path));
  if (wtMatchesDir && wt.branch?.trim()) return wt.branch.trim();
  const meta = record(session.metadata);
  const direct = text(record(meta.yuri).branch).trim() || text(meta.branch).trim();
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

/** Formats Line 3 branch footer matching Electron (branch name only, never appending `· folder`). */
export function formatDesktopTaskBranchLabel(branch: string, projectLabel?: string): string {
  const trimmed = branch.trim().replace(/^refs\/heads\//, '').replace(/^heads\//, '').trim();
  if (!trimmed || trimmed === 'HEAD') return '';
  const label = projectLabel?.trim();
  if (label && trimmed === label) return '';
  return trimmed;
}

/** Applies Hub layout order and sort order matching Electron's Projects sidebar. */
export function orderDesktopProjects(
  projects: readonly Project[],
  layoutOrder?: readonly string[],
  sortOrder?: ProjectSortOrder,
): Project[] {
  const ordered = orderProjectsById([...projects], layoutOrder);
  if (!sortOrder || sortOrder === 'manual') return ordered;
  return sortProjectEntries(
    ordered.map(project => ({
      id: project.id,
      path: project.path,
      label: project.label || project.name,
      ...(project.addedAt !== undefined ? { addedAt: project.addedAt } : {}),
      ...(project.lastOpenedAt !== undefined ? { lastOpenedAt: project.lastOpenedAt } : {}),
      project,
    })),
    sortOrder,
  ).map(item => item.project);
}

/**
 * Formats the branch subtitle for a session row in the Projects sidebar, aligned with the
 * Tasks sidebar: linked worktrees render only the branch name (never appending `· <worktree>`
 * or falling back to the worktree directory name), while main repository checkouts stay
 * single-line.
 */
export function resolveDesktopProjectSessionWorktreeLabel(input: {
  session: Session;
  projectPath?: string | null;
  projectLabel?: string | null;
  indexedCheckout?: SessionCheckout;
  liveBranch?: string | null;
}): string {
  const { session, projectPath, projectLabel, indexedCheckout, liveBranch } = input;
  const formatBranch = (value?: string | null) => formatDesktopTaskBranchLabel(value ?? '', projectLabel ?? undefined);
  if (indexedCheckout) {
    return indexedCheckout.linked ? formatBranch(indexedCheckout.branch) : '';
  }
  const effectiveLiveBranch = formatBranch(liveBranch);
  const rawWt = readSessionWorktreeMetadata(session);
  const rawDirForWt = session.directory?.trim();
  const worktree =
    rawWt && (!rawDirForWt || !rawWt.path || normalizePath(rawDirForWt) === normalizePath(rawWt.path))
      ? rawWt
      : null;
  if (worktree) {
    return effectiveLiveBranch || formatBranch(worktree.branch ?? readSessionBranch(session));
  }
  const rawDir = session.directory?.trim();
  const rawRoot = projectPath?.trim();
  if (rawDir && rawRoot) {
    const dir = normalizePath(rawDir);
    const root = normalizePath(rawRoot);
    if (dir !== root) {
      return effectiveLiveBranch || formatBranch(readSessionBranch(session));
    }
  }
  return '';
}

export const DESKTOP_SESSION_DOUBLE_CLICK_MS = 400;
export const DESKTOP_SESSION_DOUBLE_CLICK_DISTANCE_PX = 8;

export type DesktopSessionPressInput = {
  sessionId: string;
  clickCount?: number;
  x?: number;
  y?: number;
  hasModifiers?: boolean;
  now?: number;
};

/**
 * Detects pointer double-clicks on sidebar session rows so double-clicking opens the
 * session in a floating Mini Chat window (matching Electron `SessionNodeItem`).
 * Prefers native OS `PressEvent.clickCount`, ignores keyboard / assistive activations
 * (`clickCount === 0`) and modified clicks, prevents cross-row misfires when a list
 * shifts between clicks, and provides a bounded time+distance fallback for runtimes
 * that always report `clickCount === 1`.
 */
export function createDesktopSessionDoubleClickDetector() {
  let lastClick: { sessionId: string; at: number; x: number; y: number } | null = null;

  return {
    record(input: DesktopSessionPressInput): boolean {
      const now = input.now ?? Date.now();
      const x = typeof input.x === 'number' && Number.isFinite(input.x) ? input.x : Number.NaN;
      const y = typeof input.y === 'number' && Number.isFinite(input.y) ? input.y : Number.NaN;
      const clickCount = input.clickCount ?? 1;

      if (input.hasModifiers || clickCount === 0) {
        lastClick = null;
        return false;
      }

      if (clickCount >= 2) {
        if (clickCount % 2 !== 0) {
          lastClick = { sessionId: input.sessionId, at: now, x, y };
          return false;
        }
        const shiftedFromOtherRow =
          lastClick !== null &&
          lastClick.sessionId !== input.sessionId &&
          now - lastClick.at >= 0 &&
          now - lastClick.at <= DESKTOP_SESSION_DOUBLE_CLICK_MS;
        if (shiftedFromOtherRow) {
          lastClick = { sessionId: input.sessionId, at: now, x, y };
          return false;
        }
        lastClick = null;
        return true;
      }

      if (
        lastClick !== null &&
        lastClick.sessionId === input.sessionId &&
        now - lastClick.at >= 0 &&
        now - lastClick.at <= DESKTOP_SESSION_DOUBLE_CLICK_MS
      ) {
        const bothFinite =
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          Number.isFinite(lastClick.x) &&
          Number.isFinite(lastClick.y);
        const withinDistance =
          !bothFinite || Math.hypot(x - lastClick.x, y - lastClick.y) <= DESKTOP_SESSION_DOUBLE_CLICK_DISTANCE_PX;
        if (withinDistance) {
          lastClick = null;
          return true;
        }
      }

      lastClick = { sessionId: input.sessionId, at: now, x, y };
      return false;
    },
    reset() {
      lastClick = null;
    },
  };
}

export const DESKTOP_DIR_BRANCH_MAX_CONCURRENCY = 2;

/**
 * Bounded, demand-driven queue for sidebar `/api/git/status?mode=light` branch probes.
 * Only mounted/visible rows hold demand; queued entries whose rows unmount before starting
 * are dropped; failures are recorded until an explicit reconnect (`retryFailures`) or host
 * reset (`reset`) so missing/deleted directories never trigger reactive retry storms.
 */
export function createDesktopDirBranchProbeQueue(options: {
  maxConcurrency?: number;
  probe: (directory: string) => Promise<string | null>;
  onResolved: (key: string, branch: string | null) => void;
  normalizeKey?: (directory: string) => string;
}) {
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? DESKTOP_DIR_BRANCH_MAX_CONCURRENCY);
  const normalizeKey = options.normalizeKey ?? ((value: string) => value.replace(/\\/g, '/').replace(/\/+$/, ''));
  const loaded = new Set<string>();
  const failed = new Set<string>();
  const inFlight = new Set<string>();
  const demand = new Map<string, { count: number; directory: string }>();
  const queued = new Map<string, string>();
  const order: string[] = [];
  let generation = 0;

  const enqueueIfNeeded = (key: string, directory: string) => {
    if (loaded.has(key) || failed.has(key) || inFlight.has(key) || queued.has(key)) return;
    queued.set(key, directory);
    order.push(key);
  };

  const pump = () => {
    while (inFlight.size < maxConcurrency && order.length > 0) {
      const key = order.shift()!;
      const directory = queued.get(key);
      queued.delete(key);
      if (!directory || loaded.has(key) || failed.has(key) || inFlight.has(key)) continue;
      if (!demand.has(key)) continue;
      const runGen = generation;
      inFlight.add(key);
      void options
        .probe(directory)
        .then(branch => {
          if (runGen !== generation) return;
          loaded.add(key);
          failed.delete(key);
          options.onResolved(key, branch);
        })
        .catch(() => {
          if (runGen !== generation) return;
          failed.add(key);
        })
        .finally(() => {
          if (runGen !== generation) return;
          inFlight.delete(key);
          pump();
        });
    }
  };

  return {
    acquire(directory: string): () => void {
      const trimmed = directory.trim();
      if (!trimmed) return () => {};
      const key = normalizeKey(trimmed);
      if (!key) return () => {};
      const existing = demand.get(key);
      if (existing) {
        existing.count += 1;
        existing.directory = trimmed;
      } else {
        demand.set(key, { count: 1, directory: trimmed });
      }
      enqueueIfNeeded(key, trimmed);
      pump();

      let released = false;
      return () => {
        if (released) return;
        released = true;
        const entry = demand.get(key);
        if (!entry) return;
        entry.count -= 1;
        if (entry.count > 0) return;
        demand.delete(key);
        if (queued.delete(key)) {
          const idx = order.indexOf(key);
          if (idx >= 0) order.splice(idx, 1);
        }
      };
    },
    hasLoaded: (key: string) => loaded.has(key),
    hasFailed: (key: string) => failed.has(key),
    inFlightCount: () => inFlight.size,
    queuedCount: () => queued.size,
    retryFailures() {
      if (failed.size === 0) return;
      failed.clear();
      for (const [key, entry] of demand) {
        enqueueIfNeeded(key, entry.directory);
      }
      pump();
    },
    reset() {
      generation++;
      loaded.clear();
      failed.clear();
      inFlight.clear();
      queued.clear();
      order.length = 0;
    },
  };
}

/** Partitions sessions into pinned / active / settled buckets matching Electron `taskView.ts`. */
export function partitionDesktopTaskSessions(input: {
  sessions: readonly Session[];
  pinnedSessionIds: ReadonlySet<string>;
  runningSessionIds: ReadonlySet<string>;
  pendingRequestSessionIds: ReadonlySet<string>;
}): { pinned: Session[]; active: Session[]; settled: Session[] } {
  const pinned: Session[] = [];
  const active: Session[] = [];
  const settled: Session[] = [];

  for (const session of input.sessions) {
    if (session.parentID) continue;
    if (session.archivedAt && session.archivedAt > 0) {
      settled.push(session);
      continue;
    }
    if (input.pinnedSessionIds.has(session.id)) {
      pinned.push(session);
      continue;
    }
    const isLive = input.runningSessionIds.has(session.id) || input.pendingRequestSessionIds.has(session.id);
    if (!isLive && session.settledAt && session.settledAt > 0) {
      settled.push(session);
    } else {
      active.push(session);
    }
  }

  const byActivityDesc = (a: Session, b: Session) => sessionActivityAt(b) - sessionActivityAt(a);
  pinned.sort(byActivityDesc);
  active.sort(
    (a, b) =>
      Number(input.pendingRequestSessionIds.has(b.id)) - Number(input.pendingRequestSessionIds.has(a.id)) ||
      byActivityDesc(a, b),
  );
  settled.sort(
    (a, b) => ((b.archivedAt ?? b.settledAt ?? 0) - (a.archivedAt ?? a.settledAt ?? 0)) || byActivityDesc(a, b),
  );
  return { pinned, active, settled };
}

/**
 * Selects the compact slice for an expanded project in the desktop sidebar tree
 * and appends any always-visible sessions (running, pending permission/question,
 * or currently active) sitting past the Show-more fold boundary — matching
 * Electron `selectVisibleById` (`sessionNavigationModel.ts`).
 */
export function selectVisibleProjectSessions<T extends { id: string }>(
  sessions: readonly T[],
  visibleLimit: number,
  alwaysVisibleIds: ReadonlySet<string>,
): T[] {
  const boundary = Math.min(sessions.length, Math.max(0, visibleLimit));
  const visible = sessions.slice(0, boundary);
  for (let i = boundary; i < sessions.length; i++) {
    const item = sessions[i];
    if (item && alwaysVisibleIds.has(item.id)) visible.push(item);
  }
  return visible;
}

/** Single slim settled row height (30px row + 2px vertical margin). */
const DESKTOP_SETTLED_ROW_STEP = 30;

/**
 * Computes the expanded Settled shelf list height, giving ~45% of sidebar height
 * (matching Electron's 40vh+ scrollable shelf) while reserving room for upper chrome.
 */
function computeDesktopSettledShelfHeight(sidebarHeight: number, itemCount: number): number {
  if (itemCount <= 0) return 0;
  const safeSidebarHeight = Number.isFinite(sidebarHeight) && sidebarHeight > 0 ? sidebarHeight : 800;
  const maxAllowed = Math.max(160, safeSidebarHeight - 280);
  const preferredCap = Math.min(maxAllowed, Math.max(240, Math.round(safeSidebarHeight * 0.45)));
  return Math.min(preferredCap, itemCount * DESKTOP_SETTLED_ROW_STEP + 4);
}

function desktopProjectIconColor(key: string | undefined): string {
  if (!key) return desktopPalette().mutedForeground;
  const colors = nativeWebThemeForVariant(nativeAppearance.current(), colorScheme())?.colors;
  return resolveProjectAccentColor(key, colors, desktopPalette());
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
    const next = new Map<string, T>(nextEntries);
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
      for (const k of [...values.keys()]) signals.get(k)?.set(undefined);
      values.clear();
    });
    signals.clear();
  }

  return { set, syncEntries, read, clear };
}

/** Thin sync wrapper over kit `createKeySet` preserving O(1) per-key signal subscriptions. */
function createSyncedKeySet() {
  const set = createKeySet<string>();
  const sync = (nextKeys: Iterable<string>) => {
    const next = new Set(nextKeys);
    batch(() => {
      for (const key of untracked(set.values)) if (!next.has(key)) set.delete(key);
      for (const key of next) if (!set.peekHas(key)) set.add(key);
    });
  };
  const syncSingle = (nextKey: string | null | undefined) => {
    const current = untracked(set.values);
    if (nextKey && current.length === 1 && current[0] === nextKey) return;
    if (!nextKey && current.length === 0) return;
    batch(() => {
      for (const key of current) if (key !== nextKey) set.delete(key);
      if (nextKey && !set.peekHas(nextKey)) set.add(nextKey);
    });
  };
  return { has: set.has, sync, syncSingle, clear: set.clear };
}

/** Connection-aware ScopeLane wrapper for persistent desktop shell surfaces that outlive host switches. */
function createDesktopHostLane(active: () => boolean = () => true): ScopeLaneController {
  const [st, setSt] = createStore<{ ctrl: ScopeLaneController | null }>({ ctrl: null });
  const retireListeners = new Set<(prev: ScopeLane | null) => void>();
  const laneListeners = new Set<(next: ScopeLane | null) => void>();
  const connKey = computed(() => {
    const c = app.connection();
    return c ? `${c.id}\0${c.url}\0${c.authorizationID ?? ''}` : '';
  });

  effect(() => {
    if (!connKey()) {
      setSt('ctrl', null);
      return;
    }
    const next = untracked(() => createScopeLane({ active, requireLifecycleActive: false }));
    const u1 = next.onRetire(prev => retireListeners.forEach(fn => fn(prev)));
    const u2 = next.onLane(l => laneListeners.forEach(fn => fn(l)));
    setSt('ctrl', next);
    cleanup(() => { u1(); u2(); });
  });
  cleanup(() => { retireListeners.clear(); laneListeners.clear(); });

  return {
    lane: () => st.ctrl()?.lane() ?? null,
    current: () => st.ctrl()?.current() ?? false,
    displayCurrent: () => st.ctrl()?.displayCurrent() ?? false,
    active: () => st.ctrl()?.active() ?? false,
    get identityKey() { return untracked(st.ctrl)?.identityKey ?? ''; },
    capture: () => {
      const ctrl = untracked(st.ctrl);
      if (!ctrl) throw new Error('page_operation_stale');
      return ctrl.capture();
    },
    onRetire: fn => { retireListeners.add(fn); return () => retireListeners.delete(fn); },
    onLane: fn => { laneListeners.add(fn); return () => laneListeners.delete(fn); },
  };
}

function createRowHover(key: () => string) {
  const [st, setSt] = createStore({ hovered: false });
  effect(() => {
    key();
    setSt('hovered', false);
  });
  return [st.hovered, (next: boolean) => setSt('hovered', next)] as const;
}

/**
 * Isolated per-row running timer (`◌ 运行 2m`) so live ticking updates only this row's
 * status text without re-rendering any sibling rows or the sidebar list.
 */
function DesktopTaskRunElapsed(props: {
  startedAt: () => number | undefined;
  active: () => boolean;
  color: () => string;
}) {
  const [st, setSt] = createStore({ now: Date.now() });
  const timer = createTimeout();
  const spinning = () => props.active() && lifecycle() !== 'background';

  effect(() => {
    timer.clear();
    const start = props.startedAt();
    const isRunning = spinning();
    if (start === undefined) return;
    const tick = () => {
      const current = Date.now();
      setSt('now', current);
      if (!isRunning) return;
      const elapsed = Math.max(0, current - start);
      const step = desktopRunElapsedRefreshMs(elapsed);
      const delay = step === 1_000 ? Math.max(100, 1_000 - (elapsed % 1_000)) : step;
      timer.schedule(tick, delay);
    };
    tick();
  });

  const label = computed(() => {
    const start = props.startedAt();
    if (start === undefined) return t('miniChat.status.busy');
    return t('sessions.sidebar.task.runningFor', {
      duration: formatDesktopRunElapsed(Math.max(0, st.now() - start)),
    });
  });

  return (
    <View
      testID="desktop-task-running-elapsed"
      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}
    >
      <DesktopBusyRing size={10} color={props.color()} active={spinning()} />
      <Text
        style={{
          fontSize: 10,
          fontWeight: '500',
          color: props.color(),
          fontVariant: ['tabular-nums'],
          flexShrink: 0,
        }}
      >
        {label()}
      </Text>
    </View>
  );
}

const EMPTY_SESSIONS: readonly Session[] = [];

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function sameSidebarListItem(a: SidebarListItem, b: SidebarListItem): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.key !== b.key) return false;
  switch (a.kind) {
    case 'section-header':
      return a.label === (b as typeof a).label;
    case 'project-header':
      return a.project === (b as typeof a).project && a.count === (b as typeof a).count;
    case 'project-session': {
      const other = b as typeof a;
      return a.session === other.session && a.depth === other.depth && a.dragScope === other.dragScope;
    }
    case 'show-more': {
      const other = b as typeof a;
      return a.projectId === other.projectId && a.remaining === other.remaining;
    }
    case 'task-card': {
      const other = b as typeof a;
      return a.session === other.session && a.dragScope === other.dragScope;
    }
    case 'empty-projects':
    case 'empty-tasks':
      return true;
  }
}

function estimateDesktopSidebarItemHeight(item: SidebarListItem): number {
  switch (item.kind) {
    case 'section-header':
      return 22;
    case 'project-header':
      return 32;
    case 'show-more':
      return 28;
    case 'task-card':
      return 58;
    case 'project-session':
      return readSessionBranch(item.session) ? 49 : 35;
    case 'empty-projects':
    case 'empty-tasks':
      return 96;
  }
}

type SidebarListItem =
  | { kind: 'section-header'; key: string; label: string }
  | { kind: 'project-header'; key: string; project: Project; count: number }
  | { kind: 'project-session'; key: string; session: Session; depth: number; dragScope: string }
  | { kind: 'show-more'; key: string; projectId: string; remaining: number }
  | { kind: 'task-card'; key: string; session: Session; dragScope: string }
  | { kind: 'empty-projects'; key: string }
  | { kind: 'empty-tasks'; key: string };

const asSectionHeader = (entry: SidebarListItem) => (entry.kind === 'section-header' ? entry : null);
const asProjectHeader = (entry: SidebarListItem) => (entry.kind === 'project-header' ? entry : null);
const asProjectSession = (entry: SidebarListItem) => (entry.kind === 'project-session' ? entry : null);
const asShowMore = (entry: SidebarListItem) => (entry.kind === 'show-more' ? entry : null);
const asTaskCard = (entry: SidebarListItem) => (entry.kind === 'task-card' ? entry : null);

const DESKTOP_HOVER_ACTION_BTN_SIZE = 20;
const DESKTOP_HOVER_ACTION_GAP = 2;
const DESKTOP_HOVER_ACTION_RIGHT_INSET = 4;
const DESKTOP_HOVER_ACTION_BREATHING_GAP = 4;
const DESKTOP_HOVER_ACTION_FADE_WIDTH = 20;
const DESKTOP_SLOT_BADGE_WIDTH_MACOS = 54;
const DESKTOP_SLOT_BADGE_WIDTH_DEFAULT = 66;

function desktopSupportsHoverActionMask(): boolean {
  return platform.os === 'macos' || platform.os === 'ios' || platform.os === 'web';
}

function buildDesktopRightOverlayMaskStyle(input: {
  active: boolean;
  overlayWidth: number;
  rightInset: number;
  rowPadRight: number;
  supportsMask: boolean;
}): ViewStyle {
  if (!input.active || input.overlayWidth <= 0) return {};
  const clipPx = Math.max(
    0,
    input.rightInset +
      input.overlayWidth +
      DESKTOP_HOVER_ACTION_BREATHING_GAP -
      input.rowPadRight,
  );
  if (clipPx <= 0) return {};
  if (!input.supportsMask) {
    return { paddingRight: clipPx };
  }
  const fadeStartPx = clipPx + DESKTOP_HOVER_ACTION_FADE_WIDTH;
  return {
    maskImage: `linear-gradient(to left, #00000000 0px, #00000000 ${clipPx}px, #000000ff ${fadeStartPx}px, #000000ff 100%)`,
    clipPath: `inset(0 ${clipPx}px 0 0)`,
  };
}

/**
 * Matches Electron's vibrancy-safe hover reveal (`sortableItems.tsx` / `SessionNodeItem.tsx`):
 * applies a GPU `CAGradientLayer` alpha feather (`to left` with exact `px` stops resolved
 * natively against the view's live bounds, so scrollbar width and nesting depth never drift)
 * paired with `clipPath: inset(...)` to prevent text overlap and hit-area intrusion while
 * keeping sidebar glass continuous; falls back to right padding where `maskImage` is
 * unsupported (Windows/GPUI).
 */
export function buildDesktopHoverActionMaskStyle(input: {
  active: boolean;
  actionCount: number;
  rowPadRight: number;
  supportsMask: boolean;
}): ViewStyle {
  if (!input.active || input.actionCount <= 0) return {};
  const actionsWidth =
    input.actionCount * DESKTOP_HOVER_ACTION_BTN_SIZE +
    Math.max(0, input.actionCount - 1) * DESKTOP_HOVER_ACTION_GAP;
  return buildDesktopRightOverlayMaskStyle({
    active: true,
    overlayWidth: actionsWidth,
    rightInset: DESKTOP_HOVER_ACTION_RIGHT_INSET,
    rowPadRight: input.rowPadRight,
    supportsMask: input.supportsMask,
  });
}

export function buildDesktopSlotBadgeMaskStyle(input: {
  active: boolean;
  badgeRight: number;
  rowPadRight: number;
  supportsMask: boolean;
  isMacOS?: boolean;
}): ViewStyle {
  if (!input.active) return {};
  const isMac = input.isMacOS ?? platform?.os === 'macos';
  return buildDesktopRightOverlayMaskStyle({
    active: true,
    overlayWidth: isMac ? DESKTOP_SLOT_BADGE_WIDTH_MACOS : DESKTOP_SLOT_BADGE_WIDTH_DEFAULT,
    rightInset: input.badgeRight,
    rowPadRight: input.rowPadRight,
    supportsMask: input.supportsMask,
  });
}

const DESKTOP_FOOTER_ICON_STROKE = 1.5;

export type DesktopConnectedDevice = {
  id: string;
  label: string;
  devicePlatform?: string;
};

export function parseDesktopConnectedDevices(raw: unknown): DesktopConnectedDevice[] {
  const data = record(raw);
  if (!Array.isArray(data.clients)) throw new Error('Invalid device list');
  const currentClientId = typeof data.currentClientId === 'string' ? data.currentClientId : null;
  const results: DesktopConnectedDevice[] = [];
  for (const entry of data.clients) {
    const client = record(entry);
    if (typeof client.connected !== 'boolean') throw new Error('Presence unavailable');
    if (client.revokedAt || !client.connected) continue;
    if (client.clientKind === 'desktop-local') continue;
    const id = text(client.id).trim();
    if (!id || (currentClientId && id === currentClientId)) continue;
    const label = text(client.label).trim() || text(client.deviceName).trim() || id;
    const devicePlatform = typeof client.devicePlatform === 'string' ? client.devicePlatform : undefined;
    results.push({ id, label, devicePlatform });
  }
  return results;
}

export function desktopConnectedDeviceIcon(devicePlatform?: string): 'device-ios' | 'device-android' | 'device-desktop' {
  const kind = devicePlatform?.toLowerCase();
  if (kind === 'ios') return 'device-ios';
  if (kind === 'android') return 'device-android';
  return 'device-desktop';
}

function desktopFooterButtonStyle(active: boolean) {
  const p = desktopPalette();
  return {
    width: 28,
    height: 28,
    borderRadius: 6,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    backgroundColor: active ? p.selection : 'transparent',
    ...desktopSpringTransition(),
  };
}

function desktopFooterIconColor(highlighted: boolean) {
  const p = desktopPalette();
  return highlighted ? p.foreground : desktopColorWithAlpha(p.foreground, 0.55);
}

function DesktopFooterIconButton(props: {
  testID: string;
  label: () => string;
  icon: MenuIconName;
  size?: number;
  active: () => boolean;
  onPress: () => void;
}) {
  const p = () => desktopPalette();
  const [st, setSt] = createStore({ hovered: false });
  return (
    <Button
      testID={props.testID}
      tooltip={props.label()}
      accessibilityLabel={props.label()}
      onMouseEnter={() => setSt('hovered', true)}
      onMouseLeave={() => setSt('hovered', false)}
      style={desktopFooterButtonStyle(props.active())}
      hoverStyle={desktopIconSpringHoverStyle(props.active() ? p().selection : p().hover)}
      activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
      onPress={props.onPress}
    >
      <Icon
        name={props.icon}
        size={props.size ?? 16}
        strokeWidth={DESKTOP_FOOTER_ICON_STROKE}
        color={desktopFooterIconColor(props.active() || st.hovered())}
      />
    </Button>
  );
}

function DesktopDeviceConnectionsButton() {
  const p = () => desktopPalette();
  const [st, setSt] = createStore<{
    open: boolean;
    hovered: boolean;
    loading: boolean;
    error: boolean;
    loaded: boolean;
    devices: DesktopConnectedDevice[];
  }>({
    open: false,
    hovered: false,
    loading: false,
    error: false,
    loaded: false,
    devices: [],
  });

  const hostLane = createDesktopHostLane(() => st.open());
  let flightId = 0;

  const stopRetire = hostLane.onRetire(() => {
    flightId++;
    setSt({ devices: [], loading: false, error: false, loaded: false });
  });
  cleanup(() => {
    flightId++;
    stopRetire();
  });

  async function refreshDevices(initial: boolean) {
    const lane = hostLane.lane();
    if (!lane) return;
    const myFlight = ++flightId;
    if (initial) setSt({ loading: !st.loaded(), error: false });
    try {
      const raw = await lane.request('/api/client-auth/clients');
      if (flightId !== myFlight || !lane.current()) return;
      const devices = parseDesktopConnectedDevices(raw);
      setSt({ devices, loading: false, error: false, loaded: true });
    } catch {
      if (flightId !== myFlight || !lane.current()) return;
      setSt({ loading: false, error: true });
    }
  }

  effect(() => {
    const isOpen = st.open();
    const lane = hostLane.lane();
    if (!isOpen || !lane) {
      flightId++;
      if (!isOpen) setSt('loading', false);
      return;
    }
    void refreshDevices(true);
  });

  createInterval(
    () => {
      if (st.open() && lifecycle() === 'active') void refreshDevices(false);
    },
    () => (st.open() ? 5000 : false),
  );

  function openAddDevice() {
    setSt('open', false);
    desktopOpenAddDevice();
  }

  return (
    <Popover
      open={st.open()}
      placement="top"
      align="start"
      offset={10}
      margin={8}
      closeOnEscape
      closeOnPressOutside
      onOpenChange={e => setSt('open', e.open)}
      popupStyle={{
        ...desktopGlassPopoverStyle(16),
        width: 288,
        maxWidth: '90%',
        overflow: 'hidden',
        ...DESKTOP_GLASS_POPOVER_TRANSITION,
      }}
      popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
      popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
      trigger={
        <View
          testID="desktop-footer-connections"
          role="button"
          focusable
          tooltip={t('settings.remoteInstances.quick.title')}
          accessibilityLabel={t('settings.remoteInstances.quick.title')}
          onMouseEnter={() => setSt('hovered', true)}
          onMouseLeave={() => setSt('hovered', false)}
          style={desktopFooterButtonStyle(st.open())}
          hoverStyle={desktopIconSpringHoverStyle(st.open() ? p().selection : p().hover)}
          activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
        >
          <Icon
            name="devices-connected"
            size={18}
            strokeWidth={DESKTOP_FOOTER_ICON_STROKE}
            color={desktopFooterIconColor(st.open() || st.hovered())}
          />
        </View>
      }
    >
      <View testID="desktop-device-connections-popover">
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingTop: 14, paddingBottom: 8 }}>
          <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
            {t('settings.remoteInstances.quick.title')}
          </Text>
          <If when={st.devices().length > 0}>
            <Text style={{ fontSize: 11, color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
              {String(st.devices().length)}
            </Text>
          </If>
        </View>

        <Scroll style={{ maxHeight: 256 }}>
          <View style={{ paddingHorizontal: 12, paddingBottom: 8, gap: 4 }}>
            <If when={st.loading() && !st.loaded()}>
              <Text style={{ paddingHorizontal: 8, paddingVertical: 12, fontSize: 12, color: p().mutedForeground }}>
                {t('common.loading')}
              </Text>
            </If>
            <If when={st.error()}>
              <Text style={{ paddingHorizontal: 8, paddingVertical: 12, fontSize: 12, color: p().mutedForeground }}>
                {t('settings.remoteInstances.quick.error')}
              </Text>
            </If>
            <If when={!st.error() && st.loaded() && st.devices().length === 0}>
              <View style={{ alignItems: 'center', paddingHorizontal: 16, paddingTop: 20, paddingBottom: 16 }}>
                <View style={{ marginBottom: 14 }}>
                  <Icon
                    name="devices-connected"
                    size={56}
                    strokeWidth={1.3}
                    color={desktopColorWithAlpha(p().mutedForeground, 0.45)}
                  />
                </View>
                <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground, textAlign: 'center' }}>
                  {t('settings.remoteInstances.clientAuth.state.empty')}
                </Text>
                <Text style={{ marginTop: 6, fontSize: 12, lineHeight: 18, color: p().mutedForeground, textAlign: 'center' }}>
                  {t('settings.remoteInstances.quick.emptyHint')}
                </Text>
              </View>
            </If>
            <If when={!st.error() && st.devices().length > 0}>
              <Each of={st.devices()} key={device => device.id}>
                {device => (
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 12,
                      borderRadius: 12,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                    }}
                  >
                    <View style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                      <Icon
                        name={desktopConnectedDeviceIcon(device().devicePlatform)}
                        size={20}
                        strokeWidth={DESKTOP_FOOTER_ICON_STROKE}
                        color={p().mutedForeground}
                      />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground, numberOfLines: 1 }}>
                        {device().label}
                      </Text>
                      <Text style={{ marginTop: 2, fontSize: 11, color: p().success, numberOfLines: 1 }}>
                        {t('desktopHostSwitcher.status.connected')}
                      </Text>
                    </View>
                  </View>
                )}
              </Each>
            </If>
          </View>
        </Scroll>

        <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor(), marginHorizontal: 12 }} />
        <View style={{ flexDirection: 'row', justifyContent: 'center', paddingHorizontal: 12, paddingTop: 10, paddingBottom: 12 }}>
          <Button
            testID="desktop-device-connections-add"
            style={desktopButtonStyle('secondary', 'sm')}
            hoverStyle={desktopButtonHoverStyle('secondary')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={openAddDevice}
          >
            <Icon name="add" size={14} strokeWidth={DESKTOP_FOOTER_ICON_STROKE} color={p().foreground} />
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
              {t('settings.remoteInstances.clientAuth.actions.addDevice')}
            </Text>
          </Button>
        </View>
      </View>
    </Popover>
  );
}

const UPDATE_RING_SIZE = 16;
const UPDATE_RING_RADIUS = 6.25;
const UPDATE_RING_STROKE = 1.75;
const UPDATE_RING_CIRCUMFERENCE = 2 * Math.PI * UPDATE_RING_RADIUS;

export function desktopUpdateProgressRingSvgDataUri(percent: number, trackColor: string, arcColor: string): string {
  const c = UPDATE_RING_SIZE / 2;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const arc = clamped > 0
    ? `<circle cx="${c}" cy="${c}" r="${UPDATE_RING_RADIUS}" fill="none" stroke="${arcColor}" stroke-width="${UPDATE_RING_STROKE}" stroke-linecap="round" stroke-dasharray="${((UPDATE_RING_CIRCUMFERENCE * clamped) / 100).toFixed(2)} ${UPDATE_RING_CIRCUMFERENCE.toFixed(2)}"/>`
    : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${UPDATE_RING_SIZE}" height="${UPDATE_RING_SIZE}" viewBox="0 0 ${UPDATE_RING_SIZE} ${UPDATE_RING_SIZE}"><g transform="rotate(-90 ${c} ${c})"><circle cx="${c}" cy="${c}" r="${UPDATE_RING_RADIUS}" fill="none" stroke="${trackColor}" stroke-width="${UPDATE_RING_STROKE}"/>${arc}</g></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function DesktopSidebarUpdateButton() {
  const p = () => desktopPalette();
  const alive = createActive(() => true, false);
  const client = createSettingsClientUpdate(alive, () => {});
  const phase = () => client.phase();
  const progress = () => client.progress();
  const restarting = () => phase() === 'restarting';
  const ready = () => phase() === 'ready';
  const downloading = () => phase() === 'downloading';
  const failed = () => phase() === 'downloadFailed';
  const percent = () => {
    const value = progress();
    return typeof value === 'number' && Number.isFinite(value)
      ? Math.max(0, Math.min(100, Math.round(value)))
      : null;
  };
  const label = () => {
    if (downloading()) {
      const pct = percent();
      return pct !== null ? `${t('updateDialog.status.downloading')} ${pct}%` : t('updateDialog.status.downloading');
    }
    if (restarting()) return t('updateDialog.status.updating');
    if (ready()) return client.canRestart() ? t('sessions.sidebar.footer.actions.restartUpdate') : t('settings.nsh.about.clientUpdateReady');
    if (failed()) return t('updateDialog.error.updateFailed');
    return t('sessions.sidebar.footer.actions.update');
  };
  const handlePress = () => {
    if (restarting()) return;
    if (ready() && client.canRestart()) {
      void client.restart();
      return;
    }
    client.openSheet();
  };
  const ClientDialog = client.dialog;

  return (
    <>
      <Button
        testID="desktop-footer-update"
        disabled={restarting()}
        tooltip={label()}
        accessibilityLabel={label()}
        accessibilityValue={downloading() && percent() !== null ? { min: 0, max: 100, now: percent()! } : undefined}
        style={{
          ...desktopGlassPillStyle(999),
          width: 28,
          height: 28,
          alignItems: 'center',
          justifyContent: 'center',
          ...desktopSpringTransition(),
        }}
        hoverStyle={desktopFloatingPillHoverStyle()}
        activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
        disabledStyle={{ opacity: 0.72 }}
        onPress={handlePress}
      >
        <If when={downloading()}>
          <If
            when={percent() !== null}
            else={<DesktopSpinner size={15} color={p().foreground} />}
          >
            <Image
              testID="desktop-footer-update-progress"
              accessible={false}
              style={{ width: UPDATE_RING_SIZE, height: UPDATE_RING_SIZE }}
              src={desktopUpdateProgressRingSvgDataUri(
                percent() ?? 0,
                desktopColorWithAlpha(p().foreground, 0.22),
                p().foreground,
              )}
            />
          </If>
        </If>
        <If when={restarting()}>
          <DesktopSpinner name="restart" size={15} color={p().foreground} durationMs={1000} />
        </If>
        <If when={ready()}>
          <Icon
            name="restart"
            size={15}
            strokeWidth={DESKTOP_FOOTER_ICON_STROKE}
            color={p().foreground}
          />
        </If>
        <If when={!downloading() && !restarting() && !ready()}>
          <Icon
            name="download"
            size={15}
            strokeWidth={DESKTOP_FOOTER_ICON_STROKE}
            color={failed() ? p().error : p().foreground}
          />
        </If>
      </Button>
      <ClientDialog />
    </>
  );
}

function DesktopSidebarFooter() {
  return (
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
      <DesktopFooterIconButton
        testID="desktop-footer-settings"
        label={() => t('sessions.sidebar.footer.actions.settings')}
        icon="settings-3"
        active={() => desktopState.settingsOpen()}
        onPress={() => desktopOpenSettings()}
      />
      <DesktopFooterIconButton
        testID="desktop-footer-usage"
        label={() => t('usageInsights.entry.tooltip')}
        icon="bar-chart-2"
        active={() => desktopState.activeMainTab() === 'usage'}
        onPress={() => desktopOpenMainTab('usage')}
      />
      <DesktopDeviceConnectionsButton />
      <DesktopFooterIconButton
        testID="desktop-footer-shortcuts"
        label={() => t('sessions.sidebar.footer.actions.shortcuts')}
        icon="question"
        active={() => desktopState.shortcutsHelpOpen()}
        onPress={() => desktopOpenShortcutsHelp()}
      />
      <If when={hasClientUpdateOffer()}>
        <View style={{ marginLeft: 'auto', flexDirection: 'row', alignItems: 'center' }}>
          <DesktopSidebarUpdateButton />
        </View>
      </If>
    </View>
  );
}

export function DesktopSidebar(props: {
  onOpenFiles?: (directory: string) => void;
  onOpenChanges?: (directory: string) => void;
  onOpenMiniChat?: (session: Session) => void;
  onNewRemoteSession?: (draft: RemoteProjectDraftTarget) => void;
}) {
  const p = () => desktopPalette();
  const desktopWindow = useDesktopWindowState();
  const attentionStore = () => resolveActiveProjectsAttention();
  const alive = createActive(() => true, false);
  const hostLane = createDesktopHostLane(alive);
  const syncingSessionIds = createKeySet<string>();
  const syncingProjectIds = createKeySet<string>();

  const [sidebar, setSidebar] = createStore({
    projectVisibleLimits: {} as Record<string, number>,
    foldersPayload: EMPTY_FOLDERS_PAYLOAD as DesktopFoldersPayload,
    sessionOrder: EMPTY_SESSION_ORDER_SNAPSHOT as SessionOrderSnapshot,
    confirmedSessionOrder: EMPTY_SESSION_ORDER_SNAPSHOT as SessionOrderSnapshot,
    optimisticProjectOrder: null as readonly string[] | null,
    newFolderTarget: null as Session | null,
    newFolderName: '',
    newFolderBusy: false,
    canonicalRoots: new Map() as ReadonlyMap<string, string>,
    blockingByDirectory: {} as ProjectsBlockingSnapshot,
    sidebarHeight: 800,
    settledHeaderHovered: false,
  });

  let sessionOrderWriteSeq = 0;
  let sessionOrderWriteQueue: Promise<void> = Promise.resolve();
  let projectOrderWriteSeq = 0;
  let projectOrderWriteQueue: Promise<void> = Promise.resolve();

  const hoverActionMask = (active: boolean, actionCount: number, rowPadRight: number): ViewStyle => {
    if (!active) return {};
    return buildDesktopHoverActionMaskStyle({
      active: true,
      actionCount,
      rowPadRight,
      supportsMask: desktopSupportsHoverActionMask(),
    });
  };

  const sessionOverlayMask = (
    hoverActive: boolean,
    slotActive: boolean,
    actionCount: number,
    rowPadRight: number,
    badgeRight: number,
  ): ViewStyle => {
    if (hoverActive) return hoverActionMask(true, actionCount, rowPadRight);
    if (!slotActive) return {};
    return buildDesktopSlotBadgeMaskStyle({
      active: true,
      badgeRight,
      rowPadRight,
      supportsMask: desktopSupportsHoverActionMask(),
    });
  };

  // O(1) key-indexed row flags so switching sessions, busy status, unread, pin, rename, or collapse
  // notifies only the 1-2 affected cells instead of fanning out across every row.
  const activeSessionFlags = createSyncedKeySet();
  const busySessionFlags = createSyncedKeySet();
  const unreadSessionFlags = createSyncedKeySet();
  const pinnedSessionFlags = createSyncedKeySet();
  const renamingSessionFlags = createSyncedKeySet();
  const collapsedProjectFlags = createSyncedKeySet();
  const runStartTimes = createKeyValueMap<number>();
  const observedRunStarts = new Map<string, number>();
  const dirBranches = createKeyValueMap<string | null>();
  const dirBranchProbes = createDesktopDirBranchProbeQueue({
    maxConcurrency: DESKTOP_DIR_BRANCH_MAX_CONCURRENCY,
    normalizeKey: normalizePath,
    probe: async directory => {
      const lane = untracked(() => hostLane.lane());
      if (!lane?.current()) throw new Error('lane_unavailable');
      const raw = await lane.request(`/api/git/status?${query(directory)}&mode=light`);
      if (!lane.current()) throw new Error('lane_stale');
      const result = record(raw);
      return result.isGitRepository !== false ? text(result.current).trim() || null : null;
    },
    onResolved: (key, branch) => {
      dirBranches.set(key, branch);
    },
  });
  const sessionDoubleClick = createDesktopSessionDoubleClickDetector();
  let canonicalFetchKey = '';
  let canonicalFetchInFlight = false;
  let sidebarListNode: ListRef | null = null;
  const sidebarRowNodes = new Map<string, ViewRef>();
  const sidebarListReady = signal(0);
  let settledListNode: ListRef | null = null;
  const settledRowNodes = new Map<string, ViewRef>();
  const settledListReady = signal(0);
  let preferredFocusScope: { sessionId: string; scope: DesktopSidebarFocusScope; focusRevision: number } | null = null;
  let lastFocusView: 'projects' | 'tasks' | null = null;
  let focusViewCycle = 0;
  let expandedAncestorToken: string | null = null;
  let revealedFocusToken: string | null = null;
  let focusScrollSeq = 0;

  const connectionIdentity = computed(() => {
    const conn = app.connection();
    return conn ? `${conn.id}\0${conn.url}\0${conn.authorizationID ?? ''}` : '';
  });

  effect(() => {
    connectionIdentity();
    sessionDoubleClick.reset();
    observedRunStarts.clear();
    dirBranchProbes.reset();
    canonicalFetchKey = '';
    canonicalFetchInFlight = false;
    preferredFocusScope = null;
    expandedAncestorToken = null;
    revealedFocusToken = null;
    focusScrollSeq++;
    sessionOrderWriteSeq++;
    projectOrderWriteSeq++;
    untracked(() => {
      runStartTimes.clear();
      dirBranches.clear();
      setSidebar({
        canonicalRoots: new Map(),
        blockingByDirectory: {},
        sessionOrder: EMPTY_SESSION_ORDER_SNAPSHOT,
        confirmedSessionOrder: EMPTY_SESSION_ORDER_SNAPSHOT,
        optimisticProjectOrder: null,
      });
    });
  });

  const attentionScopeKey = computed(() => {
    app.runtimeScope();
    const id = app.connection()?.id;
    return id ? JSON.stringify([epoch(), id]) : null;
  });

  const hostScope = computed(() => {
    const conn = app.connection();
    return conn ? `${conn.id}:${conn.authorizationID ?? ''}` : '';
  });

  async function loadSessionFolders(lane: ScopeLane) {
    try {
      const raw = await lane.request('/api/session-folders');
      if (!lane.current()) return;
      setSidebar('foldersPayload', parseFoldersPayload(raw));
    } catch {
      // Folders API is optional on legacy hosts.
    }
  }

  async function loadSessionOrder(lane: ScopeLane) {
    const seqAtStart = sessionOrderWriteSeq;
    try {
      const raw = await lane.request('/api/session-folders/order');
      if (!lane.current()) return;
      const snap = parseSessionOrderSnapshot(raw);
      const currentConfirmed = untracked(sidebar.confirmedSessionOrder);
      if (snap.revision < currentConfirmed.revision) return;
      setSidebar('confirmedSessionOrder', snap);
      if (seqAtStart === sessionOrderWriteSeq) {
        const currentDisplayed = untracked(sidebar.sessionOrder);
        if (snap.revision >= currentDisplayed.revision) {
          setSidebar('sessionOrder', snap);
        }
      }
    } catch {
      // Session order API is optional on legacy hosts.
    }
  }

  effect(() => {
    const scopeKey = attentionScopeKey();
    const att = attentionStore();
    if (!scopeKey) {
      unreadSessionFlags.sync([]);
      setSidebar({
        blockingByDirectory: {},
        foldersPayload: EMPTY_FOLDERS_PAYLOAD,
        sessionOrder: EMPTY_SESSION_ORDER_SNAPSHOT,
        confirmedSessionOrder: EMPTY_SESSION_ORDER_SNAPSHOT,
        optimisticProjectOrder: null,
      });
      return;
    }
    const syncAttentionSnapshot = () => {
      const snap = att.snapshot(scopeKey);
      unreadSessionFlags.sync(Object.keys(snap.unseenBySession));
      setSidebar('blockingByDirectory', snap.blockingByDirectory);
    };
    syncAttentionSnapshot();
    const unobserve = att.observe(scopeKey, syncAttentionSnapshot);
    cleanup(unobserve);
  });

  effect(() => {
    const lane = hostLane.lane();
    const scopeKey = attentionScopeKey();
    if (!lane?.current() || !scopeKey) return;
    void loadSessionFolders(lane);
    void loadSessionOrder(lane);
  });

  createRuntimeEvent(
    {
      events: ['yuri:session-order-changed', 'reconnected'],
      active: () => alive() && !!hostLane.lane()?.current(),
    },
    events => {
      const lane = hostLane.lane();
      if (lane?.current()) void loadSessionOrder(lane);
      if (events.some(event => event.type === 'reconnected')) dirBranchProbes.retryFailures();
    },
  );

  let viewedAttention: { store: ReturnType<typeof resolveActiveProjectsAttention>; scopeKey: string } | null = null;
  effect(() => {
    const chat = desktopState.activeChat();
    const activeId = desktopState.activeMainTab() === 'chat' && chat?.kind === 'session' && !chat.remote ? chat.id : null;
    activeSessionFlags.syncSingle(activeId);
    const scopeKey = attentionScopeKey();
    const att = attentionStore();
    if (viewedAttention && (viewedAttention.store !== att || viewedAttention.scopeKey !== scopeKey)) {
      viewedAttention.store.setViewedSession(viewedAttention.scopeKey, null, desktopWindow.windowId);
      viewedAttention = null;
    }
    if (scopeKey) {
      viewedAttention = { store: att, scopeKey };
      const viewedId = lifecycle() === 'active' && desktopWindow.windowFocused() ? activeId : null;
      att.setViewedSession(scopeKey, viewedId, desktopWindow.windowId);
    }
  });
  cleanup(() => {
    if (viewedAttention) {
      viewedAttention.store.setViewedSession(viewedAttention.scopeKey, null, desktopWindow.windowId);
      viewedAttention = null;
    }
  });

  let prevRunningSet = new Set<string>();
  const runningSessionIds = computed(() => {
    const work = sessionWork();
    const set = new Set<string>();
    for (const id of work.executing) set.add(id);
    for (const id of work.running) set.add(id);
    if (set.size === prevRunningSet.size) {
      let same = true;
      for (const id of set) {
        if (!prevRunningSet.has(id)) {
          same = false;
          break;
        }
      }
      if (same) return prevRunningSet;
    }
    prevRunningSet = set;
    return set;
  });

  effect(() => {
    const work = sessionWork();
    const busySet = runningSessionIds();
    const now = Date.now();
    for (const id of [...observedRunStarts.keys()]) {
      if (!busySet.has(id)) observedRunStarts.delete(id);
    }
    const startEntries: Array<readonly [string, number]> = [];
    for (const id of busySet) {
      const observed = observedRunStarts.get(id) ?? now;
      observedRunStarts.set(id, observed);
      startEntries.push([id, work.executionStartedAt.get(id) ?? work.runStartedAt.get(id) ?? observed]);
    }
    busySessionFlags.sync(busySet);
    runStartTimes.syncEntries(startEntries);
  });

  let prevPinnedSet = new Set<string>();
  const allPinnedSessionIds = computed(() => {
    const merged = new Set<string>(desktopState.pinnedSessionIds());
    for (const id of sessionIndexPins()) merged.add(id);
    if (sameStringSet(merged, prevPinnedSet)) return prevPinnedSet;
    prevPinnedSet = merged;
    return merged;
  });

  effect(() => pinnedSessionFlags.sync(allPinnedSessionIds()));
  effect(() => renamingSessionFlags.syncSingle(desktopState.renamingSessionId()));
  effect(() => collapsedProjectFlags.sync(desktopState.collapsedProjects()));

  cleanup(() => {
    activeSessionFlags.clear();
    busySessionFlags.clear();
    unreadSessionFlags.clear();
    pinnedSessionFlags.clear();
    renamingSessionFlags.clear();
    collapsedProjectFlags.clear();
    syncingSessionIds.clear();
    syncingProjectIds.clear();
    runStartTimes.clear();
    observedRunStarts.clear();
    dirBranches.clear();
    dirBranchProbes.reset();
    desktopVisibleSessionSlots.set([]);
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

  // Sort once on app.sessions() change using activityUpdatedAt (matching Electron `sessionActivity.ts`).
  const allSortedSessions = computed(() => {
    const deleted = desktopPendingDeletedSessionIds();
    return app.sessions()
      .filter(session => !deleted.has(session.id))
      .sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a));
  });

  const sortedSessions = computed(() => {
    const q = searchQuery();
    const sessions = allSortedSessions();
    return q
      ? sessions.filter(s => s.title.toLowerCase().includes(q) || s.directory.toLowerCase().includes(q))
      : sessions;
  });

  let prevPendingRequestSet = new Set<string>();
  const pendingRequestSessionIds = computed(() => {
    const snap = sidebar.blockingByDirectory();
    let anyBlocking = false;
    for (const dirKey in snap) {
      const bucket = snap[dirKey];
      if (!bucket) continue;
      for (const sid in bucket.questions.bySession) {
        if ((bucket.questions.bySession[sid]?.length ?? 0) > 0) {
          anyBlocking = true;
          break;
        }
      }
      if (anyBlocking) break;
      for (const sid in bucket.permissions.bySession) {
        if ((bucket.permissions.bySession[sid]?.length ?? 0) > 0) {
          anyBlocking = true;
          break;
        }
      }
      if (anyBlocking) break;
    }
    if (!anyBlocking) {
      if (prevPendingRequestSet.size === 0) return prevPendingRequestSet;
      prevPendingRequestSet = new Set();
      return prevPendingRequestSet;
    }
    const set = new Set<string>();
    for (const session of sortedSessions()) {
      const blk = readProjectsBlocking(snap, session.directory, session.id);
      if (blk.hasPendingQuestion || blk.hasPendingPermission) set.add(session.id);
    }
    if (sameStringSet(set, prevPendingRequestSet)) return prevPendingRequestSet;
    prevPendingRequestSet = set;
    return set;
  });

  // Only running sessions that carry a persisted `settledAt` timestamp can change
  // task-bucket membership (`settled` -> `active`), so busy toggles on ordinary active
  // sessions never force a full task-list re-partition or sidebar list rebuild.
  let prevLiveSettledSet = new Set<string>();
  const liveSettledSessionIds = computed(() => {
    const running = runningSessionIds();
    const set = new Set<string>();
    if (running.size > 0) {
      for (const session of sortedSessions()) {
        if (session.settledAt && session.settledAt > 0 && running.has(session.id)) {
          set.add(session.id);
        }
      }
    }
    if (set.size === prevLiveSettledSet.size) {
      let same = true;
      for (const id of set) {
        if (!prevLiveSettledSet.has(id)) {
          same = false;
          break;
        }
      }
      if (same) return prevLiveSettledSet;
    }
    prevLiveSettledSet = set;
    return set;
  });

  const taskBuckets = computed(() =>
    partitionDesktopTaskSessions({
      sessions: sortedSessions(),
      pinnedSessionIds: allPinnedSessionIds(),
      runningSessionIds: liveSettledSessionIds(),
      pendingRequestSessionIds: pendingRequestSessionIds(),
    }),
  );

  const pinnedSessions = computed(() =>
    orderPinnedSessions(taskBuckets().pinned, sidebar.sessionOrder()),
  );
  const activeTaskSessions = computed(() =>
    orderTaskSessions(taskBuckets().active, sidebar.sessionOrder()),
  );
  const settledTaskSessions = computed(() => taskBuckets().settled);

  // Project ownership index shared with Electron & NSH mobile (`sessionOwnership.ts`):
  // resolves `metadata.yuri.workspaceId`, `metadata.yuri.worktree`, directory ancestry,
  // and OpenCode `/api/project` canonical repository roots for worktrees.
  const projectById = computed(() => new Map(app.projects().map(project => [project.id, project])));
  const projectRegistry = computed(() =>
    app.projects().map(project => ({ id: project.id, normalizedPath: project.path, paths: project.paths })),
  );
  let prevProjectTrees = new Map<string, Array<{ path: string }>>();
  let prevProjectTreesSig = '';
  const projectTrees = computed(() => {
    const reg = projectRegistry();
    const byRootId = new Map(reg.map(p => [normalizePath(p.normalizedPath), p.id]));
    const known = new Map<string, Array<{ path: string }>>(reg.map(p => [p.id, []]));
    const seenByProject = new Map<string, Set<string>>(reg.map(p => [p.id, new Set()]));
    for (const session of allSortedSessions()) {
      const wt = readSessionWorktreeMetadata(session);
      if (!wt || normalizePath(session.directory) !== normalizePath(wt.path)) continue;
      const pid = (wt.projectId && known.has(wt.projectId) ? wt.projectId : undefined) ?? byRootId.get(normalizePath(wt.projectDirectory));
      if (!pid) continue;
      const normWt = normalizePath(wt.path);
      const seen = seenByProject.get(pid);
      if (seen && !seen.has(normWt)) {
        seen.add(normWt);
        known.get(pid)?.push({ path: wt.path });
      }
    }
    const byRoot = new Map<string, Array<{ path: string }>>();
    let sig = '';
    for (const p of reg) {
      const entries = [...(byRoot.get(p.normalizedPath) ?? []), ...(known.get(p.id) ?? [])];
      byRoot.set(p.normalizedPath, entries);
      sig += `${p.normalizedPath}\0${entries.map(e => e.path).join('\x01')}\n`;
    }
    if (sig === prevProjectTreesSig && byRoot.size === prevProjectTrees.size) return prevProjectTrees;
    prevProjectTreesSig = sig;
    prevProjectTrees = byRoot;
    return byRoot;
  });

  const baseOwnership = computed(() =>
    createSessionOwnershipIndex(allSortedSessions(), projectRegistry(), projectTrees(), false),
  );
  const unresolvedOpenCodeProjectIdsKey = computed(() =>
    baseOwnership().unresolvedOpenCodeProjectIds.join('\n'),
  );

  effect(() => {
    const unresolvedKey = unresolvedOpenCodeProjectIdsKey();
    const lane = hostLane.lane();
    const connId = app.connection()?.id;
    if (!unresolvedKey || !connId || !lane?.current()) return;
    const roots = untracked(sidebar.canonicalRoots);
    if (!unresolvedKey.split('\n').some(id => id && !roots.has(id))) return;
    const fetchKey = `${connId}:${unresolvedKey}`;
    if (canonicalFetchInFlight || canonicalFetchKey === fetchKey) return;
    canonicalFetchKey = fetchKey;
    canonicalFetchInFlight = true;
    void lane
      .request('/api/project')
      .then(raw => {
        if (!lane.current()) return;
        const rows = unwrap(raw);
        if (!Array.isArray(rows)) return;
        const next = new Map<string, string>();
        for (const item of list(rows)) {
          const id = text(item.id).trim();
          const canonical = text(item.canonical).trim();
          if (id && canonical) next.set(id, normalizePath(canonical));
        }
        setSidebar('canonicalRoots', next);
      })
      .catch(() => {
        // Allow retry on later session updates if the host temporarily failed.
        canonicalFetchKey = '';
      })
      .finally(() => {
        canonicalFetchInFlight = false;
      });
  });

  const projectOwnership = computed(() => {
    const base = baseOwnership();
    const roots = sidebar.canonicalRoots();
    return base.unresolvedOpenCodeProjectIds.some(id => roots.has(id))
      ? createSessionOwnershipIndex(allSortedSessions(), projectRegistry(), projectTrees(), false, [], roots)
      : base;
  });

  const projectOrderScopeKey = (project: Project): string => normalizePath(project.path) || project.id;

  const projectGroups = computed(() => {
    const ownership = projectOwnership();
    const orderSnap = sidebar.sessionOrder();
    const q = searchQuery();
    const visibleIds = q ? new Set(sortedSessions().map(s => s.id)) : null;
    const effectiveLayoutOrder = sidebar.optimisticProjectOrder() ?? projectLayoutOrder();
    const result: Array<{ project: Project; sessions: Session[]; allSessions: Session[] }> = [];
    for (const project of orderDesktopProjects(app.projects(), effectiveLayoutOrder, projectSortOrder())) {
      const ownedUnordered = (ownership.sessionsByProject.get(project.id) ?? []).filter(
        s => !s.archivedAt || s.archivedAt <= 0,
      );
      const ownedAll = orderScopedSessions(ownedUnordered, projectOrderScopeKey(project), orderSnap);
      const owned = visibleIds ? ownedAll.filter(s => visibleIds.has(s.id)) : ownedAll;
      if (!q || owned.length > 0 || project.name.toLowerCase().includes(q)) {
        result.push({ project, sessions: owned, allSessions: ownedAll });
      }
    }
    return result;
  });

  const activeLocalSessionId = computed(() => {
    const chat = desktopState.activeChat();
    return chat?.kind === 'session' && !chat.remote ? chat.id : null;
  });

  let prevAlwaysVisibleSet = new Set<string>();
  const alwaysVisibleProjectSessionIds = computed(() => {
    const set = new Set<string>();
    for (const id of runningSessionIds()) set.add(id);
    for (const id of pendingRequestSessionIds()) set.add(id);
    const activeId = activeLocalSessionId();
    if (activeId) set.add(activeId);
    if (sameStringSet(set, prevAlwaysVisibleSet)) return prevAlwaysVisibleSet;
    prevAlwaysVisibleSet = set;
    return set;
  });

  let prevSidebarItems: SidebarListItem[] = [];
  let prevSidebarItemsByKey = new Map<string, SidebarListItem>();
  const sidebarItems = computed<SidebarListItem[]>(() => {
    const rawItems: SidebarListItem[] = [];
    if (desktopState.sidebarView() === 'projects') {
      const pinned = pinnedSessions();
      if (pinned.length > 0) {
        rawItems.push({ kind: 'section-header', key: 'hdr:pinned', label: t('directoryTree.section.pinned') });
        for (const s of pinned) {
          rawItems.push({
            kind: 'project-session',
            key: `pin:${s.id}`,
            session: s,
            depth: 0,
            dragScope: PINNED_SESSION_ORDER_SCOPE,
          });
        }
      }
      const groups = projectGroups();
      if (groups.length === 0) {
        rawItems.push({ kind: 'empty-projects', key: 'empty-projects' });
      } else {
        const collapsed = desktopState.collapsedProjects();
        const limits = sidebar.projectVisibleLimits();
        const q = searchQuery();
        const alwaysVisible = q ? null : alwaysVisibleProjectSessionIds();
        for (const { project, sessions } of groups) {
          rawItems.push({ kind: 'project-header', key: `proj:${project.id}`, project, count: sessions.length });
          if (!collapsed.has(project.id)) {
            const visible = q
              ? sessions
              : selectVisibleProjectSessions(sessions, limits[project.id] ?? 5, alwaysVisible!);
            const scopeId = `project:${project.id}`;
            for (const s of visible) {
              rawItems.push({ kind: 'project-session', key: `ses:${s.id}`, session: s, depth: 1, dragScope: scopeId });
            }
            const remaining = q ? 0 : sessions.length - visible.length;
            if (remaining > 0) rawItems.push({ kind: 'show-more', key: `more:${project.id}`, projectId: project.id, remaining });
          }
        }
      }
    } else {
      const pinned = pinnedSessions();
      const active = activeTaskSessions();
      if (pinned.length === 0 && active.length === 0) {
        rawItems.push({ kind: 'empty-tasks', key: 'empty-tasks' });
      } else {
        for (const s of pinned) {
          rawItems.push({
            kind: 'task-card',
            key: `pin:${s.id}`,
            session: s,
            dragScope: PINNED_SESSION_ORDER_SCOPE,
          });
        }
        for (const s of active) {
          rawItems.push({
            kind: 'task-card',
            key: `task:${s.id}`,
            session: s,
            dragScope: TASK_SESSION_ORDER_SCOPE,
          });
        }
      }
    }

    // Structural sharing: preserve unchanged SidebarListItem references so motion entries
    // and mounted `<List>` cells only re-evaluate rows whose payload actually changed.
    let allSame = rawItems.length === prevSidebarItems.length;
    const nextByKey = new Map<string, SidebarListItem>();
    for (let i = 0; i < rawItems.length; i++) {
      const candidate = rawItems[i]!;
      const prev = prevSidebarItemsByKey.get(candidate.key);
      const chosen = prev && sameSidebarListItem(prev, candidate) ? prev : candidate;
      rawItems[i] = chosen;
      nextByKey.set(chosen.key, chosen);
      if (allSame && prevSidebarItems[i] !== chosen) allSame = false;
    }
    if (allSame) return prevSidebarItems;
    prevSidebarItems = rawItems;
    prevSidebarItemsByKey = nextByKey;
    return rawItems;
  });

  function commitSessionOrder(
    scopeKey: string,
    allScopeSessions: readonly Session[],
    visibleIds: readonly string[],
    activeId: string,
    overId: string,
  ) {
    const mutation = buildSessionReorderMutation({
      snapshot: untracked(sidebar.sessionOrder),
      scopeKey,
      visibleIds,
      allScopeIds: allScopeSessions.map(s => s.id),
      activityById: Object.fromEntries(allScopeSessions.map(s => [s.id, sessionActivityAt(s)])),
      activeId,
      overId,
    });
    if (!mutation) return;

    const mySeq = ++sessionOrderWriteSeq;
    setSidebar('sessionOrder', mutation.optimistic);

    let lane: ScopeLane;
    try {
      lane = hostLane.capture();
    } catch {
      if (mySeq === sessionOrderWriteSeq) {
        setSidebar('sessionOrder', untracked(sidebar.confirmedSessionOrder));
      }
      return;
    }

    sessionOrderWriteQueue = sessionOrderWriteQueue
      .catch(() => {})
      .then(async () => {
        if (!lane.current()) return;
        try {
          const raw = await lane.request('/api/session-folders/order', 'POST', {
            scopeKey,
            order: mutation.order,
            activity: mutation.activity,
            onlyIfAbsent: false,
          });
          if (!lane.current()) return;
          const confirmed = parseSessionOrderSnapshot(raw);
          const prevConfirmed = untracked(sidebar.confirmedSessionOrder);
          if (confirmed.revision >= prevConfirmed.revision) {
            setSidebar('confirmedSessionOrder', confirmed);
          }
          if (mySeq === sessionOrderWriteSeq) {
            const currentDisplayed = untracked(sidebar.sessionOrder);
            if (confirmed.revision >= currentDisplayed.revision) {
              setSidebar('sessionOrder', confirmed);
            }
          }
        } catch {
          if (!lane.current()) return;
          if (mySeq === sessionOrderWriteSeq) {
            setSidebar('sessionOrder', untracked(sidebar.confirmedSessionOrder));
          }
          desktopShowToast(t('sessions.order.saveFailed'), 'error');
        }
      });
  }

  function commitProjectReorder(visibleProjectIds: readonly string[], activeProjectId: string, overProjectId: string) {
    if (activeProjectId === overProjectId) return;
    const nextIds = [...visibleProjectIds];
    const from = nextIds.indexOf(activeProjectId);
    const to = nextIds.indexOf(overProjectId);
    if (from < 0 || to < 0 || from === to) return;
    nextIds.splice(from, 1);
    nextIds.splice(to, 0, activeProjectId);

    const existingLayout = untracked(projectLayoutOrder) ?? [];
    const seen = new Set(nextIds);
    const nextOptimistic = [...nextIds, ...existingLayout.filter(id => !seen.has(id))];
    const mySeq = ++projectOrderWriteSeq;
    setSidebar('optimisticProjectOrder', nextOptimistic);

    let lane: ScopeLane;
    try {
      lane = hostLane.capture();
    } catch {
      if (mySeq === projectOrderWriteSeq) setSidebar('optimisticProjectOrder', null);
      return;
    }

    projectOrderWriteQueue = projectOrderWriteQueue
      .catch(() => {})
      .then(async () => {
        if (!lane.current()) return;
        try {
          const settings = record(unwrap(await lane.request('/api/config/settings')));
          if (!lane.current()) return;
          if (!Array.isArray(settings.projects)) throw new Error('Invalid project catalog');
          const rawProjects = list(settings.projects);
          const byId = new Map(rawProjects.map(entry => [text(entry.id), entry]));
          const orderedRaw: Row[] = [];
          const added = new Set<string>();
          for (const id of nextIds) {
            const entry = byId.get(id);
            if (entry && !added.has(id)) {
              added.add(id);
              orderedRaw.push(entry);
            }
          }
          for (const entry of rawProjects) {
            const id = text(entry.id);
            if (!added.has(id)) orderedRaw.push(entry);
          }

          const patch: Record<string, unknown> = { projects: orderedRaw };
          if (typeof settings.activeProjectId === 'string' && settings.activeProjectId) {
            patch.activeProjectId = settings.activeProjectId;
          }
          const rawLayout = record(settings.hubProjectLayout);
          if (typeof rawLayout.hubId === 'string' && rawLayout.hubId) {
            const prevOrder = Array.isArray(rawLayout.order)
              ? rawLayout.order.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
              : [];
            const nextLayoutOrder = [...prevOrder];
            const fromLayout = nextLayoutOrder.indexOf(activeProjectId);
            const toLayout = nextLayoutOrder.indexOf(overProjectId);
            if (fromLayout >= 0 && toLayout >= 0) {
              nextLayoutOrder.splice(fromLayout, 1);
              nextLayoutOrder.splice(toLayout, 0, activeProjectId);
            } else {
              const seenLayout = new Set(nextIds);
              nextLayoutOrder.splice(0, nextLayoutOrder.length, ...nextIds, ...prevOrder.filter(id => !seenLayout.has(id)));
            }
            patch.hubProjectLayout = {
              ...rawLayout,
              order: nextLayoutOrder,
            };
          }

          const res = record(unwrap(await lane.request('/api/config/settings', 'PUT', patch)));
          if (!lane.current()) return;
          if (Array.isArray(res.projects)) {
            app.projects.set(projectsFrom(res));
          }
          await refresh();
          if (lane.current() && mySeq === projectOrderWriteSeq) {
            setSidebar('optimisticProjectOrder', null);
          }
        } catch {
          if (!lane.current()) return;
          if (mySeq === projectOrderWriteSeq) {
            setSidebar('optimisticProjectOrder', null);
          }
          desktopShowToast(t('sessions.order.saveFailed'), 'error');
        }
      });
  }

  const sidebarDrag = createDesktopSidebarDrag({
    current: () => alive() && desktopState.sidebarOpen() && !desktopState.renamingSessionId(),
    generation: epoch,
    // Session drags already show the shifted order; project drags only show a drop line.
    onBeforeCommit: ({ computeShifts }) => {
      if (computeShifts) sidebarListMotion.suppressNext();
    },
    resolveScope(scopeKey) {
      const items = untracked(sidebarItems);
      if (scopeKey === PINNED_SESSION_ORDER_SCOPE) {
        const keys = items
          .filter(
            (item): item is Extract<SidebarListItem, { kind: 'project-session' | 'task-card' }> =>
              (item.kind === 'project-session' || item.kind === 'task-card') &&
              item.dragScope === PINNED_SESSION_ORDER_SCOPE,
          )
          .map(item => item.key);
        if (keys.length < 2) return null;
        return {
          ids: () =>
            untracked(sidebarItems)
              .filter(
                (item): item is Extract<SidebarListItem, { kind: 'project-session' | 'task-card' }> =>
                  (item.kind === 'project-session' || item.kind === 'task-card') &&
                  item.dragScope === PINNED_SESSION_ORDER_SCOPE,
              )
              .map(item => item.key),
          onCommit(activeKey, overKey, visibleKeys) {
            const strip = (k: string) => k.replace(/^pin:/, '');
            commitSessionOrder(
              PINNED_SESSION_ORDER_SCOPE,
              untracked(pinnedSessions),
              visibleKeys.map(strip),
              strip(activeKey),
              strip(overKey),
            );
          },
        };
      }

      if (scopeKey === TASK_SESSION_ORDER_SCOPE) {
        const readKeys = () =>
          untracked(sidebarItems)
            .filter(
              (item): item is Extract<SidebarListItem, { kind: 'task-card' }> =>
                item.kind === 'task-card' && item.dragScope === TASK_SESSION_ORDER_SCOPE,
            )
            .map(item => item.key);
        if (readKeys().length < 2) return null;
        return {
          ids: readKeys,
          onCommit(activeKey, overKey, visibleKeys) {
            const strip = (k: string) => k.replace(/^task:/, '');
            commitSessionOrder(
              TASK_SESSION_ORDER_SCOPE,
              untracked(activeTaskSessions),
              visibleKeys.map(strip),
              strip(activeKey),
              strip(overKey),
            );
          },
        };
      }

      if (scopeKey === '__projects__') {
        if ((untracked(projectSortOrder) && untracked(projectSortOrder) !== 'manual') || untracked(searchQuery)) {
          return null;
        }
        const readKeys = () =>
          untracked(sidebarItems)
            .filter((item): item is Extract<SidebarListItem, { kind: 'project-header' }> => item.kind === 'project-header')
            .map(item => item.key);
        if (readKeys().length < 2) return null;
        return {
          ids: readKeys,
          computeShifts: false,
          onCommit(activeKey, overKey, visibleKeys) {
            const strip = (k: string) => k.replace(/^proj:/, '');
            commitProjectReorder(visibleKeys.map(strip), strip(activeKey), strip(overKey));
          },
        };
      }

      if (scopeKey.startsWith('project:')) {
        const projectId = scopeKey.slice('project:'.length);
        const readKeys = () =>
          untracked(sidebarItems)
            .filter(
              (item): item is Extract<SidebarListItem, { kind: 'project-session' }> =>
                item.kind === 'project-session' && item.dragScope === scopeKey,
            )
            .map(item => item.key);
        if (readKeys().length < 2) return null;
        return {
          ids: readKeys,
          onCommit(activeKey, overKey, visibleKeys) {
            const group = untracked(projectGroups).find(g => g.project.id === projectId);
            if (!group) return;
            const strip = (k: string) => k.replace(/^ses:/, '');
            commitSessionOrder(
              projectOrderScopeKey(group.project),
              group.allSessions,
              visibleKeys.map(strip),
              strip(activeKey),
              strip(overKey),
            );
          },
        };
      }

      return null;
    },
  });

  effect(() => {
    sidebarItems();
    desktopState.sidebarView();
    desktopState.sidebarOpen();
    desktopState.renamingSessionId();
    searchQuery();
    epoch();
    untracked(() => {
      if (!desktopState.sidebarOpen() || desktopState.renamingSessionId()) {
        sidebarDrag.cancel();
      } else {
        sidebarDrag.reconcile();
      }
    });
  });

  cleanup(() => {
    sidebarDrag.dispose();
    focusScrollSeq++;
    sidebarRowNodes.clear();
    settledRowNodes.clear();
    sidebarListNode = null;
    settledListNode = null;
  });

  let settledScrollOffset = 0;

  const sidebarListMotion = createSessionListMotion<SidebarListItem>({
    items: sidebarItems,
    keyOf: item => item.key,
    resetKey: () => `${desktopState.sidebarView()}\0${hostLane.lane()?.scope?.hostID ?? ''}\0${hostLane.lane()?.scope?.lease ?? ''}\0${searchQuery()}`,
    disabled: () => !desktopState.sidebarOpen() || sidebarDrag.dragging(),
    rowStep: () => (desktopState.sidebarView() === 'tasks' ? 58 : 35),
    estimateHeight: estimateDesktopSidebarItemHeight,
    scrollOffset: () => sidebarDrag.scrollOffset(),
    exitMode: 'collapse',
    canAnimateItem: item => item.kind !== 'empty-projects' && item.kind !== 'empty-tasks',
    canExitItem: item => item.kind === 'project-session' || item.kind === 'task-card',
  });

  const settledListMotion = createSessionListMotion<Session>({
    items: () =>
      desktopState.sidebarView() === 'tasks' && desktopState.settledShelfOpen()
        ? settledTaskSessions()
        : EMPTY_SESSIONS,
    keyOf: s => `settled:${s.id}`,
    resetKey: () => `${desktopState.sidebarView()}\0${hostLane.lane()?.scope?.hostID ?? ''}\0${hostLane.lane()?.scope?.lease ?? ''}\0${desktopState.settledShelfOpen() ? '1' : '0'}`,
    disabled: () => !desktopState.sidebarOpen() || !desktopState.settledShelfOpen(),
    rowStep: DESKTOP_SETTLED_ROW_STEP,
    scrollOffset: () => settledScrollOffset,
    exitMode: 'collapse',
  });

  function moveFocusedSession(delta: -1 | 1) {
    if (!alive() || untracked(sidebarDrag.dragging) || untracked(desktopState.renamingSessionId)) return;
    const chat = untracked(desktopState.activeChat);
    if (!chat || chat.kind !== 'session' || chat.remote) return;
    const activeSessionId = chat.id;
    const view = untracked(desktopState.sidebarView);
    const focusRev = untracked(desktopState.sidebarFocusRevision);
    const preferredScope: DesktopSidebarFocusScope | null =
      preferredFocusScope &&
      preferredFocusScope.sessionId === activeSessionId &&
      preferredFocusScope.focusRevision === focusRev
        ? preferredFocusScope.scope
        : null;
    const items = untracked(sidebarItems).map(item =>
      item.kind === 'project-session' || item.kind === 'task-card'
        ? { kind: item.kind, key: item.key, sessionId: item.session.id, dragScope: item.dragScope }
        : { kind: item.kind, key: item.key },
    );
    const target = resolveDesktopSidebarSessionReorderTarget({
      view,
      activeSessionId,
      preferredScope,
      items,
      delta,
    });
    if (!target) return;

    if (target.scopeKind === 'pinned') {
      commitSessionOrder(
        PINNED_SESSION_ORDER_SCOPE,
        untracked(pinnedSessions),
        target.visibleIds,
        target.activeId,
        target.overId,
      );
    } else if (target.scopeKind === 'tasks') {
      commitSessionOrder(
        TASK_SESSION_ORDER_SCOPE,
        untracked(activeTaskSessions),
        target.visibleIds,
        target.activeId,
        target.overId,
      );
    } else {
      const group = untracked(projectGroups).find(g => g.project.id === target.projectId);
      if (!group) return;
      commitSessionOrder(
        projectOrderScopeKey(group.project),
        group.allSessions,
        target.visibleIds,
        target.activeId,
        target.overId,
      );
    }

    const list = sidebarListNode;
    if (list && untracked(desktopState.sidebarOpen)) {
      const mySeq = ++focusScrollSeq;
      void scrollDesktopSidebarListRowIntoView({
        list,
        key: target.rowKey,
        getRowNode: k => sidebarRowNodes.get(k) ?? null,
        resolveIndex: k =>
          untracked(sidebarListMotion.entries).findIndex(e => !e.exiting && e.key === k),
        animated: !untracked(reduceMotion),
        isCurrent: () =>
          alive() &&
          mySeq === focusScrollSeq &&
          untracked(desktopState.sidebarOpen) &&
          !untracked(sidebarDrag.dragging),
      });
    }
  }

  cleanup(
    subscribeDesktopShortcutCommand((cmd, targetWindowId) => {
      if (cmd !== 'move-session-up' && cmd !== 'move-session-down') return;
      if (targetWindowId && targetWindowId !== desktopWindow.windowId) return;
      moveFocusedSession(cmd === 'move-session-up' ? -1 : 1);
    }),
  );

  // Auto-reveal & scroll focused session or draft project into view on Cmd+E view switches
  // and external navigation (Command Palette, shortcuts, switcher), matching Electron sidebar.
  effect(() => {
    const view = desktopState.sidebarView();
    const open = desktopState.sidebarOpen();
    const activeTab = desktopState.activeMainTab();
    const chat = desktopState.activeChat();
    const draftOpen = desktopState.newSessionDraftOpen();
    const focusRev = desktopState.sidebarFocusRevision();
    const focusProjectId = desktopState.sidebarFocusProjectId();
    const q = searchQuery();
    const dragging = sidebarDrag.dragging();
    const entries = sidebarListMotion.entries();
    const settledOpen = view === 'tasks' ? desktopState.settledShelfOpen() : false;
    const settledEntries = settledOpen ? settledListMotion.entries() : [];
    const groups = view === 'projects' ? projectGroups() : [];
    sidebarListReady();
    if (settledOpen) settledListReady();

    if (lastFocusView !== null && lastFocusView !== view) {
      focusViewCycle++;
      if (view === 'tasks') expandedAncestorToken = null;
    }
    lastFocusView = view;

    if (!alive() || !open || activeTab !== 'chat' || q.length > 0 || dragging) return;

    const activeSessionId = chat?.kind === 'session' && !chat.remote ? chat.id : null;
    const draftProjectId = !activeSessionId && draftOpen ? focusProjectId : null;
    if (!activeSessionId && !draftProjectId) return;

    const targetIdentity = activeSessionId ?? `proj:${draftProjectId}`;
    const requestToken = `${view}:${focusViewCycle}:${focusRev}:${targetIdentity}`;
    if (revealedFocusToken === requestToken) return;

    const scope: DesktopSidebarFocusScope | null =
      activeSessionId &&
      preferredFocusScope &&
      preferredFocusScope.sessionId === activeSessionId &&
      preferredFocusScope.focusRevision === focusRev
        ? preferredFocusScope.scope
        : null;

    untracked(() => {
      const collapsed = desktopState.collapsedProjects();
      const limits = sidebar.projectVisibleLimits();
      const plan = resolveDesktopSidebarFocusPlan({
        view,
        activeSessionId,
        draftProjectId,
        preferredScope: scope,
        allowAncestorExpand: expandedAncestorToken !== requestToken,
        entries,
        settledShelfOpen: settledOpen,
        settledEntries,
        projectGroups: groups,
        collapsedProjects: collapsed,
        projectVisibleLimits: limits,
      });

      if (plan.kind === 'expand-project') {
        expandedAncestorToken = requestToken;
        sidebarListMotion.suppressNext();
        if (collapsed.has(plan.projectId)) {
          const next = new Set(collapsed);
          next.delete(plan.projectId);
          desktopState.collapsedProjects.set(next);
          schedulePersistDesktopLayout();
        }
        const currentLimit = limits[plan.projectId] ?? 5;
        if (currentLimit < plan.requiredVisibleCount) {
          setSidebar('projectVisibleLimits', {
            ...limits,
            [plan.projectId]: plan.requiredVisibleCount,
          });
        }
        return;
      }

      if (plan.kind === 'scroll-main') {
        const list = sidebarListNode;
        if (!list) return;
        revealedFocusToken = requestToken;
        expandedAncestorToken = requestToken;
        const mySeq = ++focusScrollSeq;
        void scrollDesktopSidebarListRowIntoView({
          list,
          key: plan.key,
          getRowNode: k => sidebarRowNodes.get(k) ?? null,
          resolveIndex: k =>
            untracked(sidebarListMotion.entries).findIndex(e => !e.exiting && e.key === k),
          animated: !untracked(reduceMotion),
          isCurrent: () =>
            alive() &&
            mySeq === focusScrollSeq &&
            untracked(desktopState.sidebarOpen) &&
            !untracked(sidebarDrag.dragging),
        });
        return;
      }

      if (plan.kind === 'scroll-settled') {
        const list = settledListNode;
        if (!list) return;
        revealedFocusToken = requestToken;
        const mySeq = ++focusScrollSeq;
        void scrollDesktopSidebarListRowIntoView({
          list,
          key: plan.key,
          getRowNode: k => settledRowNodes.get(k) ?? null,
          resolveIndex: k =>
            untracked(settledListMotion.entries).findIndex(e => !e.exiting && e.key === k),
          animated: !untracked(reduceMotion),
          isCurrent: () =>
            alive() &&
            mySeq === focusScrollSeq &&
            untracked(desktopState.sidebarOpen) &&
            untracked(desktopState.settledShelfOpen),
        });
      }
    });
  });

  provideDesktopSidebarSessionOrder(() => {
    const rows = new Map<string, Session>();
    for (const item of untracked(sidebarItems)) {
      if (item.kind === 'project-session' || item.kind === 'task-card') rows.set(item.session.id, item.session);
    }
    return [...rows.values()];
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
    if (prev.length === next.length && prev.every((s, idx) => s.id === next[idx]?.id)) return;
    desktopVisibleSessionSlots.set(next);
  });

  const formatSlotBadge = (slot: number) =>
    platform?.os === 'macos' ? `⌘ + ${slot}` : `Ctrl + ${slot}`;

  async function runOnLane(work: (lane: ScopeLane) => Promise<void>) {
    const lane = hostLane.lane();
    if (!lane?.current()) return;
    await run(() => work(lane));
  }

  async function commitRename(session: Session) {
    if (desktopState.renamingSessionId() !== session.id) return;
    const nextTitle = desktopState.renameDraft().trim();
    desktopState.renamingSessionId.set(null);
    if (!nextTitle || nextTitle === session.title) return;
    await runOnLane(async lane => {
      await lane.request(`/api/session/${encodeURIComponent(session.id)}?${query(session.directory)}`, 'PATCH', {
        title: nextTitle,
      });
      if (!lane.current()) return;
      app.sessions.set(app.sessions().map(s => (s.id === session.id ? { ...s, title: nextTitle } : s)));
      const cur = desktopState.activeChat();
      if (cur?.kind === 'session' && cur.id === session.id) {
        desktopState.activeChat.set({ ...cur, title: nextTitle });
      }
    });
  }

  function resolveProjectForSession(session: Session): Project | undefined {
    const byId = projectById();
    const owner = projectOwnership().bySessionId.get(session.id);
    if (owner) {
      const owned = byId.get(owner.projectId);
      if (owned) return owned;
    }
    if (session.projectID) {
      const direct = byId.get(session.projectID);
      if (direct) return direct;
    }
    let dir = normalizePath(session.directory);
    while (dir) {
      for (const project of app.projects()) {
        if (normalizePath(project.path) === dir || project.paths?.some(extra => normalizePath(extra) === dir)) {
          return project;
        }
      }
      const slash = dir.lastIndexOf('/');
      if (slash <= 0) break;
      dir = dir.slice(0, slash);
    }
    return undefined;
  }

  function resolveProjectLabelForSession(session: Session, project: Project | undefined): string {
    if (project?.name) return project.name;
    if (session.projectID) {
      const canonical = sidebar.canonicalRoots().get(session.projectID);
      if (canonical) return nameOf(canonical);
    }
    const wt = readSessionWorktreeMetadata(session);
    return wt?.projectDirectory ? nameOf(wt.projectDirectory) : t('sessions.sidebar.task.unassigned');
  }

  function resolveFolderScope(directory: string): { scopeKey: string; folders: DesktopSessionFolder[] } {
    const map = sidebar.foldersPayload().foldersMap;
    if (Object.hasOwn(map, directory)) return { scopeKey: directory, folders: map[directory] ?? [] };
    const norm = normalizePath(directory);
    for (const [key, folders] of Object.entries(map)) {
      if (normalizePath(key) === norm) return { scopeKey: key, folders };
    }
    return { scopeKey: directory, folders: [] };
  }

  async function saveSessionFolders(mutate: (current: DesktopFoldersPayload) => DesktopFoldersPayload) {
    await runOnLane(async lane => {
      const fresh = parseFoldersPayload(await lane.request('/api/session-folders'));
      if (!lane.current()) return;
      const payload: DesktopFoldersPayload = { ...mutate(fresh), updatedAt: Date.now() };
      await lane.request('/api/session-folders', 'POST', payload);
      if (lane.current()) setSidebar('foldersPayload', payload);
    });
  }

  async function assignSessionToFolder(session: Session, folderId: string | null) {
    await saveSessionFolders(current => {
      const map = { ...current.foldersMap };
      const existingKey =
        Object.keys(map).find(k => normalizePath(k) === normalizePath(session.directory)) ?? session.directory;
      map[existingKey] = (map[existingKey] ?? []).map(folder => {
        const cleaned = folder.sessionIds.filter(sid => sid !== session.id);
        return folder.id === folderId ? { ...folder, sessionIds: [...cleaned, session.id] } : { ...folder, sessionIds: cleaned };
      });
      return { ...current, foldersMap: map };
    });
  }

  async function submitCreateFolder() {
    const target = sidebar.newFolderTarget();
    const trimmed = sidebar.newFolderName().trim();
    if (!target || !trimmed || sidebar.newFolderBusy()) return;
    setSidebar('newFolderBusy', true);
    try {
      const createdId = `folder_${randomId()}`;
      await saveSessionFolders(current => {
        const map = { ...current.foldersMap };
        const existingKey =
          Object.keys(map).find(k => normalizePath(k) === normalizePath(target.directory)) ?? target.directory;
        const cleaned = (map[existingKey] ?? []).map(folder => ({
          ...folder,
          sessionIds: folder.sessionIds.filter(sid => sid !== target.id),
        }));
        map[existingKey] = [
          ...cleaned,
          { id: createdId, name: trimmed, sessionIds: [target.id], parentId: null, createdAt: Date.now() },
        ];
        return { ...current, foldersMap: map };
      });
      if (alive()) setSidebar({ newFolderTarget: null, newFolderName: '' });
    } finally {
      if (alive()) setSidebar('newFolderBusy', false);
    }
  }

  async function exportSessionMarkdown(session: Session) {
    if (!session.directory) {
      desktopShowToast(t('sessions.sidebar.session.export.nothingToExport'), 'error');
      return;
    }
    try {
      const lane = hostLane.capture();
      const raw = await lane.request(`${sessionPath(session.id, 'message')}?${query(session.directory)}&limit=500`);
      if (!lane.current()) return;
      const page = messagesFrom(raw, false, 500);
      if (page.messages.length === 0) {
        desktopShowToast(t('sessions.sidebar.session.export.nothingToExport'), 'error');
        return;
      }
      const res = await native<{ saved?: boolean; cancelled?: boolean; path?: string }>('desktop.saveFile', {
        filename: buildDesktopExportFilename(session.title),
        content: formatDesktopSessionMarkdown(page.messages, session.title),
      });
      if (res?.saved) desktopShowToast(t('sessions.sidebar.session.export.success'), 'success');
    } catch {
      desktopShowToast(t('common.unavailable'), 'error');
    }
  }

  async function syncSessionMessages(session: Session) {
    if (!session.directory || syncingSessionIds.peekHas(session.id)) return;
    syncingSessionIds.add(session.id);
    try {
      const lane = hostLane.capture();
      await invalidateSessionHistoryCache({ kind: 'session', id: session.id, directory: session.directory, title: session.title });
      await Promise.all([
        lane.request(`${sessionPath(session.id, 'message')}?${query(session.directory)}&limit=20&order=desc`),
        lane.request(`/api/session/${encodeURIComponent(session.id)}?${query(session.directory)}`).catch(() => undefined),
      ]);
      if (!lane.current()) return;
      desktopBumpSessionSync(session.id);
      void refresh();
      desktopShowToast(t('sessions.sidebar.session.menu.refreshTranscriptSuccess'), 'success');
    } catch {
      if (alive()) desktopShowToast(t('sessions.sidebar.session.menu.refreshTranscriptFailed'), 'error');
    } finally {
      syncingSessionIds.delete(session.id);
    }
  }

  async function archiveSession(session: Session) {
    const lane = hostLane.lane();
    if (!lane?.current()) return;
    // Electron cascades archive to subagents that are not archived yet.
    await archiveDesktopSessions(lane, [session, ...collectDesktopSessionDescendants(app.sessions(), session.id)]);
  }

  async function setTaskSessionSettled(session: Session, nextSettled: boolean) {
    const lane = hostLane.lane();
    if (!lane?.current()) return;
    if (!nextSettled && session.archivedAt && session.archivedAt > 0) {
      await unarchiveDesktopSession(lane, session);
      return;
    }
    if (!sessionIndexSupportsTaskSettle()) {
      if (nextSettled) await archiveSession(session);
      else await unarchiveDesktopSession(lane, session);
      return;
    }
    const applySettledAt = (settledAt: number | undefined) =>
      app.sessions.set(app.sessions().map(item => (item.id === session.id ? { ...item, settledAt } : item)));
    if (nextSettled) openDesktopSessionAfterArchive(new Set([session.id]));
    applySettledAt(nextSettled ? Date.now() : undefined);
    try {
      await lane.request(
        `/api/yuri/session-index/session/${encodeURIComponent(session.id)}/settle`,
        nextSettled ? 'POST' : 'DELETE',
      );
      if (!lane.current()) return;
      void refresh();
    } catch {
      if (!lane.current()) return;
      applySettledAt(session.settledAt);
      desktopShowToast(
        t(nextSettled ? 'sessions.sidebar.session.archive.error' : 'sessions.sidebar.session.unsettle.error'),
        'error',
      );
    }
  }

  async function deleteSession(session: Session) {
    const result = await showNativeConfirm({
      title: t('sessions.sidebar.dialogs.deleteSession.titleAction'),
      description: session.title || session.id,
      actions: [
        { id: 'delete', label: t('sessions.sidebar.bulkActions.delete'), role: 'destructive' },
        { id: 'cancel', label: t('sessions.sidebar.dialogs.cancel'), role: 'cancel' },
      ],
    });
    if (!alive() || result.action !== 'delete') return;
    const lane = hostLane.lane();
    if (!lane?.current()) return;
    deleteDesktopSessionsWithUndo(lane, [session, ...collectDesktopSessionDescendants(app.sessions(), session.id)]);
  }

  function handleSessionRowPress(
    session: Session,
    event: PressEvent,
    options?: { rowKey?: string; markViewed?: boolean; allowDoubleClick?: boolean },
  ) {
    if (options?.rowKey && sidebarDrag.consumeClick(options.rowKey)) {
      sessionDoubleClick.reset();
      return;
    }
    if (options?.markViewed !== false) {
      const scopeKey = attentionScopeKey();
      if (scopeKey) attentionStore().markSessionViewed(scopeKey, session.id);
    }
    const allowDoubleClick = options?.allowDoubleClick !== false;
    const isDoubleClick = allowDoubleClick
      ? sessionDoubleClick.record({
          sessionId: session.id,
          clickCount: event.clickCount,
          x: event.pagePosition.x,
          y: event.pagePosition.y,
          hasModifiers: Boolean(
            event.modifiers.platform ||
              event.modifiers.control ||
              event.modifiers.alt ||
              event.modifiers.shift,
          ),
        })
      : (sessionDoubleClick.reset(), false);
    if (isDoubleClick && props.onOpenMiniChat && session.directory) {
      props.onOpenMiniChat(session);
      return;
    }
    desktopOpenSession(session);
    if (options?.rowKey) {
      preferredFocusScope = {
        sessionId: session.id,
        scope: options.rowKey.startsWith('pin:') ? 'pinned' : 'project',
        focusRevision: untracked(desktopState.sidebarFocusRevision),
      };
    }
  }

  function showSessionContextMenu(
    session: Session,
    at?: Point,
    options?: { settled?: boolean; taskView?: boolean },
  ) {
    sessionDoubleClick.reset();
    if (!isDesktopAvailable) return;
    const isSettledRow = options?.settled === true;
    const isTaskView = options?.taskView === true || isSettledRow;
    const pinned = desktopState.pinnedSessionIds().has(session.id);
    const scopeKey = attentionScopeKey();
    const att = attentionStore();
    const unread = scopeKey ? (att.snapshot(scopeKey).unseenBySession[session.id] ?? 0) > 0 : false;
    const busy = sessionWork().executing.has(session.id) || sessionWork().running.has(session.id);
    const syncing = syncingSessionIds.peekHas(session.id);
    const { folders } = resolveFolderScope(session.directory);
    const currentFolder = folders.find(f => f.sessionIds.includes(session.id));

    const folderSubmenu: (MenuItem | null | undefined | false)[] = [
      ...(folders.length === 0
        ? [{ label: t('sessions.sidebar.folders.none'), disabled: true }]
        : folders.map(folder => ({
            label: folder.name,
            checked: currentFolder?.id === folder.id,
            onSelect: () => { void assignSessionToFolder(session, currentFolder?.id === folder.id ? null : folder.id); },
          }))),
      { type: 'separator' },
      {
        label: t('sessions.sidebar.folders.newFolderEllipsis'),
        icon: menuIcon('add'),
        onSelect: () => setSidebar({ newFolderName: '', newFolderTarget: session }),
      },
      currentFolder && {
        label: t('sessions.sidebar.folders.removeFromFolder'),
        icon: menuIcon('close'),
        destructive: true,
        onSelect: () => { void assignSessionToFolder(session, null); },
      },
    ];

    const items: (MenuItem | null | undefined | false)[] = [
      {
        label: pinned ? t('sessions.sidebar.session.menu.unpin') : t('sessions.sidebar.session.menu.pin'),
        icon: menuIcon(pinned ? 'unpin' : 'pushpin'),
        onSelect: () => desktopToggleSessionPinned(session.id),
      },
      !session.parentID && {
        label: unread ? t('sessions.sidebar.session.menu.markRead') : t('sessions.sidebar.session.menu.markUnread'),
        icon: menuIcon(unread ? 'mail-open' : 'mail'),
        onSelect: () => {
          if (!scopeKey) return;
          if (unread) att.markSessionViewed(scopeKey, session.id);
          else att.markSessionUnread(scopeKey, session.id);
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
        onSelect: () => { void exportSessionMarkdown(session); },
      },
      {
        label: t('sessions.sidebar.session.menu.refreshTranscript'),
        icon: menuIcon('refresh'),
        disabled: !session.directory || busy || syncing,
        onSelect: () => { void syncSessionMessages(session); },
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
        onSelect: () => (props.onOpenMiniChat ? props.onOpenMiniChat(session) : desktopOpenSession(session)),
      },
      { type: 'separator' },
      isSettledRow
        ? {
            label: t('sessions.sidebar.session.menu.unsettle'),
            icon: menuIcon('undo-2'),
            onSelect: () => { void setTaskSessionSettled(session, false); },
          }
        : {
            label: t('sessions.sidebar.bulkActions.archive'),
            icon: menuIcon('inbox-archive'),
            onSelect: () => {
              if (isTaskView && sessionIndexSupportsTaskSettle()) void setTaskSessionSettled(session, true);
              else void archiveSession(session);
            },
          },
      {
        label: t('sessions.sidebar.bulkActions.delete'),
        icon: menuIcon('delete-bin'),
        destructive: true,
        onSelect: () => { void deleteSession(session); },
      },
    ];
    void Menu.popup(items, at);
  }

  async function syncProjectSessions(project: Project) {
    if (syncingProjectIds.peekHas(project.id)) return;
    syncingProjectIds.add(project.id);
    try {
      const lane = hostLane.capture();
      const baseDirs = getWorkspacePaths(project);
      const directories = new Set<string>(baseDirs.length > 0 ? baseDirs : project.path ? [project.path] : []);
      const group = untracked(projectGroups).find(item => item.project.id === project.id);
      if (group) {
        for (const session of group.sessions) {
          if (session.directory) directories.add(session.directory);
        }
      }
      if (project.path) {
        const worktrees = await lane
          .request(`/api/git/worktrees?${query(project.path)}`)
          .catch(() => null);
        if (Array.isArray(worktrees)) {
          for (const entry of worktrees) {
            const wtPath = text(record(entry).path);
            if (wtPath) directories.add(wtPath);
          }
        }
      }
      if (!lane.current()) return;
      await lane.request('/api/yuri/session-index/sync', 'POST', { directories: [...directories] });
      if (!lane.current()) return;
      await refresh();
    } catch {
      if (alive()) desktopShowToast(t('native.feedback.operation'), 'error');
    } finally {
      syncingProjectIds.delete(project.id);
    }
  }

  async function closeProject(project: Project) {
    const result = await showNativeConfirm({
      title: t('sessions.sidebar.project.actions.closeProject'),
      description: t('mobile.projects.closeConfirmMessage', { title: project.name }),
      actions: [
        { id: 'close', label: t('mobile.sessions.confirmRemoveProject'), role: 'destructive' },
        { id: 'cancel', label: t('sessions.sidebar.dialogs.cancel'), role: 'cancel' },
      ],
    });
    if (!alive() || result.action !== 'close') return;
    const lane = hostLane.capture();
    try {
      const settings = record(unwrap(await lane.request('/api/config/settings')));
      if (!lane.current()) return;
      if (!Array.isArray(settings.projects)) throw new Error('Invalid project catalog');
      const existing = list(settings.projects);
      if (!existing.some(entry => text(entry.id) === project.id)) return;
      const nextRaw = existing.filter(entry => text(entry.id) !== project.id);
      const nextActiveProjectId = nextRaw.some(entry => text(entry.id) === text(settings.activeProjectId))
        ? text(settings.activeProjectId)
        : text(nextRaw[0]?.id) || undefined;
      const res = record(
        unwrap(
          await lane.request('/api/config/settings', 'PUT', {
            projects: nextRaw,
            ...(nextActiveProjectId ? { activeProjectId: nextActiveProjectId } : {}),
          }),
        ),
      );
      if (!lane.current()) return;
      if (!Array.isArray(res.projects)) throw new Error('Invalid saved project catalog');
      const nextProjects = projectsFrom(res);
      app.projects.set(nextProjects);
      if (desktopState.activeProjectId() === project.id) {
        desktopState.activeProjectId.set(nextProjects[0]?.id ?? null);
      }
      if (desktopState.draftProject()?.id === project.id) {
        const fallbackProject = nextProjects[0] ?? null;
        desktopState.draftProject.set(fallbackProject);
        desktopState.draftDirectory.set(fallbackProject?.path ?? '');
      }
      const route = desktopState.settingsRoute();
      if (route.page === 'projects' && route.entity === project.id) {
        desktopState.settingsOpen.set(false);
        desktopState.settingsRoute.set({ page: 'general' });
      }
      desktopShowToast(t('mobile.sessions.toast.projectRemoved', { label: project.name }), 'success');
    } catch {
      if (alive()) desktopShowToast(t('native.feedback.operation'), 'error');
    }
  }

  function showProjectContextMenu(project: Project, at?: Point) {
    if (!isDesktopAvailable) return;
    const syncing = syncingProjectIds.peekHas(project.id);
    const openProjectPanel = (mode: 'files' | 'git', cb?: (directory: string) => void) => {
      desktopState.activeProjectId.set(project.id);
      desktopState.draftDirectory.set(project.path);
      if (cb) cb(project.path);
      else desktopOpenRightSidebar(mode, { toggle: false });
    };
    void Menu.popup([
      {
        label: t('sessions.sidebar.project.actions.newSession'),
        icon: menuIcon('add'),
        onSelect: () => desktopOpenNewSession(project, project.path),
      },
      {
        label: t('sessions.sidebar.project.actions.syncSessions'),
        icon: menuIcon('refresh'),
        disabled: syncing,
        onSelect: () => { void syncProjectSessions(project); },
      },
      { type: 'separator' },
      { label: t('layout.rightSidebar.files'), icon: menuIcon('file-text'), onSelect: () => openProjectPanel('files', props.onOpenFiles) },
      { label: t('layout.rightSidebar.git'), icon: menuIcon('git-branch'), onSelect: () => openProjectPanel('git', props.onOpenChanges) },
      { type: 'separator' },
      {
        label: t('settings.projects.page.title.default'),
        icon: menuIcon('settings-3'),
        onSelect: () => desktopOpenSettings({ page: 'projects', entity: project.id, directory: project.path }),
      },
      { type: 'separator' },
      {
        label: t('sessions.sidebar.project.actions.closeProject'),
        icon: menuIcon('close'),
        destructive: true,
        onSelect: () => { void closeProject(project); },
      },
    ], at);
  }

  function setCollapsedProjects(next: Set<string>) {
    desktopState.collapsedProjects.set(next);
    schedulePersistDesktopLayout();
  }

  function toggleProjectCollapsed(projectId: string) {
    const next = new Set(desktopState.collapsedProjects());
    if (next.has(projectId)) next.delete(projectId);
    else next.add(projectId);
    setCollapsedProjects(next);
  }

  const collapseAllProjects = () => setCollapsedProjects(new Set(app.projects().map(item => item.id)));
  const expandAllProjects = () => setCollapsedProjects(new Set());

  function handleOpenRemoteSession(target: RemoteProjectSessionTarget, entry: RemoteProjectEntry) {
    desktopOpenSession(buildRemoteSessionChatTarget(target, entry));
  }

  async function handleNewRemoteSession(draft: RemoteProjectDraftTarget) {
    if (props.onNewRemoteSession) {
      props.onNewRemoteSession(draft);
      return;
    }
    const lane = hostLane.lane();
    const scope = lane?.scope;
    if (!lane?.current() || !scope) {
      desktopOpenNewSession(draft.project, draft.directory);
      return;
    }
    try {
      const send = bindRemoteRequest(scope, draft.remote);
      const metadata = buildSessionWorkspaceMetadataPatch(draft.project.id);
      const created = record(
        unwrap(
          await send('/api/session', 'POST', {
            location: { directory: draft.directory },
            ...(metadata ? { metadata } : {}),
          }),
        ),
      );
      if (!lane.current()) return;
      const sessionId = text(created.id);
      if (!sessionId) throw new Error('remote_session_id_missing');
      const directory = text(record(created.location).directory) || text(created.directory) || draft.directory;
      const title = text(created.title) || draft.project.name;
      desktopOpenSession({
        kind: 'session',
        id: sessionId,
        title,
        directory,
        remote: draft.remote,
        remoteProject: { ...draft, directory, folderId: undefined },
      });
    } catch {
      if (lane.current()) desktopShowToast(t('remoteProjects.host-unavailable'), 'error');
    }
  }

  const smallActionBtnStyle = () => ({
    width: 20,
    height: 20,
    borderRadius: 4,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    backgroundColor: 'transparent',
    transitionDuration: '0ms' as const,
  });

  function DesktopInlineRenameInput(renameProps: { session: () => Session; fullWidth?: boolean }) {
    return (
      <Input
        value={desktopState.renameDraft()}
        onChange={e => desktopState.renameDraft.set(e.value)}
        onSubmit={() => { void commitRename(renameProps.session()); }}
        onBlur={() => { void commitRename(renameProps.session()); }}
        captureKeys={['escape']}
        onKeyDown={e => {
          if (e.key === 'Escape') {
            desktopState.renamingSessionId.set(null);
            desktopState.renameDraft.set('');
          }
        }}
        autoFocus
        style={{
          ...(renameProps.fullWidth ? { width: '100%' } : { flex: 1 }),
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
    );
  }

  function DesktopProjectBadgeIcon(iconProps: { project: () => Project | undefined; size: number; fallbackSize?: number }) {
    const fbSize = iconProps.fallbackSize ?? iconProps.size;
    return (
      <If
        when={iconProps.project()}
        else={<Icon name="folder-open" size={fbSize} color={p().mutedForeground} />}
      >
        {proj => (
          <NativeProjectIcon
            project={proj()}
            active={desktopState.sidebarOpen()}
            size={iconProps.size}
            fallback={
              <Icon
                name={configuredProjectIcon(proj().icon) ?? (getWorkspacePaths(proj()).length > 1 ? 'folders' : 'folder-open')}
                size={fbSize}
                color={desktopProjectIconColor(proj().color)}
              />
            }
          />
        )}
      </If>
    );
  }

  function resolveSessionHoverDetails(
    session: Session,
    options: {
      project: Project | undefined;
      projectLabel: string;
      time: string;
      branch?: string;
    },
  ): DesktopSessionHoverModel {
    const rawDir = session.directory?.trim() || '';
    const dirKey = rawDir ? normalizePath(rawDir) : '';
    const checkout = dirKey ? sessionIndexCheckouts().get(dirKey) : undefined;
    const rawWt = readSessionWorktreeMetadata(session);
    const worktree =
      rawWt && (!rawDir || !rawWt.path || normalizePath(rawDir) === normalizePath(rawWt.path))
        ? rawWt
        : null;
    const checkoutPath = (checkout ? rawDir : worktree?.path?.trim() || rawDir) || '';
    const checkoutKey = checkoutPath ? normalizePath(checkoutPath) : '';
    const currentBranch = checkoutKey ? dirBranches.read(checkoutKey) : undefined;
    const scopeKey = hostScope();
    const directoryCatalog = scopeKey && checkoutPath ? cachedCatalogFor(scopeKey, checkoutPath) : undefined;
    const workspaceId = readSessionWorkspaceId(session);
    return resolveDesktopSessionHoverModel({
      sessionId: session.id,
      title: session.title || t('sessions.switcher.draftTitle'),
      time: options.time,
      directory: rawDir || null,
      projectId: options.project?.id ?? session.projectID ?? null,
      projectLabel: options.projectLabel,
      indexedWorkspaceId: workspaceId,
      liveWorkspaceId: workspaceId,
      projects: app.projects(),
      checkout,
      worktree,
      branch: options.branch ?? (readSessionBranch(session) || null),
      currentBranch,
      model: session.model ?? null,
      directoryCatalog,
      connection: app.connection(),
      localHostLabel: t('desktopHostSwitcher.instance.local'),
      detachedHeadLabel: t('gitView.branch.detachedHead'),
    });
  }

  function renderHoverProjectBadge(details: DesktopSessionHoverModel) {
    return <DesktopProjectBadgeIcon project={() => details.project} size={14} fallbackSize={14} />;
  }

  function DesktopSessionSlotBadge(badgeProps: { slot: () => number | null; right: number; top?: number; centered?: boolean }) {
    return (
      <If when={badgeProps.slot()}>
        {n =>
          badgeProps.centered ? (
            <View
              style={{
                position: 'absolute',
                right: badgeProps.right,
                top: 0,
                bottom: 0,
                zIndex: 3,
                justifyContent: 'center',
                pointerEvents: 'none',
              }}
            >
              <View testID={'desktop-session-slot-' + n()}>
                <DesktopShortcutKbd shortcut={formatSlotBadge(n())} variant="hint" />
              </View>
            </View>
          ) : (
            <View
              testID={'desktop-session-slot-' + n()}
              style={{ position: 'absolute', right: badgeProps.right, top: badgeProps.top ?? 6, zIndex: 3, pointerEvents: 'none' }}
            >
              <DesktopShortcutKbd shortcut={formatSlotBadge(n())} variant="hint" />
            </View>
          )
        }
      </If>
    );
  }

  function DesktopSessionHoverActions(actionProps: {
    session: () => Session;
    pinned: () => boolean;
    visible: () => boolean;
    isActive: () => boolean;
    settled?: boolean;
    taskView?: boolean;
    top?: number;
    bottom?: number;
    height?: number;
    onAction?: () => void;
  }) {
    return (
      <If when={actionProps.visible()}>
        <View
          style={{
            position: 'absolute',
            right: 4,
            top: actionProps.top ?? 0,
            ...(actionProps.height !== undefined ? { height: actionProps.height } : { bottom: actionProps.bottom ?? 0 }),
            zIndex: 2,
            backgroundColor: 'transparent',
            borderWidth: 0,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 2,
          }}
        >
          <Button
            accessibilityLabel={
              actionProps.pinned() ? t('sessions.sidebar.session.menu.unpin') : t('sessions.sidebar.session.menu.pin')
            }
            style={smallActionBtnStyle()}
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
            accessibilityLabel={
              actionProps.settled ? t('sessions.sidebar.session.menu.unsettle') : t('sessions.sidebar.bulkActions.archive')
            }
            style={smallActionBtnStyle()}
            hoverStyle={{ backgroundColor: p().selection }}
            onPress={() => {
              actionProps.onAction?.();
              if (actionProps.settled) void setTaskSessionSettled(actionProps.session(), false);
              else if (actionProps.taskView && sessionIndexSupportsTaskSettle()) void setTaskSessionSettled(actionProps.session(), true);
              else void archiveSession(actionProps.session());
            }}
          >
            <Icon name={actionProps.settled ? 'undo-2' : 'inbox-archive'} size={12} color={p().mutedForeground} />
          </Button>
          <Button
            accessibilityLabel={t('sessions.sidebar.session.menu.label')}
            style={smallActionBtnStyle()}
            hoverStyle={{ backgroundColor: p().selection }}
            onPress={() => {
              actionProps.onAction?.();
              showSessionContextMenu(actionProps.session(), undefined, {
                settled: actionProps.settled,
                taskView: actionProps.taskView,
              });
            }}
          >
            <Icon name="more-2" size={12} color={p().mutedForeground} />
          </Button>
        </View>
      </If>
    );
  }

  function DesktopTaskCardRow(rowProps: { session: () => Session; rowKey: () => string; dragScope: () => string }) {
    const sessionId = computed(() => rowProps.session().id);
    const [hovered, setHovered] = createRowHover(sessionId);
    const isActive = computed(() => activeSessionFlags.has(sessionId()));
    const isRenaming = computed(() => renamingSessionFlags.has(sessionId()));
    const busy = computed(() => busySessionFlags.has(sessionId()));
    const runStartedAt = computed(() => {
      const liveStart = runStartTimes.read(sessionId());
      const persistedStart = readSessionBusyChangedAt(rowProps.session());
      return liveStart !== undefined && persistedStart !== undefined
        ? Math.min(liveStart, persistedStart)
        : (persistedStart ?? liveStart);
    });
    const unread = computed(() => unreadSessionFlags.has(sessionId()));
    const pinned = computed(() => pinnedSessionFlags.has(sessionId()));
    const isTitleGenerating = createSessionTitleGeneratingSignal(rowProps.session);
    const slot = computed(() => (desktopModHintsVisible() ? desktopSessionSlotNumber(sessionId()) : null));
    const project = computed(() => resolveProjectForSession(rowProps.session()));
    const projectLabel = computed(() => resolveProjectLabelForSession(rowProps.session(), project()));
    const hasPendingQuestion = computed(() =>
      readProjectsBlocking(sidebar.blockingByDirectory(), rowProps.session().directory, sessionId()).hasPendingQuestion,
    );
    const hasPendingPermission = computed(() =>
      readProjectsBlocking(sidebar.blockingByDirectory(), rowProps.session().directory, sessionId()).hasPendingPermission,
    );
    const activityAt = computed(() => sessionActivityAt(rowProps.session()));
    const resolvedBranch = computed(() => {
      const explicit = readSessionBranch(rowProps.session());
      if (explicit) return explicit;
      const dir = rowProps.session().directory?.trim();
      if (!dir) return '';
      const key = normalizePath(dir);
      return sessionIndexCheckouts().get(key)?.branch || dirBranches.read(key) || '';
    });
    effect(() => {
      const lane = hostLane.lane();
      if (!desktopState.sidebarOpen() || !lane?.current()) return;
      const session = rowProps.session();
      if (readSessionBranch(session)) return;
      const rawDir = session.directory?.trim();
      if (!rawDir) return;
      if (sessionIndexCheckouts().has(normalizePath(rawDir))) return;
      const release = untracked(() => dirBranchProbes.acquire(rawDir));
      cleanup(release);
    });
    const branchLabel = computed(() => formatDesktopTaskBranchLabel(resolvedBranch(), projectLabel()));
    const shortPath = computed(() => formatShortPath(rowProps.session().directory));
    const showHoverActions = () => hovered() && !isRenaming() && !desktopModHintsVisible() && !sidebarDrag.dragging();
    const hoverDisabled = () =>
      isRenaming() || sidebarDrag.dragging() || desktopModHintsVisible() || !desktopState.sidebarOpen();
    const hoverCard = createSessionHoverCardController(sessionId, hoverDisabled);
    const dragHandlers = sidebarDrag.rowHandlers(() => (isRenaming() ? null : rowProps.dragScope()), rowProps.rowKey);
    const footerMutedColor = () =>
      isActive()
        ? desktopColorWithAlpha(p().sidebarInk, 0.60)
        : desktopColorWithAlpha(p().sidebarMutedForeground, 0.60);

    const trigger = () => (
      <View
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onContextMenu={e => {
          sidebarDrag.cancel();
          setHovered(false);
          hoverCard.close();
          showSessionContextMenu(rowProps.session(), e.pagePosition, { taskView: true });
        }}
        style={{
          position: 'relative',
          width: '100%',
          minWidth: 0,
          minHeight: 54,
          flexShrink: 0,
          overflow: 'hidden',
          marginVertical: 1,
          paddingHorizontal: 8,
          paddingVertical: 4,
          flexDirection: 'column',
          gap: 1,
          ...desktopGlassTaskCardStyle(isActive()),
          transitionProperty: 'background-color',
          transitionDuration: '120ms',
          transitionTimingFunction: 'ease-out',
        }}
        hoverStyle={{ backgroundColor: desktopGlassTaskCardHoverBg(isActive()) }}
      >
        <View style={{ width: '100%', minWidth: 0, flexDirection: 'column', gap: 1 }} {...dragHandlers}>
        {/* Line 1: [ProjectIcon 14px] [UnreadDot?] project-name | [BusyRing + 运行 Xm] or relative time */}
        <View
          style={{
            height: 17,
            width: '100%',
            minWidth: 0,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
            ...sessionOverlayMask(showHoverActions(), slot() !== null, 3, 8, 6),
          }}
        >
          <View
            role="button"
            accessible
            focusable
            style={{ flex: 1, minWidth: 0, overflow: 'hidden', flexDirection: 'row', alignItems: 'center', gap: 4 }}
            onPress={e => {
              hoverCard.close();
              handleSessionRowPress(rowProps.session(), e, {
                rowKey: rowProps.rowKey(),
                markViewed: true,
                allowDoubleClick: !isRenaming(),
              });
            }}
          >
            <View style={{ flexShrink: 0 }}>
              <DesktopProjectBadgeIcon project={project} size={13} />
            </View>
            <If when={unread() && !busy() && !hasPendingQuestion() && !hasPendingPermission()}>
              <View
                testID={`desktop-task-unread-dot-${sessionId()}`}
                accessibilityLabel={t('sessions.sidebar.session.status.unread')}
                style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p().sessionUnread, flexShrink: 0 }}
              />
            </If>
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 11,
                lineHeight: 15,
                color: isActive()
                  ? desktopColorWithAlpha(p().sidebarInk, 0.80)
                  : p().sidebarMutedForeground,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {projectLabel()}
            </Text>
          </View>

          <If when={desktopSupportsHoverActionMask() || (!showHoverActions() && slot() === null)}>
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
                when={hasPendingQuestion() || hasPendingPermission()}
                else={() => (
                  <If
                    when={busy()}
                    else={() => (
                      <If when={activityAt() > 0}>
                        <Text
                          style={{
                            fontSize: 10,
                            color: isActive()
                              ? desktopColorWithAlpha(p().sidebarInk, 0.70)
                              : desktopColorWithAlpha(p().sidebarMutedForeground, 0.70),
                            fontVariant: ['tabular-nums'],
                          }}
                        >
                          {formatRelativeCompact(activityAt())}
                        </Text>
                      </If>
                    )}
                  >
                    <DesktopTaskRunElapsed
                      startedAt={runStartedAt}
                      active={() => !hovered() && slot() === null && desktopState.sidebarOpen()}
                      color={() => p().info}
                    />
                  </If>
                )}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, flexShrink: 0 }}>
                  <Icon name={hasPendingQuestion() ? 'question' : 'shield'} size={10} color={p().warning} />
                  <Text style={{ fontSize: 10, fontWeight: '500', color: p().warning, flexShrink: 0 }}>
                    {t(
                      hasPendingQuestion()
                        ? 'sessions.sidebar.session.status.questionRequired'
                        : 'sessions.sidebar.session.status.permissionRequired',
                    )}
                  </Text>
                </View>
              </If>
            </View>
          </If>
        </View>

        {/* Line 2: Session title (or inline rename input) */}
        <If when={!isRenaming()} else={() => <DesktopInlineRenameInput session={rowProps.session} fullWidth />}>
          <View
            role="button"
            accessible
            focusable
            testID={`desktop-session-row-${sessionId()}`}
            style={{ width: '100%', minWidth: 0, flexDirection: 'column', gap: 1 }}
            onPress={e => {
              hoverCard.close();
              handleSessionRowPress(rowProps.session(), e, {
                rowKey: rowProps.rowKey(),
                markViewed: true,
              });
            }}
          >
            <NativeShimmerText
              active={isTitleGenerating()}
              text={rowProps.session().title || t('sessions.switcher.draftTitle')}
              shimmerBaseColor={p().sidebarMutedForeground}
              highlightColor={p().sidebarInk}
              style={{
                width: '100%',
                fontSize: 13,
                lineHeight: 17,
                fontWeight: unread() ? '500' : '400',
                color: p().sidebarInk,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            />

            {/* Line 3: [git-branch 10px] branch OR [folder-open 10px] ~/short-path */}
            <View style={{ height: 14, width: '100%', minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <View style={{ width: 13, height: 13, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
                <Icon name={branchLabel() ? 'git-branch' : 'folder-open'} size={10} color={footerMutedColor()} />
              </View>
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: 10,
                  lineHeight: 14,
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
          </View>
        </If>
        </View>

        <DesktopSessionSlotBadge slot={slot} right={6} top={4} />

        <DesktopSessionHoverActions
          session={rowProps.session}
          pinned={pinned}
          isActive={isActive}
          taskView
          visible={showHoverActions}
          top={2}
          height={20}
          onAction={() => {
            setHovered(false);
            hoverCard.close();
          }}
        />
      </View>
    );
    return (
      <DesktopSessionHoverCard
        controller={hoverCard}
        trigger={trigger()}
        details={() =>
          resolveSessionHoverDetails(rowProps.session(), {
            project: project(),
            projectLabel: projectLabel(),
            time: formatRelativeCompact(activityAt()),
            branch: branchLabel() || resolvedBranch() || undefined,
          })
        }
        projectBadge={renderHoverProjectBadge}
      />
    );
  }

  /**
   * Compact single-line row for the Settled ("已归档") shelf, matching Electron
   * `SessionNodeItem` (`isSlimRow`): [ProjectIcon 14px] [title] [relative time].
   */
  function DesktopSettledTaskRow(rowProps: { session: () => Session }) {
    const sessionId = computed(() => rowProps.session().id);
    const [hovered, setHovered] = createRowHover(sessionId);
    const isActive = computed(() => activeSessionFlags.has(sessionId()));
    const isRenaming = computed(() => renamingSessionFlags.has(sessionId()));
    const pinned = computed(() => pinnedSessionFlags.has(sessionId()));
    const isTitleGenerating = createSessionTitleGeneratingSignal(rowProps.session);
    const slot = computed(() => (desktopModHintsVisible() ? desktopSessionSlotNumber(sessionId()) : null));
    const project = computed(() => resolveProjectForSession(rowProps.session()));
    const projectLabel = computed(() => resolveProjectLabelForSession(rowProps.session(), project()));
    const activityAt = computed(() => sessionActivityAt(rowProps.session()));
    const showHoverActions = () => hovered() && !isRenaming() && !desktopModHintsVisible();
    const hoverDisabled = () =>
      isRenaming() || sidebarDrag.dragging() || desktopModHintsVisible() || !desktopState.sidebarOpen();
    const hoverCard = createSessionHoverCardController(sessionId, hoverDisabled);
    const titleColor = () =>
      isActive()
        ? p().sidebarInk
        : p().sidebarMutedForeground;
    const timeColor = () => desktopColorWithAlpha(p().sidebarMutedForeground, 0.70);

    const trigger = () => (
      <View
        testID={`desktop-settled-row-${sessionId()}`}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onContextMenu={e => {
          setHovered(false);
          hoverCard.close();
          showSessionContextMenu(rowProps.session(), e.pagePosition, { settled: true, taskView: true });
        }}
        style={{
          position: 'relative',
          width: '100%',
          minWidth: 0,
          height: 28,
          flexShrink: 0,
          overflow: 'hidden',
          marginVertical: 1,
          paddingLeft: 8,
          paddingRight: 10,
          ...desktopGlassTaskCardStyle(isActive(), 8),
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          transitionProperty: 'background-color',
          transitionDuration: '120ms',
          transitionTimingFunction: 'ease-out',
        }}
        hoverStyle={{ backgroundColor: desktopGlassTaskCardHoverBg(isActive()) }}
      >
        <If when={!isRenaming()} else={() => <DesktopInlineRenameInput session={rowProps.session} />}>
          <View
            style={{
              flex: 1,
              height: '100%',
              minWidth: 0,
              overflow: 'hidden',
              flexDirection: 'row',
              alignItems: 'center',
              ...sessionOverlayMask(showHoverActions(), slot() !== null, 3, 10, 6),
            }}
          >
            <View
              role="button"
              accessible
              focusable
              testID={`desktop-settled-session-${sessionId()}`}
              style={{
                flex: 1,
                height: '100%',
                minWidth: 0,
                overflow: 'hidden',
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
              }}
              onPress={e => {
                hoverCard.close();
                handleSessionRowPress(rowProps.session(), e, { markViewed: false });
              }}
            >
              <View style={{ width: 14, height: 14, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
                <DesktopProjectBadgeIcon project={project} size={14} />
              </View>
              <NativeShimmerText
                active={isTitleGenerating()}
                text={rowProps.session().title || t('sessions.switcher.draftTitle')}
                shimmerBaseColor={p().sidebarMutedForeground}
                highlightColor={p().sidebarInk}
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: 13,
                  fontWeight: isActive() ? '500' : '400',
                  color: titleColor(),
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              />
              <If when={desktopSupportsHoverActionMask() || (!showHoverActions() && slot() === null)}>
                <View
                  style={{
                    flexShrink: 0,
                    flexDirection: 'row',
                    alignItems: 'center',
                    opacity: hovered() || slot() !== null ? 0 : 1,
                    transitionDuration: '0ms',
                  }}
                >
                  <If when={activityAt() > 0}>
                    <Text style={{ fontSize: 11, color: timeColor(), fontVariant: ['tabular-nums'] }}>
                      {formatRelativeCompact(activityAt())}
                    </Text>
                  </If>
                </View>
              </If>
            </View>
          </View>
        </If>

        <DesktopSessionSlotBadge slot={slot} right={6} top={4} />

        <DesktopSessionHoverActions
          session={rowProps.session}
          pinned={pinned}
          isActive={isActive}
          settled
          taskView
          visible={showHoverActions}
          top={4}
          height={20}
          onAction={() => {
            setHovered(false);
            hoverCard.close();
          }}
        />
      </View>
    );
    return (
      <DesktopSessionHoverCard
        controller={hoverCard}
        trigger={trigger()}
        details={() =>
          resolveSessionHoverDetails(rowProps.session(), {
            project: project(),
            projectLabel: projectLabel(),
            time: formatRelativeCompact(activityAt()),
          })
        }
        projectBadge={renderHoverProjectBadge}
      />
    );
  }

  function DesktopSessionRow(rowProps: { session: () => Session; depth: () => number; rowKey: () => string; dragScope: () => string }) {
    const sessionId = computed(() => rowProps.session().id);
    const [hovered, setHovered] = createRowHover(sessionId);
    const isActive = computed(() => activeSessionFlags.has(sessionId()));
    const isRenaming = computed(() => renamingSessionFlags.has(sessionId()));
    const busy = computed(() => busySessionFlags.has(sessionId()));
    const unread = computed(() => unreadSessionFlags.has(sessionId()));
    const pinned = computed(() => pinnedSessionFlags.has(sessionId()));
    const isTitleGenerating = createSessionTitleGeneratingSignal(rowProps.session);
    const slot = computed(() => (desktopModHintsVisible() ? desktopSessionSlotNumber(sessionId()) : null));
    const project = computed(() => resolveProjectForSession(rowProps.session()));
    const projectLabel = computed(() => resolveProjectLabelForSession(rowProps.session(), project()));
    const activityAt = computed(() => sessionActivityAt(rowProps.session()));
    const branch = computed(() => {
      const session = rowProps.session();
      const rawDir = session.directory?.trim();
      const dirKey = rawDir ? normalizePath(rawDir) : '';
      return resolveDesktopProjectSessionWorktreeLabel({
        session,
        projectPath: project()?.path,
        projectLabel: projectLabel(),
        indexedCheckout: dirKey ? sessionIndexCheckouts().get(dirKey) : undefined,
        liveBranch: dirKey ? dirBranches.read(dirKey) : undefined,
      });
    });
    effect(() => {
      const lane = hostLane.lane();
      if (!desktopState.sidebarOpen() || !lane?.current()) return;
      const session = rowProps.session();
      if (readSessionBranch(session)) return;
      const rawDir = session.directory?.trim();
      if (!rawDir) return;
      const key = normalizePath(rawDir);
      if (sessionIndexCheckouts().has(key)) return;
      const owner = project();
      if (owner && key === normalizePath(owner.path)) return;
      const release = untracked(() => dirBranchProbes.acquire(rawDir));
      cleanup(release);
    });
    const padLeft = () => {
      const depth = rowProps.depth();
      return depth === 0 ? 8 : depth === 1 ? 28 : 28 + (depth - 1) * 14;
    };
    const showHoverActions = () => hovered() && !isRenaming() && !desktopModHintsVisible() && !sidebarDrag.dragging();
    const hoverDisabled = () =>
      isRenaming() || sidebarDrag.dragging() || desktopModHintsVisible() || !desktopState.sidebarOpen();
    const hoverCard = createSessionHoverCardController(sessionId, hoverDisabled);
    const dragHandlers = sidebarDrag.rowHandlers(() => (isRenaming() ? null : rowProps.dragScope()), rowProps.rowKey);

    const trigger = () => (
      <View
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onContextMenu={e => {
          sidebarDrag.cancel();
          setHovered(false);
          hoverCard.close();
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
        <If when={!isRenaming()} else={() => <DesktopInlineRenameInput session={rowProps.session} />}>
          <View
            {...dragHandlers}
            style={{
              flex: 1,
              height: '100%',
              minWidth: 0,
              overflow: 'hidden',
              flexDirection: 'row',
              alignItems: 'center',
              ...sessionOverlayMask(showHoverActions(), slot() !== null, 3, 8, 8),
            }}
          >
            <View
              role="button"
              accessible
              focusable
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
              onPress={e => {
                hoverCard.close();
                handleSessionRowPress(rowProps.session(), e, {
                  rowKey: rowProps.rowKey(),
                  markViewed: true,
                });
              }}
            >
              <View style={{ flex: 1, minWidth: 0, flexDirection: 'column', justifyContent: 'center', gap: 2 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <If when={!busy() && unread()}>
                    <View
                      testID={`desktop-session-unread-dot-${sessionId()}`}
                      accessibilityLabel={t('sessions.sidebar.session.status.unread')}
                      style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p().sessionUnread, flexShrink: 0 }}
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
                    shimmerBaseColor={p().sidebarMutedForeground}
                    highlightColor={p().sidebarInk}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13,
                      fontWeight: isActive() ? '500' : '400',
                      color: p().sidebarInk,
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
              <If when={desktopSupportsHoverActionMask() || (!showHoverActions() && slot() === null)}>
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
              </If>
            </View>
          </View>
        </If>

        <DesktopSessionSlotBadge slot={slot} right={8} centered />

        <DesktopSessionHoverActions
          session={rowProps.session}
          pinned={pinned}
          isActive={isActive}
          visible={showHoverActions}
          onAction={() => {
            setHovered(false);
            hoverCard.close();
          }}
        />
      </View>
    );
    return (
      <DesktopSessionHoverCard
        controller={hoverCard}
        trigger={trigger()}
        details={() =>
          resolveSessionHoverDetails(rowProps.session(), {
            project: project(),
            projectLabel: projectLabel(),
            time: formatRelativeCompact(activityAt()),
          })
        }
        projectBadge={renderHoverProjectBadge}
      />
    );
  }

  function DesktopProjectRowHeader(rowProps: { project: () => Project; rowKey: () => string }) {
    const projectId = computed(() => rowProps.project().id);
    const [hovered, setHovered] = createRowHover(projectId);
    const collapsed = computed(() => collapsedProjectFlags.has(projectId()));
    let lastChevronProjectId: string | null = null;
    const chevronStyle = () => {
      const id = projectId();
      const animate = lastChevronProjectId === id;
      lastChevronProjectId = id;
      return { flexShrink: 0, ...projectChevronStyle(!collapsed(), animate) };
    };
    const showHoverActions = () => hovered() && !sidebarDrag.dragging();
    const dropEdge = () => sidebarDrag.dropEdgeFor(rowProps.rowKey());
    const dragHandlers = sidebarDrag.rowHandlers(
      () => (!projectSortOrder() || projectSortOrder() === 'manual') && !searchQuery() && projectGroups().length > 1 ? '__projects__' : null,
      rowProps.rowKey,
    );
    return (
      <View
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onContextMenu={e => {
          sidebarDrag.cancel();
          setHovered(false);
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
        <If when={dropEdge() === 'before'}>
          <View
            style={{
              position: 'absolute',
              left: 6,
              right: 6,
              top: 0,
              height: 2,
              borderRadius: 1,
              backgroundColor: p().primary,
              pointerEvents: 'none',
              zIndex: 4,
            }}
          />
        </If>
        <If when={dropEdge() === 'after'}>
          <View
            style={{
              position: 'absolute',
              left: 6,
              right: 6,
              bottom: 0,
              height: 2,
              borderRadius: 1,
              backgroundColor: p().primary,
              pointerEvents: 'none',
              zIndex: 4,
            }}
          />
        </If>
        <View
          {...dragHandlers}
          style={{
            flex: 1,
            height: '100%',
            minWidth: 0,
            overflow: 'hidden',
            flexDirection: 'row',
            alignItems: 'center',
            ...hoverActionMask(showHoverActions(), 2, 6),
          }}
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
              if (sidebarDrag.consumeClick(rowProps.rowKey())) return;
              const id = projectId();
              desktopState.activeProjectId.set(id);
              toggleProjectCollapsed(id);
            }}
          >
            <View style={chevronStyle()}>
              <Icon name="arrow-down-s" size={14} color={p().mutedForeground} />
            </View>
            <View style={{ flexShrink: 0 }}>
              <DesktopProjectBadgeIcon project={rowProps.project} size={15} fallbackSize={14} />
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
        </View>
        <If when={showHoverActions()}>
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
              backgroundColor: 'transparent',
            }}
          >
            <Button
              accessibilityLabel={t('sessions.sidebar.header.actions.newSession')}
              style={smallActionBtnStyle()}
              hoverStyle={{ backgroundColor: p().selection }}
              onPress={() => desktopOpenNewSession(rowProps.project(), rowProps.project().path)}
            >
              <Icon name="add" size={14} color={p().mutedForeground} />
            </Button>
            <Button
              accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')}
              style={smallActionBtnStyle()}
              hoverStyle={{ backgroundColor: p().selection }}
              onPress={() => {
                setHovered(false);
                showProjectContextMenu(rowProps.project());
              }}
            >
              <Icon name="more-2" size={13} color={p().mutedForeground} />
            </Button>
          </View>
        </If>
      </View>
    );
  }

  const navBtnStyle = (selected: boolean) => ({
    height: 30,
    paddingHorizontal: 8,
    ...desktopGlassTaskCardStyle(selected, 8),
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: 8,
    ...DESKTOP_BTN_TRANSITION,
  });

  const navLabelStyle = () => ({
    fontSize: 13,
    color: p().sidebarInk,
    flex: 1,
    numberOfLines: 1 as const,
    textOverflow: 'ellipsis' as const,
  });

  const headerIconBtnStyle = () => ({
    width: 24,
    height: 24,
    borderRadius: 6,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    ...DESKTOP_BTN_TRANSITION,
  });

  return (
    <View
      testID="desktop-sidebar"
      onLayout={e => {
        const nextHeight = Math.round(e.bounds.size.height);
        if (nextHeight > 0 && nextHeight !== untracked(sidebar.sidebarHeight)) {
          setSidebar('sidebarHeight', nextHeight);
        }
      }}
      style={{
        flex: 1,
        height: '100%',
        paddingTop: 8,
        paddingBottom: 8,
        paddingLeft: 8,
        paddingRight: 10,
        backgroundColor: p().background,
      }}
    >
      <View
        style={{
          flex: 1,
          height: '100%',
          ...desktopGlassSidebarStyle(16),
          overflow: 'hidden',
          flexDirection: 'column',
        }}
      >
      <DesktopSidebarTopBar />

      <If when={desktopState.sidebarSearchOpen()}>
        <View style={{ paddingHorizontal: 12, paddingBottom: 6 }}>
          <View
            style={{
              height: 30,
              borderRadius: 10,
              borderWidth: 0,
              backgroundColor: desktopGlassInsetFill(),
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
              style={{ width: 18, height: 18, borderRadius: 4, alignItems: 'center', justifyContent: 'center', ...DESKTOP_BTN_TRANSITION }}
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
      <View style={{ paddingHorizontal: 12, paddingTop: 6, paddingBottom: 5, gap: 2, flexShrink: 0 }}>
        <Button
          testID="desktop-nav-new-session"
          style={navBtnStyle(false)}
          hoverStyle={{ backgroundColor: p().hover }}
          onPress={() => desktopOpenNewSession()}
        >
          <Icon name="chat-new" size={16} color={p().mutedForeground} />
          <Text style={navLabelStyle()}>{t('sessions.sidebar.header.actions.newSession')}</Text>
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
          <Text style={navLabelStyle()}>{t('sessions.sidebar.header.actions.scheduledTasks')}</Text>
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
                  <LazySidebarAssistantAvatar bot={bot()} size={16} active={desktopState.sidebarOpen()} />
                </View>
              )}
            </If>
            <Text style={navLabelStyle()}>{t('assistants.title')}</Text>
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
              desktopState.activeMainTab() === 'plugin' && desktopState.activePluginPageKey() === page().key;
            return (
              <Button
                testID={'desktop-nav-plugin-' + page().key}
                style={navBtnStyle(active())}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={{ backgroundColor: p().selection }}
                onPress={() => desktopOpenPluginPage(page().key)}
              >
                <Icon name={resolveDesktopPluginIcon(page().icon)} size={16} color={active() ? p().foreground : p().mutedForeground} />
                <Text style={navLabelStyle()}>{page().title}</Text>
              </Button>
            );
          }}
        </Each>
      </View>

      {/* Section Header: Tasks | Projects pill switch */}
      <View
        style={{
          paddingHorizontal: 12,
          paddingTop: 6,
          paddingBottom: 4,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexShrink: 0,
        }}
      >
        <Tabs
          orientation="horizontal"
          style={{
            height: 28,
            borderRadius: 14,
            padding: 2,
            backgroundColor: p().dark ? 'rgba(255,255,255,0.07)' : 'rgba(33,33,33,0.07)',
            flexDirection: 'row',
            alignItems: 'center',
            gap: 2,
          }}
          indicatorClass="inset-y-[2px]"
          indicatorStyle={{
            borderRadius: 12,
            backgroundColor: p().background,
            ...(platform.os === 'android'
              ? {}
              : { boxShadow: !p().dark ? '0 1px 2px rgba(0, 0, 0, 0.08)' : undefined }),
          }}
        >
          {(
            [
              ['tasks', 'list-check-2', t('sessions.sidebar.view.tasks')],
              ['projects', 'folder-tree', t('sessions.sidebar.projectsTitle')],
            ] as const
          ).map(([mode, icon, label]) => {
            const active = () => desktopState.sidebarView() === mode;
            return (
              <Tab
                testID={`desktop-sidebar-view-${mode}`}
                selected={active()}
                style={{
                  height: 24,
                  paddingLeft: 7,
                  paddingRight: active() ? 10 : 7,
                  borderRadius: 12,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  backgroundColor: 'transparent',
                  ...desktopSpringTransition(),
                }}
                hoverStyle={active() ? undefined : { backgroundColor: p().hover }}
                activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                onPress={() => {
                  desktopState.sidebarView.set(mode);
                  schedulePersistDesktopLayout();
                }}
              >
                <Icon name={icon} size={15} color={active() ? p().foreground : p().mutedForeground} />
                <If when={active()}>
                  <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>{label}</Text>
                </If>
              </Tab>
            );
          })}
        </Tabs>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
          <If when={desktopState.sidebarView() === 'projects'}>
            <Button
              accessibilityLabel={t('sessions.sidebar.header.actions.sessionDisplayMode')}
              style={headerIconBtnStyle()}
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
            style={headerIconBtnStyle()}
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
        ref={node => {
          const becameReady = !sidebarListNode && !!node;
          sidebarListNode = node;
          sidebarDrag.listRef(node);
          if (becameReady) sidebarListReady.update(v => v + 1);
        }}
        scrollable={!sidebarDrag.dragging()}
        scrollEventThrottle={16}
        onScroll={sidebarDrag.onScroll}
        onScrollDragStart={sidebarDrag.onScrollDragStart}
        onTouchStartCapture={sidebarDrag.onListTouchStartCapture}
        style={{ flex: 1, width: '100%' }}
        contentStyle={{ paddingHorizontal: 10, paddingBottom: 8 }}
        estimatedItemSize={desktopState.sidebarView() === 'tasks' ? 58 : 35}
        each={sidebarListMotion.entries()}
        keyExtractor={entry => entry.key}
      >
        {entry => {
          const item = () => entry().item;
          let boundNode: ViewRef | null = null;
          return (
            <SessionListAnimatedRow
              controller={sidebarListMotion}
              itemKey={() => entry().key}
              exiting={() => entry().exiting}
              onSlotBind={(key, node) => {
                if (node) {
                  boundNode = node;
                  sidebarDrag.bindRowNode(key, node);
                  sidebarRowNodes.set(key, node);
                } else {
                  if (boundNode) {
                    sidebarDrag.unbindRowNode(key, boundNode);
                    if (sidebarRowNodes.get(key) === boundNode) sidebarRowNodes.delete(key);
                  } else {
                    sidebarRowNodes.delete(key);
                  }
                }
              }}
              style={() => {
                const dragged = sidebarDrag.draggedKey();
                if (!dragged) return undefined;
                const key = entry().key;
                if (dragged === key) return { opacity: 0.3 };
                const shift = sidebarDrag.shifts().get(key) ?? 0;
                return {
                  transform: [{ translateY: shift }],
                  transitionProperty: 'transform',
                  transitionDuration: 180,
                };
              }}
            >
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
                {row => <DesktopProjectRowHeader project={() => row().project} rowKey={() => row().key} />}
              </If>
              <If when={asProjectSession(item())}>
                {row => (
                  <DesktopSessionRow
                    session={() => row().session}
                    depth={() => row().depth}
                    rowKey={() => row().key}
                    dragScope={() => row().dragScope}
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
                      setSidebar('projectVisibleLimits', prev => ({ ...prev, [pid]: (prev[pid] ?? 5) + 10 }));
                    }}
                  >
                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                      {t('sessions.sidebar.group.showMore')}
                    </Text>
                  </Button>
                )}
              </If>
              <If when={asTaskCard(item())}>
                {row => (
                  <DesktopTaskCardRow
                    session={() => row().session}
                    rowKey={() => row().key}
                    dragScope={() => row().dragScope}
                  />
                )}
              </If>
              <If when={item().kind === 'empty-projects'}>
                <If
                  when={app.loading()}
                  else={() => (
                    <If
                      when={!!searchQuery()}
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
                      <View testID="desktop-sidebar-search-empty" style={{ paddingVertical: 24, paddingHorizontal: 12, alignItems: 'center', gap: 4 }}>
                        <Text style={{ fontSize: 12, fontWeight: '600', color: p().mutedForeground, textAlign: 'center' }}>
                          {t('sessions.sidebar.empty.noMatches.title')}
                        </Text>
                        <Text style={{ fontSize: 11, color: p().mutedForeground, textAlign: 'center' }}>
                          {t('sessions.sidebar.empty.noMatches.description')}
                        </Text>
                      </View>
                    </If>
                  )}
                >
                  <View style={{ paddingVertical: 24, paddingHorizontal: 12, alignItems: 'center' }}>
                    <NativeShimmerText active text={t('common.loading')} style={{ fontSize: 12, color: p().mutedForeground }} />
                  </View>
                </If>
              </If>
              <If when={item().kind === 'empty-tasks'}>
                <If
                  when={app.loading()}
                  else={() => (
                    <If
                      when={!!searchQuery()}
                      else={() => <DesktopTasksAllDoneEmpty />}
                    >
                      <View testID="desktop-sidebar-search-empty" style={{ paddingVertical: 24, paddingHorizontal: 12, alignItems: 'center', gap: 4 }}>
                        <Text style={{ fontSize: 12, fontWeight: '600', color: p().mutedForeground, textAlign: 'center' }}>
                          {t('sessions.sidebar.empty.noMatches.title')}
                        </Text>
                        <Text style={{ fontSize: 11, color: p().mutedForeground, textAlign: 'center' }}>
                          {t('sessions.sidebar.empty.noMatches.description')}
                        </Text>
                      </View>
                    </If>
                  )}
                >
                  <View style={{ paddingVertical: 28, paddingHorizontal: 12, alignItems: 'center', gap: 8 }}>
                    <NativeShimmerText active text={t('common.loading')} style={{ fontSize: 12, color: p().mutedForeground }} />
                  </View>
                </If>
              </If>
            </SessionListAnimatedRow>
          );
        }}
      </List>

      {/* Hub remote machines & cross-machine projects/tasks (renders only when Hub catalog is supported) */}
      <DesktopSidebarRemoteSection
        windowId={desktopWindow.windowId}
        viewMode={() => desktopState.sidebarView()}
        searchQuery={searchQuery}
        activeChat={() => desktopState.activeChat()}
        focusRevision={() => desktopState.sidebarFocusRevision()}
        active={() => desktopState.sidebarOpen()}
        maxHeight={() => Math.max(180, Math.min(340, Math.round(sidebar.sidebarHeight() * 0.42)))}
        onOpenRemoteSession={handleOpenRemoteSession}
        onNewRemoteSession={draft => { void handleNewRemoteSession(draft); }}
      />

      {/* Settled Tasks Shelf pinned outside main list directly above SidebarFooter */}
      <If when={desktopState.sidebarView() === 'tasks' && settledTaskSessions().length > 0}>
        <View
          testID="desktop-sidebar-settled-shelf"
          style={{ flexShrink: 0, paddingHorizontal: 10, paddingTop: 4, paddingBottom: 2 }}
        >
          <Button
            testID="desktop-sidebar-settled-toggle"
            onMouseEnter={() => setSidebar('settledHeaderHovered', true)}
            onMouseLeave={() => setSidebar('settledHeaderHovered', false)}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              height: 26,
              paddingLeft: 8,
              paddingRight: 10,
              borderRadius: 8,
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            onPress={() => {
              desktopConfigureDisclosureLayout(200);
              desktopState.settledShelfOpen.set(!desktopState.settledShelfOpen());
            }}
          >
            <View style={{ width: 14, height: 14, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
              <Icon
                name="archive"
                size={14}
                color={p().dark ? 'rgba(237, 237, 237, 0.52)' : 'rgba(33, 33, 33, 0.55)'}
              />
            </View>
            <Text
              style={{
                fontSize: 12,
                fontWeight: '400',
                color: p().dark ? 'rgba(237, 237, 237, 0.60)' : 'rgba(33, 33, 33, 0.62)',
              }}
            >
              {t('sessions.sidebar.task.shelf.settled')}
            </Text>
            <View
              style={{
                flexShrink: 0,
                opacity: sidebar.settledHeaderHovered() ? 0.85 : 0,
                transitionProperty: 'opacity',
                transitionDuration: '120ms',
              }}
            >
              <Icon
                name={desktopState.settledShelfOpen() ? 'arrow-down-s' : 'arrow-right-s'}
                size={13}
                color={p().mutedForeground}
              />
            </View>
            <View style={{ flex: 1 }} />
            <Text
              style={{
                fontSize: 12,
                fontVariant: ['tabular-nums'],
                color: p().dark ? 'rgba(237, 237, 237, 0.50)' : 'rgba(33, 33, 33, 0.52)',
              }}
            >
              {String(settledTaskSessions().length)}
            </Text>
          </Button>
          <If when={desktopState.settledShelfOpen()}>
            <List
              testID="desktop-sidebar-settled-list"
              ref={node => {
                const becameReady = !settledListNode && !!node;
                settledListNode = node;
                if (becameReady) settledListReady.update(v => v + 1);
              }}
              style={{
                height: computeDesktopSettledShelfHeight(sidebar.sidebarHeight(), settledListMotion.entries().length),
                width: '100%',
                marginTop: 2,
              }}
              contentStyle={{ paddingBottom: 4 }}
              scrollEventThrottle={16}
              onScroll={e => {
                settledScrollOffset = Math.max(0, e.offset.y);
              }}
              estimatedItemSize={DESKTOP_SETTLED_ROW_STEP}
              each={settledListMotion.entries()}
              keyExtractor={entry => entry.key}
            >
              {entry => {
                let boundNode: ViewRef | null = null;
                return (
                  <SessionListAnimatedRow
                    controller={settledListMotion}
                    itemKey={() => entry().key}
                    exiting={() => entry().exiting}
                    onSlotBind={(key, node) => {
                      if (node) {
                        boundNode = node;
                        settledRowNodes.set(key, node);
                      } else if (!boundNode || settledRowNodes.get(key) === boundNode) {
                        settledRowNodes.delete(key);
                      }
                    }}
                  >
                    <DesktopSettledTaskRow session={() => entry().item} />
                  </SessionListAnimatedRow>
                );
              }}
            </List>
          </If>
        </View>
      </If>

      {/* Bottom Footer matching Electron SidebarFooter */}
      <DesktopSidebarFooter />
      </View>

      {/* Create Session Folder Modal (Liquid Glass) */}
      <DesktopModalOverlay
        testID="desktop-create-folder-dialog"
        open={() => sidebar.newFolderTarget() !== null}
        onClose={() => {
          if (!sidebar.newFolderBusy()) setSidebar({ newFolderTarget: null, newFolderName: '' });
        }}
        zIndex={88}
        padding={24}
      >
        <View style={{ ...desktopGlassModalStyle(20), width: 380, maxWidth: '90%', padding: 20, gap: 14 }}>
          <Text style={{ fontSize: 15, fontWeight: '600', color: p().foreground }}>
            {t('sessions.sidebar.folders.newFolderEllipsis')}
          </Text>
          <Input
            testID="desktop-create-folder-input"
            autoFocus
            value={sidebar.newFolderName()}
            onChange={e => setSidebar('newFolderName', e.value)}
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
                ...desktopSpringTransition(),
              }}
              hoverStyle={desktopGlassPillHoverStyle()}
              activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
              onPress={() => setSidebar({ newFolderTarget: null, newFolderName: '' })}
            >
              <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                {t('sessions.sidebar.dialogs.cancel')}
              </Text>
            </Button>
            <Button
              testID="desktop-create-folder-confirm"
              disabled={sidebar.newFolderBusy() || !sidebar.newFolderName().trim()}
              style={{
                height: 32,
                paddingHorizontal: 14,
                borderRadius: 8,
                backgroundColor: p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: sidebar.newFolderBusy() || !sidebar.newFolderName().trim() ? 0.45 : 1,
                ...desktopSpringTransition(),
              }}
              hoverStyle={
                sidebar.newFolderBusy() || !sidebar.newFolderName().trim()
                  ? undefined
                  : desktopGlassPillHoverStyle({ backgroundColor: p().buttonSolidHover, prominent: true })
              }
              activeStyle={
                sidebar.newFolderBusy() || !sidebar.newFolderName().trim()
                  ? undefined
                  : DESKTOP_GLASS_PILL_ACTIVE_STYLE
              }
              onPress={() => { void submitCreateFolder(); }}
            >
              <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                {t('desktopHostSwitcher.actions.add')}
              </Text>
            </Button>
          </View>
        </View>
      </DesktopModalOverlay>

      {/* Floating drag preview matching Electron DragOverlay (vertical-axis locked, pointerEvents none) */}
      <If when={sidebarDrag.overlay() !== null}>
        {() => {
          const dragItem = computed(() => {
            const key = sidebarDrag.draggedKey();
            return key ? sidebarItems().find(entry => entry.key === key) ?? null : null;
          });
          const dragLabel = computed(() => {
            const item = dragItem();
            if (!item) return '';
            if (item.kind === 'project-header') return item.project.name;
            if (item.kind === 'project-session' || item.kind === 'task-card') {
              return item.session.title || t('sessions.switcher.draftTitle');
            }
            return '';
          });
          const dragProject = computed(() => {
            const item = dragItem();
            if (!item) return undefined;
            if (item.kind === 'project-header') return item.project;
            if (item.kind === 'task-card') return resolveProjectForSession(item.session);
            return undefined;
          });
          return (
            <Overlay
              testID="desktop-sidebar-drag-overlay"
              onCancel={sidebarDrag.cancel}
              style={{
                position: 'absolute',
                top: sidebarDrag.overlay()?.y ?? 0,
                left: sidebarDrag.overlay()?.x ?? 0,
                width: sidebarDrag.overlay()?.width ?? 0,
                height: sidebarDrag.overlay()?.height ?? 0,
                pointerEvents: 'none',
              }}
            >
              <View
                style={{
                  flex: 1,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: p().border,
                  backgroundColor: p().elevated,
                }}
              >
                <If
                  when={dragItem()?.kind === 'project-header' || dragItem()?.kind === 'task-card'}
                  else={() => <Icon name="chat-thread" size={14} color={p().mutedForeground} />}
                >
                  <DesktopProjectBadgeIcon project={dragProject} size={14} />
                </If>
                <Text
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 13,
                    fontWeight: dragItem()?.kind === 'project-header' ? '500' : '400',
                    color: p().foreground,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {dragLabel()}
                </Text>
              </View>
            </Overlay>
          );
        }}
      </If>
    </View>
  );
}
