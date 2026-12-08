import { cleanup, computed, createMotion, effect, platform, reduceMotion, Scroll, signal, Text, untracked, View, type InputRef } from 'nsh';
import { Button, Input, Popover } from 'nsh/base';
import { isPrimaryMode } from '../ui/src/components/chat/mobileControlsUtils';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { createProjectIdFromPath } from '../ui/src/lib/projectId';
import { isWorkspaceId } from '../ui/src/lib/workspacePaths';
import {
  DEFAULT_BRANCH_RENDER_LIMIT,
  rankBranchesForQuery,
  type BranchRecencySource,
} from '../ui/src/lib/worktrees/branchSearch';
import { sanitizeBranchNameInput, slugifyWorktreeName } from '../ui/src/lib/worktrees/worktreeNames';
import { localAttachmentURI } from './attachments';
import { planGoalSubmission } from './chat-goal-model';
import { NativeAgentAvatar, NativeModelLogo } from './chat-identity';
import { compactVariantLabel, variantLabel } from './chat-models-helpers';
import { createLazyComponent } from './lazy-component';

const LazyChatModels = createLazyComponent<
  Parameters<typeof import('./chat-models').ChatModels>[0]
>(() => import('./chat-models').then(m => m.ChatModels));
import { Icon } from './Icon';
import { t } from './i18n';
import {
  createActive,
  createQuery,
  createScopeLane,
  createStore,
  createTimeout,
  type ScopeLaneRequest,
} from './kit';
import { list, nameOf, projectsFrom, record, text, unwrap, type Attachment, type Project, type Row } from './model';
import type { NativeNewSessionSelection } from './new-session';
import {
  agentDraftSelection,
  BUILTIN_STARTERS,
  DEFAULT_GLOBAL_STARTERS,
  getBuiltInStarter,
  globalStarterRefs,
  normalizeStarterLabel,
  projectDraftAgent,
  resolveStarters,
  starterKey,
  type DraftStarterRef,
} from './new-session-ui-helpers';
import { NativeProjectIcon } from './projects-icon';
import { requestWorktree } from './projects-worktree-form';
import { native, query, sessionPath } from './runtime';
import { app, createSession, refresh, run, sessionIndexCheckouts } from './state';
import {
  primaryWorktreeRootFrom,
  resolveDesktopDraftTarget,
} from './desktop-draft-target';
import {
  cacheDesktopCatalog,
  cachedCatalogFor,
  cachedCatalogProvidersFor,
  extractProviderRows,
  nextThinkingVariant,
  parseOpencodeConfig,
  resolveModelDisplayName,
  resolveNewSessionDefaultSelection,
  type DesktopCatalogModel,
} from './desktop-model-catalog';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DESKTOP_SEND_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopSpinner,
  DesktopToastHost,
  desktopSendButtonHoverStyle,
  desktopSpringTransition,
  desktopStarterHoverStyle,
} from './desktop-motion';
import { DesktopKbd, DesktopLeaderKeyHint, subscribeDesktopShortcutCommand } from './desktop-shortcuts';
import {
  desktopCurrentDirectory,
  desktopHasOpenModal,
  desktopOpenSession,
  desktopSetLastDraftTarget,
  desktopState,
} from './desktop-state';
import {
  DESKTOP_GEOMETRY,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import {
  createDesktopDictation,
  DesktopDictationButton,
  desktopDictationAvailable,
  desktopVoiceInputPlaceholder,
} from './desktop-voice';

type StarterPickerSection = 'built-in' | 'command' | 'skill';

type StarterPickerEntry = {
  ref: DraftStarterRef;
  key: string;
  label: string;
  icon: typeof BUILTIN_STARTERS[number]['icon'] | 'terminal-box' | 'book-open';
  section: StarterPickerSection;
};

type BranchWorktreeEntry = {
  path: string;
  branch: string;
  name: string;
};

const STARTER_PICKER_SECTIONS: ReadonlyArray<{
  key: StarterPickerSection;
  headingKey:
    | 'chat.draftStarters.sectionBuiltIn'
    | 'chat.draftStarters.sectionCommands'
    | 'chat.draftStarters.sectionSkills';
}> = [
  { key: 'built-in', headingKey: 'chat.draftStarters.sectionBuiltIn' },
  { key: 'command', headingKey: 'chat.draftStarters.sectionCommands' },
  { key: 'skill', headingKey: 'chat.draftStarters.sectionSkills' },
];

const desktopConnectionScopeKey = () => {
  const conn = app.connection();
  return conn ? `${conn.id}:${conn.url}:${conn.authorizationID ?? ''}` : '';
};

const extractCommandRows = (raw: unknown): Row[] => {
  const unwrapped = unwrap(raw);
  if (Array.isArray(unwrapped)) return list(unwrapped);
  const commands = record(raw).commands;
  return Array.isArray(commands) ? list(commands) : [];
};

const extractSkillRows = (raw: unknown): Row[] | null => {
  const skillObj = record(raw);
  const rawSkills = Array.isArray(skillObj.skills) ? skillObj.skills : unwrap(raw);
  return Array.isArray(rawSkills) ? list(rawSkills) : null;
};

const popoverPopupStyle = (opts: {
  radius: number;
  width: number;
  maxWidth?: `${number}%`;
  maxHeight?: number;
  height?: number;
  origin: 'top left' | 'bottom right';
}) => ({
  ...desktopGlassPopoverStyle(opts.radius),
  width: opts.width,
  maxWidth: opts.maxWidth ?? ('92%' as const),
  ...(opts.height !== undefined ? { height: opts.height } : {}),
  ...(opts.maxHeight !== undefined ? { maxHeight: opts.maxHeight } : {}),
  overflow: 'hidden' as const,
  flexDirection: 'column' as const,
  transformOrigin: opts.origin,
  transitionProperty: 'opacity, transform',
  transitionDuration: '150ms' as const,
  transitionTimingFunction: 'ease-out' as const,
});

function PopoverSearchBar(props: {
  testID: string;
  value: () => string;
  placeholder: string;
  captureKeys?: string[];
  onChange: (value: string) => void;
  onKeyDown?: Parameters<typeof Input>[0]['onKeyDown'];
}) {
  const p = () => desktopPalette();
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 8,
        height: 30,
        borderRadius: 8,
        backgroundColor: desktopGlassInsetFill(),
      }}
    >
      <Icon name="search" size={13} color={p().mutedForeground} />
      <Input
        testID={props.testID}
        autoFocus
        value={props.value()}
        captureKeys={props.captureKeys}
        onChange={e => props.onChange(e.value)}
        onKeyDown={props.onKeyDown}
        placeholder={props.placeholder}
        style={{
          flex: 1,
          fontSize: 12.5,
          color: p().foreground,
          padding: 0,
          borderWidth: 0,
          backgroundColor: 'transparent',
        }}
      />
    </View>
  );
}

function InlineGitCreateRow(props: {
  testID: string;
  value: () => string;
  placeholder: string;
  busy: () => boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const p = () => desktopPalette();
  const empty = () => !sanitizeBranchNameInput(props.value()).trim();
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 8,
        height: 30,
        borderRadius: 8,
        backgroundColor: desktopGlassInsetFill(),
      }}
    >
      <Input
        testID={props.testID}
        autoFocus
        disabled={props.busy()}
        value={props.value()}
        onChange={e => props.onChange(e.value)}
        onSubmit={props.onSubmit}
        captureKeys={['escape']}
        onKeyDown={e => {
          if (e.key === 'Escape') props.onCancel();
        }}
        placeholder={props.placeholder}
        style={{
          flex: 1,
          fontSize: 12,
          color: p().foreground,
          padding: 0,
          borderWidth: 0,
          backgroundColor: 'transparent',
        }}
      />
      <Button
        disabled={props.busy() || empty()}
        style={{
          width: 22,
          height: 22,
          borderRadius: 6,
          alignItems: 'center',
          justifyContent: 'center',
          opacity: empty() ? 0.45 : 1,
        }}
        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
        onPress={props.onSubmit}
      >
        <If when={props.busy()} else={<Icon name="add" size={13} color={p().foreground} />}>
          <DesktopSpinner size={12} color={p().foreground} />
        </If>
      </Button>
      <Button
        disabled={props.busy()}
        style={{ width: 22, height: 22, borderRadius: 6, alignItems: 'center', justifyContent: 'center' }}
        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
        onPress={props.onCancel}
      >
        <Icon name="close" size={13} color={p().mutedForeground} />
      </Button>
    </View>
  );
}

function PopoverFooterHints(props: {
  extraToken?: string;
  extraLabel?: () => string;
  showExtra?: () => boolean;
}) {
  const p = () => desktopPalette();
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 10,
        paddingVertical: 7,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
          <DesktopKbd token="↑" variant="hint" />
          <DesktopKbd token="↓" variant="hint" />
        </View>
        <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
          {t('directoryExplorerDialog.footer.navigate')}
        </Text>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
        <DesktopKbd token="↵" variant="hint" />
        <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
          {t('directoryExplorerDialog.footer.select')}
        </Text>
      </View>
      <If when={!!props.extraToken && (!props.showExtra || props.showExtra())}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          <DesktopKbd token={props.extraToken!} variant="hint" />
          <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
            {props.extraLabel?.() ?? ''}
          </Text>
        </View>
      </If>
    </View>
  );
}

const GlassDivider = () => (
  <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor() }} />
);

function PopoverSectionLabel(props: { label: string; topPadding?: number; fontSize?: number }) {
  const p = () => desktopPalette();
  return (
    <Text
      style={{
        fontSize: props.fontSize ?? 10.5,
        fontWeight: '600',
        color: p().mutedForeground,
        paddingHorizontal: 8,
        paddingTop: props.topPadding ?? 6,
        paddingBottom: 2,
      }}
    >
      {props.label}
    </Text>
  );
}

const popoverRowStyle = (backgroundColor: string, between = false) => ({
  paddingHorizontal: 8,
  paddingVertical: 6,
  borderRadius: 8,
  borderWidth: 0,
  flexDirection: 'row' as const,
  alignItems: 'center' as const,
  ...(between ? { justifyContent: 'space-between' as const } : {}),
  gap: 8,
  backgroundColor,
  ...DESKTOP_BTN_TRANSITION,
});

const draftChipTriggerStyle = (open: boolean) => ({
  height: 24,
  paddingHorizontal: 6,
  borderRadius: 8,
  borderWidth: 0,
  flexDirection: 'row' as const,
  alignItems: 'center' as const,
  gap: 6,
  backgroundColor: open ? desktopPalette().hover : 'transparent',
  ...DESKTOP_BTN_TRANSITION,
});

const draftChipTextColor = (emphasized: boolean) => {
  const p = desktopPalette();
  if (emphasized) return p.foreground;
  return p.dark ? 'rgba(222, 222, 222, 0.80)' : 'rgba(33, 33, 33, 0.80)';
};

function BranchFollowupOption(props: {
  testID: string;
  icon: Parameters<typeof Icon>[0]['name'];
  title: string;
  description: string;
  disabled: () => boolean;
  onPress: () => void;
}) {
  const p = () => desktopPalette();
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled()}
      style={{
        width: '100%',
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        backgroundColor: 'transparent',
        ...DESKTOP_BTN_TRANSITION,
      }}
      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
      onPress={props.onPress}
    >
      <Icon name={props.icon} size={14} color={p().foreground} />
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
          {props.title}
        </Text>
        <Text style={{ fontSize: 11, color: p().mutedForeground }}>
          {props.description}
        </Text>
      </View>
    </Button>
  );
}

export function DesktopNewSessionWelcome() {
  return (
    <Each of={[desktopConnectionScopeKey()]} key={k => k}>
      {() => <DesktopNewSessionWelcomeBody />}
    </Each>
  );
}

function DesktopNewSessionWelcomeBody() {
  const p = () => desktopPalette();
  const asrSupported = () => desktopDictationAvailable();
  const lane = createScopeLane({ requireLifecycleActive: false });
  const alive = createActive(undefined, false);
  const actionToastTimer = createTimeout();
  const pickerOpenTimer = createTimeout();
  const draftFocusTimer = createTimeout();

  const [draft, setDraft] = createStore({
    text: '',
    submitting: false,
    attachments: [] as Attachment[],
    selection: {} as NativeNewSessionSelection,
    userManuallyPickedModel: false,
    userManuallyPickedAgent: false,
    actionToast: null as { title: string; kind?: 'error' | 'info' | 'success' } | null,
  });

  const [pickers, setPickers] = createStore({
    open: null as 'model' | 'agent' | null,
    projectOpen: false,
    projectSearch: '',
    projectActiveIndex: 0,
    projectHovered: false,
    branchOpen: false,
    branchSearch: '',
    branchActiveIndex: 0,
    branchHovered: false,
    starterOpen: false,
    starterSearch: '',
  });

  const [git, setGit] = createStore({
    currentBranch: '',
    branches: [] as string[],
    recency: {} as Record<string, BranchRecencySource>,
    worktrees: [] as BranchWorktreeEntry[],
    loading: false,
    isGitRepo: null as boolean | null,
    checkingOut: false,
    pendingBranch: null as string | null,
    creatingBranch: false,
    newBranchName: '',
    creatingWorktree: false,
    newWorktreeName: '',
    discoveredWorktreeRoot: null as { scopeKey: string; directory: string; root: string } | null,
  });

  const [catalog, setCatalog] = createStore({
    models: [] as DesktopCatalogModel[],
    providers: [] as Row[],
    agents: [] as Row[],
    primaryAgents: ['build', 'plan'] as string[],
    starterRefs: [...DEFAULT_GLOBAL_STARTERS] as DraftStarterRef[],
    starterCommands: [] as Row[],
    starterSkills: [] as Row[],
    savingStarters: false,
  });

  let draftInputRef: InputRef | null = null;
  let agentPickerFocusSearch: (() => void) | null = null;
  let modelPickerFocusSearch: (() => void) | null = null;
  let hydrateSerial = 0;
  let branchHydrateSerial = 0;
  let restoreDraftFocusAfterPicker = false;
  let lastHydratedDir = '';
  let lastHydratedBranchScope = '';

  function showActionToast(title: string, kind: 'info' | 'success' | 'error' = 'info') {
    setDraft('actionToast', { title, kind });
    actionToastTimer.schedule(() => {
      if (alive()) setDraft('actionToast', null);
    }, 2400);
  }

  const dictation = createDesktopDictation({
    getText: () => draft.text(),
    setText: next => setDraft('text', next),
    disabled: () => draft.submitting(),
    onError: msg => showActionToast(msg, 'error'),
  });

  // Consume initialPrompt handoff from Setup Tour Ready starter suggestions
  effect(() => {
    const incoming = desktopState.draftInitialPrompt();
    if (!incoming) return;
    untracked(() => {
      setDraft('text', incoming);
      desktopState.draftInitialPrompt.set('');
    });
  });

  cleanup(() => {
    hydrateSerial++;
    branchHydrateSerial++;
    dictation.cancel();
  });

  const hostScope = computed(() => {
    const conn = app.connection();
    return conn ? `${conn.id}:${conn.authorizationID ?? ''}` : '';
  });

  const sourceSession = computed(() => {
    const sid = desktopState.draftSourceSessionId();
    if (!sid) return null;
    return app.sessions().find(item => item.id === sid) ?? null;
  });

  const knownWorktreeRoot = computed(() => {
    const disc = git.discoveredWorktreeRoot();
    const draftDir = normalizePath(desktopState.draftDirectory());
    if (!disc || disc.scopeKey !== hostScope()) return '';
    if (draftDir && disc.directory === draftDir) return disc.root;
    return '';
  });

  // Resolve OpenCode `/api/project` canonical roots when an active worktree session
  // cannot be matched to a registered project by path or metadata alone.
  const baseDraftTarget = computed(() =>
    resolveDesktopDraftTarget({
      projects: app.projects(),
      explicitProject: desktopState.draftProject(),
      draftDirectory: desktopState.draftDirectory(),
      draftDirectoryExplicit: desktopState.draftDirectoryExplicit(),
      sourceSession: sourceSession(),
      sessions: app.sessions(),
      knownWorktreeRoot: knownWorktreeRoot(),
      activeProjectId: desktopState.activeProjectId(),
      serverActiveProjectId: app.activeProjectId(),
      lastDraftTarget: desktopState.lastDraftTarget(),
    }),
  );

  const canonicalRootsQuery = createQuery<Array<[string, string]>>({
    lane,
    key: () => {
      const target = baseDraftTarget();
      const source = sourceSession();
      const needsCanonical =
        target.isUnregisteredDirectory ||
        (Boolean(source?.projectID) && !target.project);
      return needsCanonical ? ['desktop-new-session-canonical-roots'] : null;
    },
    staleTime: 60_000,
    initialData: [],
    keepPreviousData: true,
    queryFn: async ({ request }) => {
      const rows = unwrap(await request('/api/project'));
      if (!Array.isArray(rows)) return [];
      const entries: Array<[string, string]> = [];
      for (const item of list(rows)) {
        const id = text(item.id).trim();
        const canonical = normalizePath(text(item.canonical).trim());
        if (id && canonical) entries.push([id, canonical]);
      }
      return entries;
    },
  });

  const canonicalRoots = computed<ReadonlyMap<string, string>>(
    () => new Map(canonicalRootsQuery.data() ?? []),
  );

  const draftTarget = computed(() =>
    resolveDesktopDraftTarget({
      projects: app.projects(),
      explicitProject: desktopState.draftProject(),
      draftDirectory: desktopState.draftDirectory(),
      draftDirectoryExplicit: desktopState.draftDirectoryExplicit(),
      sourceSession: sourceSession(),
      sessions: app.sessions(),
      knownWorktreeRoot: knownWorktreeRoot(),
      canonicalRoots: canonicalRoots(),
      activeProjectId: desktopState.activeProjectId(),
      serverActiveProjectId: app.activeProjectId(),
      lastDraftTarget: desktopState.lastDraftTarget(),
    }),
  );

  const selectedProject = computed<Project | null>(() => draftTarget().project);

  const directory = computed(() => {
    return draftTarget().directory || desktopCurrentDirectory(app.projects());
  });

  const projectRootDirectory = computed(() => draftTarget().projectRootDirectory || directory());

  const draftProjectLabel = computed(() => draftTarget().displayLabel);
  const hasDraftTarget = computed(() => Boolean(selectedProject() || directory()));

  const checkoutBranchHint = computed(() => {
    const normDir = normalizePath(directory());
    if (!normDir) return '';
    return sessionIndexCheckouts().get(normDir)?.branch?.trim() ?? '';
  });

  const displayBranch = computed(() => git.currentBranch() || checkoutBranchHint());

  // Sync activeProjectId and persist last draft target (matches Electron openNewSessionDraft)
  effect(() => {
    const scopeKey = hostScope();
    const target = draftTarget();
    if (!scopeKey) return;
    untracked(() => {
      if (target.project && desktopState.activeProjectId() !== target.project.id) {
        desktopState.activeProjectId.set(target.project.id);
      }
      if (target.project || target.directory) {
        desktopSetLastDraftTarget({
          projectId: target.project?.id ?? null,
          directory: target.directory || null,
        });
      }
    });
  });

  function hydrateGitBranches(
    dir: string,
    scopeKey: string,
    rootDir = projectRootDirectory(),
    force = false,
  ) {
    const normDir = normalizePath(dir) ?? '';
    const listDir = rootDir || dir;
    const currentLane = untracked(lane.lane);
    if (!dir || !scopeKey || !currentLane?.current()) {
      branchHydrateSerial++;
      lastHydratedDir = '';
      lastHydratedBranchScope = '';
      setGit({
        currentBranch: '',
        branches: [],
        recency: {},
        worktrees: [],
        loading: false,
        isGitRepo: null,
      });
      return;
    }
    // Skip redundant re-fetch when discovering the primary worktree root of the
    // exact directory we just hydrated (git branches & worktrees are repo-wide).
    const discovered = untracked(git.discoveredWorktreeRoot);
    if (
      !force &&
      lastHydratedBranchScope === scopeKey &&
      lastHydratedDir === normDir &&
      discovered &&
      discovered.scopeKey === scopeKey &&
      discovered.directory === normDir &&
      discovered.root === (normalizePath(listDir) ?? '')
    ) {
      return;
    }
    const serial = ++branchHydrateSerial;
    if (lastHydratedDir !== normDir || lastHydratedBranchScope !== scopeKey) {
      setGit({ currentBranch: '', isGitRepo: null });
    }
    lastHydratedDir = normDir;
    lastHydratedBranchScope = scopeKey;
    setGit('loading', true);
    const req = currentLane.request;
    const sameDir = normalizePath(listDir) === normalizePath(dir);
    void Promise.allSettled([
      req(`/api/git/branches?${query(listDir)}`),
      sameDir ? Promise.resolve(null) : req(`/api/git/branches?${query(dir)}`),
      req(`/api/git/worktrees?${query(listDir)}`),
    ]).then(([listBranchRes, selectedBranchRes, worktreeRes]) => {
      if (!alive() || serial !== branchHydrateSerial || !currentLane.current()) return;
      const primaryBranchRes =
        listBranchRes.status === 'fulfilled'
          ? listBranchRes.value
          : !sameDir && selectedBranchRes.status === 'fulfilled' && selectedBranchRes.value
            ? selectedBranchRes.value
            : null;
      let nextPatch: Partial<ReturnType<typeof setGit.peek>>;
      if (primaryBranchRes) {
        const data = record(primaryBranchRes);
        const all = Array.isArray(data.all)
          ? [
              ...new Set(
                data.all.filter(
                  (value): value is string =>
                    typeof value === 'string' &&
                    value.length > 0 &&
                    !value.startsWith('-') &&
                    !/^remotes\/.+\/HEAD$/.test(value),
                ),
              ),
            ]
          : [];
        const recency: Record<string, BranchRecencySource> = {};
        const branchMeta = record(data.branches);
        for (const [name, details] of Object.entries(branchMeta)) {
          const ts = record(details).lastUsedAt;
          if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
            recency[name] = { lastUsedAt: ts };
          }
        }
        const selectedData = sameDir
          ? data
          : selectedBranchRes.status === 'fulfilled' && selectedBranchRes.value
            ? record(selectedBranchRes.value)
            : null;
        nextPatch = {
          loading: false,
          currentBranch:
            selectedData && typeof selectedData.current === 'string'
              ? selectedData.current.trim()
              : '',
          branches: all,
          recency,
          isGitRepo: true,
        };
      } else {
        nextPatch = {
          loading: false,
          currentBranch: '',
          branches: [],
          recency: {},
          isGitRepo: false,
        };
      }
      if (worktreeRes.status === 'fulfilled' && Array.isArray(worktreeRes.value)) {
        const entries = list(worktreeRes.value)
          .map(item => ({
            path: text(item.path),
            branch: text(item.branch).trim(),
            name: text(item.name),
          }))
          .filter(item => !!item.path);
        nextPatch.worktrees = entries;
        const primaryRoot = primaryWorktreeRootFrom(entries, dir);
        if (primaryRoot && normDir && primaryRoot !== normDir) {
          const prevDisc = untracked(git.discoveredWorktreeRoot);
          if (
            !prevDisc ||
            prevDisc.scopeKey !== scopeKey ||
            prevDisc.directory !== normDir ||
            prevDisc.root !== primaryRoot
          ) {
            nextPatch.discoveredWorktreeRoot = { scopeKey, directory: normDir, root: primaryRoot };
          }
        }
      } else {
        nextPatch.worktrees = [];
      }
      setGit(nextPatch);
    });
  }

  effect(() => {
    const dir = directory();
    const rootDir = projectRootDirectory();
    const scopeKey = hostScope();
    lane.lane();
    untracked(() => hydrateGitBranches(dir, scopeKey, rootDir));
  });

  // Hydrate model display names, primary agents, /api/config, starters, commands, skills, and Electron-aligned default model/agent
  effect(() => {
    const dir = directory();
    const project = selectedProject();
    const scopeKey = hostScope();
    const currentLane = lane.lane();
    if (!scopeKey || !currentLane?.current()) return;
    const serial = ++hydrateSerial;
    const capturedScope = scopeKey;
    untracked(() => {
      const cachedModels = cachedCatalogFor(capturedScope, dir);
      const cachedProviders = cachedCatalogProvidersFor(capturedScope, dir);
      if ((cachedModels && cachedModels.length > 0) || (cachedProviders && cachedProviders.length > 0)) {
        setCatalog({
          ...(cachedModels && cachedModels.length > 0 ? { models: cachedModels } : {}),
          ...(cachedProviders && cachedProviders.length > 0 ? { providers: cachedProviders } : {}),
        });
      }

      const req = currentLane.request;
      void Promise.allSettled([
        req(`/api/config/catalog/providers${dir ? `?${query(dir)}` : ''}`),
        req('/api/config/settings'),
        req(`/api/agent${dir ? `?${query(dir)}` : ''}`),
        req(`/api/config${dir ? `?${query(dir)}` : ''}`),
        req(`/api/command${dir ? `?${query(dir)}` : ''}`),
        req(`/api/config/skills?summary=true${dir ? `&${query(dir)}` : ''}`),
      ]).then(([catalogRes, settingsRes, agentsRes, configRes, commandsRes, skillsRes]) => {
        if (!alive() || serial !== hydrateSerial || !currentLane.current()) return;

        const catalogPatch: Partial<ReturnType<typeof setCatalog.peek>> = {};
        let rawProviders = catalog.providers();
        if (catalogRes.status === 'fulfilled') {
          const extracted = extractProviderRows(catalogRes.value);
          if (extracted.length > 0) {
            rawProviders = extracted;
            catalogPatch.providers = extracted;
          }
          const parsedCatalog = cacheDesktopCatalog(capturedScope, dir, extracted);
          if (parsedCatalog.length > 0) {
            catalogPatch.models = parsedCatalog;
          }
        }

        let effectiveAgents = catalog.agents();
        if (agentsRes.status === 'fulfilled') {
          const rawAgents = unwrap(agentsRes.value);
          if (Array.isArray(rawAgents)) {
            const filtered = list(rawAgents)
              .filter(
                agent =>
                  agent.hidden !== true &&
                  Boolean(text(agent.id) || text(agent.name)) &&
                  isPrimaryMode(typeof agent.mode === 'string' ? agent.mode : undefined),
              )
              .map(projectDraftAgent);
            effectiveAgents = filtered;
            catalogPatch.agents = filtered;
            const names = [...new Set(filtered.map(agent => text(agent.name)).filter(Boolean))];
            if (names.length > 0) catalogPatch.primaryAgents = names;
          }
        }

        if (commandsRes.status === 'fulfilled') {
          catalogPatch.starterCommands = extractCommandRows(commandsRes.value);
        }

        if (skillsRes.status === 'fulfilled') {
          const skills = extractSkillRows(skillsRes.value);
          if (skills) catalogPatch.starterSkills = skills;
        }

        const settings = settingsRes.status === 'fulfilled' ? record(settingsRes.value) : {};
        if (settingsRes.status === 'fulfilled') {
          catalogPatch.starterRefs = globalStarterRefs(settings);
        }
        if (Object.keys(catalogPatch).length > 0) setCatalog(catalogPatch);

        const opencode = configRes.status === 'fulfilled' ? parseOpencodeConfig(configRes.value) : {};
        const resolved = resolveNewSessionDefaultSelection({
          project,
          directory: dir,
          agents: effectiveAgents,
          providers: rawProviders,
          settings,
          opencode,
        });

        const prev = draft.selection();
        const nextAgent = draft.userManuallyPickedAgent() ? prev.agent : (resolved.agent ?? prev.agent);
        const nextModel = draft.userManuallyPickedModel() ? prev.model : (resolved.model ?? prev.model);
        const changed =
          nextAgent !== prev.agent ||
          nextModel?.providerID !== prev.model?.providerID ||
          nextModel?.id !== prev.model?.id ||
          nextModel?.variant !== prev.model?.variant;
        if (changed) {
          setDraft('selection', {
            ...(nextAgent ? { agent: nextAgent } : {}),
            ...(nextModel ? { model: nextModel } : {}),
          });
        }
      });
    });
  });

  const headingText = computed(() => {
    const label = draftProjectLabel();
    if (label) {
      return t('chat.emptyState.draftTitleWithProject', { project: label });
    }
    return t('chat.emptyState.draftTitle');
  });

  const activeAgent = computed(() => draft.selection().agent || 'build');

  function cycleAgent(dir: 1 | -1) {
    if (draft.submitting()) return;
    const agents = catalog.primaryAgents().length > 0 ? catalog.primaryAgents() : ['build', 'plan'];
    if (agents.length <= 1) return;
    const currentAgent = activeAgent();
    const idx = agents.indexOf(currentAgent);
    const nextAgent = agents[((idx >= 0 ? idx : 0) + dir + agents.length) % agents.length];
    if (!nextAgent || nextAgent === currentAgent) return;
    const prev = draft.selection();
    const next = agentDraftSelection(prev, nextAgent, catalog.agents(), catalog.providers(), true);
    const modelChanged =
      next.model?.providerID !== prev.model?.providerID ||
      next.model?.id !== prev.model?.id;
    setDraft({
      userManuallyPickedAgent: true,
      ...(modelChanged ? { userManuallyPickedModel: true } : {}),
      selection: next,
    });
  }

  function cycleThinkingVariant() {
    if (draft.submitting()) return;
    const m = draft.selection().model;
    if (!m) return;
    const next = nextThinkingVariant(m.providerID, m.id, m.variant, catalog.models());
    if (next === null) return;
    setDraft({
      userManuallyPickedModel: true,
      selection: {
        ...draft.selection(),
        model: {
          providerID: m.providerID,
          id: m.id,
          ...(next ? { variant: next } : {}),
        },
      },
    });
    showActionToast(
      `${t('chat.modelControls.thinking')}: ${variantLabel(next, t('chat.modelControls.default'))}`,
      'info',
    );
  }

  const selectedModelLabel = computed(() => {
    const m = draft.selection().model;
    if (!m) return t('chat.modelControls.model');
    return resolveModelDisplayName(m.providerID, m.id, catalog.models()) || m.id;
  });

  const draftPickerAdapter = computed(() => {
    const dir = directory();
    return {
      directory: dir,
      current: () => pickers.open() !== null,
      selection: () => draft.selection(),
      select: async (next: NativeNewSessionSelection) => {
        const prev = draft.selection();
        const modelChanged =
          next.model?.providerID !== prev.model?.providerID ||
          next.model?.id !== prev.model?.id ||
          next.model?.variant !== prev.model?.variant;
        const agentChanged = next.agent !== prev.agent;
        setDraft({
          ...(pickers.open() === 'model' || modelChanged ? { userManuallyPickedModel: true } : {}),
          ...(pickers.open() === 'agent' || agentChanged ? { userManuallyPickedAgent: true } : {}),
          selection: next,
        });
      },
      status: () => 'ready' as const,
    };
  });

  const isDraftActive = computed(
    () =>
      desktopState.activeMainTab() === 'chat' &&
      desktopState.newSessionDraftOpen() &&
      !desktopState.activeChat(),
  );

  function focusDraftInputNow() {
    if (!alive() || !isDraftActive() || draft.submitting()) return;
    if (untracked(pickers.open) !== null || desktopHasOpenModal()) return;
    draftInputRef?.focus();
  }

  function scheduleDraftInputFocus() {
    draftFocusTimer.schedule(focusDraftInputNow, 0);
  }

  function openPicker(kind: 'model' | 'agent') {
    restoreDraftFocusAfterPicker = false;
    setPickers('open', kind);
  }

  function closePicker(restoreFocus: boolean) {
    restoreDraftFocusAfterPicker = restoreFocus;
    setPickers('open', null);
    if (restoreFocus) scheduleDraftInputFocus();
  }

  function handlePickerClosed() {
    if (!restoreDraftFocusAfterPicker) return;
    restoreDraftFocusAfterPicker = false;
    focusDraftInputNow();
  }

  function toggleShortcutPicker(kind: 'model' | 'agent') {
    if (pickers.open() === kind) {
      closePicker(true);
      return;
    }
    pickerOpenTimer.schedule(() => {
      if (alive() && isDraftActive() && !draft.submitting()) {
        openPicker(kind);
      }
    }, 0);
  }

  effect(() => {
    if (!isDraftActive()) return;
    cleanup(
      subscribeDesktopShortcutCommand(cmd => {
        if (!alive() || !isDraftActive() || draft.submitting()) return;
        if (cmd === 'toggle-model-picker') {
          toggleShortcutPicker('model');
        } else if (cmd === 'toggle-agent-picker') {
          toggleShortcutPicker('agent');
        } else if (cmd === 'cycle-thinking-variant') {
          cycleThinkingVariant();
        } else if (cmd === 'open-draft-project-picker') {
          openProjectPicker();
        } else if (cmd === 'open-draft-branch-picker') {
          openBranchPicker();
        } else if (cmd === 'compact-session') {
          showActionToast(t('chat.chatInput.toast.openSessionFirst'), 'info');
        } else if (cmd === 'focus-input') {
          draftInputRef?.focus();
        } else if (cmd === 'toggle-dictation') {
          if (asrSupported()) dictation.toggle();
        }
      }),
    );
  });

  function formatShortProjectPath(path: string): string {
    const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length <= 2) return normalized;
    return `…/${parts.slice(-2).join('/')}`;
  }

  function selectProject(proj: Project) {
    setPickers({ projectOpen: false, projectSearch: '' });
    setGit({ pendingBranch: null, creatingBranch: false, creatingWorktree: false });
    desktopState.draftProject.set(proj);
    desktopState.activeProjectId.set(proj.id);
    desktopState.draftDirectory.set(proj.path);
    desktopState.draftDirectoryExplicit.set(false);
    desktopState.draftSourceSessionId.set(null);
    desktopSetLastDraftTarget({ projectId: proj.id, directory: proj.path });
  }

  function openProjectPicker() {
    const projects = app.projects();
    if (!projects.length && !directory()) {
      desktopState.addProjectDialogOpen.set(true);
      return;
    }
    if (pickers.projectOpen()) {
      setPickers({ branchOpen: false, projectOpen: false });
      return;
    }
    const curIdx = projects.findIndex(item => item.id === selectedProject()?.id);
    setPickers({
      branchOpen: false,
      projectSearch: '',
      projectActiveIndex: curIdx >= 0 ? curIdx : 0,
      projectOpen: true,
    });
  }

  function openBranchPicker() {
    if (!hasDraftTarget() || git.isGitRepo() === false) return;
    if (pickers.branchOpen()) {
      setPickers({ projectOpen: false, branchOpen: false });
      return;
    }
    setPickers({
      projectOpen: false,
      branchSearch: '',
      branchActiveIndex: 0,
      branchOpen: true,
    });
    setGit({
      pendingBranch: null,
      creatingBranch: false,
      newBranchName: '',
      creatingWorktree: false,
      newWorktreeName: '',
    });
    hydrateGitBranches(directory(), hostScope(), projectRootDirectory(), true);
  }

  const filteredProjects = computed(() => {
    const q = pickers.projectSearch().trim().toLowerCase();
    const all = app.projects();
    if (!q) return all;
    return all.filter(
      proj =>
        proj.name.toLowerCase().includes(q) ||
        proj.path.toLowerCase().includes(q),
    );
  });

  async function handlePickAttachment() {
    const currentLane = untracked(lane.lane);
    if (!currentLane?.scope || draft.submitting()) return;
    try {
      const picked = await native('runtime.pickAttachment', {
        expectedHost: currentLane.scope,
        mode: 'file',
      });
      if (!picked || !alive() || !currentLane.current()) return;
      const items = Array.isArray(picked) ? picked : [picked];
      const next: Attachment[] = [];
      for (const raw of items) {
        const row = record(raw);
        const uri = text(row.uri);
        const name = text(row.name);
        const mime = text(row.mime) || 'application/octet-stream';
        if (uri && name) {
          next.push({ kind: 'session', uri, name, mime });
        }
      }
      if (next.length > 0) {
        const existing = draft.attachments();
        const existingUris = new Set(existing.map(a => (a.kind === 'contact' ? a.attachmentID : a.uri)));
        const merged = [...existing, ...next.filter(a => a.kind !== 'contact' && !existingUris.has(a.uri))];
        setDraft('attachments', merged);
      }
    } catch {
      // User cancelled or attachment pick failed.
    }
  }

  function removeAttachment(target: Attachment) {
    setDraft(
      'attachments',
      draft.attachments().filter(item => {
        if (item.kind === 'contact' || target.kind === 'contact') return item !== target;
        return item.uri !== target.uri;
      }),
    );
  }

  async function ensureLocalProjectRegistered(
    req: ScopeLaneRequest,
    rootPath: string,
    isStillCurrent: () => boolean,
  ): Promise<Project | null> {
    const normalizedRoot = normalizePath(rootPath);
    if (!normalizedRoot) return null;
    try {
      const settings = record(unwrap(await req('/api/config/settings')));
      if (!isStillCurrent() || !Array.isArray(settings.projects)) return null;
      const rows = list(settings.projects);
      const existing = rows.find(
        row =>
          !isWorkspaceId(text(row.id)) &&
          (!Array.isArray(row.paths) || row.paths.length === 1) &&
          (normalizePath(text(row.path)) ?? '') === normalizedRoot,
      );
      const projectID = existing ? text(existing.id) : createProjectIdFromPath(normalizedRoot);
      if (!projectID) return null;
      const now = Date.now();
      const entry = existing ?? {
        id: projectID,
        path: normalizedRoot,
        label: nameOf(normalizedRoot),
        addedAt: now,
        lastOpenedAt: now,
      };
      const res = record(
        unwrap(
          await req('/api/config/settings', 'PUT', {
            projects: existing ? rows : [entry, ...rows],
            activeProjectId: projectID,
          }),
        ),
      );
      if (!isStillCurrent() || !Array.isArray(res.projects)) return null;
      const confirmed = projectsFrom(res);
      app.projects.set(confirmed);
      return confirmed.find(item => item.id === projectID) ?? null;
    } catch {
      return null;
    }
  }

  async function submitPrompt(overrideText?: string) {
    const prompt = (overrideText ?? draft.text()).trim();
    const pendingFiles = draft.attachments();
    const project = selectedProject();
    const targetDir = directory() || project?.path || '';
    if ((!prompt && pendingFiles.length === 0) || draft.submitting()) return;
    if (!targetDir) {
      desktopState.addProjectDialogOpen.set(true);
      return;
    }

    const currentLane = untracked(lane.lane);
    if (!currentLane?.current()) return;
    const isStillCurrent = () => alive() && currentLane.current();

    setDraft('submitting', true);
    try {
      await run(async () => {
        const req = currentLane.request;
        let resolvedProject = project;
        if (!resolvedProject) {
          const registrationRoot = projectRootDirectory() || targetDir;
          resolvedProject = await ensureLocalProjectRegistered(req, registrationRoot, isStillCurrent);
          if (!isStillCurrent()) return;
          if (resolvedProject) {
            desktopState.activeProjectId.set(resolvedProject.id);
          }
        }
        const sessionTarget: Project = resolvedProject
          ? { ...resolvedProject, path: targetDir }
          : {
              id: '',
              name: draftProjectLabel() || nameOf(targetDir),
              path: targetDir,
            };
        const created = await createSession(sessionTarget);
        if (!isStillCurrent()) return;
        const sel = draft.selection();

        if (sel.agent) {
          await req(
            `${sessionPath(created.id, 'agent')}?${query(created.directory)}`,
            'POST',
            { agent: sel.agent },
          );
          if (!isStillCurrent()) return;
        }
        if (sel.model) {
          await req(
            `${sessionPath(created.id, 'model')}?${query(created.directory)}`,
            'POST',
            {
              model: {
                providerID: sel.model.providerID,
                id: sel.model.id,
                ...(sel.model.variant ? { variant: sel.model.variant } : {}),
              },
            },
          );
          if (!isStillCurrent()) return;
        }

        const uploadedFiles: Array<{ uri: string; name?: string }> = [];
        const scope = currentLane.scope;
        for (const att of pendingFiles) {
          if (att.kind === 'contact') continue;
          if (localAttachmentURI(att.uri) && scope) {
            const uploaded = record(
              await native('runtime.uploadStagedAttachment', {
                uri: att.uri,
                name: att.name,
                mime: att.mime,
                expectedHost: scope,
              }),
            );
            if (!isStillCurrent()) return;
            const remoteUri = text(uploaded.uri);
            if (remoteUri) uploadedFiles.push({ uri: remoteUri, name: att.name });
          } else if (att.uri) {
            uploadedFiles.push({ uri: att.uri, name: att.name });
          }
        }

        const goalPlan = planGoalSubmission({
          text: prompt,
          armed: false,
          ...(uploadedFiles.length > 0 ? { files: uploadedFiles } : {}),
        });
        if (goalPlan.kind === 'invalid') {
          throw new Error(t('chat.goal.toast.actionFailed'));
        }
        if (goalPlan.kind === 'command') {
          await req(
            `${sessionPath(created.id, 'command')}?${query(created.directory)}`,
            'POST',
            goalPlan.command,
          );
        } else {
          const promptId = `desktop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          await req(
            `${sessionPath(created.id, 'prompt')}?${query(created.directory)}`,
            'POST',
            {
              id: promptId,
              text: prompt,
              delivery: 'send',
              ...(uploadedFiles.length > 0 ? { files: uploadedFiles } : {}),
            },
          );
        }
        if (!isStillCurrent()) return;
        setDraft({
          text: '',
          attachments: [],
          userManuallyPickedModel: false,
          userManuallyPickedAgent: false,
        });
        desktopOpenSession(created);
        void refresh();
      });
    } finally {
      if (alive()) setDraft('submitting', false);
    }
  }

  const worktreeByBranch = computed(() => {
    const map = new Map<string, BranchWorktreeEntry>();
    for (const wt of git.worktrees()) {
      const b = wt.branch.trim();
      if (b && !map.has(b)) map.set(b, wt);
    }
    return map;
  });

  const rankedBranches = computed(() => {
    const all = git.branches();
    const localBranches = all.filter(name => !name.startsWith('remotes/'));
    const remoteBranches = all
      .filter(name => name.startsWith('remotes/'))
      .map(name => name.slice(8));
    return rankBranchesForQuery({
      localBranches,
      remoteBranches,
      currentBranch: displayBranch() || null,
      query: pickers.branchSearch(),
      branchRecency: git.recency(),
    });
  });

  const visibleWorktrees = computed(() => {
    const trees = git.worktrees();
    if (trees.length <= 1) return [];
    const q = pickers.branchSearch().trim().toLowerCase();
    if (!q) return trees;
    return trees.filter(
      wt =>
        wt.branch.toLowerCase().includes(q) ||
        wt.name.toLowerCase().includes(q) ||
        wt.path.toLowerCase().includes(q),
    );
  });

  const localBranchItems = computed(() => {
    const groups = rankedBranches();
    if (pickers.branchSearch().trim().length > 0) {
      return groups.matching
        .filter(item => item.source === 'local')
        .slice(0, DEFAULT_BRANCH_RENDER_LIMIT);
    }
    return groups.otherLocal
      .slice(0, DEFAULT_BRANCH_RENDER_LIMIT)
      .map(label => ({ label, value: label, source: 'local' as const }));
  });

  const remoteBranchItems = computed(() => {
    const groups = rankedBranches();
    if (pickers.branchSearch().trim().length > 0) {
      return groups.matching
        .filter(item => item.source === 'remote')
        .slice(0, DEFAULT_BRANCH_RENDER_LIMIT);
    }
    return groups.otherRemote
      .slice(0, DEFAULT_BRANCH_RENDER_LIMIT)
      .map(label => ({ label, value: label, source: 'remote' as const }));
  });

  type SelectableBranchAction =
    | { kind: 'worktree'; key: string; entry: BranchWorktreeEntry }
    | { kind: 'branch'; key: string; label: string; source: 'local' | 'remote' };

  const selectableBranchActions = computed<SelectableBranchAction[]>(() => [
    ...visibleWorktrees().map(entry => ({
      kind: 'worktree' as const,
      key: `wt:${entry.path}`,
      entry,
    })),
    ...localBranchItems().map(item => ({
      kind: 'branch' as const,
      key: `local:${item.label}`,
      label: item.label,
      source: 'local' as const,
    })),
    ...remoteBranchItems().map(item => ({
      kind: 'branch' as const,
      key: `remote:${item.label}`,
      label: item.label,
      source: 'remote' as const,
    })),
  ]);

  function selectWorktreeDirectory(entry: BranchWorktreeEntry) {
    if (!entry.path || git.checkingOut()) return;
    desktopState.draftDirectory.set(entry.path);
    desktopState.draftDirectoryExplicit.set(true);
    desktopState.draftSourceSessionId.set(null);
    desktopSetLastDraftTarget({
      projectId: selectedProject()?.id ?? null,
      directory: entry.path,
    });
    setGit({
      ...(entry.branch ? { currentBranch: entry.branch } : {}),
      pendingBranch: null,
    });
    setPickers('branchOpen', false);
    if (entry.branch) {
      showActionToast(
        t('chat.chatInput.branchSwitch.usingExistingWorktree', { branch: entry.branch }),
        'success',
      );
    }
  }

  function selectBranch(branchName: string) {
    const dir = directory();
    if (!dir || !branchName || git.checkingOut()) return;
    const normalized = branchName.replace(/^remotes\//, '').trim();
    if (!normalized) return;
    if (normalized === displayBranch()) {
      setGit('pendingBranch', null);
      setPickers('branchOpen', false);
      return;
    }
    const existingWorktree = git.worktrees().find(
      tree =>
        normalizePath(tree.path) !== normalizePath(dir) &&
        (tree.branch === normalized ||
          (normalized.includes('/') && tree.branch === normalized.slice(normalized.indexOf('/') + 1))),
    );
    if (existingWorktree) {
      selectWorktreeDirectory(existingWorktree);
      return;
    }
    // Level-2 inline follow-up chooser matching Electron DraftSessionBranchSelector:
    // Checkout in current directory OR create a dedicated worktree.
    setGit({ creatingBranch: false, creatingWorktree: false, pendingBranch: normalized });
  }

  async function runGitAction(
    errorToast: string,
    work: (currentLane: NonNullable<ReturnType<typeof lane.lane>>, scopeKey: string) => Promise<void>,
  ) {
    const currentLane = untracked(lane.lane);
    const scopeKey = hostScope();
    if (!currentLane?.current() || git.checkingOut()) return;
    setGit('checkingOut', true);
    try {
      await work(currentLane, scopeKey);
    } catch {
      if (alive() && currentLane.current()) showActionToast(errorToast, 'error');
    } finally {
      if (alive()) setGit('checkingOut', false);
    }
  }

  async function checkoutPendingBranch() {
    const branchName = git.pendingBranch();
    const dir = directory();
    if (!dir || !branchName) return;
    await runGitAction(t('gitView.toast.checkoutFailed', { name: branchName }), async (currentLane, scopeKey) => {
      const result = record(
        await currentLane.request(`/api/git/checkout?${query(dir)}`, 'POST', { branch: branchName }),
      );
      if (!alive() || !currentLane.current()) return;
      if (result.success === false) throw new Error('checkout-failed');
      setGit({ currentBranch: branchName, pendingBranch: null });
      setPickers('branchOpen', false);
      hydrateGitBranches(dir, scopeKey, projectRootDirectory(), true);
      showActionToast(t('gitView.toast.checkedOut', { name: branchName }), 'success');
    });
  }

  async function createWorktreeForPendingBranch() {
    const branchName = git.pendingBranch();
    const rootDir = projectRootDirectory();
    if (!rootDir || !branchName) return;
    await runGitAction(t('session.newWorktree.error.createWorktreeFailed'), async (currentLane, scopeKey) => {
      const createdPath = await requestWorktree(currentLane, rootDir, {
        mode: 'existing',
        branch: branchName,
        folder: slugifyWorktreeName(branchName) || 'worktree',
      });
      if (!alive() || !currentLane.current() || !createdPath) return;
      desktopState.draftDirectory.set(createdPath);
      desktopState.draftDirectoryExplicit.set(true);
      desktopState.draftSourceSessionId.set(null);
      desktopSetLastDraftTarget({
        projectId: selectedProject()?.id ?? null,
        directory: createdPath,
      });
      setGit({ currentBranch: branchName, pendingBranch: null });
      setPickers('branchOpen', false);
      hydrateGitBranches(createdPath, scopeKey, rootDir, true);
      showActionToast(t('session.newWorktree.toast.worktreeCreated'), 'success');
    });
  }

  async function createNewBranch() {
    const name = sanitizeBranchNameInput(git.newBranchName()).trim();
    const dir = directory();
    if (!dir || !name) return;
    await runGitAction(t('gitView.toast.createBranchFailed'), async (currentLane, scopeKey) => {
      const result = record(
        await currentLane.request(`/api/git/branches?${query(dir)}`, 'POST', {
          name,
          startPoint: displayBranch() || 'HEAD',
          checkout: false,
        }),
      );
      if (!alive() || !currentLane.current()) return;
      if (result.success === false) throw new Error('branch-create-failed');
      setGit({ creatingBranch: false, newBranchName: '', pendingBranch: name });
      hydrateGitBranches(dir, scopeKey, projectRootDirectory(), true);
      showActionToast(t('gitView.toast.createdBranch', { name }), 'success');
    });
  }

  async function createNewWorktree() {
    const name = sanitizeBranchNameInput(git.newWorktreeName()).trim();
    const rootDir = projectRootDirectory();
    if (!rootDir || !name) return;
    await runGitAction(t('session.newWorktree.error.createWorktreeFailed'), async (currentLane, scopeKey) => {
      const createdPath = await requestWorktree(currentLane, rootDir, {
        mode: 'new',
        branch: name,
        folder: slugifyWorktreeName(name) || 'worktree',
        ...(displayBranch() ? { startRef: displayBranch() } : {}),
      });
      if (!alive() || !currentLane.current() || !createdPath) return;
      desktopState.draftDirectory.set(createdPath);
      desktopState.draftDirectoryExplicit.set(true);
      desktopState.draftSourceSessionId.set(null);
      desktopSetLastDraftTarget({
        projectId: selectedProject()?.id ?? null,
        directory: createdPath,
      });
      setGit({ creatingWorktree: false, newWorktreeName: '', currentBranch: name });
      setPickers('branchOpen', false);
      hydrateGitBranches(createdPath, scopeKey, rootDir, true);
      showActionToast(t('session.newWorktree.toast.worktreeCreated'), 'success');
    });
  }

  const resolvedStarters = computed(() =>
    resolveStarters(catalog.starterRefs(), 'global', catalog.starterCommands(), catalog.starterSkills(), t),
  );

  const pinnedStarterKeys = computed(() => new Set(catalog.starterRefs().map(starterKey)));

  const starterPickerEntries = computed<StarterPickerEntry[]>(() => {
    const q = pickers.starterSearch().trim().toLowerCase();
    const entries: StarterPickerEntry[] = [];
    const seen = new Set<string>();

    for (const builtin of BUILTIN_STARTERS) {
      const ref: DraftStarterRef = { type: 'command', name: builtin.name };
      const key = starterKey(ref);
      seen.add(key);
      entries.push({
        ref,
        key,
        label: t(builtin.labelKey),
        icon: builtin.icon,
        section: 'built-in',
      });
    }

    for (const cmd of catalog.starterCommands()) {
      const name = text(cmd.name).trim();
      if (!name || cmd.isBuiltIn === true || cmd.source === 'skill' || getBuiltInStarter(name)) {
        continue;
      }
      const ref: DraftStarterRef = { type: 'command', name };
      const key = starterKey(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        ref,
        key,
        label: normalizeStarterLabel(name),
        icon: 'terminal-box',
        section: 'command',
      });
    }

    for (const skill of catalog.starterSkills()) {
      const name = text(skill.name).trim();
      if (!name) continue;
      const ref: DraftStarterRef = { type: 'skill', name };
      const key = starterKey(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        ref,
        key,
        label: normalizeStarterLabel(name),
        icon: 'book-open',
        section: 'skill',
      });
    }

    if (!q) return entries;
    return entries.filter(
      entry =>
        entry.label.toLowerCase().includes(q) || entry.ref.name.toLowerCase().includes(q),
    );
  });

  async function togglePinnedStarter(entry: StarterPickerEntry) {
    const currentLane = untracked(lane.lane);
    if (catalog.savingStarters() || !currentLane?.current()) return;
    const previous = catalog.starterRefs();
    const exists = previous.some(ref => starterKey(ref) === entry.key);
    const next = exists
      ? previous.filter(ref => starterKey(ref) !== entry.key)
      : [...previous, entry.ref];
    setCatalog({ starterRefs: next, savingStarters: true });
    try {
      const result = record(await currentLane.request('/api/config/settings', 'PUT', { draftStarters: next }));
      if (!alive() || !currentLane.current()) return;
      if (result.ok === false || result.success === false) {
        throw new Error('save-failed');
      }
    } catch {
      if (alive() && currentLane.current()) {
        setCatalog('starterRefs', previous);
        showActionToast(t('common.unavailable'), 'error');
      }
    } finally {
      if (alive()) setCatalog('savingStarters', false);
    }
  }

  function refreshStarterCatalog() {
    const dir = directory();
    const currentLane = untracked(lane.lane);
    if (!currentLane?.current()) return;
    void Promise.allSettled([
      currentLane.request(`/api/command${dir ? `?${query(dir)}` : ''}`),
      currentLane.request(`/api/config/skills?summary=true${dir ? `&${query(dir)}` : ''}`),
    ]).then(([commandsRes, skillsRes]) => {
      if (!alive() || !currentLane.current()) return;
      const patch: Partial<ReturnType<typeof setCatalog.peek>> = {};
      if (commandsRes.status === 'fulfilled') patch.starterCommands = extractCommandRows(commandsRes.value);
      if (skillsRes.status === 'fulfilled') {
        const skills = extractSkillRows(skillsRes.value);
        if (skills) patch.starterSkills = skills;
      }
      if (Object.keys(patch).length > 0) setCatalog(patch);
    });
  }

  const canSend = () => (draft.text().trim().length > 0 || draft.attachments().length > 0) && !draft.submitting();
  const sendHovered = signal(false);
  const sendWake = createMotion();
  let wasSendReady = false;
  effect(() => {
    const ready = canSend();
    if (!ready) sendHovered.set(false);
    const woke = ready && !wasSendReady;
    wasSendReady = ready;
    if (!woke || reduceMotion()) return;
    void sendWake.play(
      {
        keyframes: [
          { scale: 0.84 },
          { scale: 1.09, offset: 0.55 },
          { scale: 1 },
        ],
      },
      { duration: 260, easing: 'easeOut' },
    );
  });
  cleanup(() => sendWake.stop());

  const emptySendFill = () =>
    p().dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.10)';

  return (
    <View
      testID="desktop-new-session-welcome"
      style={{
        flex: 1,
        position: 'relative',
        backgroundColor: p().background,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingBottom: 56,
      }}
    >
      <View style={{ width: '100%', maxWidth: DESKTOP_GEOMETRY.chatMaxWidth }}>
        <Text
          style={{
            fontSize: 30,
            fontWeight: '400',
            color: p().foreground,
            textAlign: 'center',
            marginBottom: 24,
          }}
        >
          {headingText()}
        </Text>

        {/* Top-left context row above composer: Project + Git Branch (1:1 with Electron) */}
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            paddingHorizontal: 2,
            marginBottom: 6,
          }}
        >
          <If
            when={hasDraftTarget()}
            else={() => (
              <Button
                testID="desktop-draft-project-chip"
                style={{
                  height: 24,
                  paddingHorizontal: 8,
                  borderRadius: 8,
                  borderWidth: 0,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  backgroundColor: 'transparent',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onMouseEnter={() => setPickers('projectHovered', true)}
                onMouseLeave={() => setPickers('projectHovered', false)}
                onPress={() => desktopState.addProjectDialogOpen.set(true)}
              >
                <Icon
                  name="folder-add"
                  size={14}
                  color={pickers.projectHovered() ? p().foreground : p().mutedForeground}
                />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '500',
                    color: pickers.projectHovered() ? p().foreground : p().mutedForeground,
                  }}
                >
                  {t('chat.chatInput.draftPicker.newProject')}
                </Text>
              </Button>
            )}
          >
            <Popover
              open={pickers.projectOpen()}
              placement="bottom"
              align="start"
              offset={6}
              margin={12}
              closeOnEscape
              closeOnPressOutside
              onOpenChange={e => {
                if (e.open) {
                  const curIdx = app.projects().findIndex(item => item.id === selectedProject()?.id);
                  setPickers({
                    projectOpen: true,
                    branchOpen: false,
                    projectSearch: '',
                    projectActiveIndex: curIdx >= 0 ? curIdx : 0,
                  });
                } else {
                  setPickers('projectOpen', false);
                }
              }}
              popupStyle={popoverPopupStyle({ radius: 14, width: 320, maxHeight: 380, origin: 'top left' })}
              popupStartingClass="opacity-0 scale-95"
              popupEndingClass="opacity-0 scale-95"
              trigger={
                <View
                  testID="desktop-draft-project-chip"
                  role="button"
                  accessibilityLabel={t('chat.chatInput.draftPicker.projectTitle')}
                  style={{
                    height: 24,
                    paddingHorizontal: 6,
                    borderRadius: 8,
                    borderWidth: 0,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    backgroundColor: pickers.projectOpen() ? p().hover : 'transparent',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: p().hover }}
                  activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  onMouseEnter={() => setPickers('projectHovered', true)}
                  onMouseLeave={() => setPickers('projectHovered', false)}
                >
                  <If
                    when={!!selectedProject()}
                    else={() => (
                      <Icon
                        name="folder"
                        size={14}
                        color={
                          pickers.projectHovered() || pickers.projectOpen()
                            ? p().foreground
                            : p().mutedForeground
                        }
                      />
                    )}
                  >
                    <NativeProjectIcon
                      project={selectedProject()!}
                      active={true}
                      size={14}
                      fallback={
                        <Icon
                          name="folder"
                          size={14}
                          color={
                            pickers.projectHovered() || pickers.projectOpen()
                              ? p().foreground
                              : p().mutedForeground
                          }
                        />
                      }
                    />
                  </If>
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '500',
                      color:
                        pickers.projectHovered() || pickers.projectOpen()
                          ? p().foreground
                          : p().dark
                            ? 'rgba(222, 222, 222, 0.80)'
                            : 'rgba(33, 33, 33, 0.80)',
                      maxWidth: 240,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {draftProjectLabel()}
                  </Text>
                  <View style={{ opacity: pickers.projectHovered() || pickers.projectOpen() ? 1 : 0 }}>
                    <Icon name="arrow-down-s" size={13} color={p().mutedForeground} />
                  </View>
                </View>
              }
            >
              <View
                testID="desktop-draft-project-popover"
                style={{ width: '100%', flexDirection: 'column' }}
              >
                <View style={{ padding: 8 }}>
                  <PopoverSearchBar
                    testID="desktop-draft-project-search"
                    value={pickers.projectSearch}
                    captureKeys={['arrowup', 'arrowdown', 'arrowright', 'enter', 'escape']}
                    onChange={value => setPickers({ projectSearch: value, projectActiveIndex: 0 })}
                    onKeyDown={e => {
                      const items = filteredProjects();
                      const total = items.length + 1; // +1 for "New project"
                      if (e.key === 'ArrowDown') {
                        setPickers('projectActiveIndex', (pickers.projectActiveIndex() + 1) % total);
                      } else if (e.key === 'ArrowUp') {
                        setPickers('projectActiveIndex', (pickers.projectActiveIndex() - 1 + total) % total);
                      } else if (e.key === 'ArrowRight' && !pickers.projectSearch().trim() && git.isGitRepo() !== false) {
                        openBranchPicker();
                      } else if (e.key === 'Enter') {
                        const idx = pickers.projectActiveIndex();
                        if (idx >= 0 && idx < items.length) {
                          selectProject(items[idx]!);
                        } else {
                          setPickers('projectOpen', false);
                          desktopState.addProjectDialogOpen.set(true);
                        }
                      } else if (e.key === 'Escape') {
                        setPickers('projectOpen', false);
                      }
                    }}
                    placeholder={t('chat.chatInput.draftPicker.searchProjects')}
                  />
                </View>
                <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor() }} />
                <Scroll style={{ maxHeight: 240 }}>
                  <View style={{ flexDirection: 'column', padding: 6, gap: 2 }}>
                    <Each of={filteredProjects()} key={proj => proj.id}>
                      {(proj, idx) => {
                        const isSelected = () => selectedProject()?.id === proj().id;
                        const isFocused = () => pickers.projectActiveIndex() === idx();
                        return (
                          <Button
                            testID={`desktop-draft-project-item-${proj().id}`}
                            style={{
                              paddingHorizontal: 8,
                              paddingVertical: 6,
                              borderRadius: 8,
                              borderWidth: 0,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 8,
                              backgroundColor: isFocused()
                                ? desktopGlassActiveFill()
                                : isSelected()
                                  ? desktopGlassHoverFill()
                                  : 'transparent',
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                            onMouseEnter={() => setPickers('projectActiveIndex', idx())}
                            onPress={() => selectProject(proj())}
                          >
                            <NativeProjectIcon
                              project={proj()}
                              active={isSelected()}
                              size={14}
                              fallback={<Icon name="folder" size={14} color={p().mutedForeground} />}
                            />
                            <View style={{ flex: 1, minWidth: 0, flexDirection: 'column', gap: 1 }}>
                              <Text
                                style={{
                                  fontSize: 12.5,
                                  fontWeight: isSelected() ? '500' : '400',
                                  color: p().foreground,
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {proj().name}
                              </Text>
                              <Text
                                style={{
                                  fontSize: 10.5,
                                  color: p().mutedForeground,
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {formatShortProjectPath(proj().path)}
                              </Text>
                            </View>
                            <If when={isSelected()}>
                              <Icon name="check" size={13} color={p().primary} />
                            </If>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </Scroll>
                <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor() }} />
                <View style={{ padding: 6 }}>
                  <Button
                    testID="desktop-draft-project-new"
                    style={{
                      width: '100%',
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                      borderRadius: 8,
                      borderWidth: 0,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                      backgroundColor:
                        pickers.projectActiveIndex() === filteredProjects().length
                          ? desktopGlassActiveFill()
                          : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    onMouseEnter={() => setPickers('projectActiveIndex', filteredProjects().length)}
                    onPress={() => {
                      setPickers('projectOpen', false);
                      desktopState.addProjectDialogOpen.set(true);
                    }}
                  >
                    <Icon name="folder-add" size={14} color={p().mutedForeground} />
                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                      {t('chat.chatInput.draftPicker.newProject')}
                    </Text>
                  </Button>
                </View>
                <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor() }} />
                <PopoverFooterHints
                  extraToken="→"
                  extraLabel={() => t('chat.leaderKey.action.branch')}
                  showExtra={() => git.isGitRepo() !== false}
                />
              </View>
            </Popover>
          </If>

          <If
            when={
              hasDraftTarget() &&
              (git.isGitRepo() !== false || git.loading() || !!displayBranch() || git.branches().length > 0)
            }
          >
            <Popover
              open={pickers.branchOpen()}
              placement="bottom"
              align="start"
              offset={6}
              margin={12}
              closeOnEscape
              closeOnPressOutside
              onOpenChange={e => {
                if (!e.open && git.checkingOut()) return;
                if (e.open) {
                  setPickers({
                    branchOpen: true,
                    projectOpen: false,
                    branchSearch: '',
                    branchActiveIndex: 0,
                  });
                  setGit({
                    pendingBranch: null,
                    creatingBranch: false,
                    creatingWorktree: false,
                  });
                  hydrateGitBranches(directory(), hostScope(), projectRootDirectory(), true);
                } else {
                  setPickers('branchOpen', false);
                  setGit({
                    pendingBranch: null,
                    creatingBranch: false,
                    creatingWorktree: false,
                  });
                }
              }}
              popupStyle={popoverPopupStyle({ radius: 14, width: 320, maxHeight: 410, origin: 'top left' })}
              popupStartingClass="opacity-0 scale-95"
              popupEndingClass="opacity-0 scale-95"
              trigger={
                <View
                  testID="desktop-draft-branch-chip"
                  role="button"
                  accessibilityLabel={t('mobile.header.metadata.branch')}
                  style={draftChipTriggerStyle(pickers.branchOpen())}
                  hoverStyle={{ backgroundColor: p().hover }}
                  activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  onMouseEnter={() => setPickers('branchHovered', true)}
                  onMouseLeave={() => setPickers('branchHovered', false)}
                >
                  <Icon
                    name="git-branch"
                    size={14}
                    color={
                      pickers.branchHovered() || pickers.branchOpen()
                        ? p().foreground
                        : p().mutedForeground
                    }
                  />
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '500',
                      color: draftChipTextColor(pickers.branchHovered() || pickers.branchOpen()),
                      maxWidth: 220,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {displayBranch() ||
                      (git.loading() ? t('chat.chatInput.branch') : t('gitView.branch.detachedHead'))}
                  </Text>
                  <View style={{ opacity: pickers.branchHovered() || pickers.branchOpen() ? 1 : 0 }}>
                    <Icon name="arrow-down-s" size={13} color={p().mutedForeground} />
                  </View>
                </View>
              }
            >
              <View
                testID="desktop-draft-branch-popover"
                style={{ width: '100%', flexDirection: 'column' }}
              >
                <If
                  when={!!git.pendingBranch()}
                  else={() => (
                    <>
                      <View style={{ padding: 8 }}>
                        <PopoverSearchBar
                          testID="desktop-draft-branch-search"
                          value={pickers.branchSearch}
                          captureKeys={['arrowup', 'arrowdown', 'arrowleft', 'enter', 'escape']}
                          onChange={value => setPickers({ branchSearch: value, branchActiveIndex: 0 })}
                          onKeyDown={e => {
                            const items = selectableBranchActions();
                            if (e.key === 'ArrowDown' && items.length > 0) {
                              setPickers('branchActiveIndex', (pickers.branchActiveIndex() + 1) % items.length);
                            } else if (e.key === 'ArrowUp' && items.length > 0) {
                              setPickers(
                                'branchActiveIndex',
                                (pickers.branchActiveIndex() - 1 + items.length) % items.length,
                              );
                            } else if (e.key === 'ArrowLeft' && !pickers.branchSearch().trim()) {
                              openProjectPicker();
                            } else if (e.key === 'Enter') {
                              const picked = items[pickers.branchActiveIndex()] ?? items[0];
                              if (picked?.kind === 'worktree') {
                                selectWorktreeDirectory(picked.entry);
                              } else if (picked?.kind === 'branch') {
                                selectBranch(picked.label);
                              }
                            } else if (e.key === 'Escape') {
                              setPickers('branchOpen', false);
                            }
                          }}
                          placeholder={t('chat.chatInput.draftPicker.searchBranches')}
                        />
                      </View>
                      <GlassDivider />
                      <Scroll style={{ maxHeight: 240 }}>
                        <View style={{ flexDirection: 'column', padding: 6, gap: 2 }}>
                          <If when={selectableBranchActions().length === 0}>
                            <Text
                              style={{
                                fontSize: 12,
                                color: p().mutedForeground,
                                paddingHorizontal: 8,
                                paddingVertical: 12,
                                textAlign: 'center',
                              }}
                            >
                              {git.loading()
                                ? t('session.newWorktree.loadingBranches')
                                : t('gitView.branch.empty')}
                            </Text>
                          </If>

                          <If when={visibleWorktrees().length > 0}>
                            <PopoverSectionLabel label={t('gitView.branch.worktreeBadge')} topPadding={4} />
                            <Each of={visibleWorktrees()} key={wt => wt.path}>
                              {(wt, idx) => {
                                const isSelectedDir = () =>
                                  normalizePath(wt().path) === normalizePath(directory());
                                const isFocused = () => pickers.branchActiveIndex() === idx();
                                return (
                                  <Button
                                    testID={`desktop-draft-worktree-item-${wt().path}`}
                                    disabled={git.checkingOut()}
                                    style={popoverRowStyle(
                                      isFocused()
                                        ? desktopGlassActiveFill()
                                        : isSelectedDir()
                                          ? desktopGlassHoverFill()
                                          : 'transparent',
                                      true,
                                    )}
                                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                    onMouseEnter={() => setPickers('branchActiveIndex', idx())}
                                    onPress={() => selectWorktreeDirectory(wt())}
                                  >
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                                      <Icon name="folder-open" size={13} color={p().mutedForeground} />
                                      <Text
                                        style={{
                                          flex: 1,
                                          fontSize: 12,
                                          color: p().foreground,
                                          fontWeight: isSelectedDir() ? '500' : '400',
                                          numberOfLines: 1,
                                          textOverflow: 'ellipsis',
                                        }}
                                      >
                                        {wt().branch || wt().name || wt().path}
                                      </Text>
                                    </View>
                                    <If when={isSelectedDir()}>
                                      <Icon name="check" size={13} color={p().primary} />
                                    </If>
                                  </Button>
                                );
                              }}
                            </Each>
                          </If>

                          <If when={localBranchItems().length > 0}>
                            <PopoverSectionLabel label={t('gitView.branch.localBranches')} />
                            <Each of={localBranchItems()} key={item => item.label}>
                              {(item, idx) => {
                                const flatIndex = () => visibleWorktrees().length + idx();
                                const isCurrent = () => item().label === displayBranch();
                                const hasWorktree = () =>
                                  !isCurrent() && worktreeByBranch().has(item().label);
                                const isFocused = () => pickers.branchActiveIndex() === flatIndex();
                                return (
                                  <Button
                                    testID={`desktop-draft-branch-item-${item().label}`}
                                    disabled={git.checkingOut()}
                                    style={popoverRowStyle(
                                      isFocused()
                                        ? desktopGlassActiveFill()
                                        : isCurrent()
                                          ? desktopGlassHoverFill()
                                          : 'transparent',
                                      true,
                                    )}
                                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                    onMouseEnter={() => setPickers('branchActiveIndex', flatIndex())}
                                    onPress={() => selectBranch(item().label)}
                                  >
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                                      <Icon
                                        name="git-branch"
                                        size={13}
                                        color={isCurrent() ? p().foreground : p().mutedForeground}
                                      />
                                      <Text
                                        style={{
                                          flex: 1,
                                          fontSize: 12,
                                          color: p().foreground,
                                          fontWeight: isCurrent() ? '500' : '400',
                                          numberOfLines: 1,
                                          textOverflow: 'ellipsis',
                                        }}
                                      >
                                        {item().label}
                                      </Text>
                                    </View>
                                    <If
                                      when={isCurrent()}
                                      else={
                                        <If when={hasWorktree()}>
                                          <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
                                            {t('gitView.branch.worktreeBadge')}
                                          </Text>
                                        </If>
                                      }
                                    >
                                      <Icon name="check" size={13} color={p().primary} />
                                    </If>
                                  </Button>
                                );
                              }}
                            </Each>
                          </If>

                          <If when={remoteBranchItems().length > 0}>
                            <PopoverSectionLabel label={t('gitView.branch.remoteBranches')} />
                            <Each of={remoteBranchItems()} key={item => item.label}>
                              {(item, idx) => {
                                const flatIndex = () =>
                                  visibleWorktrees().length + localBranchItems().length + idx();
                                const isFocused = () => pickers.branchActiveIndex() === flatIndex();
                                return (
                                  <Button
                                    testID={`desktop-draft-branch-remote-${item().label}`}
                                    disabled={git.checkingOut()}
                                    style={popoverRowStyle(
                                      isFocused() ? desktopGlassActiveFill() : 'transparent',
                                      true,
                                    )}
                                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                    onMouseEnter={() => setPickers('branchActiveIndex', flatIndex())}
                                    onPress={() => selectBranch(item().label)}
                                  >
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                                      <Icon name="git-branch" size={13} color={p().mutedForeground} />
                                      <Text
                                        style={{
                                          flex: 1,
                                          fontSize: 12,
                                          color: p().mutedForeground,
                                          numberOfLines: 1,
                                          textOverflow: 'ellipsis',
                                        }}
                                      >
                                        {item().label}
                                      </Text>
                                    </View>
                                  </Button>
                                );
                              }}
                            </Each>
                          </If>
                        </View>
                      </Scroll>
                      <GlassDivider />
                      <View style={{ padding: 6, gap: 2 }}>
                        <If
                          when={git.creatingBranch()}
                          else={() => (
                            <If
                              when={git.creatingWorktree()}
                              else={() => (
                                <>
                                  <Button
                                    testID="desktop-draft-branch-create"
                                    disabled={git.checkingOut()}
                                    style={{ width: '100%', ...popoverRowStyle('transparent') }}
                                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                    onPress={() => {
                                      setGit({
                                        creatingWorktree: false,
                                        newBranchName: '',
                                        creatingBranch: true,
                                      });
                                    }}
                                  >
                                    <Icon name="add" size={13} color={p().mutedForeground} />
                                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                                      {t('gitView.branch.create')}
                                    </Text>
                                  </Button>
                                  <Button
                                    testID="desktop-draft-worktree-create"
                                    disabled={git.checkingOut()}
                                    style={{ width: '100%', ...popoverRowStyle('transparent') }}
                                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                    onPress={() => {
                                      setGit({
                                        creatingBranch: false,
                                        newWorktreeName: '',
                                        creatingWorktree: true,
                                      });
                                    }}
                                  >
                                    <Icon name="git-branch" size={13} color={p().mutedForeground} />
                                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                                      {t('session.newWorktree.title')}
                                    </Text>
                                  </Button>
                                </>
                              )}
                            >
                              <InlineGitCreateRow
                                testID="desktop-draft-worktree-name-input"
                                value={git.newWorktreeName}
                                placeholder={t('session.newWorktree.branchNamePlaceholder')}
                                busy={git.checkingOut}
                                onChange={value => setGit('newWorktreeName', value)}
                                onSubmit={() => { void createNewWorktree(); }}
                                onCancel={() => setGit('creatingWorktree', false)}
                              />
                            </If>
                          )}
                        >
                          <InlineGitCreateRow
                            testID="desktop-draft-branch-name-input"
                            value={git.newBranchName}
                            placeholder={t('gitView.branch.newBranchPlaceholder')}
                            busy={git.checkingOut}
                            onChange={value => setGit('newBranchName', value)}
                            onSubmit={() => { void createNewBranch(); }}
                            onCancel={() => setGit('creatingBranch', false)}
                          />
                        </If>
                      </View>
                      <GlassDivider />
                      <PopoverFooterHints
                        extraToken="←"
                        extraLabel={() => t('chat.leaderKey.action.project')}
                      />
                    </>
                  )}
                >
                  {/* Level-2 inline chooser matching Electron DraftSessionBranchSelector */}
                  <View
                    testID="desktop-draft-branch-followup"
                    style={{ width: '100%', flexDirection: 'column', padding: 8, gap: 6 }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 2 }}>
                      <Button
                        testID="desktop-draft-branch-followup-back"
                        disabled={git.checkingOut()}
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: 6,
                          alignItems: 'center',
                          justifyContent: 'center',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                        onPress={() => setGit('pendingBranch', null)}
                      >
                        <Icon name="arrow-left" size={14} color={p().mutedForeground} />
                      </Button>
                      <Icon name="git-branch" size={13} color={p().mutedForeground} />
                      <Text
                        style={{
                          flex: 1,
                          fontSize: 12.5,
                          fontWeight: '500',
                          color: p().foreground,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {git.pendingBranch() ?? ''}
                      </Text>
                    </View>
                    <GlassDivider />
                    <View style={{ flexDirection: 'column', gap: 4 }}>
                      <BranchFollowupOption
                        testID="desktop-draft-branch-checkout-here"
                        icon="arrow-left-right"
                        title={t('chat.chatInput.branchSwitch.checkoutHere')}
                        description={t('chat.chatInput.branchSwitch.checkoutHereDescription')}
                        disabled={git.checkingOut}
                        onPress={() => { void checkoutPendingBranch(); }}
                      />
                      <BranchFollowupOption
                        testID="desktop-draft-branch-create-worktree"
                        icon="git-branch"
                        title={t('chat.chatInput.branchSwitch.createWorktree')}
                        description={t('chat.chatInput.branchSwitch.createWorktreeDescription')}
                        disabled={git.checkingOut}
                        onPress={() => { void createWorktreeForPendingBranch(); }}
                      />
                    </View>
                  </View>
                </If>
              </View>
            </Popover>
          </If>
        </View>

        <If when={draft.attachments().length > 0}>
          <View
            style={{
              flexDirection: 'row',
              flexWrap: 'wrap',
              gap: 6,
              paddingHorizontal: 2,
              marginBottom: 8,
            }}
          >
            <Each of={draft.attachments()} key={att => (att.kind === 'contact' ? att.attachmentID : att.uri)}>
              {att => (
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 10,
                    borderWidth: 0,
                    backgroundColor: desktopGlassInsetFill(),
                  }}
                >
                  <Icon name="file-text" size={13} color={p().mutedForeground} />
                  <Text
                    style={{
                      fontSize: 12,
                      color: p().foreground,
                      maxWidth: 180,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {att().name}
                  </Text>
                  <Button
                    accessibilityLabel={t('chat.fileAttachment.actions.removeNamed', { name: att().name })}
                    style={{
                      width: 16,
                      height: 16,
                      borderRadius: 4,
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    onPress={() => removeAttachment(att())}
                  >
                    <Icon name="close" size={11} color={p().mutedForeground} />
                  </Button>
                </View>
              )}
            </Each>
          </View>
        </If>

        <View style={{ position: 'relative', width: '100%' }}>
          <DesktopLeaderKeyHint showProjectAction showBranchAction />

          <View
            testID="desktop-new-session-composer"
            style={{
              borderRadius: 20,
              borderWidth: 0,
              backgroundColor: p().composerSurface,
              paddingHorizontal: 16,
              paddingTop: 14,
              paddingBottom: 10,
              gap: 8,
              ...(platform.os === 'android'
                ? {}
                : {
                    boxShadow: p().dark
                      ? '0 6px 24px rgba(0, 0, 0, 0.30), 0 1px 4px rgba(0, 0, 0, 0.16)'
                      : '0 4px 20px rgba(0, 0, 0, 0.06), 0 1px 3px rgba(0, 0, 0, 0.04)',
                  }),
            }}
          >
          <Input
            ref={r => {
              draftInputRef = r;
            }}
            testID="desktop-new-session-input"
            autoFocus
            multiline
            submitBehavior="submit"
            disabled={draft.submitting()}
            value={draft.text()}
            captureKeys={['tab', 'shift+tab', 'mod+enter']}
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.modifiers.platform || e.modifiers.control)) {
                void submitPrompt();
                return;
              }
              if (e.key === 'Tab' && !e.modifiers.control && !e.modifiers.platform && !e.modifiers.alt) {
                cycleAgent(e.modifiers.shift ? -1 : 1);
              }
            }}
            onChange={e => setDraft('text', e.value)}
            onSubmit={() => { void submitPrompt(); }}
            placeholder={desktopVoiceInputPlaceholder(asrSupported())}
            style={{
              minHeight: 44,
              maxHeight: 192,
              fontSize: 14,
              lineHeight: 22,
              color: p().foreground,
              paddingHorizontal: 2,
            }}
          />

          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 2 }}>
            {/* Left rail: paperclip attach + voice dictation mic (matching Electron ChatInput left rail) */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Button
                testID="desktop-new-session-attach"
                accessibilityLabel={t('chat.chatInput.actions.addAttachment')}
                disabled={draft.submitting()}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 7,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={() => { void handlePickAttachment(); }}
              >
                <Icon name="attachment-2" size={16} color={p().mutedForeground} />
              </Button>
              <If when={asrSupported()}>
                <DesktopDictationButton
                  testID="desktop-new-session-dictation"
                  dictation={dictation}
                  disabled={draft.submitting()}
                />
              </If>
            </View>

            {/* Right rail: Agent selector, Model selector + Circular Send button (matching Electron ChatInput) */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 }}>
              <Popover
                open={pickers.open() === 'agent'}
                placement="top"
                align="end"
                offset={6}
                margin={12}
                closeOnEscape
                closeOnPressOutside
                onOpen={() => {
                  agentPickerFocusSearch?.();
                }}
                onOpenChange={e => {
                  if (draft.submitting()) return;
                  if (e.open) openPicker('agent');
                  else closePicker(e.reason !== 'pressOutside' && e.reason !== 'backdropPress');
                }}
                onClose={handlePickerClosed}
                popupStyle={popoverPopupStyle({ radius: 16, width: 300, maxWidth: '90%', maxHeight: 340, origin: 'bottom right' })}
                popupStartingClass="opacity-0 scale-95"
                popupEndingClass="opacity-0 scale-95"
                trigger={
                  <View
                    testID="desktop-new-session-agent-button"
                    role="button"
                    accessibilityLabel={t('chat.modelControls.selectAgent')}
                    disabled={draft.submitting()}
                    style={{
                      width: 26,
                      height: 26,
                      borderRadius: 7,
                      borderWidth: 0,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: pickers.open() === 'agent' ? p().selection : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  >
                    <NativeAgentAvatar name={activeAgent()} size={18} />
                  </View>
                }
              >
                <View testID="desktop-new-session-agent-popover" style={{ width: '100%', flexDirection: 'column' }}>
                  <If when={pickers.open() === 'agent'}>
                    <LazyChatModels
                      draft={draftPickerAdapter()}
                      active={() => pickers.open() === 'agent'}
                      initialTab="agent"
                      embedded
                      focusSearchRef={fn => {
                        agentPickerFocusSearch = fn;
                        if (fn && untracked(pickers.open) === 'agent') fn();
                      }}
                      onCycleAgent={cycleAgent}
                      onDone={() => closePicker(true)}
                    />
                  </If>
                </View>
              </Popover>

              <Popover
                open={pickers.open() === 'model'}
                placement="top"
                align="end"
                offset={6}
                margin={12}
                closeOnEscape
                closeOnPressOutside
                onOpen={() => {
                  modelPickerFocusSearch?.();
                }}
                onOpenChange={e => {
                  if (draft.submitting()) return;
                  if (e.open) openPicker('model');
                  else closePicker(e.reason !== 'pressOutside' && e.reason !== 'backdropPress');
                }}
                onClose={handlePickerClosed}
                popupStyle={popoverPopupStyle({ radius: 18, width: 388, maxWidth: '90%', height: 390, origin: 'bottom right' })}
                popupStartingClass="opacity-0 scale-95"
                popupEndingClass="opacity-0 scale-95"
                trigger={
                  <View
                    testID="desktop-new-session-model-button"
                    role="button"
                    accessibilityLabel={t('chat.modelControls.selectModel')}
                    disabled={draft.submitting()}
                    style={{
                      height: 28,
                      paddingHorizontal: 8,
                      borderRadius: 8,
                      borderWidth: 0,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 5,
                      backgroundColor: pickers.open() === 'model' ? p().selection : 'transparent',
                      flexShrink: 1,
                      minWidth: 0,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  >
                    <If when={!!draft.selection().model}>
                      <NativeModelLogo
                        modelID={draft.selection().model?.id}
                        providerID={draft.selection().model?.providerID}
                        size={14}
                      />
                    </If>
                    <Text
                      style={{
                        fontSize: 12.5,
                        color: draft.selection().model ? p().foreground : p().mutedForeground,
                        maxWidth: 190,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {selectedModelLabel()}
                    </Text>
                    <If when={!!compactVariantLabel(draft.selection().model?.variant)}>
                      <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                        {compactVariantLabel(draft.selection().model?.variant)}
                      </Text>
                    </If>
                  </View>
                }
              >
                <View testID="desktop-new-session-model-picker-modal" style={{ flex: 1, flexDirection: 'column' }}>
                  <If when={pickers.open() === 'model'}>
                    <LazyChatModels
                      draft={draftPickerAdapter()}
                      active={() => pickers.open() === 'model'}
                      initialTab="model"
                      embedded
                      focusSearchRef={fn => {
                        modelPickerFocusSearch = fn;
                        if (fn && untracked(pickers.open) === 'model') fn();
                      }}
                      onCycleAgent={cycleAgent}
                      onDone={() => closePicker(true)}
                    />
                  </If>
                </View>
              </Popover>

              <View style={{ ...sendWake.style, width: 28, height: 28, flexShrink: 0 }}>
                <Button
                  testID="desktop-new-session-send-button"
                  accessibilityLabel={
                    draft.submitting()
                      ? t('chat.chatInput.actions.sendingMessageAria')
                      : t('chat.chatInput.actions.sendMessageAria')
                  }
                  disabled={!canSend()}
                  onMouseEnter={() => { if (canSend()) sendHovered.set(true); }}
                  onMouseLeave={() => sendHovered.set(false)}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 14,
                    backgroundColor:
                      canSend() || draft.submitting() ? p().foreground : emptySendFill(),
                    alignItems: 'center',
                    justifyContent: 'center',
                    ...desktopSpringTransition(440, 26),
                  }}
                  hoverStyle={canSend() ? desktopSendButtonHoverStyle() : undefined}
                  activeStyle={canSend() ? DESKTOP_SEND_ACTIVE_STYLE : undefined}
                  onPress={() => { void submitPrompt(); }}
                >
                  <If
                    when={draft.submitting()}
                    else={
                      <View
                        style={{
                          pointerEvents: 'none',
                          transform: [{ translateY: sendHovered() && canSend() && !reduceMotion() ? -1.5 : 0 }],
                          ...desktopSpringTransition(460, 24),
                        }}
                      >
                        <Icon
                          name="arrow-up"
                          size={15}
                          color={canSend() ? p().background : p().mutedForeground}
                        />
                      </View>
                    }
                  >
                    <DesktopSpinner size={14} color={p().background} />
                  </If>
                </Button>
              </View>
            </View>
          </View>
        </View>
        </View>

        {/* Borderless Starter Prompts Row below composer + right-aligned '+' picker (1:1 with Electron DraftPresetChips) */}
        <View
          testID="desktop-new-session-starters-row"
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingHorizontal: 6,
            marginTop: 10,
            gap: 4,
          }}
        >
          <View
            style={{
              flex: 1,
              flexDirection: 'row',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 2,
            }}
          >
            <Each of={resolvedStarters()} key={starter => starter.id}>
              {starter => (
                <Button
                  testID={`desktop-starter-${starter().ref.name}`}
                  disabled={draft.submitting()}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 5,
                    borderRadius: 7,
                    borderWidth: 0,
                    backgroundColor: 'transparent',
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 5,
                    ...desktopSpringTransition(),
                  }}
                  hoverStyle={desktopStarterHoverStyle()}
                  activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                  onPress={() => { void submitPrompt(starter().submitText); }}
                >
                  <Icon name={starter().icon} size={13} color={p().mutedForeground} opacity={0.7} />
                  <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                    {starter().label}
                  </Text>
                </Button>
              )}
            </Each>
          </View>

          <Popover
            open={pickers.starterOpen()}
            placement="top"
            align="end"
            offset={6}
            margin={12}
            closeOnEscape
            closeOnPressOutside
            onOpenChange={e => {
              if (e.open) {
                setPickers({ starterOpen: true, starterSearch: '' });
                refreshStarterCatalog();
              } else {
                setPickers('starterOpen', false);
              }
            }}
            popupStyle={popoverPopupStyle({ radius: 14, width: 300, maxWidth: '90%', maxHeight: 360, origin: 'bottom right' })}
            popupStartingClass="opacity-0 scale-95"
            popupEndingClass="opacity-0 scale-95"
            trigger={
              <View
                testID="desktop-new-session-add-starter"
                role="button"
                accessibilityLabel={t('chat.draftStarters.add')}
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 6,
                  borderWidth: 0,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: pickers.starterOpen() ? p().hover : 'transparent',
                  flexShrink: 0,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              >
                <Icon name="add" size={15} color={p().mutedForeground} />
              </View>
            }
          >
            <View
              testID="desktop-new-session-starter-popover"
              style={{ width: '100%', flexDirection: 'column', padding: 8, gap: 6 }}
            >
              <PopoverSearchBar
                testID="desktop-new-session-starter-search"
                value={pickers.starterSearch}
                onChange={value => setPickers('starterSearch', value)}
                placeholder={t('chat.draftStarters.searchPlaceholder')}
              />
              <GlassDivider />
              <Scroll style={{ maxHeight: 280 }}>
                <View style={{ flexDirection: 'column', gap: 6 }}>
                  <If when={starterPickerEntries().length === 0}>
                    <Text
                      style={{
                        fontSize: 12,
                        color: p().mutedForeground,
                        paddingHorizontal: 8,
                        paddingVertical: 10,
                        textAlign: 'center',
                      }}
                    >
                      {t('chat.draftStarters.empty')}
                    </Text>
                  </If>
                  <Each of={STARTER_PICKER_SECTIONS} key={sec => sec.key}>
                    {section => {
                      const items = () =>
                        starterPickerEntries().filter(entry => entry.section === section().key);
                      return (
                        <If when={items().length > 0}>
                          <View style={{ flexDirection: 'column', gap: 2 }}>
                            <PopoverSectionLabel
                              label={t(section().headingKey)}
                              topPadding={2}
                              fontSize={11}
                            />
                            <Each of={items()} key={entry => entry.key}>
                              {entry => {
                                const pinned = () => pinnedStarterKeys().has(entry().key);
                                return (
                                  <Button
                                    testID={`desktop-starter-pick-${entry().key}`}
                                    disabled={catalog.savingStarters()}
                                    style={popoverRowStyle(
                                      pinned() ? desktopGlassActiveFill() : 'transparent',
                                      true,
                                    )}
                                    hoverStyle={{
                                      backgroundColor: pinned()
                                        ? desktopGlassActiveFill()
                                        : desktopGlassHoverFill(),
                                    }}
                                    onPress={() => {
                                      void togglePinnedStarter(entry());
                                    }}
                                  >
                                    <View
                                      style={{
                                        flexDirection: 'row',
                                        alignItems: 'center',
                                        gap: 7,
                                        flex: 1,
                                        minWidth: 0,
                                      }}
                                    >
                                      <Icon
                                        name={entry().icon}
                                        size={13}
                                        color={p().mutedForeground}
                                      />
                                      <Text
                                        style={{
                                          flex: 1,
                                          fontSize: 12.5,
                                          color: p().foreground,
                                          numberOfLines: 1,
                                          textOverflow: 'ellipsis',
                                        }}
                                      >
                                        {entry().label}
                                      </Text>
                                    </View>
                                    <If when={pinned()}>
                                      <Icon name="check" size={13} color={p().primary} />
                                    </If>
                                  </Button>
                                );
                              }}
                            </Each>
                          </View>
                        </If>
                      );
                    }}
                  </Each>
                </View>
              </Scroll>
            </View>
          </Popover>
        </View>
      </View>

      <DesktopToastHost
        testID="desktop-new-session-toast"
        message={draft.actionToast()}
        onDismiss={() => setDraft('actionToast', null)}
      />
    </View>
  );
}
