import { create } from 'zustand';
import { devtools, persist } from 'zustand/middleware';
import type { SidebarSection } from '@/constants/sidebar';
import { createDeferredSafeJSONStorage } from './utils/safeStorage';
import { migrateCompactChatDefaultsForPersistVersion } from './uiStoreMigration';
import {
  SEMANTIC_TYPOGRAPHY,
  getSemanticTypographyBase,
  getTypographyVariable,
  usesMobileTypographyBase,
  type SemanticTypographyKey,
} from '@/lib/typography';
import type { ShortcutCombo } from '@/lib/shortcuts';
import type { DraftStarterRef } from '@/lib/draftStarters';
import { DEFAULT_MONO_FONT, DEFAULT_UI_FONT, type MonoFontOption, type UiFontOption } from '@/lib/fontOptions';
import { getStoredMobileKeyboardMode, type MobileKeyboardMode } from '@/lib/mobileKeyboardMode';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { reorderModelFavorite, toggleModelFavorite } from '@/lib/model-favorites';
import { subscribeSessionSwitchIntent } from '@/lib/sessionSwitchIntent';
import { setIncludeReasoningProjection } from '@/lib/reasoning-projection-client';
import { isCapacitorApp } from '@/lib/platform';
import { useMobileHtmlPreviewStore } from '@/mobile/useMobileHtmlPreviewStore';
import { normalizeLocationStateKey, parseLocationKey } from '@/lib/remote-projects/location';

/** Main column tab. Product exclusive primaries: chat(session) | schedule | assistant | usage. */
export type MainTab = 'chat' | 'git' | 'diff' | 'terminal' | 'files' | 'diagram' | 'schedule' | 'assistant' | 'usage' | 'plugin';
export type UsageInsightsView = 'overview' | 'limits';
export type PendingDiffScope = 'working' | 'staged' | 'turn';
export type RightSidebarTab = 'git' | 'files' | 'browser';
export type ContextPanelMode = 'diff' | 'file-diff' | 'file' | 'context' | 'chat' | 'preview' | 'browser' | 'btw';
export type UserMessageRenderingMode = 'markdown' | 'plain';
type SelectorOpenOptions = { instant?: boolean };
export type ChatRenderMode = 'sorted' | 'live';
export type ActivityRenderMode = 'collapsed' | 'summary';
export type SessionRetentionAction = 'archive' | 'delete';
export type TimeFormatPreference = 'auto' | '12h' | '24h';
export type WeekStartPreference = 'auto' | 'sunday' | 'monday';
export type SidebarViewPreference = 'tasks' | 'projects';
export type DesktopWindowControlsPosition = 'auto' | 'left' | 'right';
export type FileEditorKeymap = 'default' | 'vim';
/** Mobile OTA channel preference. null = follow the build-time baked channel. */
export type OtaChannelOverride = 'beta' | 'stable' | null;

function normalizeFileEditorKeymap(value: unknown): FileEditorKeymap {
  return value === 'vim' ? 'vim' : 'default';
}

export type ContextPanelFileNotice = 'turn-diff-outside-workspace';

type ContextPanelTab = {
  id: string;
  mode: ContextPanelMode;
  targetPath: string | null;
  dedupeKey: string;
  label: string | null;
  sessionTitleFallback: string | null;
  readOnly: boolean;
  stagedDiff: boolean;
  diffScope: PendingDiffScope | null;
  diffTargetLine?: number | null;
  diffTurnMessageId: string | null;
  /** Session that owns turn-scoped diffs (nested/subagent panels; not global currentSessionId). */
  diffSessionId: string | null;
  /** Optional explicit repository directory for single-repo diffs inside a multi-path workspace. */
  diffDirectory?: string | null;
  /** Transient notice for a file tab opened via a degraded Changes click path. */
  fileNotice: ContextPanelFileNotice | null;
  touchedAt: number;
};

type ContextPanelTabDescriptor = {
  mode: ContextPanelMode;
  targetPath?: string | null;
  dedupeKey?: string | null;
  label?: string | null;
  sessionTitleFallback?: string | null;
  readOnly?: boolean;
  stagedDiff?: boolean;
  diffScope?: PendingDiffScope | null;
  diffTargetLine?: number | null;
  diffTurnMessageId?: string | null;
  /** Session that owns turn-scoped diffs (nested/subagent panels). */
  diffSessionId?: string | null;
  diffDirectory?: string | null;
  fileNotice?: ContextPanelFileNotice | null;
};

type ContextPanelDirectoryState = {
  isOpen: boolean;
  /** Event-owned compact-layout focus; omitted from persisted layout. */
  activeView?: 'rail' | 'preview';
  expanded: boolean;
  tabs: ContextPanelTab[];
  activeTabId: string | null;
  width: number;
  touchedAt: number;
};

type ContextToolDiffSnapshot = {
  targetPath: string;
  patches: Array<{ path: string; patch: string }>;
  turnMessageId: string | null;
};

/** Session-scoped snapshot of workspace panels that should follow the left chat session. */
type SessionWorkspacePanelState = {
  isRightSidebarOpen: boolean;
  rightSidebarTab: RightSidebarTab;
  contextPanelDirectory: string | null;
  contextPanel: ContextPanelDirectoryState | null;
  contextToolDiff: ContextToolDiffSnapshot | null;
  touchedAt: number;
};

type SessionWorkspacePanelSwitchArgs = {
  previousSessionId: string | null;
  previousDirectory?: string | null;
  nextSessionId: string | null;
  nextDirectory?: string | null;
};

type PendingFileNavigation = {
  path: string;
  line: number;
  column: number;
};

export type MainTabGuard = (nextTab: MainTab, continueNavigation?: () => void) => boolean;
export type EventStreamStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'paused'
  | 'offline'
  | 'error';

const LEGACY_DEFAULT_NOTIFICATION_TEMPLATES = {
  completion: { title: '{agent_name} is ready', message: '{last_message}' },
  error: { title: 'Tool error', message: '{last_message}' },
  question: { title: '{agent_name} needs input', message: '{last_message}' },
  subtask: { title: 'Subtask complete', message: '{last_message}' },
} as const;

const STOCK_NOTIFICATION_TEMPLATES = {
  completion: { title: 'Task completed', message: '{session_name}' },
  error: { title: 'Something went wrong', message: '{session_name}' },
  question: { title: 'Needs your answer', message: '{session_name}' },
  subtask: { title: 'Task completed', message: '{session_name}' },
} as const;

const OLD_SERVER_NOTIFICATION_TEMPLATES = {
  completion: { title: '{agent_name} is ready', message: '{model_name} completed the task' },
  error: { title: 'Tool error', message: '{last_message}' },
  question: { title: 'Input needed', message: '{last_message}' },
  subtask: { title: '{agent_name} is ready', message: '{model_name} completed the task' },
} as const;

const EMPTY_NOTIFICATION_TEMPLATES = {
  completion: { title: '', message: '' },
  error: { title: '', message: '' },
  question: { title: '', message: '' },
  subtask: { title: '', message: '' },
} as const;

const isSameTemplateValue = (
  a: { title: string; message: string } | undefined,
  b: { title: string; message: string }
) => {
  if (!a) return false;
  return a.title === b.title && a.message === b.message;
};

/** Structural stock shape so legacy / stock / old-server literals share one matcher. */
type NotificationTemplateStock = {
  completion: { title: string; message: string };
  error: { title: string; message: string };
  question: { title: string; message: string };
  subtask: { title: string; message: string };
};

const isLegacyDefaultTemplates = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, { title: string; message: string } | undefined>;
  const matches = (stock: NotificationTemplateStock) => (
    isSameTemplateValue(candidate.completion, stock.completion)
    && isSameTemplateValue(candidate.error, stock.error)
    && isSameTemplateValue(candidate.question, stock.question)
    && isSameTemplateValue(candidate.subtask, stock.subtask)
  );
  return (
    matches(LEGACY_DEFAULT_NOTIFICATION_TEMPLATES)
    || matches(STOCK_NOTIFICATION_TEMPLATES)
    || matches(OLD_SERVER_NOTIFICATION_TEMPLATES)
  );
};

const CONTEXT_PANEL_DEFAULT_WIDTH = 600;
const CONTEXT_PANEL_MIN_WIDTH = 300;
const CONTEXT_PANEL_MAX_WIDTH = 1400;
const CONTEXT_PANEL_MAX_TABS = 12;
const SESSION_WORKSPACE_PANEL_MAX = 40;
const CONTEXT_PANEL_MAX_LABEL_LENGTH = 120;
const LEFT_SIDEBAR_MIN_WIDTH = 260;
const RIGHT_SIDEBAR_DEFAULT_WIDTH = 360;
export const RIGHT_SIDEBAR_MIN_WIDTH = 240;
export const RIGHT_SIDEBAR_MAX_WIDTH = 860;
const activeMainTabByRuntime = new Map<string, MainTab>();

const runtimeMemoryKey = (value?: string | null): string => {
  const key = (value ?? getRuntimeKey()).trim();
  return key || 'default';
};

export const normalizeContextPanelDirectoryKey = (value: string): string => {
  if (value.startsWith('yuri-remote-location:')) return normalizeLocationStateKey(value);
  if (!value) return '';

  const raw = value.replace(/\\/g, '/');
  const hadUncPrefix = raw.startsWith('//');
  let normalized = raw.replace(/\/+$/g, '');
  normalized = normalized.replace(/\/+/g, '/');

  if (hadUncPrefix && !normalized.startsWith('//')) {
    normalized = `/${normalized}`;
  }

  if (normalized === '') {
    return raw.startsWith('/') ? '/' : '';
  }

  return normalized;
};

const clampContextPanelWidth = (width: number): number => {
  if (!Number.isFinite(width)) {
    return CONTEXT_PANEL_DEFAULT_WIDTH;
  }

  return Math.min(CONTEXT_PANEL_MAX_WIDTH, Math.max(CONTEXT_PANEL_MIN_WIDTH, Math.round(width)));
};

const normalizeContextTargetPath = (value: string | null | undefined): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  return trimmed.replace(/\\/g, '/');
};

const normalizeContextTabLabel = (value: string | null | undefined): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  return trimmed.length > CONTEXT_PANEL_MAX_LABEL_LENGTH
    ? trimmed.slice(0, CONTEXT_PANEL_MAX_LABEL_LENGTH)
    : trimmed;
};

const normalizePendingDiffScope = (value: unknown): PendingDiffScope | null => {
  return value === 'working' || value === 'staged' || value === 'turn' ? value : null;
};

const normalizeContextDiffTurnMessageId = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed || null;
};

const normalizeContextDiffSessionId = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed || null;
};

const buildDefaultContextPanelTabDedupeKey = (mode: ContextPanelMode, targetPath: string | null): string => {
  if (mode === 'file') {
    return targetPath || mode;
  }

  if (mode === 'preview') {
    return targetPath || mode;
  }

  return mode;
};

const normalizeContextPanelTabDedupeKey = (
  mode: ContextPanelMode,
  targetPath: string | null,
  dedupeKey: string | null | undefined,
): string => {
  if (mode === 'diff' || mode === 'file-diff') {
    return mode;
  }

  if (typeof dedupeKey === 'string') {
    const trimmed = dedupeKey.trim();
    if (trimmed) {
      return trimmed;
    }
  }

  return buildDefaultContextPanelTabDedupeKey(mode, targetPath);
};

const buildContextPanelTabID = (mode: ContextPanelMode, dedupeKey: string): string => {
  return dedupeKey === mode ? mode : `${mode}:${dedupeKey}`;
};

const normalizeContextPanelFileNotice = (value: unknown): ContextPanelFileNotice | null => {
  return value === 'turn-diff-outside-workspace' ? value : null;
};

const createContextPanelTab = (descriptor: ContextPanelTabDescriptor): ContextPanelTab => {
  const normalizedTargetPath = normalizeContextTargetPath(descriptor.targetPath);
  const dedupeKey = normalizeContextPanelTabDedupeKey(
    descriptor.mode,
    normalizedTargetPath,
    descriptor.dedupeKey,
  );
  return {
    id: buildContextPanelTabID(descriptor.mode, dedupeKey),
    mode: descriptor.mode,
    targetPath: normalizedTargetPath,
    dedupeKey,
    label: normalizeContextTabLabel(descriptor.label),
    sessionTitleFallback: normalizeContextTabLabel(descriptor.sessionTitleFallback),
    readOnly: descriptor.readOnly === true,
    stagedDiff: descriptor.stagedDiff === true,
    diffScope: normalizePendingDiffScope(descriptor.diffScope) ?? (descriptor.stagedDiff === true ? 'staged' : 'working'),
    diffTargetLine: typeof descriptor.diffTargetLine === 'number' && Number.isFinite(descriptor.diffTargetLine)
      ? Math.max(1, Math.trunc(descriptor.diffTargetLine))
      : null,
    diffTurnMessageId: normalizeContextDiffTurnMessageId(descriptor.diffTurnMessageId),
    diffSessionId: normalizeContextDiffSessionId(descriptor.diffSessionId),
    diffDirectory: typeof descriptor.diffDirectory === 'string' && descriptor.diffDirectory.trim()
      ? descriptor.diffDirectory.trim()
      : null,
    fileNotice: descriptor.mode === 'file' ? normalizeContextPanelFileNotice(descriptor.fileNotice) : null,
    touchedAt: Date.now(),
  };
};

const clampContextPanelTabs = (tabs: ContextPanelTab[], maxTabs: number, activeTabId: string | null): ContextPanelTab[] => {
  if (tabs.length <= maxTabs) {
    return tabs;
  }

  const tabsByTouch = [...tabs].sort((a, b) => a.touchedAt - b.touchedAt);
  const removable = tabsByTouch.filter((tab) => tab.id !== activeTabId);
  const removeCount = tabs.length - maxTabs;
  if (removeCount <= 0 || removable.length === 0) {
    return tabs.slice(-maxTabs);
  }

  const removeSet = new Set(removable.slice(0, removeCount).map((tab) => tab.id));
  return tabs.filter((tab) => !removeSet.has(tab.id));
};

const sanitizeContextPanelTabs = (tabs: unknown): ContextPanelTab[] => {
  if (!Array.isArray(tabs)) {
    return [];
  }

  const result: ContextPanelTab[] = [];
  const seen = new Set<string>();

  for (const entry of tabs) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }

    const candidate = entry as {
      mode?: unknown;
      targetPath?: unknown;
      dedupeKey?: unknown;
      label?: unknown;
      sessionTitleFallback?: unknown;
      readOnly?: unknown;
      stagedDiff?: unknown;
      diffScope?: unknown;
      diffTargetLine?: unknown;
      diffTurnMessageId?: unknown;
      diffSessionId?: unknown;
      diffDirectory?: unknown;
      fileNotice?: unknown;
      touchedAt?: unknown;
    };

    if (candidate.mode !== 'diff' && candidate.mode !== 'file-diff' && candidate.mode !== 'file' && candidate.mode !== 'context' && candidate.mode !== 'chat' && candidate.mode !== 'preview' && candidate.mode !== 'browser' && candidate.mode !== 'btw') {
      continue;
    }

    const targetPath = normalizeContextTargetPath(typeof candidate.targetPath === 'string' ? candidate.targetPath : null);
    const dedupeKey = normalizeContextPanelTabDedupeKey(
      candidate.mode,
      targetPath,
      typeof candidate.dedupeKey === 'string' ? candidate.dedupeKey : null,
    );
    const id = buildContextPanelTabID(candidate.mode, dedupeKey);
    if (!id || seen.has(id)) {
      continue;
    }

    seen.add(id);
    result.push({
      id,
      mode: candidate.mode,
      targetPath,
      dedupeKey,
      label: normalizeContextTabLabel(typeof candidate.label === 'string' ? candidate.label : null),
      sessionTitleFallback: normalizeContextTabLabel(typeof candidate.sessionTitleFallback === 'string' ? candidate.sessionTitleFallback : null),
      readOnly: candidate.readOnly === true,
      stagedDiff: candidate.stagedDiff === true,
      diffScope: normalizePendingDiffScope(candidate.diffScope) ?? (candidate.stagedDiff === true ? 'staged' : 'working'),
      diffTargetLine: typeof candidate.diffTargetLine === 'number' && Number.isFinite(candidate.diffTargetLine)
        ? Math.max(1, Math.trunc(candidate.diffTargetLine))
        : null,
      diffTurnMessageId: normalizeContextDiffTurnMessageId(candidate.diffTurnMessageId),
      diffSessionId: normalizeContextDiffSessionId(candidate.diffSessionId),
      diffDirectory: typeof candidate.diffDirectory === 'string' && candidate.diffDirectory.trim()
        ? candidate.diffDirectory.trim()
        : null,
      fileNotice: candidate.mode === 'file' ? normalizeContextPanelFileNotice(candidate.fileNotice) : null,
      touchedAt: typeof candidate.touchedAt === 'number' && Number.isFinite(candidate.touchedAt)
        ? candidate.touchedAt
        : Date.now(),
    });
  }

  return result;
};

const resolveActiveContextPanelTabID = (tabs: ContextPanelTab[], activeTabId: string | null): string | null => {
  if (activeTabId && tabs.some((tab) => tab.id === activeTabId)) {
    return activeTabId;
  }

  if (tabs.length === 0) {
    return null;
  }

  return tabs[tabs.length - 1].id;
};

const touchContextPanelState = (prev?: ContextPanelDirectoryState): ContextPanelDirectoryState => {
  if (prev) {
    const tabs = sanitizeContextPanelTabs(prev.tabs);
    const activeTabId = resolveActiveContextPanelTabID(tabs, prev.activeTabId);
    return {
      ...prev,
      tabs,
      activeTabId,
      touchedAt: Date.now(),
    };
  }

  return {
    isOpen: false,
    expanded: false,
    tabs: [],
    activeTabId: null,
    width: CONTEXT_PANEL_DEFAULT_WIDTH,
    touchedAt: Date.now(),
  };
};

const INITIAL_CONTEXT_PANEL: ContextPanelDirectoryState = {
  isOpen: true, activeView: 'rail', expanded: false, tabs: [], activeTabId: null,
  width: CONTEXT_PANEL_DEFAULT_WIDTH, touchedAt: 0,
};

export const getContextPanelState = (
  state: Pick<UIStore, 'contextPanelByDirectory' | 'isRightSidebarOpen'>,
  directory: string,
): ContextPanelDirectoryState | undefined => {
  const key = normalizeContextPanelDirectoryKey(directory.trim());
  if (!key) return undefined;
  return state.contextPanelByDirectory[key]
    ?? (state.isRightSidebarOpen && Object.keys(state.contextPanelByDirectory).length === 0 ? INITIAL_CONTEXT_PANEL : undefined);
};

const focusContextPanelRails = (panels: Record<string, ContextPanelDirectoryState>): Record<string, ContextPanelDirectoryState> => {
  let next = panels;
  for (const [directory, panel] of Object.entries(panels)) {
    if (!panel.isOpen || panel.activeView !== 'preview') continue;
    if (next === panels) next = { ...panels };
    next[directory] = { ...panel, activeView: 'rail' };
  }
  return next;
};

const upsertContextPanelTab = (
  current: ContextPanelDirectoryState,
  descriptor: ContextPanelTabDescriptor,
): ContextPanelDirectoryState => {
  const nextTab = createContextPanelTab(descriptor);
  const existingIndex = current.tabs.findIndex((tab) => tab.id === nextTab.id);
  const tabs = existingIndex === -1
    ? [...current.tabs, nextTab]
    : current.tabs.map((tab, index) => (index === existingIndex
      ? {
          ...tab,
          diffTargetLine: nextTab.diffTargetLine,
          diffTurnMessageId: nextTab.diffTurnMessageId,
          diffSessionId: nextTab.diffSessionId,
          diffDirectory: nextTab.diffDirectory ?? null,
          mode: nextTab.mode,
          targetPath: nextTab.targetPath || tab.targetPath,
          dedupeKey: nextTab.dedupeKey,
          label: nextTab.label,
          sessionTitleFallback: nextTab.sessionTitleFallback || tab.sessionTitleFallback,
          stagedDiff: nextTab.stagedDiff,
          diffScope: nextTab.diffScope,
          readOnly: nextTab.readOnly,
          fileNotice: nextTab.mode === 'file' ? nextTab.fileNotice : null,
          touchedAt: Date.now(),
        }
      : tab));

  const activeTabId = nextTab.id;
  const clampedTabs = clampContextPanelTabs(tabs, CONTEXT_PANEL_MAX_TABS, activeTabId);

  return {
    ...current,
    isOpen: true,
    activeView: 'preview',
    tabs: clampedTabs,
    activeTabId: resolveActiveContextPanelTabID(clampedTabs, activeTabId),
    touchedAt: Date.now(),
  };
};

const closeContextPanelTab = (
  current: ContextPanelDirectoryState,
  tabID: string,
): ContextPanelDirectoryState => {
  const nextTabs = current.tabs.filter((tab) => tab.id !== tabID);
  const nextActiveTabId = current.activeTabId === tabID
    ? (nextTabs[nextTabs.length - 1]?.id ?? null)
    : resolveActiveContextPanelTabID(nextTabs, current.activeTabId);

  return {
    ...current,
    tabs: nextTabs,
    isOpen: current.isOpen && nextTabs.length > 0,
    activeTabId: nextActiveTabId,
    touchedAt: Date.now(),
  };
};

const reorderContextPanelTabs = (
  current: ContextPanelDirectoryState,
  activeTabID: string,
  overTabID: string,
): ContextPanelDirectoryState => {
  if (activeTabID === overTabID) {
    return current;
  }

  const fromIndex = current.tabs.findIndex((tab) => tab.id === activeTabID);
  const toIndex = current.tabs.findIndex((tab) => tab.id === overTabID);
  if (fromIndex === -1 || toIndex === -1) {
    return current;
  }

  const tabs = [...current.tabs];
  const [moved] = tabs.splice(fromIndex, 1);
  if (!moved) {
    return current;
  }

  tabs.splice(toIndex, 0, moved);

  return {
    ...current,
    tabs,
    touchedAt: Date.now(),
  };
};

const setContextPanelTabTargetPath = (
  current: ContextPanelDirectoryState,
  tabID: string,
  targetPath: string,
): ContextPanelDirectoryState => ({
  ...current,
  tabs: current.tabs.map((tab) =>
    tab.id === tabID ? { ...tab, targetPath } : tab,
  ),
});

const sanitizeContextPanelByDirectory = (
  value: unknown,
): Record<string, ContextPanelDirectoryState> => {
  if (!value || typeof value !== 'object') {
    return {};
  }

  const source = value as Record<string, unknown>;
  const next: Record<string, ContextPanelDirectoryState> = {};

  for (const [rawDirectory, rawState] of Object.entries(source)) {
    let directory: string;
    try { directory = normalizeContextPanelDirectoryKey(rawDirectory); } catch { continue; }
    if (!directory || !rawState || typeof rawState !== 'object') {
      continue;
    }

    const candidate = rawState as {
      isOpen?: unknown;
      expanded?: unknown;
      tabs?: unknown;
      activeTabId?: unknown;
      width?: unknown;
      touchedAt?: unknown;
      mode?: unknown;
      targetPath?: unknown;
      dedupeKey?: unknown;
      label?: unknown;
    };

    let tabs = sanitizeContextPanelTabs(candidate.tabs).filter((tab) => tab.mode !== 'btw');
    let activeTabId = typeof candidate.activeTabId === 'string' ? candidate.activeTabId : null;

    if (tabs.length === 0 && (candidate.mode === 'diff' || candidate.mode === 'file-diff' || candidate.mode === 'file' || candidate.mode === 'context' || candidate.mode === 'chat')) {
      tabs = [createContextPanelTab({
        mode: candidate.mode,
        targetPath: typeof candidate.targetPath === 'string' ? candidate.targetPath : null,
        dedupeKey: typeof candidate.dedupeKey === 'string' ? candidate.dedupeKey : null,
        label: typeof candidate.label === 'string' ? candidate.label : null,
      })];
      activeTabId = tabs[0]?.id ?? null;
    }

    const resolvedActiveTabId = resolveActiveContextPanelTabID(tabs, activeTabId);
    const clampedTabs = clampContextPanelTabs(tabs, CONTEXT_PANEL_MAX_TABS, resolvedActiveTabId);

    next[directory] = {
      isOpen: candidate.isOpen === true && (clampedTabs.length > 0 || (Array.isArray(candidate.tabs) && candidate.tabs.length === 0)),
      expanded: candidate.expanded === true,
      tabs: clampedTabs,
      activeTabId: resolveActiveContextPanelTabID(clampedTabs, resolvedActiveTabId),
      width: clampContextPanelWidth(typeof candidate.width === 'number' ? candidate.width : CONTEXT_PANEL_DEFAULT_WIDTH),
      touchedAt: typeof candidate.touchedAt === 'number' && Number.isFinite(candidate.touchedAt)
        ? candidate.touchedAt
        : Date.now(),
    };
  }

  return next;
};

const clampContextPanelRoots = (
  byDirectory: Record<string, ContextPanelDirectoryState>,
  maxRoots: number
): Record<string, ContextPanelDirectoryState> => {
  const entries = Object.entries(byDirectory);
  if (entries.length <= maxRoots) {
    return byDirectory;
  }

  entries.sort((a, b) => (b[1]?.touchedAt ?? 0) - (a[1]?.touchedAt ?? 0));
  const next: Record<string, ContextPanelDirectoryState> = {};
  for (const [directory, state] of entries.slice(0, maxRoots)) {
    next[directory] = state;
  }
  return next;
};

const clampSessionWorkspacePanels = (
  byId: Record<string, SessionWorkspacePanelState>,
  maxSessions: number,
): Record<string, SessionWorkspacePanelState> => {
  const entries = Object.entries(byId);
  if (entries.length <= maxSessions) {
    return byId;
  }

  entries.sort((a, b) => (b[1]?.touchedAt ?? 0) - (a[1]?.touchedAt ?? 0));
  const next: Record<string, SessionWorkspacePanelState> = {};
  for (const [sessionId, state] of entries.slice(0, maxSessions)) {
    next[sessionId] = state;
  }
  return next;
};

const captureSessionWorkspacePanelState = (
  state: {
    isRightSidebarOpen: boolean;
    rightSidebarTab: RightSidebarTab;
    contextPanelByDirectory: Record<string, ContextPanelDirectoryState>;
    contextToolDiffByDirectory: Record<string, ContextToolDiffSnapshot>;
  },
  directory: string | null | undefined,
): SessionWorkspacePanelState => {
  const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim()) || null;
  const panel = normalizedDirectory ? getContextPanelState(state, normalizedDirectory) : undefined;
  return {
    isRightSidebarOpen: state.isRightSidebarOpen,
    rightSidebarTab: state.rightSidebarTab,
    contextPanelDirectory: normalizedDirectory,
    contextPanel: panel ?? null,
    contextToolDiff: normalizedDirectory ? state.contextToolDiffByDirectory[normalizedDirectory] ?? null : null,
    touchedAt: Date.now(),
  };
};

const applySessionWorkspacePanelToDirectory = (
  byDirectory: Record<string, ContextPanelDirectoryState>,
  directory: string | null | undefined,
  snapshot: SessionWorkspacePanelState | undefined,
): Record<string, ContextPanelDirectoryState> => {
  const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
  if (!normalizedDirectory) {
    return byDirectory;
  }

  const current = byDirectory[normalizedDirectory];
  const restored = snapshot?.contextPanelDirectory === normalizedDirectory ? snapshot.contextPanel : null;
  if (!current && !restored) return byDirectory;

  return {
    ...byDirectory,
    [normalizedDirectory]: restored ?? { ...touchContextPanelState(), width: current?.width ?? CONTEXT_PANEL_DEFAULT_WIDTH },
  };
};

interface UIStore {

  theme: 'light' | 'dark' | 'system';
  isMultiRunLauncherOpen: boolean;
  isSidebarOpen: boolean;
  sidebarWidth: number;
  hasManuallyResizedLeftSidebar: boolean;
  isRightSidebarOpen: boolean;
  rightSidebarWidth: number;
  hasManuallyResizedRightSidebar: boolean;
  rightSidebarTab: RightSidebarTab;
  contextPanelByDirectory: Record<string, ContextPanelDirectoryState>;
  /** In-memory tool patches selected from one chat row; excluded from persisted UI state. */
  contextToolDiffByDirectory: Record<string, ContextToolDiffSnapshot>;
  /** In-memory runtime/session-scoped restore for right sidebar and complete context panels. */
  sessionWorkspacePanelById: Record<string, SessionWorkspacePanelState>;
  isBottomTerminalOpen: boolean;
  isBottomTerminalExpanded: boolean;
  bottomTerminalHeight: number;
  hasManuallyResizedBottomTerminal: boolean;
  isSessionSwitcherOpen: boolean;
  isSessionDropdownOpen: boolean;
  activeMainTab: MainTab;
  usageInsightsView: UsageInsightsView;
  activeGuiPage: string | null;
  guiPageReturnTab: MainTab;
  mainTabGuard: MainTabGuard | null;
  sidebarOpenBeforeFullscreenTab: boolean | null;
  pendingDiffFile: string | null;
  pendingDiffStaged: boolean;
  pendingDiffScope: PendingDiffScope | null;
  pendingDiffLine: number | null;
  pendingDiagramFile: string | null;
  pendingFileNavigation: PendingFileNavigation | null;
  pendingFileFocusPath: string | null;
  pendingFileViewerMode: 'preview' | 'edit' | null;
  isMobile: boolean;
  isCommandPaletteOpen: boolean;
  isHelpDialogOpen: boolean;
  isAboutDialogOpen: boolean;
  isOpenCodeStatusDialogOpen: boolean;
  openCodeStatusText: string;
  isSessionCreateDialogOpen: boolean;
  isScheduledTasksDialogOpen: boolean;
  scheduledTaskOpenRequest: { projectId: string; taskId: string } | null;
  isArchivedSessionsDialogOpen: boolean;
  isSettingsDialogOpen: boolean;
  isNewWorktreeDialogOpen: boolean;
  isModelSelectorOpen: boolean;
  isAgentSelectorOpen: boolean;
  isModelSelectorInstant: boolean;
  isAgentSelectorInstant: boolean;
  sidebarSection: SidebarSection;

  // Settings IA (new shell)
  settingsPage: string;
  settingsFocusItemId: string | null;
  devicePairingRequested: boolean;
  settingsHasOpenedOnce: boolean;
  settingsProjectsSelectedId: string | null;
  settingsRemoteInstancesSelectedId: string | null;
  eventStreamStatus: EventStreamStatus;
  eventStreamHint: string | null;
  showReasoningTraces: boolean;
  sessionTitleRefreshEnabled: boolean;
  sessionGoalEnabled: boolean;
  collapsibleThinkingBlocks: boolean;
  chatRenderMode: ChatRenderMode;
  activityRenderMode: ActivityRenderMode;
  showDeletionDialog: boolean;
  autoDeleteEnabled: boolean;
  autoDeleteAfterDays: number;
  sessionRetentionAction: SessionRetentionAction;
  autoDeleteLastRunAt: number | null;
  messageLimit: number;
  fontSize: number;
  codeFontSize: number;
  // Global draft welcome starters; null = unset (use the default built-in set).
  globalDraftStarters: DraftStarterRef[] | null;
  terminalFontSize: number;
  editorFontSize: number;
  uiFont: UiFontOption;
  monoFont: MonoFontOption;
  padding: number;
  cornerRadius: number;
  inputBarOffset: number;
  mobileKeyboardMode: MobileKeyboardMode;

  favoriteModels: Array<{ providerID: string; modelID: string; variant?: string }>;
  hiddenModels: Array<{ providerID: string; modelID: string }>;
  providerOrder: string[];
  collapsedModelProviders: string[];
  recentModels: Array<{ providerID: string; modelID: string; variant?: string }>;
  recentAgents: string[];
  recentEfforts: Record<string, string[]>;

  diffLayoutPreference: 'dynamic' | 'inline' | 'side-by-side';
  diffFileLayout: Record<string, 'inline' | 'side-by-side'>;
  diffWrapLines: boolean;
  gitChangesViewMode: 'flat' | 'tree';
  isTimelineDialogOpen: boolean;
  isPromptNavigatorPanelOpen: boolean;
  isImagePreviewOpen: boolean;
  nativeNotificationsEnabled: boolean;
  notificationMode: 'always' | 'hidden-only';
  notifyOnSubtasks: boolean;
  // Desktop dock badge showing the count of sessions with unseen activity (macOS).
  dockBadgeEnabled: boolean;

  // Event toggles (which events trigger notifications)
  notifyOnCompletion: boolean;
  notifyOnError: boolean;
  notifyOnQuestion: boolean;
  notifyOnPermission: boolean;
  notifyOnScheduledTasks: boolean;
  notifyOnAssistants: boolean;
  notifyOnGoals: boolean;

  // Per-event notification templates
  notificationTemplates: {
    completion: { title: string; message: string };
    error: { title: string; message: string };
    question: { title: string; message: string };
    subtask: { title: string; message: string };
  };

  // Summarization settings
  summarizeLastMessage: boolean;
  summaryThreshold: number;   // chars — messages longer than this get summarized
  summaryLength: number;      // chars — target length for summary
  maxLastMessageLength: number; // chars — truncate {last_message} when summarization is off

  showTerminalQuickKeysOnDesktop: boolean;
  persistChatDraft: boolean;
  showOpenCodeUpdateNotifications: boolean;
  inputSpellcheckEnabled: boolean;
  wideChatLayoutEnabled: boolean;
  codeBlockLineWrap: boolean;
  showToolFileIcons: boolean;
  showTurnChangedFiles: boolean;
  showExpandedBashTools: boolean;
  /** 是否在消息里展开子 Agent（task）竖线工作详情；关闭后保持紧凑行，点击打开子会话 */
  showSubagentTaskDetails: boolean;
  timeFormatPreference: TimeFormatPreference;
  weekStartPreference: WeekStartPreference;
  sidebarView: SidebarViewPreference;
  desktopWindowControlsPosition: DesktopWindowControlsPosition;
  userMessageRenderingMode: UserMessageRenderingMode;
  collapsibleUserMessages: boolean;
  stickyUserHeader: boolean;
  promptNavigatorEnabled: boolean;
  showSplitAssistantMessageActions: boolean;
  /** Show assistant generation TPS (tok/s) next to message duration/meta. */
  showAssistantTps: boolean;
  allowPromptingSubagentSessions: boolean;
  isMobileSessionStatusBarCollapsed: boolean;
  mobileSessionPanelOpen: boolean;
  mobileSessionFilterProjectId: string | null;
  /** User-selected mobile OTA update channel override; null follows the baked channel. */
  otaChannelOverride: OtaChannelOverride;
  isExpandedInput: boolean;
  /** User switch for the chat work-status card. Layout may still hide it. */
  workStatusPanelEnabled: boolean;
  workStatusHiddenSections: string[];
  workStatusSectionOrder: string[];
  workStatusExpandedSections: Record<string, boolean>;
  workStatusScrollTop: number;
  /** Current frame only. Not persisted. */
  workStatusPanelVisible: boolean;
  workStatusPanelFits: boolean;
  workStatusOverlayOpen: boolean;
  reportUsage: boolean;
  shortcutOverrides: Record<string, ShortcutCombo>;
  fileEditorKeymap: FileEditorKeymap;

  setTheme: (theme: 'light' | 'dark' | 'system') => void;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  toggleRightSidebar: () => void;
  setRightSidebarOpen: (open: boolean) => void;
  setRightSidebarWidth: (width: number) => void;
  setRightSidebarTab: (tab: RightSidebarTab) => void;
  /**
   * Capture workspace panels for the previous session and restore the next
   * session's right sidebar / context panel (subagent, git, file preview).
   */
  syncWorkspacePanelsForSessionSwitch: (args: SessionWorkspacePanelSwitchArgs) => void;
  openContextPanel: (directory: string) => void;
  toggleContextPanel: (directory: string) => void;
  openContextPanelTab: (directory: string, tab: ContextPanelTabDescriptor) => void;
  openContextDiff: (directory: string, filePath: string, staged?: boolean, scope?: PendingDiffScope | null, targetLine?: number, turnMessageId?: string | null, sessionId?: string | null) => void;
  openContextToolDiff: (directory: string, filePath: string, patches: ReadonlyArray<{ path: string; patch: string }>, targetLine?: number, turnMessageId?: string | null, sessionId?: string | null) => void;
  openContextFileDiff: (directory: string, filePath: string, staged?: boolean, scope?: PendingDiffScope | null, diffDirectory?: string | null) => void;
  openContextFile: (directory: string, filePath: string, options?: { fileNotice?: ContextPanelFileNotice | null; viewerMode?: 'preview' | 'edit'; closeFileTree?: boolean }) => void;
  openContextFileAtLine: (directory: string, filePath: string, line: number, column?: number, options?: { closeFileTree?: boolean }) => void;
  openContextOverview: (directory: string) => void;
  openContextPreview: (directory: string, url: string) => void;
  openContextBrowser: (directory: string, url?: string) => void;
  setContextPanelTabTargetPath: (directory: string, tabID: string, targetPath: string) => void;
  setActiveContextPanelTab: (directory: string, tabID: string) => void;
  reorderContextPanelTabs: (directory: string, activeTabID: string, overTabID: string) => void;
  closeContextPanelTab: (directory: string, tabID: string) => void;
  // Close the active context-panel tab for a directory (Cmd/Ctrl+W).
  // Returns true when a tab or an already-empty preview was closed.
  closeActiveContextPanelTab: (directory: string) => boolean;
  closeContextPanel: (directory: string) => void;
  toggleContextPanelExpanded: (directory: string) => void;
  setContextPanelWidth: (directory: string, width: number) => void;
  toggleBottomTerminal: () => void;
  setBottomTerminalOpen: (open: boolean) => void;
  setBottomTerminalExpanded: (expanded: boolean) => void;
  setBottomTerminalHeight: (height: number) => void;
  setSessionSwitcherOpen: (open: boolean) => void;
  setSessionDropdownOpen: (open: boolean) => void;
  setActiveMainTab: (tab: MainTab) => boolean;
  setUsageInsightsView: (view: UsageInsightsView) => void;
  openUsageInsights: (view?: UsageInsightsView) => boolean;
  openGuiPage: (key: string) => boolean;
  closeGuiPage: () => boolean;
  prepareForRuntimeSwitch: (runtimeKey?: string | null) => void;
  restoreForRuntimeSwitch: (runtimeKey?: string | null) => void;
  setMainTabGuard: (guard: MainTabGuard | null) => void;
  setPendingDiffFile: (filePath: string | null, staged?: boolean, scope?: PendingDiffScope | null, targetLine?: number) => void;
  setPendingDiagramFile: (filePath: string | null) => void;
  setPendingFileNavigation: (navigation: PendingFileNavigation | null) => void;
  setPendingFileFocusPath: (path: string | null) => void;
  setPendingFileViewerMode: (mode: 'preview' | 'edit' | null) => void;
  navigateToDiff: (filePath: string, staged?: boolean, scope?: PendingDiffScope | null, targetLine?: number) => void;
  consumePendingDiffFile: () => string | null;
  navigateToDiagram: (filePath: string) => void;
  consumePendingDiagramFile: () => string | null;
  setIsMobile: (isMobile: boolean) => void;
  toggleCommandPalette: () => void;
  setCommandPaletteOpen: (open: boolean) => void;
  toggleHelpDialog: () => void;
  setHelpDialogOpen: (open: boolean) => void;
  setAboutDialogOpen: (open: boolean) => void;
  setOpenCodeStatusDialogOpen: (open: boolean) => void;
  setOpenCodeStatusText: (text: string) => void;
  setSessionCreateDialogOpen: (open: boolean) => void;
  setScheduledTasksDialogOpen: (open: boolean) => void;
  setScheduledTaskOpenRequest: (target: { projectId: string; taskId: string } | null) => void;
  setArchivedSessionsDialogOpen: (open: boolean) => void;
  setSettingsDialogOpen: (open: boolean) => void;
  setNewWorktreeDialogOpen: (open: boolean) => void;
  setModelSelectorOpen: (open: boolean, options?: SelectorOpenOptions) => void;
  setAgentSelectorOpen: (open: boolean, options?: SelectorOpenOptions) => void;
  applyTheme: () => void;
  setSidebarSection: (section: SidebarSection) => void;
  setSettingsPage: (slug: string) => void;
  openSettingsAtItem: (slug: string, itemId: string) => void;
  setSettingsProjectsSelectedId: (projectId: string | null) => void;
  setSettingsRemoteInstancesSelectedId: (instanceId: string | null) => void;
  setEventStreamStatus: (status: EventStreamStatus, hint?: string | null) => void;
  setShowReasoningTraces: (value: boolean) => void;
  setSessionTitleRefreshEnabled: (value: boolean) => void;
  setSessionGoalEnabled: (value: boolean) => void;
  setCollapsibleThinkingBlocks: (value: boolean) => void;
  setChatRenderMode: (value: ChatRenderMode) => void;
  setActivityRenderMode: (value: ActivityRenderMode) => void;
  setShowDeletionDialog: (value: boolean) => void;
  setAutoDeleteEnabled: (value: boolean) => void;
  setAutoDeleteAfterDays: (days: number) => void;
  setSessionRetentionAction: (value: SessionRetentionAction) => void;
  setAutoDeleteLastRunAt: (timestamp: number | null) => void;
  setMessageLimit: (value: number) => void;
  setFontSize: (size: number) => void;
  setCodeFontSize: (size: number) => void;
  setGlobalDraftStarters: (refs: DraftStarterRef[]) => void;
  setTerminalFontSize: (size: number) => void;
  setEditorFontSize: (size: number) => void;
  setUiFont: (font: UiFontOption) => void;
  setMonoFont: (font: MonoFontOption) => void;
  setPadding: (size: number) => void;
  setCornerRadius: (radius: number) => void;
  setInputBarOffset: (offset: number) => void;
  setMobileKeyboardMode: (mode: MobileKeyboardMode) => void;
  applyTypography: () => void;
  applyPadding: () => void;
  updateProportionalSidebarWidths: () => void;
  toggleFavoriteModel: (providerID: string, modelID: string, variant?: string) => void;
  reorderFavoriteModel: (
    activeProviderID: string,
    activeModelID: string,
    overProviderID: string,
    overModelID: string,
  ) => void;
  setProviderOrder: (orderedProviderIDs: string[]) => void;
  toggleHiddenModel: (providerID: string, modelID: string) => void;
  isHiddenModel: (providerID: string, modelID: string) => boolean;
  hideAllModels: (providerID: string, modelIDs: string[]) => void;
  showAllModels: (providerID: string) => void;
  toggleModelProviderCollapsed: (providerID: string) => void;
  setModelProvidersCollapsed: (providerIDs: string[], collapsed: boolean) => void;
  isFavoriteModel: (providerID: string, modelID: string) => boolean;
  /** Records a recent model (and syncs favorite variant in place when already favorited). */
  addRecentModel: (providerID: string, modelID: string, variant?: string) => void;
  addRecentAgent: (agentName: string) => void;
  addRecentEffort: (providerID: string, modelID: string, variant: string | undefined) => void;
  setDiffLayoutPreference: (mode: 'dynamic' | 'inline' | 'side-by-side') => void;
  setDiffFileLayout: (filePath: string, mode: 'inline' | 'side-by-side') => void;
  setDiffWrapLines: (wrap: boolean) => void;
  setGitChangesViewMode: (mode: 'flat' | 'tree') => void;
  setMultiRunLauncherOpen: (open: boolean) => void;
  setTimelineDialogOpen: (open: boolean) => void;
  setPromptNavigatorPanelOpen: (open: boolean) => void;
  togglePromptNavigatorPanel: () => void;
  setImagePreviewOpen: (open: boolean) => void;
  setNativeNotificationsEnabled: (value: boolean) => void;
  setNotificationMode: (mode: 'always' | 'hidden-only') => void;
  setShowTerminalQuickKeysOnDesktop: (value: boolean) => void;
  setNotifyOnSubtasks: (value: boolean) => void;
  setDockBadgeEnabled: (value: boolean) => void;
  setNotifyOnCompletion: (value: boolean) => void;
  setNotifyOnError: (value: boolean) => void;
  setNotifyOnQuestion: (value: boolean) => void;
  setNotifyOnPermission: (value: boolean) => void;
  setNotifyOnScheduledTasks: (value: boolean) => void;
  setNotifyOnAssistants: (value: boolean) => void;
  setNotifyOnGoals: (value: boolean) => void;
  setNotificationTemplates: (templates: UIStore['notificationTemplates']) => void;
  setSummarizeLastMessage: (value: boolean) => void;
  setSummaryThreshold: (value: number) => void;
  setSummaryLength: (value: number) => void;
  setMaxLastMessageLength: (value: number) => void;
  setPersistChatDraft: (value: boolean) => void;
  setShowOpenCodeUpdateNotifications: (value: boolean) => void;
  setInputSpellcheckEnabled: (value: boolean) => void;
  setWideChatLayoutEnabled: (value: boolean) => void;
  setCodeBlockLineWrap: (value: boolean) => void;
  setShowToolFileIcons: (value: boolean) => void;
  setShowTurnChangedFiles: (value: boolean) => void;
  setShowExpandedBashTools: (value: boolean) => void;
  setShowSubagentTaskDetails: (value: boolean) => void;
  setTimeFormatPreference: (value: TimeFormatPreference) => void;
  setWeekStartPreference: (value: WeekStartPreference) => void;
  setSidebarView: (value: SidebarViewPreference) => void;
  setDesktopWindowControlsPosition: (value: DesktopWindowControlsPosition) => void;
  setUserMessageRenderingMode: (value: UserMessageRenderingMode) => void;
  setCollapsibleUserMessages: (value: boolean) => void;
  setStickyUserHeader: (value: boolean) => void;
  setPromptNavigatorEnabled: (value: boolean) => void;
  setShowSplitAssistantMessageActions: (value: boolean) => void;
  setShowAssistantTps: (value: boolean) => void;
  setAllowPromptingSubagentSessions: (value: boolean) => void;
  setIsMobileSessionStatusBarCollapsed: (value: boolean) => void;
  setMobileSessionPanelOpen: (value: boolean) => void;
  setMobileSessionFilterProjectId: (value: string | null) => void;
  setOtaChannelOverride: (value: OtaChannelOverride) => void;
  viewPagerPage: 'left' | 'center' | 'right';
  setViewPagerPage: (page: 'left' | 'center' | 'right') => void;
  setExpandedInput: (value: boolean) => void;
  setWorkStatusPanelEnabled: (enabled: boolean) => void;
  setWorkStatusPanelVisible: (visible: boolean) => void;
  setWorkStatusPanelFits: (fits: boolean) => void;
  setWorkStatusOverlayOpen: (open: boolean) => void;
  setWorkStatusSectionVisible: (id: string, visible: boolean) => void;
  setWorkStatusHiddenSections: (ids: string[]) => void;
  setWorkStatusSectionOrder: (ids: string[]) => void;
  setWorkStatusSectionExpanded: (id: string, expanded: boolean) => void;
  setWorkStatusScrollTop: (scrollTop: number) => void;
  openMultiRunLauncher: () => void;
  setReportUsage: (value: boolean) => void;
  setShortcutOverride: (actionId: string, combo: ShortcutCombo) => void;
  clearShortcutOverride: (actionId: string) => void;
  resetAllShortcutOverrides: () => void;
  setFileEditorKeymap: (value: FileEditorKeymap) => void;
}


const canNavigateToContextFile = (state: UIStore, directory: string, path: string | null | undefined, continueNavigation: () => void): boolean => {
  const panel = state.contextPanelByDirectory[directory];
  const activeTab = panel?.tabs.find((tab) => tab.id === panel.activeTabId);
  if (activeTab?.mode === 'file' && activeTab.targetPath === path) return true;
  return state.mainTabGuard?.('files', continueNavigation) ?? true;
};

export const useUIStore = create<UIStore>()(
  devtools(
    persist(
      (set, get) => ({

        theme: 'system',
        isMultiRunLauncherOpen: false,
        isSidebarOpen: true,
        sidebarWidth: LEFT_SIDEBAR_MIN_WIDTH,
        hasManuallyResizedLeftSidebar: false,
        isRightSidebarOpen: true,
        rightSidebarWidth: RIGHT_SIDEBAR_DEFAULT_WIDTH,
        hasManuallyResizedRightSidebar: false,
        rightSidebarTab: 'git',
        contextPanelByDirectory: {},
        contextToolDiffByDirectory: {},
        sessionWorkspacePanelById: {},
        isBottomTerminalOpen: false,
        isBottomTerminalExpanded: false,
        bottomTerminalHeight: 300,
        hasManuallyResizedBottomTerminal: false,
        isSessionSwitcherOpen: false,
        isSessionDropdownOpen: false,
        activeMainTab: 'chat',
        usageInsightsView: 'overview',
        activeGuiPage: null,
        guiPageReturnTab: 'chat',
        mainTabGuard: null,
        sidebarOpenBeforeFullscreenTab: null,
        pendingDiffFile: null,
        pendingDiffStaged: false,
        pendingDiffScope: null,
        pendingDiffLine: null,
        pendingDiagramFile: null,
        pendingFileNavigation: null,
        pendingFileFocusPath: null,
        pendingFileViewerMode: null,
        isMobile: false,
        isCommandPaletteOpen: false,
        isHelpDialogOpen: false,
        isAboutDialogOpen: false,
        isOpenCodeStatusDialogOpen: false,
        openCodeStatusText: '',
        isSessionCreateDialogOpen: false,
        isScheduledTasksDialogOpen: false,
        scheduledTaskOpenRequest: null,
        isArchivedSessionsDialogOpen: false,
        isSettingsDialogOpen: false,
        isNewWorktreeDialogOpen: false,
        isModelSelectorOpen: false,
        isAgentSelectorOpen: false,
        isModelSelectorInstant: false,
        isAgentSelectorInstant: false,
        sidebarSection: 'sessions',
        settingsPage: 'home',
        settingsFocusItemId: null,
        devicePairingRequested: false,
        settingsHasOpenedOnce: false,
        settingsProjectsSelectedId: null,
        settingsRemoteInstancesSelectedId: null,
        eventStreamStatus: 'idle',
        eventStreamHint: null,
        showReasoningTraces: true,
        sessionTitleRefreshEnabled: true,
        sessionGoalEnabled: true,
        collapsibleThinkingBlocks: true,
        chatRenderMode: 'sorted',
        activityRenderMode: 'collapsed',
        showDeletionDialog: true,
        autoDeleteEnabled: false,
        autoDeleteAfterDays: 30,
        sessionRetentionAction: 'archive',
        autoDeleteLastRunAt: null,
        messageLimit: 200,
        fontSize: 100,
        codeFontSize: 100,
        globalDraftStarters: null,
        terminalFontSize: 13,
        editorFontSize: 13,
        uiFont: DEFAULT_UI_FONT,
        monoFont: DEFAULT_MONO_FONT,
        padding: 100,
        cornerRadius: 18,
        inputBarOffset: 0,
        mobileKeyboardMode: getStoredMobileKeyboardMode(),
        favoriteModels: [],
        hiddenModels: [],
        providerOrder: [],
        collapsedModelProviders: [],
        recentModels: [],
        recentAgents: [],
        recentEfforts: {},
        diffLayoutPreference: 'inline',
        diffFileLayout: {},
        diffWrapLines: false,
        gitChangesViewMode: 'tree',
        isTimelineDialogOpen: false,
        isPromptNavigatorPanelOpen: false,
        isImagePreviewOpen: false,
        nativeNotificationsEnabled: false,
        notificationMode: 'hidden-only',
        notifyOnSubtasks: false,
        dockBadgeEnabled: true,

        // Event toggles (which events trigger notifications)
        notifyOnCompletion: true,
        notifyOnError: true,
        notifyOnQuestion: true,
        notifyOnPermission: true,
        notifyOnScheduledTasks: true,
        notifyOnAssistants: true,
        notifyOnGoals: true,
        notificationTemplates: {
          completion: { ...EMPTY_NOTIFICATION_TEMPLATES.completion },
          error: { ...EMPTY_NOTIFICATION_TEMPLATES.error },
          question: { ...EMPTY_NOTIFICATION_TEMPLATES.question },
          subtask: { ...EMPTY_NOTIFICATION_TEMPLATES.subtask },
        },

        // Summarization settings
        summarizeLastMessage: false,
        summaryThreshold: 200,
        summaryLength: 100,
        maxLastMessageLength: 250,

        showTerminalQuickKeysOnDesktop: false,
        persistChatDraft: true,
        showOpenCodeUpdateNotifications: true,
        inputSpellcheckEnabled: false,
        wideChatLayoutEnabled: false,
        codeBlockLineWrap: true,
        showToolFileIcons: true,
        showTurnChangedFiles: true,
        showExpandedBashTools: false,
        // 默认紧凑：不展开子 Agent 竖线详情，点击行打开子会话
        showSubagentTaskDetails: false,
        timeFormatPreference: 'auto',
        weekStartPreference: 'auto',
        sidebarView: 'projects',
        desktopWindowControlsPosition: 'auto',
        userMessageRenderingMode: 'markdown',
        collapsibleUserMessages: true,
        stickyUserHeader: false,
        promptNavigatorEnabled: true,
        showSplitAssistantMessageActions: false,
        showAssistantTps: true,
        allowPromptingSubagentSessions: false,
        isMobileSessionStatusBarCollapsed: false,
        mobileSessionPanelOpen: false,
        mobileSessionFilterProjectId: null,
        otaChannelOverride: null,
        isExpandedInput: false,
        workStatusPanelEnabled: true,
        workStatusHiddenSections: [],
        workStatusSectionOrder: [],
        workStatusExpandedSections: {},
        workStatusScrollTop: 0,
        workStatusPanelVisible: false,
        workStatusPanelFits: false,
        workStatusOverlayOpen: false,
        reportUsage: false,
        shortcutOverrides: {},
        fileEditorKeymap: 'default',

        setTheme: (theme) => {
          set({ theme });
          get().applyTheme();
        },

        toggleSidebar: () => {
          set((state) => {
            const newOpen = !state.isSidebarOpen;

            if (newOpen && !state.hasManuallyResizedLeftSidebar) {
              return {
                isSidebarOpen: newOpen,
                sidebarWidth: LEFT_SIDEBAR_MIN_WIDTH,
              };
            }
            return { isSidebarOpen: newOpen };
          });
        },

        setSidebarOpen: (open) => {
          set((state) => {
            if (state.isSidebarOpen === open) {
              if (!open) {
                return state;
              }
              if (!state.hasManuallyResizedLeftSidebar && state.sidebarWidth !== LEFT_SIDEBAR_MIN_WIDTH) {
                return {
                  isSidebarOpen: open,
                  sidebarWidth: LEFT_SIDEBAR_MIN_WIDTH,
                };
              }
              return state;
            }
            if (open && !state.hasManuallyResizedLeftSidebar) {
              return {
                isSidebarOpen: open,
                sidebarWidth: LEFT_SIDEBAR_MIN_WIDTH,
              };
            }
            return { isSidebarOpen: open };
          });
        },

        setSidebarWidth: (width) => {
          set({ sidebarWidth: width, hasManuallyResizedLeftSidebar: true });
        },

        toggleRightSidebar: () => {
          get().setRightSidebarOpen(!get().isRightSidebarOpen);
        },

        setRightSidebarOpen: (open) => {
          set((state) => {
            const panels = open ? focusContextPanelRails(state.contextPanelByDirectory) : state.contextPanelByDirectory;
            if (state.isRightSidebarOpen === open && panels === state.contextPanelByDirectory) {
              return state;
            }
            const shouldResetWidth = open
              && !state.hasManuallyResizedRightSidebar
              && state.rightSidebarWidth !== RIGHT_SIDEBAR_DEFAULT_WIDTH;
            return {
              isRightSidebarOpen: open,
              contextPanelByDirectory: panels,
              rightSidebarWidth: shouldResetWidth ? RIGHT_SIDEBAR_DEFAULT_WIDTH : state.rightSidebarWidth,
            };
          });
        },

        setRightSidebarWidth: (width) => {
          const clamped = Math.min(
            RIGHT_SIDEBAR_MAX_WIDTH,
            Math.max(RIGHT_SIDEBAR_MIN_WIDTH, width)
          );
          set({ rightSidebarWidth: clamped, hasManuallyResizedRightSidebar: true });
        },

        setRightSidebarTab: (tab) => {
          set((state) => {
            const panels = focusContextPanelRails(state.contextPanelByDirectory);
            return state.rightSidebarTab === tab && panels === state.contextPanelByDirectory
              ? state : { rightSidebarTab: tab, contextPanelByDirectory: panels };
          });
        },

        syncWorkspacePanelsForSessionSwitch: ({
          previousSessionId,
          previousDirectory,
          nextSessionId,
          nextDirectory,
        }) => {
          const previousId = typeof previousSessionId === 'string' ? previousSessionId.trim() : '';
          const nextId = typeof nextSessionId === 'string' ? nextSessionId.trim() : '';
          if (previousId === nextId) {
            return;
          }
          const sessionKey = (id: string) => JSON.stringify([runtimeMemoryKey(), id]);

          set((state) => {
            let sessionWorkspacePanelById = state.sessionWorkspacePanelById;
            if (previousId) {
              sessionWorkspacePanelById = {
                ...sessionWorkspacePanelById,
                [sessionKey(previousId)]: captureSessionWorkspacePanelState(state, previousDirectory),
              };
            }

            const nextSnapshot = nextId ? sessionWorkspacePanelById[sessionKey(nextId)] : undefined;
            if (!previousId && !nextSnapshot && Object.keys(sessionWorkspacePanelById).length === 0) {
              return state;
            }
            const contextPanelByDirectory = applySessionWorkspacePanelToDirectory(
              state.contextPanelByDirectory,
              nextDirectory,
              nextSnapshot,
            );

            // Remove the outgoing session's live projection so draft/directory-only
            // navigation cannot reopen its tabs; its complete snapshot stays above.
            const previousDir = normalizeContextPanelDirectoryKey((previousDirectory || '').trim());
            const nextDir = normalizeContextPanelDirectoryKey((nextDirectory || '').trim());
            let nextContextPanelByDirectory = contextPanelByDirectory;
            if (previousDir && previousDir !== nextDir) {
              const previousPanel = nextContextPanelByDirectory[previousDir];
              if (previousPanel) {
                nextContextPanelByDirectory = {
                  ...nextContextPanelByDirectory,
                  [previousDir]: {
                    ...touchContextPanelState(),
                    width: previousPanel.width,
                  },
                };
              }
            }

            const isRightSidebarOpen = nextSnapshot ? nextSnapshot.isRightSidebarOpen : false;
            const rightSidebarTab = nextSnapshot?.rightSidebarTab ?? state.rightSidebarTab;
            const contextToolDiffByDirectory = { ...state.contextToolDiffByDirectory };
            if (previousDir) delete contextToolDiffByDirectory[previousDir];
            if (nextDir) {
              delete contextToolDiffByDirectory[nextDir];
              if (nextSnapshot?.contextPanelDirectory === nextDir && nextSnapshot.contextToolDiff) {
                contextToolDiffByDirectory[nextDir] = nextSnapshot.contextToolDiff;
              }
            }

            return {
              sessionWorkspacePanelById: clampSessionWorkspacePanels(
                sessionWorkspacePanelById,
                SESSION_WORKSPACE_PANEL_MAX,
              ),
              contextPanelByDirectory: nextContextPanelByDirectory,
              contextToolDiffByDirectory,
              isRightSidebarOpen,
              rightSidebarTab,
              pendingFileFocusPath: null,
              pendingFileViewerMode: null,
              pendingFileNavigation: null,
            };
          });
        },

        openContextPanel: (directory) => {
          const key = normalizeContextPanelDirectoryKey((directory || '').trim());
          if (!key) return;
          set((state) => {
            const previous = state.contextPanelByDirectory[key];
            if (previous?.isOpen) return state;
            return {
              contextPanelByDirectory: clampContextPanelRoots({
                ...state.contextPanelByDirectory,
                [key]: { ...touchContextPanelState(previous), isOpen: true, activeView: 'rail' },
              }, 20),
              ...(!previous?.tabs.length ? { isRightSidebarOpen: true } : {}),
            };
          });
        },

        toggleContextPanel: (directory) => {
          const key = normalizeContextPanelDirectoryKey((directory || '').trim());
          if (!key) return;
          if (getContextPanelState(get(), key)?.isOpen) get().closeContextPanel(key);
          else get().openContextPanel(key);
        },

        openContextPanelTab: (directory, tab) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          if (!normalizedDirectory) {
            return;
          }

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            const current = touchContextPanelState(prev);
            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: upsertContextPanelTab(current, tab),
            };

            if (tab.mode === 'diff' || tab.mode === 'file-diff') {
              const contextToolDiffByDirectory = { ...state.contextToolDiffByDirectory };
              delete contextToolDiffByDirectory[normalizedDirectory];
              return {
                contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20),
                contextToolDiffByDirectory,
              };
            }

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        openContextDiff: (directory, filePath, staged = false, scope = null, targetLine, turnMessageId, sessionId) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          const normalizedFilePath = (filePath || '').trim();
          if (!normalizedDirectory || !normalizedFilePath) {
            return;
          }

          const diffScope = normalizePendingDiffScope(scope) ?? (staged ? 'staged' : 'working');

          get().openContextPanelTab(normalizedDirectory, {
            mode: 'diff',
            targetPath: normalizedFilePath,
            stagedDiff: diffScope === 'staged',
            diffScope,
            diffTargetLine: targetLine,
            diffTurnMessageId: turnMessageId,
            diffSessionId: sessionId,
          });
        },

        openContextToolDiff: (directory, filePath, patches, targetLine, turnMessageId, sessionId) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          const normalizedFilePath = (filePath || '').trim();
          const normalizedPatches = patches.flatMap((entry) => {
            const path = normalizeContextTargetPath(entry.path);
            const patch = typeof entry.patch === 'string' ? entry.patch : '';
            return path && patch.trim() ? [{ path, patch }] : [];
          });
          if (!normalizedDirectory || !normalizedFilePath || normalizedPatches.length === 0) {
            return;
          }

          const descriptor: ContextPanelTabDescriptor = {
            mode: 'diff',
            targetPath: normalizedFilePath,
            stagedDiff: false,
            diffScope: 'turn',
            diffTargetLine: targetLine,
            diffTurnMessageId: turnMessageId,
            diffSessionId: sessionId,
          };

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            const current = touchContextPanelState(prev);
            const byDirectory = clampContextPanelRoots({
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: upsertContextPanelTab(current, descriptor),
            }, 20);
            const retainedDirectories = new Set(Object.keys(byDirectory));
            const contextToolDiffByDirectory = Object.fromEntries(
              Object.entries(state.contextToolDiffByDirectory)
                .filter(([entryDirectory]) => retainedDirectories.has(entryDirectory)),
            );
            contextToolDiffByDirectory[normalizedDirectory] = {
              targetPath: normalizedFilePath,
              patches: normalizedPatches,
              turnMessageId: normalizeContextDiffTurnMessageId(turnMessageId),
            };

            return {
              contextPanelByDirectory: byDirectory,
              contextToolDiffByDirectory,
            };
          });
        },

        openContextFileDiff: (directory, filePath, staged = false, scope = null, diffDirectory = null) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          const normalizedFilePath = (filePath || '').trim();
          if (!normalizedDirectory || !normalizedFilePath) {
            return;
          }

          const normalizedDiffDirectory = typeof diffDirectory === 'string' && diffDirectory.trim()
            ? diffDirectory.trim()
            : null;
          const diffScope = normalizePendingDiffScope(scope) ?? (staged ? 'staged' : 'working');
          const dedupeKey = normalizedDiffDirectory && normalizeContextPanelDirectoryKey(normalizedDiffDirectory) !== normalizedDirectory
            ? `${normalizeContextPanelDirectoryKey(normalizedDiffDirectory)}::${normalizedFilePath}`
            : undefined;
          get().openContextPanelTab(normalizedDirectory, {
            mode: 'file-diff',
            targetPath: normalizedFilePath,
            dedupeKey,
            stagedDiff: diffScope === 'staged',
            diffScope,
            diffDirectory: normalizedDiffDirectory,
          });
        },

        openContextFile: (directory, filePath, options) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          const normalizedFilePath = normalizeContextTargetPath(filePath);
          if (!normalizedDirectory || !normalizedFilePath) {
            return;
          }
          if (!canNavigateToContextFile(get(), normalizedDirectory, normalizedFilePath, () => get().openContextFile(directory, filePath, options))) {
            return;
          }

          if (options?.closeFileTree && !get().isMobile) {
            get().setRightSidebarOpen(false);
          }
          get().openContextPanelTab(normalizedDirectory, {
            mode: 'file',
            targetPath: normalizedFilePath,
            fileNotice: normalizeContextPanelFileNotice(options?.fileNotice),
          });
          get().setPendingFileFocusPath(normalizedFilePath);
          get().setPendingFileNavigation(null);
          get().setPendingFileViewerMode(options?.viewerMode ?? null);
        },

        openContextFileAtLine: (directory, filePath, line, column, options) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          const normalizedFilePath = normalizeContextTargetPath(filePath);
          const normalizedLine = Number.isFinite(line) ? Math.max(1, Math.trunc(line)) : 1;
          const normalizedColumn = Number.isFinite(column) ? Math.max(1, Math.trunc(column as number)) : 1;
          if (!normalizedDirectory || !normalizedFilePath) {
            return;
          }
          if (!canNavigateToContextFile(get(), normalizedDirectory, normalizedFilePath, () => get().openContextFileAtLine(directory, filePath, line, column, options))) {
            return;
          }

          if (options?.closeFileTree && !get().isMobile) {
            get().setRightSidebarOpen(false);
          }
          get().openContextPanelTab(normalizedDirectory, { mode: 'file', targetPath: normalizedFilePath });
          get().setPendingFileFocusPath(null);
          get().setPendingFileNavigation({
            path: normalizedFilePath,
            line: normalizedLine,
            column: normalizedColumn,
          });
        },

        openContextOverview: (directory) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          if (!normalizedDirectory) {
            return;
          }

          get().openContextPanelTab(normalizedDirectory, { mode: 'context' });
        },

        openContextPreview: (directory, url) => {
          if (isCapacitorApp()) {
            useMobileHtmlPreviewStore.getState().open(url, directory.startsWith('yuri-remote-location:') ? parseLocationKey(directory, 'local') : undefined);
            return;
          }
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          const normalizedUrl = (url || '').trim();
          if (!normalizedDirectory || !normalizedUrl) {
            return;
          }

          let label: string | null = null;
          try {
            const parsed = new URL(normalizedUrl);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
              label = parsed.host || parsed.hostname || 'Preview';
            }
          } catch {
            // ignore invalid URL
          }

          get().openContextPanelTab(normalizedDirectory, {
            mode: 'preview',
            targetPath: normalizedUrl,
            dedupeKey: normalizedUrl,
            label,
          });
        },
        openContextBrowser: (directory, url = '') => {
          if (isCapacitorApp()) {
            useMobileHtmlPreviewStore.getState().open(url, directory.startsWith('yuri-remote-location:') ? parseLocationKey(directory, 'local') : undefined);
            return;
          }
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          if (!normalizedDirectory) return;
          const targetUrl = typeof url === 'string' && url.trim().length > 0 ? url.trim() : '';
          get().openContextPanelTab(normalizedDirectory, {
            mode: 'browser',
            targetPath: targetUrl,
            dedupeKey: 'desktop-browser',
            label: 'Browser',
          });
        },

        setContextPanelTabTargetPath: (directory, tabID, targetPath) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          const normalizedTabID = (tabID || '').trim();
          if (!normalizedDirectory || !normalizedTabID) return;
          set((state) => {
            const current = state.contextPanelByDirectory[normalizedDirectory];
            if (!current) return state;
            return {
              contextPanelByDirectory: {
                ...state.contextPanelByDirectory,
                [normalizedDirectory]: setContextPanelTabTargetPath(current, normalizedTabID, targetPath),
              },
            };
          });
        },

        setActiveContextPanelTab: (directory, tabID) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          const normalizedTabID = (tabID || '').trim();
          if (!normalizedDirectory || !normalizedTabID) {
            return;
          }
          const targetTab = get().contextPanelByDirectory[normalizedDirectory]?.tabs.find((tab) => tab.id === normalizedTabID);
          if (targetTab?.mode === 'file' && !canNavigateToContextFile(get(), normalizedDirectory, targetTab.targetPath, () => get().setActiveContextPanelTab(directory, tabID))) {
            return;
          }

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            const current = touchContextPanelState(prev);
            if (!current.tabs.some((tab) => tab.id === normalizedTabID)) {
              return state;
            }

            if (current.activeTabId === normalizedTabID && current.isOpen && current.activeView === 'preview') {
              return state;
            }

            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: {
                ...current,
                isOpen: true,
                activeView: 'preview' as const,
                activeTabId: normalizedTabID,
                touchedAt: Date.now(),
                tabs: current.tabs.map((tab) => (tab.id === normalizedTabID
                  ? { ...tab, touchedAt: Date.now() }
                  : tab)),
              },
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        reorderContextPanelTabs: (directory, activeTabID, overTabID) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          const normalizedActiveTabID = (activeTabID || '').trim();
          const normalizedOverTabID = (overTabID || '').trim();
          if (!normalizedDirectory || !normalizedActiveTabID || !normalizedOverTabID) {
            return;
          }

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            const current = touchContextPanelState(prev);
            if (!current.tabs.some((tab) => tab.id === normalizedActiveTabID) || !current.tabs.some((tab) => tab.id === normalizedOverTabID)) {
              return state;
            }

            const next = reorderContextPanelTabs(current, normalizedActiveTabID, normalizedOverTabID);
            if (next.tabs === current.tabs) {
              return state;
            }

            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: next,
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        closeContextPanelTab: (directory, tabID) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          const normalizedTabID = (tabID || '').trim();
          if (!normalizedDirectory || !normalizedTabID) {
            return;
          }

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            const current = touchContextPanelState(prev);
            if (!current.tabs.some((tab) => tab.id === normalizedTabID)) {
              return state;
            }

            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: closeContextPanelTab(current, normalizedTabID),
            };

            if (normalizedTabID === 'diff') {
              const contextToolDiffByDirectory = { ...state.contextToolDiffByDirectory };
              delete contextToolDiffByDirectory[normalizedDirectory];
              return {
                contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20),
                contextToolDiffByDirectory,
              };
            }

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        // Close the active context-panel tab for a directory (Cmd/Ctrl+W).
        // Returns true when a tab or an already-empty preview was closed.
        closeActiveContextPanelTab: (directory) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          if (!normalizedDirectory) {
            return false;
          }

          const prev = getContextPanelState(get(), normalizedDirectory);
          if (!prev?.isOpen) {
            return false;
          }
          if (prev.tabs.length === 0) {
            get().closeContextPanel(normalizedDirectory);
            return true;
          }

          const activeTabId = resolveActiveContextPanelTabID(prev.tabs, prev.activeTabId);
          if (!activeTabId) {
            return false;
          }

          get().closeContextPanelTab(normalizedDirectory, activeTabId);
          return true;
        },

        closeContextPanel: (directory) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          if (!normalizedDirectory) {
            return;
          }

          set((state) => {
            const prev = getContextPanelState(state, normalizedDirectory);
            if (!prev || !prev.isOpen) {
              return state;
            }

            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: {
                ...touchContextPanelState(prev),
                isOpen: false,
              },
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        toggleContextPanelExpanded: (directory) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          if (!normalizedDirectory) {
            return;
          }

          set((state) => {
            const prev = getContextPanelState(state, normalizedDirectory);
            const current = touchContextPanelState(prev);
            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: {
                ...current,
                expanded: !current.expanded,
              },
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        setContextPanelWidth: (directory, width) => {
          const normalizedDirectory = normalizeContextPanelDirectoryKey((directory || '').trim());
          if (!normalizedDirectory) {
            return;
          }

          set((state) => {
            const prev = getContextPanelState(state, normalizedDirectory);
            const current = touchContextPanelState(prev);
            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: {
                ...current,
                width: clampContextPanelWidth(width),
              },
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        toggleBottomTerminal: () => {
          set((state) => {
            const newOpen = !state.isBottomTerminalOpen;

            if (newOpen && typeof window !== 'undefined') {
              const proportionalHeight = Math.floor(window.innerHeight * 0.32);
              return {
                isBottomTerminalOpen: newOpen,
                bottomTerminalHeight: proportionalHeight,
                hasManuallyResizedBottomTerminal: false,
              };
            }

            return { isBottomTerminalOpen: newOpen };
          });
        },

        setBottomTerminalOpen: (open) => {
          set((state) => {
            if (state.isBottomTerminalOpen === open) {
              if (!open) {
                return state;
              }
              if (!state.hasManuallyResizedBottomTerminal && typeof window !== 'undefined') {
                const proportionalHeight = Math.floor(window.innerHeight * 0.32);
                if (state.bottomTerminalHeight === proportionalHeight && state.hasManuallyResizedBottomTerminal === false) {
                  return state;
                }
                return {
                  isBottomTerminalOpen: open,
                  bottomTerminalHeight: proportionalHeight,
                  hasManuallyResizedBottomTerminal: false,
                };
              }
              return state;
            }

            if (open && typeof window !== 'undefined') {
              const proportionalHeight = Math.floor(window.innerHeight * 0.32);
              return {
                isBottomTerminalOpen: open,
                bottomTerminalHeight: proportionalHeight,
                hasManuallyResizedBottomTerminal: false,
              };
            }

            return { isBottomTerminalOpen: open };
          });
        },

        setBottomTerminalExpanded: (expanded) => {
          set({ isBottomTerminalExpanded: expanded });
        },

        setBottomTerminalHeight: (height) => {
          set({ bottomTerminalHeight: height, hasManuallyResizedBottomTerminal: true });
        },

        setSessionSwitcherOpen: (open) => {
          if (get().isSessionSwitcherOpen === open) {
            return;
          }
          set({ isSessionSwitcherOpen: open });
        },

        setSessionDropdownOpen: (open) => {
          if (get().isSessionDropdownOpen === open) {
            return;
          }
          set({ isSessionDropdownOpen: open });
        },

        setMainTabGuard: (guard) => {
          if (get().mainTabGuard === guard) {
            return;
          }
          set({ mainTabGuard: guard });
        },

        setActiveMainTab: (tab) => {
          const guard = get().mainTabGuard;
          if (guard && !guard(tab)) {
            return false;
          }
          activeMainTabByRuntime.set(runtimeMemoryKey(), tab);
          set({ activeMainTab: tab });
          return true;
        },

        setUsageInsightsView: (view) => {
          set({ usageInsightsView: view === 'limits' ? 'limits' : 'overview' });
        },

        openUsageInsights: (view) => {
          const state = get();
          if (state.mainTabGuard && !state.mainTabGuard('usage')) {
            return false;
          }
          activeMainTabByRuntime.set(runtimeMemoryKey(), 'usage');
          set({
            activeMainTab: 'usage',
            isSettingsDialogOpen: false,
            ...(view ? { usageInsightsView: view === 'limits' ? 'limits' : 'overview' } : {}),
          });
          return true;
        },

        openGuiPage: (key) => {
          const state = get();
          if (state.mainTabGuard && !state.mainTabGuard('plugin')) return false;
          activeMainTabByRuntime.set(runtimeMemoryKey(), 'plugin');
          set({ activeMainTab: 'plugin', activeGuiPage: key,
            guiPageReturnTab: state.activeMainTab === 'plugin' ? state.guiPageReturnTab : state.activeMainTab,
            isSettingsDialogOpen: false, mobileSessionPanelOpen: false });
          return true;
        },
        closeGuiPage: () => get().setActiveMainTab(get().guiPageReturnTab),

        prepareForRuntimeSwitch: (runtimeKey?: string | null) => {
          activeMainTabByRuntime.set(runtimeMemoryKey(runtimeKey), get().activeMainTab);
          set((state) => ({
            contextToolDiffByDirectory: {},
            sessionWorkspacePanelById: Object.fromEntries(Object.entries(state.sessionWorkspacePanelById).map(([key, snapshot]) => [
              key, snapshot.contextToolDiff ? { ...snapshot, contextToolDiff: null } : snapshot,
            ])),
          }));
        },

        restoreForRuntimeSwitch: (runtimeKey?: string | null) => {
          const restored = activeMainTabByRuntime.get(runtimeMemoryKey(runtimeKey)) ?? 'chat';
          set({ activeMainTab: restored === 'plugin' ? 'chat' : restored, activeGuiPage: null, guiPageReturnTab: 'chat' });
        },

        setPendingDiffFile: (filePath, staged = false, scope = null, targetLine) => {
          set({
            pendingDiffFile: filePath,
            pendingDiffStaged: filePath ? staged : false,
            pendingDiffScope: filePath ? scope : null,
            pendingDiffLine: filePath && typeof targetLine === 'number' && Number.isFinite(targetLine)
              ? Math.max(1, Math.trunc(targetLine))
              : null,
          });
        },

        setPendingDiagramFile: (filePath) => {
          set({ pendingDiagramFile: filePath });
        },

        setPendingFileNavigation: (navigation) => {
          set({ pendingFileNavigation: navigation });
        },

        setPendingFileFocusPath: (path) => {
          set({ pendingFileFocusPath: path });
        },

        setPendingFileViewerMode: (mode) => {
          set({ pendingFileViewerMode: mode });
        },

        navigateToDiff: (filePath, staged = false, scope = null, targetLine) => {
          const guard = get().mainTabGuard;
          if (guard && !guard('diff')) {
            return;
          }
          set({
            pendingDiffFile: filePath,
            pendingDiffStaged: staged,
            pendingDiffScope: scope,
            pendingDiffLine: typeof targetLine === 'number' && Number.isFinite(targetLine)
              ? Math.max(1, Math.trunc(targetLine))
              : null,
            activeMainTab: 'diff',
          });
        },

        consumePendingDiffFile: () => {
          const { pendingDiffFile } = get();
          if (pendingDiffFile) {
            set({ pendingDiffFile: null, pendingDiffStaged: false, pendingDiffScope: null, pendingDiffLine: null });
          }
          return pendingDiffFile;
        },

        navigateToDiagram: (filePath) => {
          const guard = get().mainTabGuard;
          if (guard && !guard('diagram')) {
            return;
          }
          set({ pendingDiagramFile: filePath, activeMainTab: 'diagram' });
        },

        consumePendingDiagramFile: () => {
          const { pendingDiagramFile } = get();
          if (pendingDiagramFile) {
            set({ pendingDiagramFile: null });
          }
          return pendingDiagramFile;
        },

        setIsMobile: (isMobile) => {
          set({ isMobile });
        },

        toggleCommandPalette: () => {
          set((state) => ({ isCommandPaletteOpen: !state.isCommandPaletteOpen }));
        },

        setCommandPaletteOpen: (open) => {
          set({ isCommandPaletteOpen: open });
        },

        toggleHelpDialog: () => {
          set((state) => ({ isHelpDialogOpen: !state.isHelpDialogOpen }));
        },

        setHelpDialogOpen: (open) => {
          set({ isHelpDialogOpen: open });
        },

        setAboutDialogOpen: (open) => {
          set({ isAboutDialogOpen: open });
        },

        setOpenCodeStatusDialogOpen: (open) => {
          set({ isOpenCodeStatusDialogOpen: open });
        },

        setOpenCodeStatusText: (text) => {
          set({ openCodeStatusText: text });
        },

        setSessionCreateDialogOpen: (open) => {
          set({ isSessionCreateDialogOpen: open });
        },

        setScheduledTasksDialogOpen: (open) => {
          set({ isScheduledTasksDialogOpen: open });
        },
        setScheduledTaskOpenRequest: (target) => {
          set({ scheduledTaskOpenRequest: target });
        },

        setArchivedSessionsDialogOpen: (open) => {
          set({ isArchivedSessionsDialogOpen: open });
        },

        setSettingsDialogOpen: (open) => {
          set((state) => {
            if (!open) {
              return { isSettingsDialogOpen: false, settingsFocusItemId: null };
            }
            if (state.settingsHasOpenedOnce) {
              return { isSettingsDialogOpen: true };
            }
            return { isSettingsDialogOpen: true, settingsHasOpenedOnce: true };
          });
        },

        setNewWorktreeDialogOpen: (open) => {
          set({ isNewWorktreeDialogOpen: open });
        },

        setModelSelectorOpen: (open, options) => {
          // Opening the model picker closes the agent picker so only one stays open.
          // On close, honor explicit instant so select→dismiss can skip exit animation.
          // When instant is omitted, preserve the open-time flag through the closing render;
          // ModelControls clears it in onOpenChangeComplete.
          set((state) => (open
            ? {
              isModelSelectorOpen: true,
              isAgentSelectorOpen: false,
              isModelSelectorInstant: options?.instant === true,
            }
            : {
              isModelSelectorOpen: false,
              isModelSelectorInstant: options?.instant === true
                ? true
                : options?.instant === false
                  ? false
                  : state.isModelSelectorInstant,
            }));
        },

        setAgentSelectorOpen: (open, options) => {
          // Opening the agent picker closes the model picker so only one stays open.
          set((state) => (open
            ? {
              isAgentSelectorOpen: true,
              isModelSelectorOpen: false,
              isAgentSelectorInstant: options?.instant === true,
            }
            : {
              isAgentSelectorOpen: false,
              // Preserve the source through the closing render; ModelControls clears it on rAF.
              isAgentSelectorInstant: options?.instant === false ? false : state.isAgentSelectorInstant,
            }));
        },

        setSidebarSection: (section) => {
          set({ sidebarSection: section });
        },

        setSettingsPage: (slug) => {
          set((state) => state.settingsPage === slug ? state : { settingsPage: slug, settingsFocusItemId: null });
        },

        openSettingsAtItem: (slug, itemId) => {
          set({ settingsPage: slug, settingsFocusItemId: itemId, isSettingsDialogOpen: true, settingsHasOpenedOnce: true });
        },

        setSettingsProjectsSelectedId: (projectId) => {
          set({ settingsProjectsSelectedId: projectId });
        },

        setSettingsRemoteInstancesSelectedId: (instanceId) => {
          set({ settingsRemoteInstancesSelectedId: instanceId });
        },

        setEventStreamStatus: (status, hint) => {
          set({
            eventStreamStatus: status,
            eventStreamHint: hint ?? null,
          });
        },

        setShowReasoningTraces: (value) => {
          set({ showReasoningTraces: value });
          // Keep the leaf projection flag in lockstep before the next message
          // request (runtime-fetch / event-pipeline / transcript adapter).
          setIncludeReasoningProjection(value);
        },

        setSessionTitleRefreshEnabled: (value) => {
          set({ sessionTitleRefreshEnabled: value });
        },

        setSessionGoalEnabled: (value) => {
          set({ sessionGoalEnabled: value });
        },


        setCollapsibleThinkingBlocks: (value) => {
          set({ collapsibleThinkingBlocks: value });
        },

        setChatRenderMode: (value) => {
          set({ chatRenderMode: value });
        },

        setActivityRenderMode: (value) => {
          set({ activityRenderMode: value });
        },

        setShowDeletionDialog: (value) => {
          set({ showDeletionDialog: value });
        },

        setAutoDeleteEnabled: (value) => {
          set({ autoDeleteEnabled: value });
        },

        setAutoDeleteAfterDays: (days) => {
          const clampedDays = Math.max(1, Math.min(365, days));
          set({ autoDeleteAfterDays: clampedDays });
        },

        setSessionRetentionAction: (value) => {
          set({ sessionRetentionAction: value });
        },

        setAutoDeleteLastRunAt: (timestamp) => {
          set({ autoDeleteLastRunAt: timestamp });
        },

        setMessageLimit: (value) => {
          const clamped = Math.max(10, Math.min(500, Math.round(value)));
          set({ messageLimit: clamped });
        },

        setFontSize: (size) => {
          // Clamp between 50% and 200%
          const clampedSize = Math.max(50, Math.min(200, size));
          set({ fontSize: clampedSize });
          get().applyTypography();
        },

        setCodeFontSize: (size) => {
          const clampedSize = Math.max(50, Math.min(200, size));
          set({ codeFontSize: clampedSize });
          get().applyTypography();
        },

        setGlobalDraftStarters: (refs) => {
          set({ globalDraftStarters: refs });
        },

        setTerminalFontSize: (size) => {
          const rounded = Math.round(size);
          const clamped = Math.max(9, Math.min(52, rounded));
          set({ terminalFontSize: clamped });
        },

        setEditorFontSize: (size) => {
          const rounded = Math.round(size);
          const clamped = Math.max(9, Math.min(32, rounded));
          set({ editorFontSize: clamped });
        },

        setUiFont: (font) => {
          set({ uiFont: font });
        },

        setMonoFont: (font) => {
          set({ monoFont: font });
        },

        setPadding: (size) => {
          // Clamp between 50% and 200%
          const clampedSize = Math.max(50, Math.min(200, size));
          set({ padding: clampedSize });
          get().applyPadding();
        },

        setCornerRadius: (radius) => {
          set({ cornerRadius: radius });
        },

        applyTypography: () => {
          const { fontSize, codeFontSize } = get();
          const root = document.documentElement;

          // 100 = default (1.0x), 50 = half size (0.5x), 200 = double (2.0x)
          const scale = fontSize / 100;
          const codeScale = codeFontSize / 100;
          // Mobile uses MOBILE_SEMANTIC_TYPOGRAPHY (CSS + percentage scale); desktop uses SEMANTIC_TYPOGRAPHY.
          const mobile = typeof document !== 'undefined' && usesMobileTypographyBase(root);

          const keys = Object.keys(SEMANTIC_TYPOGRAPHY) as SemanticTypographyKey[];

          // Default must come from CSS (desktop design-system / mobile.css). Remove overrides.
          if (scale === 1 && codeScale === 1) {
            for (const key of keys) {
              root.style.removeProperty(getTypographyVariable(key));
            }
            return;
          }

          for (const key of keys) {
            const baseValue = getSemanticTypographyBase(key, { mobile });
            const numericValue = parseFloat(baseValue);
            if (!Number.isFinite(numericValue)) {
              continue;
            }
            const typographyScale = key === 'code' ? codeScale : scale;
            if (typographyScale === 1) {
              root.style.removeProperty(getTypographyVariable(key));
              continue;
            }
            if (mobile) {
              // Mobile inline overrides must ride --dpt too; a plain rem inline
              // value would beat the stylesheet's calc(N * var(--dpt)) and
              // silently desync from the physical design-pt scale.
              const px = numericValue * 16 * typographyScale;
              root.style.setProperty(
                getTypographyVariable(key),
                `calc(${Math.round(px * 1000) / 1000} * var(--dpt))`,
              );
            } else {
              root.style.setProperty(getTypographyVariable(key), `${numericValue * typographyScale}rem`);
            }
          }
        },

        applyPadding: () => {
          const { padding } = get();
          const root = document.documentElement;

          const scale = padding / 100;

          if (scale === 1) {
            root.style.removeProperty('--user-padding-scale');
            root.style.removeProperty('--line-height-tight');
            root.style.removeProperty('--line-height-normal');
            root.style.removeProperty('--line-height-relaxed');
            root.style.removeProperty('--line-height-loose');
            return;
          }

          // Apply padding as a percentage scale with non-linear scaling
          // Use square root for more natural scaling at extremes
          const adjustedScale = Math.sqrt(scale);

          // Set the CSS custom property that all spacing tokens reference.
          // Writes the user value name; :root derives --padding-scale from it
          // and icon svgs stack --dpt on it, so app spacing never rides dpt.
          root.style.setProperty('--user-padding-scale', adjustedScale.toString());

          // Dampened line-height scaling at extremes
          const lineHeightScale = 1 + (scale - 1) * 0.15;

          root.style.setProperty('--line-height-tight', (1.25 * lineHeightScale).toFixed(3));
          root.style.setProperty('--line-height-normal', (1.5 * lineHeightScale).toFixed(3));
          root.style.setProperty('--line-height-relaxed', (1.625 * lineHeightScale).toFixed(3));
          root.style.setProperty('--line-height-loose', (2 * lineHeightScale).toFixed(3));
        },

        setDiffLayoutPreference: (mode) => {
          set({ diffLayoutPreference: mode });
        },

        setDiffFileLayout: (filePath, mode) => {
          set((state) => ({
            diffFileLayout: {
              ...state.diffFileLayout,
              [filePath]: mode,
            },
          }));
        },

        setDiffWrapLines: (wrap) => {
          set({ diffWrapLines: wrap });
        },

        setGitChangesViewMode: (mode) => {
          set({ gitChangesViewMode: mode });
        },
 
        setInputBarOffset: (offset) => {
          set({ inputBarOffset: offset });
        },

        setMobileKeyboardMode: (mode) => {
          set((state) => state.mobileKeyboardMode === mode ? state : { mobileKeyboardMode: mode });
        },

        toggleFavoriteModel: (providerID, modelID, variant) => {
          set((state) => ({ favoriteModels: toggleModelFavorite(state.favoriteModels, providerID, modelID, variant) }));
        },

        reorderFavoriteModel: (activeProviderID, activeModelID, overProviderID, overModelID) => {
          set((state) => {
            const favoriteModels = reorderModelFavorite(
              state.favoriteModels,
              activeProviderID,
              activeModelID,
              overProviderID,
              overModelID,
            );
            return favoriteModels === state.favoriteModels ? state : { favoriteModels: favoriteModels as typeof state.favoriteModels };
          });
        },

        setProviderOrder: (orderedProviderIDs) => {
          set((state) => {
            const next = orderedProviderIDs.filter((id) => typeof id === 'string' && id.length > 0);
            const current = state.providerOrder;
            if (current.length === next.length && current.every((id, index) => id === next[index])) {
              return state;
            }
            return { providerOrder: next };
          });
        },

        toggleHiddenModel: (providerID, modelID) => {
          set((state) => {
            const exists = state.hiddenModels.some(
              (item) => item.providerID === providerID && item.modelID === modelID
            );

            if (exists) {
              return {
                hiddenModels: state.hiddenModels.filter(
                  (item) => !(item.providerID === providerID && item.modelID === modelID)
                ),
              };
            }

            return {
              hiddenModels: [{ providerID, modelID }, ...state.hiddenModels],
            };
          });
        },

        isHiddenModel: (providerID, modelID) => {
          const { hiddenModels } = get();
          return hiddenModels.some(
            (item) => item.providerID === providerID && item.modelID === modelID
          );
        },

        hideAllModels: (providerID, modelIDs) => {
          set((state) => {
            const current = state.hiddenModels.filter((item) => item.providerID !== providerID);
            const additions = modelIDs
              .filter((modelID) => typeof modelID === 'string' && modelID.length > 0)
              .map((modelID) => ({ providerID, modelID }));
            return { hiddenModels: [...additions, ...current] };
          });
        },

        showAllModels: (providerID) => {
          set((state) => ({
            hiddenModels: state.hiddenModels.filter((item) => item.providerID !== providerID),
          }));
        },

        toggleModelProviderCollapsed: (providerID) => {
          const normalizedProviderID = typeof providerID === 'string' ? providerID.trim() : '';
          if (!normalizedProviderID) {
            return;
          }

          set((state) => {
            const isCollapsed = state.collapsedModelProviders.includes(normalizedProviderID);
            if (isCollapsed) {
              return {
                collapsedModelProviders: state.collapsedModelProviders.filter((id) => id !== normalizedProviderID),
              };
            }

            return {
              collapsedModelProviders: [...state.collapsedModelProviders, normalizedProviderID],
            };
          });
        },

        setModelProvidersCollapsed: (providerIDs, collapsed) => {
          const normalizedProviderIDs = Array.from(new Set(
            providerIDs
              .filter((providerID): providerID is string => typeof providerID === 'string')
              .map((providerID) => providerID.trim())
              .filter(Boolean)
          ));

          if (normalizedProviderIDs.length === 0) {
            return;
          }

          set((state) => {
            const scopedProviderIDs = new Set(normalizedProviderIDs);
            const untouchedProviders = state.collapsedModelProviders.filter((providerID) => !scopedProviderIDs.has(providerID));

            return {
              collapsedModelProviders: collapsed
                ? [...untouchedProviders, ...normalizedProviderIDs]
                : untouchedProviders,
            };
          });
        },

        isFavoriteModel: (providerID, modelID) => {
          const { favoriteModels } = get();
          return favoriteModels.some(
            (fav) => fav.providerID === providerID && fav.modelID === modelID
          );
        },

        addRecentModel: (providerID, modelID, variant) => {
          set((state) => {
            // Omit unset variant so persisted entries stay round-trip clean.
            const entry = variant === undefined
              ? { providerID, modelID }
              : { providerID, modelID, variant };
            // Remove existing instance if any
            const filtered = state.recentModels.filter(
              (m) => !(m.providerID === providerID && m.modelID === modelID)
            );
            // Add to front, limit to 5
            const recentModels = [entry, ...filtered].slice(0, 5);

            // Using a model promotes its provider to the front of the persisted provider order.
            const providerOrder = state.providerOrder[0] === providerID
              ? state.providerOrder
              : [providerID, ...state.providerOrder.filter((id) => id !== providerID)];

            // Selecting a favorited model updates that favorite's remembered variant
            // in place without changing favorite order.
            const favoriteIndex = state.favoriteModels.findIndex(
              (fav) => fav.providerID === providerID && fav.modelID === modelID
            );
            if (favoriteIndex === -1) {
              return { recentModels, providerOrder };
            }

            const previous = state.favoriteModels[favoriteIndex];
            if (previous.variant === variant) {
              return { recentModels, providerOrder };
            }

            const nextFavorite = variant === undefined
              ? { providerID: previous.providerID, modelID: previous.modelID }
              : { providerID: previous.providerID, modelID: previous.modelID, variant };
            const favoriteModels = state.favoriteModels.slice();
            favoriteModels[favoriteIndex] = nextFavorite;
            return { recentModels, favoriteModels, providerOrder };
          });
        },

        addRecentAgent: (agentName) => {
          const normalized = typeof agentName === 'string' ? agentName.trim() : '';
          if (!normalized) {
            return;
          }
          set((state) => {
            if (state.recentAgents.includes(normalized)) {
              return state;
            }
            const filtered = state.recentAgents;
            return {
              recentAgents: [normalized, ...filtered].slice(0, 5),
            };
          });
        },

        addRecentEffort: (providerID, modelID, variant) => {
          const provider = typeof providerID === 'string' ? providerID.trim() : '';
          const model = typeof modelID === 'string' ? modelID.trim() : '';
          if (!provider || !model) {
            return;
          }
          const key = `${provider}/${model}`;
          const normalizedVariant = typeof variant === 'string' && variant.trim().length > 0 ? variant.trim() : 'default';
          set((state) => {
            const current = state.recentEfforts[key] ?? [];
            if (current.includes(normalizedVariant)) {
              return state;
            }
            const filtered = current;
            return {
              recentEfforts: {
                ...state.recentEfforts,
                [key]: [normalizedVariant, ...filtered].slice(0, 5),
              },
            };
          });
        },

        updateProportionalSidebarWidths: () => {
          if (typeof window === 'undefined') {
            return;
          }

          set((state) => {
            const updates: Partial<UIStore> = {};

            if (state.isBottomTerminalOpen && !state.hasManuallyResizedBottomTerminal) {
              const nextHeight = Math.floor(window.innerHeight * 0.32);
              if (state.bottomTerminalHeight !== nextHeight) {
                updates.bottomTerminalHeight = nextHeight;
              }
            }

            return Object.keys(updates).length > 0 ? updates : state;
          });
        },

        applyTheme: () => {
          const { theme } = get();
          const root = document.documentElement;

          root.classList.remove('light', 'dark');

          if (theme === 'system') {
            const systemTheme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
            root.classList.add(systemTheme);
          } else {
            root.classList.add(theme);
          }
        },

        setMultiRunLauncherOpen: (open) => {
          set({ isMultiRunLauncherOpen: open });
        },

        openMultiRunLauncher: () => {
          set({
            isMultiRunLauncherOpen: true,
            isSessionSwitcherOpen: false,
          });
        },

        setTimelineDialogOpen: (open) => {
          set({ isTimelineDialogOpen: open });
        },

        setPromptNavigatorPanelOpen: (open) => {
          set({ isPromptNavigatorPanelOpen: open });
        },

        togglePromptNavigatorPanel: () => {
          set((state) => ({ isPromptNavigatorPanelOpen: !state.isPromptNavigatorPanelOpen }));
        },

        setImagePreviewOpen: (open) => {
          set({ isImagePreviewOpen: open });
        },

        setNativeNotificationsEnabled: (value) => {
          set({ nativeNotificationsEnabled: value });
        },

        setNotificationMode: (mode) => {
          set({ notificationMode: mode });
        },

        setShowTerminalQuickKeysOnDesktop: (value) => {
          set({ showTerminalQuickKeysOnDesktop: value });
        },

        setNotifyOnSubtasks: (value) => {
          set({ notifyOnSubtasks: value });
        },

        setDockBadgeEnabled: (value) => {
          set({ dockBadgeEnabled: value });
        },

        setNotifyOnCompletion: (value) => { set({ notifyOnCompletion: value }); },
        setNotifyOnError: (value) => { set({ notifyOnError: value }); },
        setNotifyOnQuestion: (value) => { set({ notifyOnQuestion: value }); },
        setNotifyOnPermission: (value) => { set({ notifyOnPermission: value }); },
        setNotifyOnScheduledTasks: (value) => { set({ notifyOnScheduledTasks: value }); },
        setNotifyOnAssistants: (value) => { set({ notifyOnAssistants: value }); },
        setNotifyOnGoals: (value) => { set({ notifyOnGoals: value }); },
        setNotificationTemplates: (templates) => { set({ notificationTemplates: templates }); },
        setSummarizeLastMessage: (value) => { set({ summarizeLastMessage: value }); },
        setSummaryThreshold: (value) => { set({ summaryThreshold: value }); },
        setSummaryLength: (value) => { set({ summaryLength: value }); },
        setMaxLastMessageLength: (value) => { set({ maxLastMessageLength: value }); },
        setPersistChatDraft: (value) => {
          set({ persistChatDraft: value });
        },
        setShowOpenCodeUpdateNotifications: (value) => {
          set({ showOpenCodeUpdateNotifications: value });
        },
        setInputSpellcheckEnabled: (value) => {
          set({ inputSpellcheckEnabled: value });
        },
        setWideChatLayoutEnabled: (value) => {
          set({ wideChatLayoutEnabled: value });
        },
        setCodeBlockLineWrap: (value) => {
          set({ codeBlockLineWrap: value });
        },
        setShowToolFileIcons: (value) => {
          set({ showToolFileIcons: value });
        },
        setShowTurnChangedFiles: (value) => {
          set({ showTurnChangedFiles: value });
        },
        setShowExpandedBashTools: (value) => {
          set({ showExpandedBashTools: value });
        },
        setShowSubagentTaskDetails: (value) => {
          set({ showSubagentTaskDetails: value });
        },

        setTimeFormatPreference: (value) => {
          set({ timeFormatPreference: value });
        },

        setWeekStartPreference: (value) => {
          set({ weekStartPreference: value });
        },
        setSidebarView: (value) => {
          set({ sidebarView: value });
        },
        setDesktopWindowControlsPosition: (value) => {
          set({ desktopWindowControlsPosition: value });
        },
        setUserMessageRenderingMode: (value) => {
          set({ userMessageRenderingMode: value });
        },
        setCollapsibleUserMessages: (value) => {
          set({ collapsibleUserMessages: value });
        },
        setStickyUserHeader: (value) => {
          set({ stickyUserHeader: value });
        },
        setPromptNavigatorEnabled: (value) => {
          set({ promptNavigatorEnabled: value });
        },
        setShowSplitAssistantMessageActions: (value) => {
          set({ showSplitAssistantMessageActions: value });
        },
        setShowAssistantTps: (value) => {
          set({ showAssistantTps: value });
        },
        setAllowPromptingSubagentSessions: (value) => {
          set({ allowPromptingSubagentSessions: value });
        },
        setIsMobileSessionStatusBarCollapsed: (value) => {
          set({ isMobileSessionStatusBarCollapsed: value });
        },
        setMobileSessionPanelOpen: (value) => {
          set({ mobileSessionPanelOpen: value });
        },
        setMobileSessionFilterProjectId: (value) => {
          set({ mobileSessionFilterProjectId: value });
        },
        setOtaChannelOverride: (value) => {
          set({ otaChannelOverride: value });
        },
        setReportUsage: (value) => {
          set({ reportUsage: value });
        },
        viewPagerPage: 'center',
        setViewPagerPage: (page: 'left' | 'center' | 'right') => {
          set({ viewPagerPage: page });
          if (page === 'left') {
            set({ isSessionSwitcherOpen: true, isRightSidebarOpen: false });
          } else if (page === 'right') {
            set({ isRightSidebarOpen: true, isSessionSwitcherOpen: false });
          } else {
            set({ isSessionSwitcherOpen: false, isRightSidebarOpen: false });
          }
        },

        setShortcutOverride: (actionId, combo) => {
          set((state) => ({
            shortcutOverrides: {
              ...state.shortcutOverrides,
              [actionId]: combo,
            },
          }));
        },

        clearShortcutOverride: (actionId) => {
          set((state) => {
            const rest = { ...state.shortcutOverrides };
            delete rest[actionId];
            return { shortcutOverrides: rest };
          });
        },

        resetAllShortcutOverrides: () => {
          set({ shortcutOverrides: {} });
        },

        setFileEditorKeymap: (value) => {
          set({ fileEditorKeymap: normalizeFileEditorKeymap(value) });
        },

        setExpandedInput: (value) => {
          set({ isExpandedInput: value });
        },

        setWorkStatusPanelEnabled: (enabled) => {
          set({ workStatusPanelEnabled: enabled, workStatusOverlayOpen: false });
        },

        setWorkStatusPanelVisible: (visible) => {
          set((state) => (state.workStatusPanelVisible === visible ? state : { workStatusPanelVisible: visible }));
        },

        setWorkStatusPanelFits: (fits) => {
          set((state) => (state.workStatusPanelFits === fits ? state : { workStatusPanelFits: fits }));
        },

        setWorkStatusOverlayOpen: (open) => {
          set({ workStatusOverlayOpen: open });
        },

        setWorkStatusSectionVisible: (id, visible) => {
          set((state) => {
            const hidden = state.workStatusHiddenSections.filter((entry) => entry !== id);
            if (!visible) hidden.push(id);
            return { workStatusHiddenSections: hidden };
          });
        },

        setWorkStatusHiddenSections: (ids) => {
          set({ workStatusHiddenSections: ids });
        },

        setWorkStatusSectionOrder: (ids) => {
          set({ workStatusSectionOrder: ids });
        },

        setWorkStatusSectionExpanded: (id, expanded) => {
          set((state) => ({
            workStatusExpandedSections: { ...state.workStatusExpandedSections, [id]: expanded },
          }));
        },

        setWorkStatusScrollTop: (scrollTop) => {
          set({ workStatusScrollTop: scrollTop });
        },
      }),
      {
        name: 'ui-store',
        storage: createDeferredSafeJSONStorage(),
        version: 14,
        migrate: (persistedState, version) => {
          if (!persistedState || typeof persistedState !== 'object') {
            return persistedState;
          }
          const state = persistedState as Record<string, unknown>;
          delete state.mermaidRenderingMode;

          // v11 -> v12: one-shot upgrade of legacy compact-chat defaults.
          migrateCompactChatDefaultsForPersistVersion(state, version);

          // v10 -> v11: move the previous default sidebar width to the tighter default.
          if (version < 11 && state.sidebarWidth === 280) {
            state.sidebarWidth = LEFT_SIDEBAR_MIN_WIDTH;
          }

          // v9 -> v10: remove obsolete single-file diff view mode setting
          if (version < 10) {
            delete state.diffViewMode;
          }

          // v12 -> v13: context/plan feature removed — drop notes/todo panel
          // heights and normalize any lingering context/plan UI state to chat.
          if (version < 13) {
            delete state.notesPanelHeight;
            delete state.todoPanelHeight;
            if (state.activeMainTab === 'plan' || state.activeMainTab === 'context') {
              state.activeMainTab = 'chat';
            }
            if (state.rightSidebarTab === 'context') {
              state.rightSidebarTab = 'files';
            }
          }

          // v0 -> v1: reset legacy notification templates
          if (version < 1) {
            if (isLegacyDefaultTemplates(state.notificationTemplates)) {
              state.notificationTemplates = {
                completion: { ...EMPTY_NOTIFICATION_TEMPLATES.completion },
                error: { ...EMPTY_NOTIFICATION_TEMPLATES.error },
                question: { ...EMPTY_NOTIFICATION_TEMPLATES.question },
                subtask: { ...EMPTY_NOTIFICATION_TEMPLATES.subtask },
              };
            }
          }

          // v2 -> v3: collapse 3 memory-limit fields into single messageLimit.
          // Pick the best user-customised value (prefer historical, fall back to active).
          // Discard old defaults (90/120/180) — they become the new single default (200).
          if (version < 3) {
            const OLD_DEFAULTS = new Set([90, 120, 180, 220]);
            const hist = state.memoryLimitHistorical as number | undefined;
            const active = state.memoryLimitActiveSession as number | undefined;

            // If user had a non-default custom value, keep it as the new messageLimit.
            if (typeof hist === 'number' && !OLD_DEFAULTS.has(hist)) {
              state.messageLimit = hist;
            } else if (typeof active === 'number' && !OLD_DEFAULTS.has(active)) {
              state.messageLimit = active;
            }
            // Otherwise leave undefined → Zustand uses the initial default (200).

            delete state.memoryLimitHistorical;
            delete state.memoryLimitViewport;
            delete state.memoryLimitActiveSession;
          }

          if (
            typeof state.rightSidebarTab !== 'string'
            || (state.rightSidebarTab !== 'git' && state.rightSidebarTab !== 'files' && state.rightSidebarTab !== 'browser')
          ) {
            state.rightSidebarTab = 'files';
          }

          state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);

          if (version < 5) {
            if (!state.shortcutOverrides || typeof state.shortcutOverrides !== 'object') {
              state.shortcutOverrides = {};
            } else {
              const overrides = state.shortcutOverrides as Record<string, unknown>;
              const cleaned: Record<string, string> = {};
              for (const [key, value] of Object.entries(overrides)) {
                if (typeof key === 'string' && typeof value === 'string') {
                  cleaned[key] = value;
                }
              }
              state.shortcutOverrides = cleaned;
            }
          }

          if (version < 6) {
            state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);
          }

          if (version < 7) {
            state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);
          }

          if (version < 8) {
            if (state.gitChangesViewMode !== 'flat' && state.gitChangesViewMode !== 'tree') {
              state.gitChangesViewMode = 'tree';
            }
          }

          state.fileEditorKeymap = normalizeFileEditorKeymap(state.fileEditorKeymap);

          return state;
        },
        partialize: (state) => ({
          theme: state.theme,
          isSidebarOpen: state.isSidebarOpen,
          sidebarWidth: state.sidebarWidth,
          isRightSidebarOpen: state.isRightSidebarOpen,
          rightSidebarWidth: state.rightSidebarWidth,
          rightSidebarTab: state.rightSidebarTab,
          contextPanelByDirectory: Object.fromEntries(Object.entries(state.contextPanelByDirectory).map(([directory, panel]) => {
            const tabs = panel.tabs.filter((tab) => tab.mode !== 'btw');
            const { activeView: _activeView, ...layout } = panel;
            return [directory, { ...layout, tabs, activeTabId: resolveActiveContextPanelTabID(tabs, panel.activeTabId), isOpen: panel.isOpen && (panel.tabs.length === 0 || tabs.length > 0) }];
          })),
          isBottomTerminalOpen: state.isBottomTerminalOpen,
          isBottomTerminalExpanded: state.isBottomTerminalExpanded,
          bottomTerminalHeight: state.bottomTerminalHeight,
          isSessionSwitcherOpen: state.isSessionSwitcherOpen,
          activeMainTab: state.activeMainTab === 'plugin' ? 'chat' : state.activeMainTab,
          sidebarSection: state.sidebarSection,
          settingsPage: state.settingsPage,
          settingsHasOpenedOnce: state.settingsHasOpenedOnce,
          settingsProjectsSelectedId: state.settingsProjectsSelectedId,
          settingsRemoteInstancesSelectedId: state.settingsRemoteInstancesSelectedId,
          isSessionCreateDialogOpen: state.isSessionCreateDialogOpen,
          // Note: isSettingsDialogOpen intentionally NOT persisted
          showReasoningTraces: state.showReasoningTraces,
          sessionTitleRefreshEnabled: state.sessionTitleRefreshEnabled,
          sessionGoalEnabled: state.sessionGoalEnabled,
          collapsibleThinkingBlocks: state.collapsibleThinkingBlocks,
          chatRenderMode: state.chatRenderMode,
          activityRenderMode: state.activityRenderMode,
          showDeletionDialog: state.showDeletionDialog,
          autoDeleteEnabled: state.autoDeleteEnabled,
          autoDeleteAfterDays: state.autoDeleteAfterDays,
          sessionRetentionAction: state.sessionRetentionAction,
          autoDeleteLastRunAt: state.autoDeleteLastRunAt,
          messageLimit: state.messageLimit,
          fontSize: state.fontSize,
          codeFontSize: state.codeFontSize,
          globalDraftStarters: state.globalDraftStarters,
          terminalFontSize: state.terminalFontSize,
          editorFontSize: state.editorFontSize,
          uiFont: state.uiFont,
          monoFont: state.monoFont,
          padding: state.padding,
          cornerRadius: state.cornerRadius,
          favoriteModels: state.favoriteModels,
          hiddenModels: state.hiddenModels,
          providerOrder: state.providerOrder,
          collapsedModelProviders: state.collapsedModelProviders,
          recentModels: state.recentModels,
          recentAgents: state.recentAgents,
          recentEfforts: state.recentEfforts,
          diffLayoutPreference: state.diffLayoutPreference,
          diffWrapLines: state.diffWrapLines,
          gitChangesViewMode: state.gitChangesViewMode,
          nativeNotificationsEnabled: state.nativeNotificationsEnabled,
          notificationMode: state.notificationMode,
          showTerminalQuickKeysOnDesktop: state.showTerminalQuickKeysOnDesktop,
          notifyOnSubtasks: state.notifyOnSubtasks,
          dockBadgeEnabled: state.dockBadgeEnabled,
          notifyOnCompletion: state.notifyOnCompletion,
          notifyOnError: state.notifyOnError,
          notifyOnQuestion: state.notifyOnQuestion,
          notifyOnPermission: state.notifyOnPermission,
          notifyOnScheduledTasks: state.notifyOnScheduledTasks,
          notifyOnAssistants: state.notifyOnAssistants,
          notifyOnGoals: state.notifyOnGoals,
          notificationTemplates: state.notificationTemplates,
          summarizeLastMessage: state.summarizeLastMessage,
          summaryThreshold: state.summaryThreshold,
          summaryLength: state.summaryLength,
          maxLastMessageLength: state.maxLastMessageLength,
          persistChatDraft: state.persistChatDraft,
          showOpenCodeUpdateNotifications: state.showOpenCodeUpdateNotifications,
          inputSpellcheckEnabled: state.inputSpellcheckEnabled,
          wideChatLayoutEnabled: state.wideChatLayoutEnabled,
          workStatusPanelEnabled: state.workStatusPanelEnabled,
          workStatusHiddenSections: state.workStatusHiddenSections,
          workStatusSectionOrder: state.workStatusSectionOrder,
          workStatusExpandedSections: state.workStatusExpandedSections,
          workStatusScrollTop: state.workStatusScrollTop,
          codeBlockLineWrap: state.codeBlockLineWrap,
          showToolFileIcons: state.showToolFileIcons,
          showTurnChangedFiles: state.showTurnChangedFiles,
          showExpandedBashTools: state.showExpandedBashTools,
          showSubagentTaskDetails: state.showSubagentTaskDetails,
          timeFormatPreference: state.timeFormatPreference,
          weekStartPreference: state.weekStartPreference,
          sidebarView: state.sidebarView,
          desktopWindowControlsPosition: state.desktopWindowControlsPosition,
          userMessageRenderingMode: state.userMessageRenderingMode,
          collapsibleUserMessages: state.collapsibleUserMessages,
          stickyUserHeader: state.stickyUserHeader,
          promptNavigatorEnabled: state.promptNavigatorEnabled,
          showSplitAssistantMessageActions: state.showSplitAssistantMessageActions,
          showAssistantTps: state.showAssistantTps,
          allowPromptingSubagentSessions: state.allowPromptingSubagentSessions,
          isMobileSessionStatusBarCollapsed: state.isMobileSessionStatusBarCollapsed,
          mobileSessionFilterProjectId: state.mobileSessionFilterProjectId,
          otaChannelOverride: state.otaChannelOverride,
          shortcutOverrides: state.shortcutOverrides,
          fileEditorKeymap: state.fileEditorKeymap,
        })
      }
    ),
    {
      name: 'ui-store'
    }
  )
);

subscribeSessionSwitchIntent(() => {
  const state = useUIStore.getState();
  // Guard before setState: persist still projects state for no-op writes.
  if (!state.isModelSelectorOpen && !state.isAgentSelectorOpen) return;
  useUIStore.setState({
    isModelSelectorOpen: false,
    isAgentSelectorOpen: false,
    isModelSelectorInstant: state.isModelSelectorOpen || state.isModelSelectorInstant,
    isAgentSelectorInstant: state.isAgentSelectorOpen || state.isAgentSelectorInstant,
  });
});

// Keep the leaf reasoning-projection flag aligned with the store for the
// entire app lifetime (module init + persist hydrate + setter). runtime-fetch
// and event-pipeline read the leaf module with no store import cycle.
setIncludeReasoningProjection(useUIStore.getState().showReasoningTraces);
const uiStorePersist = useUIStore.persist as {
  onFinishHydration?: (cb: () => void) => (() => void) | void;
  hasHydrated?: () => boolean;
} | undefined;
if (uiStorePersist?.hasHydrated?.()) {
  setIncludeReasoningProjection(useUIStore.getState().showReasoningTraces);
}
if (typeof uiStorePersist?.onFinishHydration === 'function') {
  uiStorePersist.onFinishHydration(() => {
    setIncludeReasoningProjection(useUIStore.getState().showReasoningTraces);
  });
}
