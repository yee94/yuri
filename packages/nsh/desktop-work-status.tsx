import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import { cleanup, Clipboard, computed, effect, keymap, Scroll, Text, untracked, View, windowSize } from 'nsh';
import { Button } from 'nsh/base';
import { summarizeGitChangedFiles } from '../ui/src/components/chat/changedFiles';
import { mergeWorkStatusSubagents } from '../ui/src/components/chat/work-status/workStatusSubagents';
import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { messageWork } from './chat-background-work';
import { workspaceChangesDirectories } from './chat-changes-owner';
import { NativeAgentAvatar, NativeAgentAvatarStack } from './chat-identity';
import { NativeTaskCompleteMark, NativeTaskGlyph, NativeTaskProgress } from './chat-tasks';
import { createTasksProjection, summarizeWorkStatusTasks } from './chat-tasks-model';
import type { DesktopWorkspaceGitStatus } from './desktop-composer-status-model';
import { desktopOpenBtw, getDesktopBtwEntry } from './desktop-btw-core';
import { DesktopGuiWorkStatus } from './desktop-gui-plugins';
import type { GuiWorkStatusWireInput } from './gui-plugin-preview';
import { DESKTOP_BTN_TRANSITION } from './desktop-motion';
import {
  desktopWorkStatusFits,
  useDesktopWindowActions,
} from './desktop-state';
import {
  DESKTOP_GEOMETRY,
  desktopColorWithAlpha,
  desktopGlassHoverFill,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createQuery, createScopeLane, createStore, createTimeout } from './kit';
import { nameOf, record, text, unwrap, type ChatTarget, type Message, type Project } from './model';
import { app, type SessionWorkSnapshot } from './state';
import { NativeShimmerText } from './text-motion';

const DESKTOP_WORK_STATUS_INLINE_WIDTH = 196;
const DESKTOP_WORK_STATUS_SCROLLBAR_LANE = 14;
const DESKTOP_WORK_STATUS_AVATAR_SIZE = 15;
const DESKTOP_WORK_STATUS_AVATAR_RADIUS = 4;

type GitStatusInfo = { state: GuiWorkStatusWireInput['git']['state']; branch: string | null; changed: number; additions: number; deletions: number };
type WorktreeInfo = { name: string; path: string };
type ChildSessionRow = { id: string; title: string; directory: string };
type DirectoryStatusSnapshot = {
  gitFailed?: boolean;
  gitInfo: GitStatusInfo;
  byDir?: Readonly<Record<string, GitStatusInfo>>;
  worktree: WorktreeInfo | null;
};

const EMPTY_GIT: GitStatusInfo = { state: 'unknown', branch: null, changed: 0, additions: 0, deletions: 0 };
const EMPTY_DIR_SNAPSHOT: DirectoryStatusSnapshot = { gitInfo: EMPTY_GIT, worktree: null };
const EMPTY_CHILDREN: readonly ChildSessionRow[] = [];

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

function parseGitEntry(value: unknown): GitStatusInfo | null {
  const g = record(value);
  if (g.isGitRepository === false) return { ...EMPTY_GIT, state: 'not-repository' };
  if (typeof g.isGitRepository !== 'boolean' && typeof g.isClean !== 'boolean') return null;
  const branch = text(g.current) || null;
  if (g.isClean === true) return { state: 'ready', branch, changed: 0, additions: 0, deletions: 0 };
  const files: Array<{ path: string; index: string; working_dir: string }> = [];
  if (Array.isArray(g.files)) {
    for (const entry of g.files) {
      const f = record(entry);
      const filePath = text(f.path);
      if (!filePath) continue;
      files.push({ path: filePath, index: text(f.index), working_dir: text(f.working_dir) });
    }
  }
  let diffStats: Record<string, { insertions: number; deletions: number }> | undefined;
  if (g.diffStats && typeof g.diffStats === 'object' && !Array.isArray(g.diffStats)) {
    diffStats = {};
    for (const [filePath, stat] of Object.entries(record(g.diffStats))) {
      const s = record(stat);
      diffStats[filePath] = {
        insertions: typeof s.insertions === 'number' && Number.isFinite(s.insertions) ? s.insertions : 0,
        deletions: typeof s.deletions === 'number' && Number.isFinite(s.deletions) ? s.deletions : 0,
      };
    }
  }
  const summary = summarizeGitChangedFiles(files, diffStats);
  return { state: 'ready', branch, changed: summary.count, additions: summary.insertions, deletions: summary.deletions };
}

function aggregateGitEntries(
  directories: readonly string[],
  primaryDirectory: string,
  byDir: Readonly<Record<string, GitStatusInfo>>,
): GitStatusInfo {
  const primaryKey = normalizeDirectoryKey(primaryDirectory);
  const primaryDir = directories.find(dir => normalizeDirectoryKey(dir) === primaryKey) ?? directories[0];
  let branch: string | null = null;
  let changed = 0;
  let additions = 0;
  let deletions = 0;
  let hasRepo = false;
  let notRepoCount = 0;
  for (const dir of directories) {
    const entry = byDir[dir];
    if (!entry) continue;
    if (entry.state === 'ready') {
      hasRepo = true;
      if (dir === primaryDir) branch = entry.branch;
      changed += entry.changed;
      additions += entry.additions;
      deletions += entry.deletions;
    } else if (entry.state === 'not-repository') {
      notRepoCount += 1;
    }
  }
  const state: GitStatusInfo['state'] = hasRepo
    ? 'ready'
    : directories.length > 0 && notRepoCount === directories.length
      ? 'not-repository'
      : 'unknown';
  return { state, branch, changed, additions, deletions };
}

function parseWorktree(value: unknown, dir: string): WorktreeInfo | null {
  if (!Array.isArray(value)) return null;
  const cwd = normalizeDirectoryKey(dir);
  let match: WorktreeInfo | null = null;
  let bestLen = 0;
  for (const item of value) {
    const row = record(item);
    const wtPath = text(row.path);
    const key = normalizeDirectoryKey(wtPath);
    if (!key || key.length <= bestLen || (cwd !== key && !cwd.startsWith(key.endsWith('/') ? key : `${key}/`))) {
      continue;
    }
    match = { path: wtPath, name: text(row.name) || nameOf(key) };
    bestLen = key.length;
  }
  return match;
}

function parseChildren(value: unknown, sessionId: string, dir: string): ChildSessionRow[] | null {
  const rows = unwrap(value);
  if (!Array.isArray(rows)) return null;
  const parsed: ChildSessionRow[] = [];
  for (const item of rows) {
    const row = record(item);
    const id = text(row.id);
    if (!id || id === sessionId || (row.parentID != null && row.parentID !== sessionId)) continue;
    parsed.push({
      id,
      title: text(row.title),
      directory: text(record(row.location).directory) || text(row.directory) || dir,
    });
  }
  return parsed;
}

export function DesktopWorkStatusPanel(props: {
  target: ChatTarget;
  sessionWork: () => SessionWorkSnapshot;
  onOpenChat: (target: ChatTarget) => void;
  remoteShells?: () => SessionWorkSnapshot['shells'];
  messages: () => readonly Message[];
  busy: () => boolean;
  active?: () => boolean;
  ready?: () => boolean;
  project?: Project | null;
  workspaceDirectories?: readonly string[];
  sharedGitStatus?: () => DesktopWorkspaceGitStatus | null;
}) {
  const {
    owner,
    runInWindow,
    desktopOpenRightSidebar,
    desktopOpenShellLogTab,
    desktopState,
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const active = () => props.active?.() ?? true;
  const ready = () => props.ready?.() ?? true;
  const fits = computed(() => desktopWorkStatusFits(windowSize().width));
  const isOverlay = computed(() => !fits());
  const visible = computed(() =>
    active() && (fits() ? desktopState.workStatusPanelEnabled() : desktopState.workStatusOverlayOpen()),
  );
  const canResumeBtw = computed(() => {
    if (!visible()) return false;
    const { id, remote, directory } = props.target;
    const entry = getDesktopBtwEntry(id, owner.windowId, remote);
    return !!entry && entry.directory === directory && entry.hasTurns() && entry.owner.isCurrent();
  });

  const alive = createActive(undefined, false);
  const copyTimer = createTimeout();
  const lane = createScopeLane({ active: () => visible(), remote: props.target.remote });
  const [ui, setUi] = createStore({
    copiedKey: null as string | null,
    hoveredRowKey: null as string | null,
    todosExpanded: true,
    subagentsExpanded: false,
    shellCommands: {} as Record<string, string>,
    panelWarmed: false,
    guiRevalidateToken: 0,
  });

  const panelMounted = computed(() => {
    if (fits()) {
      return desktopState.workStatusPanelEnabled() && ((active() && ready()) || ui.panelWarmed());
    }
    return (active() && desktopState.workStatusOverlayOpen()) || ui.panelWarmed();
  });

  // Lazily warm-keep the panel once opened within the bounded DesktopChat LRU pool (max 3)
  // so reopening the popover or switching among recent sessions never reloads the GUI WebView.
  // Explicitly disabling inline mode clears warm state; hidden panels pause timers & bridge traffic.
  effect(() => {
    const isFits = fits();
    const inlineEnabled = desktopState.workStatusPanelEnabled();
    const isVis = visible();
    const isReady = ready();
    untracked(() => {
      if (isFits && !inlineEnabled) {
        if (ui.panelWarmed()) setUi('panelWarmed', false);
        return;
      }
      if (isVis && (!isFits || isReady) && !ui.panelWarmed()) {
        setUi('panelWarmed', true);
      }
    });
  });

  // Close overlay cleanly when viewport grows into inline mode.
  effect(() => {
    if (fits() && untracked(desktopState.workStatusOverlayOpen)) {
      untracked(() => desktopState.workStatusOverlayOpen.set(false));
    }
  });

  effect(() => {
    if (!visible() && untracked(ui.hoveredRowKey) !== null) {
      untracked(() => setUi('hoveredRowKey', null));
    }
  });

  // Escape closes overlay popover (matching Electron WorkStatusPanel).
  effect(() => {
    if (!isOverlay() || !visible()) return;
    if (!desktopWindowAcceptsKeys()) return;
    cleanup(
      keymap.bind('escape', () => { desktopState.workStatusOverlayOpen.set(false); }, {
        when: 'always',
        overFocused: true,
      }),
    );
  });

  const gitDirectories = computed(() =>
    props.target.directory
      ? workspaceChangesDirectories(props.target.directory, props.workspaceDirectories)
      : [],
  );
  const externalGit = computed(() => props.sharedGitStatus?.() ?? null);
  const useExternalGit = computed(() => externalGit() !== null);

  // Share Git summary & worktree across all sessions in the same directory so switching sessions
  // hits cache synchronously on frame 0 without collapsing branch/changes rows above subagents.
  // When DesktopComposerStatus already owns the live multi-repo Git status for this chat, skip
  // duplicate /api/git/status requests and query only worktrees here.
  const dirStatusQuery = createQuery<DirectoryStatusSnapshot>({
    lane,
    key: () => {
      if (!visible() || !props.target.directory) return null;
      if (useExternalGit()) return ['desktop-work-status-worktree', props.target.directory];
      const dirs = gitDirectories();
      return dirs.length > 1
        ? ['desktop-work-status-dir', props.target.directory, ...dirs]
        : ['desktop-work-status-dir', props.target.directory];
    },
    staleTime: 5_000,
    initialData: EMPTY_DIR_SNAPSHOT,
    keepPreviousData: true,
    queryFn: async ({ request, previous }) => {
      const prev = previous ?? EMPTY_DIR_SNAPSHOT;
      const dir = props.target.directory;
      const encodedDir = encodeURIComponent(dir);
      if (untracked(useExternalGit)) {
        const wtRes = await request(`/api/git/worktrees?directory=${encodedDir}`).catch(() => null);
        return {
          gitFailed: prev.gitFailed,
          gitInfo: prev.gitInfo,
          byDir: prev.byDir,
          worktree: Array.isArray(wtRes) ? parseWorktree(wtRes, dir) : prev.worktree,
        };
      }
      const dirs = untracked(gitDirectories);
      const targetDirs = dirs.length > 0 ? dirs : [dir];
      const settled = await Promise.allSettled([
        ...targetDirs.map(d => request(`/api/git/status?directory=${encodeURIComponent(d)}`)),
        request(`/api/git/worktrees?directory=${encodedDir}`),
      ]);
      const wtRes = settled[targetDirs.length]!;
      const nextByDir: Record<string, GitStatusInfo> = {};
      let gitFailed = false;
      for (let i = 0; i < targetDirs.length; i += 1) {
        const targetDir = targetDirs[i]!;
        const res = settled[i]!;
        const parsed = res.status === 'fulfilled' ? parseGitEntry(res.value) : null;
        if (parsed) {
          nextByDir[targetDir] = parsed;
        } else {
          gitFailed = true;
          const prevEntry = prev.byDir?.[targetDir] ?? (targetDirs.length === 1 && prev.gitInfo.state !== 'unknown' ? prev.gitInfo : undefined);
          if (prevEntry) nextByDir[targetDir] = prevEntry;
        }
      }
      return {
        gitFailed,
        gitInfo: aggregateGitEntries(targetDirs, dir, nextByDir),
        byDir: nextByDir,
        worktree: wtRes.status === 'fulfilled' && Array.isArray(wtRes.value) ? parseWorktree(wtRes.value, dir) : prev.worktree,
      };
    },
  });

  // Fetch child sessions per session ID while keeping its own cache entry across LRU eviction.
  // Deferred until the chat transcript reveals so it never contends with initial cold open.
  const childrenQuery = createQuery<readonly ChildSessionRow[]>({
    lane,
    key: () => (visible() && ready() && props.target.directory ? ['desktop-work-status-children', props.target.directory, props.target.id] : null),
    staleTime: 15_000,
    initialData: EMPTY_CHILDREN,
    keepPreviousData: true,
    queryFn: async ({ request, previous }) => {
      const prev = previous ?? EMPTY_CHILDREN;
      const dir = props.target.directory;
      const sessionId = props.target.id;
      const encodedDir = encodeURIComponent(dir);
      const encodedParent = encodeURIComponent(sessionId);
      const childRes = await request(`/api/session?directory=${encodedDir}&parentID=${encodedParent}&limit=50`);
      return parseChildren(childRes, sessionId, dir) ?? prev;
    },
  });

  // Refresh Git diff stats when Git status bumps, window refocuses, or a busy session turn finishes.
  let lastGitRev = untracked(desktopState.gitStatusRevision);
  let lastGitRevalidateRev = untracked(() =>
    typeof desktopState.gitRevalidateRevision === 'function' ? desktopState.gitRevalidateRevision() : 0,
  );
  effect(() => {
    const rev = desktopState.gitStatusRevision();
    if (rev !== lastGitRev) {
      lastGitRev = rev;
      if (untracked(visible) && props.target.directory && !untracked(useExternalGit)) {
        void dirStatusQuery.refetch(true);
      }
    }
  });
  effect(() => {
    const rev =
      typeof desktopState.gitRevalidateRevision === 'function' ? desktopState.gitRevalidateRevision() : 0;
    if (rev !== lastGitRevalidateRev) {
      lastGitRevalidateRev = rev;
      if (untracked(visible) && props.target.directory && !untracked(useExternalGit)) {
        void dirStatusQuery.refetch(true);
      }
    }
  });
  let wasBusy = untracked(props.busy);
  effect(() => {
    const busyNow = props.busy();
    const finished = wasBusy && !busyNow;
    wasBusy = busyNow;
    if (finished) {
      untracked(() => {
        setUi('guiRevalidateToken', v => v + 1);
        if (visible() && props.target.directory) {
          if (!useExternalGit()) void dirStatusQuery.refetch(true);
          void childrenQuery.refetch(true);
        }
      });
    }
  });

  const dirSnapshot = () => dirStatusQuery.data() ?? EMPTY_DIR_SNAPSHOT;
  const gitInfo = computed<GitStatusInfo>(() => {
    const shared = externalGit();
    if (shared) {
      return {
        state: shared.state,
        branch: shared.branch,
        changed: shared.changed,
        additions: shared.additions,
        deletions: shared.deletions,
      };
    }
    return dirSnapshot().gitInfo;
  });
  const gitFailed = () => {
    const shared = externalGit();
    return shared ? shared.failed : dirSnapshot().gitFailed === true;
  };
  const gitLoading = () => {
    const shared = externalGit();
    return shared ? shared.loading : dirStatusQuery.isFetching();
  };
  const retryGit = () => {
    const shared = externalGit();
    if (shared) shared.retry();
    else void dirStatusQuery.refetch(true);
  };
  const worktree = () => dirSnapshot().worktree;
  const children = () => childrenQuery.data() ?? EMPTY_CHILDREN;

  const project = computed(() => {
    if (props.project) return props.project;
    const dirKey = normalizeDirectoryKey(props.target.directory);
    return (
      app.projects().find(proj => {
        const candidates = proj.paths && proj.paths.length > 0 ? proj.paths : [proj.path];
        return candidates.some(candidate => {
          const pKey = normalizeDirectoryKey(candidate);
          return pKey && (dirKey === pKey || dirKey.startsWith(`${pKey}/`));
        });
      }) ?? null
    );
  });

  const projectLabel = computed(() => {
    const proj = project();
    if (proj?.name?.trim()) return proj.name.trim();
    return props.target.directory ? basename(props.target.directory) : null;
  });

  const secondaryWorktree = computed(() => {
    const wt = worktree();
    if (!wt) return null;
    const rootPath = project()?.path ?? props.target.directory;
    return normalizeDirectoryKey(wt.path) === normalizeDirectoryKey(rootPath) ? null : wt;
  });

  const guiInput = (): GuiWorkStatusWireInput => {
    const git = gitInfo();
    const proj = project();
    const tree = secondaryWorktree();
    return {
      sessionId: props.target.id,
      directory: props.target.directory,
      project: proj ? { id: proj.id, name: proj.name || basename(proj.path), directory: proj.path } : null,
      worktree: tree ? { name: tree.name, directory: tree.path } : null,
      git: {
        state: git.state,
        loading: git.state === 'unknown' && gitLoading(),
        branch: git.branch,
        changedFiles: git.state === 'ready' ? git.changed : null,
        additions: git.state === 'ready' ? git.additions : null,
        deletions: git.state === 'ready' ? git.deletions : null,
      },
      placement: isOverlay() ? 'popover' : 'inline',
    };
  };

  const projectTodos = createTasksProjection();
  const todos = computed(() => projectTodos(props.messages()) ?? []);
  const todoSummary = computed(() => summarizeWorkStatusTasks(todos(), props.busy()));
  const todoRows = computed(() => todoSummary().rows());

  const work = props.sessionWork;
  const childByID = computed(() => {
    const rows = new Map(children().map(row => [row.id, row]));
    for (const row of work()?.identities.values() ?? []) {
      if (row.parentID === props.target.id) {
        rows.set(row.id, { id: row.id, title: row.title, directory: row.directory });
      }
    }
    return rows;
  });

  const subagents = computed(() => {
    const executing = work()?.executing;
    const tasks = props.messages().flatMap(message => messageWork(message).tasks);
    return mergeWorkStatusSubagents(
      tasks,
      [...childByID().values()].map(row => ({ ...row, busy: executing?.has(row.id) === true })),
      executing,
    );
  });

  const blockingShellIds = computed(() => {
    const ids = new Set<string>();
    for (const message of props.messages()) {
      for (const id of messageWork(message).blockingShells) ids.add(id);
    }
    return ids;
  });

  const backgroundShells = computed(() => {
    const inventory = props.remoteShells?.() ?? work()?.shells ?? [];
    const blocking = blockingShellIds();
    return inventory.filter(shell => shell.sessionID === props.target.id && !blocking.has(shell.id));
  });

  effect(() => {
    const activeLane = lane.lane();
    if (!visible() || !ui.subagentsExpanded() || !activeLane?.current()) return;
    const shells = backgroundShells();
    if (shells.length === 0) return;
    const existing = untracked(ui.shellCommands);
    const missing = shells.filter(s => !s.command && !existing[s.id]);
    for (const shell of missing) {
      void activeLane
        .request(`/api/shell/${encodeURIComponent(shell.id)}?location%5Bdirectory%5D=${encodeURIComponent(shell.directory)}`)
        .then(res => {
          const cmd = text(record(unwrap(res)).command);
          if (alive() && activeLane.current() && cmd) {
            setUi('shellCommands', prev => ({ ...prev, [shell.id]: cmd }));
          }
        })
        .catch(() => {});
    }
  });

  const workingSubagents = computed(() => subagents().filter(item => item.phase === 'working'));
  const doneSubagents = computed(() => subagents().filter(item => item.phase === 'done'));
  const totalBackgroundCount = computed(
    () => subagents().length + backgroundShells().length,
  );
  const totalWorkingCount = computed(() => workingSubagents().length + backgroundShells().length);
  const visibleFaces = computed(() =>
    (workingSubagents().length > 0 ? workingSubagents() : subagents()).slice(0, 3),
  );

  const copyValue = (key: string, value: string) => {
    if (!value) return;
    void Clipboard.writeText(value)
      .then(() => {
        if (!alive()) return;
        setUi('copiedKey', key);
        copyTimer.schedule(() => { if (alive()) setUi('copiedKey', null); }, 1500);
      })
      .catch(() => {});
  };

  const closeOverlay = () => {
    if (isOverlay()) desktopState.workStatusOverlayOpen.set(false);
  };
  const hoverBg = () => (isOverlay() ? desktopGlassHoverFill() : p().hover);
  const avatarRingColor = () => (isOverlay() ? (p().elevated ?? p().background) : p().background);
  const rowStyle = () => ({
    width: '100%' as const,
    minWidth: 0,
    height: 30,
    paddingHorizontal: 8,
    borderRadius: 6,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: 8,
    overflow: 'hidden' as const,
  });
  const subRowStyle = () => ({
    width: '100%' as const,
    minWidth: 0,
    height: 28,
    paddingHorizontal: 6,
    borderRadius: 6,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: 6,
    overflow: 'hidden' as const,
    ...DESKTOP_BTN_TRANSITION,
  });
  const labelStyle = () => ({
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    color: p().mutedForeground,
    numberOfLines: 1,
    textOverflow: 'ellipsis' as const,
  });

  function CopyIconButton(cProps: { copyKey: string; value: () => string; label: string }) {
    const revealed = () => ui.hoveredRowKey() === cProps.copyKey || ui.copiedKey() === cProps.copyKey;
    return (
      <Button
        accessibilityLabel={cProps.label}
        style={{
          width: 22,
          height: 22,
          borderRadius: 5,
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
          opacity: revealed() ? 1 : 0,
          pointerEvents: revealed() ? 'auto' : 'none',
          ...DESKTOP_BTN_TRANSITION,
        }}
        hoverStyle={{ backgroundColor: hoverBg() }}
        onPress={() => copyValue(cProps.copyKey, cProps.value())}
      >
        <Icon
          name={ui.copiedKey() === cProps.copyKey ? 'check' : 'file-copy'}
          size={13}
          color={ui.copiedKey() === cProps.copyKey ? p().success : p().mutedForeground}
        />
      </Button>
    );
  }

  return (
    <If when={panelMounted()}>
      <>
        <If when={isOverlay() && visible()}>
          <View
            testID="desktop-work-status-backdrop"
            style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 25 }}
            onPress={() => desktopState.workStatusOverlayOpen.set(false)}
          />
        </If>

        <View
          testID="desktop-work-status-panel"
          accessibilityLabel={t('chat.workStatus.ariaLabel')}
          accessibilityElementsHidden={!visible()}
          style={{
            position: 'absolute',
            top: DESKTOP_GEOMETRY.headerHeight + (isOverlay() ? 4 : 8),
            right: isOverlay() ? 12 : DESKTOP_WORK_STATUS_SCROLLBAR_LANE,
            width: isOverlay() ? 264 : DESKTOP_WORK_STATUS_INLINE_WIDTH,
            maxHeight: '80%',
            overflow: 'hidden',
            zIndex: isOverlay() ? 30 : 20,
            display: visible() ? 'flex' : 'none',
            flexDirection: 'column',
            pointerEvents: visible() ? 'auto' : 'none',
            ...(isOverlay()
              ? { ...desktopGlassPopoverStyle(16), borderCurve: 'continuous' as const, padding: 8 }
              : { backgroundColor: 'transparent' }),
          }}
        >
          <Scroll testID="desktop-work-status-scroll" style={{ width: '100%', minWidth: 0, maxHeight: 520 }}>
            <View style={{ width: '100%', minWidth: 0, gap: 2 }}>
              <If when={!!projectLabel()}>
                <View
                  style={rowStyle()}
                  tooltip={`${t('chat.workStatus.section.project')}: ${project()?.path ?? props.target.directory}`}
                >
                  <Icon name="folder" size={14} color={p().mutedForeground} />
                  <Text style={labelStyle()}>{projectLabel() ?? ''}</Text>
                </View>
              </If>

              <If when={gitFailed()}>
                <Button
                  testID="desktop-work-status-git-retry"
                  accessibilityLabel={`${t('gitView.toast.refreshRepositoryFailed')} · ${t('chat.questionDelegate.retry')}`}
                  tooltip={t('chat.questionDelegate.retry')}
                  style={{ ...rowStyle(), ...DESKTOP_BTN_TRANSITION }}
                  hoverStyle={{ backgroundColor: hoverBg() }}
                  disabled={gitLoading()}
                  onPress={retryGit}
                >
                  <Icon name="git-branch" size={14} color={p().mutedForeground} />
                  <Text style={labelStyle()}>{t('gitView.toast.refreshRepositoryFailed')}</Text>
                </Button>
              </If>
              <If when={!!gitInfo().branch}>
                <View
                  style={rowStyle()}
                  tooltip={`${t('gitView.branch.currentBranchTooltip')}: ${gitInfo().branch ?? ''}`}
                  onMouseEnter={() => setUi('hoveredRowKey', 'branch')}
                  onMouseLeave={() => {
                    if (untracked(ui.hoveredRowKey) === 'branch') setUi('hoveredRowKey', null);
                  }}
                >
                  <Icon name="git-branch" size={14} color={p().mutedForeground} />
                  <Text style={labelStyle()}>{gitInfo().branch ?? ''}</Text>
                  <CopyIconButton
                    copyKey="branch"
                    value={() => gitInfo().branch ?? ''}
                    label={t('chat.workStatus.action.copyBranch')}
                  />
                </View>
              </If>

              <If when={!!secondaryWorktree()}>
                <View
                  style={rowStyle()}
                  tooltip={`${t('sessions.sidebar.sessionDialogs.worktree.label')}: ${secondaryWorktree()?.path ?? ''}`}
                  onMouseEnter={() => setUi('hoveredRowKey', 'worktree')}
                  onMouseLeave={() => {
                    if (untracked(ui.hoveredRowKey) === 'worktree') setUi('hoveredRowKey', null);
                  }}
                >
                  <Icon name="node-tree" size={14} color={p().mutedForeground} />
                  <Text style={labelStyle()}>{secondaryWorktree()?.name ?? ''}</Text>
                  <CopyIconButton
                    copyKey="worktree"
                    value={() => secondaryWorktree()?.path ?? ''}
                    label={t('agentManager.detail.actions.copyWorktreePath')}
                  />
                </View>
              </If>

              <If when={gitInfo().changed > 0}>
                <Button
                  testID="desktop-work-status-changes"
                  accessibilityLabel={t('chat.workStatus.action.openGit')}
                  style={{ ...rowStyle(), ...DESKTOP_BTN_TRANSITION }}
                  hoverStyle={{ backgroundColor: hoverBg() }}
                  onPress={() => {
                    closeOverlay();
                    desktopOpenRightSidebar('git', { toggle: false });
                  }}
                >
                  <Icon name="changes" size={14} color={p().mutedForeground} />
                  <Text style={labelStyle()}>{t('chat.workStatus.compact.changes')}</Text>
                  <If
                    when={gitInfo().additions > 0 || gitInfo().deletions > 0}
                    else={() => (
                      <Text
                        style={{
                          fontSize: 12,
                          color: p().mutedForeground,
                          flexShrink: 0,
                          fontVariant: ['tabular-nums'],
                          numberOfLines: 1,
                        }}
                      >
                        {String(gitInfo().changed)}
                      </Text>
                    )}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      <Text
                        style={{
                          fontSize: 12,
                          color: p().success,
                          fontVariant: ['tabular-nums'],
                          numberOfLines: 1,
                        }}
                      >
                        {`+${gitInfo().additions}`}
                      </Text>
                      <Text
                        style={{
                          fontSize: 12,
                          color: p().error,
                          fontVariant: ['tabular-nums'],
                          numberOfLines: 1,
                        }}
                      >
                        {`−${gitInfo().deletions}`}
                      </Text>
                    </View>
                  </If>
                </Button>
              </If>

              <If when={canResumeBtw()}>
                <Button
                  testID="desktop-work-status-resume-btw"
                  accessibilityLabel={`${t('chat.btw.title')} · ${t('chat.btw.resume')}`}
                  style={{ ...rowStyle(), ...DESKTOP_BTN_TRANSITION }}
                  hoverStyle={{ backgroundColor: hoverBg() }}
                  onMouseEnter={() => setUi('hoveredRowKey', 'btw')}
                  onMouseLeave={() => {
                    if (untracked(ui.hoveredRowKey) === 'btw') setUi('hoveredRowKey', null);
                  }}
                  onPress={() => {
                    closeOverlay();
                    runInWindow(() => desktopOpenBtw({ target: props.target }));
                  }}
                >
                  <Icon name="chat-thread" size={14} color={p().mutedForeground} />
                  <Text style={labelStyle()}>{t('chat.btw.title')}</Text>
                  <If when={ui.hoveredRowKey() === 'btw'}>
                    <View testID="desktop-work-status-btw-arrow" style={{ pointerEvents: 'none' }}>
                      <Icon name="arrow-right-s" size={14} color={p().mutedForeground} />
                    </View>
                  </If>
                </Button>
              </If>

              <If when={!props.target.remote && !!props.target.directory && !desktopState.bottomTerminalExpanded()}>
                <DesktopGuiWorkStatus
                  sessionId={props.target.id}
                  directory={props.target.directory}
                  input={guiInput}
                  visible={visible}
                  revalidateToken={ui.guiRevalidateToken}
                />
              </If>

              <If when={todoSummary().total > 0}>
                <View
                  testID="desktop-work-status-todos"
                  accessibilityLabel={t('chat.workStatus.todos.title')}
                  style={{ width: '100%', minWidth: 0, marginTop: 6, gap: 2 }}
                >
                  <Button
                    testID="desktop-work-status-todos-toggle"
                    accessibilityLabel={t('chat.workStatus.todos.title')}
                    accessibilityState={{ expanded: ui.todosExpanded() }}
                    style={{ ...rowStyle(), ...DESKTOP_BTN_TRANSITION }}
                    hoverStyle={{ backgroundColor: hoverBg() }}
                    onPress={() => setUi('todosExpanded', prev => !prev)}
                  >
                    <If
                      when={todoSummary().allDone}
                      else={() => (
                        <NativeTaskProgress
                          completed={todoSummary().completed}
                          total={todoSummary().total}
                          spinning={todoSummary().spinning}
                          active={visible()}
                          size={14}
                          color={p().foreground}
                        />
                      )}
                    >
                      <NativeTaskCompleteMark
                        size={14}
                        color={p().success}
                        foregroundColor={p().successForeground}
                      />
                    </If>
                    <Text style={{ ...labelStyle(), color: p().foreground }}>
                      {t('chat.workStatus.todos.title')}
                    </Text>
                    <Text
                      style={{
                        fontSize: 12,
                        color: p().mutedForeground,
                        flexShrink: 0,
                        fontVariant: ['tabular-nums'],
                        numberOfLines: 1,
                      }}
                    >
                      {`${todoSummary().completed}/${todoSummary().total}`}
                    </Text>
                  </Button>
                  <If when={ui.todosExpanded()}>
                    <View
                      testID="desktop-work-status-todos-list"
                      style={{ width: '100%', minWidth: 0, paddingTop: 2, gap: 2 }}
                    >
                      <Each of={todoRows()} key={row => row.key}>
                        {row => {
                          const status = () => row().status;
                          const done = () => status() === 'completed' || status() === 'cancelled';
                          return (
                            <View
                              testID={`desktop-work-status-todo-${row().key}`}
                              tooltip={row().todo.content}
                              style={{
                                width: '100%',
                                minWidth: 0,
                                flexDirection: 'row',
                                alignItems: 'flex-start',
                                gap: 8,
                                paddingVertical: 3,
                                paddingHorizontal: 8,
                                overflow: 'hidden',
                              }}
                            >
                              <View
                                style={{
                                  width: 14,
                                  height: 18,
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  flexShrink: 0,
                                }}
                              >
                                <NativeTaskGlyph
                                  status={status()}
                                  size={14}
                                  animate={false}
                                  color={status() === 'in_progress' ? p().foreground : p().mutedForeground}
                                />
                              </View>
                              <If
                                when={status() === 'in_progress'}
                                else={() => (
                                  <Text
                                    style={{
                                      flex: 1,
                                      minWidth: 0,
                                      fontSize: 12,
                                      lineHeight: 18,
                                      color: p().mutedForeground,
                                      textDecorationLine: done() ? 'line-through' : 'none',
                                      opacity: done() ? 0.6 : 1,
                                    }}
                                  >
                                    {row().todo.content}
                                  </Text>
                                )}
                              >
                                <NativeShimmerText
                                  active={visible()}
                                  text={row().todo.content}
                                  shimmerBaseColor={p().mutedForeground}
                                  highlightColor={p().foreground}
                                  style={{
                                    flex: 1,
                                    minWidth: 0,
                                    fontSize: 12,
                                    lineHeight: 18,
                                    color: p().foreground,
                                  }}
                                />
                              </If>
                            </View>
                          );
                        }}
                      </Each>
                    </View>
                  </If>
                </View>
              </If>

              <If when={totalBackgroundCount() > 0}>
                <View style={{ width: '100%', minWidth: 0, marginTop: 4, gap: 2 }}>
                  <Button
                    testID="desktop-work-status-background-toggle"
                    style={{ ...rowStyle(), ...DESKTOP_BTN_TRANSITION }}
                    hoverStyle={{ backgroundColor: hoverBg() }}
                    onPress={() => setUi('subagentsExpanded', prev => !prev)}
                  >
                    <If
                      when={visibleFaces().length > 0}
                      else={() => <Icon name="terminal" size={14} color={p().mutedForeground} />}
                    >
                      <NativeAgentAvatarStack
                        testID="desktop-work-status-subagent-stack"
                        items={visibleFaces()}
                        size={DESKTOP_WORK_STATUS_AVATAR_SIZE}
                        radius={DESKTOP_WORK_STATUS_AVATAR_RADIUS}
                        ringWidth={2}
                        overlap={-7}
                        ringColor={avatarRingColor()}
                        itemTestID={(_, idx) => `desktop-work-status-subagent-face-${idx}`}
                      />
                    </If>
                    <Text style={labelStyle()}>
                      {totalWorkingCount() > 0
                        ? t('chat.workStatus.subagent.workingCount', { count: totalWorkingCount() })
                        : t('chat.workStatus.subagent.doneCount', { count: doneSubagents().length })}
                    </Text>
                    <Icon
                      name={ui.subagentsExpanded() ? 'arrow-down-s' : 'arrow-right-s'}
                      size={14}
                      color={p().mutedForeground}
                    />
                  </Button>
                  <If when={ui.subagentsExpanded()}>
                    <View style={{ width: '100%', minWidth: 0, paddingLeft: 6, gap: 2 }}>
                      <Each of={backgroundShells()} key={s => `shell:${s.id}`}>
                        {shell => (
                          <Button
                            testID={`desktop-work-status-shell-${shell().id}`}
                            tooltip={shell().command || ui.shellCommands()[shell().id] || t('chat.workStatus.shell.untitled')}
                            style={subRowStyle()}
                            hoverStyle={{ backgroundColor: hoverBg() }}
                            onPress={() => {
                              const cur = shell();
                              closeOverlay();
                              desktopOpenShellLogTab({
                                remote: props.target.remote,
                                id: cur.id,
                                directory: cur.directory,
                                command: cur.command || ui.shellCommands()[cur.id] || '',
                              });
                            }}
                          >
                            <View
                              style={{
                                width: 12,
                                height: 12,
                                borderRadius: 6,
                                backgroundColor: desktopColorWithAlpha(p().success, 0.2),
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                              }}
                            >
                              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p().success }} />
                            </View>
                            <Text
                              style={{
                                flex: 1,
                                minWidth: 0,
                                fontSize: 12,
                                fontFamily: 'monospace',
                                color: p().foreground,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {shell().command || ui.shellCommands()[shell().id] || t('chat.workStatus.shell.untitled')}
                            </Text>
                            <Icon name="eye" size={12} color={p().mutedForeground} />
                          </Button>
                        )}
                      </Each>
                      <Each of={subagents()} key={a => a.key}>
                        {agent => (
                          <Button
                            tooltip={agent().label || agent().sessionID || t('chat.workStatus.subagent.untitled')}
                            style={subRowStyle()}
                            hoverStyle={{ backgroundColor: hoverBg() }}
                            onPress={() => {
                              const sid = agent().sessionID;
                              if (!sid) return;
                              closeOverlay();
                              const child = childByID().get(sid);
                              props.onOpenChat({
                                kind: 'session',
                                id: sid,
                                title: agent().label || child?.title || sid,
                                directory: child?.directory || props.target.directory,
                              });
                            }}
                          >
                            <NativeAgentAvatar
                              name={agent().seed}
                              size={DESKTOP_WORK_STATUS_AVATAR_SIZE}
                              radius={DESKTOP_WORK_STATUS_AVATAR_RADIUS}
                            />
                            <Text
                              style={{
                                flex: 1,
                                minWidth: 0,
                                fontSize: 12,
                                color: agent().phase === 'working' ? p().foreground : p().mutedForeground,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {agent().label || agent().sessionID || t('chat.workStatus.subagent.untitled')}
                            </Text>
                          </Button>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              </If>
            </View>
          </Scroll>
        </View>
      </>
    </If>
  );
}
