import { cleanup, computed, createAnimatedValue, effect, Overlay, platform, reduceMotion, safeArea, setAccessibilityFocus, signal, untracked, View, windowSize, type GestureResponderEvent, type ViewRef } from 'nsh';
import { NavPage } from './navigation-page';
import { releaseHeightVelocity, resolveHeightSnap, sampleHeight, type HeightSample } from '../ui/src/components/ui/heightSnapPhysics';
import { t } from './i18n';
import type { ChatTarget } from './model';
import { SessionSwitcherList, type SessionSwitcherActions } from './session-switcher-list';

interface NativeSessionSwitcherProps extends SessionSwitcherActions {
  currentTarget?: ChatTarget;
  active: boolean;
  /** Pop this route only, never popToRoot/replace the retained Chat. */
  onClose: () => void;
}

export function NativeSessionSwitcherPage(props: NativeSessionSwitcherProps) {
  return <NavPage title={t('mobile.sessions.sheet.title')} headerBackTitle="" hidesBottomBarWhenPushed class="flex-1 bg-background">
    <SessionSwitcherList {...props} interactive={props.active} bottomInset={safeArea().bottom} />
  </NavPage>;
}

const collapsed = .72;
const expanded = .98;
const swipeIdleLimit = 1600;
type SwitcherDetent = typeof collapsed | typeof expanded;

export function createSessionSwitcherSheet(available: () => boolean, feedback?: (armed: boolean) => void) {
  const phase = signal<'closed' | 'preview' | 'opening' | 'open' | 'adjusting' | 'closing'>('closed');
  const detent = signal<SwitcherDetent>(collapsed);
  const height = createAnimatedValue(0);
  const visible = () => phase() !== 'closed';
  // The transcript yields scrolling only while this responder owns the swipe.
  const previewing = () => phase() === 'preview';
  const interactive = () => phase() === 'open';
  const catalogActive = () => interactive() || phase() === 'adjusting';
  const modal = () => catalogActive() || phase() === 'opening';
  const showCatalog = signal(false);
  let position = 0, revision = 0;
  let recovery: ReturnType<typeof setTimeout> | undefined;
  let lastSwipeMove = 0;
  let swipe: { finger: number; x: number; y: number; width: number; armed: boolean } | undefined;

  function move(next: number) {
    if (next === position) return;
    position = next;
    height.set(next);
  }

  function clearRecovery() {
    clearTimeout(recovery);
    recovery = undefined;
  }

  function reset() {
    if (!swipe && phase() === 'closed') return;
    revision++;
    clearRecovery();
    swipe = undefined;
    position = 0;
    height.set(0);
    detent.set(collapsed);
    phase.set('closed');
    showCatalog.set(false);
  }

  function settle(target: 0 | SwitcherDetent) {
    if (!target && (phase() === 'closed' || phase() === 'closing')) return;
    if (!target && phase() === 'opening') { reset(); return; }
    clearRecovery();
    const ticket = ++revision;
    phase.set(!target ? 'closing' : interactive() ? 'adjusting' : 'opening');
    if (target) showCatalog.set(true);
    const complete = () => {
      if (ticket !== revision) return;
      revision++;
      clearRecovery();
      if (!target || !available()) { reset(); return; }
      position = target;
      height.set(target);
      detent.set(target);
      phase.set('open');
    };
    if (reduceMotion() || target === position) { complete(); return; }
    const duration = Math.max(80, 200 * Math.min(1, Math.abs(target - position) / collapsed));
    recovery = setTimeout(complete, duration + 250);
    try {
      void height.timing(target, { duration, easing: [0.32, 0.72, 0, 1] }).then(complete, complete);
    } catch {
      complete();
    }
  }

  function finish(event?: GestureResponderEvent) {
    if (event && phase() === 'preview' && event.identifier === swipe?.finger) updateSwipe(event);
    const commit = !!event && swipe?.finger === event.identifier && swipe.armed && available();
    if (swipe?.armed && !commit) feedback?.(false);
    swipe = undefined;
    if (phase() === 'preview') void settle(commit ? collapsed : 0);
  }

  function updateSwipe(event: GestureResponderEvent) {
    if (!swipe || event.identifier !== swipe.finger) return;
    const distance = Math.max(0, swipe.x - event.pageX);
    const threshold = Math.min(48, Math.max(32, swipe.width * .12));
    const armed = swipe.armed;
    swipe.armed = swipe.armed ? distance >= threshold * .65
      : distance >= threshold && Math.abs(event.pageY - swipe.y) <= distance * .85;
    if (armed !== swipe.armed) feedback?.(swipe.armed);
    // A short swipe commits before the preview travels its full distance.
    if (!reduceMotion()) move(collapsed * Math.min(1, distance / Math.max(threshold, swipe.width * .35)));
  }

  function recoverSwipe() {
    const remaining = swipeIdleLimit - (performance.now() - lastSwipeMove);
    if (remaining > 0) recovery = setTimeout(recoverSwipe, remaining);
    else finish();
  }

  effect(() => { if (!available()) untracked(reset); });
  cleanup(() => { revision++; clearRecovery(); swipe = undefined; });

  return { height, detent, visible, previewing, interactive, catalogActive, modal, showCatalog, reset, move, settle,
    transcript: {
      onTouchStart: (event: GestureResponderEvent) => {
        if (event.touches.length !== 1) { finish(); return; }
        if (!available() || visible() || event.pointerType !== 'touch') return;
        swipe = { finger: event.identifier, x: event.pageX, y: event.pageY, width: Math.max(1, windowSize().width), armed: false };
      },
      onMoveShouldSetResponder: (event: GestureResponderEvent) => {
        if (!swipe || !available() || event.identifier !== swipe.finger || event.touches.length !== 1) return false;
        const distance = swipe.x - event.pageX;
        const vertical = Math.abs(event.pageY - swipe.y);
        if (Math.max(Math.abs(distance), vertical) < 8) return false;
        if (distance >= 8 && vertical <= distance * .85) return true;
        swipe = undefined;
        return false;
      },
      onResponderGrant: (event: GestureResponderEvent) => {
        if (!swipe || !available() || visible() || event.identifier !== swipe.finger) return false;
        phase.set('preview');
        lastSwipeMove = performance.now();
        recovery = setTimeout(recoverSwipe, swipeIdleLimit);
        updateSwipe(event);
        return true;
      },
      onResponderMove: (event: GestureResponderEvent) => {
        if (!available() || event.touches.length !== 1) finish();
        else if (phase() === 'preview') {
          lastSwipeMove = performance.now();
          updateSwipe(event);
        }
      },
      onResponderRelease: finish,
      onResponderTerminate: () => finish(),
      onTouchCancel: () => finish(),
      onTouchEnd: (event: GestureResponderEvent) => {
        if (event.identifier !== swipe?.finger || event.touches.length !== 0) return;
        finish(event);
      },
    },
  };
}

type SwitcherSheet = ReturnType<typeof createSessionSwitcherSheet>;

export function NativeSessionSwitcherSheet(props: SessionSwitcherActions & {
  sheet: SwitcherSheet;
  currentTarget: ChatTarget;
}) {
  const { sheet } = props;
  const offset = computed(() => sheet.height.interpolate({ inputRange: [0, expanded], outputRange: [windowSize().height * expanded, 0] }));
  // An animated fill keeps Android from compositing a full-screen alpha layer.
  const backdropStyle = platform.os === 'android'
    ? { backgroundColor: sheet.height.interpolate({ inputRange: [0, collapsed], outputRange: ['rgba(0,0,0,0)', 'rgba(0,0,0,0.45)'] }) }
    : { backgroundColor: 'black', opacity: sheet.height.interpolate({ inputRange: [0, collapsed], outputRange: [0, .45] }) };
  const dismiss = () => { if (sheet.interactive()) void sheet.settle(0); };
  const openSearch = () => {
    sheet.reset();
    props.onOpenSearch?.();
  };
  let handle: ViewRef | undefined;
  let focused = false;
  effect(() => {
    if (!sheet.visible()) focused = false;
    if (!sheet.interactive() || focused) return;
    focused = true;
    queueMicrotask(() => { if (sheet.interactive() && handle) setAccessibilityFocus(handle); });
  });

  let drag: { finger: number; y: number; viewport: number; start: SwitcherDetent; samples: HeightSample[] } | undefined;
  function handleMove(event: GestureResponderEvent, released: boolean) {
    if (!drag || event.identifier !== drag.finger) return;
    if (!sheet.interactive()) { drag = undefined; return; }
    const { y, viewport, start, samples } = drag;
    if (event.touches.length > 1) { cancelHandle(); return; }
    const travel = y - event.pageY;
    const height = Math.max(0, Math.min(viewport * expanded, start * viewport + travel));
    sampleHeight(samples, height, event.timestamp);
    if (!released) { if (!reduceMotion()) sheet.move(height / viewport); return; }
    drag = undefined;
    const velocity = releaseHeightVelocity(samples, event.timestamp);
    const target = start === collapsed && (travel < -viewport * collapsed * .3 || (travel < -8 && velocity <= -.8)) ? 0
      : resolveHeightSnap(([collapsed, expanded] as const).map(id => ({ id, height: id * viewport })), start, height, velocity, travel);
    void sheet.settle(target);
  }
  function cancelHandle() {
    if (!drag) return;
    const { start } = drag;
    drag = undefined;
    if (sheet.interactive()) void sheet.settle(start);
  }

  // The UIKit overlay must already exist when the transcript receives the first touch.
  return <If when={platform.os === 'ios' || sheet.visible()}>
    <Overlay testID="session-switcher-overlay" margin={0} onCancel={sheet.modal() ? () => { if (sheet.interactive()) dismiss(); else sheet.reset(); } : undefined} style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, pointerEvents: sheet.modal() ? 'auto' : 'none' }}>
      <View testID="session-switcher-backdrop" class="absolute inset-0" accessibilityElementsHidden style={{ ...backdropStyle, pointerEvents: sheet.modal() ? 'auto' : 'none' }} onPress={dismiss} />
      <View testID={sheet.visible() ? 'session-switcher-sheet' : undefined} role="dialog" accessibilityLabel={t('mobile.sessions.sheet.title')}
        accessibilityElementsHidden={!sheet.interactive()} class="absolute bottom-0 inset-x-0 overflow-hidden rounded-t-2xl bg-background"
        style={{ height: windowSize().height * expanded, transform: [{ translateY: offset() }], pointerEvents: sheet.interactive() ? 'auto' : 'none' }}>
        <View testID="session-switcher-grabber" class="h-6 items-center justify-center" ref={view => { handle = view; }}
          accessible role="adjustable" accessibilityLabel={t('mobile.sessions.sheet.resizeAria')}
          accessibilityValue={{ min: 0, max: 1, now: sheet.detent() === expanded ? 1 : 0 }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }, { name: 'escape' }]}
          onAccessibilityAction={event => {
            if (event.actionName === 'escape') dismiss();
            if (sheet.interactive() && (event.actionName === 'increment' || event.actionName === 'decrement')) void sheet.settle(event.actionName === 'increment' ? expanded : collapsed);
          }}
          onStartShouldSetResponder={event => sheet.interactive() && event.touches.length === 1}
          onResponderGrant={event => {
            const viewport = Math.max(1, windowSize().height), start = sheet.detent();
            drag = { finger: event.identifier, y: event.pageY, viewport, start, samples: [{ height: start * viewport, time: event.timestamp }] };
            return true;
          }}
          onResponderMove={event => handleMove(event, false)} onResponderRelease={event => handleMove(event, true)}
          onTouchEnd={event => { if (!event.touches.length) handleMove(event, true); }}
          onResponderTerminate={cancelHandle} onTouchCancel={cancelHandle}>
          <View class="w-10 h-1 rounded-full bg-muted-foreground/40" style={{ pointerEvents: 'none' }} />
        </View>
        <If when={sheet.showCatalog()}><View class="flex-1" style={{ marginBottom: windowSize().height * (expanded - sheet.detent()) }}>
          <SessionSwitcherList currentTarget={props.currentTarget} active={sheet.catalogActive()} interactive={sheet.interactive()}
            bottomInset={safeArea().bottom} onClose={sheet.reset} onDismiss={dismiss} onOpenChat={props.onOpenChat}
            onOpenSearch={props.onOpenSearch && openSearch} onNewSession={props.onNewSession} />
        </View></If>
      </View>
    </Overlay>
  </If>;
}
