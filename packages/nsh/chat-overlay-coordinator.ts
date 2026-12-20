import { batch, cleanup, computed, effect, keyboardFrame, keymap, lifecycle, signal, untracked, type Accessor, type Signal } from 'nsh';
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
import {
  buildRowSearchHighlightMap,
  searchTranscriptDetailed,
  searchTranscriptRows,
  stepTranscriptSearchIndex,
  type TranscriptRowSearchHighlight,
  type TranscriptSearchHit,
} from './transcript-search';

export type ChatResource = { directory: string } & ({ path?: string; targetLine?: number; media?: undefined } | { media: NativeMediaSource });
export type ChatSessionResource = ChatResource & { expectedHost: RuntimeScope };
export type ImagePreviewSource = { src: string; current: () => boolean };
export type ModelPickerMode = 'model' | 'agent' | null;
export type ChatBtwBinding = { owner: BtwOwner; state: Accessor<BtwState>; operation: PageOperation };
export type ChatStatusPopoversController = { opened: Accessor<ChatStatusPopover>; tasks: (open: boolean) => void; changes: (open: boolean) => void; close: () => void };
export type PageOperationsLike = { operation: Accessor<PageOperation | null>; current: () => boolean };
export type ChatBtwLifecycleDeps = {
  route: Extract<Route, { kind: 'chat' }>; pageRoute?: Route; routes: () => readonly Route[];
  /** Whether a route is the page the user interacts with; defaults to the top of `routes`, two-pane layouts inject their own. */
  isRouteOnTop?: (route: Route) => boolean; pushRoute: (route: Extract<Route, { kind: 'btw' }>) => void;
  replaceRoute: (previous: Extract<Route, { kind: 'btw' }>, next: Extract<Route, { kind: 'btw' }>) => void; removeRoute: (route: Extract<Route, { kind: 'btw' }>) => void;
  runtimeScope: () => RuntimeScope | null; createPageOperations: (active: () => boolean) => PageOperationsLike;
  changesGenerationContext: () => { preferredProviderID?: string; preferredModelID?: string };
  turnModelName: (model: { providerID?: string; modelID?: string }) => string; onOpenLink?: (href: string) => void;
  /** Override BTW owner creation (defaults to standard bindRequest-backed owner). */
  createOwner?: (scope: BtwScope, current: () => boolean) => { owner: BtwOwner; state: Accessor<BtwState> };
};
export type ChatOverlayCoordinatorDeps = {
  target: ChatTarget; mode: ChatModeAdapter; current: () => boolean; active: () => boolean; readOnlyPrompt: () => boolean; goalEnabled: () => boolean; onGoalDisabled?: () => void; editorFocused: () => boolean;
  /** Another page input (a question's custom answer) owns the keyboard, so it must not pin the composer. */
  keyboardElsewhere?: () => boolean; selectedQuote: () => unknown; chromeDock?: () => number;
  bodyRows: () => readonly NativeBodyRow[]; onRevealSearchHit?: (hit: TranscriptSearchHit | null) => void;
  workspaceDirectories?: () => readonly string[] | undefined; recording?: Signal<boolean>; attaching?: Signal<boolean>; btw?: ChatBtwLifecycleDeps;
  /** Shared signal for wide-layout live dictation streaming inside the composer (no fullscreen hold overlay). */
  liveDictating?: Signal<boolean>;
  /** True when BTW renders beside the conversation in the wide right side pane instead of covering it. */
  btwSideBySide?: () => boolean;
  /** Allows disabling global mod+f binding for a secondary chat mounted in the right side pane. */
  allowSearchShortcut?: () => boolean;
};
export type ChatHeaderOptionHandlers = { onNewSession?: () => void; onBtw?: () => void; onSelection?: () => void; onFiles?: () => void; onRemoteDesktop?: () => void; onRefresh?: () => Promise<unknown> | void; onAutoRead?: () => Promise<unknown> | void };

function createDefaultBtwOwner(scope: BtwScope, current: () => boolean): { owner: BtwOwner; state: Accessor<BtwState> } {
  const revision = signal(0); let serial = 0;
  const owner = createBtwOwner(scope, createBtwGenerate(scope, bindRequest(scope.runtime)), current, () => revision.set(++serial));
  effect(() => { if (!current()) untracked(owner.close); });
  cleanup(owner.retire);
  return { owner, state: computed(() => { revision(); return owner.snapshot(); }) };
}

/**
 * Mediator owning all chat-scoped modal, sheet, popover, search, resize, voice, and BTW
 * presentation states along with their mutual-exclusion and gating invariants.
 */
export function createChatOverlayCoordinator(deps: ChatOverlayCoordinatorDeps) {
  const modelPicker = signal<ModelPickerMode>(null), timelineOpen = signal(false), sessionInfo = signal<'closed' | 'open' | 'closing'>('closed');
  const goalPanel = signal(false), mcpPanel = signal(false), changesSource = signal<ChangesSource | null>(null);
  const sessionResource = signal<ChatSessionResource | null>(null), linkedImage = signal<ImagePreviewSource | null>(null);
  const fullscreenComposer = signal(false), composerDragTop = signal<number | null>(null), composerAccessoriesHeight = signal(0);
  const resizedComposer = () => fullscreenComposer() || composerDragTop() !== null;
  const recording = deps.recording ?? signal(false), tapRecording = signal(false), liveDictating = deps.liveDictating ?? signal(false), attaching = deps.attaching ?? signal(false);
  const voiceOverlayVisible = () => recording() && !tapRecording() && !liveDictating();
  const closeSessionInfo = () => { if (sessionInfo() === 'open') sessionInfo.set('closing'); };

  const statusRev = signal(0); let statusSerial = 0;
  const statusCtrl = createChatStatusPopovers(() => statusRev.set(++statusSerial));
  const statusPopovers: ChatStatusPopoversController = { ...statusCtrl, opened: computed(() => { statusRev(); return statusCtrl.opened(); }) };

  // In-transcript search
  const searchOpen = signal(false), searchQuery = signal(''), searchIndex = signal(0), searchNavRev = signal(0);
  const searchDetailedMatches = computed(() =>
    searchOpen() && typeof searchTranscriptDetailed === 'function'
      ? searchTranscriptDetailed(deps.bodyRows(), searchQuery(), { contact: deps.mode.isAssistant })
      : null,
  );
  const searchMatches = computed<TranscriptSearchHit[]>(() =>
    searchDetailedMatches() ?? (searchOpen() ? searchTranscriptRows(deps.bodyRows(), searchQuery()) : []),
  );
  const activeSearchIndex = () => { const total = searchMatches().length; return total ? Math.min(Math.max(0, searchIndex()), total - 1) : 0; };
  const searchMatch = computed<TranscriptSearchHit | null>(() => searchMatches()[activeSearchIndex()] ?? null);
  const searchRowHighlights = computed<ReadonlyMap<string, TranscriptRowSearchHighlight>>(() => {
    const detailed = searchDetailedMatches();
    if (!searchOpen() || !detailed || typeof buildRowSearchHighlightMap !== 'function') return new Map();
    return buildRowSearchHighlightMap(detailed, searchQuery(), activeSearchIndex(), searchNavRev());
  });
  const searchRowHighlight = (rowKey: string): TranscriptRowSearchHighlight | undefined => searchRowHighlights().get(rowKey);
  const openSearch = () => searchOpen.set(true), closeSearch = () => { searchOpen.set(false); searchQuery.set(''); searchIndex.set(0); };
  const updateSearchQuery = (v: string) => { searchQuery.set(v); searchIndex.set(0); searchNavRev.set(untracked(searchNavRev) + 1); deps.onRevealSearchHit?.(searchMatches()[0] ?? null); };
  const stepSearch = (delta: -1 | 1) => { const hits = searchMatches(); if (!hits.length) return; const next = stepTranscriptSearchIndex(activeSearchIndex(), hits.length, delta); searchIndex.set(next); searchNavRev.set(untracked(searchNavRev) + 1); deps.onRevealSearchHit?.(hits[next] ?? null); };
  cleanup(keymap.bind('mod+f', () => untracked(() => { if (deps.allowSearchShortcut?.() !== false && deps.current() && deps.active() && lifecycle() === 'active') searchOpen.set(true); })));
  effect(() => { if (searchOpen() && deps.current() && deps.active() && lifecycle() === 'active') return keymap.bind('escape', () => untracked(closeSearch)); });
  effect(() => { if (!deps.current() || !deps.active()) untracked(closeSearch); });

  // BTW side-chat owner & route presentation lifecycle
  const btw = signal<ChatBtwBinding | null>(null), btwDeps = deps.btw;
  const btwSideBySide = () => deps.btwSideBySide?.() === true;
  const btwModel = computed(() => { if (!btwDeps) return undefined; const { preferredProviderID: providerID, preferredModelID: modelID } = btwDeps.changesGenerationContext(); return modelID ? { providerID, modelID, label: btwDeps.turnModelName({ providerID, modelID }) || modelID } : undefined; });
  const btwSourceRoute = () => btwDeps?.pageRoute ?? btwDeps?.route;
  const findBtwRoute = () => btwDeps?.routes().find((r): r is Extract<Route, { kind: 'btw' }> => r.kind === 'btw' && r.source === btwDeps.route);
  const btwOnTop = () => { const found = findBtwRoute(); return !!btwDeps && !!found && (btwDeps.isRouteOnTop ? btwDeps.isRouteOnTop(found) : btwDeps.routes().at(-1) === found); };
  const btwSourceOnTop = () => { const source = btwSourceRoute(); return !!btwDeps && !!source && (btwDeps.isRouteOnTop ? btwDeps.isRouteOnTop(source) : btwDeps.routes().at(-1) === source); };
  const btwRouteActive = () => !!btwDeps && (btwSourceOnTop() || btwOnTop());
  const btwOperations = btwDeps ? btwDeps.createPageOperations(btwRouteActive) : null;
  const btwOperation = computed<PageOperation | null>(() => {
    if (!btwDeps || !btwOperations) return null;
    const op = btwOperations.operation(), runtime = btwDeps.runtimeScope();
    return !deps.mode.isRemote && deps.mode.isSession && lifecycle() === 'active' && btwRouteActive() && op?.current() && runtime && sameRuntimeScope(op.scope, runtime) ? op : null;
  });

  let btwPresentation: ReturnType<typeof createBtwRoutePresentation<Extract<Route, { kind: 'btw' }>>> | null = null;
  if (btwDeps && btwOperations) {
    const createOwner = btwDeps.createOwner ?? createDefaultBtwOwner;
    effect(() => {
      const op = btwOperation(); untracked(() => timelineOpen.set(false));
      if (!op?.scope) return;
      const runtime = Object.freeze({ ...op.scope });
      const binding = createOwner({ runtime, sessionID: deps.target.id, directory: deps.target.directory }, () => !deps.readOnlyPrompt() && op === btwOperations.operation() && op.current() && sameRuntimeScope(runtime, btwDeps.runtimeScope()) && lifecycle() === 'active' && btwRouteActive());
      untracked(() => btw.set({ ...binding, operation: op }));
      return binding.owner.retire;
    });
    btwPresentation = createBtwRoutePresentation<Extract<Route, { kind: 'btw' }>>({
      findRoute: () => btwDeps.routes().find((r): r is Extract<Route, { kind: 'btw' }> => r.kind === 'btw' && r.source === btwDeps.route),
      isSourceOnTop: btwSourceOnTop,
      createRoute: owner => { const b = btw(); return { kind: 'btw', source: btwDeps.route, owner, state: b?.owner === owner ? b.state : () => owner.snapshot(), target: deps.target, operation: btwOperations.operation, model: btwModel, onOpenLink: btwDeps.onOpenLink, active: () => btw()?.owner === owner && btw()?.operation === btwOperations.operation() && btwOperations.current() && lifecycle() === 'active' }; },
      pushRoute: btwDeps.pushRoute, replaceRoute: btwDeps.replaceRoute, removeRoute: btwDeps.removeRoute,
    });
    effect(() => { const b = btw(), op = btwOperation(), st = b?.state() ?? null; btwDeps.routes(); untracked(() => btwPresentation!.sync(b?.owner ?? null, st, !!op && b?.operation === op && !deps.readOnlyPrompt())); });
    cleanup(btwPresentation.dispose);
  }

  // Auto-close invariants
  effect(() => { if (!deps.goalEnabled()) { goalPanel.set(false); deps.onGoalDisabled?.(); } });
  effect(() => { if (!deps.active() || lifecycle() !== 'active') { goalPanel.set(false); statusPopovers.close(); changesSource.set(null); } });
  effect(() => { if (!deps.current() || !deps.active() || lifecycle() !== 'active') { mcpPanel.set(false); untracked(closeSessionInfo); } });
  effect(() => { if ((deps.chromeDock?.() ?? 0) >= 1 || resizedComposer()) untracked(statusPopovers.close); });
  effect(() => { if (deps.readOnlyPrompt()) { fullscreenComposer.set(false); composerDragTop.set(null); } });

  // Authoritative single-source-of-truth derived gates
  /** Keep the editor visible while the keyboard, resize gesture or editor tools own it. */
  const composerPinned = () => resizedComposer() || deps.editorFocused() || (keyboardFrame().height > 0 && !deps.keyboardElsewhere?.()) || !!modelPicker();
  /** Authoritative gate for the horizontal session-switcher swipe gesture. */
  const sheetSwipeAllowed = (extra?: boolean | (() => boolean)) => (extra === undefined ? true : typeof extra === 'function' ? extra() : extra) && deps.active() && lifecycle() === 'active' && !searchOpen() && !deps.selectedQuote() && !resizedComposer() && !deps.editorFocused() && !keyboardFrame().height && !attaching() && !recording() && !tapRecording() && !voiceOverlayVisible() && !mcpPanel() && !goalPanel() && !modelPicker() && !timelineOpen() && sessionInfo() === 'closed' && !changesSource() && !sessionResource() && !statusPopovers.opened() && !btw()?.state().open;
  /** Suppress live stream haptics while a modal obscures the transcript. */
  const liveContentBlocked = () => !!modelPicker() || timelineOpen() || sessionInfo() !== 'closed' || (btw()?.state().open === true && !btwSideBySide()) || !!sessionResource() || mcpPanel() || !!changesSource();
  const closeTransientPanels = () => batch(() => { modelPicker.set(null); goalPanel.set(false); mcpPanel.set(false); timelineOpen.set(false); closeSessionInfo(); changesSource.set(null); statusPopovers.close(); if (btw()?.state().open && !btwSideBySide()) btw()?.owner.close(); });

  async function openHeaderOption(action: ChatHeaderOption, handlers: ChatHeaderOptionHandlers = {}) {
    if (!deps.current() || !deps.active()) return;
    if (deps.mode.isRemote && !['refresh', 'new-session', 'selection', 'files', 'changes', 'search'].includes(action)) return;
    if (action === 'mcp') { statusPopovers.close(); modelPicker.set(null); changesSource.set(null); mcpPanel.set(true); return; }
    if (action === 'new-session') { handlers.onNewSession?.(); return; }
    if (action === 'btw') { handlers.onBtw?.(); return; }
    if (action === 'selection') { handlers.onSelection?.(); return; }
    if (action === 'files') { handlers.onFiles?.(); return; }
    if (action === 'remote-desktop') { handlers.onRemoteDesktop?.(); return; }
    if (action === 'refresh') { await handlers.onRefresh?.(); return; }
    if (action === 'auto-read') { await handlers.onAutoRead?.(); return; }
    if (action === 'changes') { modelPicker.set(null); changesSource.set({ kind: 'workspace', directory: deps.target.directory, workspaceDirectories: deps.workspaceDirectories?.(), ...(deps.target.remote ? { remote: deps.target.remote } : {}) }); return; }
    if (action === 'search') { if (searchOpen()) closeSearch(); else { statusPopovers.close(); modelPicker.set(null); changesSource.set(null); mcpPanel.set(false); searchOpen.set(true); } }
  }

  return Object.freeze({
    modelPicker, timelineOpen, sessionInfo, closeSessionInfo, goalPanel, mcpPanel, changesSource, sessionResource, linkedImage, statusPopovers,
    btw, btwModel, btwOnTop, btwRouteActive, btwOperations, btwOperation, btwPresentation,
    fullscreenComposer, composerDragTop, composerAccessoriesHeight, resizedComposer,
    searchOpen, searchQuery, searchIndex, searchMatches, searchMatch, searchRowHighlight, activeSearchIndex, openSearch, closeSearch, updateSearchQuery, stepSearch,
    recording, tapRecording, liveDictating, attaching, voiceOverlayVisible, composerPinned, sheetSwipeAllowed, liveContentBlocked, closeTransientPanels, openHeaderOption,
  });
}
export type ChatOverlayCoordinator = ReturnType<typeof createChatOverlayCoordinator>;
