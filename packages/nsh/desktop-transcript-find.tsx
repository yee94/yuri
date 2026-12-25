import {
  batch,
  cleanup,
  computed,
  effect,
  keymap,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  type InputRef,
  type ListRef,
  type ScrollEvent,
  type ViewRef,
} from 'nsh';
import { Button, Input } from 'nsh/base';
import type { TextViewDocument } from 'nsh/base';
import { bindDesktopEscapeBlocker } from './desktop-abort-escape';
import { DESKTOP_BTN_TRANSITION, DESKTOP_ICON_SPRING_ACTIVE_STYLE } from './desktop-motion';
import {
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopColorWithAlpha,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassPillStyle,
  desktopPalette,
} from './desktop-theme';
import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import { Icon } from './Icon';
import { t } from './i18n';
import { parseNativeMessageMarkdown } from './message-text';
import type { NativeBodyRow } from './transcript-body-model';
import {
  buildRowSearchHighlightMap,
  makeTranscriptFindAnchorKey,
  searchTranscriptDetailed,
  stepTranscriptSearchIndex,
  type TranscriptRowSearchHighlight,
  type TranscriptSearchDetailedHit,
} from './transcript-search';

const EMPTY_HITS: readonly TranscriptSearchDetailedHit[] = [];
const EMPTY_HIGHLIGHT_MAP: ReadonlyMap<string, TranscriptRowSearchHighlight> = new Map();
const MAX_ANCHOR_ALIGN_ATTEMPTS = 4;
const PROGRAMMATIC_SCROLL_GUARD_MS = 450;

export interface DesktopTranscriptFindDeps {
  rows: () => readonly NativeBodyRow[];
  isContact: () => boolean;
  listRef: () => Pick<ListRef, 'measure' | 'scrollTo' | 'scrollToIndex'> | null | undefined;
  indexOf: (rowKey: string) => number | undefined;
  topInset: () => number;
  bottomInset: () => number;
  ensureMessageWindowed?: (messageID: string) => void;
  getScrollMetrics?: () => { y: number; maxY: number } | null;
  onBeforeScroll?: () => void;
  isComposerFocused?: () => boolean;
  restoreComposerFocus?: () => void;
  parseMarkdown?: (markdown: string) => TextViewDocument | null;
}

export type DesktopTranscriptFindController = ReturnType<typeof createDesktopTranscriptFind>;

/**
 * Single-owner in-session Cmd/Ctrl+F search controller for `DesktopChat`.
 * Zero background scanning while closed; sparse row highlight map so non-matching rows stay untouched;
 * two-stage virtual-row + inline-anchor scrolling that yields immediately on manual user scroll.
 */
export function createDesktopTranscriptFind(deps: DesktopTranscriptFindDeps) {
  const open = signal(false);
  const query = signal('');
  const selectedIndex = signal(0);
  const navigationRevision = signal(0);
  const focusTick = signal(0);
  const programmaticScroll = signal(false);

  const anchors = new Map<string, ViewRef>();
  let restoreFocusOnClose = false;
  let scrollY = 0;
  let maxScrollY = Infinity;
  let hasObservedScroll = false;
  let scrollRevision = 0;
  let pendingAlign: {
    anchorKey: string;
    animated: boolean;
    attempts: number;
    waitScrollRevision: number | null;
  } | null = null;
  let alignFrame: number | undefined;
  let alignTimer: ReturnType<typeof setTimeout> | undefined;
  let guardTimer: ReturnType<typeof setTimeout> | undefined;
  let alignTicket = 0;
  let disposed = false;

  const clearPendingAlign = () => {
    alignTicket++;
    pendingAlign = null;
    if (alignFrame !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(alignFrame);
    }
    alignFrame = undefined;
    if (alignTimer !== undefined) {
      clearTimeout(alignTimer);
      alignTimer = undefined;
    }
  };

  const clearProgrammaticGuard = () => {
    if (guardTimer !== undefined) {
      clearTimeout(guardTimer);
      guardTimer = undefined;
    }
    if (untracked(programmaticScroll)) programmaticScroll.set(false);
  };

  const armProgrammaticGuard = () => {
    if (guardTimer !== undefined) clearTimeout(guardTimer);
    programmaticScroll.set(true);
    guardTimer = setTimeout(() => {
      guardTimer = undefined;
      if (!disposed) programmaticScroll.set(false);
    }, PROGRAMMATIC_SCROLL_GUARD_MS);
  };

  const resolveCurrentScroll = (): { y: number; maxY: number } => {
    if (hasObservedScroll) return { y: scrollY, maxY: maxScrollY };
    const fallback = deps.getScrollMetrics?.();
    if (fallback) return fallback;
    return { y: scrollY, maxY: maxScrollY };
  };

  const runAlignAttempt = (ticket: number) => {
    if (disposed || ticket !== alignTicket || !pendingAlign) return;
    const target = pendingAlign;
    const vp = deps.listRef();
    const anchor = anchors.get(target.anchorKey);
    if (!vp || !anchor) return;

    const revBeforeMeasure = scrollRevision;
    void Promise.all([vp.measure(), anchor.measure()])
      .then(([bounds, loc]) => {
        if (disposed || ticket !== alignTicket || pendingAlign !== target) return;
        if (!bounds || !loc) {
          if (target.attempts < MAX_ANCHOR_ALIGN_ATTEMPTS) {
            target.attempts++;
            scheduleAlign(ticket, 24);
          } else {
            pendingAlign = null;
          }
          return;
        }
        // If another scroll commit landed mid-measure, re-measure on the settled offset.
        if (scrollRevision !== revBeforeMeasure && target.attempts < MAX_ANCHOR_ALIGN_ATTEMPTS) {
          target.attempts++;
          scheduleAlign(ticket, 16);
          return;
        }
        const viewportHeight = bounds.bounds.size.height;
        if (viewportHeight <= 0) {
          pendingAlign = null;
          return;
        }
        const topSafe = Math.max(0, deps.topInset());
        const bottomSafe = Math.max(0, deps.bottomInset());
        const usableHeight = Math.max(64, viewportHeight - topSafe - bottomSafe);
        const anchorTop = loc.pagePosition.y - bounds.pagePosition.y;
        const desiredTop = topSafe + usableHeight * 0.4;
        const delta = anchorTop - desiredTop;

        if (Math.abs(delta) > 4) {
          const { y, maxY } = resolveCurrentScroll();
          const nextY = Math.min(maxY, Math.max(0, y + delta));
          if (Math.abs(nextY - y) > 1) {
            armProgrammaticGuard();
            vp.scrollTo({ y: nextY, animated: target.animated && !untracked(reduceMotion) });
          }
        }
        pendingAlign = null;
      })
      .catch(() => {
        if (pendingAlign === target) pendingAlign = null;
      });
  };

  const scheduleAlign = (ticket: number, delayMs = 0) => {
    if (disposed || ticket !== alignTicket || !pendingAlign) return;
    if (alignFrame !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(alignFrame);
      alignFrame = undefined;
    }
    if (alignTimer !== undefined) {
      clearTimeout(alignTimer);
      alignTimer = undefined;
    }
    const fire = () => {
      if (disposed || ticket !== alignTicket || !pendingAlign) return;
      if (typeof requestAnimationFrame === 'function') {
        alignFrame = requestAnimationFrame(() => {
          alignFrame = undefined;
          runAlignAttempt(ticket);
        });
      } else {
        runAlignAttempt(ticket);
      }
    };
    if (delayMs > 0) {
      alignTimer = setTimeout(() => {
        alignTimer = undefined;
        fire();
      }, delayMs);
    } else {
      fire();
    }
  };

  const reportAnchor = (view: ViewRef | null, key: string) => {
    if (view) anchors.set(key, view);
    else anchors.delete(key);
    if (view && pendingAlign && pendingAlign.anchorKey === key) {
      // Wait briefly if scrollToIndex just ran so native onScroll updates `scrollY` before measuring.
      const waitingForScroll =
        pendingAlign.waitScrollRevision !== null && scrollRevision === pendingAlign.waitScrollRevision;
      scheduleAlign(alignTicket, waitingForScroll ? 32 : 0);
    }
  };

  const hits = computed<readonly TranscriptSearchDetailedHit[]>(() => {
    if (!open()) return EMPTY_HITS;
    const q = query();
    if (!q.trim()) return EMPTY_HITS;
    return searchTranscriptDetailed(deps.rows(), q, {
      contact: deps.isContact(),
      parseMarkdown: deps.parseMarkdown ?? parseNativeMessageMarkdown,
    });
  });

  const activeIndex = computed(() => {
    const total = hits().length;
    return total > 0 ? Math.min(Math.max(0, selectedIndex()), total - 1) : 0;
  });

  const activeHit = computed<TranscriptSearchDetailedHit | null>(() => hits()[activeIndex()] ?? null);

  const rowHighlightMap = computed<ReadonlyMap<string, TranscriptRowSearchHighlight>>(() => {
    if (!open()) return EMPTY_HIGHLIGHT_MAP;
    return buildRowSearchHighlightMap(
      hits(),
      query(),
      activeIndex(),
      navigationRevision(),
      reportAnchor,
    );
  });

  const revealHit = (hit: TranscriptSearchDetailedHit | null, navRev: number, allowSmooth: boolean) => {
    clearPendingAlign();
    if (!hit) return;
    deps.onBeforeScroll?.();
    deps.ensureMessageWindowed?.(hit.messageID);

    const anchorKey = makeTranscriptFindAnchorKey(hit.rowKey, hit.partKey, hit.partOccurrence, navRev);
    const vp = deps.listRef();
    if (!vp) return;

    const ticket = ++alignTicket;
    const existingAnchor = anchors.get(anchorKey);
    if (existingAnchor) {
      pendingAlign = { anchorKey, animated: allowSmooth, attempts: 0, waitScrollRevision: null };
      scheduleAlign(ticket, 0);
      return;
    }

    const idx = deps.indexOf(hit.rowKey) ?? hit.rowIndex;
    if (idx !== undefined && idx >= 0) {
      armProgrammaticGuard();
      const revAtScroll = scrollRevision;
      pendingAlign = { anchorKey, animated: false, attempts: 0, waitScrollRevision: revAtScroll };
      vp.scrollToIndex({ index: idx, animated: false, viewPosition: 0.5 });
      // Also schedule a fallback attempt in case the row was already mounted and anchor mounts synchronously.
      scheduleAlign(ticket, 40);
    }
  };

  const openFind = () => {
    if (untracked(open)) {
      focusTick.set(untracked(focusTick) + 1);
      return;
    }
    restoreFocusOnClose = deps.isComposerFocused?.() === true;
    batch(() => {
      open.set(true);
      focusTick.set(untracked(focusTick) + 1);
    });
    const currentHit = untracked(activeHit);
    if (currentHit) {
      const nextRev = untracked(navigationRevision) + 1;
      navigationRevision.set(nextRev);
      revealHit(currentHit, nextRev, false);
    }
  };

  const closeFind = (restoreFocus = true) => {
    const wasOpen = untracked(open);
    const shouldRestore = restoreFocus && restoreFocusOnClose;
    restoreFocusOnClose = false;
    clearPendingAlign();
    clearProgrammaticGuard();
    anchors.clear();
    if (wasOpen) {
      batch(() => {
        open.set(false);
        query.set('');
        selectedIndex.set(0);
      });
    }
    if (shouldRestore) {
      deps.restoreComposerFocus?.();
    }
  };

  const setQuery = (next: string) => {
    const nextRev = untracked(navigationRevision) + 1;
    batch(() => {
      query.set(next);
      selectedIndex.set(0);
      navigationRevision.set(nextRev);
    });
    const firstHit = untracked(hits)[0] ?? null;
    revealHit(firstHit, nextRev, false);
  };

  const step = (delta: -1 | 1) => {
    const list = untracked(hits);
    if (!list.length) return;
    const prevHit = untracked(activeHit);
    const nextIdx = stepTranscriptSearchIndex(untracked(activeIndex), list.length, delta);
    const nextHit = list[nextIdx] ?? null;
    const nextRev = untracked(navigationRevision) + 1;
    batch(() => {
      selectedIndex.set(nextIdx);
      navigationRevision.set(nextRev);
    });
    const sameRow = Boolean(prevHit && nextHit && prevHit.rowKey === nextHit.rowKey);
    revealHit(nextHit, nextRev, sameRow);
  };

  const onScroll = (e: Pick<ScrollEvent, 'offset' | 'contentSize' | 'size'>) => {
    scrollY = Math.max(0, e.offset.y);
    maxScrollY = Math.max(0, e.contentSize.height - e.size.height);
    hasObservedScroll = true;
    scrollRevision++;
    if (pendingAlign && pendingAlign.waitScrollRevision !== null && scrollRevision > pendingAlign.waitScrollRevision) {
      pendingAlign.waitScrollRevision = null;
      if (anchors.has(pendingAlign.anchorKey)) {
        scheduleAlign(alignTicket, 0);
      }
    }
  };

  const onUserScroll = () => {
    if (pendingAlign) clearPendingAlign();
    clearProgrammaticGuard();
  };

  cleanup(() => {
    disposed = true;
    clearPendingAlign();
    clearProgrammaticGuard();
    anchors.clear();
  });

  return {
    open,
    query,
    hits,
    total: () => hits().length,
    activeIndex,
    activeHit,
    focusTick,
    isProgrammaticScroll: () => programmaticScroll(),
    rowHighlight: (rowKey: string): TranscriptRowSearchHighlight | undefined => rowHighlightMap().get(rowKey),
    openFind,
    closeFind,
    setQuery,
    step,
    onScroll,
    onUserScroll,
  };
}

export interface DesktopTranscriptFindBarProps {
  controller: Pick<DesktopTranscriptFindController, 'open' | 'focusTick' | 'query' | 'setQuery' | 'step' | 'closeFind' | 'total' | 'activeIndex'>;
  file?: boolean;
  acceptsKeys?: () => boolean;
  windowId: string;
  active: () => boolean;
  topOffset: () => number;
  rightReserve: () => number;
  viewportWidth?: () => number;
  miniChat?: boolean;
}

/**
 * Shared desktop find bar for the conversation and file editor.
 */
export function DesktopTranscriptFindBar(props: DesktopTranscriptFindBarProps) {
  const p = () => desktopPalette();
  const composing = signal(false);
  const id = props.file ? 'desktop-file-find' : 'desktop-transcript-find';
  const label = () => t(props.file ? 'filesView.editor.findInFile' : 'chat.find.label');
  const acceptsKeys = () => props.controller.open() && props.active() && (props.acceptsKeys?.() ?? true);
  let inputRef: InputRef | null = null;

  const focusAndSelect = () => {
    if (!inputRef) return;
    inputRef.focus();
    const len = untracked(props.controller.query).length;
    if (len > 0) inputRef.setSelection(0, len);
  };

  // Re-focus and select query text when user presses Cmd+F while already open.
  effect(() => {
    const isOpen = props.controller.open();
    props.controller.focusTick();
    if (!isOpen || !props.active()) return;
    untracked(() => {
      if (inputRef) {
        focusAndSelect();
      }
    });
  });

  bindDesktopEscapeBlocker(
    () => props.windowId,
    acceptsKeys,
  );

  // Register local find navigation shortcuts while open.
  effect(() => {
    if (!acceptsKeys() || !desktopWindowAcceptsKeys()) return;
    const isSecondaryOrMini = props.miniChat === true || props.windowId !== 'main';
    const keyOpts = isSecondaryOrMini
      ? { when: 'always' as const, overFocused: true, scope: 'window' as const }
      : { when: 'always' as const, overFocused: true };
    const unbinds = [
      keymap.bind(
        'escape',
        () => {
          if (untracked(composing)) return;
          props.controller.closeFind(true);
        },
        keyOpts,
      ),
      keymap.bind(
        'shift+enter',
        () => {
          if (untracked(composing)) return;
          props.controller.step(-1);
        },
        { ...keyOpts, repeat: true },
      ),
      keymap.bind(
        'mod+g',
        () => {
          props.controller.step(1);
        },
        { ...keyOpts, repeat: true },
      ),
      keymap.bind(
        'mod+shift+g',
        () => {
          props.controller.step(-1);
        },
        { ...keyOpts, repeat: true },
      ),
    ];
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  const hasQuery = () => (props.file ? props.controller.query() : props.controller.query().trim()).length > 0;
  const total = props.controller.total;
  const noMatches = () => hasQuery() && total() === 0;
  const countText = () =>
    t('chat.find.count', {
      current: total() > 0 ? props.controller.activeIndex() + 1 : 0,
      total: total(),
    });

  const iconBtnStyle = (disabled = false) => ({
    width: 24,
    height: 24,
    minWidth: 24,
    minHeight: 24,
    borderRadius: 7,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    opacity: disabled ? 0.32 : 1,
    ...DESKTOP_BTN_TRANSITION,
  });

  const barWidth = () => {
    const vp = props.viewportWidth?.() ?? 0;
    const avail = vp > 0 ? vp - props.rightReserve() - 32 : 316;
    return Math.min(316, Math.max(220, Math.floor(avail)));
  };

  return (
    <If when={props.controller.open()}>
      <View
        testID={`${id}-bar`}
        accessibilityLabel={label()}
        style={{
          position: 'absolute',
          top: props.topOffset(),
          right: 16 + props.rightReserve(),
          width: barWidth(),
          ...(props.file ? { maxWidth: '94%' as const } : {}),
          height: 36,
          zIndex: 24,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 4,
          paddingLeft: 10,
          paddingRight: 5,
          ...desktopGlassPillStyle(12),
          ...(reduceMotion() ? {} : DESKTOP_GLASS_POPOVER_TRANSITION),
        }}
      >
        <Icon
          name="search"
          size={13}
          color={noMatches() ? p().error : p().mutedForeground}
        />
        <Input
          ref={node => {
            inputRef = node;
            if (node && untracked(props.controller.open) && untracked(props.active)) {
              focusAndSelect();
            }
          }}
          testID={`${id}-input`}
          value={props.controller.query()}
          placeholder={label()}
          accessibilityLabel={label()}
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          submitBehavior="submit"
          style={{
            flex: 1,
            minWidth: 0,
            height: 28,
            fontSize: 12.5,
            paddingHorizontal: 2,
            borderWidth: 0,
            backgroundColor: 'transparent',
            color: p().foreground,
            placeholderColor: desktopColorWithAlpha(p().mutedForeground, 0.72),
            caretColor: p().foreground,
          }}
          onCompositionChange={e => composing.set(e.composing)}
          onChange={e => props.controller.setQuery(e.value)}
          onSubmit={() => {
            if (!untracked(composing)) props.controller.step(1);
          }}
        />
        <If when={hasQuery()}>
          <Text
            testID={`${id}-count`}
            style={{
              fontSize: 11,
              fontVariant: ['tabular-nums'],
              paddingHorizontal: 3,
              color: noMatches() ? p().error : p().mutedForeground,
              flexShrink: 0,
            }}
          >
            {countText()}
          </Text>
        </If>
        <View
          accessible={false}
          style={{
            width: 1,
            height: 14,
            marginHorizontal: 1,
            backgroundColor: desktopGlassDividerColor(),
            flexShrink: 0,
          }}
        />
        <Button
          testID={`${id}-prev`}
          disabled={total() === 0}
          accessibilityLabel={t('chat.find.previous')}
          tooltip={t('chat.find.previous')}
          style={iconBtnStyle(total() === 0)}
          hoverStyle={total() === 0 ? undefined : { backgroundColor: desktopGlassHoverFill() }}
          activeStyle={total() === 0 ? undefined : DESKTOP_ICON_SPRING_ACTIVE_STYLE}
          onPress={() => props.controller.step(-1)}
        >
          <Icon name="arrow-up-s" size={14} color={p().foreground} />
        </Button>
        <Button
          testID={`${id}-next`}
          disabled={total() === 0}
          accessibilityLabel={t('chat.find.next')}
          tooltip={t('chat.find.next')}
          style={iconBtnStyle(total() === 0)}
          hoverStyle={total() === 0 ? undefined : { backgroundColor: desktopGlassHoverFill() }}
          activeStyle={total() === 0 ? undefined : DESKTOP_ICON_SPRING_ACTIVE_STYLE}
          onPress={() => props.controller.step(1)}
        >
          <Icon name="arrow-down-s" size={14} color={p().foreground} />
        </Button>
        <Button
          testID={`${id}-close`}
          accessibilityLabel={t('chat.find.close')}
          tooltip={t('chat.find.close')}
          style={iconBtnStyle(false)}
          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
          activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
          onPress={() => props.controller.closeFind(true)}
        >
          <Icon name="close" size={13} color={p().mutedForeground} />
        </Button>
      </View>
    </If>
  );
}
