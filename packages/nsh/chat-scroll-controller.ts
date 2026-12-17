import { cleanup, computed, effect, keyboardFrame, lifecycle, signal, untracked, type ListRef, type Signal, type ViewRef } from 'nsh';
import { createChatChromeState, createNativeChatChrome } from './chat-chrome';
import type { ChatModeAdapter } from './chat-mode';
import { createNativeHistoryFooterController } from './history-footer-controller';
import { createNativeReadingHold } from './history-reading-hold';
import { createNativeHistoryScroll } from './history-scroll';
import type { PageOperation } from './page-operations';
import type { TranscriptViewport } from './send-flight-plan';

export type SpeechFollowHooks = { pause: () => void; onScroll: (e: Parameters<ReturnType<typeof createNativeHistoryScroll>['onScroll']>[0]) => void; onTouchStart: () => void; onTouchEnd: () => void };
export type ChatScrollControllerDeps = {
  mode: ChatModeAdapter; current: () => boolean; active: () => boolean; isRouteOnTop: () => boolean;
  operation: () => PageOperation | null; historyGeneration: () => number; bodyRowCount: () => number;
  historyKeys: () => readonly string[]; historyIndexOf: (key: string) => number | undefined;
  more: () => boolean; loading: () => boolean; olderLoading: () => boolean; historyError: () => string; hasGap: () => boolean; streamState: () => string;
  loadOlder: (automatic: boolean) => Promise<void>; loadLatestMessages: () => Promise<void>; onLoadOlderError?: () => void;
  busy: () => boolean; sending: () => boolean; sendDispatchActive: () => boolean; sendFlightPending: () => boolean; cancelSendFlight?: () => void;
  streamingCount: () => number; replyStatusDisplayed: () => boolean; searchOpen: () => boolean; focusLoading: () => boolean; editorFocused: () => boolean;
  onReadHistory?: () => void; onContentHeightChange?: () => void; composerHeight?: Signal<number>; footerExperiment?: Signal<boolean>; footerContentKey: () => string;
  speechFollow?: () => SpeechFollowHooks | undefined; clearQuoteSelection?: () => void;
  /** Reports transcript scrolling to the mobile turn-jump handle controller. */
  turnHandleObserver?: {
    onDragStart: (frame: { offset: { y: number } }) => void;
    onScroll: (frame: { offset: { y: number }; size: { height: number }; contentSize: { height: number } }) => void;
    onScrollEnd: () => void;
    onMomentumEnd: () => void;
    reset: () => void;
  };
  /** Override chrome factory for testing (defaults to createNativeChatChrome). */
  createChrome?: typeof createNativeChatChrome;
};
export type FollowBottomConfig = Readonly<{ autoscrollToBottomThreshold?: number }>;

/** Stable object references so native List only toggles follow-bottom mode on real state transitions. */
export const FOLLOW_BOTTOM_ACTIVE: FollowBottomConfig = Object.freeze({ autoscrollToBottomThreshold: 40 });
export const FOLLOW_BOTTOM_IDLE: FollowBottomConfig = Object.freeze({});

/**
 * Single-writer transcript scroll controller unifying follow-bottom, chrome docking,
 * history paging, reading-position hold, and keyboard/composer growth anchoring.
 */
export function createChatScrollController(deps: ChatScrollControllerDeps) {
  const composerHeight = deps.composerHeight ?? signal(160), transcriptRef = signal<ListRef | null>(null), following = signal(true);
  const setFollowing = (next: boolean) => following.set(next);
  let viewportHeight = 0, listContentHeight: number | undefined, scrollMetrics: TranscriptViewport | null = null, historyOlderEdge: ViewRef | undefined, contactEndOffset = 0;

  const isLive = () => deps.current() && deps.active() && lifecycle() === 'active';
  const readTranscriptMetrics = (): TranscriptViewport | null =>
    listContentHeight !== undefined && viewportHeight > 0
      ? { contentHeight: listContentHeight, viewportHeight }
      : scrollMetrics ?? (viewportHeight > 0 && deps.bodyRowCount() <= 1 ? { contentHeight: composerHeight() + 64, viewportHeight } : null);
  const onListLayout = (height: number) => { if (height > 0) viewportHeight = height; };
  const onContentSizeChange = (height: number) => {
    const prev = listContentHeight;
    if (prev !== undefined && Math.abs(height - prev) < 0.5) return;
    listContentHeight = height;
    if (prev !== undefined) deps.onContentHeightChange?.();
  };
  const bindTranscriptRef = (node: ListRef | null) => {
    if (!node) listContentHeight = undefined;
    transcriptRef.set(node);
  };
  const bindHistoryOlderEdge = (node: ViewRef | null | undefined) => { historyOlderEdge = node ?? undefined; };

  // History footer measurement controller
  const footerExperiment = deps.footerExperiment ?? signal(false);
  const footer = createNativeHistoryFooterController({ current: () => deps.current() && deps.isRouteOnTop() && lifecycle() === 'active', changed: v => footerState.set(v) });
  const footerState = signal(footer.snapshot());
  cleanup(footer.dispose);
  effect(() => { deps.current(); deps.isRouteOnTop(); lifecycle(); untracked(footer.syncActivity); });
  effect(() => { const enabled = footerExperiment(); untracked(() => footer.setEnabled(enabled)); });
  effect(() => { const contentKey = deps.footerContentKey(); untracked(() => footer.setContentKey(contentKey)); });

  // Chrome dock & collapse controller
  const chromeState = signal(createChatChromeState()), chrome = (deps.createChrome ?? createNativeChatChrome)(v => chromeState.set(v), deps.onReadHistory);
  effect(() => { if (!isLive()) untracked(() => chrome.end()); });

  // Footer event capture keyed by eventGeneration
  let footerEventGen = -1, footerEventSrc: ReturnType<typeof footer.captureEvents> | undefined;
  const footerEvents = computed(() => { const gen = footerState().eventGeneration; return untracked(() => (footerEventSrc && gen === footerEventGen ? footerEventSrc : (footerEventGen = gen, footerEventSrc = footer.captureEvents()))); });

  // History pagination & older-edge detection
  const keepSessionHistorySlot = signal(false), historyLoadingVisible = signal(false);
  effect(() => { if (deps.mode.isSession && deps.more()) keepSessionHistorySlot.set(true); });

  const historyScroll = createNativeHistoryScroll({
    current: isLive, loading: () => deps.olderLoading(), more: deps.more, error: deps.historyError,
    loadOlder: async automatic => { const op = deps.operation(); await deps.loadOlder(automatic); if (op?.current() && deps.historyError()) deps.onLoadOlderError?.(); },
    onLoadingVisible: v => historyLoadingVisible.set(v),
    loadLatest: () => {
      if (deps.loading() || deps.olderLoading()) return Promise.resolve();
      footerEvents().onLatest();
      // NSH raises this as soon as the reader leaves the newest rows; a live, contiguous window has nothing newer to read.
      return !deps.hasGap() && deps.streamState() === 'live' ? Promise.resolve() : deps.loadLatestMessages();
    },
    atOlderEdge: async () => {
      const list = transcriptRef(), edge = historyOlderEdge;
      if (!list || !edge) return false;
      const [viewport, marker] = await Promise.all([list.measure(), edge.measure()]);
      return list === transcriptRef() && edge === historyOlderEdge && !!viewport && !!marker && viewport.bounds.size.height > 0 && marker.pagePosition.y >= viewport.pagePosition.y - 1 && marker.pagePosition.y < viewport.pagePosition.y + viewport.bounds.size.height;
    },
  });

  // An older page commits only at rest, and the reader's row stays where it was across the commit.
  const readingHold = createNativeReadingHold({ list: transcriptRef, keys: deps.historyKeys, indexOf: deps.historyIndexOf, atLatest: () => chrome.atLatest(), pinEdge: historyScroll.atRequestedOlderEdge, interaction: historyScroll.interaction, idle: historyScroll.idle });
  async function holdReadingPosition() {
    do { const rest = historyScroll.waitForRest(); if (rest) await rest; const afterCommit = await readingHold.prepare(); if (historyScroll.idle()) return afterCommit; } while (deps.current() && deps.active());
  }

  const resetOnHostChange = () => { scrollMetrics = null; listContentHeight = undefined; deps.turnHandleObserver?.reset(); untracked(chrome.reset); };
  const stopHistory = () => { historyScroll.reset(); readingHold.cancel(); };
  effect(() => { deps.historyGeneration(); resetOnHostChange(); });
  effect(() => { if (!isLive()) stopHistory(); });
  cleanup(stopHistory);

  // Single scroll/touch dispatcher for the transcript List
  const listHistoryEvents = computed(() => {
    const events = footerEvents(), gen = footerState().eventGeneration, admitted = () => gen === footerState().eventGeneration && isLive();
    return {
      onScrollDragStart: (e: Parameters<typeof historyScroll.onScrollDragStart>[0]) => {
        if (!admitted()) return;
        deps.clearQuoteSelection?.(); deps.speechFollow?.()?.pause(); following.set(false); deps.turnHandleObserver?.onDragStart(e);
        if (deps.sendFlightPending()) deps.cancelSendFlight?.();
        events.onScrollDragStart(e); historyScroll.onScrollDragStart(e); chrome.begin(e);
      },
      onScroll: (e: Parameters<typeof historyScroll.onScroll>[0]) => {
        if (!admitted()) return;
        if (e.size.height > 0) { viewportHeight = e.size.height; listContentHeight = e.contentSize.height; scrollMetrics = { contentHeight: e.contentSize.height, viewportHeight: e.size.height }; }
        deps.turnHandleObserver?.onScroll(e);
        deps.speechFollow?.()?.onScroll(e);
        if (deps.mode.isAssistant) contactEndOffset = Math.max(0, e.contentSize.height - e.size.height);
        events.onScroll(e); historyScroll.onScroll(e); chrome.scroll(e);
      },
      onScrollEnd: (e: { offset: { y: number } }) => {
        if (!admitted()) return;
        if (deps.mode.isAssistant) following.set(contactEndOffset - e.offset.y <= 8);
        deps.turnHandleObserver?.onScrollEnd(); events.onScrollEnd(e); historyScroll.onScrollEnd(); chrome.end(e);
        if (!deps.mode.isAssistant) following.set(chrome.atLatest());
      },
      onMomentumEnd: () => { if (admitted()) { deps.turnHandleObserver?.onMomentumEnd(); chrome.end(); } },
      onLoadMore: () => { if (admitted()) historyScroll.onLoadMore(); },
      onLoadMoreAtStart: () => { if (admitted()) historyScroll.onLoadMoreAtStart(); },
      onTouchStart: (e: Parameters<typeof historyScroll.onTouchStart>[0]) => { if (admitted()) { deps.speechFollow?.()?.onTouchStart(); historyScroll.onTouchStart(e); } },
      onTouchEnd: (e: Parameters<typeof historyScroll.onTouchEnd>[0]) => { if (admitted()) { deps.speechFollow?.()?.onTouchEnd(); historyScroll.onTouchEnd(e); } },
      onTouchCancel: () => { if (admitted()) { deps.speechFollow?.()?.onTouchEnd(); historyScroll.onTouchCancel(); } },
    };
  });

  // Follow-bottom mode & stable config references
  // A reader who left the latest end keeps their position: native end-following only serves a following reader,
  // otherwise its threshold re-captures anyone a layout change leaves near the end.
  const followBottom = computed(() => following() && !deps.searchOpen() && !deps.focusLoading() && (deps.busy() || deps.sending() || deps.sendDispatchActive() || deps.sendFlightPending() || deps.streamingCount() > 0 || deps.replyStatusDisplayed() || deps.editorFocused() || keyboardFrame().height > 0));
  const followBottomConfig = computed(() => (followBottom() ? FOLLOW_BOTTOM_ACTIVE : FOLLOW_BOTTOM_IDLE));

  // Keep transcript anchored at bottom when composer or keyboard grows while following.
  let prevComposer = untracked(composerHeight), prevKeyboard = untracked(() => keyboardFrame().height);
  effect(() => {
    const nextComposer = composerHeight(), nextKeyboard = keyboardFrame().height, grew = nextComposer > prevComposer || nextKeyboard > prevKeyboard;
    prevComposer = nextComposer; prevKeyboard = nextKeyboard;
    if (grew) untracked(() => { if (isLive() && !deps.searchOpen() && !deps.focusLoading() && !deps.sendFlightPending() && following()) transcriptRef()?.scrollToEnd({ animated: false }); });
  });

  function resumeLatest() {
    if (!deps.current() || !deps.active()) return;
    transcriptRef()?.scrollToEnd({ animated: true });
    following.set(true);
  }

  return Object.freeze({
    composerHeight, transcriptRef, bindTranscriptRef, transcriptViewportHeight: () => viewportHeight, transcriptScrollMetrics: () => scrollMetrics,
    readTranscriptMetrics, onListLayout, onContentSizeChange, bindHistoryOlderEdge, following, setFollowing,
    chromeState, chrome, footer, footerState, footerExperiment, beforeHistoryPresentationFlush: footer.beforeHistoryPresentationFlush,
    historyScroll, historyLoadingVisible, keepSessionHistorySlot, readingHold, holdReadingPosition, listHistoryEvents,
    followBottom, followBottomConfig, resumeLatest, atLatest: () => chrome.atLatest(), resetOnHostChange,
  });
}
export type ChatScrollController = ReturnType<typeof createChatScrollController>;
