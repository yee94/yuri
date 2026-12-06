import {
  cleanup,
  computed,
  effect,
  keyboardFrame,
  lifecycle,
  signal,
  untracked,
  type Accessor,
  type ListRef,
  type Signal,
  type ViewRef,
} from 'nsh';
import { createChatChromeState, createNativeChatChrome, type ChatChromeState } from './chat-chrome';
import type { ChatModeAdapter } from './chat-mode';
import {
  createNativeHistoryFooterController,
  type NativeHistoryFooterControllerSnapshot,
} from './history-footer-controller';
import type { NativeHistoryPresentation } from './history-presentation';
import { createNativeReadingHold } from './history-reading-hold';
import { createNativeHistoryScroll } from './history-scroll';
import type { PageOperation } from './page-operations';
import type { TranscriptViewport } from './send-flight-plan';

export type SpeechFollowHooks = {
  pause: () => void;
  onScroll: (event: Parameters<ReturnType<typeof createNativeHistoryScroll>['onScroll']>[0]) => void;
  onTouchStart: () => void;
  onTouchEnd: () => void;
};

export type ChatScrollControllerDeps = {
  mode: ChatModeAdapter;
  current: () => boolean;
  active: () => boolean;
  isRouteOnTop: () => boolean;
  operation: () => PageOperation | null;
  historyGeneration: () => number;
  bodyRowCount: () => number;
  historyKeys: () => readonly string[];
  historyIndexOf: (key: string) => number | undefined;
  more: () => boolean;
  loading: () => boolean;
  olderLoading: () => boolean;
  historyError: () => string;
  hasGap: () => boolean;
  streamState: () => string;
  loadOlder: (automatic: boolean) => Promise<void>;
  loadLatestMessages: () => Promise<void>;
  onLoadOlderError?: () => void;
  busy: () => boolean;
  sending: () => boolean;
  sendDispatchActive: () => boolean;
  sendFlightPending: () => boolean;
  cancelSendFlight?: () => void;
  streamingCount: () => number;
  replyStatusDisplayed: () => boolean;
  searchOpen: () => boolean;
  focusLoading: () => boolean;
  editorFocused: () => boolean;
  onReadHistory?: () => void;
  composerHeight?: Signal<number>;
  footerExperiment?: Signal<boolean>;
  footerContentKey: () => string;
  speechFollow?: () => SpeechFollowHooks | undefined;
  clearQuoteSelection?: () => void;
  /** Reports transcript scrolling to the reply footprint owner; it may be absent while that owner is still being created. */
  transcriptMotion?: {
    scrolled: (frame: { offset: number; contentHeight: number; viewportHeight: number } | null) => void;
    dragStart: () => void;
    dragEnd: () => void;
  };
  /** Override chrome factory for testing (defaults to createNativeChatChrome). */
  createChrome?: typeof createNativeChatChrome;
};

export type FollowBottomConfig = Readonly<{ autoscrollToBottomThreshold?: number }>;

export type ChatScrollController = Readonly<{
  composerHeight: Signal<number>;
  transcriptRef: Signal<ListRef | null>;
  transcriptViewportHeight: () => number;
  transcriptScrollMetrics: () => TranscriptViewport | null;
  readTranscriptMetrics: () => TranscriptViewport | null;
  onListLayout: (height: number) => void;
  bindHistoryOlderEdge: (node: ViewRef | null | undefined) => void;

  following: Signal<boolean>;
  setFollowing: (next: boolean) => void;

  chromeState: Signal<ChatChromeState>;
  chrome: ReturnType<typeof createNativeChatChrome>;

  footer: ReturnType<typeof createNativeHistoryFooterController>;
  footerState: Signal<NativeHistoryFooterControllerSnapshot>;
  footerExperiment: Signal<boolean>;
  beforeHistoryPresentationFlush: (next: NativeHistoryPresentation) => void;

  historyScroll: ReturnType<typeof createNativeHistoryScroll>;
  historyLoadingVisible: Signal<boolean>;
  keepSessionHistorySlot: Signal<boolean>;
  readingHold: ReturnType<typeof createNativeReadingHold>;
  holdReadingPosition: () => Promise<(() => void) | undefined>;

  listHistoryEvents: Accessor<{
    onScrollDragStart: (event: Parameters<ReturnType<typeof createNativeHistoryScroll>['onScrollDragStart']>[0]) => void;
    onScroll: (event: Parameters<ReturnType<typeof createNativeHistoryScroll>['onScroll']>[0]) => void;
    onScrollEnd: (event: { offset: { y: number } }) => void;
    onMomentumEnd: () => void;
    onLoadMore: () => void;
    onLoadMoreAtStart: () => void;
    onTouchStart: (event: Parameters<ReturnType<typeof createNativeHistoryScroll>['onTouchStart']>[0]) => void;
    onTouchEnd: (event: Parameters<ReturnType<typeof createNativeHistoryScroll>['onTouchEnd']>[0]) => void;
    onTouchCancel: () => void;
  }>;

  followBottom: Accessor<boolean>;
  followBottomConfig: Accessor<FollowBottomConfig>;

  resumeLatest: () => void;
  atLatest: () => boolean;
  resetOnHostChange: () => void;
}>;

/** Stable object references so native List only toggles follow-bottom mode on real state transitions. */
export const FOLLOW_BOTTOM_ACTIVE: FollowBottomConfig = Object.freeze({ autoscrollToBottomThreshold: 40 });
export const FOLLOW_BOTTOM_IDLE: FollowBottomConfig = Object.freeze({});

/**
 * Single-writer transcript scroll controller unifying follow-bottom, chrome docking,
 * history paging, reading-position hold, and keyboard/composer growth anchoring.
 */
export function createChatScrollController(deps: ChatScrollControllerDeps): ChatScrollController {
  const composerHeight = deps.composerHeight ?? signal(160);
  const transcriptRef = signal<ListRef | null>(null);
  let viewportHeight = 0;
  let scrollMetrics: TranscriptViewport | null = null;
  let historyOlderEdge: ViewRef | undefined;

  const following = signal(true);
  const setFollowing = (next: boolean) => {
    following.set(next);
  };
  let contactEndOffset = 0;

  function readTranscriptMetrics(): TranscriptViewport | null {
    if (scrollMetrics) return scrollMetrics;
    if (viewportHeight > 0 && deps.bodyRowCount() <= 1) {
      return { contentHeight: composerHeight() + 64, viewportHeight };
    }
    return null;
  }

  function onListLayout(height: number) {
    if (height > 0) viewportHeight = height;
  }

  function bindHistoryOlderEdge(node: ViewRef | null | undefined) {
    historyOlderEdge = node ?? undefined;
  }

  // History footer measurement controller
  const footerExperiment = deps.footerExperiment ?? signal(false);
  const footer = createNativeHistoryFooterController({
    current: () => deps.current() && deps.isRouteOnTop() && lifecycle() === 'active',
    changed: value => footerState.set(value),
  });
  const footerState = signal(footer.snapshot());
  cleanup(footer.dispose);

  effect(() => {
    deps.current();
    deps.isRouteOnTop();
    lifecycle();
    untracked(footer.syncActivity);
  });
  effect(() => {
    const enabled = footerExperiment();
    untracked(() => {
      footer.setEnabled(enabled);
    });
  });
  effect(() => {
    const contentKey = deps.footerContentKey();
    untracked(() => footer.setContentKey(contentKey));
  });

  // Chrome dock & collapse controller
  const chromeState = signal(createChatChromeState());
  const chrome = (deps.createChrome ?? createNativeChatChrome)(value => chromeState.set(value), deps.onReadHistory);

  effect(() => {
    if (!deps.current() || !deps.active() || lifecycle() !== 'active') {
      untracked(() => chrome.end());
    }
  });

  // Footer event capture keyed by eventGeneration
  let footerEventGeneration = -1;
  let footerEventSource: ReturnType<typeof footer.captureEvents> | undefined;
  const footerEvents = computed(() => {
    const generation = footerState().eventGeneration;
    return untracked(() => {
      if (!footerEventSource || generation !== footerEventGeneration) {
        footerEventGeneration = generation;
        footerEventSource = footer.captureEvents();
      }
      return footerEventSource;
    });
  });

  // History pagination & older-edge detection
  const keepSessionHistorySlot = signal(false);
  effect(() => {
    if (deps.mode.isSession && deps.more()) keepSessionHistorySlot.set(true);
  });
  const historyLoadingVisible = signal(false);

  const historyScroll = createNativeHistoryScroll({
    current: () => deps.current() && deps.active() && lifecycle() === 'active',
    loading: () => deps.olderLoading(),
    more: deps.more,
    error: deps.historyError,
    loadOlder: async automatic => {
      const operation = deps.operation();
      await deps.loadOlder(automatic);
      if (operation?.current() && deps.historyError()) deps.onLoadOlderError?.();
    },
    onLoadingVisible: visible => historyLoadingVisible.set(visible),
    loadLatest: () => {
      if (deps.loading() || deps.olderLoading()) return Promise.resolve();
      footerEvents().onLatest();
      // NSH raises this as soon as the reader leaves the newest rows; a live, contiguous window has nothing newer to read.
      if (!deps.hasGap() && deps.streamState() === 'live') return Promise.resolve();
      return deps.loadLatestMessages();
    },
    atOlderEdge: async () => {
      const list = transcriptRef();
      const edge = historyOlderEdge;
      if (!list || !edge) return false;
      const [viewport, marker] = await Promise.all([list.measure(), edge.measure()]);
      return list === transcriptRef()
        && edge === historyOlderEdge
        && !!viewport
        && !!marker
        && viewport.bounds.size.height > 0
        && marker.pagePosition.y >= viewport.pagePosition.y - 1
        && marker.pagePosition.y < viewport.pagePosition.y + viewport.bounds.size.height;
    },
  });

  // An older page commits only at rest, and the reader's row stays where it was across the commit.
  const readingHold = createNativeReadingHold({
    list: transcriptRef,
    keys: deps.historyKeys,
    indexOf: deps.historyIndexOf,
    atLatest: () => chrome.atLatest(),
    pinEdge: historyScroll.atRequestedOlderEdge,
    interaction: historyScroll.interaction,
    idle: historyScroll.idle,
  });

  async function holdReadingPosition() {
    do {
      const rest = historyScroll.waitForRest();
      if (rest) await rest;
      const afterCommit = await readingHold.prepare();
      if (historyScroll.idle()) return afterCommit;
    } while (deps.current() && deps.active());
  }

  function resetOnHostChange() {
    scrollMetrics = null;
    deps.transcriptMotion?.scrolled(null);
    untracked(chrome.reset);
  }

  effect(() => {
    deps.historyGeneration();
    resetOnHostChange();
  });
  effect(() => {
    if (!deps.current() || !deps.active() || lifecycle() !== 'active') {
      historyScroll.reset();
      readingHold.cancel();
    }
  });
  cleanup(() => {
    historyScroll.reset();
    readingHold.cancel();
  });

  // Single scroll/touch dispatcher for the transcript List
  const listHistoryEvents = computed(() => {
    const events = footerEvents();
    const generation = footerState().eventGeneration;
    const admitted = () =>
      generation === footerState().eventGeneration
      && deps.current()
      && deps.active()
      && lifecycle() === 'active';
    return {
      onScrollDragStart: (event: Parameters<typeof historyScroll.onScrollDragStart>[0]) => {
        if (!admitted()) return;
        deps.clearQuoteSelection?.();
        deps.speechFollow?.()?.pause();
        following.set(false);
        deps.transcriptMotion?.dragStart();
        if (deps.sendFlightPending()) deps.cancelSendFlight?.();
        events.onScrollDragStart(event);
        historyScroll.onScrollDragStart(event);
        chrome.begin(event);
      },
      onScroll: (event: Parameters<typeof historyScroll.onScroll>[0]) => {
        if (!admitted()) return;
        if (event.size.height > 0) {
          viewportHeight = event.size.height;
          scrollMetrics = { contentHeight: event.contentSize.height, viewportHeight: event.size.height };
          deps.transcriptMotion?.scrolled({ offset: event.offset.y, ...scrollMetrics });
        }
        deps.speechFollow?.()?.onScroll(event);
        if (deps.mode.isAssistant) {
          contactEndOffset = Math.max(0, event.contentSize.height - event.size.height);
        }
        events.onScroll(event);
        historyScroll.onScroll(event);
        chrome.scroll(event);
      },
      onScrollEnd: (event: { offset: { y: number } }) => {
        if (!admitted()) return;
        if (deps.mode.isAssistant) {
          following.set(contactEndOffset - event.offset.y <= 8);
        }
        deps.transcriptMotion?.dragEnd();
        events.onScrollEnd(event);
        historyScroll.onScrollEnd();
        chrome.end(event);
        if (!deps.mode.isAssistant) {
          following.set(chrome.atLatest());
        }
      },
      onMomentumEnd: () => {
        if (admitted()) chrome.end();
      },
      onLoadMore: () => {
        if (admitted()) historyScroll.onLoadMore();
      },
      onLoadMoreAtStart: () => {
        if (admitted()) historyScroll.onLoadMoreAtStart();
      },
      onTouchStart: (event: Parameters<typeof historyScroll.onTouchStart>[0]) => {
        if (!admitted()) return;
        deps.speechFollow?.()?.onTouchStart();
        historyScroll.onTouchStart(event);
      },
      onTouchEnd: (event: Parameters<typeof historyScroll.onTouchEnd>[0]) => {
        if (!admitted()) return;
        deps.speechFollow?.()?.onTouchEnd();
        historyScroll.onTouchEnd(event);
      },
      onTouchCancel: () => {
        if (!admitted()) return;
        deps.speechFollow?.()?.onTouchEnd();
        historyScroll.onTouchCancel();
      },
    };
  });

  // Follow-bottom mode & stable config references
  // A reader who left the latest end keeps their position: native end-following only serves a following reader,
  // otherwise its threshold re-captures anyone a layout change leaves near the end.
  const followBottom = computed(() =>
    following()
    && !deps.searchOpen()
    && !deps.focusLoading()
    && (deps.busy()
      || deps.sending()
      || deps.sendDispatchActive()
      || deps.sendFlightPending()
      || deps.streamingCount() > 0
      || deps.replyStatusDisplayed()
      || deps.editorFocused()
      || keyboardFrame().height > 0),
  );
  const followBottomConfig = computed(() => (followBottom() ? FOLLOW_BOTTOM_ACTIVE : FOLLOW_BOTTOM_IDLE));

  // Keep transcript anchored at bottom when composer or keyboard grows while following.
  let previousComposerHeight = untracked(composerHeight);
  let previousKeyboardHeight = untracked(() => keyboardFrame().height);
  effect(() => {
    const nextComposerHeight = composerHeight();
    const nextKeyboardHeight = keyboardFrame().height;
    const composerGrew = nextComposerHeight > previousComposerHeight;
    const keyboardGrew = nextKeyboardHeight > previousKeyboardHeight;
    previousComposerHeight = nextComposerHeight;
    previousKeyboardHeight = nextKeyboardHeight;
    if (!composerGrew && !keyboardGrew) return;
    untracked(() => {
      if (!deps.current() || !deps.active() || lifecycle() !== 'active') return;
      if (deps.searchOpen() || deps.focusLoading()) return;
      if (deps.sendFlightPending()) return;
      if (!following()) return;
      transcriptRef()?.scrollToEnd({ animated: false });
    });
  });

  function resumeLatest() {
    if (!deps.current() || !deps.active()) return;
    transcriptRef()?.scrollToEnd({ animated: true });
    following.set(true);
  }

  const atLatest = () => chrome.atLatest();

  return Object.freeze({
    composerHeight,
    transcriptRef,
    transcriptViewportHeight: () => viewportHeight,
    transcriptScrollMetrics: () => scrollMetrics,
    readTranscriptMetrics,
    onListLayout,
    bindHistoryOlderEdge,
    following,
    setFollowing,
    chromeState,
    chrome,
    footer,
    footerState,
    footerExperiment,
    beforeHistoryPresentationFlush: footer.beforeHistoryPresentationFlush,
    historyScroll,
    historyLoadingVisible,
    keepSessionHistorySlot,
    readingHold,
    holdReadingPosition,
    listHistoryEvents,
    followBottom,
    followBottomConfig,
    resumeLatest,
    atLatest,
    resetOnHostChange,
  });
}
