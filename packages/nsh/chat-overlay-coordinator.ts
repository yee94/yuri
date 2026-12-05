import {
  batch,
  cleanup,
  computed,
  effect,
  keyboardFrame,
  keymap,
  lifecycle,
  signal,
  untracked,
  type Accessor,
  type Signal,
} from 'nsh';
import type { Route } from './app-navigation';
import type { NativeMediaSource } from './attachment-presentation';
import { createBtwGenerate, createBtwOwner, type BtwOwner, type BtwScope, type BtwState } from './chat-btw-model';
import { createBtwRoutePresentation } from './chat-btw-presentation';
import type { ChangesSource } from './chat-changes-model';
import type { ChatHeaderOption } from './chat-header';
import type { ChatModeAdapter } from './chat-mode';
import { createChatStatusPopovers, type ChatStatusPopover } from './chat-tasks-model';
import type { ChatTarget } from './model';
import type { PageOperation } from './page-operations';
import { bindRequest } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import type { NativeBodyRow } from './transcript-body-model';
import { searchTranscriptRows, stepTranscriptSearchIndex, type TranscriptSearchHit } from './transcript-search';

export type ChatResource = { directory: string } & (
  { path?: string; targetLine?: number; media?: undefined } | { media: NativeMediaSource }
);

export type ChatSessionResource = ChatResource & { expectedHost: RuntimeScope };

export type ImagePreviewSource = { src: string; current: () => boolean };

export type ModelPickerMode = 'model' | 'agent' | null;

export type ChatBtwBinding = {
  owner: BtwOwner;
  state: Accessor<BtwState>;
  operation: PageOperation;
};

export type ChatStatusPopoversController = {
  opened: Accessor<ChatStatusPopover>;
  tasks: (open: boolean) => void;
  changes: (open: boolean) => void;
  close: () => void;
};

export type PageOperationsLike = {
  operation: Accessor<PageOperation | null>;
  current: () => boolean;
};

export type ChatBtwLifecycleDeps = {
  route: Extract<Route, { kind: 'chat' }>;
  routes: () => readonly Route[];
  pushRoute: (route: Extract<Route, { kind: 'btw' }>) => void;
  replaceRoute: (previous: Extract<Route, { kind: 'btw' }>, next: Extract<Route, { kind: 'btw' }>) => void;
  removeRoute: (route: Extract<Route, { kind: 'btw' }>) => void;
  runtimeScope: () => RuntimeScope | null;
  createPageOperations: (active: () => boolean) => PageOperationsLike;
  changesGenerationContext: () => { preferredProviderID?: string; preferredModelID?: string };
  turnModelName: (model: { providerID?: string; modelID?: string }) => string;
  onOpenLink?: (href: string) => void;
  /** Override BTW owner creation (defaults to standard bindRequest-backed owner). */
  createOwner?: (scope: BtwScope, current: () => boolean) => { owner: BtwOwner; state: Accessor<BtwState> };
};

export type ChatOverlayCoordinatorDeps = {
  target: ChatTarget;
  mode: ChatModeAdapter;
  current: () => boolean;
  active: () => boolean;
  readOnlyPrompt: () => boolean;
  goalEnabled: () => boolean;
  onGoalDisabled?: () => void;
  editorFocused: () => boolean;
  /** Another page input (a question's custom answer) owns the keyboard, so it must not pin the composer. */
  keyboardElsewhere?: () => boolean;
  selectedQuote: () => unknown;
  chromeDock?: () => number;
  bodyRows: () => readonly NativeBodyRow[];
  onRevealSearchHit?: (hit: TranscriptSearchHit | null) => void;
  workspaceDirectories?: () => readonly string[] | undefined;
  recording?: Signal<boolean>;
  attaching?: Signal<boolean>;
  btw?: ChatBtwLifecycleDeps;
};

export type ChatHeaderOptionHandlers = {
  onNewSession?: () => void;
  onSelection?: () => void;
  onFiles?: () => void;
  onRemoteDesktop?: () => void;
  onRefresh?: () => Promise<unknown> | void;
  onAutoRead?: () => Promise<unknown> | void;
};

export type ChatOverlayCoordinator = Readonly<{
  modelPicker: Signal<ModelPickerMode>;
  timelineOpen: Signal<boolean>;
  sessionInfo: Signal<'closed' | 'open' | 'closing'>;
  closeSessionInfo: () => void;
  goalPanel: Signal<boolean>;
  mcpPanel: Signal<boolean>;
  changesSource: Signal<ChangesSource | null>;
  sessionResource: Signal<ChatSessionResource | null>;
  linkedImage: Signal<ImagePreviewSource | null>;
  statusPopovers: ChatStatusPopoversController;

  btw: Signal<ChatBtwBinding | null>;
  btwModel: Accessor<{ providerID?: string; modelID: string; label: string } | undefined>;
  btwOnTop: () => boolean;
  btwRouteActive: () => boolean;
  btwOperations: PageOperationsLike | null;
  btwOperation: Accessor<PageOperation | null>;
  btwPresentation: ReturnType<typeof createBtwRoutePresentation<Extract<Route, { kind: 'btw' }>>> | null;

  fullscreenComposer: Signal<boolean>;
  composerDragTop: Signal<number | null>;
  composerAccessoriesHeight: Signal<number>;
  resizedComposer: Accessor<boolean>;

  searchOpen: Signal<boolean>;
  searchQuery: Signal<string>;
  searchIndex: Signal<number>;
  searchMatches: Accessor<TranscriptSearchHit[]>;
  searchMatch: Accessor<TranscriptSearchHit | null>;
  activeSearchIndex: () => number;
  openSearch: () => void;
  closeSearch: () => void;
  updateSearchQuery: (value: string) => void;
  stepSearch: (delta: -1 | 1) => void;

  recording: Signal<boolean>;
  tapRecording: Signal<boolean>;
  attaching: Signal<boolean>;
  voiceOverlayVisible: () => boolean;

  /** Keep the editor visible while the keyboard, resize gesture or editor tools own it. */
  composerPinned: () => boolean;
  /** Authoritative gate for the horizontal session-switcher swipe gesture. */
  sheetSwipeAllowed: (extra?: boolean | (() => boolean)) => boolean;
  /** Suppress live stream haptics while a modal obscures the transcript. */
  liveContentBlocked: () => boolean;
  closeTransientPanels: () => void;
  openHeaderOption: (action: ChatHeaderOption, handlers?: ChatHeaderOptionHandlers) => Promise<void>;
}>;

function createReactiveStatusPopovers(): ChatStatusPopoversController {
  const revision = signal(0);
  let serial = 0;
  const controller = createChatStatusPopovers(() => revision.set(++serial));
  return {
    ...controller,
    opened: computed(() => {
      revision();
      return controller.opened();
    }),
  };
}

function createDefaultBtwOwner(scope: BtwScope, current: () => boolean): { owner: BtwOwner; state: Accessor<BtwState> } {
  const revision = signal(0);
  let serial = 0;
  const owner = createBtwOwner(scope, createBtwGenerate(scope, bindRequest(scope.runtime)), current, () => revision.set(++serial));
  effect(() => {
    const active = current();
    if (!active) untracked(owner.close);
  });
  cleanup(owner.retire);
  return {
    owner,
    state: computed(() => {
      revision();
      return owner.snapshot();
    }),
  };
}

/**
 * Mediator owning all chat-scoped modal, sheet, popover, search, resize, voice, and BTW
 * presentation states along with their mutual-exclusion and gating invariants.
 */
export function createChatOverlayCoordinator(deps: ChatOverlayCoordinatorDeps): ChatOverlayCoordinator {
  const modelPicker = signal<ModelPickerMode>(null);
  const timelineOpen = signal(false);
  const sessionInfo = signal<'closed' | 'open' | 'closing'>('closed');
  const closeSessionInfo = () => { if (sessionInfo() === 'open') sessionInfo.set('closing'); };
  const goalPanel = signal(false);
  const mcpPanel = signal(false);
  const changesSource = signal<ChangesSource | null>(null);
  const sessionResource = signal<ChatSessionResource | null>(null);
  const linkedImage = signal<ImagePreviewSource | null>(null);
  const statusPopovers = createReactiveStatusPopovers();

  const fullscreenComposer = signal(false);
  const composerDragTop = signal<number | null>(null);
  const composerAccessoriesHeight = signal(0);
  const resizedComposer = computed(() => fullscreenComposer() || composerDragTop() !== null);

  const recording = deps.recording ?? signal(false);
  const tapRecording = signal(false);
  const attaching = deps.attaching ?? signal(false);
  const voiceOverlayVisible = () => recording() && !tapRecording();

  // Transcript in-chat search
  const searchOpen = signal(false);
  const searchQuery = signal('');
  const searchIndex = signal(0);
  const searchMatches = computed(() => (searchOpen() ? searchTranscriptRows(deps.bodyRows(), searchQuery()) : []));
  const activeSearchIndex = () => {
    const total = searchMatches().length;
    return total ? Math.min(Math.max(0, searchIndex()), total - 1) : 0;
  };
  const searchMatch = computed<TranscriptSearchHit | null>(() => searchMatches()[activeSearchIndex()] ?? null);

  function openSearch() {
    searchOpen.set(true);
  }

  function closeSearch() {
    searchOpen.set(false);
    searchQuery.set('');
    searchIndex.set(0);
  }

  function updateSearchQuery(value: string) {
    searchQuery.set(value);
    searchIndex.set(0);
    deps.onRevealSearchHit?.(searchMatches()[0] ?? null);
  }

  function stepSearch(delta: -1 | 1) {
    const hits = searchMatches();
    if (!hits.length) return;
    const next = stepTranscriptSearchIndex(activeSearchIndex(), hits.length, delta);
    searchIndex.set(next);
    deps.onRevealSearchHit?.(hits[next] ?? null);
  }

  cleanup(keymap.bind('mod+f', () => untracked(() => {
    if (deps.current() && deps.active() && lifecycle() === 'active') searchOpen.set(true);
  })));
  effect(() => {
    if (!searchOpen() || !deps.current() || !deps.active() || lifecycle() !== 'active') return;
    return keymap.bind('escape', () => untracked(() => {
      closeSearch();
    }));
  });
  effect(() => {
    if (!deps.current() || !deps.active()) untracked(closeSearch);
  });

  // BTW side-chat owner & route presentation lifecycle
  const btw = signal<ChatBtwBinding | null>(null);
  const btwDeps = deps.btw;
  const btwModel = computed(() => {
    if (!btwDeps) return undefined;
    const { preferredProviderID: providerID, preferredModelID: modelID } = btwDeps.changesGenerationContext();
    return modelID ? { providerID, modelID, label: btwDeps.turnModelName({ providerID, modelID }) || modelID } : undefined;
  });
  const btwOnTop = () => {
    if (!btwDeps) return false;
    const top = btwDeps.routes().at(-1);
    return top?.kind === 'btw' && top.source === btwDeps.route;
  };
  const btwRouteActive = () => {
    if (!btwDeps) return false;
    return btwDeps.routes().at(-1) === btwDeps.route || btwOnTop();
  };
  const btwOperations = btwDeps ? btwDeps.createPageOperations(btwRouteActive) : null;
  const btwOperation = computed<PageOperation | null>(() => {
    if (!btwDeps || !btwOperations) return null;
    const operation = btwOperations.operation();
    const runtime = btwDeps.runtimeScope();
    const active = !deps.mode.isRemote && deps.mode.isSession && lifecycle() === 'active' && btwRouteActive();
    return active && operation?.current() && runtime && sameRuntimeScope(operation.scope, runtime) ? operation : null;
  });

  let btwPresentation: ReturnType<typeof createBtwRoutePresentation<Extract<Route, { kind: 'btw' }>>> | null = null;
  if (btwDeps && btwOperations) {
    const createOwner = btwDeps.createOwner ?? createDefaultBtwOwner;
    effect(() => {
      const operation = btwOperation();
      if (!operation?.scope) {
        untracked(() => timelineOpen.set(false));
        return;
      }
      untracked(() => timelineOpen.set(false));
      const capturedRuntime = Object.freeze({ ...operation.scope });
      const binding = createOwner(
        { runtime: capturedRuntime, sessionID: deps.target.id, directory: deps.target.directory },
        () => !deps.readOnlyPrompt()
          && operation === btwOperations.operation()
          && operation.current()
          && sameRuntimeScope(capturedRuntime, btwDeps.runtimeScope())
          && lifecycle() === 'active'
          && btwRouteActive(),
      );
      untracked(() => btw.set({ ...binding, operation }));
      return binding.owner.retire;
    });

    btwPresentation = createBtwRoutePresentation<Extract<Route, { kind: 'btw' }>>({
      findRoute: () => btwDeps.routes().find((route): route is Extract<Route, { kind: 'btw' }> => route.kind === 'btw' && route.source === btwDeps.route),
      isSourceOnTop: () => btwDeps.routes().at(-1) === btwDeps.route,
      createRoute: owner => {
        const binding = btw();
        return {
          kind: 'btw',
          source: btwDeps.route,
          owner,
          state: binding?.owner === owner ? binding.state : () => owner.snapshot(),
          target: deps.target,
          operation: btwOperations.operation,
          model: btwModel,
          onOpenLink: btwDeps.onOpenLink,
          active: () => btw()?.owner === owner && btw()?.operation === btwOperations.operation() && btwOperations.current() && lifecycle() === 'active',
        };
      },
      pushRoute: btwDeps.pushRoute,
      replaceRoute: btwDeps.replaceRoute,
      removeRoute: btwDeps.removeRoute,
    });

    effect(() => {
      const binding = btw();
      const operation = btwOperation();
      const state = binding?.state() ?? null;
      btwDeps.routes();
      const active = !!operation && binding?.operation === operation && !deps.readOnlyPrompt();
      untracked(() => btwPresentation!.sync(binding?.owner ?? null, state, active));
    });
    cleanup(btwPresentation.dispose);
  }

  // Auto-close invariants
  effect(() => {
    if (!deps.goalEnabled()) {
      goalPanel.set(false);
      deps.onGoalDisabled?.();
    }
  });
  effect(() => {
    if (!deps.active() || lifecycle() !== 'active') {
      goalPanel.set(false);
      statusPopovers.close();
      changesSource.set(null);
    }
  });
  effect(() => {
    if (!deps.current() || !deps.active() || lifecycle() !== 'active') {
      mcpPanel.set(false);
      untracked(closeSessionInfo);
    }
  });
  effect(() => {
    const dock = deps.chromeDock?.() ?? 0;
    if (dock >= 1 || resizedComposer()) {
      untracked(statusPopovers.close);
    }
  });
  effect(() => {
    if (deps.readOnlyPrompt()) {
      fullscreenComposer.set(false);
      composerDragTop.set(null);
    }
  });

  // Authoritative single-source-of-truth derived gates
  const composerPinned = () =>
    resizedComposer()
    || deps.editorFocused()
    || keyboardFrame().height > 0 && !deps.keyboardElsewhere?.()
    || tapRecording()
    || !!modelPicker();

  const sheetSwipeAllowed = (extra?: boolean | (() => boolean)) => {
    const extraAllowed = extra === undefined ? true : typeof extra === 'function' ? extra() : extra;
    return extraAllowed
      && deps.active()
      && lifecycle() === 'active'
      && !searchOpen()
      && !deps.selectedQuote()
      && !resizedComposer()
      && !deps.editorFocused()
      && !keyboardFrame().height
      && !attaching()
      && !recording()
      && !tapRecording()
      && !voiceOverlayVisible()
      && !mcpPanel()
      && !goalPanel()
      && !modelPicker()
      && !timelineOpen()
      && sessionInfo() === 'closed'
      && !changesSource()
      && !sessionResource()
      && !statusPopovers.opened()
      && !btw()?.state().open;
  };

  const liveContentBlocked = () =>
    !!modelPicker()
    || timelineOpen()
    || sessionInfo() !== 'closed'
    || btw()?.state().open === true
    || !!sessionResource()
    || mcpPanel()
    || !!changesSource();

  function closeTransientPanels() {
    batch(() => {
      modelPicker.set(null);
      goalPanel.set(false);
      mcpPanel.set(false);
      timelineOpen.set(false);
      closeSessionInfo();
      changesSource.set(null);
      statusPopovers.close();
      if (btw()?.state().open) btw()?.owner.close();
    });
  }

  async function openHeaderOption(action: ChatHeaderOption, handlers: ChatHeaderOptionHandlers = {}) {
    if (!deps.current() || !deps.active()) return;
    if (deps.mode.isRemote && !['refresh', 'new-session', 'selection', 'files', 'changes', 'search'].includes(action)) return;
    if (action === 'new-session') {
      handlers.onNewSession?.();
      return;
    }
    if (action === 'selection') {
      handlers.onSelection?.();
      return;
    }
    if (action === 'files') {
      handlers.onFiles?.();
      return;
    }
    if (action === 'changes') {
      modelPicker.set(null);
      changesSource.set({
        kind: 'workspace',
        directory: deps.target.directory,
        workspaceDirectories: deps.workspaceDirectories?.(),
        ...(deps.target.remote ? { remote: deps.target.remote } : {}),
      });
      return;
    }
    if (action === 'remote-desktop') {
      handlers.onRemoteDesktop?.();
      return;
    }
    if (action === 'mcp') {
      statusPopovers.close();
      modelPicker.set(null);
      changesSource.set(null);
      mcpPanel.set(true);
      return;
    }
    if (action === 'search') {
      if (searchOpen()) {
        closeSearch();
      } else {
        statusPopovers.close();
        modelPicker.set(null);
        changesSource.set(null);
        mcpPanel.set(false);
        searchOpen.set(true);
      }
      return;
    }
    if (action === 'refresh') {
      await handlers.onRefresh?.();
      return;
    }
    if (action === 'auto-read') {
      await handlers.onAutoRead?.();
    }
  }

  return Object.freeze({
    modelPicker,
    timelineOpen,
    sessionInfo,
    closeSessionInfo,
    goalPanel,
    mcpPanel,
    changesSource,
    sessionResource,
    linkedImage,
    statusPopovers,
    btw,
    btwModel,
    btwOnTop,
    btwRouteActive,
    btwOperations,
    btwOperation,
    btwPresentation,
    fullscreenComposer,
    composerDragTop,
    composerAccessoriesHeight,
    resizedComposer,
    searchOpen,
    searchQuery,
    searchIndex,
    searchMatches,
    searchMatch,
    activeSearchIndex,
    openSearch,
    closeSearch,
    updateSearchQuery,
    stepSearch,
    recording,
    tapRecording,
    attaching,
    voiceOverlayVisible,
    composerPinned,
    sheetSwipeAllowed,
    liveContentBlocked,
    closeTransientPanels,
    openHeaderOption,
  });
}
