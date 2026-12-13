import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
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
  type MouseEvent,
  type WheelEvent,
} from 'nsh';
import { Button, type TextViewStyles } from 'nsh/base';
import {
  computeWheelStepDelta,
  PROMPT_NAV_CAROUSEL_INTERVAL_MS,
  PROMPT_NAV_GUTTER_LEFT_OFFSET_PX,
  PROMPT_NAV_GUTTER_NARROW_WIDTH_PX,
  PROMPT_NAV_GUTTER_WIDTH_PX,
  PROMPT_NAV_MAX_VISIBLE_TICKS,
  PROMPT_NAV_PANEL_HIDE_DELAY_MS,
  PROMPT_NAV_TICK_FOCUS_WIDTH_PX,
  PROMPT_NAV_TICK_OVERSCAN,
  PROMPT_NAV_TICK_PITCH_PX,
  resolvePromptCarouselDirection,
  resolvePromptNarrowGutter,
  resolvePromptPrependAdjustment,
  resolvePromptPreviewCardTop,
  resolvePromptRelativeIndex,
  resolvePromptTickWidth,
  resolvePromptWindowStart,
  type DesktopPromptEntry,
} from './desktop-prompt-navigator-core';
import { DESKTOP_BTN_TRANSITION, DesktopSpinner } from './desktop-motion';
import { useDesktopWindowActions } from './desktop-state';
import {
  desktopColorWithAlpha,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import { createTimeout } from './kit';
import { nativeMessageReferenceContext, type NativeMessageReferenceSession } from './message-references';
import { NativeMessageText } from './message-text';

const PREVIEW_CARD_FALLBACK_HEIGHT = 84;
const LOAD_MORE_BUTTON_HEIGHT_AND_GAP = 26;
const REPLY_MARKDOWN_OPTIONS = { links: false, html: false, math: true };
const PROMPT_MARKDOWN_OPTIONS = { links: false, html: false, math: true };

export type DesktopPromptNavigatorRailProps = {
  entries: () => readonly DesktopPromptEntry[];
  visibleTurnIds: () => ReadonlySet<string>;
  activeTurnId: () => string | null;
  canLoadEarlier: () => boolean;
  isLoadingOlder: () => boolean;
  onLoadEarlier: () => void;
  onSelectTurn: (turnId: string) => void;
  viewportWidth: () => number;
  viewportHeight: () => number;
  maxColumnWidth: () => number;
  workStatusReserve?: () => number;
  topInset: () => number;
  bottomInset: () => number;
  active: () => boolean;
  sessions?: () => readonly NativeMessageReferenceSession[];
};

type VisibleTickSlot = {
  index: number;
  entry: DesktopPromptEntry;
};

export function DesktopPromptNavigatorRail(props: DesktopPromptNavigatorRailProps) {
  const { desktopSetPromptNavigatorPanelOpen, desktopState } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const highlightedIndex = signal<number | null>(null);
  const windowStart = signal(0);
  const suppressTapeTransition = signal(false);
  const previewCardHeight = signal(PREVIEW_CARD_FALLBACK_HEIGHT);
  const loadMoreHovered = signal(false);

  const hideTimer = createTimeout();
  const transitionResetTimer = createTimeout();
  let carouselInterval: ReturnType<typeof setInterval> | null = null;
  let carouselDir: -1 | 0 | 1 = 0;
  let pointerLocalY: number | null = null;
  let wheelRemainder = 0;

  const visibleCount = computed(() => Math.min(props.entries().length, PROMPT_NAV_MAX_VISIBLE_TICKS));
  const maxWindowStart = computed(() => Math.max(0, props.entries().length - visibleCount()));
  const clampedWindowStart = computed(() => Math.min(windowStart(), maxWindowStart()));
  const windowEnd = computed(() => clampedWindowStart() + visibleCount());
  const hasMoreAbove = computed(() => clampedWindowStart() > 0);
  const hasMoreBelow = computed(() => windowEnd() < props.entries().length);
  const gutterHeight = computed(() => visibleCount() * PROMPT_NAV_TICK_PITCH_PX);
  const isNarrowGutter = computed(() =>
    resolvePromptNarrowGutter(props.viewportWidth(), props.maxColumnWidth(), props.workStatusReserve?.() ?? 0),
  );
  const hitWidth = computed(() =>
    isNarrowGutter() && highlightedIndex() === null ? PROMPT_NAV_GUTTER_NARROW_WIDTH_PX : PROMPT_NAV_GUTTER_WIDTH_PX,
  );

  const activeIndex = computed(() => {
    const id = props.activeTurnId();
    if (!id) return -1;
    return props.entries().findIndex(entry => entry.turnId === id);
  });

  function stopCarousel() {
    carouselDir = 0;
    if (carouselInterval !== null) {
      clearInterval(carouselInterval);
      carouselInterval = null;
    }
  }

  function cancelScheduledHide() {
    hideTimer.clear();
  }

  function scheduleHide() {
    cancelScheduledHide();
    hideTimer.schedule(() => {
      if (!untracked(desktopState.promptNavigatorPanelOpen)) {
        highlightedIndex.set(null);
      }
    }, PROMPT_NAV_PANEL_HIDE_DELAY_MS);
  }

  cleanup(() => {
    stopCarousel();
    hideTimer.clear();
    transitionResetTimer.clear();
    if (untracked(desktopState.promptNavigatorPanelOpen)) {
      desktopSetPromptNavigatorPanelOpen(false);
    }
  });

  function ensureWindowContains(index: number) {
    const total = untracked(props.entries).length;
    const next = resolvePromptWindowStart(untracked(windowStart), total, index, 'contain');
    if (next !== untracked(windowStart)) {
      windowStart.set(next);
    }
  }

  // Shift window & highlight on older-history prepend without playing a slide transition.
  let prevFirstTurnId: string | undefined = untracked(props.entries)[0]?.turnId;
  let prevLength = untracked(props.entries).length;
  effect(() => {
    const list = props.entries();
    const adj = resolvePromptPrependAdjustment(
      prevFirstTurnId,
      prevLength,
      list,
      untracked(windowStart),
      untracked(highlightedIndex),
    );
    prevFirstTurnId = list[0]?.turnId;
    prevLength = list.length;
    if (adj.shifted) {
      batch(() => {
        suppressTapeTransition.set(true);
        windowStart.set(adj.windowStart);
        highlightedIndex.set(adj.highlightedIndex);
      });
      transitionResetTimer.schedule(() => suppressTapeTransition.set(false), 32);
    } else if (list.length > 0) {
      const curHighlight = untracked(highlightedIndex);
      if (curHighlight !== null && curHighlight >= list.length) {
        highlightedIndex.set(list.length - 1);
      }
    } else if (untracked(highlightedIndex) !== null) {
      highlightedIndex.set(null);
    }
  });

  // While idle, glide the tape so the active prompt stays centered.
  effect(() => {
    const hi = highlightedIndex();
    const activeIdx = activeIndex();
    const total = props.entries().length;
    if (hi !== null || total === 0) return;
    const target = activeIdx >= 0 ? activeIdx : total - 1;
    const next = resolvePromptWindowStart(untracked(windowStart), total, target, 'center');
    if (next !== untracked(windowStart)) {
      windowStart.set(next);
    }
  });

  function carouselStep() {
    if (carouselDir === 0) {
      stopCarousel();
      return;
    }
    const total = untracked(props.entries).length;
    const count = Math.min(total, PROMPT_NAV_MAX_VISIBLE_TICKS);
    const maxStart = Math.max(0, total - count);
    const current = Math.min(untracked(windowStart), maxStart);
    const next = Math.max(0, Math.min(maxStart, current + carouselDir));
    if (next === current) {
      stopCarousel();
      return;
    }
    windowStart.set(next);
    if (pointerLocalY !== null) {
      const relative = resolvePromptRelativeIndex(pointerLocalY, count);
      if (relative !== null) {
        highlightedIndex.set(Math.min(total - 1, next + relative));
      }
    }
  }

  function updateCarousel(localY: number) {
    const dir = resolvePromptCarouselDirection(
      localY,
      untracked(gutterHeight),
      untracked(hasMoreAbove),
      untracked(hasMoreBelow),
    );
    carouselDir = dir;
    if (dir === 0) {
      stopCarousel();
      return;
    }
    if (carouselInterval === null) {
      carouselInterval = setInterval(carouselStep, PROMPT_NAV_CAROUSEL_INTERVAL_MS);
    }
  }

  function closeNavigation() {
    stopCarousel();
    cancelScheduledHide();
    pointerLocalY = null;
    wheelRemainder = 0;
    highlightedIndex.set(null);
    if (untracked(desktopState.promptNavigatorPanelOpen)) {
      desktopSetPromptNavigatorPanelOpen(false);
    }
  }

  function handleSelect(index: number | null) {
    if (index === null) return;
    const entry = untracked(props.entries)[index];
    if (!entry) return;
    props.onSelectTurn(entry.turnId);
    closeNavigation();
  }

  function handleGutterMouseMove(event: MouseEvent) {
    cancelScheduledHide();
    const localY = event.position.y;
    pointerLocalY = localY;
    const total = untracked(props.entries).length;
    const count = Math.min(total, PROMPT_NAV_MAX_VISIBLE_TICKS);
    const relative = resolvePromptRelativeIndex(localY, count);
    if (relative !== null) {
      highlightedIndex.set(Math.min(total - 1, untracked(clampedWindowStart) + relative));
    }
    updateCarousel(localY);
  }

  function handleGutterMouseLeave() {
    pointerLocalY = null;
    stopCarousel();
    scheduleHide();
  }

  function handleGutterPress() {
    const current = untracked(highlightedIndex);
    if (current !== null) {
      handleSelect(current);
      return;
    }
    if (pointerLocalY !== null) {
      const total = untracked(props.entries).length;
      const count = Math.min(total, PROMPT_NAV_MAX_VISIBLE_TICKS);
      const relative = resolvePromptRelativeIndex(pointerLocalY, count);
      if (relative !== null) {
        handleSelect(Math.min(total - 1, untracked(clampedWindowStart) + relative));
      }
    }
  }

  function handleWheel(event: WheelEvent) {
    const total = untracked(props.entries).length;
    if (total === 0) return;
    const { steps, nextRemainder } = computeWheelStepDelta(event.delta.y, event.deltaMode, wheelRemainder);
    wheelRemainder = nextRemainder;
    if (steps === 0) return;
    const cur = untracked(highlightedIndex) ?? (untracked(activeIndex) >= 0 ? untracked(activeIndex) : total - 1);
    const next = Math.max(0, Math.min(total - 1, cur + steps));
    if (next !== cur) {
      ensureWindowContains(next);
      highlightedIndex.set(next);
    }
  }

  // Keyboard shortcut (`Mod+Alt+P`) toggles keyboard navigation mode on the rail.
  effect(() => {
    const keyboardOpen = desktopState.promptNavigatorPanelOpen();
    const active = props.active();
    const total = props.entries().length;
    if (!active || total < 2) {
      untracked(() => {
        if (highlightedIndex() !== null) highlightedIndex.set(null);
        stopCarousel();
        cancelScheduledHide();
      });
      return;
    }
    if (!keyboardOpen || !desktopWindowAcceptsKeys()) return;
    untracked(() => {
      cancelScheduledHide();
      if (highlightedIndex() === null) {
        const idx = activeIndex();
        const target = idx >= 0 ? idx : total - 1;
        ensureWindowContains(target);
        highlightedIndex.set(target);
      }
    });

    const moveTo = (nextIndex: number) => {
      const count = untracked(props.entries).length;
      if (count === 0) return;
      const clamped = Math.max(0, Math.min(count - 1, nextIndex));
      ensureWindowContains(clamped);
      highlightedIndex.set(clamped);
    };
    const currentIndex = () => {
      const hi = untracked(highlightedIndex);
      if (hi !== null) return hi;
      const idx = untracked(activeIndex);
      return idx >= 0 ? idx : Math.max(0, untracked(props.entries).length - 1);
    };

    const opts = { when: 'always' as const, overFocused: true };
    const unbinds = [
      keymap.bind('up', () => moveTo(currentIndex() - 1), { ...opts, repeat: true }),
      keymap.bind('down', () => moveTo(currentIndex() + 1), { ...opts, repeat: true }),
      keymap.bind('home', () => moveTo(0), opts),
      keymap.bind('end', () => moveTo(untracked(props.entries).length - 1), opts),
      keymap.bind('enter', () => handleSelect(currentIndex()), opts),
      keymap.bind('space', () => handleSelect(currentIndex()), opts),
      keymap.bind('escape', () => closeNavigation(), opts),
    ];
    cleanup(() => {
      for (const unbind of unbinds) {
        try { unbind(); } catch { /* ignore */ }
      }
    });
  });

  // Reset highlight when keyboard panel closes while pointer isn't hovering.
  let wasKeyboardOpen = false;
  effect(() => {
    const open = desktopState.promptNavigatorPanelOpen();
    if (wasKeyboardOpen && !open && pointerLocalY === null) {
      untracked(() => {
        highlightedIndex.set(null);
      });
    }
    wasKeyboardOpen = open;
  });

  const visibleSlots = computed<VisibleTickSlot[]>(() => {
    const list = props.entries();
    const start = Math.max(0, clampedWindowStart() - PROMPT_NAV_TICK_OVERSCAN);
    const end = Math.min(list.length, windowEnd() + PROMPT_NAV_TICK_OVERSCAN);
    const slots: VisibleTickSlot[] = [];
    for (let i = start; i < end; i += 1) {
      slots.push({ index: i, entry: list[i]! });
    }
    return slots;
  });

  const highlightedEntry = computed(() => {
    const idx = highlightedIndex();
    if (idx === null) return undefined;
    return props.entries()[idx];
  });

  const promptPreviewStyles = computed<TextViewStyles>(() => ({
    root: { fontSize: 12.5, lineHeight: 19, fontWeight: 500, color: p().foreground },
    paragraph: { fontSize: 12.5, lineHeight: 19, fontWeight: 500, color: p().foreground, marginTop: 0, marginBottom: 0 },
    code: { fontSize: '1em', color: p().foreground },
  }));

  const replyPreviewStyles = computed<TextViewStyles>(() => ({
    root: { fontSize: 12, lineHeight: 18.5, color: p().mutedForeground },
    paragraph: { fontSize: 12, lineHeight: 18.5, color: p().mutedForeground, marginTop: 0, marginBottom: 4 },
    heading1: { fontSize: 12.5, lineHeight: 18.5, fontWeight: 600, color: p().mutedForeground, marginTop: 0, marginBottom: 4 },
    heading2: { fontSize: 12.5, lineHeight: 18.5, fontWeight: 600, color: p().mutedForeground, marginTop: 0, marginBottom: 4 },
    heading3: { fontSize: 12, lineHeight: 18.5, fontWeight: 600, color: p().mutedForeground, marginTop: 0, marginBottom: 4 },
    listItem: { fontSize: 12, lineHeight: 18.5, color: p().mutedForeground },
    code: { fontSize: '1em', color: p().mutedForeground },
  }));

  const availablePaneHeight = computed(() =>
    Math.max(0, props.viewportHeight() - props.topInset() - props.bottomInset()),
  );

  const previewCardTop = computed(() => {
    const idx = highlightedIndex();
    if (idx === null) return 0;
    const tickCenterY = (idx - clampedWindowStart() + 0.5) * PROMPT_NAV_TICK_PITCH_PX;
    const buttonH = props.canLoadEarlier() ? LOAD_MORE_BUTTON_HEIGHT_AND_GAP : 0;
    const railTotalH = buttonH + gutterHeight();
    const paneH = availablePaneHeight();
    const gutterTopInPane = Math.max(0, (paneH - railTotalH) / 2) + buttonH;
    return resolvePromptPreviewCardTop(tickCenterY, previewCardHeight(), gutterTopInPane, paneH, 8);
  });

  const previewCardWidth = computed(() => {
    const vw = props.viewportWidth();
    if (!(vw > 0)) return 320;
    return Math.min(320, Math.max(200, vw - 96));
  });

  return (
    <If when={props.entries().length >= 2}>
      <View
        testID="desktop-prompt-navigator"
        accessibilityLabel={t('chat.promptNavigator.aria')}
        style={{
          position: 'absolute',
          top: props.topInset(),
          bottom: props.bottomInset(),
          left: PROMPT_NAV_GUTTER_LEFT_OFFSET_PX,
          justifyContent: 'center',
          alignItems: 'flex-start',
          pointerEvents: 'box-none',
          zIndex: 20,
        }}
      >
        <View style={{ flexDirection: 'column', alignItems: 'flex-start', pointerEvents: 'box-none' }}>
          <If when={props.canLoadEarlier()}>
            <Button
              testID="desktop-prompt-navigator-load-more"
              accessibilityLabel={t('chat.promptNavigator.loadMore')}
              disabled={props.isLoadingOlder()}
              onMouseEnter={() => loadMoreHovered.set(true)}
              onMouseLeave={() => loadMoreHovered.set(false)}
              onPress={() => {
                if (!props.isLoadingOlder()) props.onLoadEarlier();
              }}
              style={{
                marginLeft: -1,
                marginBottom: 6,
                width: 20,
                height: 20,
                borderRadius: 10,
                borderWidth: 0,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: loadMoreHovered() && !props.isLoadingOlder()
                  ? desktopColorWithAlpha(p().hover, 0.7)
                  : 'transparent',
                opacity: props.isLoadingOlder() ? 0.7 : 1,
                ...DESKTOP_BTN_TRANSITION,
              }}
            >
              <If
                when={props.isLoadingOlder()}
                else={
                  <Icon
                    name="arrow-up-s"
                    size={14}
                    color={loadMoreHovered() ? p().foreground : p().mutedForeground}
                  />
                }
              >
                <DesktopSpinner size={12} color={p().mutedForeground} />
              </If>
            </Button>
          </If>

          <View
            testID="desktop-prompt-navigator-gutter"
            style={{
              position: 'relative',
              width: hitWidth(),
              height: gutterHeight(),
              overflow: 'visible',
            }}
            onMouseMove={handleGutterMouseMove}
            onMouseLeave={handleGutterMouseLeave}
            onPress={handleGutterPress}
            onWheel={handleWheel}
          >
            {/* Clip the scrolling tape vertically without cropping the wave to the idle hit area. */}
            <View
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: PROMPT_NAV_GUTTER_WIDTH_PX,
                bottom: 0,
                overflow: 'hidden',
                pointerEvents: 'none',
              }}
            >
              <View
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  right: 0,
                  transform: [{ translateY: -clampedWindowStart() * PROMPT_NAV_TICK_PITCH_PX }],
                  transitionProperty: 'transform',
                  transitionDuration: suppressTapeTransition() || reduceMotion() ? '0ms' : '280ms',
                  transitionTimingFunction: 'ease-out',
                  pointerEvents: 'none',
                }}
              >
                <Each of={visibleSlots()} key={slot => slot.entry.turnId}>
                  {slot => {
                    const isActive = () => props.visibleTurnIds().has(slot().entry.turnId);
                    const isHighlighted = () => highlightedIndex() === slot().index;
                    const tickWidth = () => resolvePromptTickWidth(slot().index, highlightedIndex(), isActive());
                    const tickColor = () =>
                      isActive()
                        ? p().foreground
                        : isHighlighted()
                          ? desktopColorWithAlpha(p().foreground, 0.8)
                          : desktopColorWithAlpha(p().foreground, 0.3);

                    return (
                      <View
                        testID={`desktop-prompt-rail-tick-${slot().entry.turnId}`}
                        accessibilityLabel={slot().entry.plainPreview || t('chat.timeline.noTextContent')}
                        style={{
                          position: 'absolute',
                          left: 4,
                          top: slot().index * PROMPT_NAV_TICK_PITCH_PX,
                          height: PROMPT_NAV_TICK_PITCH_PX,
                          justifyContent: 'center',
                          alignItems: 'flex-start',
                          pointerEvents: 'none',
                        }}
                      >
                        <View
                          style={{
                            height: 2,
                            borderRadius: 1,
                            width: PROMPT_NAV_TICK_FOCUS_WIDTH_PX,
                            transformOrigin: '0% 50%',
                            transform: [{ scaleX: tickWidth() / PROMPT_NAV_TICK_FOCUS_WIDTH_PX }],
                            backgroundColor: tickColor(),
                            transitionProperty: 'transform, background-color',
                            transitionDuration: reduceMotion() ? '0ms' : '180ms',
                            transitionTimingFunction: 'ease-out',
                          }}
                        />
                      </View>
                    );
                  }}
                </Each>
              </View>

              <If when={hasMoreAbove()}>
                <View
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    right: 0,
                    height: Math.max(12, Math.round(gutterHeight() * 0.14)),
                    backgroundImage: `linear-gradient(to bottom, ${p().background}, ${desktopColorWithAlpha(p().background, 0)})`,
                    pointerEvents: 'none',
                  }}
                />
              </If>

              <If when={hasMoreBelow()}>
                <View
                  style={{
                    position: 'absolute',
                    bottom: 0,
                    left: 0,
                    right: 0,
                    height: Math.max(12, Math.round(gutterHeight() * 0.14)),
                    backgroundImage: `linear-gradient(to top, ${p().background}, ${desktopColorWithAlpha(p().background, 0)})`,
                    pointerEvents: 'none',
                  }}
                />
              </If>
            </View>

            {/* Floating preview card (mounted only for the currently highlighted turn) */}
            <If when={highlightedEntry()}>
              {entry => {
                const singleLinePrompt = () => entry().rawText.replace(/\s+/g, ' ').trim();
                const refContext = () => {
                  const text = singleLinePrompt();
                  if (!text) return undefined;
                  const sessions = text.includes('@') ? props.sessions?.() : undefined;
                  return nativeMessageReferenceContext(entry().sourceParts, text, sessions ? { sessions } : undefined);
                };

                return (
                  <View
                    testID="desktop-prompt-navigator-preview"
                    style={{
                      position: 'absolute',
                      left: PROMPT_NAV_GUTTER_WIDTH_PX + 12,
                      top: previewCardTop(),
                      width: previewCardWidth(),
                      borderRadius: 12,
                      padding: 12,
                      overflow: 'hidden',
                      zIndex: 30,
                      ...desktopGlassPopoverStyle(12),
                      backgroundColor: p().elevated,
                    }}
                    onLayout={e => {
                      const h = e.bounds.size.height;
                      if (h > 0 && Math.abs(h - untracked(previewCardHeight)) > 1) {
                        previewCardHeight.set(h);
                      }
                    }}
                    onMouseEnter={cancelScheduledHide}
                    onMouseLeave={scheduleHide}
                    onWheel={handleWheel}
                    onPress={() => handleSelect(untracked(highlightedIndex))}
                  >
                    <View style={{ pointerEvents: 'none' }}>
                      <View style={{ maxHeight: 20, overflow: 'hidden' }}>
                        <If
                          when={!!singleLinePrompt()}
                          else={
                            <Text
                              style={{
                                fontSize: 12.5,
                                lineHeight: 19,
                                fontWeight: '500',
                                color: p().foreground,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {t('chat.timeline.noTextContent')}
                            </Text>
                          }
                        >
                          <NativeMessageText
                            markdown={singleLinePrompt()}
                            referenceContext={refContext()}
                            selectable={false}
                            options={PROMPT_MARKDOWN_OPTIONS}
                            styles={promptPreviewStyles()}
                          />
                        </If>
                      </View>

                      <If when={!!entry().replyPreview}>
                        <View style={{ marginTop: 8, maxHeight: 74, overflow: 'hidden' }}>
                          <NativeMessageText
                            markdown={entry().replyPreview!}
                            selectable={false}
                            options={REPLY_MARKDOWN_OPTIONS}
                            styles={replyPreviewStyles()}
                          />
                        </View>
                      </If>
                    </View>
                  </View>
                );
              }}
            </If>
          </View>
        </View>
      </View>
    </If>
  );
}
