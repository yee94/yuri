import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import { cleanup, computed, effect, keymap, platform, Scroll, signal, Text, untracked, View, type InputRef, type ScrollRef, type ViewRef } from 'nsh';
import { Button, Input, Tab, Tabs } from 'nsh/base';
import { Icon } from './Icon';
import { NativeProjectIcon } from './projects-icon';
import { configuredProjectIcon } from './projects-presentation';
import { t } from './i18n';
import { createActive, createScopeLane, createStore } from './kit';
import { native, bindRemoteRequest } from './runtime';
import { SETTINGS_ENTRIES } from './settings-entries';
import { settingsSearchItems } from './settings-search-core';
import { app, loadConnections, refresh, sessionIndexCheckouts } from './state';
import { DesktopSshPanel } from './desktop-ssh-panel';
import { desktopInstanceChoices, openNewDesktopWindow, switchDesktopWindowConnection, syncHostPoolFromNative } from './desktop-window-manager';
import { list, nameOf, record, text, unwrap, type Project, type Session } from './model';
import { createProjectDirectoryController, projectDirectoryLocation } from './projects-directory';
import { createRemoteProjectsList } from './projects-remote-list';
import {
  mergeSearchConversations,
  mergeUniqueSearchMessages,
  mergeUniqueSearchSessions,
  searchFilesFrom,
  searchMessagesFrom,
  searchSessionsPageFrom,
  type SearchFile,
  type SearchMessage,
  type SearchSession,
} from './projects-search-core';
import { recentSearches } from './search-recents';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import {
  rankCommandPaletteResults,
  type CommandPaletteFocusContext,
  type CommandPaletteRankCandidate,
} from '../ui/src/lib/search/commandPaletteRank';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { getWorkspacePaths, isWorkspaceId, normalizeWorkspacePath } from '../ui/src/lib/workspacePaths';
import {
  readSessionWorktreeMetadata,
  type SessionCheckout,
} from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import type { RemoteHost } from '../ui/src/lib/remote-projects/types';
import {
  resolveDesktopPluginIcon,
  useDesktopWindowActions,
} from './desktop-state';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DesktopModalOverlay,
  DesktopSpinner,
  desktopCloseButtonHoverStyle,
  desktopGlassPillHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  cycleDesktopTheme,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import {
  DesktopKbd,
  DesktopShortcutComboList,
  DesktopShortcutKbd,
  emitDesktopShortcutCommand,
} from './desktop-shortcuts';
import {
  desktopShortcutDisplayCombos,
  desktopShortcutOverrides,
  formatDesktopShortcutDisplay,
  getEffectiveDesktopShortcutCombo,
  guiPluginShortcutToDesktopAction,
} from './desktop-shortcut-registry';

type PaletteCategory = 'all' | 'sessions' | 'files' | 'projects' | 'commands' | 'settings';
type PaletteGroup = Exclude<PaletteCategory, 'all'>;
type SearchDomain = 'sessions' | 'messages' | 'files';

type PaletteItem = {
  canRun?: () => boolean;
  id: string;
  category: PaletteGroup;
  title: string;
  detail?: string;
  keywords?: string;
  snippet?: string;
  speaker?: string;
  updated?: number;
  subtitle?: string;
  shortcut?: string;
  icon: Parameters<typeof Icon>[0]['name'];
  projectMark?: Parameters<typeof NativeProjectIcon>[0]['project'];
  isMore?: boolean;
  keepOpen?: boolean;
  run: () => void;
};

const PALETTE_CATEGORIES: readonly PaletteCategory[] = [
  'all',
  'sessions',
  'files',
  'projects',
  'commands',
  'settings',
];

const SEARCH_PREVIEW_LIMIT = 6;
const SINGLE_CATEGORY_PREVIEW_LIMIT = 15;
const SEARCH_DEBOUNCE_MS = 160;

function shortDirName(directory: string): string {
  const norm = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

/** Resolves the workspace directory used for command-palette file search (`/api/fs/find`). */
export function resolveDesktopCommandPaletteFocusDirectory(input: {
  activeChat: { kind: string; directory?: string; remote?: unknown } | null;
  draftDirectory: string;
  activeProjectId: string | null;
  lastSessionDirectory: string;
  projects: readonly Project[];
}): string | null {
  const candidates = [
    input.activeChat?.kind === 'session' && !input.activeChat.remote ? input.activeChat.directory : '',
    input.draftDirectory,
    input.activeProjectId ? input.projects.find(proj => proj.id === input.activeProjectId)?.path : '',
    input.lastSessionDirectory,
  ];
  for (const raw of candidates) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed) return normalizePath(trimmed) || trimmed;
  }
  return null;
}

/** Joins a relative file search hit against its root directory for workbench file tabs. */
export function resolveDesktopFileTabPath(directory: string, filePath: string): string {
  const cleanFile = filePath.trim().replace(/\\/g, '/');
  if (!cleanFile) return '';
  if (cleanFile.startsWith('/') || /^[a-zA-Z]:\//.test(cleanFile)) return cleanFile;
  const cleanDir = directory.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return cleanDir ? `${cleanDir}/${cleanFile.replace(/^\/+/, '')}` : cleanFile;
}

function buildSearchHighlightPattern(query: string): RegExp | null {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return terms.length > 0 ? new RegExp(`(${terms.join('|')})`, 'gi') : null;
}

function renderHighlightedText(value: string, pattern: RegExp | null, highlightBg: string) {
  if (!pattern || !value) return value;
  const parts = value.split(pattern);
  if (parts.length <= 1) return value;
  return parts.map((part, idx) =>
    idx % 2 === 1 ? <Text style={{ backgroundColor: highlightBg, borderRadius: 3 }}>{part}</Text> : part,
  );
}

function splitQueryTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function matchesAllQueryTerms(textValue: string, terms: readonly string[]): boolean {
  if (terms.length === 0) return false;
  const lower = textValue.toLowerCase();
  return terms.every(term => lower.includes(term));
}

function filterDesktopPaletteItems<T>(
  items: readonly T[],
  rawQuery: string,
  getText: (item: T) => string,
  options: { limit: number; threshold?: number; noFuzzy?: boolean },
): T[] {
  const terms = splitQueryTerms(rawQuery);
  if (terms.length === 0) return [];
  const scored = scoreByFuzzyQuery([...items], rawQuery, getText, options).map(entry => entry.item);
  if (terms.length <= 1) return scored;
  const seen = new Set<T>(scored);
  const multiTerm: T[] = [];
  for (const item of items) {
    if (seen.has(item)) continue;
    if (matchesAllQueryTerms(getText(item), terms)) {
      seen.add(item);
      multiTerm.push(item);
    }
  }
  return [...scored, ...multiTerm].slice(0, options.limit);
}

function toSearchSession(ses: Session): SearchSession {
  const worktree = readSessionWorktreeMetadata(ses);
  return {
    id: ses.id,
    title: ses.title,
    directory: ses.directory,
    updated: ses.updated,
    ...(ses.projectID ? { projectID: ses.projectID } : {}),
    ...(worktree?.branch ? { branch: worktree.branch } : {}),
    ...(worktree?.projectId ? { worktreeProjectId: worktree.projectId } : {}),
    ...(worktree?.projectDirectory ? { worktreeProjectDirectory: worktree.projectDirectory } : {}),
  };
}

type SearchSessionHint = {
  projectID?: string;
  branch?: string;
  worktreeProjectId?: string;
  worktreeProjectDirectory?: string;
};

/** Resolves project ownership, repository identity, and git branch for sessions & focus contexts. */
export function createDesktopSearchContextResolver(input: {
  projects: readonly Project[];
  localSessions: readonly Session[];
  serverSessions?: readonly SearchSession[];
  checkouts?: ReadonlyMap<string, SessionCheckout>;
  canonicalRoots?: ReadonlyMap<string, string>;
}) {
  const byId = new Map(input.projects.map(proj => [proj.id, proj]));
  const byPath = input.projects
    .flatMap(project =>
      getWorkspacePaths(project)
        .map(p => normalizePath(p))
        .filter((p): p is string => Boolean(p))
        .map(path => ({ project, path })),
    )
    .sort((a, b) => b.path.length - a.path.length);

  const matchProjectByPath = (rawPath: string | null | undefined): Project | undefined => {
    const norm = normalizePath(rawPath) || (typeof rawPath === 'string' ? rawPath.replace(/\\/g, '/').replace(/\/+$/, '') : '');
    if (!norm) return undefined;
    return byPath.find(
      entry => norm === entry.path || norm.startsWith(entry.path.endsWith('/') ? entry.path : `${entry.path}/`),
    )?.project;
  };

  const knownById = new Map<string, SearchSessionHint>();
  const dirHints = new Map<string, Omit<SearchSessionHint, 'branch'>>();
  const recordHint = (id: string, directory: string, hint: SearchSessionHint) => {
    if (id && !knownById.has(id)) knownById.set(id, hint);
    const normDir = normalizePath(directory);
    if (!normDir) return;
    const prev = dirHints.get(normDir);
    const projectID = prev?.projectID || hint.projectID;
    const worktreeProjectId = prev?.worktreeProjectId || hint.worktreeProjectId;
    const worktreeProjectDirectory = prev?.worktreeProjectDirectory || hint.worktreeProjectDirectory;
    if (projectID || worktreeProjectId || worktreeProjectDirectory) {
      dirHints.set(normDir, { projectID, worktreeProjectId, worktreeProjectDirectory });
    }
  };

  for (const ses of input.localSessions) {
    const wt = readSessionWorktreeMetadata(ses);
    recordHint(ses.id, ses.directory, {
      projectID: ses.projectID,
      branch: wt?.branch,
      worktreeProjectId: wt?.projectId,
      worktreeProjectDirectory: wt?.projectDirectory,
    });
  }
  for (const ses of input.serverSessions ?? []) {
    recordHint(ses.id, ses.directory, {
      projectID: ses.projectID,
      branch: ses.branch,
      worktreeProjectId: ses.worktreeProjectId,
      worktreeProjectDirectory: ses.worktreeProjectDirectory,
    });
  }

  const resolve = (target: {
    directory?: string | null;
    sessionId?: string;
    projectID?: string;
    branch?: string;
    worktreeProjectId?: string;
    worktreeProjectDirectory?: string;
  }) => {
    const normDir = normalizePath(target.directory) || '';
    const known = target.sessionId ? knownById.get(target.sessionId) : undefined;
    const dirHint = normDir ? dirHints.get(normDir) : undefined;
    const wtProjId = target.worktreeProjectId || known?.worktreeProjectId || dirHint?.worktreeProjectId;
    const wtProjDir = target.worktreeProjectDirectory || known?.worktreeProjectDirectory || dirHint?.worktreeProjectDirectory;
    const openCodeProjId = target.projectID || known?.projectID || dirHint?.projectID;
    const checkout = normDir ? input.checkouts?.get(normDir) : undefined;
    const branch = target.branch || known?.branch || checkout?.branch || undefined;

    const canonicalRoot = openCodeProjId ? input.canonicalRoots?.get(openCodeProjId) : undefined;
    const project =
      (wtProjId ? byId.get(wtProjId) : undefined) ??
      (openCodeProjId ? byId.get(openCodeProjId) : undefined) ??
      (canonicalRoot ? matchProjectByPath(canonicalRoot) : undefined) ??
      (wtProjDir ? matchProjectByPath(wtProjDir) : undefined) ??
      matchProjectByPath(normDir);

    const projectId = project?.id ?? (openCodeProjId ? `oc:${openCodeProjId}` : undefined);
    const label = project?.name || (target.directory ? shortDirName(target.directory) : '');
    return {
      project,
      projectId,
      projectPath: project?.path,
      branch,
      label,
      directory: normDir || undefined,
    };
  };

  return { projects: input.projects, byId, resolve };
}

/** Resolves the focus context (worktree directory, project, branch) for context-aware search ranking. */
export function resolveDesktopCommandPaletteFocusContext(input: {
  focusDirectory: string | null;
  activeChat: { kind: string; id?: string; directory?: string; remote?: unknown } | null;
  activeProjectId: string | null;
  resolver: ReturnType<typeof createDesktopSearchContextResolver>;
}): CommandPaletteFocusContext | null {
  const activeSessionId =
    input.activeChat?.kind === 'session' && !input.activeChat.remote ? input.activeChat.id : undefined;
  const resolved = input.resolver.resolve({
    directory: input.focusDirectory,
    sessionId: activeSessionId,
  });
  const fallbackProject =
    !resolved.project && input.activeProjectId ? input.resolver.byId.get(input.activeProjectId) : undefined;
  const projectId = resolved.projectId ?? fallbackProject?.id ?? null;
  const projectPath = resolved.projectPath ?? fallbackProject?.path ?? null;
  const directory = resolved.directory ?? input.focusDirectory ?? null;
  const branch = resolved.branch ?? null;
  if (!directory && !projectId && !projectPath && !branch) return null;
  return { directory, projectId, projectPath, branch };
}

/** Merges authoritative server session title hits with locally cached sessions matching the query. */
export function mergeDesktopSessionHits(
  serverSessions: readonly SearchSession[],
  localSessions: readonly Session[],
  query: string,
): SearchSession[] {
  const terms = splitQueryTerms(query);
  const seen = new Set<string>();
  const merged: SearchSession[] = [];
  for (const row of serverSessions) {
    if (!seen.has(row.id)) {
      seen.add(row.id);
      merged.push(row);
    }
  }
  if (terms.length > 0) {
    const remaining: Session[] = [];
    for (const ses of localSessions) {
      if (seen.has(ses.id)) continue;
      if (matchesAllQueryTerms(ses.title ?? '', terms)) {
        seen.add(ses.id);
        merged.push(toSearchSession(ses));
      } else {
        remaining.push(ses);
      }
    }
    if (remaining.length > 0) {
      const fuzzyLocal = scoreByFuzzyQuery(remaining, query, ses => ses.title ?? '', {
        limit: 20,
        threshold: 0.45,
      });
      for (const { item: ses } of fuzzyLocal) {
        if (seen.has(ses.id)) continue;
        seen.add(ses.id);
        merged.push(toSearchSession(ses));
      }
    }
  }
  return merged;
}

function formatCompactDateTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return time;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const desktopCommandPaletteConnectionKey = () => {
  const conn = app.connection();
  return conn ? `${conn.id}:${conn.url}:${conn.authorizationID ?? ''}` : '';
};

/** The last query, filter and settled results of the palette, restored on reopen for the same connection. */
type RetainedPaletteSearch = {
  connectionKey: string;
  queryText: string;
  category: PaletteCategory;
  settledTerm: string;
  serverSessions: SearchSession[];
  contentMessages: SearchMessage[];
  fileHits: SearchFile[];
  remoteHits: Awaited<ReturnType<ReturnType<typeof createRemoteProjectsList>['search']>>;
  globalSessionsCursor: string | null;
  focusSessionsCursor: string | null;
  focusSessionsDir: string | null;
};
let retainedPaletteSearch: RetainedPaletteSearch | null = null;

export function DesktopCommandPalette(props?: { onOpenDraftMiniChat?: () => void }) {
  const { desktopState } = useDesktopWindowActions();
  return (
    <DesktopModalOverlay
      testID="desktop-command-palette"
      open={() => desktopState.commandPaletteOpen()}
      onClose={() => desktopState.commandPaletteOpen.set(false)}
      zIndex={90}
      alignTop
      padding={24}
    >
      {() => (
        <Each of={[desktopCommandPaletteConnectionKey()]} key={k => k}>
          {() => <DesktopCommandPaletteBody onOpenDraftMiniChat={props?.onOpenDraftMiniChat} />}
        </Each>
      )}
    </DesktopModalOverlay>
  );
}

function DesktopCommandPaletteBody(props: { onOpenDraftMiniChat?: () => void }) {
  const {
    desktopOpenContextTab,
    desktopOpenMainTab,
    desktopOpenNewSession,
    desktopOpenPluginPage,
    desktopOpenRightSidebar,
    desktopOpenSession,
    desktopOpenSettings,
    desktopOpenSetupTour,
    desktopOpenShortcutsHelp,
    desktopResetZoom,
    desktopState,
    desktopToggleBottomTerminal,
    desktopToggleContextPanel,
    desktopToggleSidebar,
    desktopZoomIn,
    desktopZoomOut,
    owner,
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const lane = createScopeLane({
    active: () => desktopState.commandPaletteOpen(),
    requireLifecycleActive: false,
  });
  const remote = createRemoteProjectsList(
    () => desktopState.commandPaletteOpen(),
    () => false,
    { requireLifecycleActive: false },
  );
  const [palette, setPalette] = createStore({
    queryText: '',
    category: 'all' as PaletteCategory,
    selectedIndex: 0,
  });
  const settledTerm = signal('');
  const serverSessions = signal<SearchSession[]>([]);
  const contentMessages = signal<SearchMessage[]>([]);
  const fileHits = signal<SearchFile[]>([]);
  const remoteHits = signal<Awaited<ReturnType<typeof remote.search>>>([]);
  const pendingDomains = signal<SearchDomain[]>([]);
  const remotePending = signal(false);
  const domainErrors = signal<Partial<Record<SearchDomain, string>>>({});
  const expandedGroups = signal<PaletteGroup[]>([]);
  const globalSessionsCursor = signal<string | null>(null);
  const focusSessionsCursor = signal<string | null>(null);
  const focusSessionsDir = signal<string | null>(null);
  const loadingMoreSessions = signal(false);
  const canonicalRoots = signal<ReadonlyMap<string, string>>(new Map());
  let canonicalFetched = false;
  let canonicalInFlight = false;
  let listScrollRef: ScrollRef | null = null;
  let listScrollY = 0;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let searchRev = 0;
  let remoteRev = 0;
  let revalidateRetained = false;
  let paletteInput: InputRef | undefined;
  let selectRetainedQuery = 0;

  const focusDirectory = computed(() =>
    resolveDesktopCommandPaletteFocusDirectory({
      activeChat: desktopState.activeChat(),
      draftDirectory: desktopState.draftDirectory(),
      activeProjectId: desktopState.activeProjectId(),
      lastSessionDirectory: desktopState.lastSessionDirectory(),
      projects: app.projects(),
    }),
  );

  function clearSearchTimers() {
    if (searchTimer !== undefined) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
    }
  }

  function resetRemoteSearchState() {
    clearSearchTimers();
    searchRev++;
    remoteRev++;
    settledTerm.set('');
    serverSessions.set([]);
    contentMessages.set([]);
    fileHits.set([]);
    remoteHits.set([]);
    pendingDomains.set([]);
    remotePending.set(false);
    domainErrors.set({});
    expandedGroups.set([]);
    globalSessionsCursor.set(null);
    focusSessionsCursor.set(null);
    focusSessionsDir.set(null);
    loadingMoreSessions.set(false);
  }

  async function runBackendSearch(rawQuery: string) {
    clearSearchTimers();
    const query = rawQuery.trim();
    const seq = ++searchRev;
    const rSeq = ++remoteRev;
    if (!query || !desktopState.commandPaletteOpen() || !lane.current()) {
      settledTerm.set('');
      serverSessions.set([]);
      contentMessages.set([]);
      fileHits.set([]);
      remoteHits.set([]);
      pendingDomains.set([]);
      remotePending.set(false);
      domainErrors.set({});
      globalSessionsCursor.set(null);
      focusSessionsCursor.set(null);
      focusSessionsDir.set(null);
      loadingMoreSessions.set(false);
      return;
    }
    const op = lane.capture();
    const dir = untracked(focusDirectory);
    const isValid = () => desktopState.commandPaletteOpen() && op.current() && seq === searchRev;

    if (query !== untracked(settledTerm)) {
      serverSessions.set([]);
      contentMessages.set([]);
      fileHits.set([]);
      remoteHits.set([]);
    }
    globalSessionsCursor.set(null);
    focusSessionsCursor.set(null);
    focusSessionsDir.set(dir ?? null);
    loadingMoreSessions.set(false);
    settledTerm.set(query);
    domainErrors.set({});
    const domains: SearchDomain[] = dir ? ['sessions', 'messages', 'files'] : ['sessions', 'messages'];
    pendingDomains.set(domains);

    const settleDomain = async (domain: SearchDomain, work: () => Promise<void>) => {
      try {
        await work();
      } catch (err) {
        if (isValid()) {
          domainErrors.set({ ...untracked(domainErrors), [domain]: String(err) });
        }
      } finally {
        if (isValid()) {
          pendingDomains.set(untracked(pendingDomains).filter(d => d !== domain));
        }
      }
    };

    const remoteTask = remote.current()
      ? (async () => {
          remotePending.set(true);
          try {
            const res = await remote.search(query, () => rSeq === remoteRev);
            if (desktopState.commandPaletteOpen() && rSeq === remoteRev) {
              remoteHits.set(res);
            }
          } catch {
            // Remote host search is best-effort and never blocks local results.
          } finally {
            if (rSeq === remoteRev) remotePending.set(false);
          }
        })()
      : Promise.resolve();

    await Promise.all([
      settleDomain('sessions', async () => {
        // Global title search intentionally includes archived sessions (only excludes system/scheduled tasks).
        const page = searchSessionsPageFrom(
          await op.request(`/api/session?parentID=null&limit=30&order=desc&search=${encodeURIComponent(query)}`),
          30,
        );
        if (!isValid()) return;
        let combined = page.sessions;
        let nextFocusCursor: string | null = null;
        // Only issue a focused directory lookup when the global top-30 was truncated so older
        // sessions in the active worktree cannot be crowded out by newer global matches.
        if (dir && page.hasMore) {
          try {
            const focusPage = searchSessionsPageFrom(
              await op.request(
                `/api/session?directory=${encodeURIComponent(dir)}&parentID=null&limit=30&order=desc&search=${encodeURIComponent(query)}`,
              ),
              30,
            );
            if (!isValid()) return;
            combined = mergeUniqueSearchSessions(combined, focusPage.sessions);
            nextFocusCursor = focusPage.nextCursor;
          } catch {
            // Preserve authoritative global results if the focused supplement fails.
          }
        }
        if (isValid()) {
          serverSessions.set(combined);
          globalSessionsCursor.set(page.nextCursor);
          focusSessionsCursor.set(nextFocusCursor);
        }
      }),
      settleDomain('messages', async () => {
        const hits = searchMessagesFrom(
          await op.request(`/api/yuri/content-search?q=${encodeURIComponent(query)}&limit=30`),
        );
        if (!isValid()) return;
        let combined = hits;
        if (dir && hits.length >= 30) {
          try {
            const focusHits = searchMessagesFrom(
              await op.request(
                `/api/yuri/content-search?q=${encodeURIComponent(query)}&limit=30&directory=${encodeURIComponent(dir)}`,
              ),
            );
            if (!isValid()) return;
            combined = mergeUniqueSearchMessages(combined, focusHits);
          } catch {
            // Preserve authoritative global hits if the focused supplement fails.
          }
        }
        if (isValid()) contentMessages.set(combined);
      }),
      dir
        ? settleDomain('files', async () => {
            const res = searchFilesFrom(
              await op.request(
                `/api/fs/find?location%5Bdirectory%5D=${encodeURIComponent(dir)}&query=${encodeURIComponent(query)}&limit=40&type=file`,
              ),
              dir,
            );
            if (isValid() && untracked(focusDirectory) === dir) fileHits.set(res);
          })
        : Promise.resolve(),
      remoteTask,
    ]);
  }

  async function loadMoreServerSessions() {
    if (untracked(loadingMoreSessions)) return;
    const query = untracked(settledTerm);
    if (!query || !desktopState.commandPaletteOpen() || !lane.current()) return;
    const focusCur = untracked(focusSessionsCursor);
    const globalCur = untracked(globalSessionsCursor);
    const dir = untracked(focusSessionsDir);
    if (!focusCur && !globalCur) return;
    const op = lane.capture();
    const seq = searchRev;
    const isValid = () => desktopState.commandPaletteOpen() && op.current() && seq === searchRev;
    loadingMoreSessions.set(true);
    try {
      const useFocus = Boolean(focusCur && dir);
      const cursor = useFocus ? focusCur! : globalCur!;
      const path = useFocus
        ? `/api/session?directory=${encodeURIComponent(dir!)}&parentID=null&limit=30&order=desc&search=${encodeURIComponent(query)}&cursor=${encodeURIComponent(cursor)}`
        : `/api/session?parentID=null&limit=30&order=desc&search=${encodeURIComponent(query)}&cursor=${encodeURIComponent(cursor)}`;
      const page = searchSessionsPageFrom(await op.request(path), 30);
      if (!isValid()) return;
      const nextCursor = page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : null;
      serverSessions.set(mergeUniqueSearchSessions(untracked(serverSessions), page.sessions));
      if (useFocus) focusSessionsCursor.set(nextCursor);
      else globalSessionsCursor.set(nextCursor);
    } catch {
      // Keep existing results and cursors intact so the user can retry.
    } finally {
      if (seq === searchRev) loadingMoreSessions.set(false);
    }
  }

  function scheduleBackendSearch(value: string) {
    clearSearchTimers();
    const trimmed = value.trim();
    if (!trimmed) {
      void runBackendSearch('');
      return;
    }
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      void runBackendSearch(trimmed);
    }, SEARCH_DEBOUNCE_MS);
  }

  lane.onRetire(() => {
    canonicalFetched = false;
    canonicalInFlight = false;
    canonicalRoots.set(new Map());
    resetRemoteSearchState();
  });
  cleanup(() => {
    resetRemoteSearchState();
  });

  // If the scope lane or focus directory becomes ready while a query is already entered,
  // re-dispatch backend search so cold-start or host-switch queries never stall silently.
  // Also lazily populate canonical OpenCode project roots once per connection so external
  // worktrees resolve back to their owning project for context-aware ranking and labels.
  effect(() => {
    const open = desktopState.commandPaletteOpen();
    const ready = lane.current();
    focusDirectory();
    if (!open || !ready) return;
    untracked(() => {
      if (!canonicalFetched && !canonicalInFlight) {
        canonicalInFlight = true;
        const op = lane.capture();
        void op
          .request('/api/project')
          .then(raw => {
            if (!op.current()) return;
            const rows = unwrap(raw);
            if (!Array.isArray(rows)) return;
            const next = new Map<string, string>();
            for (const item of list(rows)) {
              const id = text(item.id).trim();
              const canonical = normalizePath(text(item.canonical).trim());
              if (id && canonical) next.set(id, canonical);
            }
            canonicalRoots.set(next);
            canonicalFetched = true;
          })
          .catch(() => {
            // Best-effort; allow retry on next open if the host temporarily failed.
          })
          .finally(() => {
            canonicalInFlight = false;
          });
      }
      const q = palette.queryText().trim();
      if (q && (settledTerm() !== q || revalidateRetained) && searchTimer === undefined) {
        revalidateRetained = false;
        void runBackendSearch(q);
      }
    });
  });

  const categoryLabels = (): Record<PaletteCategory, string> => ({
    all: t('commandPalette.filter.all'),
    sessions: t('layout.mainTab.chat'),
    files: t('layout.mainTab.files'),
    projects: t('sessions.sidebar.projectsTitle'),
    commands: t('settings.page.commands.title'),
    settings: t('settings.view.home.title'),
  });

  const staticCommandsAndSettings = computed<{
    commands: PaletteItem[];
    settings: PaletteItem[];
    subSettings: PaletteItem[];
  }>(() => {
    if (!desktopState.commandPaletteOpen()) return { commands: [], settings: [], subSettings: [] };
    const overrides = desktopShortcutOverrides();
    const shortcutLabelFor = (actionId: string) =>
      formatDesktopShortcutDisplay(getEffectiveDesktopShortcutCombo(actionId, overrides)) || undefined;

    const commands: PaletteItem[] = [
      {
        id: 'cmd:new-session',
        category: 'commands',
        title: t('commandPalette.item.newSession'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'new session chat conversation create 新建 对话 会话 聊天',
        shortcut: shortcutLabelFor('new_chat'),
        icon: 'chat-new',
        run: () => desktopOpenNewSession(),
      },
      ...(props.onOpenDraftMiniChat
        ? ([
            {
              id: 'cmd:new-mini-chat',
              category: 'commands',
              title: t('settings.yuri.keyboardShortcuts.action.new_mini_chat.label'),
              subtitle: t('settings.page.commands.title'),
              keywords: 'mini chat floating window popup 小窗 迷你聊天 浮窗',
              shortcut: shortcutLabelFor('new_mini_chat'),
              icon: 'window',
              run: () => {
                props.onOpenDraftMiniChat?.();
              },
            },
          ] satisfies PaletteItem[])
        : []),
      {
        id: 'cmd:new-window',
        category: 'commands',
        title: t('desktopHostSwitcher.actions.openInNewWindow'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'new window open 新窗口 窗口',
        shortcut: shortcutLabelFor('new_window'),
        icon: 'external-link',
        run: () => openNewDesktopWindow(),
      },
      {
        id: 'cmd:toggle-sidebar',
        category: 'commands',
        title: t('commandPalette.item.toggleSidebar'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'toggle sidebar left panel navigation 切换 侧边栏 左侧栏',
        shortcut: shortcutLabelFor('toggle_sidebar'),
        icon: 'layout-left',
        run: () => desktopToggleSidebar(),
      },
      {
        id: 'cmd:toggle-workbench',
        category: 'commands',
        title: t('commandPalette.item.toggleRightSidebar'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'toggle workbench right sidebar panel context 切换 工作台 右侧栏',
        shortcut: shortcutLabelFor('toggle_right_sidebar'),
        icon: 'folder-3',
        run: () => desktopToggleContextPanel(),
      },
      {
        id: 'cmd:open-files',
        category: 'commands',
        title: t('helpDialog.item.openRightSidebarFilesTab'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'files explorer tree workbench 文件 文件树 工作台',
        shortcut: shortcutLabelFor('open_right_sidebar_files'),
        icon: 'list-unordered',
        run: () => desktopOpenRightSidebar('files'),
      },
      {
        id: 'cmd:open-git',
        category: 'commands',
        title: t('helpDialog.item.openRightSidebarGitTab'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'git diff status branch changes commit 版本 变更 分支 提交',
        shortcut: shortcutLabelFor('open_right_sidebar_git'),
        icon: 'git-branch',
        run: () => desktopOpenRightSidebar('git'),
      },
      {
        id: 'cmd:toggle-terminal',
        category: 'commands',
        title: t('commandPalette.item.toggleTerminal'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'terminal shell bash zsh console pty 终端 命令行 控制台',
        shortcut: shortcutLabelFor('toggle_terminal'),
        icon: 'terminal-box',
        run: () => desktopToggleBottomTerminal(),
      },
      {
        id: 'cmd:open-assistants',
        category: 'commands',
        title: t('assistants.title'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'assistants bots agents 助理 助手 机器人',
        icon: 'robot-2',
        run: () => desktopOpenMainTab('assistant'),
      },
      {
        id: 'cmd:open-schedules',
        category: 'commands',
        title: t('sessions.sidebar.header.actions.scheduledTasks'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'schedules cron tasks timer automation 自动化 计划 定时 任务',
        icon: 'time',
        run: () => desktopOpenMainTab('schedule'),
      },
      {
        id: 'cmd:open-usage',
        category: 'commands',
        title: t('usageInsights.title'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'usage limits quota tokens spend analytics cost 用量 额度 统计 套餐 消耗',
        shortcut: shortcutLabelFor('open_usage'),
        icon: 'bar-chart-2',
        run: () => desktopOpenMainTab('usage'),
      },
      {
        id: 'cmd:open-archived-sessions',
        category: 'commands',
        title: t('settings.yuri.archivedSessions.actions.view'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'archived archive sessions history restore unarchive 查看已归档 归档 已归档会话 历史 恢复 取消归档',
        icon: 'archive',
        run: () => desktopOpenSettings({ page: 'archived-sessions' }),
      },
      {
        id: 'cmd:toggle-theme',
        category: 'commands',
        title: t('helpDialog.item.cycleTheme'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'theme dark light appearance color mode cycle 主题 深色 浅色 外观 配色',
        shortcut: shortcutLabelFor('cycle_theme'),
        icon: 'palette',
        run: () => cycleDesktopTheme(),
      },
      {
        id: 'cmd:open-setup-tour',
        category: 'commands',
        title: t('tour.open'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'setup tour guide onboarding welcome 引导 教程 向导',
        icon: 'sparkling',
        run: () => desktopOpenSetupTour(true),
      },
      {
        id: 'cmd:find-in-conversation',
        category: 'commands',
        title: t('chat.find.label'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'find search conversation transcript chat 查找 搜索 对话 会话内',
        shortcut: shortcutLabelFor('find_in_conversation'),
        icon: 'search',
        run: () => {
          const winId = owner.windowId;
          setTimeout(() => emitDesktopShortcutCommand('find-in-conversation', winId), 0);
        },
      },
      {
        id: 'cmd:zoom-in',
        category: 'commands',
        title: t('helpDialog.item.zoomIn'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'zoom in scale larger font 放大 缩放',
        shortcut: shortcutLabelFor('zoom_in'),
        icon: 'add',
        run: () => desktopZoomIn(),
      },
      {
        id: 'cmd:zoom-out',
        category: 'commands',
        title: t('helpDialog.item.zoomOut'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'zoom out scale smaller font 缩小 缩放',
        shortcut: shortcutLabelFor('zoom_out'),
        icon: 'subtract',
        run: () => desktopZoomOut(),
      },
      {
        id: 'cmd:zoom-reset',
        category: 'commands',
        title: t('helpDialog.item.zoomReset'),
        subtitle: t('settings.page.commands.title'),
        keywords: 'zoom reset default scale 重置 缩放',
        shortcut: shortcutLabelFor('zoom_reset'),
        icon: 'restart',
        run: () => desktopResetZoom(),
      },
    ];

    const pluginShortcuts = desktopState.guiPluginShortcuts();
    const shortcutByPageKey = new Map<string, string>();
    for (const shortcut of pluginShortcuts) {
      if (!shortcut.pageKey || shortcutByPageKey.has(shortcut.pageKey)) continue;
      const combo = getEffectiveDesktopShortcutCombo(guiPluginShortcutToDesktopAction(shortcut), overrides);
      const display = formatDesktopShortcutDisplay(combo);
      if (display) shortcutByPageKey.set(shortcut.pageKey, display);
    }
    for (const page of desktopState.guiPluginPages()) {
      commands.push({
        id: `cmd:plugin-page:${page.key}`,
        category: 'commands',
        title: page.title,
        subtitle: t('settings.page.plugins.title'),
        keywords: `${page.pluginId} ${page.title} plugin 插件`,
        shortcut: shortcutByPageKey.get(page.key),
        icon: resolveDesktopPluginIcon(page.icon),
        run: () => desktopOpenPluginPage(page.key),
      });
    }

    const pageKeywords = new Map<string, string[]>();
    const pageMeta = new Map<string, { title: string; icon: Parameters<typeof Icon>[0]['name'] }>();
    for (const item of settingsSearchItems) {
      const bucket = pageKeywords.get(item.page) ?? [];
      bucket.push(item.keywords);
      pageKeywords.set(item.page, bucket);
    }

    const settings: PaletteItem[] = [];
    const seenSettingTitles = new Set<string>();
    for (const entry of SETTINGS_ENTRIES) {
      const title = t(entry.page === 'instances' ? 'settings.page.remoteInstances.title' : entry.title);
      seenSettingTitles.add(title.toLowerCase());
      pageMeta.set(entry.page, { title, icon: entry.icon });
      const extraKeywords = pageKeywords.get(entry.page)?.join(' ') ?? '';
      settings.push({
        id: `settings:${entry.page}`,
        category: 'settings',
        title,
        subtitle: t('settings.view.home.title'),
        keywords: `${entry.page} ${entry.page === 'instances' ? 'remote instances hosts ssh server connection 远程 实例 主机 服务器 连接' : ''} ${extraKeywords}`.trim(),
        icon: entry.icon,
        run: () => desktopOpenSettings({ page: entry.page }),
      });
      if (entry.page === 'general') {
        const shortcutsTitle = t('settings.page.shortcuts.title');
        seenSettingTitles.add(shortcutsTitle.toLowerCase());
        settings.push({
          id: 'settings:shortcuts',
          category: 'settings',
          title: shortcutsTitle,
          subtitle: t('settings.view.home.title'),
          keywords: 'shortcuts keybindings hotkeys keyboard 快捷键 热键 键盘',
          shortcut: shortcutLabelFor('open_help'),
          icon: 'keyboard',
          run: () => desktopOpenShortcutsHelp(true),
        });
      }
    }

    const subSettings: PaletteItem[] = [];
    for (const item of settingsSearchItems) {
      const meta = pageMeta.get(item.page);
      if (!meta) continue;
      const title = t(item.title);
      if (!title || seenSettingTitles.has(title.toLowerCase())) continue;
      subSettings.push({
        id: `settings-field:${item.id}`,
        category: 'settings',
        title,
        subtitle: meta.title,
        keywords: `${item.page} ${meta.title} ${item.keywords}`.trim(),
        icon: meta.icon,
        run: () => desktopOpenSettings({ page: item.page, target: item.id }),
      });
    }

    return { commands, settings, subSettings };
  });

  const contextResolver = computed(() =>
    createDesktopSearchContextResolver({
      projects: app.projects(),
      localSessions: app.sessions(),
      serverSessions: serverSessions(),
      checkouts: sessionIndexCheckouts(),
      canonicalRoots: canonicalRoots(),
    }),
  );

  const focusContext = computed<CommandPaletteFocusContext | null>(() =>
    resolveDesktopCommandPaletteFocusContext({
      focusDirectory: focusDirectory(),
      activeChat: desktopState.activeChat(),
      activeProjectId: desktopState.activeProjectId(),
      resolver: contextResolver(),
    }),
  );

  const rankedAll = computed<PaletteItem[]>(() => {
    if (!desktopState.commandPaletteOpen()) return [];
    const rawQuery = palette.queryText().trim();
    const { commands, settings, subSettings } = staticCommandsAndSettings();
    const resolver = contextResolver();
    const projects = resolver.projects;
    const localSessions = app.sessions();

    if (!rawQuery) {
      const sortedSessions = [...localSessions].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
      const items: PaletteItem[] = [];
      for (const ses of sortedSessions) {
        const wt = readSessionWorktreeMetadata(ses);
        const resolved = resolver.resolve({
          directory: ses.directory,
          sessionId: ses.id,
          projectID: ses.projectID,
          branch: wt?.branch,
          worktreeProjectId: wt?.projectId,
          worktreeProjectDirectory: wt?.projectDirectory,
        });
        items.push({
          id: `ses:${ses.id}`,
          category: 'sessions',
          title: ses.title || t('commandPalette.session.untitled'),
          updated: ses.updated,
          subtitle: resolved.label,
          icon: 'chat-3',
          run: () => desktopOpenSession(ses),
        });
      }
      items.push(...commands);
      for (const proj of projects) {
        items.push({
          id: `proj:${proj.id}`,
          category: 'projects',
          title: proj.name,
          subtitle: proj.path,
          icon: configuredProjectIcon(proj.icon) ?? 'folder',
          projectMark: proj,
          run: () => desktopOpenNewSession(proj, proj.path),
        });
      }
      items.push(...settings);
      return items;
    }

    const queryMatchedBackend = settledTerm() === rawQuery;
    const titleSessions = mergeDesktopSessionHits(
      queryMatchedBackend ? serverSessions() : [],
      localSessions,
      rawQuery,
    );
    const messageHits = queryMatchedBackend ? contentMessages() : [];
    const conversations = mergeSearchConversations(titleSessions, messageHits);
    const activeFocus = focusContext();

    type RankedPaletteCandidate = PaletteItem & CommandPaletteRankCandidate;

    const sessionItems: RankedPaletteCandidate[] = conversations.map(({ session, hit }) => {
      const dir = hit?.directory || session.directory;
      const title = hit?.title || session.title || t('commandPalette.session.untitled');
      const timestamp = Math.max(hit?.createdAt ?? 0, session.updated ?? 0);
      const snippet = hit?.snippet ? hit.snippet.replace(/\s+/g, ' ').trim() : undefined;
      const speaker = hit
        ? t(hit.role === 'user' ? 'commandPalette.message.user' : 'commandPalette.message.assistant')
        : undefined;
      const resolved = resolver.resolve({
        directory: dir,
        sessionId: session.id,
        projectID: session.projectID,
        branch: session.branch,
        worktreeProjectId: session.worktreeProjectId,
        worktreeProjectDirectory: session.worktreeProjectDirectory,
      });
      const projectLabel = resolved.label || shortDirName(dir) || dir;
      return {
        id: hit ? `msg:${session.id}:${hit.messageID}` : `ses:${session.id}`,
        category: 'sessions',
        title,
        detail: snippet || projectLabel,
        snippet,
        speaker,
        updated: timestamp > 0 ? timestamp : undefined,
        time: timestamp > 0 ? timestamp : undefined,
        directory: resolved.directory ?? dir,
        projectId: resolved.projectId,
        branch: resolved.branch,
        subtitle: projectLabel,
        icon: 'chat-3',
        run: () =>
          desktopOpenSession(
            { kind: 'session', id: session.id, title, directory: dir },
            hit ? { messageID: hit.messageID } : undefined,
          ),
      };
    });

    if (queryMatchedBackend) {
      for (const row of remoteHits()) {
        if (!remote.searchCurrent(row)) continue;
        const { target, draft, hit } = row;
        const remoteTime = Math.max(target.updated ?? 0, hit?.createdAt ?? 0) || undefined;
        sessionItems.push({
          id: JSON.stringify([row.key, target.instanceId, target.sessionId, hit?.messageID]),
          category: 'sessions',
          title: target.title || t('commandPalette.session.untitled'),
          detail: hit?.snippet || `${draft.project.name} · ${draft.hostLabel}`,
          snippet: hit?.snippet,
          speaker: hit ? t(hit.role === 'user' ? 'commandPalette.message.user' : 'commandPalette.message.assistant') : undefined,
          subtitle: `${draft.project.name} · ${draft.hostLabel}`,
          updated: remoteTime,
          time: remoteTime,
          icon: 'chat-3',
          canRun: () => remote.searchCurrent(row),
          run: () =>
            desktopOpenSession({
              kind: 'session',
              id: target.sessionId,
              title: target.title,
              directory: target.directory,
              remote: draft.remote,
              remoteProject: draft,
            }, hit ? { messageID: hit.messageID } : undefined),
        });
      }
    }

    const matchedCommands: RankedPaletteCandidate[] = filterDesktopPaletteItems(
      commands,
      rawQuery,
      item => `${item.title} ${item.keywords ?? ''} ${item.subtitle ?? ''}`,
      { limit: 7, threshold: 0.45 },
    ).map(item => ({ ...item, detail: item.keywords || item.subtitle }));

    const matchedSettings: RankedPaletteCandidate[] = filterDesktopPaletteItems(
      [...settings, ...subSettings],
      rawQuery,
      item => `${item.title} ${item.keywords ?? ''} ${item.subtitle ?? ''}`,
      { limit: 8, threshold: 0.45 },
    ).map(item => ({ ...item, detail: item.keywords || item.subtitle }));

    const projectActivity = new Map<string, number>();
    for (const ses of localSessions) {
      if (!ses.updated || ses.updated <= 0) continue;
      const wt = readSessionWorktreeMetadata(ses);
      const proj = resolver.resolve({
        directory: ses.directory,
        sessionId: ses.id,
        projectID: ses.projectID,
        worktreeProjectId: wt?.projectId,
        worktreeProjectDirectory: wt?.projectDirectory,
      }).project;
      if (!proj) continue;
      const prev = projectActivity.get(proj.id) ?? 0;
      if (ses.updated > prev) projectActivity.set(proj.id, ses.updated);
    }

    const matchedProjects: RankedPaletteCandidate[] = filterDesktopPaletteItems(
      projects,
      rawQuery,
      proj => [proj.name, proj.label ?? '', proj.path, ...(proj.paths ?? [])].join(' '),
      { limit: 7, threshold: 0.4 },
    ).map((proj): RankedPaletteCandidate => {
      const activity = projectActivity.get(proj.id);
      return {
        id: `proj:${proj.id}`,
        category: 'projects',
        title: proj.name,
        detail: [proj.label, proj.path].filter(Boolean).join(' '),
        subtitle: proj.path,
        updated: activity,
        time: activity,
        directory: proj.path,
        projectId: proj.id,
        icon: configuredProjectIcon(proj.icon) ?? 'folder',
        projectMark: proj,
        run: () => desktopOpenNewSession(proj, proj.path),
      };
    });

    for (const row of remote.searchProjects(rawQuery)) {
      const { draft } = row;
      matchedProjects.push({
        id: `remote-project:${row.key}`, category: 'projects', icon: configuredProjectIcon(draft.project.icon) ?? 'folder', title: draft.project.name,
        projectMark: { ...draft.project, remote: draft.remote },
        detail: `${draft.hostLabel} · ${draft.directory}`, subtitle: `${draft.hostLabel} · ${draft.directory}`,
        canRun: () => remote.searchCurrent(row),
        run: () => desktopOpenNewSession(draft.project, draft.directory, undefined, draft),
      });
    }
    const focusDir = focusDirectory();
    const scopedFiles =
      queryMatchedBackend && focusDir
        ? fileHits().filter(file => file.directory === focusDir)
        : [];
    const matchedFiles: RankedPaletteCandidate[] = filterDesktopPaletteItems(
      scopedFiles,
      rawQuery,
      file => `${nameOf(file.path)} ${file.path}`,
      { limit: 15, threshold: 0.35 },
    ).map((file): RankedPaletteCandidate => {
      const fullPath = resolveDesktopFileTabPath(file.directory, file.path);
      const displayName = nameOf(file.path);
      return {
        id: `file:${file.directory}:${file.path}`,
        category: 'files',
        title: displayName,
        detail: file.path,
        subtitle: file.path,
        directory: file.directory,
        projectId: activeFocus?.projectId,
        icon: 'file-text',
        run: () =>
          desktopOpenContextTab({
            id: `file:${fullPath}`,
            kind: 'file',
            title: displayName,
            directory: file.directory,
            path: fullPath,
          }),
      };
    });

    return rankCommandPaletteResults<RankedPaletteCandidate>(
      [...sessionItems, ...matchedCommands, ...matchedSettings, ...matchedFiles, ...matchedProjects],
      rawQuery,
      activeFocus,
    );
  });

  const categoryCounts = computed<Record<PaletteCategory, number>>(() => {
    const list = rankedAll();
    const counts: Record<PaletteCategory, number> = {
      all: list.length,
      sessions: 0,
      files: 0,
      projects: 0,
      commands: 0,
      settings: 0,
    };
    for (const item of list) {
      counts[item.category] += 1;
    }
    return counts;
  });

  const visibleItems = computed<PaletteItem[]>(() => {
    const cat = palette.category();
    const list = rankedAll();
    const hasQuery = palette.queryText().trim().length > 0;
    const scoped = cat === 'all' ? list : list.filter(item => item.category === cat);
    if (!hasQuery) {
      if (cat === 'all') {
        const recentSessions = scoped.filter(item => item.category === 'sessions').slice(0, 9);
        const defaultCommands = scoped.filter(item => item.category === 'commands');
        return [...recentSessions, ...defaultCommands].slice(0, 24);
      }
      return scoped.slice(0, 24);
    }

    const activeGroupCount = new Set(scoped.map(item => item.category)).size;
    const previewLimit = activeGroupCount <= 1 ? SINGLE_CATEGORY_PREVIEW_LIMIT : SEARCH_PREVIEW_LIMIT;
    const expanded = expandedGroups();
    const shownByGroup = new Map<PaletteGroup, number>();
    const totalByGroup = new Map<PaletteGroup, number>();
    const result: PaletteItem[] = [];
    for (const item of scoped) {
      const total = (totalByGroup.get(item.category) ?? 0) + 1;
      totalByGroup.set(item.category, total);
      const shown = shownByGroup.get(item.category) ?? 0;
      if (cat === 'all' && !expanded.includes(item.category) && shown >= previewLimit) {
        continue;
      }
      shownByGroup.set(item.category, shown + 1);
      result.push(item);
    }

    const hasMoreServerSessions =
      settledTerm() === palette.queryText().trim() &&
      Boolean(focusSessionsCursor() || globalSessionsCursor());

    if (cat === 'all') {
      const labels = categoryLabels();
      for (const [group, total] of totalByGroup.entries()) {
        const shown = shownByGroup.get(group) ?? 0;
        const remaining = total - shown;
        if (remaining > 0) {
          result.push({
            id: `more:${group}`,
            category: group,
            title: t('commandPalette.group.showMore', { count: remaining }),
            subtitle: labels[group],
            icon: 'arrow-down',
            isMore: true,
            keepOpen: true,
            run: () => {
              if (!untracked(expandedGroups).includes(group)) {
                expandedGroups.set([...untracked(expandedGroups), group]);
              }
            },
          });
        } else if (group === 'sessions' && hasMoreServerSessions) {
          result.push({
            id: 'more:sessions-server',
            category: 'sessions',
            title: loadingMoreSessions() ? t('common.loading') : t('sessions.sidebar.group.showMore'),
            subtitle: labels.sessions,
            icon: 'arrow-down',
            isMore: true,
            keepOpen: true,
            run: () => {
              void loadMoreServerSessions();
            },
          });
        }
      }
    } else if (cat === 'sessions' && hasMoreServerSessions) {
      result.push({
        id: 'more:sessions-server',
        category: 'sessions',
        title: loadingMoreSessions() ? t('common.loading') : t('sessions.sidebar.group.showMore'),
        subtitle: categoryLabels().sessions,
        icon: 'arrow-down',
        isMore: true,
        keepOpen: true,
        run: () => {
          void loadMoreServerSessions();
        },
      });
    }
    return result;
  });

  const visibleErrors = computed<SearchDomain[]>(() => {
    const q = palette.queryText().trim();
    if (!q || settledTerm() !== q) return [];
    const errs = domainErrors();
    return (['sessions', 'messages', 'files'] as const).filter(d => Boolean(errs[d]));
  });

  const isSearching = computed(
    () =>
      palette.queryText().trim().length > 0 &&
      (pendingDomains().length > 0 || remotePending() || settledTerm() !== palette.queryText().trim()),
  );

  const highlightPattern = computed(() => buildSearchHighlightPattern(palette.queryText()));

  const rowHeightFor = (item: PaletteItem) => (item.snippet ? 56 : 36);

  const scrollHeight = computed(() => {
    const items = visibleItems();
    if (items.length === 0) return 96;
    const total = items.reduce((sum, item) => sum + rowHeightFor(item), 16);
    return Math.min(460, Math.max(120, total));
  });

  effect(() => {
    if (desktopState.commandPaletteOpen()) {
      untracked(() => {
        const retained =
          retainedPaletteSearch?.connectionKey === desktopCommandPaletteConnectionKey() ? retainedPaletteSearch : null;
        resetRemoteSearchState();
        if (retained) {
          // Show the previous results at once, then revalidate them once the scope lane is ready.
          settledTerm.set(retained.settledTerm);
          serverSessions.set(retained.serverSessions);
          contentMessages.set(retained.contentMessages);
          fileHits.set(retained.fileHits);
          remoteHits.set(retained.remoteHits);
          globalSessionsCursor.set(retained.globalSessionsCursor);
          focusSessionsCursor.set(retained.focusSessionsCursor);
          focusSessionsDir.set(retained.focusSessionsDir);
        }
        setPalette({
          queryText: retained?.queryText ?? '',
          category: retained?.category ?? 'all',
          selectedIndex: 0,
        });
        listScrollY = 0;
        listScrollRef?.scrollTo({ y: 0, animated: false });
        const q = retained?.queryText.trim() ?? '';
        revalidateRetained = Boolean(q);
        // Typing after reopening replaces the restored query, as in Spotlight.
        selectRetainedQuery = retained?.queryText.length ?? 0;
        if (selectRetainedQuery && paletteInput) {
          paletteInput.setSelection(0, selectRetainedQuery);
          selectRetainedQuery = 0;
        }
        if (q && lane.current()) {
          revalidateRetained = false;
          void runBackendSearch(q);
        }
        void recentSearches.refresh();
      });
    } else {
      untracked(() => {
        resetRemoteSearchState();
      });
    }
  });

  // Only an open palette updates the snapshot; closing retires the lane and clears live state afterwards.
  effect(() => {
    if (!desktopState.commandPaletteOpen()) return;
    const snapshot: RetainedPaletteSearch = {
      connectionKey: desktopCommandPaletteConnectionKey(),
      queryText: palette.queryText(),
      category: palette.category(),
      settledTerm: settledTerm(),
      serverSessions: serverSessions(),
      contentMessages: contentMessages(),
      fileHits: fileHits(),
      remoteHits: remoteHits(),
      globalSessionsCursor: globalSessionsCursor(),
      focusSessionsCursor: focusSessionsCursor(),
      focusSessionsDir: focusSessionsDir(),
    };
    retainedPaletteSearch = snapshot;
  });

  effect(() => {
    palette.queryText();
    palette.category();
    untracked(() => {
      expandedGroups.set([]);
      setPalette('selectedIndex', 0);
      listScrollY = 0;
      listScrollRef?.scrollTo({ y: 0, animated: false });
    });
  });

  effect(() => {
    if (!desktopState.commandPaletteOpen()) return;
    const items = visibleItems();
    const len = items.length;
    if (len <= 0) return;
    const idx = Math.min(palette.selectedIndex(), len - 1);
    if (idx !== palette.selectedIndex()) {
      untracked(() => setPalette('selectedIndex', idx));
    }
    const viewportHeight = scrollHeight() - 12;
    let rowTop = 0;
    for (let i = 0; i < idx; i++) rowTop += rowHeightFor(items[i]!);
    const rowBottom = rowTop + rowHeightFor(items[idx]!) - 1;
    if (rowTop < listScrollY) {
      listScrollY = rowTop;
      listScrollRef?.scrollTo({ y: rowTop, animated: false });
    } else if (rowBottom > listScrollY + viewportHeight) {
      const nextY = Math.max(0, rowBottom - viewportHeight);
      listScrollY = nextY;
      listScrollRef?.scrollTo({ y: nextY, animated: false });
    }
  });

  function applyRecentSearch(query: string) {
    if (!desktopState.commandPaletteOpen()) return;
    setPalette('queryText', query);
    void runBackendSearch(query);
    paletteInput?.focus();
  }

  function execute(item: PaletteItem | undefined) {
    if (!item || !desktopState.commandPaletteOpen() || (item.canRun && !item.canRun())) return;
    if (!item.isMore && palette.queryText().trim()) void recentSearches.record(palette.queryText());
    if (!item.keepOpen) {
      desktopState.commandPaletteOpen.set(false);
    }
    item.run();
  }

  const paletteRowRefs = new Map<string, ViewRef>();

  effect(() => {
    if (!desktopState.commandPaletteOpen()) return;
    if (!desktopWindowAcceptsKeys()) return;
    const unbinds = [
      keymap.bind(
        {
          down: () => {
            const len = visibleItems().length;
            if (len > 0) setPalette('selectedIndex', (palette.selectedIndex() + 1) % len);
          },
          up: () => {
            const len = visibleItems().length;
            if (len > 0) setPalette('selectedIndex', (palette.selectedIndex() - 1 + len) % len);
          },
        },
        { when: 'always', repeat: true, overFocused: true },
      ),
      keymap.bind(
        {
          left: () => {
            const idx = PALETTE_CATEGORIES.indexOf(palette.category());
            setPalette(
              'category',
              PALETTE_CATEGORIES[(idx - 1 + PALETTE_CATEGORIES.length) % PALETTE_CATEGORIES.length]!,
            );
          },
          right: () => {
            const idx = PALETTE_CATEGORIES.indexOf(palette.category());
            setPalette('category', PALETTE_CATEGORIES[(idx + 1) % PALETTE_CATEGORIES.length]!);
          },
          enter: () => {
            execute(visibleItems()[palette.selectedIndex()]);
          },
        },
        { when: 'always', overFocused: true },
      ),
      ...([1, 2, 3, 4, 5, 6, 7, 8, 9] as const).map(n =>
        keymap.bind(
          `mod+${n}`,
          () => {
            execute(visibleItems()[n - 1]);
          },
          { when: 'always', overFocused: true },
        ),
      ),
    ];
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  effect(() => {
    if (!desktopState.commandPaletteOpen()) return;
    const item = visibleItems()[palette.selectedIndex()];
    if (!item) return;
    untracked(() => {
      paletteRowRefs.get(item.id)?.reveal({ vertical: 'nearest', animated: false });
    });
  });

  return (
      <View
        style={{
          ...desktopGlassModalStyle(20),
          width: '100%',
          maxWidth: 896,
          maxHeight: 672,
          overflow: 'hidden',
          flexDirection: 'column',
        }}
      >
        <View
          style={{
            paddingHorizontal: 14,
            paddingTop: 14,
            paddingBottom: 8,
          }}
        >
          <View
            style={{
              height: 40,
              paddingHorizontal: 12,
              borderRadius: 12,
              borderWidth: 0,
              backgroundColor: desktopGlassInsetFill(),
              flexDirection: 'row',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <Icon name="search" size={16} color={p().mutedForeground} />
            <Input
              testID="desktop-command-palette-input"
              ref={node => {
                paletteInput = node ?? undefined;
                if (node && selectRetainedQuery) {
                  node.setSelection(0, selectRetainedQuery);
                  selectRetainedQuery = 0;
                }
              }}
              autoFocus
              value={palette.queryText()}
              onChange={e => {
                setPalette('queryText', e.value);
                scheduleBackendSearch(e.value);
              }}
              onSubmit={() => {
                const items = visibleItems();
                if (items.length > 0) execute(items[palette.selectedIndex()]);
                else if (palette.queryText().trim()) void runBackendSearch(palette.queryText());
              }}
              placeholder={t('commandPalette.input.placeholder')}
              style={{ flex: 1, fontSize: 14, color: p().foreground }}
            />
            <If when={isSearching()}>
              <DesktopSpinner size={13} color={p().mutedForeground} />
            </If>
            <DesktopKbd token="Esc" variant="hint" />
          </View>
        </View>

        <View
          style={{
            paddingHorizontal: 14,
            paddingBottom: 8,
            borderBottomWidth: 0.5,
            borderBottomColor: desktopGlassDividerColor(),
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
          }}
        >
          {PALETTE_CATEGORIES.map(id => {
            const active = () => palette.category() === id;
            const count = () => categoryCounts()[id];
            return (
              <Button
                testID={`desktop-palette-tab-${id}`}
                style={{
                  height: 26,
                  paddingHorizontal: 9,
                  borderRadius: 8,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  backgroundColor: active() ? desktopGlassActiveFill() : 'transparent',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: active() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                onPress={() => setPalette('category', id)}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: active() ? '500' : '400',
                    color: active() ? p().foreground : p().mutedForeground,
                  }}
                >
                  {categoryLabels()[id]}
                </Text>
                <If when={count() > 0}>
                  <Text
                    style={{
                      fontSize: 11,
                      color: p().mutedForeground,
                    }}
                  >
                    {String(count())}
                  </Text>
                </If>
              </Button>
            );
          })}
          <View
            style={{
              marginLeft: 8,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 4,
            }}
          >
            {(['←', '→'] as const).map(arrow => (
              <DesktopKbd token={arrow} variant="hint" />
            ))}
            <Text style={{ fontSize: 11, color: p().mutedForeground, marginLeft: 2 }}>
              {t('commandPalette.filter.switch')}
            </Text>
          </View>
        </View>

        <If when={!palette.queryText().trim() && recentSearches.items().length > 0}>
          <View
            testID="desktop-palette-recents"
            style={{
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderBottomWidth: 0.5,
              borderBottomColor: desktopGlassDividerColor(),
              flexDirection: 'row',
              alignItems: 'flex-start',
              gap: 8,
            }}
          >
            <Text style={{ fontSize: 11, lineHeight: 24, color: p().mutedForeground }}>
              {t('commandPalette.recent.title')}
            </Text>
            <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              <Each of={recentSearches.items()} key={q => q}>
                {q => (
                  <View
                    style={{
                      height: 24,
                      maxWidth: 220,
                      borderRadius: 8,
                      backgroundColor: desktopGlassInsetFill(),
                      flexDirection: 'row',
                      alignItems: 'center',
                    }}
                  >
                    <Button
                      testID={`desktop-palette-recent-${q()}`}
                      style={{ height: 24, minWidth: 0, flexShrink: 1, paddingLeft: 9, paddingRight: 4, borderRadius: 8, justifyContent: 'center' }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => applyRecentSearch(q())}
                    >
                      <Text style={{ fontSize: 12, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                        {q()}
                      </Text>
                    </Button>
                    <Button
                      testID={`desktop-palette-recent-remove-${q()}`}
                      accessibilityLabel={t('commandPalette.recent.removeAria', { query: q() })}
                      style={{ width: 20, height: 24, borderRadius: 8, alignItems: 'center', justifyContent: 'center' }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => void recentSearches.remove(q())}
                    >
                      <Icon name="close" size={10} color={p().mutedForeground} />
                    </Button>
                  </View>
                )}
              </Each>
            </View>
            <Button
              testID="desktop-palette-recents-clear"
              style={{ height: 24, paddingHorizontal: 8, borderRadius: 6, alignItems: 'center', justifyContent: 'center' }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => void recentSearches.clear()}
            >
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>{t('commandPalette.recent.clear')}</Text>
            </Button>
          </View>
        </If>

        <If when={visibleErrors().length > 0}>
          <View
            testID="desktop-palette-errors"
            style={{
              paddingHorizontal: 14,
              paddingVertical: 6,
              borderBottomWidth: 0.5,
              borderBottomColor: desktopGlassDividerColor(),
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Each of={visibleErrors()}>
                {domain => (
                  <Text style={{ fontSize: 11, color: p().error }}>
                    {t(
                      domain() === 'sessions'
                        ? 'commandPalette.error.sessions'
                        : domain() === 'messages'
                          ? 'commandPalette.error.messages'
                          : 'commandPalette.error.files',
                    )}
                  </Text>
                )}
              </Each>
            </View>
            <Button
              testID="desktop-palette-retry"
              style={{
                height: 24,
                paddingHorizontal: 8,
                borderRadius: 6,
                backgroundColor: desktopGlassHoverFill(),
                alignItems: 'center',
                justifyContent: 'center',
              }}
              onPress={() => void runBackendSearch(palette.queryText())}
            >
              <Text style={{ fontSize: 11, color: p().foreground }}>
                {t('layout.browserProvider.retry')}
              </Text>
            </Button>
          </View>
        </If>

        <Scroll
          ref={node => { listScrollRef = node; }}
          onScroll={e => { listScrollY = e.offset.y; }}
          style={{
            height: scrollHeight(),
            padding: 6,
          }}
        >
          <If
            when={visibleItems().length > 0}
            else={() => (
              <View style={{ padding: 28, alignItems: 'center' }}>
                <If
                  when={isSearching()}
                  else={
                    <If when={visibleErrors().length === 0}>
                      <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                        {t('commandPalette.empty.noResults')}
                      </Text>
                    </If>
                  }
                >
                  <DesktopSpinner size={16} color={p().mutedForeground} />
                </If>
              </View>
            )}
          >
            <View style={{ gap: 1 }}>
              <Each of={visibleItems()} key={item => item.id}>
                {(itemAccessor, idx) => {
                  const item = () => itemAccessor();
                  const active = () => palette.selectedIndex() === idx();
                  const dateLabel = computed(() => {
                    const updated = item().updated;
                    return updated !== undefined ? formatCompactDateTime(updated) : '';
                  });
                  const shortcutHint = () =>
                    !item().isMore && idx() < 9 ? keymap.label(`mod+${idx() + 1}`) : item().shortcut;
                  const showMeta = () =>
                    !!item().subtitle &&
                    (item().category === 'sessions' ||
                      item().category === 'files' ||
                      item().category === 'projects' ||
                      item().isMore ||
                      palette.category() === 'all');
                  const highlightBg = () => desktopColorWithAlpha(p().primary, 0.22);
                  return (
                    <Button
                      ref={node => {
                        const id = item().id;
                        if (node) paletteRowRefs.set(id, node);
                        else paletteRowRefs.delete(id);
                      }}
                      testID={`desktop-palette-item-${item().id}`}
                      onMouseEnter={() => setPalette('selectedIndex', idx())}
                      style={{
                        minHeight: item().snippet ? 54 : 35,
                        paddingHorizontal: 10,
                        paddingVertical: item().snippet ? 6 : 0,
                        borderRadius: 10,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 8,
                        backgroundColor: active() ? desktopGlassActiveFill() : 'transparent',
                      }}
                      hoverStyle={{
                        backgroundColor: active() ? desktopGlassActiveFill() : desktopGlassHoverFill(),
                      }}
                      onPress={() => execute(item())}
                    >
                      <If when={item().projectMark?.iconImage} else={<Icon name={item().icon} size={14} color={p().mutedForeground} />}>
                        <NativeProjectIcon project={item().projectMark} active size={14} fallback={<Icon name={item().icon} size={14} color={p().mutedForeground} />} />
                      </If>
                      <View
                        style={{
                          flex: 1,
                          minWidth: 0,
                          flexDirection: 'column',
                          justifyContent: 'center',
                          gap: 2,
                        }}
                      >
                        <View
                          style={{
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 6,
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 13,
                              fontWeight: item().snippet ? '500' : '400',
                              color: item().isMore ? p().mutedForeground : p().foreground,
                              flexShrink: 1,
                              minWidth: 0,
                              numberOfLines: 1,
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {item().isMore
                              ? item().title
                              : renderHighlightedText(item().title, highlightPattern(), highlightBg())}
                          </Text>
                          <If when={!!dateLabel()}>
                            <Text
                              style={{
                                flexShrink: 0,
                                fontSize: 11,
                                color: p().mutedForeground,
                              }}
                            >
                              {dateLabel()}
                            </Text>
                          </If>
                        </View>
                        <If when={!!item().snippet}>
                          <Text
                            style={{
                              fontSize: 11.5,
                              lineHeight: 16,
                              color: p().mutedForeground,
                              numberOfLines: 2,
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {item().speaker ? `${item().speaker}: ` : ''}
                            {renderHighlightedText(item().snippet ?? '', highlightPattern(), highlightBg())}
                          </Text>
                        </If>
                      </View>
                      <If when={showMeta()}>
                        <Text
                          style={{
                            maxWidth: 180,
                            flexShrink: 1,
                            fontSize: 11,
                            color: p().mutedForeground,
                            textAlign: 'right',
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {item().isMore
                            ? item().subtitle
                            : renderHighlightedText(item().subtitle ?? '', highlightPattern(), highlightBg())}
                        </Text>
                      </If>
                      <If when={!!shortcutHint()}>
                        <DesktopShortcutKbd shortcut={shortcutHint()!} variant="hint" />
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </If>
        </Scroll>
        <View
          style={{
            height: 34,
            paddingHorizontal: 14,
            borderTopWidth: 0.5,
            borderTopColor: desktopGlassDividerColor(),
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <DesktopKbd token="↑↓" variant="hint" />
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {t('directoryExplorerDialog.footer.navigate')}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <DesktopKbd token="↵" variant="hint" />
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {t('openInApp.actions.open')}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <DesktopKbd token="Esc" variant="hint" />
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {t('gitView.common.close')}
              </Text>
            </View>
          </View>
          <Text style={{ fontSize: 11, color: p().mutedForeground }}>
            {t(
              rankedAll().length === 1
                ? 'sessions.sidebar.header.search.matchCountSingle'
                : 'sessions.sidebar.header.search.matchCountPlural',
              { count: rankedAll().length },
            )}
          </Text>
        </View>
      </View>
  );
}

export function DesktopShortcutsHelpDialog() {
  const { desktopState } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const isMac = platform?.os === 'macos';
  const modSymbol = isMac ? '⌘' : 'Ctrl';

  type HelpIconName = Parameters<typeof Icon>[0]['name'];
  type ShortcutHelpRow = {
    icon: HelpIconName;
    label: string;
    combos: readonly string[];
    joiner?: string;
  };

  const sections = (): Array<{ title: string; rows: readonly ShortcutHelpRow[] }> => {
    const overrides = desktopShortcutOverrides();
    const actionCombos = (actionId: string) => desktopShortcutDisplayCombos(actionId, overrides);
    const leaderDisplay =
      formatDesktopShortcutDisplay(getEffectiveDesktopShortcutCombo('leader_key', overrides) || 'ctrl+x') ||
      (isMac ? '⌃ + X' : 'Ctrl + X');

    return [
      {
        title: t('helpDialog.section.navigationCommands'),
        rows: [
          {
            icon: 'command',
            label: t('helpDialog.item.openCommandPalette'),
            combos: actionCombos('open_command_palette'),
          },
          {
            icon: 'question',
            label: t('helpDialog.item.showKeyboardShortcuts'),
            combos: actionCombos('open_help'),
          },
          {
            icon: 'layout-left',
            label: t('helpDialog.item.toggleSessionSidebar'),
            combos: actionCombos('toggle_sidebar'),
          },
          {
            icon: 'folder-tree',
            label: t('helpDialog.item.toggleSidebarView'),
            combos: actionCombos('toggle_sidebar_view'),
          },
          {
            icon: 'ai-agent',
            label: t('helpDialog.item.cycleAgent'),
            combos: actionCombos('cycle_agent'),
          },
          {
            icon: 'ai-generate-2',
            label: t('helpDialog.item.openModelSelector'),
            combos: actionCombos('open_model_selector'),
          },
          {
            icon: 'ai-generate-2',
            label: t('helpDialog.item.navigateModels'),
            combos: ['↑↓'],
          },
          {
            icon: 'brain-ai-3',
            label: t('helpDialog.item.adjustThinkingMode'),
            combos: ['←→'],
          },
          {
            icon: 'brain-ai-3',
            label: t('helpDialog.item.cycleThinkingVariant'),
            combos: actionCombos('cycle_thinking_variant'),
          },
        ],
      },
      {
        title: t('helpDialog.section.sessionManagement'),
        rows: [
          {
            icon: 'add',
            label: t('helpDialog.item.createNewSession'),
            combos: actionCombos('new_chat'),
          },
          {
            icon: 'git-branch',
            label: t('helpDialog.item.createNewWorktreeDraft'),
            combos: actionCombos('new_chat_worktree'),
          },
          {
            icon: 'arrow-left',
            label: t('helpDialog.item.previousSession'),
            combos: actionCombos('previous_session'),
          },
          {
            icon: 'arrow-right',
            label: t('helpDialog.item.nextSession'),
            combos: actionCombos('next_session'),
          },
          {
            icon: 'arrow-up',
            label: t('settings.yuri.keyboardShortcuts.action.move_session_up.label'),
            combos: actionCombos('move_session_up'),
          },
          {
            icon: 'arrow-down',
            label: t('settings.yuri.keyboardShortcuts.action.move_session_down.label'),
            combos: actionCombos('move_session_down'),
          },
          {
            icon: 'text',
            label: t('helpDialog.item.focusChatInput'),
            combos: actionCombos('focus_input'),
          },
          {
            icon: 'search',
            label: t('chat.find.label'),
            combos: actionCombos('find_in_conversation'),
          },
          {
            icon: 'list-unordered',
            label: t('helpDialog.item.togglePromptNavigator'),
            combos: actionCombos('toggle_prompt_navigator'),
          },
          {
            icon: 'inbox-archive',
            label: t('sessions.sidebar.bulkActions.archive'),
            combos: actionCombos('archive_session'),
          },
          {
            icon: 'window',
            label: t('settings.yuri.keyboardShortcuts.action.new_mini_chat.label'),
            combos: actionCombos('new_mini_chat'),
          },
          {
            icon: 'mic',
            label: t('chat.dictation.start'),
            combos: actionCombos('toggle_dictation'),
          },
          {
            icon: 'close-circle',
            label: t('helpDialog.item.abortActiveRun'),
            combos: actionCombos('abort_run'),
          },
        ],
      },
      {
        title: t('helpDialog.section.leaderChords'),
        rows: [
          {
            icon: 'ai-generate-2',
            label: t('helpDialog.item.leaderOpenModel'),
            combos: [leaderDisplay, 'M'],
            joiner: '→',
          },
          {
            icon: 'ai-agent',
            label: t('helpDialog.item.leaderOpenAgent'),
            combos: [leaderDisplay, 'A'],
            joiner: '→',
          },
          {
            icon: 'add',
            label: t('helpDialog.item.leaderNewSession'),
            combos: [leaderDisplay, 'N'],
            joiner: '→',
          },
          {
            icon: 'scissors',
            label: t('helpDialog.item.leaderCompact'),
            combos: [leaderDisplay, 'C'],
            joiner: '→',
          },
          {
            icon: 'git-branch',
            label: `${t('chat.leaderKey.action.project')} / ${t('chat.leaderKey.action.branch')} (${t('sessions.sidebar.header.actions.newSession')})`,
            combos: [leaderDisplay, 'P / B'],
            joiner: '→',
          },
        ],
      },
      {
        title: t('helpDialog.section.panels'),
        rows: [
          {
            icon: 'layout-right',
            label: t('helpDialog.item.toggleRightSidebar'),
            combos: actionCombos('toggle_right_sidebar'),
          },
          {
            icon: 'git-branch',
            label: t('helpDialog.item.openRightSidebarGitTab'),
            combos: actionCombos('open_right_sidebar_git'),
          },
          {
            icon: 'layout-right',
            label: t('helpDialog.item.openRightSidebarFilesTab'),
            combos: actionCombos('open_right_sidebar_files'),
          },
          {
            icon: 'global',
            label: t('helpDialog.item.openBrowserPanel'),
            combos: actionCombos('open_browser_panel'),
          },
          {
            icon: 'layout-right',
            label: t('helpDialog.item.cycleRightSidebarTab'),
            combos: actionCombos('cycle_right_sidebar_tab'),
          },
          {
            icon: 'close',
            label: t('helpDialog.item.closeContextPanelTab'),
            combos: actionCombos('close_context_panel_tab'),
          },
          {
            icon: 'window',
            label: t('helpDialog.item.toggleTerminal'),
            combos: actionCombos('toggle_terminal'),
          },
          {
            icon: 'terminal-box',
            label: t('helpDialog.item.newTerminalTab'),
            combos: actionCombos('new_terminal_tab'),
          },
          {
            icon: 'terminal-box',
            label: t('helpDialog.item.openNewTerminal'),
            combos: actionCombos('open_new_terminal'),
          },
          {
            icon: 'arrow-left',
            label: t('helpDialog.item.previousTerminalTab'),
            combos: actionCombos('previous_terminal_tab'),
          },
          {
            icon: 'arrow-right',
            label: t('helpDialog.item.nextTerminalTab'),
            combos: actionCombos('next_terminal_tab'),
          },
          {
            icon: 'window',
            label: t('helpDialog.item.toggleTerminalExpanded'),
            combos: actionCombos('toggle_terminal_expanded'),
          },
        ],
      },
      {
        title: t('helpDialog.section.interface'),
        rows: [
          {
            icon: 'palette',
            label: t('helpDialog.item.cycleTheme'),
            combos: actionCombos('cycle_theme'),
          },
          {
            icon: 'add',
            label: t('helpDialog.item.zoomIn'),
            combos: actionCombos('zoom_in'),
          },
          {
            icon: 'subtract',
            label: t('helpDialog.item.zoomOut'),
            combos: actionCombos('zoom_out'),
          },
          {
            icon: 'restart',
            label: t('helpDialog.item.zoomReset'),
            combos: actionCombos('zoom_reset'),
          },
          {
            icon: 'layout-left',
            label: t('helpDialog.item.switchSession'),
            combos: [`${modSymbol} + 1...9`],
          },
          {
            icon: 'ai-agent',
            label: t('helpDialog.item.switchAssistant'),
            combos: [`${modSymbol} + ⇧ + 1...4`],
          },
          {
            icon: 'stack',
            label: t('helpDialog.item.toggleServicesMenu'),
            combos: actionCombos('toggle_services_menu'),
          },
          {
            icon: 'timer',
            label: t('helpDialog.item.openUsage'),
            combos: actionCombos('open_usage'),
          },
          {
            icon: 'stack',
            label: t('helpDialog.item.cycleServicesTab'),
            combos: actionCombos('cycle_services_tab'),
          },
          {
            icon: 'settings-3',
            label: t('helpDialog.item.openSettings'),
            combos: actionCombos('open_settings'),
          },
        ],
      },
      ...(() => {
        const pagesByKey = new Map(desktopState.guiPluginPages().map(page => [page.key, page]));
        const pluginRows: ShortcutHelpRow[] = [];
        for (const shortcut of desktopState.guiPluginShortcuts()) {
          const combos = desktopShortcutDisplayCombos(guiPluginShortcutToDesktopAction(shortcut), overrides);
          if (combos.length === 0) continue;
          const page = shortcut.pageKey ? pagesByKey.get(shortcut.pageKey) : undefined;
          pluginRows.push({
            icon: resolveDesktopPluginIcon(page?.icon),
            label: shortcut.label,
            combos,
          });
        }
        return pluginRows.length > 0
          ? [{ title: t('settings.page.plugins.title'), rows: pluginRows }]
          : [];
      })(),
    ];
  };

  return (
    <DesktopModalOverlay
      testID="desktop-shortcuts-dialog"
      open={() => desktopState.shortcutsHelpOpen()}
      onClose={() => desktopState.shortcutsHelpOpen.set(false)}
      zIndex={85}
      padding={24}
    >
      <View
        style={{
          ...desktopGlassModalStyle(18),
          width: 600,
          maxWidth: '92%',
          maxHeight: 640,
          overflow: 'hidden',
        }}
      >
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingLeft: 24,
            paddingRight: 16,
            paddingTop: 16,
            paddingBottom: 8,
            flexShrink: 0,
          }}
        >
          <Text style={{ fontSize: 13.5, fontWeight: '500', color: p().foreground }}>
            {t('helpDialog.title')}
          </Text>
          <Button
            testID="desktop-shortcuts-close"
            accessibilityLabel={t('gitView.common.close')}
            style={{
              width: 26,
              height: 26,
              borderRadius: 7,
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringTransition(),
            }}
            hoverStyle={desktopCloseButtonHoverStyle(true)}
            activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
            onPress={() => desktopState.shortcutsHelpOpen.set(false)}
          >
            <Icon name="close" size={14} color={p().mutedForeground} />
          </Button>
        </View>
        <Scroll
          style={{ maxHeight: 576 }}
          contentStyle={{ paddingHorizontal: 8, paddingTop: 4, paddingBottom: 14, gap: 12 }}
        >
          {sections().map(section => (
            <View style={{ gap: 2 }}>
              <Text
                style={{
                  paddingHorizontal: 16,
                  paddingBottom: 4,
                  fontSize: 11,
                  fontWeight: '400',
                  color: p().mutedForeground,
                }}
              >
                {section.title}
              </Text>
              {section.rows.map(row => (
                <View
                  style={{
                    minHeight: 36,
                    paddingHorizontal: 16,
                    paddingVertical: 7,
                    borderRadius: 8,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 16,
                  }}
                >
                  <View
                    style={{
                      flex: 1,
                      minWidth: 0,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 9,
                    }}
                  >
                    <Icon name={row.icon} size={14} color={p().mutedForeground} />
                    <Text
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 13,
                        fontWeight: '400',
                        color: p().foreground,
                      }}
                    >
                      {row.label}
                    </Text>
                  </View>
                  <DesktopShortcutComboList
                    combos={row.combos}
                    joiner={row.joiner}
                    variant="hint"
                  />
                </View>
              ))}
            </View>
          ))}
        </Scroll>
      </View>
    </DesktopModalOverlay>
  );
}

export type DesktopRecentRepository = {
  path: string;
  branch: string;
};

export type DesktopAddProjectBrowseRow =
  | { type: 'up'; key: string; name: string; path: string }
  | { type: 'directory'; key: string; name: string; path: string; alreadyAdded: boolean };

export type DesktopAddProjectErrorContext =
  | 'browse'
  | 'add'
  | 'clone'
  | 'workspace'
  | 'machine'
  | 'picker'
  | 'identities';

type ProjectPathLike = Pick<Project, 'id' | 'path' | 'paths'>;

function isSingleProjectEntry(project: ProjectPathLike): boolean {
  return !isWorkspaceId(project.id) && (!Array.isArray(project.paths) || project.paths.length === 1);
}

function canSelectRemoteMachine(host: RemoteHost): boolean {
  return (
    host.available !== false &&
    host.state !== 'unauthorized' &&
    host.state !== 'incompatible' &&
    host.capabilities?.remoteProjects !== false
  );
}

export function parseRecentRepositoriesResponse(raw: unknown): DesktopRecentRepository[] {
  const payload = record(unwrap(raw));
  if (!Array.isArray(payload.repositories)) return [];
  const seen = new Set<string>();
  const result: DesktopRecentRepository[] = [];
  for (const item of payload.repositories) {
    const row = record(item);
    const rawPath = text(row.path).trim();
    if (!rawPath) continue;
    const normalized = normalizePath(rawPath) ?? '';
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push({
      path: normalized,
      branch: text(row.branch).trim(),
    });
  }
  return result;
}

export function collectAddedProjectPaths(
  projects: readonly ProjectPathLike[],
  options: { includeWorkspaceMembers?: boolean } = {},
): Set<string> {
  const result = new Set<string>();
  const includeWorkspace = options.includeWorkspaceMembers !== false;
  for (const project of projects) {
    if (includeWorkspace) {
      for (const attached of getWorkspacePaths(project)) {
        const normalized = normalizePath(attached);
        if (normalized) result.add(normalized);
      }
    } else if (isSingleProjectEntry(project)) {
      const normalized = normalizePath(project.path);
      if (normalized) result.add(normalized);
    }
  }
  return result;
}

export function filterVisibleRecentRepositories(
  repositories: readonly DesktopRecentRepository[],
  projects: readonly ProjectPathLike[],
  limit = 5,
): DesktopRecentRepository[] {
  const added = collectAddedProjectPaths(projects, { includeWorkspaceMembers: true });
  const filtered: DesktopRecentRepository[] = [];
  for (const repo of repositories) {
    const key = normalizePath(repo.path);
    if (!key || added.has(key)) continue;
    filtered.push(repo);
    if (filtered.length >= limit) break;
  }
  return filtered;
}

export function isDefaultDirectoryQuery(input: string): boolean {
  const trimmed = input.trim();
  return trimmed === '' || trimmed === '~' || trimmed === '~/';
}

export function parentDirectoryPath(absPath: string): string {
  const normalized = normalizePath(absPath) ?? '';
  if (!normalized || normalized === '/') return '/';
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) return '/';
  return normalized.slice(0, idx);
}

export function formatBrowseDirectoryDisplay(absPath: string, home: string): string {
  const normalized = normalizePath(absPath) ?? '';
  const normalizedHome = normalizePath(home) ?? '';
  if (!normalized) return '';
  if (normalizedHome && normalized === normalizedHome) return '~/';
  if (normalizedHome && normalized.startsWith(`${normalizedHome}/`)) {
    return `~${normalized.slice(normalizedHome.length)}`;
  }
  return normalized;
}

export function formatRecentRepositoryDisplay(
  repoPath: string,
  home: string,
): { name: string; parentDisplay: string } {
  const normalized = normalizePath(repoPath) ?? repoPath;
  const sep = normalized.lastIndexOf('/');
  const name = sep >= 0 ? normalized.slice(sep + 1) || normalized : normalized;
  const parent = sep > 0 ? normalized.slice(0, sep) : '/';
  const normalizedHome = normalizePath(home) ?? '';
  let parentDisplay = parent;
  if (normalizedHome && parent === normalizedHome) {
    parentDisplay = '~';
  } else if (normalizedHome && parent.startsWith(`${normalizedHome}/`)) {
    parentDisplay = `~${parent.slice(normalizedHome.length)}`;
  }
  return { name, parentDisplay };
}

export function buildAddProjectBrowseRows(params: {
  parentPath: string;
  entries: readonly { name: string; path: string }[];
  addedPaths: ReadonlySet<string>;
  isRemote: boolean;
}): DesktopAddProjectBrowseRow[] {
  const rows: DesktopAddProjectBrowseRow[] = [];
  const normalizedParent = normalizePath(params.parentPath) ?? '';
  if (normalizedParent && normalizedParent !== '/') {
    rows.push({
      type: 'up',
      key: 'browse:up',
      name: '..',
      path: parentDirectoryPath(normalizedParent),
    });
  }
  for (const entry of params.entries) {
    const normalized = normalizePath(entry.path) ?? entry.path;
    rows.push({
      type: 'directory',
      key: `dir:${entry.path}`,
      name: entry.name,
      path: entry.path,
      alreadyAdded: !params.isRemote && params.addedPaths.has(normalized),
    });
  }
  return rows;
}

export function resolveAddProjectTargetPath(params: {
  selectedRecentPath: string;
  input: string;
  home: string;
}): string {
  const selected = normalizePath(params.selectedRecentPath);
  if (selected) return selected;
  return projectDirectoryLocation(params.input, params.home).target;
}

export function nextHighlightIndex(current: number, delta: -1 | 1, count: number): number {
  if (count <= 0) return 0;
  const clamped = Math.max(0, Math.min(count - 1, current));
  return Math.max(0, Math.min(count - 1, clamped + delta));
}

export function defaultBrowseHighlightIndex(rows: readonly DesktopAddProjectBrowseRow[]): number {
  const firstDirectory = rows.findIndex(row => row.type === 'directory');
  return firstDirectory >= 0 ? firstDirectory : 0;
}

export function mapAddProjectError(
  rawError: string | undefined | null,
  context: DesktopAddProjectErrorContext,
): string {
  const trimmed = (rawError ?? '').trim();
  const knownLocalized = new Set<string>([
    t('workspace.create.nameRequired'),
    t('directoryExplorerDialog.toast.selectValidDirectoryPath'),
    t('directoryExplorerDialog.toast.cloneUrlRequired'),
    t('directoryExplorerDialog.toast.unableToAccessDirectory'),
    t('directoryExplorerDialog.toast.failedToAddProject'),
    t('directoryExplorerDialog.toast.failedToSelectDirectory'),
    t('directoryExplorerDialog.toast.failedToOpenDirectory'),
    t('remoteProjects.host-unavailable'),
  ]);
  if (trimmed && knownLocalized.has(trimmed)) {
    return trimmed;
  }
  switch (context) {
    case 'browse':
      return t('directoryExplorerDialog.toast.unableToAccessDirectory');
    case 'picker':
      return t('directoryExplorerDialog.toast.failedToSelectDirectory');
    case 'machine':
      return t('remoteProjects.host-unavailable');
    case 'add':
    case 'clone':
    case 'workspace':
    case 'identities':
      return t('directoryExplorerDialog.toast.failedToAddProject');
  }
}

export function shouldShowAddProjectRemoteSettingsAction(params: {
  visibleError: string;
  dialogErrorContext: DesktopAddProjectErrorContext | null;
  hasRemoteTarget: boolean;
}): boolean {
  const error = params.visibleError.trim();
  if (!error) return false;
  if (params.dialogErrorContext === 'machine') return true;
  if (error === t('remoteProjects.host-unavailable')) return true;
  if (
    params.hasRemoteTarget &&
    error !== t('workspace.create.nameRequired') &&
    error !== t('directoryExplorerDialog.toast.selectValidDirectoryPath') &&
    error !== t('directoryExplorerDialog.toast.cloneUrlRequired')
  ) {
    return true;
  }
  return false;
}

export function DesktopAddProjectDialog() {
  const { desktopOpenNewSession, desktopOpenSettings, desktopState } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const isMac = platform?.os === 'macos';
  const lane = createScopeLane({ requireLifecycleActive: false });
  const [state, setState] = createStore({
    controller: null as ReturnType<typeof createProjectDirectoryController> | null,
    recentRepos: [] as DesktopRecentRepository[],
    selectedRecentPath: '',
    showFolders: false,
    highlightedIndex: 0,
    openingFinder: false,
    machineMenuOpen: false,
    identityMenuOpen: false,
    auxInputFocused: false,
    composing: false,
    dialogError: '',
    dialogErrorContext: null as DesktopAddProjectErrorContext | null,
  });

  let recentRev = 0;
  let lastRecentClick: { path: string; at: number } | null = null;
  let wasOpen = false;
  const browseRowRefs = new Map<string, ViewRef>();
  const recentRowRefs = new Map<string, ViewRef>();

  cleanup(() => {
    recentRev++;
    untracked(state.controller)?.dispose();
  });

  async function loadRecentRepositories(ctrl: ReturnType<typeof createProjectDirectoryController>) {
    const rev = ++recentRev;
    const currentLane = untracked(lane.lane);
    try {
      const target = ctrl.remoteTarget();
      const req = target ? bindRemoteRequest(app.runtimeScope(), target) : currentLane?.request;
      if (!req) {
        if (ctrl.current() && rev === recentRev) {
          setState('recentRepos', []);
        }
        return;
      }
      const res = await req('/api/fs/recent-repositories');
      if (!ctrl.current() || rev !== recentRev || (!target && !currentLane?.current())) return;
      setState('recentRepos', parseRecentRepositoriesResponse(res));
    } catch {
      if (ctrl.current() && rev === recentRev) {
        setState('recentRepos', []);
      }
    }
  }

  effect(() => {
    const open = desktopState.addProjectDialogOpen();
    if (open && !wasOpen) {
      wasOpen = true;
      untracked(() => {
        recentRev++;
        state.controller()?.dispose();
        const nextCtrl = createProjectDirectoryController();
        setState({
          controller: nextCtrl,
          recentRepos: [],
          selectedRecentPath: '',
          showFolders: false,
          highlightedIndex: 0,
          openingFinder: false,
          machineMenuOpen: false,
          identityMenuOpen: false,
          auxInputFocused: false,
          composing: false,
          dialogError: '',
          dialogErrorContext: null,
        });
        lastRecentClick = null;

        void loadRecentRepositories(nextCtrl);
        void nextCtrl.discoverMachines().then(async () => {
          if (!nextCtrl.current()) return;
          if (nextCtrl.machineStep()) {
            nextCtrl.chooseMachine('');
            await nextCtrl.enterMachine();
          }
        });
      });
    } else if (!open && wasOpen) {
      wasOpen = false;
      untracked(() => {
        recentRev++;
        setState({
          machineMenuOpen: false,
          identityMenuOpen: false,
          auxInputFocused: false,
          composing: false,
        });
      });
    }
  });

  const ctrl = () => state.controller();
  const isBusy = () => (ctrl()?.pending() ?? false) || state.openingFinder();

  const singleProjectPaths = computed(() =>
    collectAddedProjectPaths(app.projects(), { includeWorkspaceMembers: false }),
  );

  const visibleRecentRepos = computed(() => {
    const c = ctrl();
    if (!c || c.remoteTarget()) return [];
    return filterVisibleRecentRepositories(state.recentRepos(), app.projects(), 5);
  });

  const showRecent = computed(() => {
    const c = ctrl();
    if (!c) return false;
    return (
      !c.workspace() &&
      !c.clone() &&
      !c.remoteTarget() &&
      isDefaultDirectoryQuery(c.input()) &&
      visibleRecentRepos().length > 0
    );
  });

  const showDirectories = computed(() => !showRecent() || state.showFolders());

  const browseRows = computed<DesktopAddProjectBrowseRow[]>(() => {
    const c = ctrl();
    if (!c) return [];
    return buildAddProjectBrowseRows({
      parentPath: c.location().parent,
      entries: c.visibleEntries(),
      addedPaths: singleProjectPaths(),
      isRemote: !!c.remoteTarget(),
    });
  });

  function highlightDirectory(index: number) {
    lastRecentClick = null;
    setState({ selectedRecentPath: '', highlightedIndex: index });
    const row = browseRows()[index];
    if (row) browseRowRefs.get(row.key)?.reveal({ vertical: 'nearest', animated: false });
  }

  // Reset on query/list changes, including async directory loads. Project badges alone don't move selection.
  effect(() => {
    const c = ctrl();
    if (!desktopState.addProjectDialogOpen() || !c || !showDirectories()) return;
    c.visibleEntries();
    untracked(() => {
      if (!state.selectedRecentPath()) highlightDirectory(defaultBrowseHighlightIndex(browseRows()));
    });
  });

  const effectiveTargetPath = computed(() => {
    const c = ctrl();
    if (!c) return '';
    return resolveAddProjectTargetPath({
      selectedRecentPath: state.selectedRecentPath(),
      input: c.input(),
      home: c.home(),
    });
  });

  const isTargetAlreadyAdded = computed(() => {
    const c = ctrl();
    if (!c || c.workspace() || c.remoteTarget()) return false;
    const target = effectiveTargetPath();
    return !!target && singleProjectPaths().has(target);
  });

  const isSwitchingMachine = computed(() => {
    const c = ctrl();
    return Boolean(c?.pending() && c?.machineStep());
  });

  const machineLabel = computed(() => {
    const c = ctrl();
    if (!c) return t('remoteProjects.local');
    const hostId = (c.pending() && c.machineStep() ? c.selectedMachine() : '') || c.remoteTarget()?.hostId;
    if (!hostId) return t('remoteProjects.local');
    return c.machines().find(m => m.id === hostId)?.name ?? t('remoteProjects.local');
  });

  const currentBrowseDisplay = computed(() => {
    const c = ctrl();
    if (!c) return '';
    return formatBrowseDirectoryDisplay(c.location().parent || c.listedPath(), c.home());
  });

  const visibleError = computed(() => {
    if (state.dialogError()) return state.dialogError();
    const c = ctrl();
    if (!c) return '';
    if (c.error()) {
      return mapAddProjectError(
        c.error(),
        c.remoteTarget() && !c.home()
          ? 'machine'
          : c.workspace()
            ? 'workspace'
            : c.clone()
              ? 'clone'
              : 'add',
      );
    }
    if (c.browseError() && !c.missingPath()) {
      return mapAddProjectError(c.browseError(), 'browse');
    }
    return '';
  });

  const showRemoteSettingsAction = computed(() =>
    shouldShowAddProjectRemoteSettingsAction({
      visibleError: visibleError(),
      dialogErrorContext: state.dialogError() ? state.dialogErrorContext() : null,
      hasRemoteTarget: !!ctrl()?.remoteTarget(),
    }),
  );

  function setDialogError(message: string, context: DesktopAddProjectErrorContext | null = null) {
    setState({
      dialogError: message,
      dialogErrorContext: message ? context : null,
    });
  }

  const canSubmitPrimary = computed(() => {
    const c = ctrl();
    if (!c || isBusy()) return false;
    if (c.workspace()) return c.canAddWorkspace();
    const target = effectiveTargetPath();
    if (!target || !c.home()) return false;
    if (isTargetAlreadyAdded()) return false;
    if (c.clone() && !c.remote().trim()) return false;
    return true;
  });

  const primaryButtonLabel = computed(() => {
    const c = ctrl();
    if (!c) return t('desktopHostSwitcher.actions.add');
    if (c.pending()) {
      return c.clone()
        ? t('directoryExplorerDialog.actions.cloning')
        : t('directoryExplorerDialog.actions.adding');
    }
    if (c.workspace()) return t('workspace.create.submit');
    if (isTargetAlreadyAdded()) return t('directoryExplorerDialog.actions.alreadyAdded');
    if (c.clone()) return t('directoryExplorerDialog.actions.cloneAndAdd');
    return t('desktopHostSwitcher.actions.add');
  });

  function closeDialog() {
    if (isBusy()) return;
    setState({
      machineMenuOpen: false,
      identityMenuOpen: false,
    });
    desktopState.addProjectDialogOpen.set(false);
  }

  function openRemoteInstanceSettings() {
    if (isBusy()) return;
    setState({
      machineMenuOpen: false,
      identityMenuOpen: false,
    });
    desktopState.addProjectDialogOpen.set(false);
    desktopOpenSettings({ page: 'instances' });
  }

  async function finalizeAddedProject(added: { id?: string; path: string; remote?: boolean }) {
    await refresh();
    desktopState.addProjectDialogOpen.set(false);
    if (added.remote) return;
    const normalizedAdded = normalizePath(added.path) ?? '';
    const matched = app.projects().find(proj => {
      if (added.id && proj.id === added.id) return true;
      return !!normalizedAdded && (normalizePath(proj.path) ?? '') === normalizedAdded;
    });
    if (matched) {
      desktopOpenNewSession(matched, matched.path);
    }
  }

  async function submitWorkspace() {
    const c = ctrl();
    if (!c || isBusy()) return;
    setDialogError('');
    if (!c.workspaceName().trim()) {
      setDialogError(t('workspace.create.nameRequired'));
      return;
    }
    const target = c.remoteTarget();
    if (target) {
      const added = await c.addRemoteProject(effectiveTargetPath());
      if (added && c.current()) {
        await finalizeAddedProject({ id: added.id, path: added.path, remote: true });
      } else if (c.current() && c.error()) {
        setDialogError(mapAddProjectError(c.error(), 'workspace'), 'workspace');
      }
      return;
    }
    const added = await c.addWorkspace();
    if (added && c.current()) {
      await finalizeAddedProject(added);
    } else if (c.current() && c.error()) {
      setDialogError(mapAddProjectError(c.error(), 'workspace'), 'workspace');
    }
  }

  async function submitTarget(targetPath: string, options: { quick?: boolean } = {}) {
    const c = ctrl();
    if (!c || isBusy()) return;
    setDialogError('');
    if (c.workspace() && !options.quick) {
      await submitWorkspace();
      return;
    }
    const normalized = normalizePath(targetPath) ?? '';
    if (!normalized) {
      setDialogError(t('directoryExplorerDialog.toast.selectValidDirectoryPath'));
      return;
    }
    if (!c.remoteTarget() && singleProjectPaths().has(normalized)) return;

    const remoteTarget = c.remoteTarget();
    if (remoteTarget) {
      const added = await c.addRemoteProject(normalized);
      if (added && c.current()) {
        if (options.quick) {
          await refresh();
        } else {
          await finalizeAddedProject({ id: added.id, path: added.path, remote: true });
        }
      } else if (c.current() && c.error()) {
        setDialogError(mapAddProjectError(c.error(), 'add'), 'add');
      }
      return;
    }

    const isClone = !options.quick && c.clone();
    if (isClone && !c.remote().trim()) {
      setDialogError(t('directoryExplorerDialog.toast.cloneUrlRequired'));
      return;
    }
    const added = await c.add(normalized, { clone: isClone, quick: !!options.quick });
    if (added && c.current()) {
      if (options.quick) {
        await refresh();
      } else {
        await finalizeAddedProject(added);
      }
    } else if (c.current() && c.error()) {
      const ctx = isClone ? 'clone' : 'add';
      setDialogError(mapAddProjectError(c.error(), ctx), ctx);
    }
  }

  async function handleOpenInFinder() {
    const c = ctrl();
    if (!c || isBusy() || c.clone() || c.remoteTarget()) return;
    setState({ dialogError: '', dialogErrorContext: null, openingFinder: true });
    try {
      const res = await native<{ path?: string | null }>('desktop.pickDirectory');
      if (!c.current()) return;
      const picked = normalizeWorkspacePath(res?.path ?? '');
      if (!picked) return;
      if (c.workspace()) {
        if (!c.workspacePaths().includes(picked)) {
          c.toggleWorkspacePath(picked);
        }
      } else {
        setState({ selectedRecentPath: '', showFolders: true });
      }
      c.navigate(picked);
    } catch {
      if (c.current()) {
        setDialogError(mapAddProjectError('', 'picker'), 'picker');
      }
    } finally {
      setState('openingFinder', false);
    }
  }

  async function switchMachine(nextId: string) {
    const c = ctrl();
    setState('machineMenuOpen', false);
    if (!c || isBusy()) return;
    const currentId = c.remoteTarget()?.hostId ?? '';
    if (nextId === currentId) return;
    setState({
      dialogError: '',
      dialogErrorContext: null,
      selectedRecentPath: '',
      recentRepos: [],
      showFolders: false,
      highlightedIndex: 0,
    });
    c.openMachinePicker();
    c.chooseMachine(nextId);
    await c.enterMachine();
    if (!c.current()) return;
    if (c.machineStep()) {
      const rawErr = c.error();
      c.chooseMachine('');
      await c.enterMachine();
      if (!c.current()) return;
      setDialogError(mapAddProjectError(rawErr, 'machine'), 'machine');
      return;
    }
    if (!c.remoteTarget()) {
      void loadRecentRepositories(c);
    }
  }

  function toggleCloneMode() {
    const c = ctrl();
    if (!c || isBusy() || c.workspace() || c.remoteTarget()) return;
    setState({
      dialogError: '',
      selectedRecentPath: '',
      identityMenuOpen: false,
    });
    const next = !c.clone();
    c.clone.set(next);
    if (next) {
      void c.loadIdentities();
    }
  }

  function handleUseCurrentDirectory() {
    const c = ctrl();
    if (!c || isBusy()) return;
    const currentDir = normalizePath(c.listedPath() || c.location().parent) ?? '';
    if (!currentDir || c.browseError()) return;
    setState('dialogError', '');
    if (c.workspace()) {
      if (!c.workspacePaths().includes(currentDir)) {
        c.toggleWorkspacePath(currentDir);
      }
      return;
    }
    setState('selectedRecentPath', '');
    c.navigate(currentDir);
  }

  function handleRecentPress(repoPath: string) {
    if (isBusy()) return;
    setState('dialogError', '');
    const now = Date.now();
    if (lastRecentClick && lastRecentClick.path === repoPath && now - lastRecentClick.at < 360) {
      lastRecentClick = null;
      void submitTarget(repoPath);
      return;
    }
    lastRecentClick = { path: repoPath, at: now };
    setState('selectedRecentPath', repoPath);
  }

  function handleDialogEscape() {
    if (state.machineMenuOpen() || state.identityMenuOpen()) {
      setState({ machineMenuOpen: false, identityMenuOpen: false });
      return;
    }
    closeDialog();
  }

  function handleDialogSubmitPrimary() {
    const c = ctrl();
    if (!c || isBusy()) return;
    setState({ machineMenuOpen: false, identityMenuOpen: false });
    if (c.workspace()) {
      void submitWorkspace();
    } else {
      void submitTarget(effectiveTargetPath());
    }
  }

  function stepAddProjectHighlight(delta: -1 | 1) {
    if (isBusy()) return;
    if (showDirectories()) {
      const rows = browseRows();
      const next = nextHighlightIndex(state.highlightedIndex(), delta, rows.length);
      highlightDirectory(next);
    } else if (showRecent()) {
      const repos = visibleRecentRepos();
      const curIdx = repos.findIndex(r => r.path === state.selectedRecentPath());
      const initial = delta > 0 ? 0 : repos.length - 1;
      const nextIdx = curIdx < 0 ? initial : nextHighlightIndex(curIdx, delta, repos.length);
      const target = repos[nextIdx];
      if (target) {
        setState('selectedRecentPath', target.path);
        recentRowRefs.get(target.path)?.reveal({ vertical: 'nearest', animated: false });
      }
    }
  }

  function openBrowseRow(row: DesktopAddProjectBrowseRow) {
    const c = ctrl();
    if (!c || isBusy()) return;
    setState({ dialogError: '', selectedRecentPath: '' });
    if (row.type === 'up') c.parent();
    else c.navigate(row.path);
  }

  function confirmAddProjectHighlight() {
    const c = ctrl();
    if (!c || isBusy()) return;
    if (state.selectedRecentPath()) {
      void submitTarget(state.selectedRecentPath());
      return;
    }
    if (showRecent() && !showDirectories()) {
      const first = visibleRecentRepos()[0];
      if (first) void submitTarget(first.path);
      return;
    }
    if (showDirectories()) {
      const row = browseRows()[state.highlightedIndex()];
      if (row) {
        openBrowseRow(row);
        return;
      }
    }
    if (c.workspace()) {
      void submitWorkspace();
    } else {
      void submitTarget(effectiveTargetPath());
    }
  }

  // NSH macOS ignores `captureKeys` / `onKeyDown` while a native `<Input>` owns first responder.
  // Bind dialog shortcuts through `keymap.bind(..., { when: 'always', overFocused: true })`.
  effect(() => {
    if (!desktopState.addProjectDialogOpen()) return;
    if (!desktopWindowAcceptsKeys()) return;
    if (state.composing()) return;
    const unbinds = [
      keymap.bind(
        {
          escape: handleDialogEscape,
          'mod+enter': handleDialogSubmitPrimary,
          ...(isMac ? { 'ctrl+enter': handleDialogSubmitPrimary } : {}),
        },
        { when: 'always', overFocused: true },
      ),
    ];
    if (!state.auxInputFocused() && !state.machineMenuOpen() && !state.identityMenuOpen()) {
      unbinds.push(
        keymap.bind(
          {
            down: () => stepAddProjectHighlight(1),
            up: () => stepAddProjectHighlight(-1),
          },
          { when: 'always', repeat: true, overFocused: true },
        ),
        keymap.bind(
          {
            enter: confirmAddProjectHighlight,
          },
          { when: 'always', overFocused: true },
        ),
      );
    }
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  return (
    <DesktopModalOverlay
      testID="desktop-add-project-dialog"
      open={() => desktopState.addProjectDialogOpen()}
      onClose={closeDialog}
      zIndex={85}
      padding={24}
    >
      <View
        style={{
          ...desktopGlassModalStyle(16),
          width: 560,
          maxWidth: '92%',
          maxHeight: '82%',
          overflow: 'hidden',
          flexDirection: 'column',
          position: 'relative',
        }}
      >
        {/* Header */}
        <View
          style={{
            paddingHorizontal: 20,
            paddingTop: 14,
            paddingBottom: 10,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <Text
            style={{
              fontSize: 13,
              fontWeight: '500',
              color: p().foreground,
              flexShrink: 1,
              numberOfLines: 1,
            }}
          >
            {t('directoryExplorerDialog.title')}
          </Text>

          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <Button
              testID="desktop-add-project-workspace-toggle"
              disabled={isBusy()}
              accessibilityLabel={t('directoryExplorerDialog.toggle.multipleProjects')}
              style={{
                height: 26,
                paddingHorizontal: 8,
                borderRadius: 7,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 5,
                backgroundColor: ctrl()?.workspace() ? desktopGlassActiveFill() : 'transparent',
                opacity: isBusy() ? 0.5 : 1,
                ...desktopSpringTransition(),
              }}
              hoverStyle={desktopGlassPillHoverStyle({
                backgroundColor: ctrl()?.workspace()
                  ? desktopGlassActiveFill()
                  : desktopGlassHoverFill(),
              })}
              activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
              onPress={() => {
                const c = ctrl();
                if (!c || isBusy()) return;
                setState({
                  dialogError: '',
                  selectedRecentPath: '',
                  identityMenuOpen: false,
                });
                c.toggleWorkspace();
              }}
            >
              <Icon
                name={ctrl()?.workspace() ? 'checkbox' : 'checkbox-blank'}
                size={13}
                color={ctrl()?.workspace() ? p().foreground : p().mutedForeground}
              />
              <Text
                style={{
                  fontSize: 11,
                  color: ctrl()?.workspace() ? p().foreground : p().mutedForeground,
                }}
              >
                {t('directoryExplorerDialog.toggle.multipleProjects')}
              </Text>
            </Button>

            <Button
              testID="desktop-add-project-machine-trigger"
              disabled={isBusy()}
              accessibilityLabel={t('remoteProjects.machine')}
              style={{
                height: 26,
                maxWidth: 168,
                paddingHorizontal: 8,
                borderRadius: 8,
                backgroundColor: state.machineMenuOpen()
                  ? desktopGlassActiveFill()
                  : desktopGlassInsetFill(),
                flexDirection: 'row',
                alignItems: 'center',
                gap: 5,
                opacity: isBusy() ? 0.5 : 1,
                ...desktopSpringTransition(),
              }}
              hoverStyle={desktopGlassPillHoverStyle()}
              activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
              onPress={() => {
                setState({
                  identityMenuOpen: false,
                  machineMenuOpen: !state.machineMenuOpen(),
                });
              }}
            >
              <If
                when={isSwitchingMachine()}
                else={() => <Icon name="computer" size={13} color={p().mutedForeground} />}
              >
                <DesktopSpinner size={12} color={p().mutedForeground} />
              </If>
              <Text
                style={{
                  fontSize: 11,
                  color: p().foreground,
                  flexShrink: 1,
                  numberOfLines: 1,
                }}
              >
                {machineLabel()}
              </Text>
              <Icon name="arrow-down-s" size={12} color={p().mutedForeground} />
            </Button>

            <Button
              testID="desktop-add-project-close"
              disabled={isBusy()}
              accessibilityLabel={t('dialog.common.actions.close')}
              style={{
                width: 26,
                height: 26,
                borderRadius: 7,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: isBusy() ? 0.4 : 1,
                ...desktopSpringTransition(),
              }}
              hoverStyle={desktopCloseButtonHoverStyle(true)}
              activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
              onPress={closeDialog}
            >
              <Icon name="close" size={14} color={p().mutedForeground} />
            </Button>
          </View>
        </View>

        {/* Remote machine picker popover */}
        <If when={state.machineMenuOpen()}>
          <View
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              zIndex: 24,
            }}
            onPress={() => setState('machineMenuOpen', false)}
          />
          <View
            testID="desktop-add-project-machine-menu"
            style={{
              ...desktopGlassPopoverStyle(10),
              position: 'absolute',
              top: 44,
              right: 20,
              width: 232,
              maxHeight: 280,
              padding: 5,
              zIndex: 25,
              gap: 2,
            }}
          >
            <Button
              style={{
                height: 30,
                paddingHorizontal: 8,
                borderRadius: 7,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                backgroundColor: !ctrl()?.remoteTarget() ? desktopGlassActiveFill() : 'transparent',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => {
                void switchMachine('');
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                <Icon name="computer" size={13} color={p().mutedForeground} />
                <Text style={{ fontSize: 12, color: p().foreground, numberOfLines: 1 }}>
                  {t('remoteProjects.local')}
                </Text>
              </View>
              <If when={!ctrl()?.remoteTarget()}>
                <Icon name="check" size={13} color={p().foreground} />
              </If>
            </Button>
            <Each of={ctrl()?.machines() ?? []} key={m => m.id}>
              {m => {
                const selectable = () => canSelectRemoteMachine(m());
                const active = () => ctrl()?.remoteTarget()?.hostId === m().id;
                return (
                  <Button
                    disabled={!selectable() || isBusy()}
                    style={{
                      minHeight: 30,
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 7,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      backgroundColor: active() ? desktopGlassActiveFill() : 'transparent',
                      opacity: selectable() ? 1 : 0.45,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={selectable() ? { backgroundColor: desktopGlassHoverFill() } : undefined}
                    onPress={() => {
                      void switchMachine(m().id);
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ fontSize: 12, color: p().foreground, numberOfLines: 1 }}>
                        {m().name}
                      </Text>
                      <If when={!selectable()}>
                        <Text style={{ fontSize: 10, color: p().mutedForeground, numberOfLines: 1 }}>
                          {t(`remoteProjects.state.${m().state}`)}
                        </Text>
                      </If>
                    </View>
                    <If when={active()}>
                      <Icon name="check" size={13} color={p().foreground} />
                    </If>
                  </Button>
                );
              }}
            </Each>
            <View
              style={{
                height: 0.5,
                marginVertical: 2,
                marginHorizontal: 4,
                backgroundColor: desktopGlassDividerColor(),
              }}
            />
            <Button
              testID="desktop-add-project-add-ssh"
              disabled={isBusy()}
              style={{
                height: 30,
                paddingHorizontal: 8,
                borderRadius: 7,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={openRemoteInstanceSettings}
            >
              <Icon name="add" size={13} color={p().mutedForeground} />
              <Text style={{ fontSize: 12, color: p().mutedForeground, numberOfLines: 1, flexShrink: 1 }}>
                {t('directoryExplorerDialog.actions.addSshInstance')}
              </Text>
            </Button>
          </View>
        </If>

        {/* Inputs Section */}
        <View style={{ paddingHorizontal: 20, paddingBottom: 8, gap: 4, flexShrink: 0 }}>
          {/* Workspace mode fields */}
          <If when={ctrl()?.workspace() === true}>
            <View style={{ gap: 6, paddingBottom: 4 }}>
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {t('workspace.paths.sameMachineHint')}
              </Text>
              <Input
                testID="desktop-add-project-workspace-name"
                value={ctrl()?.workspaceName() ?? ''}
                disabled={isBusy()}
                maxLength={80}
                placeholder={t('workspace.create.namePlaceholder')}
                onFocus={() => setState('auxInputFocused', true)}
                onBlur={() => setState({ auxInputFocused: false, composing: false })}
                onCompositionChange={e => setState('composing', e.composing)}
                onChange={e => {
                  ctrl()?.workspaceName.set(e.value);
                  ctrl()?.error.set('');
                  setState('dialogError', '');
                }}
                style={{
                  height: 32,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 0.5,
                  borderColor: desktopGlassDividerColor(),
                  backgroundColor: desktopGlassInsetFill(),
                  color: p().foreground,
                  fontSize: 12,
                }}
              />
            </View>
          </If>

          {/* Clone mode fields */}
          <If when={ctrl()?.clone() === true && ctrl()?.workspace() !== true}>
            <View
              style={{
                minHeight: 38,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
                borderBottomWidth: 0.5,
                borderBottomColor: desktopGlassDividerColor(),
              }}
            >
              <Icon name="git-branch" size={14} color={p().mutedForeground} />
              <Input
                testID="desktop-add-project-clone-url"
                value={ctrl()?.remote() ?? ''}
                disabled={isBusy()}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={t('directoryExplorerDialog.clone.remoteUrlPlaceholder')}
                onFocus={() => setState('auxInputFocused', true)}
                onBlur={() => setState({ auxInputFocused: false, composing: false })}
                onCompositionChange={e => setState('composing', e.composing)}
                onChange={e => {
                  ctrl()?.remote.set(e.value);
                  ctrl()?.error.set('');
                  setState('dialogError', '');
                }}
                style={{
                  flex: 1,
                  height: 34,
                  fontSize: 13,
                  fontFamily: 'monospace',
                  color: p().foreground,
                  backgroundColor: 'transparent',
                }}
              />
              <If when={(ctrl()?.identities().length ?? 0) > 0}>
                <Button
                  testID="desktop-add-project-identity-trigger"
                  disabled={isBusy()}
                  accessibilityLabel={t('gitView.header.identityTooltip')}
                  style={{
                    height: 24,
                    maxWidth: 140,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    backgroundColor: desktopGlassInsetFill(),
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 4,
                    flexShrink: 0,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                  onPress={() => {
                    setState({
                      machineMenuOpen: false,
                      identityMenuOpen: !state.identityMenuOpen(),
                    });
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      color: p().foreground,
                      flexShrink: 1,
                      numberOfLines: 1,
                    }}
                  >
                    {ctrl()?.identities().find(id => id.id === ctrl()?.identity())?.name ??
                      t('gitView.header.noIdentity')}
                  </Text>
                  <Icon name="arrow-down-s" size={12} color={p().mutedForeground} />
                </Button>
              </If>
            </View>

            <If when={state.identityMenuOpen() && (ctrl()?.identities().length ?? 0) > 0}>
              <View
                testID="desktop-add-project-identity-menu"
                style={{
                  ...desktopGlassPopoverStyle(10),
                  alignSelf: 'flex-end',
                  width: 210,
                  maxHeight: 180,
                  padding: 5,
                  gap: 2,
                }}
              >
                <Button
                  style={{
                    height: 28,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    backgroundColor: !ctrl()?.identity() ? desktopGlassActiveFill() : 'transparent',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                  onPress={() => {
                    ctrl()?.identity.set(null);
                    setState('identityMenuOpen', false);
                  }}
                >
                  <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                    {t('gitView.header.noIdentity')}
                  </Text>
                  <If when={!ctrl()?.identity()}>
                    <Icon name="check" size={12} color={p().foreground} />
                  </If>
                </Button>
                <Each of={ctrl()?.identities() ?? []} key={id => id.id}>
                  {id => {
                    const active = () => ctrl()?.identity() === id().id;
                    return (
                      <Button
                        style={{
                          height: 28,
                          paddingHorizontal: 8,
                          borderRadius: 6,
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                          backgroundColor: active() ? desktopGlassActiveFill() : 'transparent',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                        onPress={() => {
                          ctrl()?.identity.set(id().id);
                          setState('identityMenuOpen', false);
                        }}
                      >
                        <Text style={{ fontSize: 11, color: p().foreground, numberOfLines: 1 }}>
                          {id().name}
                        </Text>
                        <If when={active()}>
                          <Icon name="check" size={12} color={p().foreground} />
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </If>
          </If>

          {/* Primary path input row */}
          <View
            style={{
              minHeight: 40,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              borderBottomWidth: 0.5,
              borderBottomColor: desktopGlassDividerColor(),
            }}
          >
            <Icon name="folder-add" size={15} color={p().mutedForeground} />
            <Input
              testID="desktop-add-project-path-input"
              autoFocus
              value={ctrl()?.input() ?? '~/'}
              disabled={isBusy()}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={t('directoryExplorerDialog.pathInput.placeholder')}
              onFocus={() => setState('auxInputFocused', false)}
              onBlur={() => setState('composing', false)}
              onCompositionChange={e => setState('composing', e.composing)}
              onChange={e => {
                const c = ctrl();
                if (!c) return;
                setState({ dialogError: '', selectedRecentPath: '' });
                c.edit(e.value);
              }}
              style={{
                flex: 1,
                height: 36,
                fontSize: 13,
                fontFamily: 'monospace',
                color: p().foreground,
                backgroundColor: 'transparent',
              }}
            />
            <Button
              testID="desktop-add-project-show-hidden"
              disabled={isBusy()}
              accessibilityLabel={t('directoryExplorerDialog.toggle.showHidden')}
              style={{
                height: 24,
                paddingHorizontal: 6,
                borderRadius: 6,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                flexShrink: 0,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => {
                const c = ctrl();
                if (!c || isBusy()) return;
                c.showHidden.set(!c.showHidden());
              }}
            >
              <Icon
                name={ctrl()?.showHidden() ? 'checkbox' : 'checkbox-blank'}
                size={13}
                color={ctrl()?.showHidden() ? p().foreground : p().mutedForeground}
              />
              <Text
                style={{
                  fontSize: 11,
                  color: ctrl()?.showHidden() ? p().foreground : p().mutedForeground,
                }}
              >
                {t('directoryExplorerDialog.toggle.showHidden')}
              </Text>
            </Button>
          </View>

          {/* Workspace staged path chips */}
          <If when={ctrl()?.workspace() === true && (ctrl()?.workspacePaths().length ?? 0) > 0}>
            <View
              testID="desktop-add-project-workspace-chips"
              style={{
                flexDirection: 'row',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 6,
                paddingTop: 6,
              }}
            >
              <Each of={ctrl()?.workspacePaths() ?? []} key={path => path}>
                {(stagedPath, idx) => (
                  <View
                    style={{
                      height: 22,
                      paddingLeft: 8,
                      paddingRight: 4,
                      borderRadius: 6,
                      backgroundColor: desktopGlassInsetFill(),
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 4,
                      maxWidth: '100%',
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        color: p().foreground,
                        flexShrink: 1,
                        numberOfLines: 1,
                      }}
                    >
                      {nameOf(stagedPath())}
                      {idx() === 0 && (ctrl()?.workspacePaths().length ?? 0) > 1
                        ? ` · ${t('workspace.paths.primaryBadge')}`
                        : ''}
                    </Text>
                    <Button
                      disabled={isBusy()}
                      accessibilityLabel={t('workspace.paths.removeAria', { path: stagedPath() })}
                      style={{
                        width: 16,
                        height: 16,
                        borderRadius: 4,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...desktopSpringTransition(),
                      }}
                      hoverStyle={desktopCloseButtonHoverStyle(true)}
                      activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
                      onPress={() => {
                        ctrl()?.toggleWorkspacePath(stagedPath());
                      }}
                    >
                      <Icon name="close" size={11} color={p().mutedForeground} />
                    </Button>
                  </View>
                )}
              </Each>
            </View>
          </If>

          {/* Localized error indicator */}
          <If when={!!visibleError()}>
            <View
              testID="desktop-add-project-error"
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                paddingTop: 4,
              }}
            >
              <Icon name="error-warning" size={13} color={p().error} />
              <Text style={{ fontSize: 11, color: p().error, flex: 1 }}>
                {visibleError()}
              </Text>
              <If when={showRemoteSettingsAction()}>
                <Button
                  testID="desktop-add-project-open-settings"
                  disabled={isBusy()}
                  accessibilityLabel={t('desktopHostSwitcher.sshError.openRemoteSettings')}
                  style={{
                    height: 24,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    backgroundColor: desktopGlassInsetFill(),
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 4,
                    flexShrink: 0,
                    opacity: isBusy() ? 0.5 : 1,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={desktopGlassPillHoverStyle()}
                  activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                  onPress={openRemoteInstanceSettings}
                >
                  <Icon name="settings-3" size={12} color={p().foreground} />
                  <Text style={{ fontSize: 11, fontWeight: '500', color: p().foreground }}>
                    {t('desktopHostSwitcher.sshError.openRemoteSettings')}
                  </Text>
                </Button>
              </If>
            </View>
          </If>
        </View>

        {/* Scrollable Results Section */}
        <Scroll
          style={{
            height: 320,
            maxHeight: 360,
            paddingHorizontal: 10,
            paddingVertical: 4,
          }}
        >
          <View style={{ gap: 2, paddingBottom: 8 }}>
            {/* Recent Repositories */}
            <If when={showRecent()}>
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: '500',
                  color: p().mutedForeground,
                  paddingHorizontal: 10,
                  paddingTop: 4,
                  paddingBottom: 4,
                }}
              >
                {t('directoryExplorerDialog.browse.recentRepositories')}
              </Text>
              <Each of={visibleRecentRepos()} key={repo => repo.path}>
                {repo => {
                  const info = computed(() =>
                    formatRecentRepositoryDisplay(repo().path, ctrl()?.home() ?? ''),
                  );
                  const selected = () => state.selectedRecentPath() === repo().path;
                  return (
                    <Button
                      ref={node => {
                        const path = repo().path;
                        if (node) recentRowRefs.set(path, node);
                        else recentRowRefs.delete(path);
                      }}
                      testID={`desktop-add-project-recent:${repo().path}`}
                      disabled={isBusy()}
                      style={{
                        minHeight: 40,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 8,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 8,
                        backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{
                        backgroundColor: selected()
                          ? desktopGlassActiveFill()
                          : desktopGlassHoverFill(),
                      }}
                      onPress={() => handleRecentPress(repo().path)}
                    >
                      <Icon name="folder-6" size={15} color={p().mutedForeground} />
                      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                        <Text
                          style={{
                            fontSize: 12,
                            color: p().foreground,
                            numberOfLines: 1,
                          }}
                        >
                          {info().name}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            fontFamily: 'monospace',
                            color: p().mutedForeground,
                            numberOfLines: 1,
                          }}
                        >
                          {info().parentDisplay}
                        </Text>
                      </View>
                      <If when={!!repo().branch}>
                        <View
                          style={{
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 4,
                            maxWidth: 140,
                            flexShrink: 1,
                          }}
                        >
                          <Icon name="git-branch" size={11} color={p().mutedForeground} />
                          <Text
                            style={{
                              fontSize: 11,
                              fontFamily: 'monospace',
                              color: p().mutedForeground,
                              numberOfLines: 1,
                            }}
                          >
                            {repo().branch}
                          </Text>
                        </View>
                      </If>
                      <View
                        style={{
                          width: 14,
                          height: 14,
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                        }}
                      >
                        <If when={selected()}>
                          <Icon name="check" size={13} color={p().foreground} />
                        </If>
                      </View>
                    </Button>
                  );
                }}
              </Each>

              {/* Collapsible open-folders row */}
              <Button
                testID="desktop-add-project-toggle-folders"
                disabled={isBusy()}
                style={{
                  height: 34,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => {
                  const expanding = !state.showFolders();
                  if (expanding) setState('selectedRecentPath', '');
                  setState('showFolders', expanding);
                }}
              >
                <Icon name="folder-open" size={15} color={p().mutedForeground} />
                <Text style={{ flex: 1, fontSize: 12, color: p().mutedForeground }}>
                  {t('directoryExplorerDialog.browse.openFolders')}
                </Text>
                <Icon
                  name={state.showFolders() ? 'arrow-down-s' : 'arrow-right-s'}
                  size={14}
                  color={p().mutedForeground}
                />
              </Button>
            </If>

            {/* Folder Browser */}
            <If when={showDirectories()}>
              <View
                style={{
                  paddingHorizontal: 10,
                  paddingTop: showRecent() ? 8 : 4,
                  paddingBottom: 4,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: '500',
                    color: p().mutedForeground,
                    flexShrink: 0,
                  }}
                >
                  {t('directoryExplorerDialog.browse.directories')}
                </Text>
                <Text
                  style={{
                    flex: 1,
                    fontSize: 11,
                    fontFamily: 'monospace',
                    color: p().mutedForeground,
                    numberOfLines: 1,
                  }}
                >
                  {currentBrowseDisplay()}
                </Text>
                <If when={!!(ctrl()?.listedPath() || ctrl()?.location().parent) && !ctrl()?.browseError()}>
                  <Button
                    testID="desktop-add-project-use-current"
                    disabled={isBusy() || ctrl()?.loading() === true}
                    style={{
                      height: 22,
                      paddingHorizontal: 7,
                      borderRadius: 6,
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                      opacity: isBusy() || ctrl()?.loading() ? 0.5 : 1,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    onPress={handleUseCurrentDirectory}
                  >
                    <Text style={{ fontSize: 11, color: p().foreground }}>
                      {t('directoryExplorerDialog.browse.useCurrentDirectory')}
                    </Text>
                  </Button>
                </If>
              </View>

              <If
                when={ctrl()?.loading() === true && browseRows().length === 0}
                else={() => (
                  <If
                    when={browseRows().length > 0}
                    else={() => (
                      <View style={{ paddingVertical: 32, alignItems: 'center' }}>
                        <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                          {t('directoryExplorerDialog.browse.empty')}
                        </Text>
                      </View>
                    )}
                  >
                    <Each of={browseRows()} key={row => row.key}>
                      {(rowAccessor, idx) => {
                        const row = () => rowAccessor();
                        const active = () =>
                          state.highlightedIndex() === idx() && !state.selectedRecentPath();
                        const isStaged = () =>
                          row().type === 'directory' &&
                          (ctrl()?.workspacePaths().includes(normalizeWorkspacePath(row().path)) ??
                            false);
                        return (
                          <View
                            ref={node => {
                              const key = row().key;
                              if (!node) {
                                browseRowRefs.delete(key);
                                return;
                              }
                              browseRowRefs.set(key, node);
                              if (untracked(active)) node.reveal({ vertical: 'nearest', animated: false });
                            }}
                            onMouseEnter={() => setState('highlightedIndex', idx())}
                            style={{
                              height: 34,
                              paddingHorizontal: 10,
                              borderRadius: 8,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 8,
                              backgroundColor: active()
                                ? desktopGlassActiveFill()
                                : 'transparent',
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                          >
                            <Button
                              testID={`desktop-add-project-row:${row().key}`}
                              disabled={isBusy()}
                              style={{
                                flex: 1,
                                minWidth: 0,
                                height: 34,
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 8,
                              }}
                              onPress={() => openBrowseRow(row())}
                            >
                              <Icon
                                name={row().type === 'up' ? 'arrow-left-s' : 'folder-6'}
                                size={15}
                                color={p().mutedForeground}
                              />
                              <Text
                                style={{
                                  flex: 1,
                                  fontSize: 12,
                                  color: p().foreground,
                                  numberOfLines: 1,
                                }}
                              >
                                {row().name}
                              </Text>
                            </Button>

                            <If when={row().type === 'directory'}>
                              <If
                                when={ctrl()?.workspace() === true}
                                else={() => (
                                  <If
                                    when={
                                      row().type === 'directory' &&
                                      (row() as Extract<DesktopAddProjectBrowseRow, { type: 'directory' }>).alreadyAdded
                                    }
                                    else={() => (
                                      <Button
                                        testID={`desktop-add-project-quick:${row().path}`}
                                        disabled={isBusy()}
                                        accessibilityLabel={t('directoryExplorerDialog.browse.quickAdd')}
                                        style={{
                                          width: 24,
                                          height: 24,
                                          borderRadius: 6,
                                          alignItems: 'center',
                                          justifyContent: 'center',
                                          flexShrink: 0,
                                          ...DESKTOP_BTN_TRANSITION,
                                        }}
                                        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                        onPress={() => {
                                          void submitTarget(row().path, { quick: true });
                                        }}
                                      >
                                        <Icon name="add" size={14} color={p().mutedForeground} />
                                      </Button>
                                    )}
                                  >
                                    <Text
                                      style={{
                                        fontSize: 11,
                                        color: p().mutedForeground,
                                        flexShrink: 0,
                                      }}
                                    >
                                      {t('directoryExplorerDialog.browse.addedBadge')}
                                    </Text>
                                  </If>
                                )}
                              >
                                <Button
                                  testID={`desktop-add-project-stage:${row().path}`}
                                  disabled={isBusy()}
                                  accessibilityLabel={
                                    isStaged()
                                      ? t('workspace.paths.removeAria', { path: row().path })
                                      : t('workspace.create.stageDirAria', { name: row().name })
                                  }
                                  style={{
                                    width: 24,
                                    height: 24,
                                    borderRadius: 6,
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    flexShrink: 0,
                                    ...DESKTOP_BTN_TRANSITION,
                                  }}
                                  hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                  onPress={() => {
                                    ctrl()?.toggleWorkspacePath(row().path);
                                  }}
                                >
                                  <Icon
                                    name={isStaged() ? 'checkbox' : 'checkbox-blank'}
                                    size={14}
                                    color={isStaged() ? p().foreground : p().mutedForeground}
                                  />
                                </Button>
                              </If>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </If>
                )}
              >
                <View
                  role="progressbar"
                  accessibilityLabel={t('common.loading')}
                  style={{ paddingVertical: 32, alignItems: 'center', justifyContent: 'center' }}
                >
                  <DesktopSpinner size={15} color={p().mutedForeground} />
                </View>
              </If>
            </If>
          </View>
        </Scroll>

        {/* Footer */}
        <View
          style={{
            paddingHorizontal: 18,
            paddingVertical: 10,
            borderTopWidth: 0.5,
            borderTopColor: desktopGlassDividerColor(),
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <If when={ctrl()?.workspace() !== true}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 1 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                <DesktopKbd token="↑↓" variant="hint" />
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {t('directoryExplorerDialog.footer.navigate')}
                </Text>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                <DesktopKbd token="↵" variant="hint" />
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {t('directoryExplorerDialog.footer.select')}
                </Text>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
                <DesktopKbd token={isMac ? '⌘' : 'Ctrl'} variant="hint" />
                <DesktopKbd token="↵" variant="hint" />
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {t('directoryExplorerDialog.footer.add')}
                </Text>
              </View>
            </View>
          </If>

          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              marginLeft: 'auto',
              flexShrink: 0,
            }}
          >
            <If when={ctrl()?.clone() !== true && !ctrl()?.remoteTarget()}>
              <Button
                testID="desktop-add-project-open-finder"
                disabled={isBusy()}
                style={{
                  height: 28,
                  paddingHorizontal: 9,
                  borderRadius: 7,
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: isBusy() ? 0.5 : 1,
                  ...desktopSpringTransition(),
                }}
                hoverStyle={desktopGlassPillHoverStyle()}
                activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                onPress={() => {
                  void handleOpenInFinder();
                }}
              >
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {state.openingFinder()
                    ? t('directoryExplorerDialog.actions.openingFinder')
                    : t('directoryExplorerDialog.actions.openInFinder')}
                </Text>
              </Button>
            </If>

            <If when={ctrl()?.workspace() !== true && !ctrl()?.remoteTarget()}>
              <Button
                testID="desktop-add-project-clone-toggle"
                disabled={isBusy()}
                style={{
                  height: 28,
                  paddingHorizontal: 9,
                  borderRadius: 7,
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: isBusy() ? 0.5 : 1,
                  ...desktopSpringTransition(),
                }}
                hoverStyle={desktopGlassPillHoverStyle()}
                activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                onPress={toggleCloneMode}
              >
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {ctrl()?.clone()
                    ? t('directoryExplorerDialog.actions.addLocalProject')
                    : t('directoryExplorerDialog.actions.cloneRepository')}
                </Text>
              </Button>
            </If>

            <Button
              testID="desktop-add-project-submit"
              disabled={!canSubmitPrimary()}
              style={{
                height: 28,
                paddingHorizontal: 12,
                borderRadius: 7,
                backgroundColor: p().buttonSolid,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                opacity: canSubmitPrimary() ? 1 : 0.45,
                ...desktopSpringTransition(),
              }}
              hoverStyle={
                canSubmitPrimary()
                  ? desktopGlassPillHoverStyle({ backgroundColor: p().buttonSolidHover, prominent: true })
                  : undefined
              }
              activeStyle={canSubmitPrimary() ? DESKTOP_GLASS_PILL_ACTIVE_STYLE : undefined}
              onPress={() => {
                if (ctrl()?.workspace()) {
                  void submitWorkspace();
                } else {
                  void submitTarget(effectiveTargetPath());
                }
              }}
            >
              <If when={ctrl()?.pending() === true}>
                <DesktopSpinner size={12} color={p().foreground} />
              </If>
              <Text style={{ fontSize: 11, fontWeight: '500', color: p().foreground }}>
                {primaryButtonLabel()}
              </Text>
            </Button>
          </View>
        </View>
      </View>
    </DesktopModalOverlay>
  );
}

export function DesktopConnectionSurface(props: { modal?: boolean; open?: () => boolean; embedded?: boolean; onClose?: () => void }) {
  const { desktopState, owner } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const alive = createActive(undefined, false);
  const [form, setForm] = createStore({
    mode: 'pairing' as 'pairing' | 'ssh',
    pairingLink: '',
    busy: false,
    error: '',
  });

  effect(() => {
    if (props.open && !props.open()) return;
    const link = desktopState.pendingPairingLink();
    if (link && !form.busy()) untracked(() => {
      setForm({ mode: 'pairing', pairingLink: link, error: '' });
      desktopState.pendingPairingLink.set('');
    });
  });

  async function submitConnect() {
    if (form.busy()) return;
    setForm({ busy: true, error: '' });
    try {
      const link = form.pairingLink().trim();
      if (!link) throw new Error(t('mobile.connect.link.placeholder'));
      await native('connection.connect', { pairingLink: link });
      await loadConnections({ forceReconnect: true });
      const snap = await syncHostPoolFromNative();
      const targetId = snap?.selected ?? untracked(app.connection)?.id;
      if (targetId) {
        await switchDesktopWindowConnection(targetId, owner).catch(() => {});
      }
      void refresh();
      if (alive()) props.onClose?.();
    } catch (err) {
      if (!alive()) return;
      setForm('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (alive()) setForm('busy', false);
    }
  }

  const card = (
    <View
      testID="desktop-connection-card"
      style={{
        ...(props.embedded
          ? {
              width: '100%',
              maxWidth: '100%',
              borderRadius: 14,
              borderWidth: 0.5,
              borderColor: desktopGlassDividerColor(),
              backgroundColor: desktopGlassInsetFill(),
              padding: 16,
            }
          : {
              ...desktopGlassModalStyle(20),
              width: 460,
              maxWidth: '92%',
              padding: 24,
            }),
        gap: 14,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <View style={{ gap: 2 }}>
          <Text style={{ fontSize: 18, fontWeight: '600', color: p().foreground }}>
            {t('onboarding.remoteConnection.title')}
          </Text>
          <If when={form.mode() === 'pairing'}>
            <Text style={{ fontSize: 12, color: p().mutedForeground }}>
              {t('mobile.connect.link.help')}
            </Text>
          </If>
        </View>
        <If when={props.modal === true}>
          <Button
            accessibilityLabel={t('dialog.common.actions.close')}
            style={{
              width: 28,
              height: 28,
              borderRadius: 7,
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringTransition(),
            }}
            hoverStyle={desktopCloseButtonHoverStyle(true)}
            activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
            onPress={() => props.onClose?.()}
          >
            <Icon name="close" size={16} color={p().mutedForeground} />
          </Button>
        </If>
      </View>

      <If when={!props.modal}>
        <View style={{ gap: 6 }}>
          <Text style={{ fontSize: 11, fontWeight: '600', color: p().mutedForeground }}>
            {t('mobile.connect.saved.title')}
          </Text>
          <Each of={desktopInstanceChoices()} key={c => c.id}>
            {c => {
              const isActive = () => app.connection()?.id === c().id;
              return (
                <Button
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 9,
                    borderRadius: 12,
                    borderWidth: 0,
                    backgroundColor: isActive() ? desktopGlassActiveFill() : desktopGlassInsetFill(),
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: isActive() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                  onPress={() => {
                    void switchDesktopWindowConnection(c().id, owner).catch(err => {
                      if (alive()) setForm('error', err instanceof Error ? err.message : String(err));
                    });
                  }}
                >
                  <View>
                    <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                      {c().id === 'local' ? t('desktopHostSwitcher.instance.local') : c().label}
                    </Text>
                    <If when={!!c().url}>
                      <Text style={{ fontSize: 11, color: p().mutedForeground }}>{c().url}</Text>
                    </If>
                  </View>
                  <Icon name="arrow-right-s" size={16} color={p().mutedForeground} />
                </Button>
              );
            }}
          </Each>
        </View>
      </If>

      <Tabs
        orientation="horizontal"
        class="flex-row w-full"
        style={{
          width: '100%',
          flexDirection: 'row',
          backgroundColor: desktopGlassInsetFill(),
          borderRadius: 10,
          padding: 3,
          gap: 3,
        }}
        indicatorClass="inset-y-[3px]"
        indicatorStyle={{
          borderRadius: 7,
          backgroundColor: desktopGlassActiveFill(),
        }}
      >
        {(
          [
            ['pairing', t('mobile.connect.link.label')],
            ['ssh', 'SSH'],
          ] as const
        ).map(([id, textLabel]) => {
          const active = () => form.mode() === id;
          return (
            <Tab
              selected={active()}
              class="flex-1"
              style={{
                flex: 1,
                minWidth: 0,
                height: 28,
                borderRadius: 7,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: 'transparent',
                ...desktopSpringTransition(),
              }}
              hoverStyle={{ backgroundColor: active() ? 'transparent' : desktopGlassHoverFill() }}
              activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
              onPress={() => setForm('mode', id)}
            >
              <Text style={{ fontSize: 12, fontWeight: active() ? '500' : '400', color: p().foreground }}>
                {textLabel}
              </Text>
            </Tab>
          );
        })}
      </Tabs>

      <If when={form.mode() === 'pairing'}>
        <Input
          testID="desktop-connect-pairing-input"
          multiline
          value={form.pairingLink()}
          onChange={e => setForm('pairingLink', e.value)}
          placeholder={t('mobile.connect.link.placeholder')}
          style={{
            minHeight: 72,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 10,
            borderWidth: 0.5,
            borderColor: desktopGlassDividerColor(),
            backgroundColor: desktopGlassInsetFill(),
            color: p().foreground,
            fontSize: 12,
          }}
        />
      </If>

      <If when={form.mode() === 'ssh'}>
        <Scroll style={{ maxHeight: 380 }}>
          <DesktopSshPanel
            compact
            onConnected={({ connectionId, openInNewWindow }) => {
              void syncHostPoolFromNative().then(() => {
                if (openInNewWindow) {
                  openNewDesktopWindow({ connectionId });
                } else {
                  void switchDesktopWindowConnection(connectionId, owner);
                }
                if (alive()) props.onClose?.();
              });
            }}
          />
        </Scroll>
      </If>

      <If when={form.mode() !== 'ssh' && !!form.error()}>
        <Text style={{ fontSize: 12, color: p().error }}>{form.error()}</Text>
      </If>

      <If when={form.mode() !== 'ssh'}>
        <View style={{ flexDirection: 'row', justifyContent: 'flex-end', paddingTop: 2 }}>
          <Button
            testID="desktop-connect-submit"
            disabled={form.busy()}
            style={{
              ...desktopButtonStyle('solid', 'md'),
              paddingHorizontal: 16,
              gap: 6,
              opacity: form.busy() ? 0.65 : 1,
            }}
            hoverStyle={form.busy() ? undefined : desktopButtonHoverStyle('solid')}
            activeStyle={form.busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => { void submitConnect(); }}
          >
            <If when={form.busy()}>
              <DesktopSpinner size={13} color={p().foreground} />
            </If>
            <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
              {form.busy() ? t('mobile.connect.connecting') : t('mobile.connect.connectButton')}
            </Text>
          </Button>
        </View>
      </If>
    </View>
  );

  if (props.embedded) {
    return card;
  }

  if (props.modal) {
    return (
      <DesktopModalOverlay
        open={props.open ?? (() => true)}
        onClose={() => props.onClose?.()}
        zIndex={88}
        padding={24}
      >
        {card}
      </DesktopModalOverlay>
    );
  }

  return (
    <View
      testID="desktop-welcome-screen"
      desktop={{ windowDrag: true }}
      style={{
        flex: 1,
        backgroundColor: p().background,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <View desktop={{ windowDrag: false }}>{card}</View>
    </View>
  );
}
