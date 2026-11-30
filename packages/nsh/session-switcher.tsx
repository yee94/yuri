import { cleanup, computed, createAnimatedValue, effect, Overlay, reduceMotion, safeArea, setAccessibilityFocus, signal, untracked, View, windowSize, type GestureResponderEvent, type ViewRef } from 'nsh';
import { NavPage } from './navigation-page';
import { releaseHeightVelocity, resolveHeightSnap, sampleHeight, type HeightSample } from '../ui/src/components/ui/heightSnapPhysics';
import { t } from './i18n';
import type { ChatTarget } from './model';
import { ProjectsHome, type ProjectsNavigation } from './projects';
import { createSessionSwitcherSelection } from './session-switcher-actions';

export interface NativeSessionSwitcherProps {
  navigation: ProjectsNavigation;
  currentTarget?: ChatTarget;
  current: () => boolean;
  /** Pop this route only, never popToRoot/replace the retained Chat. */
  onClose: () => void;
}

/** The mobile project/session catalog already exists; reuse all of its actions and recovery. */
export function NativeSessionSwitcherPage(props: NativeSessionSwitcherProps) {
  const select = createSessionSwitcherSelection({ currentTarget: props.currentTarget, current: props.current, close: props.onClose, openChat: props.navigation.onOpenChat });
  return <NavPage title={t('commandPalette.item.showSessionSwitcher')} headerBackTitle="" hidesBottomBarWhenPushed class="flex-1 bg-background">
    <ProjectsHome {...props.navigation} onOpenChat={select} />
  </NavPage>;
}

const collapsed = .72;
const expanded = .98;

export function createSessionSwitcherSheet(available: () => boolean, feedback?: (armed: boolean) => void) {
  const phase = signal<'closed' | 'preview' | 'opening' | 'open' | 'adjusting' | 'closing'>('closed');
  const detent = signal(collapsed);
  const height = createAnimatedValue(0);
  const visible = () => phase() !== 'closed';
  const interactive = () => phase() === 'open';
  const catalogActive = () => interactive() || phase() === 'adjusting';
  let position = 0, revision = 0;
  let swipe: { finger: number; x: number; y: number; width: number; armed: boolean } | undefined;

  function move(next: number) {
    position = next;
    height.set(next);
  }

  function reset() {
    if (!swipe && phase() === 'closed') return;
    revision++;
    swipe = undefined;
    move(0);
    detent.set(collapsed);
    phase.set('closed');
  }

  async function settle(target: number) {
    if (!target && (phase() === 'closed' || phase() === 'closing')) return;
    const ticket = ++revision;
    phase.set(!target ? 'closing' : interactive() ? 'adjusting' : 'opening');
    if (!reduceMotion() && target !== position) {
      const result = await height.timing(target, {
        duration: Math.max(80, 200 * Math.min(1, Math.abs(target - position) / collapsed)),
        easing: [0.32, 0.72, 0, 1],
      });
      if (ticket !== revision || !result.finished) return;
    }
    if (ticket !== revision) return;
    if (!target || !available()) { reset(); return; }
    move(target);
    detent.set(target);
    phase.set('open');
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
    const threshold = swipe.width * .35;
    const armed = swipe.armed;
    swipe.armed = swipe.armed ? distance >= swipe.width * .22
      : distance >= threshold && Math.abs(event.pageY - swipe.y) <= distance * .85;
    if (armed !== swipe.armed) feedback?.(swipe.armed);
    if (!reduceMotion()) move(collapsed * Math.min(1, distance / threshold));
  }

  effect(() => { if (!available()) untracked(reset); });
  cleanup(() => { revision++; swipe = undefined; });

  return { height, detent, visible, interactive, catalogActive, reset, move, settle,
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
        updateSwipe(event);
        return true;
      },
      onResponderMove: (event: GestureResponderEvent) => {
        if (!available() || event.touches.length !== 1) finish();
        else if (phase() === 'preview') updateSwipe(event);
      },
      onResponderRelease: finish,
      onResponderTerminate: () => finish(),
      onTouchCancel: () => finish(),
      onTouchEnd: () => { if (phase() === 'closed') swipe = undefined; },
    },
  };
}

type SwitcherSheet = ReturnType<typeof createSessionSwitcherSheet>;

export function NativeSessionSwitcherSheet(props: {
  sheet: SwitcherSheet;
  navigation: ProjectsNavigation;
  currentTarget: ChatTarget;
}) {
  const { sheet } = props;
  const offset = computed(() => sheet.height.interpolate({ inputRange: [0, expanded], outputRange: [windowSize().height * expanded, 0] }));
  const dim = sheet.height.interpolate({ inputRange: [0, collapsed], outputRange: [0, .45] });
  const select = createSessionSwitcherSelection({ currentTarget: props.currentTarget, current: sheet.interactive, close: sheet.reset, openChat: props.navigation.onOpenChat });
  const dismiss = () => { if (sheet.interactive()) void sheet.settle(0); };
  const afterClose = <Args extends unknown[]>(action: (...args: Args) => void) => (...args: Args) => {
    if (!sheet.interactive()) return;
    sheet.reset();
    action(...args);
  };
  const navigation = props.navigation;
  let handle: ViewRef | undefined;
  let focused = false;
  effect(() => {
    if (!sheet.visible()) focused = false;
    if (!sheet.interactive() || focused) return;
    focused = true;
    queueMicrotask(() => { if (sheet.interactive() && handle) setAccessibilityFocus(handle); });
  });

  let drag: { finger: number; y: number; viewport: number; start: number; samples: HeightSample[] } | undefined;
  function handleMove(event: GestureResponderEvent, released: boolean) {
    if (!drag || event.identifier !== drag.finger) return;
    const { y, viewport, start, samples } = drag;
    if (event.touches.length > 1) { cancelHandle(); return; }
    const travel = y - event.pageY;
    const height = Math.max(0, Math.min(viewport * expanded, start * viewport + travel));
    sampleHeight(samples, height, event.timestamp);
    if (!released) { if (!reduceMotion()) sheet.move(height / viewport); return; }
    drag = undefined;
    const velocity = releaseHeightVelocity(samples, event.timestamp);
    const target = start === collapsed && (travel < -viewport * collapsed * .3 || (travel < -8 && velocity <= -.8)) ? 0
      : resolveHeightSnap([collapsed, expanded].map(id => ({ id, height: id * viewport })), start, height, velocity, travel);
    void sheet.settle(target);
  }
  function cancelHandle() {
    if (!drag) return;
    const { start } = drag;
    drag = undefined;
    if (sheet.interactive()) void sheet.settle(start);
  }

  return <If when={sheet.visible()}>
    <Overlay testID="session-switcher-overlay" margin={0} onCancel={() => { if (sheet.interactive()) dismiss(); else sheet.reset(); }} style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}>
      <View testID="session-switcher-backdrop" class="absolute inset-0" accessibilityElementsHidden style={{ backgroundColor: 'black', opacity: dim }} onPress={dismiss} />
      <View testID="session-switcher-sheet" role="dialog" accessibilityLabel={t('mobile.sessions.sheet.title')}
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
          onResponderTerminate={cancelHandle} onTouchCancel={cancelHandle}>
          <View class="w-10 h-1 rounded-full bg-muted-foreground/40" style={{ pointerEvents: 'none' }} />
        </View>
        <ProjectsHome {...navigation} onCloseSessionPicker={dismiss} active={sheet.catalogActive()} onOpenChat={select}
          bottomInset={safeArea().bottom + windowSize().height * (expanded - sheet.detent())}
          onOpenRemoteSession={({ sessionId, title, directory, hubId, hostId, instanceId, scopeGeneration }) =>
            select({ kind: 'session', id: sessionId, title, directory, remote: { hubId, hostId, instanceId, scopeGeneration } })}
          onOpenProject={afterClose(navigation.onOpenProject)} onOpenFiles={afterClose(navigation.onOpenFiles)}
          onOpenChanges={afterClose(navigation.onOpenChanges)} onAddProject={afterClose(navigation.onAddProject)}
          onEditProject={afterClose(navigation.onEditProject)} onOpenSearch={navigation.onOpenSearch && afterClose(navigation.onOpenSearch)}
          onNewSession={navigation.onNewSession && afterClose(navigation.onNewSession)}
          onNewWorktree={navigation.onNewWorktree && afterClose(navigation.onNewWorktree)}
          onWorktreeCreated={navigation.onWorktreeCreated && afterClose(navigation.onWorktreeCreated)}
          onOpenArchivedSessions={navigation.onOpenArchivedSessions && afterClose(navigation.onOpenArchivedSessions)}
          onRemoteDesktop={navigation.onRemoteDesktop && afterClose(navigation.onRemoteDesktop)}
          onScanQr={navigation.onScanQr && afterClose(navigation.onScanQr)}
          onSwitchInstance={navigation.onSwitchInstance && afterClose(navigation.onSwitchInstance)} />
      </View>
    </Overlay>
  </If>;
}
