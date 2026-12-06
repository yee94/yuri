import {
  Clipboard,
  cleanup,
  createAnimatedValue,
  effect,
  keyboardFrame,
  lifecycle,
  Overlay,
  platform,
  reduceMotion,
  Scroll,
  Text,
  View,
  colorScheme,
  computed,
  safeArea,
  setAccessibilityFocus,
  signal,
  untracked,
  windowSize,
  type GestureResponderEvent,
  type ViewRef,
} from 'nsh';
import { Button, Input, MenuButton } from 'nsh/base';
import { releaseHeightVelocity, resolveHeightSnap, sampleHeight, type HeightSample } from '../ui/src/components/ui/heightSnapPhysics';
import { Icon } from './Icon';
import { YuriMark, YuriWordmark } from './branding';
import { t } from './i18n';
import type { Connection } from './model';
import { parseDirectOrPairingScan, type HomeSurfacePhase } from './mobile-init-model';
import { MobileWelcomeArt, welcomePalette } from './mobile-welcome-art';
import { NativeInputMetadata } from './native-input-metadata';
import { NativeSheet } from './native-sheet';
import { hasUIKitNavigation, SubviewNavigation } from './subview-navigation';

export type WelcomePanel = 'more' | 'rename' | 'remove' | null;

export type PendingWelcomeConnection = {
  id: string;
  label: string;
  reason: 'pairing' | 'password';
} | null;

export type MobileConnectionWelcomeProps = {
  connections: () => readonly Connection[];
  isBusy: () => boolean;
  error: () => string | null;
  setError: (message: string | null) => void;
  pendingConnection: () => PendingWelcomeConnection;
  canScanQr?: () => boolean;
  onCancelPending: () => void;
  onScanQr: () => Promise<void>;
  onRedeemPairing: (link: string) => Promise<void>;
  onConnectSaved: (saved: Connection) => Promise<string | void>;
  onSubmitPassword: (password: string) => Promise<void>;
  onRenameConnection: (id: string, label: string) => Promise<boolean>;
  onRemoveConnection: (id: string) => Promise<boolean>;
  controller: WelcomeUiController;
  testIDPrefix?: string;
};

export type WelcomeUiController = ReturnType<typeof createWelcomeUiController>;

export function createWelcomeUiController() {
  const panel = signal<WelcomePanel>(null);
  const attemptId = signal<string | null>(null);
  const connectionErrors = signal(new Map<string, string>());
  const editingId = signal<string | null>(null);
  const isScanning = signal(false);
  const isPasting = signal(false);
  const menuId = signal<string | null>(null);
  const menuAnchor = signal<ViewRef | null>(null);
  const name = signal('');
  const password = signal('');
  const pairingLink = signal('');
  const pasteError = signal('');
  const historyPhase = signal<'closed' | 'opening' | 'open' | 'dragging' | 'returning' | 'closing'>('closed');

  return {
    panel,
    attemptId,
    connectionErrors,
    setConnectionError(id: string, message?: string) {
      if (connectionErrors().get(id) === message) return;
      const next = new Map(connectionErrors());
      if (message) next.set(id, message);
      else next.delete(id);
      connectionErrors.set(next);
    },
    editingId,
    isScanning,
    isPasting,
    menuId,
    menuAnchor,
    name,
    password,
    pairingLink,
    pasteError,
    historyPhase,
    resetAll() {
      panel.set(null);
      attemptId.set(null);
      connectionErrors.set(new Map());
      editingId.set(null);
      isScanning.set(false);
      isPasting.set(false);
      menuId.set(null);
      menuAnchor.set(null);
      name.set('');
      password.set('');
      pasteError.set('');
      historyPhase.set('closed');
    },
  };
}

function colors() {
  return welcomePalette();
}

async function connectWelcomeSaved(props: MobileConnectionWelcomeProps, saved: Connection) {
  const c = props.controller;
  c.attemptId.set(saved.id);
  c.setConnectionError(saved.id);
  c.password.set('');
  props.setError(null);
  const message = await props.onConnectSaved(saved);
  if (message) c.setConnectionError(saved.id, message);
}

function WelcomeConnectionError(props: { testID: string; message: string; disabled: boolean }) {
  const p = computed(colors);
  const anchor = signal<ViewRef | null>(null);
  let button: ViewRef | null = null;
  const close = () => anchor.set(null);
  effect(() => { if (props.disabled || lifecycle() !== 'active') close(); });
  return <View style={{ pointerEvents: 'box-none' }}>
    <Button testID={props.testID} ref={ref => { button = ref; }} disabled={props.disabled}
      accessibilityLabel={t('mobile.connect.history.failed')}
      style={{ width: 40, height: 44, alignItems: 'center', justifyContent: 'center' }}
      onPress={() => anchor.set(anchor() ? null : button)}>
      <View class="items-center justify-center">
        <View class="absolute rounded-full" style={{ width: 12, height: 12, backgroundColor: 'white' }} />
        <Icon name="error-warning-fill" size={20} color={p().destructive} />
      </View>
    </Button>
    <If when={!!anchor() && !props.disabled}>
      <Overlay testID={`${props.testID}-tooltip`} anchor={anchor()!} placement="bottom" align="end"
        offset={6} margin={12} onPressOutside={close} onCancel={close}>
        <View style={{ maxWidth: 280, borderRadius: 12, borderWidth: 1, borderColor: p().border, backgroundColor: p().card, padding: 12 }}>
          <Text role="alert" style={{ color: p().foreground, fontSize: 13 }}>{props.message}</Text>
        </View>
      </Overlay>
    </If>
  </View>;
}

function StartupBusyDot(props: { color: string; delay: number }) {
  const opacity = createAnimatedValue(1);
  effect(() => {
    if (reduceMotion() || lifecycle() !== 'active') {
      opacity.set(1);
      return;
    }
    opacity.set(0.2);
    void opacity.keyframes([0.2, 1, 0.2], { duration: 1200, delay: props.delay, easing: 'easeInOut', iterations: 'infinite' });
    return () => { void opacity.stop(); };
  });
  return <Text style={{ color: props.color, fontSize: 12, opacity }}>.</Text>;
}

export function StartupConnectionSplash(props: {
  surface?: Extract<HomeSurfacePhase, { phase: 'splash' }>;
  connecting?: boolean;
  onCancel?: () => void;
}) {
  const p = computed(colors);
  const recovery = () => props.surface?.recovery ?? 'none';
  const label = () => props.surface?.connectingLabel ?? undefined;
  const showStatus = () => recovery() === 'none' && (!!label() || props.connecting === true);
  const opacity = createAnimatedValue(1);
  effect(() => {
    if (recovery() !== 'none' || reduceMotion() || lifecycle() !== 'active') {
      opacity.set(1);
      return;
    }
    void opacity.keyframes([1, 0.65, 1], { duration: 1800, easing: 'easeInOut', iterations: 'infinite' });
    return () => { void opacity.stop(); };
  });
  return (
    <View testID="startup-splash" class="flex-1 items-center justify-center" style={{ backgroundColor: p().background, position: 'relative' }}>
      <View style={{ opacity }}><YuriMark pixelSize={120} testID="startup-splash-logo" /></View>
      <If when={showStatus()}>
        <View testID="startup-splash-status" style={{ position: 'absolute', left: 0, right: 0, top: '50%', marginTop: 84, paddingHorizontal: 24, alignItems: 'center', gap: 2 }}>
          <If when={!!label()}>
            <Text style={{ color: p()['muted-foreground'], fontSize: 12, textAlign: 'center' }}>{t('mobile.connect.splash.connectingTo')}</Text>
            <View class="flex-row justify-center items-baseline" accessible accessibilityLabel={label()}>
              <Text accessibilityElementsHidden style={{ color: p().foreground, fontSize: 12, textAlign: 'center', flexShrink: 1 }}>{label()}</Text>
              <View accessibilityElementsHidden class="flex-row" style={{ marginLeft: 3 }}>
                <StartupBusyDot color={p().foreground} delay={0} />
                <StartupBusyDot color={p().foreground} delay={200} />
                <StartupBusyDot color={p().foreground} delay={400} />
              </View>
            </View>
          </If>
          <If when={!label()}>
            <View class="flex-row justify-center items-baseline" accessible accessibilityLabel={t('mobile.connect.connecting')}>
              <Text accessibilityElementsHidden style={{ color: p().foreground, fontSize: 12, textAlign: 'center', flexShrink: 1 }}>{t('mobile.connect.connecting').replace(/[.…]+$/, '')}</Text>
              <View accessibilityElementsHidden class="flex-row" style={{ marginLeft: 3 }}>
                <StartupBusyDot color={p().foreground} delay={0} />
                <StartupBusyDot color={p().foreground} delay={200} />
                <StartupBusyDot color={p().foreground} delay={400} />
              </View>
            </View>
          </If>
        </View>
      </If>
      <If when={recovery() !== 'none'}>
        <Scroll testID="startup-recovery" style={{ position: 'absolute', left: 0, right: 0, top: '50%', bottom: 0, marginTop: 84 }}
          contentStyle={{ paddingHorizontal: 24, paddingBottom: safeArea().bottom + 12, alignItems: 'center', gap: 16 }}>
          <View class="w-full items-center gap-2" style={{ maxWidth: 336 }}>
            <Text style={{ color: p().foreground, fontSize: 16, fontWeight: '600', textAlign: 'center' }}>
              {t('sessionAuth.error.networkTitle')}
            </Text>
            <Text style={{ color: p()['muted-foreground'], fontSize: 14, lineHeight: 21, textAlign: 'center' }}>
              {t('sessionAuth.error.networkDescription')}
            </Text>
          </View>
          <Button testID="startup-recovery-switch"
            style={{ minHeight: 36, paddingHorizontal: 14, borderRadius: 10, backgroundColor: p().muted, alignItems: 'center', justifyContent: 'center' }}
            onPress={() => props.onCancel?.()}>
            <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500' }}>{t('mobile.connect.cancelPassword')}</Text>
          </Button>
        </Scroll>
      </If>
    </View>
  );
}

function sheetTitleText(
  pending: PendingWelcomeConnection,
  panel: WelcomePanel,
): string {
  if (pending) {
    return t(pending.reason === 'pairing' ? 'mobile.connect.pairing.expired' : 'mobile.connect.password.label');
  }
  if (panel === 'rename') return t('mobile.connect.history.rename');
  if (panel === 'remove') return t('mobile.connect.history.remove');
  return t('mobile.connect.welcome.moreOptions');
}

function savedRowStatus(
  saved: Connection,
  latest: Connection | undefined,
  state: { attemptId: string | null; isBusy: boolean; pending: boolean; panel: WelcomePanel },
): string {
  if (state.attemptId === saved.id && state.isBusy && !state.pending && state.panel !== 'rename' && state.panel !== 'remove') {
    return t('mobile.connect.connecting');
  }
  return saved.id === latest?.id && saved.lastUsedAt > 0
    ? t('mobile.connect.history.lastUsed')
    : t('mobile.instances.status.saved');
}

const welcomeMotionEasing: [number, number, number, number] = [0.32, 0.72, 0, 1];
const optionsHandleHeight = 40;
const optionsHeaderHeight = 44;
const optionsMaxWidth = 512;
const pairingInputRowID = 'welcome-pairing-input-row';
const pairingInputID = 'welcome-pairing-link';

export function WelcomeOptionsSheet(props: MobileConnectionWelcomeProps & {
  active: () => boolean;
  onOpenHistory?: () => void;
  onPresenceChange: (present: boolean) => void;
  onClose?: () => void;
}) {
  const c = props.controller;
  const android = platform.os === 'android';
  const p = computed(colors);
  const sheetOpen = computed(() => props.active() && (c.panel() !== null || props.pendingConnection() !== null));
  const disabled = computed(() => !sheetOpen() || props.isBusy() || c.isScanning());
  const displayed = signal<{ pending: PendingWelcomeConnection; panel: WelcomePanel } | null>(null);
  const pending = () => displayed()?.pending ?? null;
  const panel = () => displayed()?.panel ?? null;
  const progress = createAnimatedValue(0);
  const height = signal(0);
  const contentHeight = signal(0);
  const expanded = signal(false);
  const previewHeight = signal<number | null>(null);
  const available = () => Math.max(0, windowSize().height - Math.max(12, safeArea().top) - keyboardFrame().height);
  const expandedHeight = () => Math.min(windowSize().height * 0.98, available());
  const androidDetents = [.66, .98];
  const androidClippedBottom = () => android && !expanded() && keyboardFrame().height <= 0
    ? Math.max(0, windowSize().height - safeArea().top) * (androidDetents[1] - androidDetents[0]) : 0;
  const fittedHeight = () => Math.min(available(), contentHeight() + optionsHandleHeight + optionsHeaderHeight);
  const bottomPadding = () => Math.max(16, safeArea().bottom);
  const sideMargin = () => Math.max(0, (windowSize().width - optionsMaxWidth) / 2);
  const insetLeft = () => safeArea().left - sideMargin();
  const insetRight = () => safeArea().right - sideMargin();
  const translate = computed(() => progress.interpolate({ inputRange: [0, 1], outputRange: [height(), 0] }));
  let topHeading: ViewRef | null = null;
  let surface: ViewRef | null = null;
  let input: ViewRef | null = null;
  const inputFocused = signal(false);
  let scrollHeight = 0;
  const atScrollTop = signal(true);
  let generation = 0;
  let leaving = false;
  let gesture: {
    id: number; x: number; y: number; lastY: number; time: number; lastMove: number; velocity: number;
    source: 'surface' | 'body' | 'handle'; startHeight: number; collapsedHeight: number; distance: number; captured: boolean; samples: HeightSample[];
  } | null = null;
  const scanSupported = () => props.canScanQr?.() ?? true;
  const editing = computed(() => props.connections().find(item => item.id === c.editingId()) ?? null);

  function hide(notify: boolean) {
    generation++;
    leaving = false;
    gesture = null;
    progress.set(0);
    previewHeight.set(null);
    expanded.set(false);
    displayed.set(null);
    props.onPresenceChange(false);
    if (notify) props.onClose?.();
  }

  function animate(target: 0 | 1, from: number) {
    return progress.timing(target, {
      duration: Math.max(80, 200 * Math.abs(target - from)),
      easing: welcomeMotionEasing,
    });
  }

  async function exit() {
    const ticket = ++generation;
    leaving = true;
    gesture = null;
    input?.blur();
    if (!reduceMotion() && lifecycle() === 'active') {
      const { value } = await progress.stop();
      if (ticket !== generation) return;
      if (value > 0) {
        await animate(0, value);
        if (ticket !== generation) return;
      }
    }
    // The history handoff must run after the sheet's exit, including a dragged exit.
    hide(true);
  }

  effect(() => {
    const active = props.active();
    const open = sheetOpen();
    const current = open ? { pending: props.pendingConnection(), panel: c.panel() } : null;
    const immediate = reduceMotion() || lifecycle() !== 'active';
    untracked(() => {
      if (android) {
        if (current) {
          if (!displayed()) props.onPresenceChange(true);
          displayed.set(current);
        }
        return;
      }
      if (!active) {
        if (displayed()) { input?.blur(); hide(false); }
      } else if (current) {
        const entering = !displayed();
        const reopening = leaving;
        leaving = false;
        if (entering) {
          props.onPresenceChange(true);
          atScrollTop.set(true);
        }
        displayed.set(current);
        if (entering || reopening || immediate) {
          const ticket = ++generation;
          if (immediate) {
            gesture = null;
            previewHeight.set(null);
            progress.set(1);
          } else {
            void (async () => {
              const from = reopening ? (await progress.stop()).value : 0;
              if (ticket === generation) await animate(1, from);
            })();
          }
        }
      } else if (displayed()) {
        void exit();
      }
    });
  });
  cleanup(() => { generation++; });

  const openPanel = (next: WelcomePanel) => {
    props.setError(null);
    c.pasteError.set('');
    c.panel.set(next);
  };

  const closeSheet = () => {
    if (disabled()) return;
    if (props.pendingConnection()) {
      props.onCancelPending();
      c.password.set('');
    } else {
      openPanel(null);
    }
  };

  function commitHeight(next: boolean) {
    if (!reduceMotion()) surface?.animateLayout({ type: 'spring', stiffness: 576, damping: 48, mass: 1 });
    expanded.set(next);
    previewHeight.set(null);
  }

  function startDrag(event: GestureResponderEvent, source: 'surface' | 'body' | 'handle') {
    if (event.touches.length !== 1) { finishDrag(false); return; }
    gesture = null;
    if (event.pointerType !== 'touch' || disabled() || lifecycle() !== 'active' || (source !== 'handle' && !atScrollTop()) || height() <= 0) return;
    const startHeight = height();
    gesture = {
      id: event.identifier, x: event.pageX, y: event.pageY, lastY: event.pageY, time: event.timestamp,
      lastMove: event.timestamp, velocity: 0, source, startHeight,
      collapsedHeight: fittedHeight(),
      distance: 0, captured: false, samples: [{ height: startHeight, time: event.timestamp }],
    };
  }

  const responder = {
    onResponderGrant: (event: GestureResponderEvent) => {
      if (!gesture || gesture.id !== event.identifier || disabled()) return false;
      gesture.captured = true;
      moveDrag(event);
      return true;
    },
    onResponderMove: (event: GestureResponderEvent) => {
      if (!disabled() && event.touches.length === 1) moveDrag(event);
      else finishDrag(false);
    },
    onResponderRelease: (event: GestureResponderEvent) => finishDrag(true, event),
    onResponderTerminate: () => finishDrag(false),
    onTouchCancelCapture: () => finishDrag(false),
  };
  const keepInputTouch = (event: GestureResponderEvent) => { finishDrag(false); event.stopPropagation(); };
  const inputFocus = {
    ref: (ref: ViewRef | null) => { input = ref; inputFocused.set(false); },
    onFocus: () => inputFocused.set(true),
    onBlur: () => inputFocused.set(false),
  };
  // A native pan gate inside Scroll wins against scrolling, so attach it only
  // to non-editable regions at the top boundary.
  const bodyResponder = {
    ...responder,
    onTouchStart: (event: GestureResponderEvent) => { event.stopPropagation(); startDrag(event, 'body'); },
    onMoveShouldSetResponderCapture: (event: GestureResponderEvent) => gesture?.source === 'body' && dragIntent(event),
  };
  const bodyPan = () => !android && !disabled() && atScrollTop() ? { direction: 'down' as const, activeOffsetY: 8 } : undefined;

  function dragIntent(event: GestureResponderEvent) {
    if (!gesture || disabled() || event.touches.length !== 1 || gesture.id !== event.identifier) return false;
    const dx = event.pageX - gesture.x, dy = event.pageY - gesture.y;
    if (Math.hypot(dx, dy) <= 8) return false;
    if ((gesture.source === 'handle' || dy > 0) && Math.abs(dx) < Math.abs(dy)) return true;
    gesture = null;
    return false;
  }

  function moveDrag(event: GestureResponderEvent) {
    if (!gesture || gesture.id !== event.identifier) return;
    const dy = event.pageY - gesture.lastY, elapsed = event.timestamp - gesture.time;
    if (elapsed > 0 && dy !== 0) {
      gesture.velocity = dy / elapsed;
      gesture.lastMove = event.timestamp;
    } else if (event.timestamp - gesture.lastMove > 80) gesture.velocity = 0;
    gesture.time = event.timestamp;
    gesture.lastY = event.pageY;
    gesture.distance = event.pageY - gesture.y;
    const proposed = gesture.startHeight - gesture.distance;
    const handle = gesture.source === 'handle';
    if (handle) {
      sampleHeight(gesture.samples, proposed, event.timestamp);
      previewHeight.set(Math.min(expandedHeight(), Math.max(gesture.collapsedHeight, proposed)));
    }
    const baseline = handle ? gesture.collapsedHeight : gesture.startHeight;
    progress.set(Math.max(0, Math.min(1, proposed / Math.max(1, baseline))));
  }

  function finishDrag(released: boolean, event?: GestureResponderEvent) {
    if (!gesture) return;
    if (event && released) moveDrag(event);
    const { captured, source, startHeight, collapsedHeight, distance, velocity, samples } = gesture;
    gesture = null;
    if (!captured) return;
    const handle = source === 'handle';
    const proposed = startHeight - distance;
    const baseline = handle ? collapsedHeight : startHeight;
    const from = Math.max(0, Math.min(1, proposed / Math.max(1, baseline)));
    const heightVelocity = event && handle ? releaseHeightVelocity(samples, event.timestamp) : 0;
    if (released && !disabled()) {
      const dismiss = handle
        ? proposed <= collapsedHeight - 64 || (startHeight <= collapsedHeight + 1 && distance > 8 && heightVelocity < -0.55)
        : distance >= Math.min(64, Math.max(40, startHeight * 0.1)) || (distance >= 12 && velocity >= 0.65);
      if (dismiss) { closeSheet(); return; }
    }
    if (handle) {
      const points = [{ id: false, height: collapsedHeight }, { id: true, height: expandedHeight() }];
      commitHeight(released && !disabled()
        ? resolveHeightSnap(points, expanded(), proposed, heightVelocity, -distance)
        : expanded());
    }
    if (reduceMotion() || from === 1) progress.set(1);
    else void animate(1, from);
  }

  const openHistoryFromSheet = () => {
    if (!sheetOpen() || disabled() || props.pendingConnection() || c.panel() !== 'more') return;
    props.setError(null);
    c.pasteError.set('');
    props.onOpenHistory?.();
  };

  const triggerScan = async () => {
    if (disabled() || !scanSupported()) return;
    c.attemptId.set(null);
    c.isScanning.set(true);
    props.setError(null);
    c.pasteError.set('');
    try {
      await props.onScanQr();
    } finally {
      c.isScanning.set(false);
    }
  };

  const pasteLink = async () => {
    if (disabled() || c.isPasting()) return;
    c.isPasting.set(true);
    c.pasteError.set('');
    try {
      const value = await Clipboard.readText();
      c.pairingLink.set(value);
      props.setError(null);
      const parsed = parseDirectOrPairingScan(value);
      if (value.trim() && parsed.kind !== 'pairing') {
        props.setError(t('mobile.connect.link.invalid'));
      }
    } catch {
      c.pasteError.set(t('mobile.connect.link.pasteFallback'));
    } finally {
      c.isPasting.set(false);
    }
  };

  const submitPairingLink = async () => {
    if (!sheetOpen() || props.pendingConnection() || c.panel() !== 'more' || disabled() || c.isPasting() || !c.pairingLink().trim()) return;
    const raw = c.pairingLink();
    const parsed = parseDirectOrPairingScan(raw);
    if (parsed.kind !== 'pairing') {
      props.setError(t('mobile.connect.link.invalid'));
      return;
    }
    c.attemptId.set(null);
    await props.onRedeemPairing(parsed.link);
  };

  const submitPassword = () => {
    if (!sheetOpen() || props.pendingConnection()?.reason !== 'password' || disabled() || !c.password().trim()) return;
    void props.onSubmitPassword(c.password());
  };

  const submitRename = () => {
    const target = editing();
    if (!sheetOpen() || props.pendingConnection() || c.panel() !== 'rename' || !target || disabled() || !c.name().trim()) return;
    void props.onRenameConnection(target.id, c.name()).then(saved => {
      if (saved && c.panel() === 'rename' && c.editingId() === target.id) c.panel.set(null);
    });
  };

  const title = computed(() => panel() === 'more' && !pending() && !props.onOpenHistory
    ? t('mobile.connect.link.useLink')
    : sheetTitleText(pending(), panel()));
  const content = () => <>
          <View
            testID="welcome-sheet-header"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              height: optionsHeaderHeight,
              flexShrink: 0,
              paddingLeft: Math.max(20, insetLeft()),
              paddingRight: Math.max(20, insetRight()),
              paddingBottom: 4,
              gap: 8,
            }}
          >
            <Text
              role="header"
              ref={ref => {
                topHeading = ref;
                if (ref) queueMicrotask(() => { if (topHeading === ref && sheetOpen()) setAccessibilityFocus(ref); });
              }}
              class="flex-1 font-semibold"
              style={{ color: p().foreground, fontSize: 16, lineHeight: 22, numberOfLines: 1 }}
            >
              {title()}
            </Text>
            <Button
              testID="welcome-sheet-close"
              disabled={disabled()}
              accessibilityLabel={t('mobile.surface.closeAria')}
              style={{ width: 42, height: 40, alignItems: 'center', justifyContent: 'center', borderRadius: 10 }}
              onPress={closeSheet}
            >
              <Icon name="close" size={20} color={p()['muted-foreground']} />
            </Button>
          </View>

          <Scroll
            testID="welcome-sheet-scroll"
            style={{ flexShrink: 1, minHeight: 0, flexGrow: android || expanded() || previewHeight() !== null ? 1 : 0 }}
            onLayout={event => {
              const next = event.bounds.size.height;
              if (inputFocused() && next < scrollHeight && keyboardFrame().height > 0) input?.reveal({ vertical: 'nearest', animated: false });
              scrollHeight = next;
            }}
            onScroll={event => atScrollTop.set(event.offset.y <= 1)}
            scrollEventThrottle={16}
            keyboardDismissMode="none"
            keyboardShouldPersistTaps="always"
          >
            <View onLayout={event => contentHeight.set(event.bounds.size.height)}
              style={{ paddingLeft: Math.max(25, insetLeft()), paddingRight: Math.max(25, insetRight()), paddingTop: 22, paddingBottom: 22 + bottomPadding() + androidClippedBottom() }}>
            <If when={pending()?.reason === 'pairing'}>
              <View class="gap-4">
                <View class="flex-row items-center gap-3">
                  <Icon name="computer" size={24} color={p()['muted-foreground']} />
                  <Text class="flex-1" style={{ color: p().foreground, fontSize: 13, fontWeight: '500', numberOfLines: 1 }}>
                    {pending()?.label ?? ''}
                  </Text>
                  <If when={props.connections().some(item => item.id === pending()?.id)}>
                    <Button
                      testID="welcome-pairing-delete"
                      disabled={disabled()}
                      accessibilityLabel={t('mobile.instances.deleteAria', { label: pending()?.label ?? '' })}
                      style={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center', borderRadius: 10 }}
                      onPress={() => {
                        const targetId = props.pendingConnection()?.id ?? null;
                        c.editingId.set(targetId);
                        props.onCancelPending();
                        openPanel('remove');
                      }}
                    >
                      <Icon name="delete-bin" size={20} color={p().foreground} />
                    </Button>
                  </If>
                </View>
                <Text style={{ color: p()['muted-foreground'], fontSize: 13 }}>
                  {t('mobile.connect.pairing.reconnectHint')}
                </Text>
                <If when={!!props.error()}>
                  <Text testID="welcome-sheet-error" role="alert" style={{ color: p().foreground, fontSize: 13 }}>
                    {props.error() ?? ''}
                  </Text>
                </If>
                <If when={scanSupported()}><Button
                  testID="welcome-pairing-scan"
                  disabled={disabled()}
                  style={{
                    minHeight: 56,
                    borderRadius: 999,
                    backgroundColor: p().foreground,
                    paddingHorizontal: 20,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 12,
                    opacity: disabled() ? 0.5 : 1,
                  }}
                  onPress={() => { void triggerScan(); }}
                >
                  <View class={c.isScanning() && props.active() && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}>
                    <Icon name={c.isScanning() ? 'loader-4' : 'scan-2'} size={20} color={p().background} />
                  </View>
                  <Text style={{ color: p().background, fontSize: 17, fontWeight: '500' }}>
                    {t(c.isScanning() && props.isBusy() ? 'mobile.connect.connecting' : 'mobile.connect.scanQr')}
                  </Text>
                </Button></If>
                <Button
                  testID="welcome-pairing-use-link"
                  disabled={disabled()}
                  style={{ minHeight: scanSupported() ? 40 : 48, borderRadius: scanSupported() ? 12 : 999, backgroundColor: scanSupported() ? undefined : p().foreground, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 }}
                  onPress={() => {
                    props.onCancelPending();
                    openPanel('more');
                  }}
                >
                  <Text style={{ color: scanSupported() ? p().foreground : p().background, fontSize: scanSupported() ? 15 : 19, fontWeight: '500' }}>
                    {t('mobile.connect.link.useLink')}
                  </Text>
                </Button>
              </View>
            </If>

            <If when={pending()?.reason === 'password'}>
              <View class="gap-4">
                <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500', numberOfLines: 1 }}>
                  {pending()?.label ?? ''}
                </Text>
                <Input
                  testID="welcome-password-input"
                  class="android:placeholder:text-foreground/70"
                  onTouchStart={keepInputTouch}
                  {...inputFocus}
                  masked
                  autoComplete="current-password"
                  returnKeyType="go"
                  onSubmit={submitPassword}
                  value={c.password()}
                  onChange={event => {
                    c.password.set(event.value);
                    props.setError(null);
                  }}
                  accessibilityLabel={t('mobile.connect.password.label')}
                  placeholder={t('mobile.connect.password.placeholder')}
                  disabled={props.isBusy()}
                  style={{
                    height: 36,
                    borderRadius: 8,
                    paddingHorizontal: 12,
                    backgroundColor: p().card,
                    color: p().foreground,
                    borderWidth: 1,
                    borderColor: p().border,
                    fontSize: 16,
                  }}
                />
                <If when={!!props.error()}>
                  <Text testID="welcome-sheet-error" role="alert" style={{ color: p().foreground, fontSize: 13 }}>
                    {props.error() ?? ''}
                  </Text>
                </If>
                <Button
                  testID="welcome-password-submit"
                  disabled={props.isBusy() || !c.password().trim()}
                  style={{
                    minHeight: 56,
                    borderRadius: 999,
                    backgroundColor: p().foreground,
                    alignItems: 'center',
                    justifyContent: 'center',
                    paddingHorizontal: 20,
                    opacity: props.isBusy() || !c.password().trim() ? 0.5 : 1,
                  }}
                  onPress={submitPassword}
                >
                  <Text style={{ color: p().background, fontSize: 17, fontWeight: '500' }}>
                    {t(props.isBusy() ? 'mobile.connect.connecting' : 'mobile.connect.unlockButton')}
                  </Text>
                </Button>
                <Button
                  testID="welcome-password-cancel"
                  disabled={props.isBusy()}
                  style={{ minHeight: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' }}
                  onPress={closeSheet}
                >
                  <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500' }}>
                    {t('mobile.connect.cancelPassword')}
                  </Text>
                </Button>
              </View>
            </If>

            <If when={!pending() && panel() === 'rename' && !!editing()}>
              <View class="gap-4">
                <Input
                  testID="welcome-rename-input"
                  onTouchStart={keepInputTouch}
                  {...inputFocus}
                  value={c.name()}
                  onChange={event => {
                    c.name.set(event.value);
                    props.setError(null);
                  }}
                  disabled={props.isBusy()}
                  accessibilityLabel={t('mobile.instances.label.label')}
                  maxLength={120}
                  autoComplete="off"
                  returnKeyType="done"
                  onSubmit={submitRename}
                  style={{
                    height: 36,
                    borderRadius: 8,
                    paddingHorizontal: 12,
                    backgroundColor: p().card,
                    color: p().foreground,
                    borderWidth: 1,
                    borderColor: p().border,
                    fontSize: 16,
                  }}
                />
                <If when={!!props.error()}>
                  <Text testID="welcome-sheet-error" role="alert" style={{ color: p().foreground, fontSize: 13 }}>
                    {props.error() ?? ''}
                  </Text>
                </If>
                <Button
                  testID="welcome-rename-save"
                  disabled={props.isBusy() || !c.name().trim()}
                  style={{
                    minHeight: 40,
                    borderRadius: 12,
                    backgroundColor: p().muted,
                    alignItems: 'center',
                    justifyContent: 'center',
                    paddingHorizontal: 16,
                    opacity: props.isBusy() || !c.name().trim() ? 0.5 : 1,
                  }}
                  onPress={submitRename}
                >
                  <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500' }}>
                    {t('mobile.instances.saveEdit')}
                  </Text>
                </Button>
              </View>
            </If>

            <If when={!pending() && panel() === 'remove' && !!editing()}>
              <View class="gap-4">
                <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '400', lineHeight: 20 }}>
                  {t('mobile.connect.history.removeHint', { name: editing()?.label ?? '' })}
                </Text>
                <If when={!!props.error()}>
                  <Text testID="welcome-sheet-error" role="alert" style={{ color: p().foreground, fontSize: 13 }}>
                    {props.error() ?? ''}
                  </Text>
                </If>
                <Button
                  testID="welcome-remove-confirm"
                  disabled={props.isBusy()}
                  style={{
                    minHeight: 40,
                    borderRadius: 12,
                    backgroundColor: colorScheme() === 'dark' ? 'rgba(191,97,106,0.12)' : 'rgba(218,30,40,0.07)',
                    borderWidth: 1,
                    borderColor: colorScheme() === 'dark' ? 'rgba(191,97,106,0.2)' : 'rgba(218,30,40,0.12)',
                    alignItems: 'center',
                    justifyContent: 'center',
                    paddingHorizontal: 16,
                    opacity: props.isBusy() ? 0.5 : 1,
                  }}
                  onPress={() => {
                    const target = editing();
                    if (!target || props.isBusy()) return;
                    void props.onRemoveConnection(target.id).then(removed => {
                      if (removed) {
                        c.setConnectionError(target.id);
                        c.panel.set(null);
                        c.attemptId.set(null);
                      }
                    });
                  }}
                >
                  <Text style={{ color: p().destructive, fontSize: 13, fontWeight: '500' }}>
                    {t('mobile.connect.history.remove')}
                  </Text>
                </Button>
                <Button
                  testID="welcome-remove-cancel"
                  disabled={props.isBusy()}
                  style={{ minHeight: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' }}
                  onPress={closeSheet}
                >
                  <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500' }}>
                    {t('mobile.instances.cancelEdit')}
                  </Text>
                </Button>
              </View>
            </If>

            <If when={!pending() && panel() === 'more'}>
              <View style={{ gap: 24 }}>
                <View panActivation={bodyPan()} {...bodyResponder}>
                  <If when={!!props.onOpenHistory}><Text role="header" style={{ color: p().foreground, fontSize: 17, lineHeight: 24, fontWeight: '600', marginBottom: 8 }}>
                    {t('mobile.connect.link.useLink')}
                  </Text></If>
                  <Text testID="welcome-pairing-help" style={{ color: p()['muted-foreground'], fontSize: 16, lineHeight: 25 }}>
                    {t('mobile.connect.link.help')}
                  </Text>
                </View>

                <View style={{ gap: 14 }}>
                  <View testID={pairingInputRowID} class="flex-row items-center" style={{ gap: 10 }}>
                    <Input
                      testID={pairingInputID}
                      class="android:placeholder:text-foreground/70"
                      onTouchStart={keepInputTouch}
                      {...inputFocus}
                      value={c.pairingLink()}
                      onChange={event => {
                        c.pairingLink.set(event.value);
                        c.pasteError.set('');
                        props.setError(null);
                      }}
                      placeholder={t('mobile.connect.link.placeholder')}
                      accessibilityLabel={t('mobile.connect.link.label')}
                      keyboardType="url"
                      autoCapitalize="none"
                      autoCorrect={false}
                      autoComplete="off"
                      returnKeyType="default"
                      onSubmit={() => { void submitPairingLink(); }}
                      disabled={disabled() || c.isPasting()}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        height: 42,
                        borderRadius: 8,
                        paddingHorizontal: 12,
                        backgroundColor: p().muted,
                        color: p().foreground,
                        borderWidth: inputFocused() ? 2 : 0,
                        borderColor: p().ring,
                        fontSize: 16,
                      }}
                    />
                    <If when={platform.os === 'ios'}>
                      <NativeInputMetadata ownerID={pairingInputRowID} inputID={pairingInputID}
                        expectedKind="singleline" label={t('mobile.connect.link.label')} active={sheetOpen()} />
                    </If>
                    <Button
                      testID="welcome-pairing-paste"
                      disabled={disabled() || c.isPasting()}
                      accessibilityLabel={t('mobile.connect.link.paste')}
                      style={{
                        width: 42,
                        height: 42,
                        borderRadius: 10,
                        backgroundColor: p().muted,
                        alignItems: 'center',
                        justifyContent: 'center',
                        opacity: disabled() || c.isPasting() ? 0.5 : 1,
                      }}
                      onPress={() => { void pasteLink(); }}
                    >
                      <Icon name="clipboard" size={20} color={p().foreground} />
                    </Button>
                  </View>

                  <If when={!!(props.error() || c.pasteError())}>
                    <Text testID="welcome-sheet-error" role="alert" style={{ color: p().foreground, fontSize: 13 }}>
                      {props.error() || c.pasteError()}
                    </Text>
                  </If>

                  <Button
                    testID="welcome-pairing-submit"
                    disabled={disabled() || c.isPasting() || !c.pairingLink().trim()}
                    style={{
                      minHeight: 48,
                      borderRadius: 999,
                      backgroundColor: p().foreground,
                      alignItems: 'center',
                      justifyContent: 'center',
                      paddingHorizontal: 20,
                      opacity: disabled() || c.isPasting() || !c.pairingLink().trim() ? 0.5 : 1,
                    }}
                    onPress={() => { void submitPairingLink(); }}
                  >
                    <Text style={{ color: p().background, fontSize: 19, fontWeight: '500' }}>
                      {t(props.isBusy() ? 'mobile.connect.connecting' : 'mobile.connect.connectButton')}
                    </Text>
                  </Button>
                </View>

                <If when={!!props.onOpenHistory}><View panActivation={bodyPan()} {...bodyResponder} style={{ gap: 24 }}>
                <Button
                  testID="welcome-open-history"
                  disabled={disabled()}
                  style={{
                    minHeight: 52,
                    paddingHorizontal: 16,
                    paddingVertical: 12,
                    borderRadius: 10,
                    backgroundColor: p().muted,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 16,
                    opacity: disabled() ? 0.5 : 1,
                  }}
                  onPress={openHistoryFromSheet}
                >
                  <Icon name="history" size={24} color={p().foreground} />
                  <Text class="flex-1" style={{ color: p().foreground, fontSize: 16, fontWeight: '500' }}>
                    {t('mobile.connect.history.title')}
                  </Text>
                  <Icon name="arrow-right-s" size={20} color={p().foreground} />
                </Button>

                <Text style={{ color: p()['muted-foreground'], fontSize: 16, lineHeight: 26 }}>
                  {t('mobile.connect.welcome.scanHint')}
                </Text>
                </View></If>
              </View>
            </If>
            </View>
          </Scroll>
  </>;

  if (android) {
    const canDismiss = () => !props.isBusy() && !c.isScanning();
    return <NativeSheet open={sheetOpen() && !!displayed()} testID="welcome-options-sheet" accessibilityLabel={title()}
      popupClass="bg-background overflow-hidden" detents={androidDetents} grabberAccessibilityLabel={t('mobile.connect.options.resize')}
      onDetentChange={({ detent }) => { if (typeof detent === 'object' && 'fraction' in detent) expanded.set(detent.fraction > .8); }}
      closeOnSwipe={canDismiss()} closeOnBackdropPress={canDismiss()} closeOnEscape={canDismiss()}
      onOpenChange={event => { if (!event.open) closeSheet(); }} onClose={() => { if (!sheetOpen()) hide(props.active()); }}>
      {content()}
    </NativeSheet>;
  }

  return (
    <If when={!!displayed()}>
      <Overlay margin={0} onCancel={closeSheet}
        style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}>
        <View testID="welcome-sheet-backdrop" onPress={closeSheet} accessible={false} focusable={false}
          accessibilityElementsHidden style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: 'rgba(0,0,0,0.45)', opacity: progress }} />
        <View testID="welcome-sheet-viewport" class="flex-1 justify-end items-center"
          style={{ pointerEvents: 'box-none', paddingTop: Math.max(12, safeArea().top), paddingBottom: 'env(keyboard-inset-height)' }}>
        <View
          ref={ref => { surface = ref; }}
          testID="welcome-options-sheet"
          role="dialog"
          accessibilityLabel={title()}
          accessibilityElementsHidden={!sheetOpen()}
          onLayout={event => height.set(event.bounds.size.height)}
          style={{
            width: '100%', maxWidth: optionsMaxWidth, flexShrink: 1, minHeight: 0,
            height: previewHeight() ?? (expanded() ? expandedHeight() : contentHeight() ? fittedHeight() : undefined),
            borderTopLeftRadius: 16, borderTopRightRadius: 16, overflow: 'hidden',
            backgroundColor: p().background,
            opacity: progress, transform: [{ translateY: translate() }],
            pointerEvents: sheetOpen() ? 'auto' : 'none',
          }}
          onTouchStart={event => startDrag(event, 'surface')}
          onMoveShouldSetResponderCapture={event => gesture?.source === 'surface' && dragIntent(event)}
          {...responder}
        >
          <View testID="welcome-sheet-handle" role="button"
            accessibilityLabel={t('mobile.connect.options.resize')}
            accessibilityState={{ expanded: expanded(), disabled: disabled() }}
            onPress={() => { if (!disabled()) commitHeight(!expanded()); }}
            onKeyDown={event => {
              if (disabled()) return;
              if (event.key === 'ArrowUp' || event.key === 'Home') commitHeight(true);
              if (event.key === 'ArrowDown' || event.key === 'End') commitHeight(false);
            }}
            style={{ height: optionsHandleHeight, flexShrink: 0, alignItems: 'center', paddingTop: 12 }}
            panActivation={disabled() ? undefined : { activeOffsetY: 8, failOffsetX: 8 }}
            onTouchStart={event => { event.stopPropagation(); startDrag(event, 'handle'); }}
            onMoveShouldSetResponderCapture={event => gesture?.source === 'handle' && dragIntent(event)}
            {...responder}>
            <View style={{ width: 50, height: 8, borderRadius: 4, backgroundColor: p().foreground, opacity: 0.06 }} />
          </View>
          {content()}
        </View>
        </View>
      </Overlay>
    </If>
  );
}

export function MobileConnectionWelcome(props: MobileConnectionWelcomeProps & { visible?: () => boolean }) {
  const c = props.controller;
  const p = computed(colors);
  const latest = computed(() => props.connections()[0]);
  const latestError = () => c.connectionErrors().get(latest()?.id ?? '');
  const scanSupported = () => props.canScanQr?.() ?? true;
  const linkPrimary = () => !latest() && !scanSupported();
  const sheetOpen = computed(() => c.panel() !== null || props.pendingConnection() !== null);
  const sheetPresent = signal(false);
  const historyOpen = computed(() => c.historyPhase() !== 'closed');
  let alive = true;
  let moreButton: ViewRef | null = null;
  let linkButton: ViewRef | null = null;
  let optionsTrigger: ViewRef | null = null;
  let historyBackButton: ViewRef | null = null;
  const visible = () => alive && (props.visible?.() ?? true);
  const waitingForSheet = signal(false);
  const covered = () => !visible() || sheetOpen() || sheetPresent() || historyOpen() || waitingForSheet();
  const disabled = () => covered() || props.isBusy() || c.isScanning();
  const progress = createAnimatedValue(0);
  const slide = computed(() => progress.interpolate({ inputRange: [0, 1], outputRange: [windowSize().width, 0] }));
  const canDrag = () => visible() && lifecycle() === 'active' && !sheetOpen() && !sheetPresent() && !c.menuId() && !c.isScanning();
  let generation = 0;
  let gesture: { id: number; x: number; y: number; width: number; lastX: number; lastTime: number; lastMove: number; velocity: number; distance: number } | null = null;

  function retireHistory() {
    generation++;
    gesture = null;
    waitingForSheet.set(false);
    progress.set(0);
    c.menuId.set(null);
    c.menuAnchor.set(null);
    c.historyPhase.set('closed');
  }
  cleanup(() => {
    alive = false;
    if (historyOpen()) { c.panel.set(null); c.password.set(''); }
    retireHistory();
  });
  effect(() => {
    const shown = visible();
    const appState = lifecycle();
    const reduced = reduceMotion();
    const optionsRequested = sheetOpen();
    untracked(() => {
      if (!shown) {
        if (optionsRequested || waitingForSheet() || historyOpen()) {
          c.panel.set(null);
          c.password.set('');
          retireHistory();
        }
      } else {
        if (optionsRequested && waitingForSheet()) waitingForSheet.set(false);
        if (appState === 'active' && !reduced) return;
        // There is no animation to finish while covered by the OS or motion is disabled.
        const phase = c.historyPhase();
        if (phase === 'closing') retireHistory();
        if (phase === 'opening' || phase === 'returning' || phase === 'dragging') {
          generation++;
          gesture = null;
          progress.set(1);
          c.historyPhase.set('open');
        }
      }
    });
  });

  async function settleHistory(target: 0 | 1, from: number, interrupted = false) {
    const ticket = ++generation;
    c.historyPhase.set(target === 0 ? 'closing' : from === 0 ? 'opening' : 'returning');
    if (interrupted) from = (await progress.stop()).value;
    if (ticket !== generation || !visible()) return;
    if (!reduceMotion() && lifecycle() === 'active' && from !== target) {
      const result = await progress.timing(target, { duration: Math.max(80, 200 * Math.abs(target - from)), easing: welcomeMotionEasing });
      if (ticket !== generation || !visible() || !result.finished) return;
    }
    if (target === 0) retireHistory();
    else {
      progress.set(1);
      c.historyPhase.set('open');
      if (from === 0) queueMicrotask(() => {
        if (visible() && c.historyPhase() === 'open' && !sheetOpen() && historyBackButton) setAccessibilityFocus(historyBackButton);
      });
    }
  }

  function openHistory() {
    if (disabled() || waitingForSheet()) return;
    props.setError(null);
    void settleHistory(1, 0);
  }

  function backHistory() {
    if (!visible() || sheetOpen() || sheetPresent() || !historyOpen() || c.historyPhase() === 'closing') return;
    if (c.menuId()) { c.menuId.set(null); c.menuAnchor.set(null); return; }
    const interrupted = c.historyPhase() !== 'open';
    gesture = null;
    void settleHistory(0, 1, interrupted);
  }

  function touchStart(event: GestureResponderEvent) {
    if (event.touches.length !== 1) { finishDrag(false); return; }
    if (!canDrag() || !historyOpen() || c.historyPhase() === 'closing' || event.pointerType !== 'touch') return;
    gesture = { id: event.identifier, x: event.pageX, y: event.pageY, width: Math.max(1, windowSize().width),
      lastX: event.pageX, lastTime: event.timestamp, lastMove: event.timestamp, velocity: 0, distance: 0 };
  }

  function dragIntent(event: GestureResponderEvent) {
    if (!gesture || !canDrag() || event.touches.length !== 1 || event.identifier !== gesture.id) return false;
    const dx = event.pageX - gesture.x, dy = event.pageY - gesture.y;
    if (Math.hypot(dx, dy) <= 8) return false;
    if (dx > 0 && Math.abs(dy) < dx) return true;
    gesture = null;
    return false;
  }

  function updateDrag(event: GestureResponderEvent) {
    if (!gesture || event.identifier !== gesture.id) return;
    const dt = event.timestamp - gesture.lastTime, dx = event.pageX - gesture.lastX;
    if (dt > 0 && dx !== 0) {
      gesture.velocity = dx / dt;
      gesture.lastMove = event.timestamp;
    } else if (event.timestamp - gesture.lastMove > 80) gesture.velocity = 0;
    gesture.lastX = event.pageX;
    gesture.lastTime = event.timestamp;
    gesture.distance = Math.max(0, event.pageX - gesture.x);
    progress.set(1 - Math.min(1, gesture.distance / gesture.width));
  }

  function finishDrag(release: boolean, event?: GestureResponderEvent) {
    if (!gesture) return;
    if (c.historyPhase() !== 'dragging') { gesture = null; return; }
    if (event && release && event.identifier === gesture.id) updateDrag(event);
    const { distance, velocity, width } = gesture;
    gesture = null;
    const commit = release && !!event && canDrag()
      && (distance >= Math.min(64, Math.max(40, width * 0.1)) || (distance >= 12 && velocity >= 0.65));
    void settleHistory(commit ? 0 : 1, 1 - Math.min(1, distance / width));
  }
  const compactHeight = computed(() => windowSize().height > 0 && windowSize().height <= 680);
  const headingFontSize = computed(() => Math.min(48, Math.max(40, (windowSize().width || 402) * 0.11)));

  const triggerScan = async () => {
    if (disabled() || !scanSupported()) return;
    c.attemptId.set(null);
    c.isScanning.set(true);
    props.setError(null);
    try {
      await props.onScanQr();
    } finally {
      c.isScanning.set(false);
    }
  };

  const openPanel = (next: WelcomePanel) => {
    props.setError(null);
    c.pasteError.set('');
    c.panel.set(next);
  };

  const latestStatus = computed(() => {
    const item = latest();
    if (!item) return '';
    return savedRowStatus(item, item, {
      attemptId: c.attemptId(),
      isBusy: props.isBusy(),
      pending: props.pendingConnection() !== null,
      panel: c.panel(),
    });
  });

  return (
    <View
      testID="welcome-screen"
      class="flex-1"
      style={{ backgroundColor: p().background }}
    >
      <View testID="welcome-page-content" class="flex-1" accessibilityElementsHidden={covered()} style={{ pointerEvents: covered() ? 'none' : 'auto' }}>
      <Scroll
        class="flex-1"
        keyboardDismissMode="interactive"
        contentStyle={{
          flexDirection: 'column',
          flexGrow: 1,
          paddingTop: safeArea().top + 24,
          paddingBottom: safeArea().bottom + 24,
          paddingLeft: safeArea().left + 28,
          paddingRight: safeArea().right + 28,
        }}
      >
        <View style={{ alignSelf: 'flex-start', marginBottom: 8 }}>
          <YuriWordmark pixelWidth={88} testID="welcome-wordmark" />
        </View>

        <View
          style={{
            flex: 1,
            flexDirection: 'column',
            width: '100%',
            maxWidth: 400,
            alignSelf: 'center',
            gap: compactHeight() ? 24 : 48,
          }}
        >
          <View style={{ flex: 1, flexDirection: 'column', justifyContent: 'center' }}>
            <MobileWelcomeArt compact={compactHeight()} palette={p()}
              active={visible() && !covered() && !c.isScanning()} />

            <View style={{ paddingTop: 12, paddingBottom: linkPrimary() ? 15 : 12 }}>
              <Text
                testID="welcome-heading"
                style={{
                  color: p().foreground,
                  fontSize: headingFontSize(),
                  fontWeight: '600',
                  lineHeight: Math.round(headingFontSize() * 1.2),
                  letterSpacing: Number((-0.045 * headingFontSize()).toFixed(2)),
                }}
              >
                {t(latest() ? 'mobile.connect.history.welcomeBack' : 'mobile.connect.welcome.heading')}
              </Text>
              <Text
                testID="welcome-hint"
                style={{
                  marginTop: 12,
                  color: p()['muted-foreground'],
                  fontSize: 19,
                  lineHeight: 31,
                }}
              >
                {t('mobile.connect.welcome.pairingHint')}
              </Text>
            </View>
          </View>

          <View class="w-full" style={{ flexDirection: 'column', gap: linkPrimary() ? 16 : 12, paddingBottom: linkPrimary() ? 4 : 0 }}>
            <If when={!!latest()}>
              <View style={{ marginBottom: 8 }}>
                <Button
                  testID="welcome-saved-device"
                  disabled={disabled()}
                  style={{
                    minHeight: 76,
                    padding: 16,
                    borderRadius: 10,
                    backgroundColor: p().muted,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 16,
                    opacity: disabled() ? 0.5 : 1,
                  }}
                  onPress={openHistory}
                >
                  <Icon name="computer" size={28} color={p().foreground} />
                  <View class="flex-1 min-w-0" style={{ paddingRight: latestError() ? 40 : 0 }}>
                    <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500', numberOfLines: 1 }}>
                      {latest()?.label ?? ''}
                    </Text>
                    <Text style={{ color: p()['muted-foreground'], fontSize: 12, fontWeight: '400', numberOfLines: 1 }}>
                      {latestStatus()}
                    </Text>
                  </View>
                  <Icon name="arrow-right-s" size={20} color={p()['muted-foreground']} />
                </Button>
                <If when={!!latestError()}>
                  <View class="absolute right-10 top-0 bottom-0 justify-center" style={{ pointerEvents: 'box-none' }}>
                    <WelcomeConnectionError testID="welcome-saved-device-error" message={latestError()!} disabled={disabled()} />
                  </View>
                </If>
              </View>

              <Button
                testID="welcome-continue"
                disabled={disabled()}
                style={{
                  minHeight: 56,
                  borderRadius: 999,
                  backgroundColor: p().foreground,
                  paddingHorizontal: 20,
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: disabled() ? 0.5 : 1,
                }}
                onPress={() => {
                  const target = latest();
                  if (target && !disabled()) void connectWelcomeSaved(props, target);
                }}
              >
                <Text style={{ color: p().background, fontSize: 17, fontWeight: '500' }}>
                  {props.isBusy() && c.attemptId() === latest()?.id
                    ? t('mobile.connect.connecting')
                    : t('mobile.connect.history.continue')}
                </Text>
              </Button>
            </If>

            <If when={scanSupported()}><Button
              testID="welcome-scan-qr"
              disabled={disabled()}
              style={latest()
                ? {
                    minHeight: 40,
                    borderRadius: 12,
                    paddingHorizontal: 16,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 8,
                    opacity: disabled() ? 0.5 : 1,
                  }
                : {
                    minHeight: 56,
                    borderRadius: 999,
                    backgroundColor: p().foreground,
                    paddingHorizontal: 20,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 12,
                    opacity: disabled() ? 0.5 : 1,
                  }}
              onPress={() => { void triggerScan(); }}
            >
              <View class={c.isScanning() && visible() && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}>
                <Icon
                  name={c.isScanning() ? 'loader-4' : 'scan-2'}
                  size={20}
                  color={latest() ? p().foreground : p().background}
                />
              </View>
              <Text style={{ color: latest() ? p().foreground : p().background, fontSize: latest() ? 13 : 17, fontWeight: '500' }}>
                {t(c.isScanning() && props.isBusy() ? 'mobile.connect.connecting' : 'mobile.connect.scanQr')}
              </Text>
            </Button></If>
            <If when={linkPrimary()}>
              <Button testID="welcome-use-link" disabled={disabled()} ref={ref => { linkButton = ref; }}
                onPress={() => { optionsTrigger = linkButton; openPanel('more'); }}
                style={{ minHeight: 48, borderRadius: 999, backgroundColor: p().foreground, alignItems: 'center', justifyContent: 'center', opacity: disabled() ? 0.5 : 1 }}>
                <Text style={{ color: p().background, fontSize: 19, fontWeight: '500' }}>{t('mobile.connect.link.useLink')}</Text>
              </Button>
            </If>

            <If when={!!props.error() && !sheetOpen() && !historyOpen()}>
              <Text testID="welcome-error" role="alert" style={{ color: p().foreground, fontSize: 13 }}>
                {props.error() ?? ''}
              </Text>
            </If>

            <Button
              testID="welcome-more-options"
              ref={ref => { moreButton = ref; }}
              disabled={disabled()}
              style={{
                alignSelf: 'center',
                minHeight: 40,
                paddingHorizontal: 16,
                borderRadius: 12,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: disabled() ? 0.5 : 1,
              }}
              onPress={() => { optionsTrigger = moreButton; openPanel('more'); }}
            >
              <Text style={{ color: p()['muted-foreground'], fontSize: 15, fontWeight: '500' }}>
                {t('mobile.connect.welcome.moreOptions')}
              </Text>
            </Button>
          </View>
        </View>
      </Scroll>
      </View>

      <If when={historyOpen() && visible()}>
        <Overlay testID="welcome-history-overlay" margin={0} onCancel={backHistory}
          style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}>
          <View accessibilityElementsHidden style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: 'rgba(0,0,0,0.45)', opacity: progress, pointerEvents: 'none' }} />
          <View testID="welcome-history-motion" role="dialog" accessibilityLabel={t('mobile.connect.history.title')}
            accessibilityElementsHidden={sheetOpen() || sheetPresent() || c.historyPhase() === 'closing'}
            class="flex-1"
            style={{ opacity: progress, transform: [{ translateX: slide() }] }}
            panActivation={{ direction: 'right', activeOffsetX: 8 }}
            onTouchStartCapture={touchStart}
            onMoveShouldSetResponderCapture={dragIntent}
            onResponderGrant={event => {
              if (!gesture || !canDrag()) return false;
              generation++;
              c.historyPhase.set('dragging');
              updateDrag(event);
              return true;
            }}
            onResponderMove={event => { if (canDrag() && event.touches.length === 1) updateDrag(event); else finishDrag(false); }}
            onResponderRelease={event => finishDrag(true, event)}
            onResponderTerminate={() => finishDrag(false)}
            onTouchCancelCapture={() => finishDrag(false)}>
            <WelcomeHistoryPage {...props} active={() => visible() && c.historyPhase() === 'open' && !sheetOpen() && !sheetPresent()}
              onBackRef={ref => { historyBackButton = ref; }} onCloseHistory={backHistory} />
          </View>
        </Overlay>
      </If>
      <WelcomeOptionsSheet {...props} active={visible}
        onPresenceChange={present => sheetPresent.set(present)}
        onOpenHistory={() => {
          if (!historyOpen()) waitingForSheet.set(true);
          c.panel.set(null);
        }}
        onClose={() => {
          if (waitingForSheet()) {
            waitingForSheet.set(false);
            openHistory();
          } else {
            const target = historyOpen() ? historyBackButton : optionsTrigger ?? moreButton;
            queueMicrotask(() => { if (target && visible() && !sheetOpen()) setAccessibilityFocus(target); });
          }
          optionsTrigger = null;
        }} />
    </View>
  );
}

function WelcomeHistoryPage(props: MobileConnectionWelcomeProps & {
  active: () => boolean;
  onBackRef: (ref: ViewRef | null) => void;
  onCloseHistory: () => void;
}) {
  const c = props.controller;
  const nativeBack = hasUIKitNavigation();
  const p = computed(colors);
  const latest = computed(() => props.connections()[0]);
  const disabled = computed(() => !props.active() || props.isBusy() || c.isScanning());
  const scanSupported = () => props.canScanQr?.() ?? true;
  const sheetOpen = computed(() => c.panel() !== null || props.pendingConnection() !== null);

  const triggerScan = async () => {
    if (disabled() || !scanSupported()) return;
    c.attemptId.set(null);
    c.isScanning.set(true);
    props.setError(null);
    try {
      await props.onScanQr();
    } finally {
      c.isScanning.set(false);
    }
  };

  const openPanel = (next: WelcomePanel) => {
    props.setError(null);
    c.pasteError.set('');
    c.panel.set(next);
  };

  const selectedMenuConnection = computed(() => props.connections().find(item => item.id === c.menuId()) ?? null);
  const systemMenu = platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0;
  const historyActions = (connectionID: string) => [
    { id: `rename:${connectionID}`, label: t('mobile.connect.history.rename'), icon: 'pencil' },
    { id: `remove:${connectionID}`, label: t('mobile.connect.history.remove'), icon: 'trash', destructive: true },
  ];
  const historyActionStyle = () => ({ width: 36, height: 36, alignItems: 'center' as const, justifyContent: 'center' as const, borderRadius: 10, opacity: disabled() ? 0.5 : 1 });
  function selectHistoryAction(connectionID: string | undefined, id: string) {
    c.menuId.set(null);
    c.menuAnchor.set(null);
    if (disabled() || (id !== 'rename' && id !== 'remove')) return;
    const target = props.connections().find(item => item.id === connectionID);
    if (!target) return;
    c.editingId.set(target.id);
    if (id === 'rename') c.name.set(target.label);
    openPanel(id);
  }

  const content = (
    <View testID="welcome-history" class="flex-1 bg-background">
      <View class="flex-1" style={{ backgroundColor: p().background, paddingTop: nativeBack ? safeArea().top + 44 : 0 }}>
        <If when={!nativeBack}><View
          style={{
            paddingTop: Math.max(4, safeArea().top),
            paddingHorizontal: 16,
            minHeight: Math.max(4, safeArea().top) + 56,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
          }}
        >
          <Button
            testID="welcome-history-back"
            ref={props.onBackRef}
            accessibilityLabel={t('header.actions.backAria')}
            style={{
              width: 40,
              height: 40,
              borderRadius: 999,
              backgroundColor: p().muted,
              alignItems: 'center',
              justifyContent: 'center',
            }}
            onPress={props.onCloseHistory}
          >
            <Icon name="arrow-left-s" size={20} color={p().foreground} />
          </Button>
          <View class="flex-1 items-center justify-center px-1">
            <Text style={{ color: p().foreground, fontSize: 15, fontWeight: '600', numberOfLines: 1 }}>
              {t('mobile.connect.history.title')}
            </Text>
          </View>
          <View style={{ width: 40, height: 40 }} />
        </View></If>

        <Scroll class="flex-1" contentStyle={{ paddingHorizontal: 24, paddingVertical: 24 }}>
          <If when={!nativeBack}><Text style={{ color: p().foreground, fontSize: 15, fontWeight: '600', marginBottom: 12 }}>
            {t('mobile.connect.history.title')}
          </Text></If>
          <If when={props.connections().length === 0}>
            <Text style={{ color: p()['muted-foreground'], fontSize: 13, fontWeight: '400', lineHeight: 19 }}>
              {t('mobile.connect.saved.empty')}
            </Text>
          </If>

          <Each of={props.connections()}>
            {saved => {
              const rowBusy = () => props.isBusy() && c.attemptId() === saved().id && !sheetOpen();
              const rowError = () => c.connectionErrors().get(saved().id);
              let anchorNode: ViewRef | null = null;
              return (
                <View
                  style={{
                    borderBottomWidth: 1,
                    borderBottomColor: p().border,
                    paddingVertical: 12,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <Button
                    testID={`welcome-history-row-${saved().id}`}
                    disabled={disabled()}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      minHeight: 68,
                      paddingVertical: 12,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 16,
                      opacity: disabled() ? 0.5 : 1,
                    }}
                    onPress={() => { if (!disabled()) void connectWelcomeSaved(props, saved()); }}
                  >
                    <Icon name={rowBusy() ? 'loader-4' : 'computer'} size={28} color={p().foreground} />
                    <View class="flex-1 min-w-0">
                      <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500', numberOfLines: 1 }}>
                        {saved().label}
                      </Text>
                      <Text style={{ color: p()['muted-foreground'], fontSize: 12, fontWeight: '400', numberOfLines: 1 }}>
                        {savedRowStatus(saved(), latest(), {
                          attemptId: c.attemptId(),
                          isBusy: props.isBusy(),
                          pending: props.pendingConnection() !== null,
                          panel: c.panel(),
                        })}
                      </Text>
                    </View>
                  </Button>

                  <If when={!!rowError()}>
                    <WelcomeConnectionError testID={`welcome-history-error-${saved().id}`} message={rowError()!} disabled={disabled()} />
                  </If>

                  {systemMenu ? <MenuButton testID={`welcome-history-actions-${saved().id}`} disabled={disabled()}
                    accessibilityLabel={t('mobile.connect.history.actions', { name: saved().label })}
                    style={historyActionStyle()} items={historyActions(saved().id)} onSelect={({ id }) => {
                      const connectionID = saved().id;
                      if (id === `rename:${connectionID}`) selectHistoryAction(connectionID, 'rename');
                      if (id === `remove:${connectionID}`) selectHistoryAction(connectionID, 'remove');
                    }}>
                    <Icon name="more" size={20} color={p().foreground} />
                  </MenuButton> : <View ref={ref => { anchorNode = ref; }}>
                    <Button
                      testID={`welcome-history-actions-${saved().id}`}
                      disabled={disabled()}
                      accessibilityLabel={t('mobile.connect.history.actions', { name: saved().label })}
                      style={historyActionStyle()}
                      onPress={() => {
                        if (disabled()) return;
                        c.menuAnchor.set(anchorNode);
                        c.menuId.set(c.menuId() === saved().id ? null : saved().id);
                      }}
                    >
                      <Icon name="more" size={20} color={p().foreground} />
                    </Button>
                  </View>}
                </View>
              );
            }}
          </Each>

          <If when={!!props.error() && !sheetOpen()}>
            <Text testID="welcome-history-error" role="alert" style={{ color: p().foreground, fontSize: 13, marginTop: 12 }}>
              {props.error() ?? ''}
            </Text>
          </If>
        </Scroll>

        <View
          style={{
            paddingTop: 16,
            paddingHorizontal: 24,
            paddingBottom: Math.max(16, safeArea().bottom),
            alignItems: 'center',
          }}
        >
          <View style={{ marginBottom: 20 }}>
            <YuriMark pixelSize={36} opacity={0.4} decorative />
          </View>
          <If when={scanSupported()}><Button
            testID="welcome-history-scan"
            disabled={disabled()}
            style={{
              width: '100%',
              minHeight: 40,
              borderRadius: 12,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              opacity: disabled() ? 0.5 : 1,
            }}
            onPress={() => { void triggerScan(); }}
          >
            <View class={c.isScanning() && props.active() && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}>
              <Icon name={c.isScanning() ? 'loader-4' : 'scan-2'} size={20} color={p().foreground} />
            </View>
            <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500' }}>
              {t(c.isScanning() && props.isBusy() ? 'mobile.connect.connecting' : 'mobile.connect.scanQr')}
            </Text>
          </Button></If>
          <Button
            testID="welcome-history-use-link"
            disabled={disabled()}
            style={{
              width: '100%',
              minHeight: 40,
              borderRadius: 12,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: disabled() ? 0.5 : 1,
            }}
            onPress={() => openPanel('more')}
          >
            <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500' }}>
              {t('mobile.connect.link.useLink')}
            </Text>
          </Button>
        </View>
      </View>

      <If when={!!selectedMenuConnection() && !!c.menuAnchor()}>
        <Overlay
          testID="welcome-history-menu"
          anchor={c.menuAnchor()!}
          placement="bottom"
          align="end"
          offset={6}
          margin={12}
          onPressOutside={() => c.menuId.set(null)}
          onCancel={() => c.menuId.set(null)}
        >
          <View
            style={{
              minWidth: 180,
              borderRadius: 12,
              backgroundColor: p().card,
              borderWidth: 1,
              borderColor: p().border,
              padding: 4,
              gap: 2,
            }}
          >
            <Button
              testID="welcome-history-menu-rename"
              style={{
                minHeight: 38,
                paddingHorizontal: 12,
                borderRadius: 8,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
              }}
              onPress={() => selectHistoryAction(selectedMenuConnection()?.id, 'rename')}
            >
              <Icon name="edit" size={16} color={p().foreground} />
              <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500' }}>
                {t('mobile.connect.history.rename')}
              </Text>
            </Button>
            <Button
              testID="welcome-history-menu-remove"
              style={{
                minHeight: 38,
                paddingHorizontal: 12,
                borderRadius: 8,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
              }}
              onPress={() => selectHistoryAction(selectedMenuConnection()?.id, 'remove')}
            >
              <Icon name="delete-bin" size={16} color={p().destructive} />
              <Text style={{ color: p().destructive, fontSize: 13, fontWeight: '500' }}>
                {t('mobile.connect.history.remove')}
              </Text>
            </Button>
          </View>
        </Overlay>
      </If>

    </View>
  );
  return nativeBack ? <SubviewNavigation transparent title={t('mobile.connect.history.title')} backID="welcome-history-back" onBack={props.onCloseHistory}
    titleView={<View ref={props.onBackRef} accessible role="header" accessibilityLabel={t('mobile.connect.history.title')}>
      <Text class="text-base font-semibold text-foreground" style={{ numberOfLines: 1 }}>{t('mobile.connect.history.title')}</Text>
    </View>}>
    {content}
  </SubviewNavigation> : content;
}
