import { batch, cleanup, colorScheme, computed, effect, Image, keymap, lifecycle, List, Overlay, platform, reduceMotion, Scroll, signal, Text, untracked, View, type KeyBindingOptions, type ListRef, type Point, type PressEvent, type Signal, type ViewRef, type ViewStyle } from 'nsh';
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
import { hasNativeConfirmation, showNativeConfirm } from './confirm-dialog';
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
import { isVisibleGlobalSession } from '../ui/src/lib/session-retention-policy';
import { id as randomId, list, messagesFrom, nameOf, projectsFrom, record, sessionActivityAt, sessionArchiveTime, sessionsFrom, text, unwrap, type ChatTarget, type Message, type Project, type ProjectSortOrder, type RemoteProjectDraftTarget, type Row, type Session } from './model';
import { mergeDirectoryPagedSessions } from './session-catalog';
import { resolveActiveProjectsAttention } from './desktop-host-pool';
import {
  createDesktopDoubleClickDetector,
  recordDesktopPressDoubleClick,
} from './desktop-double-click-core';
import { readProjectsBlocking, type ProjectsBlockingSnapshot } from './projects-attention-blocking';
import { NativeProjectIcon } from './projects-icon';
import { configuredProjectIcon } from './projects-presentation';
import { resolveProjectAccentColor } from './settings-projects-core';
import type { RemoteProjectEntry, RemoteProjectSessionTarget } from './projects-remote-catalog';
import { bindRemoteRequest, native, query, sessionPath } from './runtime';
import { openDesktopRemoteDesktopWindow } from './desktop-remote-desktop-window';
import { app, epoch, invalidateSessionHistoryCache, prefetchSessionHistory, projectLayoutOrder, projectSortOrder, refresh, run, sessionIndexCheckouts, sessionIndexDirectories, sessionIndexPins, sessionIndexSupportsTaskSettle, type SessionWorkSnapshot } from './state';
import {
  useDesktopWindowState,
  useDesktopWindowActions,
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
import { hasDesktopEscapeBlocker } from './desktop-abort-escape';
import {
  DesktopShortcutKbd,
  desktopModHintsVisible,
  desktopSessionSlotKey,
  desktopSessionSlotNumber,
  desktopShortcutsForWindow,
  isDesktopTerminalFocused,
  registerDesktopNavigableSessions,
  subscribeDesktopPrimaryModifier,
  subscribeDesktopShortcutCommand,
  type DesktopNavigableSession,
} from './desktop-shortcuts';
import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import {
  formatDesktopShortcutDisplay,
  getEffectiveDesktopShortcutCombo,
} from './desktop-shortcut-registry';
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
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';
import {
  DesktopConnectingState,
  DesktopTasksAllDoneEmpty,
} from './desktop-illustrations';
import { DesktopChromeSlot } from './desktop-chrome-slot';
import { DesktopSidebarTopBar } from './desktop-titlebar';
import { locationSessionKey } from '../ui/src/lib/remote-projects/location';
import {
  buildRemoteSessionChatTarget,
  createDesktopRemoteSidebarController,
  isRemoteSessionActive,
  type RemoteSidebarSessionRow,
} from './desktop-sidebar-remote';
import {
  buildMixedProjectOrderSettingsPatch,
  buildUnifiedSidebarRows,
  formatWorktreeDirectorySubtitle,
  parseUnifiedDragScope,
  resolveUnifiedDragCommit,
  unifiedDragRowIdentity,
  unifiedOrderableItems,
  unifiedRowsForDragScope,
  estimateUnifiedRowHeight,
  localSessionEntityKey,
  projectUnifiedActiveTasks,
  projectUnifiedPinned,
  projectUnifiedProjects,
  remoteSessionEntityKey,
  remoteSessionLocationIdentity,
  remoteSessionMatchKey,
  selectLocalDirectoriesToPaginate,
  stabilizeUnifiedSidebarRows,
  type DesktopSidebarSessionSubtitle,
  type LocalDirectoryPaginationCandidate,
  type RemoteProjectSourceInput,
  type RemoteTaskSourceInput,
  type UnifiedProjectRecord,
  type UnifiedSessionRecord,
  type UnifiedSidebarRow,
} from './desktop-sidebar-model';
import {
  DesktopUnifiedProjectFooterRow,
  DesktopUnifiedProjectHeaderRow,
  DesktopUnifiedSessionRow,
  DesktopUnifiedTaskCardRow,
  type DesktopSidebarRowEnv,
} from './desktop-sidebar-rows';
import { NativeShimmerText } from './text-motion';
import { createSessionTitleGeneratingSignal as createTitleGeneratingSignal } from './session-title-generation';
import { requestSmartSessionTitle } from './session-title-actions';
import {
  readSessionSourceDeviceFields,
  resolveSessionListSourceDeviceLabel,
  type SessionSourceDisplayContext,
} from './session-source-device';
import {
  buildSwarmProjectDraftTarget,
  buildSwarmSessionChatTarget,
  EMPTY_SWARM_DESKTOP_PROJECTION,
  isSwarmRemoteTarget,
} from './swarm-catalog-client';
import type { DesktopSwarmCatalogController } from './desktop-swarm-controller';
import { createSessionListMotion, SessionListAnimatedRow } from './session-list-motion';
import {
  archiveDesktopSessions,
  openDesktopSessionAfterArchive,
  provideDesktopSidebarSessionOrder,
  collectDesktopSessionDescendants,
  deleteDesktopSessionsWithUndo,
  desktopPendingDeletedSessionIds,
  toggleDesktopSessionPinned,
  unarchiveDesktopSession,
} from './desktop-session-mutations';
import { projectChevronStyle } from './projects-collapsible';
import { createRemoteProjectActivityTracker } from './projects-remote-catalog';
import {
  buildSessionReorderMutation,
  EMPTY_SESSION_ORDER_SNAPSHOT,
  orderPinnedSessions,
  orderScopedSessions,
  orderTaskSessions,
  parseSessionOrderSnapshot,
  PINNED_SESSION_ORDER_SCOPE,
  resolveAdjacentSessionReorder,
  TASK_SESSION_ORDER_SCOPE,
  type SessionOrderSnapshot,
} from './session-order';
import { createDesktopSidebarDrag } from './desktop-sidebar-drag';
import {
  canTriggerDesktopSidebarEnterRename,
  collectDesktopSidebarNavigableSessions,
  resolveDesktopSidebarFocusPlan,
  resolveDesktopSidebarSessionReorderTarget,
  scrollDesktopSidebarListRowIntoView,
  type DesktopSidebarFocusScope,
  type DesktopSidebarNavigableItem,
} from './desktop-sidebar-focus';
import { cachedCatalogFor } from './desktop-model-catalog';
import { nativeUserCopyText } from './transcript-body-model';
import { resolveDesktopSessionHoverModel, type DesktopSessionHoverModel } from './desktop-session-hover-core';
import {
  createSessionHoverCardController,
  DesktopSessionHoverCard,
  dismissActiveSessionHoverCard,
} from './desktop-session-hover';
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

function formatRelativeCompact(updatedMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(updatedMs) || updatedMs <= 0) return '';
  const diff = Math.max(0, nowMs - updatedMs);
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
 * Resolves the subtitle for a session row in the Projects sidebar:
 * - Main repository checkouts stay single-line (`null`).
 * - Linked worktrees with a branch render the branch name (`kind: 'branch'`).
 * - Branchless linked worktrees (e.g. Detached HEAD) render a distinct worktree
 *   directory subtitle (`kind: 'worktree'`) so they remain easy to identify.
 */
export function resolveDesktopProjectSessionSubtitle(input: {
  session: Session;
  projectPath?: string | null;
  projectPaths?: readonly string[] | null;
  projectLabel?: string | null;
  ownerKind?: 'project' | 'worktree';
  indexedCheckout?: SessionCheckout;
  liveBranch?: string | null;
}): DesktopSidebarSessionSubtitle | null {
  const { session, projectPath, projectPaths, projectLabel, ownerKind, indexedCheckout, liveBranch } = input;
  const formatBranch = (value?: string | null) => formatDesktopTaskBranchLabel(value ?? '', projectLabel ?? undefined);
  const rawDir = session.directory?.trim() || '';
  const normDir = rawDir ? normalizePath(rawDir) : '';
  const roots = (projectPaths && projectPaths.length > 0 ? projectPaths : projectPath ? [projectPath] : [])
    .map(p => p.trim())
    .filter(Boolean)
    .map(p => normalizePath(p));
  const isMemberRoot = (dir: string) => roots.includes(dir);
  const isWithinAnyRoot = (dir: string) =>
    roots.some(root => dir === root || dir.startsWith(root === '/' ? '/' : `${root}/`));

  if (indexedCheckout) {
    if (!indexedCheckout.linked) return null;
    const branch = formatBranch(indexedCheckout.branch);
    if (branch) return { kind: 'branch', label: branch };
    const dirLabel = formatWorktreeDirectorySubtitle(indexedCheckout.path, rawDir);
    return dirLabel ? { kind: 'worktree', label: dirLabel } : null;
  }

  const effectiveLiveBranch = formatBranch(liveBranch);
  const rawWt = readSessionWorktreeMetadata(session);
  const worktree =
    rawWt && (!normDir || !rawWt.path || normDir === normalizePath(rawWt.path))
      ? rawWt
      : null;
  if (worktree && (!normDir || !isMemberRoot(normDir))) {
    const branch = effectiveLiveBranch || formatBranch(worktree.branch ?? readSessionBranch(session));
    if (branch) return { kind: 'branch', label: branch };
    const dirLabel = formatWorktreeDirectorySubtitle(
      worktree.worktreeRoot ?? worktree.path,
      rawDir || worktree.path,
      worktree.name,
    );
    return dirLabel ? { kind: 'worktree', label: dirLabel } : null;
  }

  if (normDir && roots.length > 0 && !isMemberRoot(normDir)) {
    const branch = effectiveLiveBranch || formatBranch(readSessionBranch(session));
    if (branch) return { kind: 'branch', label: branch };
    if (ownerKind === 'worktree' || !isWithinAnyRoot(normDir)) {
      const dirLabel = formatWorktreeDirectorySubtitle(rawDir, rawDir);
      return dirLabel ? { kind: 'worktree', label: dirLabel } : null;
    }
  }
  return null;
}

/**
 * Resolves the Line 3 subtitle for a session card in the Tasks sidebar:
 * branches render with `kind: 'branch'`; branchless linked worktrees render with
 * `kind: 'worktree'` and their directory name instead of truncating the full path;
 * non-worktree directories without a branch return `null` so the card shows `shortPath`.
 */
export function resolveDesktopTaskSessionSubtitle(input: {
  session: Session;
  projectPath?: string | null;
  projectPaths?: readonly string[] | null;
  projectLabel?: string | null;
  ownerKind?: 'project' | 'worktree';
  indexedCheckout?: SessionCheckout;
  liveBranch?: string | null;
}): DesktopSidebarSessionSubtitle | null {
  const { session, projectLabel, indexedCheckout, liveBranch } = input;
  const formatBranch = (value?: string | null) => formatDesktopTaskBranchLabel(value ?? '', projectLabel ?? undefined);
  if (indexedCheckout) {
    const branch = formatBranch(indexedCheckout.branch);
    if (branch) return { kind: 'branch', label: branch };
    if (indexedCheckout.linked) {
      const dirLabel = formatWorktreeDirectorySubtitle(indexedCheckout.path, session.directory);
      return dirLabel ? { kind: 'worktree', label: dirLabel } : null;
    }
    return null;
  }
  const branch = formatBranch(readSessionBranch(session) || liveBranch || '');
  if (branch) return { kind: 'branch', label: branch };
  const worktreeFallback = resolveDesktopProjectSessionSubtitle(input);
  return worktreeFallback?.kind === 'worktree' ? worktreeFallback : null;
}

export function resolveDesktopProjectSessionWorktreeLabel(input: {
  session: Session;
  projectPath?: string | null;
  projectPaths?: readonly string[] | null;
  projectLabel?: string | null;
  ownerKind?: 'project' | 'worktree';
  indexedCheckout?: SessionCheckout;
  liveBranch?: string | null;
}): string {
  return resolveDesktopProjectSessionSubtitle(input)?.label ?? '';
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
  const colors = nativeWebThemeForVariant(nativeAppearance.current(), (nativeAppearance.desktop?.()?.scheme() ?? colorScheme()))?.colors;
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

const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_UNIFIED_SESSIONS: readonly UnifiedSessionRecord[] = [];
const EMPTY_UNIFIED_PROJECTS: readonly UnifiedProjectRecord[] = [];
const EMPTY_LOCAL_SESSIONS_BY_PROJECT: ReadonlyMap<string, readonly Session[]> = new Map();
const EMPTY_VISIBLE_LIMITS: Readonly<Record<string, number>> = {};
const NO_BLOCKING = { hasPendingQuestion: false, hasPendingPermission: false } as const;
const KEYBOARD_SESSION_ORDER_DEBOUNCE_MS = 250;
const KEYBOARD_REORDER_RAPID_WINDOW_MS = 220;

function toUnifiedSessionSlotKey(item: UnifiedSessionRecord): string | null {
  if (item.origin.kind === 'local') return item.sessionId;
  const target = item.origin.entry.target;
  if (!target) return null;
  return desktopSessionSlotKey({
    id: item.sessionId,
    directory: item.directory,
    remote: {
      hubId: target.hubId,
      hostId: target.hostId,
      instanceId: target.instanceId,
      ...(target.scopeGeneration ? { scopeGeneration: target.scopeGeneration } : {}),
    },
  });
}

function toNavigableRemoteTarget(item: UnifiedSessionRecord): Extract<ChatTarget, { kind: 'session' }> | null {
  if (item.origin.kind !== 'remote') return null;
  const { entry, row } = item.origin;
  const target = entry.target;
  if (!target) return null;
  const chatTarget = buildRemoteSessionChatTarget(
    {
      ...target,
      projectId: entry.project.id,
      remoteProjectId: entry.project.remoteProjectId,
      projectDirectory: entry.project.path,
      projectPaths: entry.project.paths ?? [entry.project.path],
      sessionId: row.id,
      directory: row.directory,
      title: row.title,
      updated: row.updated,
    },
    entry,
  );
  return chatTarget.kind === 'session' ? chatTarget : null;
}

/** Both local and remote rows feed Mod+1..9 slots and prev/next session navigation in exact visual order. */
function toNavigableItem(row: UnifiedSidebarRow): DesktopSidebarNavigableItem<DesktopNavigableSession> {
  if (row.kind === 'session-row' || row.kind === 'task-card') {
    const kind = row.kind === 'session-row' ? 'project-session' : 'task-card';
    if (row.item.origin.kind === 'local') {
      return { kind, session: row.item.origin.session };
    }
    const remoteTarget = toNavigableRemoteTarget(row.item);
    if (remoteTarget) return { kind, session: remoteTarget };
  }
  return { kind: row.kind };
}

const emptyStateView = (entry: UnifiedSidebarRow) => (entry.kind === 'empty-state' ? entry.view : null);

const asSectionHeader = (entry: UnifiedSidebarRow) => (entry.kind === 'section-header' ? entry : null);
const asProjectHeader = (entry: UnifiedSidebarRow) => (entry.kind === 'project-header' ? entry : null);
const asSessionRow = (entry: UnifiedSidebarRow) => (entry.kind === 'session-row' ? entry : null);
const asTaskCard = (entry: UnifiedSidebarRow) => (entry.kind === 'task-card' ? entry : null);
const asProjectFooter = (entry: UnifiedSidebarRow) => (entry.kind === 'project-footer' ? entry : null);
const asEmptyState = (entry: UnifiedSidebarRow) => (entry.kind === 'empty-state' ? entry : null);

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
  if (!Array.isArray(data.devices)) throw new Error('Invalid device list');
  const selfDeviceId = text(record(data.self).deviceId).trim() || null;
  const results: DesktopConnectedDevice[] = [];
  for (const entry of data.devices) {
    const device = record(entry);
    if (typeof device.online !== 'boolean') throw new Error('Presence unavailable');
    if (device.approvalState === 'revoked' || !device.online) continue;
    const id = text(device.deviceId).trim();
    if (!id || (selfDeviceId && id === selfDeviceId)) continue;
    const label = text(device.name).trim() || id;
    const devicePlatform = typeof device.platform === 'string' ? device.platform : undefined;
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

// Inbound client IDs are not credentials for opening a connection in the opposite direction.
function probeDesktopTargets(
  connections: readonly { id: string; label: string }[],
  available: (hostId: string) => Promise<boolean>,
  publish: (targets: DesktopConnectedDevice[]) => void,
) {
  const targets = connections.filter(c => c.id && c.id !== 'local');
  const confirmed = new Set<string>();
  let active = true;
  for (const target of targets) {
    void available(target.id).then(ok => {
      if (!active || ok !== true) return;
      confirmed.add(target.id);
      publish(targets.filter(c => confirmed.has(c.id)).map(({ id, label }) => ({ id, label: label || id })));
    }, () => { /* Offline targets do not block other saved hosts. */ });
  }
  return () => { active = false; };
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
  const { desktopOpenSettings } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const [st, setSt] = createStore<{
    open: boolean;
    hovered: boolean;
    loading: boolean;
    error: boolean;
    loaded: boolean;
    devices: DesktopConnectedDevice[];
    desktops: DesktopConnectedDevice[];
  }>({
    open: false,
    hovered: false,
    loading: false,
    error: false,
    loaded: false,
    devices: [],
    desktops: [],
  });

  const hostLane = createDesktopHostLane(() => st.open());
  let flightId = 0;

  effect(() => {
    if (!st.open()) return;
    const connections = app.connections();
    setSt('desktops', []);
    cleanup(probeDesktopTargets(connections,
      hostId => native<boolean>('desktop.remoteDesktop.available', { hostId }),
      targets => setSt('desktops', targets),
    ));
  });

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
      const raw = await lane.request('/api/yuri/swarm/status');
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
    desktopOpenSettings({ page: 'swarm', target: 'swarm.invite' });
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
          <If when={st.devices().length + st.desktops().length > 0}>
            <Text style={{ fontSize: 11, color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
              {String(st.devices().length + st.desktops().length)}
            </Text>
          </If>
        </View>

        <Scroll style={{ maxHeight: 256 }}>
          <View style={{ paddingHorizontal: 12, paddingBottom: 8, gap: 4 }}>
            <Each of={st.desktops()} key={target => target.id}>
              {target => (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 8 }}>
                  <View style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <Icon name="device-desktop" size={20} strokeWidth={DESKTOP_FOOTER_ICON_STROKE} color={p().mutedForeground} />
                  </View>
                  <Text style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: '500', color: p().foreground, numberOfLines: 1 }}>
                    {target().label}
                  </Text>
                  <Button
                    testID={`desktop-device-connections-remote-${target().id}`}
                    accessibilityLabel={`${t('remoteDesktop.title')} · ${target().label}`}
                    style={desktopButtonStyle('secondary', 'sm')}
                    hoverStyle={desktopButtonHoverStyle('secondary')}
                    activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                    onPress={() => {
                      const { id, label } = target();
                      setSt('open', false);
                      openDesktopRemoteDesktopWindow({ hostId: id, label });
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>{t('remoteDesktop.title')}</Text>
                  </Button>
                </View>
              )}
            </Each>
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
            <If when={!st.error() && st.loaded() && st.devices().length === 0 && st.desktops().length === 0}>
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
                    <Text style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: '500', color: p().foreground, numberOfLines: 1 }}>
                      {device().label}
                    </Text>
                    <Text style={{ fontSize: 12, color: p().success, flexShrink: 0, numberOfLines: 1 }}>
                      {t('desktopHostSwitcher.status.connected')}
                    </Text>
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
              {t('settings.swarm.login.invite')}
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
  const { desktopOpenMainTab, desktopOpenSettings, desktopOpenShortcutsHelp, desktopState } = useDesktopWindowActions();
  const p = () => desktopPalette();
  return (
    <View
      testID="desktop-sidebar-footer"
      style={{
        position: 'relative',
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
      <If when={!hasClientUpdateOffer()}>
        <DesktopChromeSlot
          slot="sidebar.footer-corner"
          active={() => desktopState.sidebarOpen()}
          containerStyle={{ position: 'absolute', right: 8, bottom: 2, zIndex: 1 }}
        />
      </If>
    </View>
  );
}

export function DesktopSidebar(props: {
  sessionWork: () => SessionWorkSnapshot;
  onOpenFiles?: (directory: string) => void;
  onOpenChanges?: (directory: string) => void;
  onOpenMiniChat?: (session: Session) => void;
  onNewRemoteSession?: (draft: RemoteProjectDraftTarget) => void;
  sourceDeviceContext?: () => SessionSourceDisplayContext | undefined;
  verifiedDeviceNames?: () => ReadonlyMap<string, string> | null | undefined;
  resolveSourceDeviceName?: (session: Session) => string | undefined;
  swarmCatalog?: DesktopSwarmCatalogController;
}) {
  const {
    desktopArmSidebarEnterRename,
    desktopBumpSessionSync,
    desktopClearPendingComposerFocus,
    desktopClearSidebarEnterRename,
    desktopHasOpenModal,
    desktopOpenAddProject,
    desktopOpenMainTab,
    desktopOpenNewSession,
    desktopOpenPluginPage,
    desktopOpenRightSidebar,
    desktopOpenSession,
    desktopOpenSettings,
    desktopShowToast,
    desktopState,
    runInWindow,
    schedulePersistDesktopLayout,
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const desktopWindow = useDesktopWindowState();
  const { desktopLeaderKey, desktopShortcutCaptureActive } = desktopShortcutsForWindow(desktopWindow);
  const desktopVisibleSessionSlots = signal<readonly DesktopNavigableSession[]>([]);
  const attentionStore = () => runInWindow(() => resolveActiveProjectsAttention());
  const alive = createActive(() => true, false);
  const hostLane = createDesktopHostLane(alive);
  const pendingSmartTitles = createKeySet<string>();
  const syncingSessionIds = createKeySet<string>();
  const syncingProjectIds = createKeySet<string>();
  const loadingMoreProjectIds = createKeySet<string>();
  const localDirPageState = new Map<string, { cursor: string | null; exhausted: boolean }>();
  const localDirPageFlights = new Map<string, Promise<void>>();
  const localDirLoadingKeys = new Set<string>();
  const localPaginationVersion = signal(0);
  const sidebarSearchHits = signal<readonly Session[]>([]);
  let sidebarSearchTimer: ReturnType<typeof setTimeout> | undefined;
  let sidebarSearchSeq = 0;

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

  let sessionOrderWriteEpoch = 0;
  let sessionOrderWriteSeq = 0;
  let pendingSessionOrderWrites = 0;
  const latestSessionOrderWriteSeqByScope = new Map<string, number>();
  type PendingDebouncedOrderWrite = {
    projectId?: string;
    timer: ReturnType<typeof setTimeout> | undefined;
    epoch: number;
    seq: number;
    lane: ScopeLane;
    order: string[];
    activity: Record<string, number>;
  };
  const debouncedSessionOrderWrites = new Map<string, PendingDebouncedOrderWrite>();
  let sessionOrderWriteQueue: Promise<void> = Promise.resolve();
  let projectOrderWriteSeq = 0;
  let projectOrderWriteQueue: Promise<void> = Promise.resolve();
  let lastKeyboardReorderAt = 0;
  let pendingScrollRowKey: string | null = null;
  let pendingScrollRowRapid = false;
  let pendingScrollRowRaf: number | undefined;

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
  const activeEntityFlags = createSyncedKeySet();
  const busyEntityFlags = createSyncedKeySet();
  const unreadEntityFlags = createSyncedKeySet();
  const pinnedEntityFlags = createSyncedKeySet();
  const renamingSessionFlags = createSyncedKeySet();
  const collapsedProjectFlags = createSyncedKeySet();
  const runStartTimes = createKeyValueMap<number>();
  const localUnreadSessionIds = signal<ReadonlySet<string>>(EMPTY_ID_SET);
  const hasUnreadSchedules = signal(false);
  const relativeTimeNow = signal(Date.now());
  const relativeTimeSyncTimer = createTimeout();
  const relativeTimeActive = () => alive() && desktopState.sidebarOpen() && lifecycle() === 'active';
  effect(() => {
    if (!relativeTimeActive()) {
      relativeTimeSyncTimer.clear();
      return;
    }
    if (Date.now() - untracked(relativeTimeNow) >= 30_000) {
      relativeTimeSyncTimer.schedule(() => relativeTimeNow.set(Date.now()), 0);
    }
  });
  createInterval(
    () => relativeTimeNow.set(Date.now()),
    () => (relativeTimeActive() ? 30_000 : false),
    { active: relativeTimeActive },
  );
  const formatSidebarRelativeTime = (updatedMs: number) => formatRelativeCompact(updatedMs, relativeTimeNow());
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
  const sessionDoubleClick = createDesktopDoubleClickDetector();
  let canonicalFetchKey = '';
  let canonicalFetchInFlight = false;
  let sidebarListNode: ListRef | null = null;
  const sidebarRowNodes = new Map<string, ViewRef>();
  const sidebarListReady = signal(0);
  let settledListNode: ListRef | null = null;
  const settledRowNodes = new Map<string, ViewRef>();
  const settledListReady = signal(0);
  let preferredFocusScope: { sessionId: string; scope: DesktopSidebarFocusScope; focusRevision: number } | null = null;
  let pendingFocusScope: { sessionId: string; scope: DesktopSidebarFocusScope } | null = null;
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
    pendingFocusScope = null;
    expandedAncestorToken = null;
    revealedFocusToken = null;
    focusScrollSeq++;
    sessionOrderWriteEpoch++;
    sessionOrderWriteSeq++;
    pendingSessionOrderWrites = 0;
    for (const pending of debouncedSessionOrderWrites.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
    }
    debouncedSessionOrderWrites.clear();
    latestSessionOrderWriteSeqByScope.clear();
    projectOrderWriteSeq++;
    localDirPageState.clear();
    localDirPageFlights.clear();
    localDirLoadingKeys.clear();
    sidebarSearchSeq++;
    if (sidebarSearchTimer !== undefined) {
      clearTimeout(sidebarSearchTimer);
      sidebarSearchTimer = undefined;
    }
    untracked(() => {
      runStartTimes.clear();
      dirBranches.clear();
      loadingMoreProjectIds.clear();
      localPaginationVersion.update(v => v + 1);
      sidebarSearchHits.set([]);
      setSidebar({
        canonicalRoots: new Map(),
        blockingByDirectory: {},
        sessionOrder: EMPTY_SESSION_ORDER_SNAPSHOT,
        confirmedSessionOrder: EMPTY_SESSION_ORDER_SNAPSHOT,
        optimisticProjectOrder: null,
      });
    });
  });

  const attentionScopeKey = computed(() =>
    runInWindow(() => {
      app.runtimeScope();
      const id = app.connection()?.id;
      return id ? JSON.stringify([epoch(), id]) : null;
    }),
  );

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
      if (pendingSessionOrderWrites === 0 && seqAtStart === sessionOrderWriteSeq) {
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
      localUnreadSessionIds.set(EMPTY_ID_SET);
      hasUnreadSchedules.set(false);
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
      localUnreadSessionIds.set(new Set(Object.keys(snap.unseenBySession)));
      hasUnreadSchedules.set(!!snap.scheduledBySession && Object.keys(snap.scheduledBySession).length > 0);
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

  // Highlight follows rapid keyboard nav preview immediately without marking previewed sessions viewed.
  effect(() => {
    const chat = desktopState.navPreviewChat() ?? desktopState.activeChat();
    activeEntityFlags.syncSingle(
      desktopState.activeMainTab() === 'chat' && chat?.kind === 'session'
        ? chat.remote
          ? remoteSessionEntityKey(
              locationSessionKey({ hubId: chat.remote.hubId, hostId: chat.remote.hostId, directory: chat.directory }, chat.id),
            )
          : localSessionEntityKey(chat.id)
        : null,
    );
  });

  let viewedAttention: { store: ReturnType<typeof resolveActiveProjectsAttention>; scopeKey: string } | null = null;
  effect(() => {
    const chat = desktopState.activeChat();
    const activeId = desktopState.activeMainTab() === 'chat' && chat?.kind === 'session' && !chat.remote ? chat.id : null;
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
    const work = props.sessionWork();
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

  let prevPinnedSet = new Set<string>();
  const allPinnedSessionIds = computed(() => {
    const next = new Set<string>(sessionIndexPins());
    if (sameStringSet(next, prevPinnedSet)) return prevPinnedSet;
    prevPinnedSet = next;
    return next;
  });

  effect(() => renamingSessionFlags.syncSingle(desktopState.renamingSessionId()));
  effect(() => collapsedProjectFlags.sync(desktopState.collapsedProjects()));

  cleanup(() => {
    activeEntityFlags.clear();
    busyEntityFlags.clear();
    unreadEntityFlags.clear();
    pinnedEntityFlags.clear();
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

  const swarmAuthenticated = () => Boolean(props.swarmCatalog?.authenticated());
  const legacyRemoteEnabled = () => !props.swarmCatalog || props.swarmCatalog.allowLegacyPairing();
  const swarmVisibleLimits = signal<Readonly<Record<string, number>>>({});
  let lastSwarmAccountScopeKey = props.swarmCatalog ? untracked(props.swarmCatalog.accountScopeKey) : '';
  effect(() => {
    const nextKey = props.swarmCatalog ? props.swarmCatalog.accountScopeKey() : '';
    if (nextKey === lastSwarmAccountScopeKey) return;
    lastSwarmAccountScopeKey = nextKey;
    untracked(() => {
      swarmVisibleLimits.set({});
    });
  });
  const swarmVisibleLimitFor = (projectId: string) => swarmVisibleLimits()[projectId] ?? 5;
  const handleShowMoreSwarmProject = (projectId: string) => {
    swarmVisibleLimits.update(prev => ({ ...prev, [projectId]: (prev[projectId] ?? 5) + 10 }));
  };
  const handleShowFewerSwarmProject = (projectId: string) => {
    swarmVisibleLimits.update(prev => {
      if (prev[projectId] === undefined) return prev;
      const next = { ...prev };
      delete next[projectId];
      return next;
    });
  };
  const bumpSwarmVisibleLimit = (projectId: string, minVisible: number) => {
    swarmVisibleLimits.update(prev => {
      const cur = prev[projectId] ?? 5;
      return minVisible > cur ? { ...prev, [projectId]: minVisible } : prev;
    });
  };

  const remoteSidebar = createDesktopRemoteSidebarController({
    hostLane,
    alive: () => alive() && desktopState.sidebarOpen(),
    enabled: legacyRemoteEnabled,
    searchQuery,
    onOpenRemoteSession: (target, entry) => handleOpenRemoteSession(target, entry),
    onNewRemoteSession: draft => handleNewRemoteSession(draft),
    onStartRenameRemoteSession: (entry, row) => beginInlineRename(remoteRenameTarget(entry, row)),
    onHydrateCollapsed: ids => {
      const current = untracked(desktopState.collapsedProjects);
      let changed = false;
      const next = new Set(current);
      for (const id of ids) {
        if (!next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      if (changed) desktopState.collapsedProjects.set(next);
    },
  });

  const swarmProjection = () => props.swarmCatalog?.projection() ?? EMPTY_SWARM_DESKTOP_PROJECTION;
  const effectiveSourceDeviceContext = () =>
    props.sourceDeviceContext?.() ?? props.swarmCatalog?.sourceDeviceContext();
  const effectiveVerifiedDeviceNames = () =>
    props.verifiedDeviceNames?.() ?? props.swarmCatalog?.verifiedDeviceNames();
  const effectiveResolveSourceDeviceName = (session: Session): string | undefined =>
    props.resolveSourceDeviceName?.(session) ?? props.swarmCatalog?.resolveLocalSourceDeviceName(session);

  // Clean architectural boundary: authenticated Swarm reads exclusively from Tandem catalog.
  // Never merge legacy Hub pairing results or fall back to `/api/hosts` when Swarm is resolving or authenticated.
  const mergedRemoteProjects = computed<readonly RemoteProjectSourceInput[]>(() => {
    if (swarmAuthenticated()) return swarmProjection().remoteProjects;
    if (!legacyRemoteEnabled()) return EMPTY_SWARM_DESKTOP_PROJECTION.remoteProjects;
    return remoteSidebar.snapshot().projects;
  });
  const mergedRemoteProjectById = computed<ReadonlyMap<string, RemoteProjectSourceInput>>(() => {
    if (swarmAuthenticated()) return swarmProjection().remoteProjectById;
    if (!legacyRemoteEnabled()) return EMPTY_SWARM_DESKTOP_PROJECTION.remoteProjectById;
    return remoteSidebar.snapshot().projectById;
  });
  const mergedRemoteTasks = computed<readonly RemoteTaskSourceInput[]>(() => {
    if (swarmAuthenticated()) return swarmProjection().remoteTasks;
    if (!legacyRemoteEnabled()) return EMPTY_SWARM_DESKTOP_PROJECTION.remoteTasks;
    return remoteSidebar.snapshot().tasks;
  });

  // Unified O(1) leaf flags keyed by entityKey (`local:<id>` / `remote:<identity>`): live status ticks
  // notify only the 1-2 affected cells and never rebuild structural sidebar rows.
  effect(() => {
    const work = props.sessionWork();
    const busySet = runningSessionIds();
    const remoteStatus = swarmAuthenticated()
      ? swarmProjection().statusProjection
      : legacyRemoteEnabled()
        ? remoteSidebar.snapshot().status
        : EMPTY_SWARM_DESKTOP_PROJECTION.statusProjection;
    const now = Date.now();
    for (const id of [...observedRunStarts.keys()]) {
      if (!busySet.has(id)) observedRunStarts.delete(id);
    }
    const busyKeys: string[] = [];
    const startEntries: Array<readonly [string, number]> = [];
    for (const id of busySet) {
      const observed = observedRunStarts.get(id) ?? now;
      observedRunStarts.set(id, observed);
      const entityKey = localSessionEntityKey(id);
      busyKeys.push(entityKey);
      startEntries.push([entityKey, work.executionStartedAt.get(id) ?? work.runStartedAt.get(id) ?? observed]);
    }
    for (const key of remoteStatus.runningEntityKeys) busyKeys.push(key);
    for (const entry of remoteStatus.runStartEntries) startEntries.push(entry);
    busyEntityFlags.sync(busyKeys);
    runStartTimes.syncEntries(startEntries);
  });

  effect(() => {
    const keys: string[] = [];
    for (const id of localUnreadSessionIds()) keys.push(localSessionEntityKey(id));
    const remoteStatus = swarmAuthenticated()
      ? swarmProjection().statusProjection
      : legacyRemoteEnabled()
        ? remoteSidebar.snapshot().status
        : EMPTY_SWARM_DESKTOP_PROJECTION.statusProjection;
    for (const key of remoteStatus.unreadEntityKeys) keys.push(key);
    unreadEntityFlags.sync(keys);
  });

  effect(() => {
    const keys: string[] = [];
    for (const id of allPinnedSessionIds()) keys.push(localSessionEntityKey(id));
    const remoteStatus = swarmAuthenticated()
      ? swarmProjection().statusProjection
      : legacyRemoteEnabled()
        ? remoteSidebar.snapshot().status
        : EMPTY_SWARM_DESKTOP_PROJECTION.statusProjection;
    for (const key of remoteStatus.pinnedEntityKeys) keys.push(key);
    pinnedEntityFlags.sync(keys);
  });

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

  const parseLocalSessionPage = (raw: unknown, fallbackDirectory?: string) => {
    const rec = record(raw);
    const rawData = Array.isArray(rec.data) ? rec.data : [];
    const visibleRaw = rawData.filter(item => {
      const row = record(item);
      if (text(row.parentID)) return false;
      if (sessionArchiveTime(row)) return false;
      return isVisibleGlobalSession({ title: text(row.title), parentID: text(row.parentID), metadata: record(row.metadata), fork: row.fork });
    });
    const parsed: Session[] = [];
    for (const item of visibleRaw) {
      const row = record(item);
      const dir = text(record(row.location).directory) || text(row.directory) || fallbackDirectory || '';
      if (!dir) continue;
      const rows = sessionsFrom({ available: true, directories: [{ directory: dir, sessions: [row] }] });
      if (rows[0]) parsed.push(rows[0]);
    }
    const rawNext = text(record(rec.cursor).next).trim();
    const nextCursor = rawNext || null;
    return {
      sessions: parsed,
      rawCount: rawData.length,
      nextCursor,
      hasMore: rawData.length >= 20 && nextCursor !== null,
    };
  };

  effect(() => {
    const dirs = sessionIndexDirectories();
    let changed = false;
    for (const [normDir] of localDirPageState) {
      const serverMeta = dirs.get(normDir);
      if (serverMeta && !serverMeta.hasMore) {
        localDirPageState.delete(normDir);
        changed = true;
      }
    }
    if (changed) localPaginationVersion.update(v => v + 1);
  });

  cleanup(() => {
    sidebarSearchSeq++;
    if (sidebarSearchTimer !== undefined) {
      clearTimeout(sidebarSearchTimer);
      sidebarSearchTimer = undefined;
    }
  });

  effect(() => {
    const q = searchQuery();
    const lane = hostLane.lane();
    if (sidebarSearchTimer !== undefined) {
      clearTimeout(sidebarSearchTimer);
      sidebarSearchTimer = undefined;
    }
    const seq = ++sidebarSearchSeq;
    if (!q || !lane?.current()) {
      sidebarSearchHits.set([]);
      return;
    }
    const op = hostLane.capture();
    sidebarSearchTimer = setTimeout(() => {
      sidebarSearchTimer = undefined;
      if (!alive() || !op.current() || seq !== sidebarSearchSeq) return;
      void op
        .request(`/api/session?parentID=null&limit=30&order=desc&search=${encodeURIComponent(q)}`)
        .then(raw => {
          if (!alive() || !op.current() || seq !== sidebarSearchSeq) return;
          sidebarSearchHits.set(parseLocalSessionPage(raw).sessions);
        })
        .catch(() => {
          // Best-effort server supplement; keep instant local filtering intact.
        });
    }, 200);
  });

  // Sort once on app.sessions() change using activityUpdatedAt (matching Electron `sessionActivity.ts`).
  const allSortedSessions = computed(() => {
    const deleted = desktopPendingDeletedSessionIds();
    return app.sessions()
      .filter(session => !deleted.has(session.id))
      .sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a));
  });

  const displaySessions = computed(() => {
    const base = allSortedSessions();
    if (!searchQuery()) return base;
    const extra = sidebarSearchHits();
    if (!extra.length) return base;
    const deleted = desktopPendingDeletedSessionIds();
    const seen = new Set(base.map(s => s.id));
    const added: Session[] = [];
    for (const session of extra) {
      if (!seen.has(session.id) && !deleted.has(session.id)) {
        seen.add(session.id);
        added.push(session);
      }
    }
    if (!added.length) return base;
    return [...base, ...added].sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a));
  });

  const sortedSessions = computed(() => {
    const q = searchQuery();
    const sessions = displaySessions();
    if (!q) return sessions;
    const serverIds = new Set(sidebarSearchHits().map(s => s.id));
    return sessions.filter(s => serverIds.has(s.id) || s.title.toLowerCase().includes(q) || s.directory.toLowerCase().includes(q));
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

  const settledTaskSessions = computed(() => taskBuckets().settled);

  const unifiedPinned = computed(() =>
    projectUnifiedPinned({
      localPinned: taskBuckets().pinned,
      remoteTasks: mergedRemoteTasks(),
      sessionOrder: sidebar.sessionOrder(),
      verifiedDeviceNames: effectiveVerifiedDeviceNames(),
      sourceDisplayContext: effectiveSourceDeviceContext(),
      resolveLocalSourceDeviceName: effectiveResolveSourceDeviceName,
    }),
  );

  const unifiedActiveTasks = computed(() =>
    projectUnifiedActiveTasks({
      localActive: taskBuckets().active,
      remoteTasks: mergedRemoteTasks(),
      pendingRequestSessionIds: pendingRequestSessionIds(),
      sessionOrder: sidebar.sessionOrder(),
      verifiedDeviceNames: effectiveVerifiedDeviceNames(),
      sourceDisplayContext: effectiveSourceDeviceContext(),
      resolveLocalSourceDeviceName: effectiveResolveSourceDeviceName,
    }),
  );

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
    for (const session of displaySessions()) {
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
    createSessionOwnershipIndex(displaySessions(), projectRegistry(), projectTrees(), false),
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
      ? createSessionOwnershipIndex(displaySessions(), projectRegistry(), projectTrees(), false, [], roots)
      : base;
  });

  const projectOrderScopeKey = (project: Project): string => normalizePath(project.path) || project.id;

  const effectiveLayoutOrder = () =>
    sidebar.optimisticProjectOrder() ?? (legacyRemoteEnabled() ? remoteSidebar.layout()?.order : undefined) ?? projectLayoutOrder();
  const effectiveSortOrder = () => projectSortOrder() ?? (legacyRemoteEnabled() ? remoteSidebar.sortOrder() : undefined);

  // Unordered local groups: ordering/sorting happens once, across local and remote together.
  // Cache per-project ordered sessions so reordering one scope never re-sorts unrelated projects.
  type CachedProjectOrder = {
    source: readonly Session[] | undefined;
    savedOrder: readonly string[] | undefined;
    savedActivity: Readonly<Record<string, number>> | undefined;
    pinnedIds: ReadonlySet<string>;
    ordered: Session[];
  };
  const cachedProjectOrderById = new Map<string, CachedProjectOrder>();
  const localProjectGroups = computed(() => {
    const ownership = projectOwnership();
    const orderSnap = sidebar.sessionOrder();
    const pinnedIds = allPinnedSessionIds();
    const q = searchQuery();
    const visibleIds = q ? new Set(sortedSessions().map(s => s.id)) : null;
    const result: Array<{ project: Project; sessions: Session[]; allSessions: Session[] }> = [];
    const seenProjectIds = new Set<string>();
    for (const project of app.projects()) {
      seenProjectIds.add(project.id);
      const rawOwned = ownership.sessionsByProject.get(project.id);
      const scopeKey = projectOrderScopeKey(project);
      const savedOrder = orderSnap.sessionOrderByScope[scopeKey];
      const savedActivity = orderSnap.sessionOrderActivityByScope[scopeKey];
      const cached = cachedProjectOrderById.get(project.id);
      let ownedAll: Session[];
      if (
        cached &&
        cached.source === rawOwned &&
        cached.savedOrder === savedOrder &&
        cached.savedActivity === savedActivity &&
        cached.pinnedIds === pinnedIds
      ) {
        ownedAll = cached.ordered;
      } else {
        const ownedUnordered = (rawOwned ?? []).filter(s => !s.archivedAt || s.archivedAt <= 0);
        ownedAll = orderScopedSessions(ownedUnordered, scopeKey, orderSnap, sessionActivityAt, { pinnedIds });
        cachedProjectOrderById.set(project.id, {
          source: rawOwned,
          savedOrder,
          savedActivity,
          pinnedIds,
          ordered: ownedAll,
        });
      }
      const owned = visibleIds ? ownedAll.filter(s => visibleIds.has(s.id)) : ownedAll;
      if (!q || owned.length > 0 || project.name.toLowerCase().includes(q)) {
        result.push({ project, sessions: owned, allSessions: ownedAll });
      }
    }
    if (cachedProjectOrderById.size > seenProjectIds.size) {
      for (const pid of [...cachedProjectOrderById.keys()]) {
        if (!seenProjectIds.has(pid)) cachedProjectOrderById.delete(pid);
      }
    }
    return result;
  });

  const remoteProjectActivityTracker = createRemoteProjectActivityTracker();
  effect(() => {
    if (!legacyRemoteEnabled() || searchQuery() || sidebar.optimisticProjectOrder() || remoteSidebar.serverManagedOrder()) return;
    // Ownership buckets preserve displaySessions' activity order before manual session ranking.
    const activity = new Map<string, number>();
    for (const [id, sessions] of projectOwnership().sessionsByProject) {
      const latest = sessions.find(s => !s.archivedAt || s.archivedAt <= 0);
      if (latest) activity.set(id, sessionActivityAt(latest));
    }
    const scopeKey = hostLane.lane()?.scope?.hostID ?? app.connection()?.id ?? '';
    const freshRemote = remoteProjectActivityTracker.collect(
      scopeKey,
      remoteSidebar.snapshot().projects.map(source => [source.entry.project.id, source.latestActivity ?? 0] as const),
    );
    for (const [id, at] of freshRemote) activity.set(id, at);
    untracked(() => { void remoteSidebar.promote(activity); });
  });

  const unifiedProjects = computed(() =>
    projectUnifiedProjects({
      activityAt: remoteSidebar.activityAt,
      localGroups: localProjectGroups(),
      remoteProjects: mergedRemoteProjects(),
      layoutOrder: effectiveLayoutOrder(),
      sortOrder: effectiveSortOrder(),
    }),
  );

  /** Local groups in unified display order (focus plan, sync, and reorder commits). */
  const projectGroups = computed(() => {
    const byId = new Map(localProjectGroups().map(group => [group.project.id, group]));
    const ordered: Array<{ project: Project; sessions: Session[]; allSessions: Session[] }> = [];
    for (const unified of unifiedProjects()) {
      const group = unified.origin.kind === 'local' ? byId.get(unified.id) : undefined;
      if (group) ordered.push(group);
    }
    return ordered;
  });

  const localSessionsByProjectId = computed(
    () => new Map<string, readonly Session[]>(localProjectGroups().map(group => [group.project.id, group.sessions])),
  );

  const collectLocalProjectDirectories = (project: Project, ownedSessions: readonly Session[]): string[] => {
    const byNorm = new Map<string, string>();
    const add = (dir: string | undefined) => {
      if (!dir) return;
      const norm = normalizePath(dir);
      if (norm && !byNorm.has(norm)) byNorm.set(norm, dir);
    };
    for (const p of getWorkspacePaths(project)) add(p);
    for (const tree of projectTrees().get(project.path) ?? []) add(tree.path);
    for (const session of ownedSessions) add(session.directory);
    return [...byNorm.values()];
  };

  const localDirectoryHasMore = (normDir: string): boolean => {
    const serverMeta = sessionIndexDirectories().get(normDir);
    if (serverMeta && !serverMeta.hasMore) return false;
    const localState = localDirPageState.get(normDir);
    if (localState) return !localState.exhausted;
    return serverMeta?.hasMore === true;
  };

  const localHasMoreByProjectId = computed(() => {
    localPaginationVersion();
    const dirsMap = sessionIndexDirectories();
    const out = new Map<string, boolean>();
    if (dirsMap.size === 0 && localDirPageState.size === 0) return out;
    for (const group of localProjectGroups()) {
      const dirs = collectLocalProjectDirectories(group.project, group.allSessions);
      const hasMore = dirs.some(dir => {
        const norm = normalizePath(dir);
        return Boolean(norm && localDirectoryHasMore(norm));
      });
      if (hasMore) out.set(group.project.id, true);
    }
    return out;
  });

  const loadLocalDirectoryPage = (projectId: string, directory: string): Promise<void> => {
    const normDir = normalizePath(directory);
    if (!normDir) return Promise.resolve();
    const existingFlight = localDirPageFlights.get(normDir);
    if (existingFlight) return existingFlight;
    const op = hostLane.capture();
    if (!op.current()) return Promise.resolve();
    let promise!: Promise<void>;
    promise = (async () => {
      localDirLoadingKeys.add(normDir);
      loadingMoreProjectIds.add(projectId);
      try {
        const existingState = localDirPageState.get(normDir);
        const serverCursor = untracked(sessionIndexDirectories).get(normDir)?.nextCursor ?? null;
        const initialCursor = existingState ? existingState.cursor : serverCursor;
        const fetchPage = async (cursor: string | null) => {
          const raw = await op.request(
            `/api/session?${query(directory)}&parentID=null&limit=20&order=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          );
          return parseLocalSessionPage(raw, directory);
        };
        let usedCursor = initialCursor;
        let page = await fetchPage(usedCursor);
        if (!alive() || !op.current()) return;
        let collected = page.sessions;
        // When no index cursor was persisted (e.g. after live trim or on an older host), the first
        // unpaginated call repeats the head 20 rows; follow one page immediately so a single click
        // reveals older sessions without requiring a second click.
        if (!initialCursor && page.hasMore && page.nextCursor) {
          const knownIds = new Set(untracked(app.sessions).map(s => s.id));
          if (collected.every(s => knownIds.has(s.id))) {
            usedCursor = page.nextCursor;
            const nextPage = await fetchPage(usedCursor);
            if (!alive() || !op.current()) return;
            collected = [...collected, ...nextPage.sessions];
            page = nextPage;
          }
        }
        const prevSessions = untracked(app.sessions);
        const merged = mergeDirectoryPagedSessions(prevSessions, collected);
        if (merged !== prevSessions) {
          app.sessions.set([...merged]);
        }
        const nextCursor = page.nextCursor && page.nextCursor !== usedCursor ? page.nextCursor : null;
        localDirPageState.set(normDir, {
          cursor: nextCursor,
          exhausted: !page.hasMore || nextCursor === null,
        });
        localPaginationVersion.update(v => v + 1);
      } catch {
        // Preserve existing sessions and pagination state so the user can retry cleanly.
      } finally {
        localDirLoadingKeys.delete(normDir);
        if (localDirPageFlights.get(normDir) === promise) localDirPageFlights.delete(normDir);
        const stillLoadingForProject = [...localDirLoadingKeys].some(k => {
          const group = untracked(localProjectGroups).find(g => g.project.id === projectId);
          return group ? collectLocalProjectDirectories(group.project, group.allSessions).some(d => normalizePath(d) === k) : false;
        });
        if (!stillLoadingForProject) loadingMoreProjectIds.delete(projectId);
      }
    })();
    localDirPageFlights.set(normDir, promise);
    return promise;
  };

  function resetLocalProjectVisibleLimit(projectId: string) {
    const prev = untracked(sidebar.projectVisibleLimits);
    if (prev[projectId] === undefined) return;
    const next = { ...prev };
    delete next[projectId];
    setSidebar('projectVisibleLimits', next);
  }

  const handleShowFewerLocalProject = (project: Project) => {
    resetLocalProjectVisibleLimit(project.id);
  };

  const handleShowMoreLocalProject = (project: Project) => {
    const prevLimit = untracked(() => sidebar.projectVisibleLimits()[project.id] ?? 5);
    const nextLimit = prevLimit + 10;
    setSidebar('projectVisibleLimits', prev => ({ ...prev, [project.id]: nextLimit }));
    const group = untracked(localProjectGroups).find(g => g.project.id === project.id);
    if (!group) return;
    const dirs = collectLocalProjectDirectories(project, group.allSessions);
    const oldestByDir = new Map<string, number>();
    for (const s of group.allSessions) {
      const norm = normalizePath(s.directory);
      if (!norm) continue;
      const at = sessionActivityAt(s);
      const prev = oldestByDir.get(norm);
      if (prev === undefined || at < prev) oldestByDir.set(norm, at);
    }
    const candidates: LocalDirectoryPaginationCandidate[] = dirs.flatMap(directory => {
      const norm = normalizePath(directory);
      if (!norm) return [];
      return [{
        directory,
        hasMore: localDirectoryHasMore(norm),
        loading: localDirLoadingKeys.has(norm),
        oldestLoadedAt: oldestByDir.get(norm) ?? null,
      }];
    });
    const targets = selectLocalDirectoriesToPaginate({
      candidates,
      loadedSessions: group.sessions,
      nextVisibleLimit: nextLimit,
      maxDirectories: 2,
    });
    for (const dir of targets) {
      void loadLocalDirectoryPage(project.id, dir);
    }
  };

  const canDragProjects = computed(() => {
    const sort = effectiveSortOrder();
    return (!sort || sort === 'manual') && !searchQuery() && unifiedProjects().length > 1;
  });

  const activeLocalSessionId = computed(() => {
    const chat = desktopState.activeChat();
    return chat?.kind === 'session' && !chat.remote ? chat.id : null;
  });

  const activeRemoteSessionMatchKey = computed(() => {
    const chat = desktopState.activeChat();
    return chat?.kind === 'session' && chat.remote ? remoteSessionMatchKey(chat.remote, chat.directory, chat.id) : null;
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

  let prevSidebarItems: UnifiedSidebarRow[] = [];
  let prevSidebarItemsByKey = new Map<string, UnifiedSidebarRow>();
  const emptyRemoteProjectSources = new Map();
  const sidebarItems = computed<UnifiedSidebarRow[]>(() => {
    const view = desktopState.sidebarView();
    const q = searchQuery();
    const isProjects = view === 'projects';
    const rawRows = isProjects
      ? buildUnifiedSidebarRows({
          view,
          pinnedLabel: t('directoryTree.section.pinned'),
          searchQuery: q,
          pinned: unifiedPinned(),
          activeTasks: EMPTY_UNIFIED_SESSIONS,
          projects: unifiedProjects(),
          localSessionsByProjectId: localSessionsByProjectId(),
          localHasMoreByProjectId: localHasMoreByProjectId(),
          remoteSourceByProjectId: mergedRemoteProjectById(),
          collapsedProjects: desktopState.collapsedProjects(),
          localVisibleLimits: sidebar.projectVisibleLimits(),
          remoteVisibleLimitFor: pid => (swarmAuthenticated() ? swarmVisibleLimitFor(pid) : remoteSidebar.visibleLimitFor(pid)),
          alwaysVisibleLocalIds: q ? null : alwaysVisibleProjectSessionIds(),
          activeRemoteSessionMatchKey: q ? null : activeRemoteSessionMatchKey(),
          worktreeBranchForRemote: (key, dir) => (swarmAuthenticated() ? '' : remoteSidebar.worktreeBranchFor(key, dir)),
          worktreeLabelForRemote: (key, dir) => (swarmAuthenticated() ? '' : remoteSidebar.worktreeLabelFor(key, dir)),
          verifiedDeviceNames: effectiveVerifiedDeviceNames(),
          sourceDisplayContext: effectiveSourceDeviceContext(),
          resolveLocalSourceDeviceName: effectiveResolveSourceDeviceName,
        })
      : buildUnifiedSidebarRows({
          view,
          pinnedLabel: t('directoryTree.section.pinned'),
          searchQuery: q,
          pinned: unifiedPinned(),
          activeTasks: unifiedActiveTasks(),
          projects: EMPTY_UNIFIED_PROJECTS,
          localSessionsByProjectId: EMPTY_LOCAL_SESSIONS_BY_PROJECT,
          remoteSourceByProjectId: emptyRemoteProjectSources,
          collapsedProjects: EMPTY_ID_SET,
          localVisibleLimits: EMPTY_VISIBLE_LIMITS,
          remoteVisibleLimitFor: pid => (swarmAuthenticated() ? swarmVisibleLimitFor(pid) : remoteSidebar.visibleLimitFor(pid)),
          alwaysVisibleLocalIds: null,
          activeRemoteSessionMatchKey: null,
          worktreeBranchForRemote: (key, dir) => (swarmAuthenticated() ? '' : remoteSidebar.worktreeBranchFor(key, dir)),
          worktreeLabelForRemote: (key, dir) => (swarmAuthenticated() ? '' : remoteSidebar.worktreeLabelFor(key, dir)),
        });
    // Structural sharing keeps unchanged row references so mounted `<List>` cells skip re-evaluation.
    const stable = stabilizeUnifiedSidebarRows(prevSidebarItems, prevSidebarItemsByKey, rawRows);
    prevSidebarItems = stable.rows;
    prevSidebarItemsByKey = stable.byKey;
    return stable.rows;
  });

  function enqueueSessionOrderPersist(
    scopeKey: string,
    pending: PendingDebouncedOrderWrite,
  ) {
    const { epoch: myEpoch, seq: mySeq, lane, order, activity } = pending;
    sessionOrderWriteQueue = sessionOrderWriteQueue
      .catch(() => {})
      .then(async () => {
        try {
          if (!lane.current()) return;
          if (latestSessionOrderWriteSeqByScope.get(scopeKey) !== mySeq) return;
          const raw = await lane.request('/api/session-folders/order', 'POST', {
            scopeKey,
            order,
            activity,
            onlyIfAbsent: false,
          });
          if (!lane.current()) return;
          const confirmed = parseSessionOrderSnapshot(raw);
          if (pending.projectId) void remoteSidebar.promote(new Map([[pending.projectId, Date.now()]]));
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
        } finally {
          if (myEpoch === sessionOrderWriteEpoch) {
            pendingSessionOrderWrites = Math.max(0, pendingSessionOrderWrites - 1);
          }
        }
      });
  }

  function flushPendingSessionOrderWrites(scopeKey?: string) {
    if (scopeKey !== undefined) {
      const pending = debouncedSessionOrderWrites.get(scopeKey);
      if (!pending) return;
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      debouncedSessionOrderWrites.delete(scopeKey);
      enqueueSessionOrderPersist(scopeKey, pending);
      return;
    }
    if (debouncedSessionOrderWrites.size === 0) return;
    const entries = [...debouncedSessionOrderWrites.entries()];
    debouncedSessionOrderWrites.clear();
    for (const [key, pending] of entries) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      enqueueSessionOrderPersist(key, pending);
    }
  }

  cleanup(
    subscribeDesktopPrimaryModifier(held => {
      if (!held) flushPendingSessionOrderWrites();
    }),
  );

  function commitSessionOrder(
    scopeKey: string,
    allScopeSessions: ReadonlyArray<{ id: string; updated: number; metadata?: Row }>,
    visibleIds: readonly string[],
    activeId: string,
    overId: string,
    options?: { debounceMs?: number },
  ) {
    const allScopeIds = new Array<string>(allScopeSessions.length);
    const activityById: Record<string, number> = {};
    for (let i = 0; i < allScopeSessions.length; i++) {
      const s = allScopeSessions[i]!;
      allScopeIds[i] = s.id;
      activityById[s.id] = sessionActivityAt(s);
    }
    const mutation = buildSessionReorderMutation({
      snapshot: untracked(sidebar.sessionOrder),
      scopeKey,
      visibleIds,
      allScopeIds,
      activityById,
      activeId,
      overId,
    });
    if (!mutation) return;

    const myEpoch = sessionOrderWriteEpoch;
    const mySeq = ++sessionOrderWriteSeq;
    latestSessionOrderWriteSeqByScope.set(scopeKey, mySeq);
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

    const debounceMs = options?.debounceMs ?? 0;
    const existing = debouncedSessionOrderWrites.get(scopeKey);
    if (existing) {
      if (existing.timer !== undefined) clearTimeout(existing.timer);
      debouncedSessionOrderWrites.delete(scopeKey);
    } else {
      pendingSessionOrderWrites++;
    }

    const remoteItem = scopeKey === PINNED_SESSION_ORDER_SCOPE || scopeKey === TASK_SESSION_ORDER_SCOPE
      ? untracked(scopeKey === PINNED_SESSION_ORDER_SCOPE ? unifiedPinned : unifiedActiveTasks).find(item => item.orderId === activeId)
      : undefined;
    const record: PendingDebouncedOrderWrite = {
      projectId: remoteItem?.origin.kind === 'remote' ? remoteItem.origin.entry.project.id : untracked(projectOwnership).bySessionId.get(activeId)?.projectId,
      timer: undefined,
      epoch: myEpoch,
      seq: mySeq,
      lane,
      order: mutation.order,
      activity: mutation.activity,
    };

    if (debounceMs > 0) {
      record.timer = setTimeout(() => {
        flushPendingSessionOrderWrites(scopeKey);
      }, debounceMs);
      debouncedSessionOrderWrites.set(scopeKey, record);
      return;
    }

    enqueueSessionOrderPersist(scopeKey, record);
  }

  function commitProjectReorder(visibleProjectIds: readonly string[], activeProjectId: string, overProjectId: string) {
    if (activeProjectId === overProjectId) return;
    const nextIds = [...visibleProjectIds];
    const from = nextIds.indexOf(activeProjectId);
    const to = nextIds.indexOf(overProjectId);
    if (from < 0 || to < 0 || from === to) return;
    nextIds.splice(from, 1);
    nextIds.splice(to, 0, activeProjectId);

    const existingLayout =
      (untracked(legacyRemoteEnabled) ? untracked(remoteSidebar.layout)?.order : undefined) ??
      untracked(projectLayoutOrder) ??
      [];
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

    const hubId = untracked(legacyRemoteEnabled) ? untracked(remoteSidebar.layoutHub) : undefined;
    projectOrderWriteQueue = projectOrderWriteQueue
      .catch(() => {})
      .then(async () => {
        if (!lane.current()) return;
        try {
          const settings = record(unwrap(await lane.request('/api/config/settings')));
          if (!lane.current()) return;
          const patch = buildMixedProjectOrderSettingsPatch({
            settings,
            nextVisibleIds: nextIds,
            activeProjectId,
            overProjectId,
            hubId,
          });

          const res = record(unwrap(await lane.request('/api/config/settings', 'PUT', patch)));
          if (!lane.current()) return;
          if (Array.isArray(res.projects)) {
            app.projects.set(projectsFrom(res));
          }
          if (hubId && res.hubProjectLayout) {
            remoteSidebar.acceptLayout(res.hubProjectLayout, hubId, res.projectOrderActivity);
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
    zoom: desktopState.zoomFactor,
    current: () => alive() && desktopState.sidebarOpen() && !desktopState.renamingSessionId(),
    generation: epoch,
    // Session drags already show the shifted order; project drags only show a drop line.
    onBeforeCommit: ({ computeShifts }) => {
      if (computeShifts) sidebarListMotion.suppressNext();
    },
    resolveScope(scopeKey) {
      const scope = parseUnifiedDragScope(scopeKey);
      if (!scope) return null;
      if (scope.kind === 'projects' && !untracked(canDragProjects)) return null;
      const readKeys = () => unifiedRowsForDragScope(untracked(sidebarItems), scopeKey).map(row => row.key);
      if (readKeys().length < 2) return null;
      return {
        ids: readKeys,
        ...(scope.kind === 'projects' ? { computeShifts: false } : {}),
        onCommit(activeKey, overKey, visibleKeys) {
          const resolved = resolveUnifiedDragCommit(untracked(sidebarItems), scopeKey, activeKey, overKey, visibleKeys);
          if (!resolved) return;
          const { activeId, overId, visibleIds } = resolved;
          switch (scope.kind) {
            case 'projects':
              commitProjectReorder(visibleIds, activeId, overId);
              return;
            case 'pinned':
              commitSessionOrder(
                PINNED_SESSION_ORDER_SCOPE,
                unifiedOrderableItems(untracked(unifiedPinned)),
                visibleIds,
                activeId,
                overId,
              );
              return;
            case 'tasks':
              commitSessionOrder(
                TASK_SESSION_ORDER_SCOPE,
                unifiedOrderableItems(untracked(unifiedActiveTasks)),
                visibleIds,
                activeId,
                overId,
              );
              return;
            case 'project': {
              const group = untracked(projectGroups).find(g => g.project.id === scope.projectId);
              if (!group) return;
              commitSessionOrder(projectOrderScopeKey(group.project), group.allSessions, visibleIds, activeId, overId);
              return;
            }
            case 'remote-project':
              remoteSidebar.commitProjectSessionOrder(scope.projectId!, activeId, overId, visibleIds);
              return;
          }
        },
      };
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

  effect(() => {
    desktopState.zoomFactor();
    desktopState.sidebarView();
    untracked(dismissActiveSessionHoverCard);
  });

  cleanup(() => {
    flushPendingSessionOrderWrites();
    if (pendingScrollRowRaf !== undefined) {
      cancelAnimationFrame(pendingScrollRowRaf);
      pendingScrollRowRaf = undefined;
    }
    sidebarDrag.dispose();
    focusScrollSeq++;
    sidebarRowNodes.clear();
    settledRowNodes.clear();
    sidebarListNode = null;
    settledListNode = null;
  });

  let settledScrollOffset = 0;

  const sidebarListMotion = createSessionListMotion<UnifiedSidebarRow>({
    items: sidebarItems,
    keyOf: item => item.key,
    resetKey: () => `${desktopState.sidebarView()}\0${hostLane.lane()?.scope?.hostID ?? ''}\0${hostLane.lane()?.scope?.lease ?? ''}\0${searchQuery()}`,
    disabled: () => !desktopState.sidebarOpen() || sidebarDrag.dragging(),
    rowStep: () => (desktopState.sidebarView() === 'tasks' ? 58 : 35),
    estimateHeight: row => estimateUnifiedRowHeight(row, hasLocalBranchLabel),
    scrollOffset: () => sidebarDrag.scrollOffset(),
    exitMode: 'collapse',
    canAnimateItem: item => item.kind !== 'empty-state',
    canExitItem: item => item.kind === 'session-row' || item.kind === 'task-card',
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

  function runScrollRowIntoView(rowKey: string, rapid: boolean) {
    const list = sidebarListNode;
    if (!list || !untracked(desktopState.sidebarOpen)) return;
    const mySeq = ++focusScrollSeq;
    void scrollDesktopSidebarListRowIntoView({
      list,
      key: rowKey,
      getRowNode: k => sidebarRowNodes.get(k) ?? null,
      resolveIndex: k => untracked(sidebarListMotion.entries).findIndex(e => !e.exiting && e.key === k),
      getScrollOffset: () => sidebarDrag.scrollOffset(),
      animated: !rapid && !untracked(reduceMotion),
      isCurrent: () =>
        alive() &&
        mySeq === focusScrollSeq &&
        untracked(desktopState.sidebarOpen) &&
        !untracked(sidebarDrag.dragging),
    });
  }

  function scrollRowIntoView(rowKey: string, options?: { rapid?: boolean }) {
    const rapid = options?.rapid === true;
    if (!rapid) {
      if (pendingScrollRowRaf !== undefined) {
        cancelAnimationFrame(pendingScrollRowRaf);
        pendingScrollRowRaf = undefined;
      }
      pendingScrollRowKey = null;
      runScrollRowIntoView(rowKey, false);
      return;
    }
    pendingScrollRowKey = rowKey;
    pendingScrollRowRapid = true;
    if (pendingScrollRowRaf !== undefined) return;
    pendingScrollRowRaf = requestAnimationFrame(() => {
      pendingScrollRowRaf = undefined;
      const targetKey = pendingScrollRowKey;
      const isRapid = pendingScrollRowRapid;
      pendingScrollRowKey = null;
      if (targetKey) runScrollRowIntoView(targetKey, isRapid);
    });
  }

  function moveFocusedSession(delta: -1 | 1) {
    if (!alive() || untracked(sidebarDrag.dragging) || untracked(desktopState.renamingSessionId)) return;
    const chat = untracked(desktopState.activeChat);
    if (!chat || chat.kind !== 'session') return;
    const view = untracked(desktopState.sidebarView);
    const focusRev = untracked(desktopState.sidebarFocusRevision);
    const rows = untracked(sidebarItems);
    const now = Date.now();
    const isRapid = now - lastKeyboardReorderAt <= KEYBOARD_REORDER_RAPID_WINDOW_MS;
    lastKeyboardReorderAt = now;

    if (chat.remote) {
      const activeKey = remoteSessionEntityKey(
        locationSessionKey({ hubId: chat.remote.hubId, hostId: chat.remote.hostId, directory: chat.directory }, chat.id),
      );
      const sessionRows = rows.filter(
        (row): row is Extract<UnifiedSidebarRow, { kind: 'session-row' | 'task-card' }> =>
          row.kind === 'session-row' || row.kind === 'task-card',
      );
      const own = sessionRows.filter(row => row.item.entityKey === activeKey);
      const preferProject =
        preferredFocusScope?.sessionId === own[0]?.item.orderId &&
        preferredFocusScope?.focusRevision === focusRev &&
        preferredFocusScope.scope === 'project';
      const row =
        view === 'tasks'
          ? own[0]
          : (!preferProject ? own.find(r => r.dragScope === PINNED_SESSION_ORDER_SCOPE) : undefined) ??
            own.find(r => r.dragScope.startsWith('remote-project:')) ??
            own.find(r => r.dragScope === PINNED_SESSION_ORDER_SCOPE);
      if (!row) return;
      const scopeRows = unifiedRowsForDragScope(rows, row.dragScope);
      const scope = parseUnifiedDragScope(row.dragScope);
      if (!scope) return;
      const identity = (r: UnifiedSidebarRow) => unifiedDragRowIdentity(r, row.dragScope);
      const visibleIds = scopeRows.map(identity).filter((id): id is string => id !== null);
      const activeId = identity(row);
      if (!activeId) return;
      const step = resolveAdjacentSessionReorder(visibleIds, activeId, delta);
      if (!step) return;
      if (isRapid) sidebarListMotion.suppressNext();
      if (scope.kind === 'pinned' || scope.kind === 'tasks') {
        commitSessionOrder(
          row.dragScope,
          unifiedOrderableItems(untracked(scope.kind === 'pinned' ? unifiedPinned : unifiedActiveTasks)),
          step.visibleIds,
          step.activeId,
          step.overId,
          { debounceMs: KEYBOARD_SESSION_ORDER_DEBOUNCE_MS },
        );
      } else if (scope.kind === 'remote-project') {
        if (row.item.origin.kind !== 'remote' || !row.item.origin.online) return;
        remoteSidebar.commitProjectSessionOrder(scope.projectId!, step.activeId, step.overId, step.visibleIds, {
          debounceMs: KEYBOARD_SESSION_ORDER_DEBOUNCE_MS,
        });
      } else {
        return;
      }
      scrollRowIntoView(row.key, { rapid: isRapid });
      return;
    }

    const activeSessionId = chat.id;
    const preferredScope: DesktopSidebarFocusScope | null =
      preferredFocusScope &&
      preferredFocusScope.sessionId === activeSessionId &&
      preferredFocusScope.focusRevision === focusRev
        ? preferredFocusScope.scope
        : null;
    const items = rows.map(row =>
      row.kind === 'session-row' || row.kind === 'task-card'
        ? {
            kind: row.kind === 'session-row' ? 'project-session' : 'task-card',
            key: row.key,
            sessionId: row.item.orderId,
            dragScope: row.dragScope,
          }
        : { kind: row.kind, key: row.key },
    );
    const target = resolveDesktopSidebarSessionReorderTarget({
      view,
      activeSessionId,
      preferredScope,
      items,
      delta,
    });
    if (!target) return;

    if (isRapid) sidebarListMotion.suppressNext();
    if (target.scopeKind === 'pinned') {
      commitSessionOrder(
        PINNED_SESSION_ORDER_SCOPE,
        unifiedOrderableItems(untracked(unifiedPinned)),
        target.visibleIds,
        target.activeId,
        target.overId,
        { debounceMs: KEYBOARD_SESSION_ORDER_DEBOUNCE_MS },
      );
    } else if (target.scopeKind === 'tasks') {
      commitSessionOrder(
        TASK_SESSION_ORDER_SCOPE,
        unifiedOrderableItems(untracked(unifiedActiveTasks)),
        target.visibleIds,
        target.activeId,
        target.overId,
        { debounceMs: KEYBOARD_SESSION_ORDER_DEBOUNCE_MS },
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
        { debounceMs: KEYBOARD_SESSION_ORDER_DEBOUNCE_MS },
      );
    }

    scrollRowIntoView(target.rowKey, { rapid: isRapid });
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
    const navPreview = desktopState.navPreviewChat();
    const chat = navPreview ?? desktopState.activeChat();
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
    const animateScroll = !navPreview && !untracked(reduceMotion);

    if (chat?.kind === 'session' && chat.remote) {
      const requestToken = `${view}:${focusViewCycle}:${focusRev}:remote:${chat.remote.hostId}:${chat.directory}:${chat.id}`;
      if (revealedFocusToken === requestToken) return;
      const remoteOrderId = locationSessionKey(
        { hubId: chat.remote.hubId, hostId: chat.remote.hostId, directory: chat.directory },
        chat.id,
      );
      const remoteScope: DesktopSidebarFocusScope | null =
        pendingFocusScope && pendingFocusScope.sessionId === remoteOrderId
          ? pendingFocusScope.scope
          : preferredFocusScope &&
              preferredFocusScope.sessionId === remoteOrderId &&
              preferredFocusScope.focusRevision === focusRev
            ? preferredFocusScope.scope
            : null;
      untracked(() => {
        const list = sidebarListNode;
        const collapsed = desktopState.collapsedProjects();
        let targetKey: string | null = null;
        if (view === 'tasks') {
          const matched = mergedRemoteTasks().find(task =>
            isRemoteSessionActive(chat, task.entry.target, task.session.id, task.session.directory),
          );
          if (matched) {
            const candidateKeys = [`task:${matched.identity}`, `pin:${matched.identity}`];
            targetKey = candidateKeys.find(k => entries.some(e => !e.exiting && e.key === k)) ?? null;
          }
        } else {
          const remotePinKey = `pin:${remoteOrderId}`;
          if (remoteScope !== 'project' && entries.some(e => !e.exiting && e.key === remotePinKey)) {
            targetKey = remotePinKey;
          }
          if (!targetKey) {
            for (const remoteItem of mergedRemoteProjects()) {
              const ordered = remoteItem.orderedRows;
              const idx = ordered.findIndex(r =>
                isRemoteSessionActive(chat, remoteItem.entry.target, r.id, r.directory),
              );
              if (idx < 0) continue;
              const pid = remoteItem.entry.project.id;
              const row = ordered[idx]!;
              const rowKey = `remote-ses:${pid}:${row.directory}\0${row.id}`;
              if (entries.some(e => !e.exiting && e.key === rowKey)) {
                targetKey = rowKey;
                break;
              }
              const currentLimit = swarmAuthenticated()
                ? swarmVisibleLimitFor(pid)
                : remoteSidebar.visibleLimitFor(pid);
              if (expandedAncestorToken !== requestToken && (collapsed.has(pid) || idx >= currentLimit)) {
                expandedAncestorToken = requestToken;
                sidebarListMotion.suppressNext();
                if (collapsed.has(pid)) {
                  const next = new Set(collapsed);
                  next.delete(pid);
                  desktopState.collapsedProjects.set(next);
                  schedulePersistDesktopLayout();
                  if (untracked(legacyRemoteEnabled)) {
                    remoteSidebar.saveHubProjectLayoutCollapsed({ [pid]: false });
                  }
                }
                if (currentLimit < idx + 1) {
                  if (swarmAuthenticated()) bumpSwarmVisibleLimit(pid, idx + 1);
                  else remoteSidebar.bumpVisibleLimit(pid, idx + 1);
                }
                return;
              }
              break;
            }
          }
          if (!targetKey && entries.some(e => !e.exiting && e.key === remotePinKey)) {
            targetKey = remotePinKey;
          }
        }
        if (targetKey && list) {
          revealedFocusToken = requestToken;
          expandedAncestorToken = requestToken;
          const mySeq = ++focusScrollSeq;
          void scrollDesktopSidebarListRowIntoView({
            list,
            key: targetKey,
            getRowNode: k => sidebarRowNodes.get(k) ?? null,
            resolveIndex: k =>
              untracked(sidebarListMotion.entries).findIndex(e => !e.exiting && e.key === k),
            getScrollOffset: () => sidebarDrag.scrollOffset(),
            animated: animateScroll,
            isCurrent: () =>
              alive() &&
              mySeq === focusScrollSeq &&
              untracked(desktopState.sidebarOpen) &&
              !untracked(sidebarDrag.dragging),
          });
        }
      });
      return;
    }

    const activeSessionId = chat?.kind === 'session' && !chat.remote ? chat.id : null;
    const draftProjectId = !activeSessionId && draftOpen ? focusProjectId : null;
    if (!activeSessionId && !draftProjectId) return;

    const targetIdentity = activeSessionId ?? `proj:${draftProjectId}`;
    const requestToken = `${view}:${focusViewCycle}:${focusRev}:${targetIdentity}`;
    if (revealedFocusToken === requestToken) return;

    const scope: DesktopSidebarFocusScope | null =
      activeSessionId && pendingFocusScope && pendingFocusScope.sessionId === activeSessionId
        ? pendingFocusScope.scope
        : activeSessionId &&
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
          getScrollOffset: () => sidebarDrag.scrollOffset(),
          animated: animateScroll,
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
          getScrollOffset: () => settledScrollOffset,
          animated: animateScroll,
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
    for (const row of untracked(sidebarItems)) {
      if ((row.kind === 'session-row' || row.kind === 'task-card') && row.item.origin.kind === 'local') {
        rows.set(row.item.sessionId, row.item.origin.session);
      }
    }
    return [...rows.values()];
  });

  const navigableSessions = computed<readonly DesktopNavigableSession[]>(() =>
    collectDesktopSidebarNavigableSessions<DesktopNavigableSession>({
      items: sidebarItems().map(toNavigableItem),
      view: desktopState.sidebarView(),
      settledShelfOpen: desktopState.settledShelfOpen(),
      settledSessions: settledTaskSessions(),
      keyOf: desktopSessionSlotKey,
    }),
  );

  cleanup(
    registerDesktopNavigableSessions(desktopWindow.windowId, () => untracked(navigableSessions)),
  );

  // Top-9 logically visible sidebar sessions matching exact visual top-to-bottom order
  const visibleSessionSlots = computed<readonly DesktopNavigableSession[]>(() => navigableSessions().slice(0, 9));

  effect(() => {
    const next = visibleSessionSlots();
    const prev = untracked(desktopVisibleSessionSlots);
    if (
      prev.length === next.length &&
      prev.every((s, idx) => desktopSessionSlotKey(s) === (next[idx] ? desktopSessionSlotKey(next[idx]!) : ''))
    ) {
      return;
    }
    desktopVisibleSessionSlots.set(next);
  });

  const formatSlotBadge = (slot: number) =>
    platform?.os === 'macos' ? `⌘ + ${slot}` : `Ctrl + ${slot}`;

  async function runOnLane(work: (lane: ScopeLane) => Promise<void>) {
    const lane = hostLane.lane();
    if (!lane?.current()) return;
    await run(() => work(lane));
  }

  type DesktopRenameTarget =
    | Readonly<{ kind: 'local'; entityKey: string; orderId: string; title: string; session: Session }>
    | Readonly<{
        kind: 'remote';
        entityKey: string;
        orderId: string;
        title: string;
        entry: RemoteProjectEntry;
        row: RemoteSidebarSessionRow;
      }>;

  const localRenameTarget = (session: Session): DesktopRenameTarget => ({
    kind: 'local',
    entityKey: localSessionEntityKey(session.id),
    orderId: session.id,
    title: session.title,
    session,
  });

  const remoteRenameTarget = (entry: RemoteProjectEntry, row: RemoteSidebarSessionRow): DesktopRenameTarget => {
    const identity = remoteSessionLocationIdentity(entry, row.directory, row.id);
    return {
      kind: 'remote',
      entityKey: remoteSessionEntityKey(identity),
      orderId: identity,
      title: row.title,
      entry,
      row,
    };
  };

  const renameTargetFromUnifiedItem = (item: UnifiedSessionRecord): DesktopRenameTarget =>
    item.origin.kind === 'local'
      ? localRenameTarget(item.origin.session)
      : {
          kind: 'remote',
          entityKey: item.entityKey,
          orderId: item.orderId,
          title: item.title,
          entry: item.origin.entry,
          row: item.origin.row,
        };

  const smartTitleKey = (lane: ScopeLane, entityKey: string) =>
    JSON.stringify([lane.scope?.hostID, lane.scope?.lease, lane.generation, entityKey]);
  const isSmartTitlePending = (entityKey: string) => {
    const lane = hostLane.lane();
    return !!lane && pendingSmartTitles.has(smartTitleKey(lane, entityKey));
  };

  function beginInlineRename(target: DesktopRenameTarget, preferredRowKey?: string | null) {
    sessionDoubleClick.reset();
    desktopClearSidebarEnterRename();
    desktopClearPendingComposerFocus();
    desktopState.renameDraft.set(target.title);
    desktopState.renamingSessionId.set(target.entityKey);
    if (
      untracked(desktopState.sidebarView) === 'projects' &&
      untracked(() => pinnedEntityFlags.has(target.entityKey)) &&
      preferredRowKey !== `pin:${target.orderId}`
    ) {
      runScrollRowIntoView(`pin:${target.orderId}`, false);
    }
  }

  function findVisibleRenameTarget(entityKey: string): DesktopRenameTarget | null {
    for (const row of sidebarItems()) {
      if (row.kind !== 'session-row' && row.kind !== 'task-card') continue;
      if (row.item.entityKey !== entityKey) continue;
      const origin = row.item.origin;
      if (origin.kind === 'local') return localRenameTarget(origin.session);
      if (origin.online && origin.entry.target) return renameTargetFromUnifiedItem(row.item);
      return null;
    }
    if (desktopState.sidebarView() === 'tasks' && desktopState.settledShelfOpen()) {
      const settled = settledTaskSessions().find(s => localSessionEntityKey(s.id) === entityKey);
      if (settled) return localRenameTarget(settled);
    }
    return null;
  }

  const activeChatEntityKey = computed<string | null>(() => {
    const chat = desktopState.activeChat();
    if (chat?.kind !== 'session') return null;
    return chat.remote
      ? remoteSessionEntityKey(
          locationSessionKey(
            { hubId: chat.remote.hubId, hostId: chat.remote.hostId, directory: chat.directory },
            chat.id,
          ),
        )
      : localSessionEntityKey(chat.id);
  });

  const canEnterRename = computed(() => {
    const target = desktopState.sidebarEnterRenameTarget();
    if (!target) return false;
    const sessionVisible = findVisibleRenameTarget(target.entityKey) !== null;
    return canTriggerDesktopSidebarEnterRename({
      target,
      alive: alive(),
      windowFocused: desktopWindow.windowFocused(),
      lifecycleActive: lifecycle() === 'active',
      windowAcceptsKeys: desktopWindowAcceptsKeys(),
      sidebarOpen: desktopState.sidebarOpen(),
      sidebarView: desktopState.sidebarView(),
      activeMainTab: desktopState.activeMainTab(),
      newSessionDraftOpen: desktopState.newSessionDraftOpen(),
      activeChatEntityKey: activeChatEntityKey(),
      renamingSessionId: desktopState.renamingSessionId(),
      sidebarSearchOpen: desktopState.sidebarSearchOpen(),
      dragging: sidebarDrag.dragging(),
      newFolderOpen: sidebar.newFolderTarget() !== null,
      hasOpenModal: desktopHasOpenModal(),
      sessionSwitcherOpen: desktopState.sessionSwitcherOpen(),
      servicesMenuOpen: desktopState.servicesMenuOpen(),
      workStatusOverlayOpen: desktopState.workStatusOverlayOpen(),
      promptNavigatorPanelOpen: desktopState.promptNavigatorPanelOpen(),
      setupTourOpen: desktopState.setupTourOpen(),
      leaderPending: desktopLeaderKey.pending(),
      shortcutCaptureActive: Boolean(desktopShortcutCaptureActive()),
      hasNativeConfirmation: hasNativeConfirmation(desktopWindow.windowId),
      hasEscapeBlocker: hasDesktopEscapeBlocker(desktopWindow.windowId),
      terminalFocused: isDesktopTerminalFocused(desktopWindow.windowId),
      sessionVisible,
    });
  });

  // Immediately disarm Enter-to-rename when focus, window, view, modal, or visibility changes.
  effect(() => {
    const target = desktopState.sidebarEnterRenameTarget();
    if (!target) return;
    if (!canEnterRename()) {
      untracked(() => desktopClearSidebarEnterRename());
    }
  });

  // Bind Enter only while a freshly single-clicked sidebar local/online-remote session is armed in the focused window.
  effect(() => {
    if (typeof keymap?.bind !== 'function') return;
    if (!canEnterRename()) return;
    const options: KeyBindingOptions =
      desktopWindow.windowId === 'main'
        ? { when: 'always', overFocused: true }
        : { when: 'always', overFocused: true, scope: 'window' };
    cleanup(
      keymap.bind(
        'enter',
        () => {
          if (!untracked(canEnterRename)) {
            desktopClearSidebarEnterRename();
            return;
          }
          const armed = untracked(desktopState.sidebarEnterRenameTarget);
          if (!armed) return;
          const target = untracked(() => findVisibleRenameTarget(armed.entityKey));
          desktopClearSidebarEnterRename();
          if (!target) return;
          beginInlineRename(target, armed.rowKey);
        },
        options,
      ),
    );
  });

  async function commitRename(target: DesktopRenameTarget) {
    if (desktopState.renamingSessionId() !== target.entityKey || isSmartTitlePending(target.entityKey)) return;
    const nextTitle = desktopState.renameDraft().trim();
    desktopState.renamingSessionId.set(null);
    if (!nextTitle || nextTitle === target.title) return;
    if (target.kind === 'remote') {
      if (isSwarmRemoteTarget(target.entry.target)) {
        const ok = await props.swarmCatalog?.mutateCatalog({
          action: 'renameSession',
          sid: target.row.id,
          title: nextTitle,
        });
        if (ok) {
          const cur = untracked(desktopState.activeChat);
          if (cur?.kind === 'session' && cur.remote && isSwarmRemoteTarget(cur.remote) && cur.id === target.row.id) {
            desktopState.activeChat.set({ ...cur, title: nextTitle });
          }
        }
        return;
      }
      await remoteSidebar.renameSession(target.entry, target.row, nextTitle);
      return;
    }
    const { session } = target;
    await runOnLane(async lane => {
      await lane.request(`/api/session/${encodeURIComponent(session.id)}?${query(session.directory)}`, 'PATCH', {
        title: nextTitle,
      });
      if (!lane.current()) return;
      app.sessions.set(app.sessions().map(s => (s.id === session.id ? { ...s, title: nextTitle } : s)));
      const cur = desktopState.activeChat();
      if (cur?.kind === 'session' && !cur.remote && cur.id === session.id) {
        desktopState.activeChat.set({ ...cur, title: nextTitle });
      }
    });
  }

  async function smartRename(target: DesktopRenameTarget) {
    if (desktopState.renamingSessionId() !== target.entityKey) return;
    const lane = hostLane.lane();
    if (!lane?.current()) return;
    const key = smartTitleKey(lane, target.entityKey);
    if (pendingSmartTitles.peekHas(key)) return;
    pendingSmartTitles.add(key);
    try {
      if (target.kind === 'remote') {
        const ok = await remoteSidebar.smartRenameSession(target.entry, target.row);
        if (ok && lane.current() && desktopState.renamingSessionId() === target.entityKey) {
          desktopState.renamingSessionId.set(null);
        }
      } else {
        await run(async () => {
          await requestSmartSessionTitle(lane.request, target.session);
          if (lane.current() && desktopState.renamingSessionId() === target.entityKey) {
            desktopState.renamingSessionId.set(null);
          }
        }, { current: lane.current });
      }
    } finally {
      pendingSmartTitles.delete(key);
    }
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
    await runInWindow(() => archiveDesktopSessions(lane, [session, ...collectDesktopSessionDescendants(app.sessions(), session.id)]));
  }

  async function setTaskSessionSettled(session: Session, nextSettled: boolean) {
    const lane = hostLane.lane();
    if (!lane?.current()) return;
    if (!nextSettled && session.archivedAt && session.archivedAt > 0) {
      await runInWindow(() => unarchiveDesktopSession(lane, session));
      return;
    }
    if (!sessionIndexSupportsTaskSettle()) {
      if (nextSettled) await archiveSession(session);
      else await runInWindow(() => unarchiveDesktopSession(lane, session));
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
    const result = await runInWindow(() => showNativeConfirm({
      title: t('sessions.sidebar.dialogs.deleteSession.titleAction'),
      description: session.title || session.id,
      actions: [
        { id: 'delete', label: t('sessions.sidebar.bulkActions.delete'), role: 'destructive' },
        { id: 'cancel', label: t('sessions.sidebar.dialogs.cancel'), role: 'cancel' },
      ],
    }));
    if (!alive() || result.action !== 'delete') return;
    const lane = hostLane.lane();
    if (!lane?.current()) return;
    runInWindow(() => deleteDesktopSessionsWithUndo(lane, [session, ...collectDesktopSessionDescendants(app.sessions(), session.id)]));
  }

  function handleSessionRowPress(
    session: Session,
    event: PressEvent,
    options?: { rowKey?: string; markViewed?: boolean; allowDoubleClick?: boolean },
  ) {
    if (options?.rowKey && sidebarDrag.consumeClick(options.rowKey)) {
      sessionDoubleClick.reset();
      desktopClearSidebarEnterRename();
      return;
    }
    if (options?.markViewed !== false) {
      const scopeKey = attentionScopeKey();
      if (scopeKey) attentionStore().markSessionViewed(scopeKey, session.id);
    }
    const allowDoubleClick = options?.allowDoubleClick !== false;
    const isDoubleClick = allowDoubleClick
      ? recordDesktopPressDoubleClick(sessionDoubleClick, session.id, event)
      : (sessionDoubleClick.reset(), false);
    if (isDoubleClick && props.onOpenMiniChat && session.directory) {
      desktopClearSidebarEnterRename();
      props.onOpenMiniChat(session);
      return;
    }
    const clickedScope: DesktopSidebarFocusScope | null = options?.rowKey
      ? options.rowKey.startsWith('pin:')
        ? 'pinned'
        : options.rowKey.startsWith('ses:')
          ? 'project'
          : null
      : null;
    if (clickedScope) {
      pendingFocusScope = { sessionId: session.id, scope: clickedScope };
    }
    try {
      desktopOpenSession(session);
      if (!untracked(desktopState.renamingSessionId)) {
        desktopArmSidebarEnterRename(
          localSessionEntityKey(session.id),
          options?.rowKey ?? null,
          untracked(desktopState.sidebarView),
        );
      }
      if (clickedScope) {
        preferredFocusScope = {
          sessionId: session.id,
          scope: clickedScope,
          focusRevision: untracked(desktopState.sidebarFocusRevision),
        };
      }
    } finally {
      pendingFocusScope = null;
    }
  }

  async function toggleLocalSessionPinned(sessionId: string, currentlyPinned?: boolean) {
    const lane = hostLane.lane();
    if (!lane?.current()) return;
    await runInWindow(() => toggleDesktopSessionPinned(lane, sessionId, currentlyPinned));
  }

  function showSessionContextMenu(
    session: Session,
    at?: Point,
    options?: { settled?: boolean; taskView?: boolean },
  ) {
    sessionDoubleClick.reset();
    desktopClearSidebarEnterRename();
    if (!isDesktopAvailable) return;
    const isSettledRow = options?.settled === true;
    const isTaskView = options?.taskView === true || isSettledRow;
    const pinned = untracked(allPinnedSessionIds).has(session.id);
    const scopeKey = attentionScopeKey();
    const att = attentionStore();
    const unread = scopeKey ? (att.snapshot(scopeKey).unseenBySession[session.id] ?? 0) > 0 : false;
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
        onSelect: () => { void toggleLocalSessionPinned(session.id, pinned); },
      },
      !session.parentID && {
        label: unread ? t('sessions.sidebar.session.menu.markRead') : t('sessions.sidebar.session.menu.markUnread'),
        icon: menuIcon(unread ? 'mail-open' : 'mail'),
        onSelect: () => {
          const liveScopeKey = attentionScopeKey();
          if (!liveScopeKey) return;
          const liveAtt = attentionStore();
          if (unread) liveAtt.markSessionViewed(liveScopeKey, session.id);
          else liveAtt.markSessionUnread(liveScopeKey, session.id);
        },
      },
      {
        label: t('sessions.sidebar.session.menu.rename'),
        icon: menuIcon('pencil-ai'),
        onSelect: () => {
          beginInlineRename(localRenameTarget(session));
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
        disabled: !session.directory || syncing,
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
    const result = await runInWindow(() => showNativeConfirm({
      title: t('sessions.sidebar.project.actions.closeProject'),
      description: t('mobile.projects.closeConfirmMessage', { title: project.name }),
      actions: [
        { id: 'close', label: t('mobile.sessions.confirmRemoveProject'), role: 'destructive' },
        { id: 'cancel', label: t('sessions.sidebar.dialogs.cancel'), role: 'cancel' },
      ],
    }));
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
    const willCollapse = !next.has(projectId);
    if (willCollapse) next.add(projectId);
    else next.delete(projectId);
    setCollapsedProjects(next);
    if (untracked(legacyRemoteEnabled)) {
      remoteSidebar.saveHubProjectLayoutCollapsed({ [projectId]: willCollapse });
    }
  }

  const collapseAllProjects = () => {
    const allIds = [
      ...app.projects().map(item => item.id),
      ...mergedRemoteProjects().map(item => item.entry.project.id),
    ];
    setCollapsedProjects(new Set(allIds));
    if (allIds.length > 0 && untracked(legacyRemoteEnabled)) {
      remoteSidebar.saveHubProjectLayoutCollapsed(Object.fromEntries(allIds.map(id => [id, true])));
    }
  };
  const expandAllProjects = () => {
    const prevCollapsed = [...desktopState.collapsedProjects()];
    setCollapsedProjects(new Set());
    if (prevCollapsed.length > 0 && untracked(legacyRemoteEnabled)) {
      remoteSidebar.saveHubProjectLayoutCollapsed(Object.fromEntries(prevCollapsed.map(id => [id, false])));
    }
  };

  function handleOpenRemoteSession(target: RemoteProjectSessionTarget, entry: RemoteProjectEntry) {
    desktopOpenSession(buildRemoteSessionChatTarget(target, entry));
  }

  function handleNewRemoteSession(draft: RemoteProjectDraftTarget) {
    if (props.onNewRemoteSession) {
      props.onNewRemoteSession(draft);
      return;
    }
    // Opens the centered draft (no eager POST /api/session); the session is created on first send.
    desktopOpenNewSession(draft.project, draft.directory, undefined, draft);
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

  function DesktopInlineRenameInput(renameProps: { target: () => DesktopRenameTarget; fullWidth?: boolean }) {
    const pending = () => isSmartTitlePending(renameProps.target().entityKey);
    const smartTitleLabel = () => t('sessions.sidebar.session.rename.smartTitle');
    return (
      <View style={{ ...(renameProps.fullWidth ? { width: '100%' } : { flex: 1 }), minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Input
          testID="desktop-session-rename-input"
          value={desktopState.renameDraft()}
          onChange={e => desktopState.renameDraft.set(e.value)}
          disabled={pending()}
          onSubmit={() => { void commitRename(renameProps.target()); }}
          onBlur={() => { void commitRename(renameProps.target()); }}
          captureKeys={['escape']}
          onKeyDown={e => {
            if (e.key === 'Escape' && !pending()) {
              desktopState.renamingSessionId.set(null);
              desktopState.renameDraft.set('');
            }
          }}
          autoFocus
          style={{
            flex: 1,
            minWidth: 0,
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
        <View
          testID="desktop-session-smart-title"
          role="button"
          accessible
          focusable={false}
          disabled={pending()}
          accessibilityLabel={smartTitleLabel()}
          accessibilityState={{ disabled: pending() }}
          tooltip={smartTitleLabel()}
          style={desktopIconButtonStyle('ghost', 'sm')}
          hoverStyle={desktopButtonHoverStyle('ghost')}
          onPress={() => { void smartRename(renameProps.target()); }}
        >
          <If when={pending()} else={<Icon name="pencil-ai" size={16} color={p().foreground} />}>
            <DesktopSpinner size={14} />
          </If>
        </View>
      </View>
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

  const assistantShortcutLabel = () =>
    formatDesktopShortcutDisplay(getEffectiveDesktopShortcutCombo('switch_assistant_1'));
  const assistantHintSlot = () =>
    desktopModHintsVisible() && app.bots().length > 0 && assistantShortcutLabel() ? 1 : null;

  function DesktopSessionSlotBadge(badgeProps: {
    slot: () => number | null;
    right: number;
    top?: number;
    centered?: boolean;
    format?: (slot: number) => string;
    testIDPrefix?: string;
  }) {
    const label = (slot: number) => (badgeProps.format ?? formatSlotBadge)(slot);
    const testID = (slot: number) => (badgeProps.testIDPrefix ?? 'desktop-session-slot-') + slot;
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
              <View testID={testID(n())}>
                <DesktopShortcutKbd shortcut={label(n())} variant="hint" />
              </View>
            </View>
          ) : (
            <View
              testID={testID(n())}
              style={{ position: 'absolute', right: badgeProps.right, top: badgeProps.top ?? 6, zIndex: 3, pointerEvents: 'none' }}
            >
              <DesktopShortcutKbd shortcut={label(n())} variant="hint" />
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
              void toggleLocalSessionPinned(actionProps.session().id, actionProps.pinned());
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

  function DesktopSettledTaskRow(rowProps: { session: () => Session }) {
    const sessionId = computed(() => rowProps.session().id);
    const [hovered, setHovered] = createRowHover(sessionId);
    const isActive = computed(() => activeEntityFlags.has(localSessionEntityKey(sessionId())));
    const isRenaming = computed(() => renamingSessionFlags.has(localSessionEntityKey(sessionId())));
    const pinned = computed(() => pinnedEntityFlags.has(localSessionEntityKey(sessionId())));
    const isTitleGenerating = createSessionTitleGeneratingSignal(rowProps.session);
    const slot = computed(() => (desktopModHintsVisible() ? desktopSessionSlotNumber(sessionId(), desktopVisibleSessionSlots()) : null));
    const project = computed(() => resolveProjectForSession(rowProps.session()));
    const projectLabel = computed(() => resolveProjectLabelForSession(rowProps.session(), project()));
    const activityAt = computed(() => sessionActivityAt(rowProps.session()));
    const settledSourceDevice = computed(() => {
      const s = rowProps.session();
      const fields = readSessionSourceDeviceFields(s);
      return resolveSessionListSourceDeviceLabel({
        sourceDeviceName: effectiveResolveSourceDeviceName(s) ?? fields.sourceDeviceName,
        sourceDeviceId: fields.sourceDeviceId,
        isRemote: false,
        verifiedDeviceNames: effectiveVerifiedDeviceNames(),
        context: effectiveSourceDeviceContext(),
      });
    });
    const showHoverActions = () => hovered() && !isRenaming() && !desktopModHintsVisible();
    const hoverDisabled = () =>
      isRenaming() || sidebarDrag.dragging() || desktopModHintsVisible() || !desktopState.sidebarOpen();
    const hoverCard = createSessionHoverCardController(sessionId, hoverDisabled);
    const titleColor = () =>
      isActive()
        ? p().sidebarInk
        : p().sidebarMutedForeground;
    const timeColor = () => desktopColorWithAlpha(p().sidebarMutedForeground, 0.70);
    const onSettledPress = (e: PressEvent) => {
      hoverCard.close();
      handleSessionRowPress(rowProps.session(), e, { rowKey: `settled:${sessionId()}`, markViewed: false });
    };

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
        <If when={!isRenaming()} else={() => <DesktopInlineRenameInput target={() => localRenameTarget(rowProps.session())} />}>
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
              onPress={onSettledPress}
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
              <If when={settledSourceDevice()}>
                {device => (
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 2,
                      minWidth: 0,
                      flexShrink: 1,
                      maxWidth: '34%',
                    }}
                  >
                    <Icon name="computer" size={10} color={timeColor()} style={{ flexShrink: 0 }} />
                    <Text
                      testID={`desktop-settled-source-device-${sessionId()}`}
                      style={{
                        minWidth: 0,
                        flexShrink: 1,
                        fontSize: 10,
                        lineHeight: 14,
                        color: timeColor(),
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {device()}
                    </Text>
                  </View>
                )}
              </If>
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
                      {formatSidebarRelativeTime(activityAt())}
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
            time: formatSidebarRelativeTime(activityAt()),
          })
        }
        projectBadge={renderHoverProjectBadge}
      />
    );
  }

  function localTreeSubtitle(session: Session): DesktopSidebarSessionSubtitle | null {
    const project = resolveProjectForSession(session);
    const owner = projectOwnership().bySessionId.get(session.id);
    const rawDir = session.directory?.trim();
    const dirKey = rawDir ? normalizePath(rawDir) : '';
    return resolveDesktopProjectSessionSubtitle({
      session,
      projectPath: project?.path,
      projectPaths: project ? getWorkspacePaths(project) : undefined,
      projectLabel: resolveProjectLabelForSession(session, project),
      ownerKind: owner?.kind,
      indexedCheckout: dirKey ? sessionIndexCheckouts().get(dirKey) : undefined,
      liveBranch: dirKey ? dirBranches.read(dirKey) : undefined,
    });
  }

  function localTaskSubtitle(session: Session): DesktopSidebarSessionSubtitle | null {
    const project = resolveProjectForSession(session);
    const owner = projectOwnership().bySessionId.get(session.id);
    const rawDir = session.directory?.trim();
    const dirKey = rawDir ? normalizePath(rawDir) : '';
    return resolveDesktopTaskSessionSubtitle({
      session,
      projectPath: project?.path,
      projectPaths: project ? getWorkspacePaths(project) : undefined,
      projectLabel: resolveProjectLabelForSession(session, project),
      ownerKind: owner?.kind,
      indexedCheckout: dirKey ? sessionIndexCheckouts().get(dirKey) : undefined,
      liveBranch: dirKey ? dirBranches.read(dirKey) : undefined,
    });
  }

  function hasLocalBranchLabel(session: Session): boolean {
    return localTreeSubtitle(session) !== null;
  }

  function renderSwarmOrRemoteBadge(entry: () => RemoteProjectEntry, size = 14) {
    return (
      <If
        when={isSwarmRemoteTarget(entry().target)}
        else={() => remoteSidebar.renderProjectBadge(entry, size)}
      >
        <Icon
          name={
            configuredProjectIcon(entry().project.icon ?? undefined) ??
            (getWorkspacePaths(entry().project).length > 1 ? 'folders' : 'folder-open')
          }
          size={size}
          color={p().mutedForeground}
        />
      </If>
    );
  }

  function UnifiedProjectBadge(badgeProps: { project: () => UnifiedProjectRecord; size: number; fallbackSize?: number }) {
    const local = computed(() => {
      const origin = badgeProps.project().origin;
      return origin.kind === 'local' ? origin.project : undefined;
    });
    const remoteEntry = computed(() => {
      const origin = badgeProps.project().origin;
      return origin.kind === 'remote' ? origin.entry : undefined;
    });
    return (
      <If
        when={remoteEntry()}
        else={() => <DesktopProjectBadgeIcon project={local} size={badgeProps.size} fallbackSize={badgeProps.fallbackSize} />}
      >
        {entry => renderSwarmOrRemoteBadge(entry, badgeProps.size)}
      </If>
    );
  }

  function UnifiedSessionBadge(badgeProps: {
    item: () => UnifiedSessionRecord;
    size: number;
    details?: DesktopSessionHoverModel;
  }) {
    const remoteEntry = computed(() => {
      const origin = badgeProps.item().origin;
      return origin.kind === 'remote' ? origin.entry : undefined;
    });
    const project = computed(() => {
      if (badgeProps.details) return badgeProps.details.project;
      const origin = badgeProps.item().origin;
      return origin.kind === 'local' ? resolveProjectForSession(origin.session) : undefined;
    });
    return (
      <If
        when={remoteEntry()}
        else={() => <DesktopProjectBadgeIcon project={project} size={badgeProps.size} />}
      >
        {entry => renderSwarmOrRemoteBadge(entry, badgeProps.size)}
      </If>
    );
  }

  const hoverPrefetchTimer = createTimeout();
  const rowEnv: DesktopSidebarRowEnv = {
    alive: () => alive(),
    sidebarOpen: () => desktopState.sidebarOpen(),
    dragging: () => sidebarDrag.dragging(),
    modHintsVisible: () => desktopModHintsVisible(),
    supportsHoverMask: desktopSupportsHoverActionMask(),
    canDragProjects: () => canDragProjects(),
    isProjectCollapsed: projectId => collapsedProjectFlags.has(projectId),
    isLocalProjectLoadingMore: projectId => loadingMoreProjectIds.has(projectId),
    isActive: entityKey => activeEntityFlags.has(entityKey),
    isBusy: entityKey => busyEntityFlags.has(entityKey),
    isUnread: entityKey => unreadEntityFlags.has(entityKey),
    isPinned: entityKey => pinnedEntityFlags.has(entityKey),
    isRenaming: item => renamingSessionFlags.has(item.entityKey),
    slotNumber: item => {
      const key = toUnifiedSessionSlotKey(item);
      return key ? desktopSessionSlotNumber(key, desktopVisibleSessionSlots()) : null;
    },
    blockingState: item =>
      item.origin.kind === 'local'
        ? readProjectsBlocking(sidebar.blockingByDirectory(), item.directory, item.sessionId)
        : NO_BLOCKING,
    runStartedAt: item => {
      const liveStart = runStartTimes.read(item.entityKey);
      if (item.origin.kind !== 'local') return liveStart;
      const persistedStart = readSessionBusyChangedAt(item.origin.session);
      return liveStart !== undefined && persistedStart !== undefined
        ? Math.min(liveStart, persistedStart)
        : (persistedStart ?? liveStart);
    },
    resolveTaskProjectLabel: item =>
      item.origin.kind === 'local'
        ? resolveProjectLabelForSession(item.origin.session, resolveProjectForSession(item.origin.session))
        : (item.projectLabel ?? ''),
    resolveTaskSubtitle: item => {
      if (item.origin.kind === 'local') return localTaskSubtitle(item.origin.session);
      const branch = formatDesktopTaskBranchLabel(item.branch ?? '', item.projectLabel);
      if (branch) return { kind: 'branch', label: branch };
      return item.worktreeLabel ? { kind: 'worktree', label: item.worktreeLabel } : null;
    },
    resolveTreeSubtitle: item => {
      if (item.origin.kind === 'local') return localTreeSubtitle(item.origin.session);
      if (item.branch) return { kind: 'branch', label: item.branch };
      return item.worktreeLabel ? { kind: 'worktree', label: item.worktreeLabel } : null;
    },
    acquireDirBranchProbe: (item, mode) => {
      const origin = item.origin;
      if (origin.kind !== 'local') return undefined;
      const lane = hostLane.lane();
      if (!desktopState.sidebarOpen() || !lane?.current()) return undefined;
      const session = origin.session;
      if (readSessionBranch(session)) return undefined;
      const rawDir = session.directory?.trim();
      if (!rawDir) return undefined;
      const key = normalizePath(rawDir);
      if (sessionIndexCheckouts().has(key)) return undefined;
      if (mode === 'tree') {
        const owner = resolveProjectForSession(session);
        if (owner && key === normalizePath(owner.path)) return undefined;
      }
      return untracked(() => dirBranchProbes.acquire(rawDir));
    },
    formatTime: formatSidebarRelativeTime,
    hoverActionMask,
    sessionOverlayMask,
    rowDragHandlers: (scopeKey, rowKey) => sidebarDrag.rowHandlers(scopeKey, rowKey),
    dropEdgeFor: rowKey => sidebarDrag.dropEdgeFor(rowKey),
    cancelDrag: () => sidebarDrag.cancel(),
    consumeDragClick: rowKey => sidebarDrag.consumeClick(rowKey),
    onToggleProject: project => {
      if (project.origin.kind === 'local') desktopState.activeProjectId.set(project.id);
      toggleProjectCollapsed(project.id);
    },
    onNewProjectSession: project => {
      const origin = project.origin;
      if (origin.kind === 'local') desktopOpenNewSession(origin.project, origin.project.path);
      else if (isSwarmRemoteTarget(origin.entry.target)) {
        if (props.swarmCatalog?.offline() || !origin.entry.online) return;
        const proj = swarmProjection();
        const source = proj.remoteProjectById.get(project.id);
        const location = proj.locationByRemoteProjectId.get(project.id);
        if (source) handleNewRemoteSession(buildSwarmProjectDraftTarget(source, location));
      } else remoteSidebar.newSession(origin.entry);
    },
    onReconnectProject: project => {
      if (project.origin.kind === 'remote') {
        if (isSwarmRemoteTarget(project.origin.entry.target)) void props.swarmCatalog?.refresh();
        else void remoteSidebar.reconnectHost(project.origin.entry);
      }
    },
    onShowProjectMenu: (project, at) => {
      const origin = project.origin;
      if (origin.kind === 'local') {
        showProjectContextMenu(origin.project, at);
        return;
      }
      if (isSwarmRemoteTarget(origin.entry.target)) {
        if (!isDesktopAvailable) return;
        const proj = swarmProjection();
        const source = proj.remoteProjectById.get(project.id);
        const location = proj.locationByRemoteProjectId.get(project.id);
        const items: (MenuItem | false | null | undefined)[] = [
          origin.entry.online && !!source && {
            label: t('sessions.sidebar.project.actions.newSession'),
            onSelect: () => {
              handleNewRemoteSession(buildSwarmProjectDraftTarget(source, location));
            },
          },
          {
            label: t('sessions.sidebar.project.actions.syncSessions'),
            onSelect: () => {
              void props.swarmCatalog?.refresh();
            },
          },
        ];
        void Menu.popup(items, at);
        return;
      }
      remoteSidebar.showProjectContextMenu(origin.entry, origin.status, at);
    },
    onShowMoreProject: project => {
      if (project.origin.kind === 'remote') {
        if (isSwarmRemoteTarget(project.origin.entry.target)) {
          handleShowMoreSwarmProject(project.id);
        } else {
          remoteSidebar.handleShowMore(project.id);
        }
        return;
      }
      handleShowMoreLocalProject(project.origin.project);
    },
    onShowFewerProject: project => {
      if (project.origin.kind === 'remote') {
        if (isSwarmRemoteTarget(project.origin.entry.target)) {
          handleShowFewerSwarmProject(project.id);
        } else {
          remoteSidebar.handleShowFewer(project.id);
        }
        return;
      }
      handleShowFewerLocalProject(project.origin.project);
    },
    onOpenSession: (item, event, options) => {
      hoverPrefetchTimer.clear();
      const origin = item.origin;
      if (origin.kind === 'local') {
        handleSessionRowPress(origin.session, event, {
          rowKey: options.rowKey,
          markViewed: true,
          allowDoubleClick: options.allowDoubleClick,
        });
        return;
      }
      sessionDoubleClick.reset();
      desktopClearSidebarEnterRename();
      const clickedScope: DesktopSidebarFocusScope | null = options.rowKey
        ? (options.rowKey.startsWith('pin:') ? 'pinned' : 'project')
        : null;
      if (clickedScope) {
        pendingFocusScope = { sessionId: item.orderId, scope: clickedScope };
      }
      try {
        if (isSwarmRemoteTarget(origin.entry.target)) {
          desktopOpenSession(buildSwarmSessionChatTarget({ entry: origin.entry, row: origin.row }));
          void props.swarmCatalog?.mutateCatalog({
            action: 'setReadWatermark',
            sid: origin.row.id,
            watermark: Math.max(origin.row.activity, Date.now()),
          });
          if (swarmProjection().statusProjection.unreadEntityKeys.has(item.entityKey)) {
            void props.swarmCatalog?.mutateCatalog({
              action: 'setManualUnread',
              sid: origin.row.id,
              unread: false,
            });
          }
        } else {
          remoteSidebar.openSession(origin.entry, origin.row, origin.orderedRows);
        }
        if (origin.online && origin.entry.target && !isSwarmRemoteTarget(origin.entry.target) && !untracked(desktopState.renamingSessionId)) {
          desktopArmSidebarEnterRename(
            item.entityKey,
            options.rowKey,
            untracked(desktopState.sidebarView),
          );
        }
        if (clickedScope) {
          preferredFocusScope = {
            sessionId: item.orderId,
            scope: clickedScope,
            focusRevision: untracked(desktopState.sidebarFocusRevision),
          };
        }
      } finally {
        pendingFocusScope = null;
      }
    },
    onPrefetchSession: item => {
      hoverPrefetchTimer.clear();
      if (!item) return;
      if (item.origin.kind === 'local') {
        const target = {
          kind: 'session' as const,
          id: item.origin.session.id,
          directory: item.origin.session.directory,
          title: item.origin.session.title,
        };
        hoverPrefetchTimer.schedule(() => {
          if (!alive() || desktopState.activeChat()?.id === target.id) return;
          prefetchSessionHistory(target);
        }, 65);
        return;
      }
      if (!item.origin.entry.online || !item.origin.entry.target || isSwarmRemoteTarget(item.origin.entry.target)) return;
      const target = {
        kind: 'session' as const,
        id: item.origin.row.id,
        directory: item.origin.row.directory,
        title: item.origin.row.title,
        remote: item.origin.entry.target,
      };
      hoverPrefetchTimer.schedule(() => {
        const active = desktopState.activeChat();
        if (!alive() || (active?.id === target.id && active.remote?.hostId === target.remote.hostId)) return;
        prefetchSessionHistory(target);
      }, 65);
    },
    onToggleSessionPin: (item, pinned) => {
      const origin = item.origin;
      if (origin.kind === 'local') void toggleLocalSessionPinned(origin.session.id, pinned);
      else if (isSwarmRemoteTarget(origin.entry.target)) {
        void props.swarmCatalog?.mutateCatalog({
          action: 'setPinned',
          sid: origin.row.id,
          pinned: !pinned,
          ...(!pinned ? { pinnedAt: Date.now() } : {}),
        });
      } else void remoteSidebar.togglePin(origin.entry, origin.row, pinned);
    },
    onArchiveSession: (item, options) => {
      const origin = item.origin;
      if (origin.kind === 'remote') {
        if (isSwarmRemoteTarget(origin.entry.target)) {
          void props.swarmCatalog?.mutateCatalog({
            action: options.taskView ? 'setTaskArchive' : 'setProjectArchive',
            sid: origin.row.id,
            archivedAt: Date.now(),
          });
          return;
        }
        void remoteSidebar.archiveSession(origin.entry, origin.row);
        return;
      }
      if (options.taskView && sessionIndexSupportsTaskSettle()) void setTaskSessionSettled(origin.session, true);
      else void archiveSession(origin.session);
    },
    onShowSessionMenu: (item, pinned, at, options) => {
      const origin = item.origin;
      if (origin.kind === 'local') {
        showSessionContextMenu(origin.session, at, { taskView: options?.taskView });
        return;
      }
      if (isSwarmRemoteTarget(origin.entry.target)) {
        desktopClearSidebarEnterRename();
        if (!isDesktopAvailable) return;
        const unread = swarmProjection().statusProjection.unreadEntityKeys.has(item.entityKey);
        const items: (MenuItem | false | null | undefined)[] = [
          {
            label: pinned ? t('sessions.sidebar.session.menu.unpin') : t('sessions.sidebar.session.menu.pin'),
            onSelect: () => {
              void props.swarmCatalog?.mutateCatalog({
                action: 'setPinned',
                sid: origin.row.id,
                pinned: !pinned,
                ...(!pinned ? { pinnedAt: Date.now() } : {}),
              });
            },
          },
          {
            label: unread ? t('sessions.sidebar.session.menu.markRead') : t('sessions.sidebar.session.menu.markUnread'),
            onSelect: () => {
              void props.swarmCatalog?.mutateCatalog({
                action: 'setManualUnread',
                sid: origin.row.id,
                unread: !unread,
              });
            },
          },
          origin.entry.online && {
            label: t('sessions.sidebar.session.menu.rename'),
            onSelect: () => {
              desktopState.renameDraft.set(origin.row.title || '');
              desktopState.renamingSessionId.set(item.entityKey);
            },
          },
          { type: 'separator' },
          {
            label: t('sessions.sidebar.bulkActions.archive'),
            onSelect: () => {
              void props.swarmCatalog?.mutateCatalog({
                action: options?.taskView ? 'setTaskArchive' : 'setProjectArchive',
                sid: origin.row.id,
                archivedAt: Date.now(),
              });
            },
          },
          {
            label: t('sessions.sidebar.bulkActions.delete'),
            destructive: true,
            onSelect: () => {
              void showNativeConfirm({
                title: t('sessions.sidebar.dialogs.deleteSession.title'),
                description: t('sessions.sidebar.dialogs.deleteSession.single', {
                  sessionTitle: origin.row.title || t('sessions.switcher.draftTitle'),
                }),
                actions: [
                  { id: 'delete', label: t('sessions.sidebar.bulkActions.delete'), role: 'destructive' },
                  { id: 'cancel', label: t('sessions.sidebar.dialogs.cancel'), role: 'cancel' },
                ],
              }).then(async result => {
                if (!alive() || result.action !== 'delete') return;
                const ok = await props.swarmCatalog?.mutateCatalog({
                  action: 'deleteSession',
                  sid: origin.row.id,
                });
                if (ok) {
                  const cur = untracked(desktopState.activeChat);
                  if (cur?.kind === 'session' && cur.remote && isSwarmRemoteTarget(cur.remote) && cur.id === origin.row.id) {
                    desktopState.activeChat.set(null);
                  }
                }
              });
            },
          },
        ];
        void Menu.popup(items, at);
        return;
      }
      remoteSidebar.showSessionContextMenu(origin.entry, origin.row, pinned, at);
    },
    resolveHoverDetails: (item, options) => {
      const origin = item.origin;
      if (origin.kind === 'local') {
        return resolveSessionHoverDetails(origin.session, {
          project: resolveProjectForSession(origin.session),
          projectLabel: options.projectLabel,
          time: options.time,
          branch: options.branch,
        });
      }
      return remoteSidebar.resolveHoverDetails(origin.entry, origin.row, origin.hostName, options.projectLabel, formatSidebarRelativeTime);
    },
    renderProjectIcon: (project, size) => <UnifiedProjectBadge project={project} size={size} fallbackSize={14} />,
    renderSessionProjectBadge: (item, size) => <UnifiedSessionBadge item={item} size={size} />,
    renderHoverProjectBadge: (item, details) => <UnifiedSessionBadge item={item} size={14} details={details} />,
    renderInlineRename: (item, fullWidth) => (
      <DesktopInlineRenameInput target={() => renameTargetFromUnifiedItem(item())} fullWidth={fullWidth} />
    ),
    renderSlotBadge: (slot, options) => <DesktopSessionSlotBadge slot={slot} {...options} />,
    renderRunElapsed: (startedAt, active) => (
      <DesktopTaskRunElapsed startedAt={startedAt} active={active} color={() => p().info} />
    ),
  };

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
      onTouchStartCapture={() => {
        desktopClearSidebarEnterRename();
      }}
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
        backgroundColor: 'transparent',
      }}
    >
      <View
        style={{
          flex: 1,
          height: '100%',
          position: 'relative',
          ...desktopGlassSidebarStyle(16),
          overflow: 'hidden',
          flexDirection: 'column',
        }}
      >
      <DesktopChromeSlot
        slot="sidebar.backdrop"
        active={() => desktopState.sidebarOpen()}
        containerStyle={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, overflow: 'hidden', pointerEvents: 'none', zIndex: 0 }}
      />
      <DesktopSidebarTopBar />
      <DesktopChromeSlot
        slot="sidebar.top-canopy"
        active={() => desktopState.sidebarOpen()}
        containerStyle={{ position: 'relative', width: '100%', flexShrink: 0 }}
      />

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
              onFocus={() => desktopClearSidebarEnterRename()}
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
          <If when={hasUnreadSchedules()}>
            <View testID="desktop-nav-schedules-unread" accessibilityLabel={t('sessions.sidebar.session.status.unread')} style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p().sessionUnread }} />
          </If>
        </Button>

        <If when={app.botsEnabled() || app.bots().length > 0}>
          <Button
            testID="desktop-nav-assistants"
            style={{ position: 'relative', ...navBtnStyle(desktopState.activeMainTab() === 'assistant') }}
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
                    style={{ flexShrink: 0, alignItems: 'center', justifyContent: 'center', opacity: assistantHintSlot() ? 0 : 1 }}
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
                  opacity: assistantHintSlot() ? 0 : 1,
                }}
              >
                <Text style={{ fontSize: 10, fontWeight: '600', color: '#FFFFFF' }}>
                  {assistantUnreadCount() > 99 ? '99+' : String(assistantUnreadCount())}
                </Text>
              </View>
            </If>
            <DesktopSessionSlotBadge
              slot={assistantHintSlot}
              format={assistantShortcutLabel}
              testIDPrefix="desktop-assistant-slot-"
              right={8}
              centered
            />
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
        onScroll={e => {
          if (Math.abs(Math.max(0, e.offset.y) - sidebarDrag.scrollOffset()) > 0.5) {
            dismissActiveSessionHoverCard();
          }
          sidebarDrag.onScroll(e);
        }}
        onScrollDragStart={() => {
          dismissActiveSessionHoverCard();
          sidebarDrag.onScrollDragStart();
        }}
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
                {row => <DesktopUnifiedProjectHeaderRow project={() => row().project} rowKey={() => row().key} env={rowEnv} />}
              </If>
              <If when={asSessionRow(item())}>
                {row => (
                  <DesktopUnifiedSessionRow
                    item={() => row().item}
                    depth={() => row().depth}
                    rowKey={() => row().key}
                    dragScope={() => row().dragScope}
                    env={rowEnv}
                  />
                )}
              </If>
              <If when={asProjectFooter(item())}>
                {row => <DesktopUnifiedProjectFooterRow project={() => row().project} mode={() => row().mode} env={rowEnv} />}
              </If>
              <If when={asTaskCard(item())}>
                {row => (
                  <DesktopUnifiedTaskCardRow
                    item={() => row().item}
                    rowKey={() => row().key}
                    dragScope={() => row().dragScope}
                    env={rowEnv}
                  />
                )}
              </If>
              <If when={emptyStateView(item()) === 'projects'}>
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
                  <DesktopConnectingState
                    size="compact"
                    testID="desktop-sidebar-projects-connecting"
                    title={t('remoteProjects.state.connecting')}
                  />
                </If>
              </If>
              <If when={emptyStateView(item()) === 'tasks'}>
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
                  <DesktopConnectingState
                    size="compact"
                    testID="desktop-sidebar-tasks-connecting"
                    title={t('remoteProjects.state.connecting')}
                  />
                </If>
              </If>
            </SessionListAnimatedRow>
          );
        }}
      </List>

      {/* Settled Tasks Shelf pinned outside main list directly above SidebarFooter */}
      <If when={desktopState.sidebarView() === 'tasks'}>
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
              if (!settledTaskSessions().length) return desktopOpenSettings({ page: 'archived-sessions' });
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
              {settledTaskSessions().length ? String(settledTaskSessions().length) : ''}
            </Text>
          </Button>
          <If when={desktopState.settledShelfOpen() && settledTaskSessions().length > 0}>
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
                const next = Math.max(0, e.offset.y);
                if (Math.abs(next - settledScrollOffset) > 0.5) {
                  dismissActiveSessionHoverCard();
                }
                settledScrollOffset = next;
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
            <Button testID="desktop-sidebar-all-archives" onPress={() => desktopOpenSettings({ page: 'archived-sessions' })}
              style={{ paddingHorizontal: 8, paddingVertical: 5, borderRadius: 8 }} hoverStyle={{ backgroundColor: p().hover }}>
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('settings.yuri.archivedSessions.actions.view')}</Text>
            </Button>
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
            if (item.kind === 'project-header') return item.project.label;
            if (item.kind === 'session-row' || item.kind === 'task-card') {
              return item.item.title || t('sessions.switcher.draftTitle');
            }
            return '';
          });
          const dragProject = computed(() => {
            const item = dragItem();
            return item?.kind === 'project-header' ? item.project : undefined;
          });
          const dragTaskItem = computed(() => {
            const item = dragItem();
            return item?.kind === 'task-card' ? item.item : undefined;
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
                  when={dragProject()}
                  else={() => (
                    <If when={dragTaskItem()} else={() => <Icon name="chat-thread" size={14} color={p().mutedForeground} />}>
                      {taskItem => <UnifiedSessionBadge item={taskItem} size={14} />}
                    </If>
                  )}
                >
                  {project => <UnifiedProjectBadge project={project} size={14} />}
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
