import { Clipboard, cleanup, colorScheme, computed, createAnimatedValue, effect, keyboardFrame, lifecycle, Overlay, platform, reduceMotion, safeArea, Scroll, setAccessibilityFocus, signal, Text, untracked, View, windowSize, type GestureResponderEvent, type JSX, type ViewRef } from 'nsh';
import { Button, Input, MenuButton } from 'nsh/base';
import { releaseHeightVelocity, resolveHeightSnap, sampleHeight, type HeightSample } from '../ui/src/components/ui/heightSnapPhysics';
import { formatTandemLogin } from '../ui/src/lib/tandemLogin';
import { Icon } from './Icon';
import { YuriMark, YuriWordmark } from './branding';
import { NativeConfirmDialogHost } from './confirm-dialog';
import { t } from './i18n';
import { createActive, createInterval, createStore } from './kit';
import type { Connection } from './model';
import { parseLoginLink, type HomeSurfacePhase } from './mobile-init-model';
import { MobileWelcomeArt, welcomePalette } from './mobile-welcome-art';
import { NativeInputMetadata } from './native-input-metadata';
import { NativeSheet } from './native-sheet';
import { hasUIKitNavigation, SubviewNavigation } from './subview-navigation';

import { parseSwarmRecovery } from './swarm-account-input';
import type { SwarmStatus } from './swarm-types';

export type WelcomePanel = 'more' | 'rename' | 'remove' | 'swarm' | null;
export type SwarmWelcomeMode = 'signIn' | 'register' | 'recover' | 'directory';
export type PendingWelcomeConnection = { id: string; label: string; reason: 'pairing' | 'password' } | null;
export type MobileWelcomeSwarmProps = Readonly<{
  status: () => SwarmStatus;
  mode: () => SwarmWelcomeMode;
  setMode: (mode: SwarmWelcomeMode) => void;
  busy: () => boolean;
  error: () => string | null;
  setError: (message: string | null) => void;
  pendingJoinRequestId: () => string | null;
  recoveryBundle: () => string | null;
  inviteInput: () => string;
  setInviteInput: (value: string) => void;
  accountId: () => string;
  setAccountId: (value: string) => void;
  recoveryInput: () => string;
  setRecoveryInput: (value: string) => void;
  directoryUrl: () => string;
  setDirectoryUrl: (value: string) => void;
  issuerId: () => string;
  setIssuerId: (value: string) => void;
  relayUrl: () => string;
  setRelayUrl: (value: string) => void;
  onSaveDirectory: () => Promise<void>;
  onUseBuiltIn: () => Promise<void>;
  onSaveCustomDirectory?: () => Promise<void>;
  onSignIn: () => Promise<void>;
  onRegister: () => Promise<void>;
  onRecover: () => Promise<void>;
  onConfirmRecovery: () => void;
  onClaimDecision: (current: () => boolean) => Promise<void>;
  onCancelPending: () => void;
  onSignOut: () => Promise<void>;
  onRefresh: () => Promise<void>;
}>;
export type MobileConnectionWelcomeProps = {
  connections: () => readonly Connection[]; isBusy: () => boolean; error: () => string | null; setError: (message: string | null) => void;
  pendingConnection: () => PendingWelcomeConnection; canScanQr?: () => boolean; onCancelPending: () => void;
  onScanQr: () => Promise<void>; onRedeemPairing: (link: string) => Promise<void>; onConnectSaved: (saved: Connection) => Promise<string | void>;
  onSubmitPassword: (password: string) => Promise<void>; onRenameConnection: (id: string, label: string) => Promise<boolean>;
  onRemoveConnection: (id: string) => Promise<boolean>; controller: WelcomeUiController; testIDPrefix?: string;
  swarm?: MobileWelcomeSwarmProps;
};
type WelcomeHistoryPhase = 'closed' | 'opening' | 'open' | 'dragging' | 'returning' | 'closing';
export type WelcomeUiController = ReturnType<typeof createWelcomeUiController>;

export function createWelcomeUiController() {
  const [state, setState] = createStore({
    panel: null as WelcomePanel, attemptId: null as string | null, connectionErrors: new Map<string, string>(),
    editingId: null as string | null, isScanning: false, isPasting: false, menuId: null as string | null,
    menuAnchor: null as ViewRef | null, name: '', password: '', pairingLink: '', pasteError: '', historyPhase: 'closed' as WelcomeHistoryPhase,
  });
  const bind = <K extends keyof typeof state>(key: K) => Object.assign(() => state[key](), { set: (value: ReturnType<(typeof state)[K]>) => setState(key, value as never) });
  return {
    panel: bind('panel'), attemptId: bind('attemptId'), connectionErrors: bind('connectionErrors'), editingId: bind('editingId'),
    isScanning: bind('isScanning'), isPasting: bind('isPasting'), menuId: bind('menuId'), menuAnchor: bind('menuAnchor'),
    name: bind('name'), password: bind('password'), pairingLink: bind('pairingLink'), pasteError: bind('pasteError'), historyPhase: bind('historyPhase'),
    setConnectionError(id: string, message?: string) { if (state.connectionErrors().get(id) === message) return; const next = new Map(state.connectionErrors()); if (message) next.set(id, message); else next.delete(id); setState('connectionErrors', next); },
    resetAll() { setState.reset({ connectionErrors: new Map(), pairingLink: '' }); },
  };
}

const colors = () => welcomePalette(), motionEasing: [number, number, number, number] = [0.32, 0.72, 0, 1];
const optionsHandleHeight = 40, optionsHeaderHeight = 44, optionsMaxWidth = 512, pairingInputRowID = 'welcome-pairing-input-row', pairingInputID = 'welcome-pairing-link';
const absoluteFill = { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 } as const;
const scanSupportedOf = (props: MobileConnectionWelcomeProps) => props.canScanQr?.() ?? true;
const clearMenu = (c: WelcomeUiController) => { c.menuId.set(null); c.menuAnchor.set(null); };
const focusLater = (when: () => boolean, target: () => ViewRef | null) => queueMicrotask(() => { const ref = target(); if (ref && when()) setAccessibilityFocus(ref); });
const motionTiming = (v: ReturnType<typeof createAnimatedValue>, target: 0 | 1, from: number) => v.timing(target, { duration: Math.max(80, 200 * Math.abs(target - from)), easing: motionEasing });
const shouldDismissSwipe = (size: number, distance: number, velocity: number) => distance >= Math.min(64, Math.max(40, size * 0.1)) || (distance >= 12 && velocity >= 0.65);
const openWelcomePanel = (props: MobileConnectionWelcomeProps, next: WelcomePanel) => { props.setError(null); props.controller.pasteError.set(''); props.controller.panel.set(next); };
const iconBox = (width: number, height = width, extra?: Record<string, unknown>) => ({ width, height, alignItems: 'center' as const, justifyContent: 'center' as const, borderRadius: 10, ...extra });

async function runWelcomeScan(props: MobileConnectionWelcomeProps, disabled: boolean, clearPaste = false) {
  if (disabled || !scanSupportedOf(props)) return;
  const c = props.controller;
  c.attemptId.set(null); c.isScanning.set(true); props.setError(null); if (clearPaste) c.pasteError.set('');
  try { await props.onScanQr(); } finally { c.isScanning.set(false); }
}
async function connectWelcomeSaved(props: MobileConnectionWelcomeProps, saved: Connection) {
  const c = props.controller;
  c.attemptId.set(saved.id); c.setConnectionError(saved.id); c.password.set(''); props.setError(null);
  const message = await props.onConnectSaved(saved);
  if (message) c.setConnectionError(saved.id, message);
}
function updateDragVelocity(s: { lastPos: number; lastTime: number; lastMove: number; velocity: number }, pos: number, ts: number) {
  const delta = pos - s.lastPos, elapsed = ts - s.lastTime;
  if (elapsed > 0 && delta !== 0) { s.velocity = delta / elapsed; s.lastMove = ts; } else if (ts - s.lastMove > 80) s.velocity = 0;
  s.lastPos = pos; s.lastTime = ts;
}
function createOpacityPulse(active: () => boolean, frames: number[], duration: number, delay?: number) {
  const opacity = createAnimatedValue(1);
  effect(() => {
    if (!active() || reduceMotion() || lifecycle() !== 'active') { opacity.set(1); return; }
    if (frames[0] !== 1) opacity.set(frames[0]);
    void opacity.keyframes(frames, { duration, ...(delay !== undefined ? { delay } : {}), easing: 'easeInOut', iterations: 'infinite' });
    return () => { void opacity.stop(); };
  });
  return opacity;
}
const dragResponders = (onGrant: (e: GestureResponderEvent) => boolean, onMove: (e: GestureResponderEvent) => void, onFinish: (released: boolean, e?: GestureResponderEvent) => void) =>
  ({ onResponderGrant: onGrant, onResponderMove: onMove, onResponderRelease: (e: GestureResponderEvent) => onFinish(true, e), onResponderTerminate: () => onFinish(false), onTouchCancelCapture: () => onFinish(false) });
const checkSwipeIntent = (g: { id: number; x: number; y: number } | null, e: GestureResponderEvent, allow: boolean, match: (dx: number, dy: number) => boolean, onReject: () => void) => {
  if (!g || !allow || e.touches.length !== 1 || e.identifier !== g.id) return false;
  const dx = e.pageX - g.x, dy = e.pageY - g.y;
  if (Math.hypot(dx, dy) <= 8) return false;
  if (match(dx, dy)) return true;
  onReject(); return false;
};
const hasVerifiedSwarmDirectory = (st: SwarmStatus) =>
  st.hasBuiltInProfile === true || Boolean(st.directoryUrl && st.issuerId);
const effectiveSwarmMode = (sw: MobileWelcomeSwarmProps): SwarmWelcomeMode =>
  hasVerifiedSwarmDirectory(sw.status()) ? sw.mode() : 'directory';
const swarmSheetTitle = (sw: MobileWelcomeSwarmProps) => {
  if (sw.recoveryBundle()) return t('settings.swarm.recovery.section');
  if (!sw.status().connected && sw.pendingJoinRequestId()) return t('settings.swarm.joinPending.section');
  const mode = effectiveSwarmMode(sw);
  if (mode === 'register') return t('settings.swarm.account.register');
  if (mode === 'recover') return t('settings.swarm.account.recover');
  if (mode === 'directory') return t('settings.swarm.account.directory');
  return t('settings.swarm.account.signIn');
};
const sheetTitleText = (pending: PendingWelcomeConnection, panel: WelcomePanel) =>
  panel === 'swarm' && !pending ? t('settings.swarm.account.signIn')
  : t(pending ? (pending.reason === 'pairing' ? 'mobile.connect.pairing.expired' : 'mobile.connect.password.label') : panel === 'rename' ? 'mobile.connect.history.rename' : panel === 'remove' ? 'mobile.connect.history.remove' : 'mobile.connect.welcome.moreOptions');
const savedRowStatus = (saved: Connection, latest: Connection | undefined, props: MobileConnectionWelcomeProps) => {
  const c = props.controller;
  return c.attemptId() === saved.id && props.isBusy() && props.pendingConnection() === null && c.panel() !== 'rename' && c.panel() !== 'remove'
    ? t('mobile.connect.connecting') : t(saved.id === latest?.id && saved.lastUsedAt > 0 ? 'mobile.connect.history.lastUsed' : 'mobile.instances.status.saved');
};

const WelcomeErrorText = (props: { testID: string; message: string | null | undefined; marginTop?: number }) => {
  const p = computed(colors);
  return <If when={!!props.message}><Text testID={props.testID} role="alert" style={{ color: p().foreground, fontSize: 13, ...(props.marginTop ? { marginTop: props.marginTop } : {}) }}>{props.message ?? ''}</Text></If>;
};
const WelcomeDeviceMeta = (props: { label: string; status: string; padRight?: number }) => {
  const p = computed(colors);
  return <View class="flex-1 min-w-0" style={props.padRight ? { paddingRight: props.padRight } : undefined}>
    <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500', numberOfLines: 1 }}>{props.label}</Text>
    <Text style={{ color: p()['muted-foreground'], fontSize: 12, fontWeight: '400', numberOfLines: 1 }}>{props.status}</Text>
  </View>;
};
function WelcomeScanButton(props: { testID: string; disabled: boolean; primary: boolean; fullWidth?: boolean; active: boolean; isScanning: boolean; isBusy: boolean; onPress: () => void }) {
  const p = computed(colors), fg = () => (props.primary ? p().background : p().foreground);
  return <Button testID={props.testID} disabled={props.disabled} onPress={props.onPress}
    style={{ ...(props.fullWidth ? { width: '100%' } : {}), minHeight: props.primary ? 56 : 40, borderRadius: props.primary ? 999 : 12, ...(props.primary ? { backgroundColor: p().foreground, paddingHorizontal: 20 } : props.fullWidth ? {} : { paddingHorizontal: 16 }), flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: props.primary ? 12 : 8, opacity: props.disabled ? 0.5 : 1 }}>
    <View class={props.isScanning && props.active && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name={props.isScanning ? 'loader-4' : 'scan-2'} size={20} color={fg()} /></View>
    <Text style={{ color: fg(), fontSize: props.primary ? 17 : 13, fontWeight: '500' }}>{t(props.isScanning && props.isBusy ? 'mobile.connect.connecting' : 'settings.swarm.login.scan')}</Text>
  </Button>;
}
function WelcomeActionButton(props: { testID: string; label: string; variant: 'primary' | 'primaryCompact' | 'muted' | 'ghost' | 'destructive'; disabled?: boolean; fullWidth?: boolean; fontSize?: number; textColor?: string; ref?: (ref: ViewRef | null) => void; onPress: () => void }) {
  const p = computed(colors), dark = () => colorScheme() === 'dark';
  const variantStyle = () => props.variant === 'primary' ? { minHeight: 56, borderRadius: 999, backgroundColor: p().foreground, paddingHorizontal: 20 }
    : props.variant === 'primaryCompact' ? { minHeight: 48, borderRadius: 999, backgroundColor: p().foreground, paddingHorizontal: 20 }
    : props.variant === 'muted' ? { minHeight: 40, borderRadius: 12, backgroundColor: p().muted, paddingHorizontal: 16 }
    : props.variant === 'destructive' ? { minHeight: 40, borderRadius: 12, paddingHorizontal: 16, borderWidth: 1, backgroundColor: dark() ? 'rgba(191,97,106,0.12)' : 'rgba(218,30,40,0.07)', borderColor: dark() ? 'rgba(191,97,106,0.2)' : 'rgba(218,30,40,0.12)' }
    : { minHeight: 40, borderRadius: 12 };
  const color = () => props.textColor ?? (props.variant === 'primary' || props.variant === 'primaryCompact' ? p().background : props.variant === 'destructive' ? p().destructive : p().foreground);
  const size = () => props.fontSize ?? (props.variant === 'primary' ? 17 : props.variant === 'primaryCompact' ? 19 : 13);
  return <Button testID={props.testID} ref={props.ref} disabled={props.disabled} style={{ alignItems: 'center', justifyContent: 'center', ...(props.fullWidth ? { width: '100%' } : {}), opacity: props.disabled ? 0.5 : 1, ...variantStyle() }} onPress={props.onPress}><Text style={{ color: color(), fontSize: size(), fontWeight: '500' }}>{props.label}</Text></Button>;
}
function WelcomeConnectionError(props: { testID: string; message: string; disabled: boolean }) {
  const p = computed(colors), anchor = signal<ViewRef | null>(null), close = () => anchor.set(null);
  let button: ViewRef | null = null;
  effect(() => { if (props.disabled || lifecycle() !== 'active') close(); });
  return <View style={{ pointerEvents: 'box-none' }}>
    <Button testID={props.testID} ref={ref => { button = ref; }} disabled={props.disabled} accessibilityLabel={t('mobile.connect.history.failed')} style={{ width: 40, height: 44, alignItems: 'center', justifyContent: 'center' }} onPress={() => anchor.set(anchor() ? null : button)}><View class="items-center justify-center"><View class="absolute rounded-full" style={{ width: 12, height: 12, backgroundColor: 'white' }} /><Icon name="error-warning-fill" size={20} color={p().destructive} /></View></Button>
    <If when={!!anchor() && !props.disabled}><Overlay testID={`${props.testID}-tooltip`} anchor={anchor()!} placement="bottom" align="end" offset={6} margin={12} onPressOutside={close} onCancel={close}><View style={{ maxWidth: 280, borderRadius: 12, borderWidth: 1, borderColor: p().border, backgroundColor: p().card, padding: 12 }}><Text role="alert" style={{ color: p().foreground, fontSize: 13 }}>{props.message}</Text></View></Overlay></If>
  </View>;
}
function StartupBusyLine(props: { text: string; accessibilityLabel: string; color: string }) {
  const dot = (delay: number) => <Text style={{ color: props.color, fontSize: 12, opacity: createOpacityPulse(() => true, [0.2, 1, 0.2], 1200, delay) }}>.</Text>;
  return <View class="flex-row justify-center items-baseline" accessible accessibilityLabel={props.accessibilityLabel}><Text accessibilityElementsHidden style={{ color: props.color, fontSize: 12, textAlign: 'center', flexShrink: 1 }}>{props.text}</Text><View accessibilityElementsHidden class="flex-row" style={{ marginLeft: 3 }}>{dot(0)}{dot(200)}{dot(400)}</View></View>;
}
export function StartupConnectionSplash(props: { surface?: Extract<HomeSurfacePhase, { phase: 'splash' }>; connecting?: boolean; onCancel?: () => void }) {
  const p = computed(colors), recovery = () => props.surface?.recovery ?? 'none', label = () => props.surface?.connectingLabel ?? undefined, opacity = createOpacityPulse(() => recovery() === 'none', [1, 0.65, 1], 1800);
  return <View testID="startup-splash" class="flex-1 items-center justify-center" style={{ backgroundColor: p().background, position: 'relative' }}>
    <View style={{ opacity }}><YuriMark builtIn pixelSize={120} testID="startup-splash-logo" /></View>
    <If when={recovery() === 'none' && (!!label() || props.connecting === true)}><View testID="startup-splash-status" style={{ position: 'absolute', left: 0, right: 0, top: '50%', marginTop: 84, paddingHorizontal: 24, alignItems: 'center', gap: 2 }}>
      <If when={!!label()}><Text style={{ color: p()['muted-foreground'], fontSize: 12, textAlign: 'center' }}>{t('mobile.connect.splash.connectingTo')}</Text><StartupBusyLine text={label()!} accessibilityLabel={label()!} color={p().foreground} /></If>
      <If when={!label()}><StartupBusyLine text={t('mobile.connect.connecting').replace(/[.…]+$/, '')} accessibilityLabel={t('mobile.connect.connecting')} color={p().foreground} /></If>
    </View></If>
    <If when={recovery() !== 'none'}><Scroll testID="startup-recovery" style={{ position: 'absolute', left: 0, right: 0, top: '50%', bottom: 0, marginTop: 84 }} contentStyle={{ paddingHorizontal: 24, paddingBottom: safeArea().bottom + 12, alignItems: 'center', gap: 16 }}>
      <View class="w-full items-center gap-2" style={{ maxWidth: 336 }}><Text style={{ color: p().foreground, fontSize: 16, fontWeight: '600', textAlign: 'center' }}>{t('sessionAuth.error.networkTitle')}</Text><Text style={{ color: p()['muted-foreground'], fontSize: 14, lineHeight: 21, textAlign: 'center' }}>{t('sessionAuth.error.networkDescription')}</Text></View>
      <Button testID="startup-recovery-switch" style={{ minHeight: 36, paddingHorizontal: 14, borderRadius: 10, backgroundColor: p().muted, alignItems: 'center', justifyContent: 'center' }} onPress={() => props.onCancel?.()}><Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500' }}>{t('mobile.connect.cancelPassword')}</Text></Button>
    </Scroll></If>
  </View>;
}

export function WelcomeOptionsSheet(props: MobileConnectionWelcomeProps & { active: () => boolean; onOpenHistory?: () => void; onPresenceChange: (present: boolean) => void; onClose?: () => void }) {
  const c = props.controller, android = platform.os === 'android', p = computed(colors), scanSupported = () => scanSupportedOf(props);
  const sheetOpen = computed(() => props.active() && (c.panel() !== null || props.pendingConnection() !== null)), disabled = computed(() => !sheetOpen() || props.isBusy() || c.isScanning());
  const [ui, setUi] = createStore({ displayed: null as { pending: PendingWelcomeConnection; panel: WelcomePanel } | null, height: 0, contentHeight: 0, expanded: false, previewHeight: null as number | null, inputFocused: false, atScrollTop: true });
  const pending = () => ui.displayed()?.pending ?? null, panel = () => ui.displayed()?.panel ?? null, progress = createAnimatedValue(0), androidDetents = [.66, .98];
  const available = () => Math.max(0, windowSize().height - Math.max(12, safeArea().top) - keyboardFrame().height), expandedHeight = () => Math.min(windowSize().height * 0.98, available());
  const androidClippedBottom = () => android && !ui.expanded() && keyboardFrame().height <= 0 ? Math.max(0, windowSize().height - safeArea().top) * (androidDetents[1] - androidDetents[0]) : 0;
  const fittedHeight = () => Math.min(available(), ui.contentHeight() + optionsHandleHeight + optionsHeaderHeight), sideMargin = () => Math.max(0, (windowSize().width - optionsMaxWidth) / 2);
  const translate = computed(() => progress.interpolate({ inputRange: [0, 1], outputRange: [ui.height(), 0] })), editing = computed(() => props.connections().find(item => item.id === c.editingId()) ?? null);
  let topHeading: ViewRef | null = null, surface: ViewRef | null = null, input: ViewRef | null = null, scrollHeight = 0, generation = 0, leaving = false;
  let gesture: { id: number; x: number; y: number; lastPos: number; lastTime: number; lastMove: number; velocity: number; source: 'surface' | 'body' | 'handle'; startHeight: number; collapsedHeight: number; distance: number; captured: boolean; samples: HeightSample[] } | null = null;

  const hide = (notify: boolean) => { generation++; leaving = false; gesture = null; progress.set(0); setUi({ previewHeight: null, expanded: false, displayed: null }); props.onPresenceChange(false); if (notify) props.onClose?.(); };
  async function exit() {
    const ticket = ++generation; leaving = true; gesture = null; input?.blur();
    if (!reduceMotion() && lifecycle() === 'active') { const { value } = await progress.stop(); if (ticket !== generation) return; if (value > 0) { await motionTiming(progress, 0, value); if (ticket !== generation) return; } }
    // The history handoff must run after the sheet's exit, including a dragged exit.
    hide(true);
  }
  effect(() => {
    const active = props.active(), open = sheetOpen(), immediate = reduceMotion() || lifecycle() !== 'active', current = open ? { pending: props.pendingConnection(), panel: c.panel() } : null;
    untracked(() => {
      if (android) { if (current) { if (!ui.displayed()) props.onPresenceChange(true); setUi('displayed', current); } return; }
      if (!active) { if (ui.displayed()) { input?.blur(); hide(false); } return; }
      if (!current) { if (ui.displayed()) void exit(); return; }
      const entering = !ui.displayed(), reopening = leaving; leaving = false;
      if (entering) { props.onPresenceChange(true); setUi('atScrollTop', true); }
      setUi('displayed', current);
      if (entering || reopening || immediate) {
        const ticket = ++generation;
        if (immediate) { gesture = null; setUi('previewHeight', null); progress.set(1); }
        else void (async () => { const from = reopening ? (await progress.stop()).value : 0; if (ticket === generation) await motionTiming(progress, 1, from); })();
      }
    });
  });
  cleanup(() => { generation++; });

  const openPanel = (next: WelcomePanel) => openWelcomePanel(props, next);
  const closeSheet = () => {
    if (disabled()) return;
    if (/^yuri:\/\/(?:login|connect)\b/i.test(c.pairingLink().trim())) c.pairingLink.set('');
    props.swarm?.setInviteInput('');
    if (props.pendingConnection()) { props.onCancelPending(); c.password.set(''); } else openPanel(null);
  };
  const commitHeight = (next: boolean) => { if (!reduceMotion()) surface?.animateLayout({ type: 'spring', stiffness: 576, damping: 48, mass: 1 }); setUi({ expanded: next, previewHeight: null }); };
  function startDrag(e: GestureResponderEvent, source: 'surface' | 'body' | 'handle') {
    if (e.touches.length !== 1) { finishDrag(false); return; }
    gesture = null;
    if (e.pointerType !== 'touch' || disabled() || lifecycle() !== 'active' || (source !== 'handle' && !ui.atScrollTop()) || ui.height() <= 0) return;
    const startHeight = ui.height();
    gesture = { id: e.identifier, x: e.pageX, y: e.pageY, lastPos: e.pageY, lastTime: e.timestamp, lastMove: e.timestamp, velocity: 0, source, startHeight, collapsedHeight: fittedHeight(), distance: 0, captured: false, samples: [{ height: startHeight, time: e.timestamp }] };
  }
  const dragIntent = (e: GestureResponderEvent, source: 'surface' | 'body' | 'handle') =>
    gesture?.source === source && checkSwipeIntent(gesture, e, !disabled(), (dx, dy) => (source === 'handle' || dy > 0) && Math.abs(dx) < Math.abs(dy), () => { gesture = null; });
  function moveDrag(e: GestureResponderEvent) {
    if (!gesture || gesture.id !== e.identifier) return;
    updateDragVelocity(gesture, e.pageY, e.timestamp);
    gesture.distance = e.pageY - gesture.y;
    const proposed = gesture.startHeight - gesture.distance, handle = gesture.source === 'handle';
    if (handle) { sampleHeight(gesture.samples, proposed, e.timestamp); setUi('previewHeight', Math.min(expandedHeight(), Math.max(gesture.collapsedHeight, proposed))); }
    progress.set(Math.max(0, Math.min(1, proposed / Math.max(1, handle ? gesture.collapsedHeight : gesture.startHeight))));
  }
  function finishDrag(released: boolean, e?: GestureResponderEvent) {
    if (!gesture) return;
    if (e && released) moveDrag(e);
    const { captured, source, startHeight, collapsedHeight, distance, velocity, samples } = gesture; gesture = null;
    if (!captured) return;
    const handle = source === 'handle', proposed = startHeight - distance, from = Math.max(0, Math.min(1, proposed / Math.max(1, handle ? collapsedHeight : startHeight)));
    const heightVelocity = e && handle ? releaseHeightVelocity(samples, e.timestamp) : 0;
    if (released && !disabled() && (handle ? proposed <= collapsedHeight - 64 || (startHeight <= collapsedHeight + 1 && distance > 8 && heightVelocity < -0.55) : shouldDismissSwipe(startHeight, distance, velocity))) { closeSheet(); return; }
    if (handle) commitHeight(released && !disabled() ? resolveHeightSnap([{ id: false, height: collapsedHeight }, { id: true, height: expandedHeight() }], ui.expanded(), proposed, heightVelocity, -distance) : ui.expanded());
    if (reduceMotion() || from === 1) progress.set(1); else void motionTiming(progress, 1, from);
  }
  const responder = dragResponders(
    e => { if (!gesture || gesture.id !== e.identifier || disabled()) return false; gesture.captured = true; moveDrag(e); return true; },
    e => { if (!disabled() && e.touches.length === 1) moveDrag(e); else finishDrag(false); }, finishDrag,
  );
  const inputCommon = { onTouchStart: (e: GestureResponderEvent) => { finishDrag(false); e.stopPropagation(); }, ref: (ref: ViewRef | null) => { input = ref; setUi('inputFocused', false); }, onFocus: () => setUi('inputFocused', true), onBlur: () => setUi('inputFocused', false) };
  // A native pan gate inside Scroll wins against scrolling, so attach it only
  // to non-editable regions at the top boundary.
  const bodyResponder = { ...responder, onTouchStart: (e: GestureResponderEvent) => { e.stopPropagation(); startDrag(e, 'body'); }, onMoveShouldSetResponderCapture: (e: GestureResponderEvent) => dragIntent(e, 'body') };
  const bodyPan = () => (!android && !disabled() && ui.atScrollTop() ? { direction: 'down' as const, activeOffsetY: 8 } : undefined);
  const pasteLink = async () => {
    if (disabled() || c.isPasting()) return;
    c.isPasting.set(true); c.pasteError.set('');
    try { const value = await Clipboard.readText(); c.pairingLink.set(value); props.setError(null); if (value.trim() && parseLoginLink(value).kind !== 'login') props.setError(t('settings.swarm.login.invalid')); }
    catch { c.pasteError.set(t('mobile.connect.link.pasteFallback')); } finally { c.isPasting.set(false); }
  };
  const submitPairingLink = async () => {
    if (!sheetOpen() || props.pendingConnection() || c.panel() !== 'more' || disabled() || c.isPasting() || !c.pairingLink().trim()) return;
    const parsed = parseLoginLink(c.pairingLink());
    if (parsed.kind !== 'login') { props.setError(t('settings.swarm.login.invalid')); return; }
    c.attemptId.set(null);
    await props.onRedeemPairing(formatTandemLogin(parsed.login));
    if (!props.error()) {
      c.pairingLink.set('');
      if (props.swarm && (props.swarm.pendingJoinRequestId() || props.swarm.status().pendingJoinRequestId)) {
        c.panel.set(null);
      }
    }
  };
  const submitPassword = () => { if (sheetOpen() && props.pendingConnection()?.reason === 'password' && !disabled() && c.password().trim()) void props.onSubmitPassword(c.password()); };
  const submitRename = () => { const target = editing(); if (sheetOpen() && !props.pendingConnection() && c.panel() === 'rename' && target && !disabled() && c.name().trim()) void props.onRenameConnection(target.id, c.name()).then(saved => { if (saved && c.panel() === 'rename' && c.editingId() === target.id) c.panel.set(null); }); };
  const title = computed(() => {
    if (!pending() && panel() === 'swarm' && props.swarm) return swarmSheetTitle(props.swarm);
    return panel() === 'more' && !pending() && !props.onOpenHistory ? t('settings.swarm.login.paste') : sheetTitleText(pending(), panel());
  });
  const swarmPrimaryInSheet = () => Boolean(props.swarm && props.swarm.status().hasBuiltInProfile === true && props.connections().length === 0);
  const cardInputStyle = () => ({ height: 36, borderRadius: 8, paddingHorizontal: 12, backgroundColor: p().card, color: p().foreground, borderWidth: 1, borderColor: p().border, fontSize: 16 });
  const sheetFieldStyle = (flex = false) => ({ ...(flex ? { flex: 1, minWidth: 0 } : {}), height: 42, borderRadius: 8, paddingHorizontal: 12, backgroundColor: p().muted, color: p().foreground, fontSize: 16 });
  const pasteSwarmField = async (sw: MobileWelcomeSwarmProps, kind: 'invite' | 'recovery') => {
    if (disabled() || sw.busy() || c.isPasting()) return;
    c.isPasting.set(true);
    try {
      const value = await Clipboard.readText();
      if (kind === 'invite') {
        sw.setInviteInput(value);
        sw.setError(value.trim() && parseLoginLink(value).kind !== 'login' ? t('settings.swarm.login.invalid') : null);
      } else {
        sw.setRecoveryInput(value);
        sw.setError(value.trim() && !parseSwarmRecovery(value) ? t('settings.swarm.account.invalidRecovery') : null);
      }
    } catch {
      sw.setError(t('mobile.connect.link.pasteFallback'));
    } finally {
      c.isPasting.set(false);
    }
  };
  const content = () => <>
    <View testID="welcome-sheet-header" style={{ flexDirection: 'row', alignItems: 'center', height: optionsHeaderHeight, flexShrink: 0, paddingLeft: Math.max(20, safeArea().left - sideMargin()), paddingRight: Math.max(20, safeArea().right - sideMargin()), paddingBottom: 4, gap: 8 }}>
      <Text role="header" ref={ref => { topHeading = ref; if (ref) focusLater(() => topHeading === ref && sheetOpen(), () => ref); }} class="flex-1 font-semibold" style={{ color: p().foreground, fontSize: 16, lineHeight: 22, numberOfLines: 1 }}>{title()}</Text>
      <Button testID="welcome-sheet-close" disabled={disabled()} accessibilityLabel={t('mobile.surface.closeAria')} style={iconBox(42, 40)} onPress={closeSheet}><Icon name="close" size={20} color={p()['muted-foreground']} /></Button>
    </View>
    <Scroll testID="welcome-sheet-scroll" style={{ flexShrink: 1, minHeight: 0, flexGrow: android || ui.expanded() || ui.previewHeight() !== null ? 1 : 0 }}
      onLayout={e => { const next = e.bounds.size.height; if (ui.inputFocused() && next < scrollHeight && keyboardFrame().height > 0) input?.reveal({ vertical: 'nearest', animated: false }); scrollHeight = next; }}
      onScroll={e => setUi('atScrollTop', e.offset.y <= 1)} scrollEventThrottle={16} keyboardDismissMode="none" keyboardShouldPersistTaps="always">
      <View onLayout={e => setUi('contentHeight', e.bounds.size.height)} style={{ paddingLeft: Math.max(25, safeArea().left - sideMargin()), paddingRight: Math.max(25, safeArea().right - sideMargin()), paddingTop: 22, paddingBottom: 22 + Math.max(16, safeArea().bottom) + androidClippedBottom() }}>
        <If when={pending()?.reason === 'pairing'}><View class="gap-4">
          <View class="flex-row items-center gap-3"><Icon name="computer" size={24} color={p()['muted-foreground']} /><Text class="flex-1" style={{ color: p().foreground, fontSize: 13, fontWeight: '500', numberOfLines: 1 }}>{pending()?.label ?? ''}</Text><If when={props.connections().some(item => item.id === pending()?.id)}><Button testID="welcome-pairing-delete" disabled={disabled()} accessibilityLabel={t('mobile.instances.deleteAria', { label: pending()?.label ?? '' })} style={iconBox(36)} onPress={() => { c.editingId.set(props.pendingConnection()?.id ?? null); props.onCancelPending(); openPanel('remove'); }}><Icon name="delete-bin" size={20} color={p().foreground} /></Button></If></View>
          <Text style={{ color: p()['muted-foreground'], fontSize: 13 }}>{t('mobile.connect.pairing.reconnectHint')}</Text>
          <WelcomeErrorText testID="welcome-sheet-error" message={props.error()} />
          <If when={scanSupported()}><WelcomeScanButton testID="welcome-pairing-scan" disabled={disabled()} primary active={props.active()} isScanning={c.isScanning()} isBusy={props.isBusy()} onPress={() => { void runWelcomeScan(props, disabled(), true); }} /></If>
          <Button testID="welcome-pairing-use-link" disabled={disabled()} style={{ minHeight: scanSupported() ? 40 : 48, borderRadius: scanSupported() ? 12 : 999, backgroundColor: scanSupported() ? undefined : p().foreground, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 }} onPress={() => { props.onCancelPending(); openPanel('more'); }}><Text style={{ color: scanSupported() ? p().foreground : p().background, fontSize: scanSupported() ? 15 : 19, fontWeight: '500' }}>{t('settings.swarm.login.paste')}</Text></Button>
        </View></If>
        <If when={pending()?.reason === 'password'}><View class="gap-4">
          <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '500', numberOfLines: 1 }}>{pending()?.label ?? ''}</Text>
          <Input testID="welcome-password-input" class="android:placeholder:text-foreground/70" {...inputCommon} masked autoComplete="current-password" returnKeyType="go" onSubmit={submitPassword} value={c.password()} onChange={e => { c.password.set(e.value); props.setError(null); }} accessibilityLabel={t('mobile.connect.password.label')} placeholder={t('mobile.connect.password.placeholder')} disabled={props.isBusy()} style={cardInputStyle()} />
          <WelcomeErrorText testID="welcome-sheet-error" message={props.error()} />
          <WelcomeActionButton testID="welcome-password-submit" variant="primary" disabled={props.isBusy() || !c.password().trim()} label={t(props.isBusy() ? 'mobile.connect.connecting' : 'mobile.connect.unlockButton')} onPress={submitPassword} />
          <WelcomeActionButton testID="welcome-password-cancel" variant="ghost" disabled={props.isBusy()} label={t('mobile.connect.cancelPassword')} onPress={closeSheet} />
        </View></If>
        <If when={!pending() && panel() === 'rename' && !!editing()}><View class="gap-4">
          <Input testID="welcome-rename-input" {...inputCommon} value={c.name()} onChange={e => { c.name.set(e.value); props.setError(null); }} disabled={props.isBusy()} accessibilityLabel={t('mobile.instances.label.label')} maxLength={120} autoComplete="off" returnKeyType="done" onSubmit={submitRename} style={cardInputStyle()} />
          <WelcomeErrorText testID="welcome-sheet-error" message={props.error()} />
          <WelcomeActionButton testID="welcome-rename-save" variant="muted" disabled={props.isBusy() || !c.name().trim()} label={t('mobile.instances.saveEdit')} onPress={submitRename} />
        </View></If>
        <If when={!pending() && panel() === 'remove' && !!editing()}><View class="gap-4">
          <Text style={{ color: p().foreground, fontSize: 13, fontWeight: '400', lineHeight: 20 }}>{t('mobile.connect.history.removeHint', { name: editing()?.label ?? '' })}</Text>
          <WelcomeErrorText testID="welcome-sheet-error" message={props.error()} />
          <WelcomeActionButton testID="welcome-remove-confirm" variant="destructive" disabled={props.isBusy()} label={t('mobile.connect.history.remove')} onPress={() => { const target = editing(); if (target && !props.isBusy()) void props.onRemoveConnection(target.id).then(removed => { if (removed) { c.setConnectionError(target.id); c.panel.set(null); c.attemptId.set(null); } }); }} />
          <WelcomeActionButton testID="welcome-remove-cancel" variant="ghost" disabled={props.isBusy()} label={t('mobile.instances.cancelEdit')} onPress={closeSheet} />
        </View></If>
        <If when={!pending() && panel() === 'more'}><View style={{ gap: 24 }}>
          <View panActivation={bodyPan()} {...bodyResponder}><If when={!!props.onOpenHistory}><Text role="header" style={{ color: p().foreground, fontSize: 17, lineHeight: 24, fontWeight: '600', marginBottom: 8 }}>{t('settings.swarm.login.paste')}</Text></If><Text testID="welcome-pairing-help" style={{ color: p()['muted-foreground'], fontSize: 16, lineHeight: 25 }}>{t('settings.swarm.login.confirmHint')}</Text></View>
          <View style={{ gap: 14 }}>
            <View testID={pairingInputRowID} class="flex-row items-center" style={{ gap: 10 }}>
              <Input testID={pairingInputID} class="android:placeholder:text-foreground/70" {...inputCommon} value={c.pairingLink()} onChange={e => { c.pairingLink.set(e.value); c.pasteError.set(''); props.setError(null); }} placeholder={t('settings.swarm.login.paste')} accessibilityLabel={t('settings.swarm.login.link')} keyboardType="url" autoCapitalize="none" autoCorrect={false} autoComplete="off" returnKeyType="default" onSubmit={() => { void submitPairingLink(); }} disabled={disabled() || c.isPasting()} style={{ flex: 1, minWidth: 0, height: 42, borderRadius: 8, paddingHorizontal: 12, backgroundColor: p().muted, color: p().foreground, borderWidth: ui.inputFocused() ? 2 : 0, borderColor: p().ring, fontSize: 16 }} />
              <If when={platform.os === 'ios'}><NativeInputMetadata ownerID={pairingInputRowID} inputID={pairingInputID} expectedKind="singleline" label={t('settings.swarm.login.link')} active={sheetOpen()} /></If>
              <Button testID="welcome-pairing-paste" disabled={disabled() || c.isPasting()} accessibilityLabel={t('settings.swarm.login.paste')} style={iconBox(42, 42, { backgroundColor: p().muted, opacity: disabled() || c.isPasting() ? 0.5 : 1 })} onPress={() => { void pasteLink(); }}><Icon name="clipboard" size={20} color={p().foreground} /></Button>
            </View>
            <WelcomeErrorText testID="welcome-sheet-error" message={props.error() || c.pasteError()} />
            <WelcomeActionButton testID="welcome-pairing-submit" variant="primaryCompact" disabled={disabled() || c.isPasting() || !c.pairingLink().trim()} label={t(props.isBusy() ? 'mobile.connect.connecting' : 'settings.swarm.login.confirm')} onPress={() => { void submitPairingLink(); }} />
          </View>
          <If when={swarmPrimaryInSheet() && scanSupported()}>
            <Button testID="welcome-more-scan-qr" disabled={disabled()} onPress={() => { if (!sheetOpen() || disabled() || props.pendingConnection() || c.panel() !== 'more') return; openPanel(null); void runWelcomeScan(props, disabled(), true); }} style={{ minHeight: 52, paddingHorizontal: 16, paddingVertical: 12, borderRadius: 10, backgroundColor: p().muted, flexDirection: 'row', alignItems: 'center', gap: 16, opacity: disabled() ? 0.5 : 1 }}><Icon name="scan-2" size={22} color={p().foreground} /><Text class="flex-1" style={{ color: p().foreground, fontSize: 16, fontWeight: '500' }}>{t('mobile.connect.scanQr')}</Text><Icon name="arrow-right-s" size={20} color={p().foreground} /></Button>
          </If>
          <If when={!!props.swarm}>
            <Button testID={swarmPrimaryInSheet() ? 'welcome-open-swarm-directory' : 'welcome-open-swarm'} disabled={disabled()} onPress={() => {
              if (!sheetOpen() || disabled() || props.pendingConnection() || c.panel() !== 'more' || !props.swarm) return;
              const sw = props.swarm;
              sw.setError(null);
              sw.setMode(swarmPrimaryInSheet() || !hasVerifiedSwarmDirectory(sw.status()) ? 'directory' : 'signIn');
              openPanel('swarm');
              void sw.onRefresh();
            }} style={{ minHeight: 52, paddingHorizontal: 16, paddingVertical: 12, borderRadius: 10, backgroundColor: p().muted, flexDirection: 'row', alignItems: 'center', gap: 16, opacity: disabled() ? 0.5 : 1 }}><Icon name="computer" size={22} color={p().foreground} /><Text class="flex-1" style={{ color: p().foreground, fontSize: 16, fontWeight: '500' }}>{swarmPrimaryInSheet() || !(props.swarm && hasVerifiedSwarmDirectory(props.swarm.status())) ? t('settings.swarm.account.directory') : t('settings.swarm.account.signIn')}</Text><Icon name="arrow-right-s" size={20} color={p().foreground} /></Button>
          </If>
          <If when={!!props.onOpenHistory}><View panActivation={bodyPan()} {...bodyResponder} style={{ gap: 24 }}>
            <Button testID="welcome-open-history" disabled={disabled()} onPress={() => { if (!sheetOpen() || disabled() || props.pendingConnection() || c.panel() !== 'more') return; props.setError(null); c.pasteError.set(''); props.onOpenHistory?.(); }} style={{ minHeight: 52, paddingHorizontal: 16, paddingVertical: 12, borderRadius: 10, backgroundColor: p().muted, flexDirection: 'row', alignItems: 'center', gap: 16, opacity: disabled() ? 0.5 : 1 }}><Icon name="history" size={24} color={p().foreground} /><Text class="flex-1" style={{ color: p().foreground, fontSize: 16, fontWeight: '500' }}>{t('mobile.connect.history.title')}</Text><Icon name="arrow-right-s" size={20} color={p().foreground} /></Button>
            <Text style={{ color: p()['muted-foreground'], fontSize: 16, lineHeight: 26 }}>{t('mobile.connect.welcome.scanHint')}</Text>
          </View></If>
        </View></If>
        <If when={!pending() && panel() === 'swarm' && !!props.swarm}>{(() => {
          const sw = props.swarm;
          if (!sw) return null;
          const st = () => sw.status();
          const swBusy = () => disabled() || sw.busy();
          const pendingId = () => sw.pendingJoinRequestId();
          const recoveryBundle = () => sw.recoveryBundle();
          const hasBuiltIn = () => st().hasBuiltInProfile === true;
          const directoryReady = () => hasVerifiedSwarmDirectory(st());
          const mode = () => effectiveSwarmMode(sw);
          const customIssuerValid = () => /^[0-9a-f]{64}$/i.test(sw.issuerId().trim());
          const switchMode = (next: SwarmWelcomeMode) => { sw.setError(null); sw.setMode(next); };
          const modeLink = (testID: string, label: string, next: SwarmWelcomeMode) => (
            <Button testID={testID} disabled={swBusy()} onPress={() => switchMode(next)} style={{ minHeight: 36, paddingHorizontal: 6, justifyContent: 'center', opacity: swBusy() ? 0.5 : 1 }}>
              <Text style={{ color: p()['muted-foreground'], fontSize: 13, fontWeight: '500' }}>{label}</Text>
            </Button>
          );
          return <View testID="welcome-swarm-panel" style={{ gap: 16 }}>
            <If when={!!recoveryBundle()}>
              <View testID="swarm-recovery-confirm-card" style={{ gap: 14 }}>
                <Text testID="swarm-recovery-hint" style={{ color: p()['muted-foreground'], fontSize: 15, lineHeight: 22 }}>{t('settings.swarm.account.recoveryHint')}</Text>
                <View style={{ padding: 14, borderRadius: 10, backgroundColor: p().muted }}>
                  <Text testID="swarm-recovery-key" style={{ color: p().foreground, fontSize: 13, lineHeight: 20 }}>{recoveryBundle() ?? ''}</Text>
                </View>
                <WelcomeErrorText testID="swarm-sheet-error" message={sw.error()} />
                <WelcomeActionButton testID="swarm-copy-recovery-btn" variant="muted" fullWidth disabled={swBusy()} label={t('settings.swarm.recovery.copyAll')} onPress={() => { const bundle = recoveryBundle(); if (bundle) void Clipboard.writeText(bundle).catch(() => {}); }} />
                <WelcomeActionButton testID="swarm-confirm-recovery-btn" variant="primaryCompact" fullWidth disabled={swBusy()} label={t('settings.swarm.recovery.confirmSaved')} onPress={() => sw.onConfirmRecovery()} />
              </View>
            </If>
            <If when={!recoveryBundle() && st().connected}>
              <View testID="swarm-connected-view" style={{ gap: 14 }}>
                <If when={!!st().self?.accountId}><Text style={{ color: p().foreground, fontSize: 15, fontWeight: '500' }}>{st().self?.accountId ?? ''}</Text></If>
                <WelcomeErrorText testID="swarm-sheet-error" message={sw.error()} />
                <WelcomeActionButton testID="swarm-signout-btn" variant="destructive" fullWidth disabled={swBusy()} label={t('settings.swarm.account.signOut')} onPress={() => { void sw.onSignOut(); }} />
              </View>
            </If>
            <If when={!recoveryBundle() && !st().connected && !pendingId()}>
              <If when={mode() === 'signIn'}>
                <View testID="swarm-signin-view" style={{ gap: 14 }}>
                  <View testID="swarm-invite-input-row" class="flex-row items-center" style={{ backgroundColor: p().muted, borderRadius: 16, paddingLeft: 16, paddingRight: 5, minHeight: 52 }}>
                    <Icon name="lock" size={19} color={p()['muted-foreground']} />
                    <Input masked testID="swarm-invite-input" class="android:placeholder:text-foreground/70" {...inputCommon} value={sw.inviteInput()} onChange={e => { sw.setInviteInput(e.value); sw.setError(null); }} placeholder={t('settings.swarm.login.paste')} accessibilityLabel={t('settings.swarm.login.link')} autoCapitalize="none" autoCorrect={false} autoComplete="off" returnKeyType="go" onSubmit={() => { void sw.onSignIn(); }} disabled={swBusy() || c.isPasting()} style={{ ...sheetFieldStyle(true), backgroundColor: 'transparent' }} />
                    <Button testID="swarm-invite-paste" disabled={swBusy() || c.isPasting()} accessibilityLabel={t('settings.swarm.login.paste')} style={iconBox(42, 42, { backgroundColor: p().muted, opacity: swBusy() || c.isPasting() ? 0.5 : 1 })} onPress={() => { void pasteSwarmField(sw, 'invite'); }}><Icon name="clipboard" size={20} color={p().foreground} /></Button>
                  </View>
                  <WelcomeErrorText testID="swarm-sheet-error" message={sw.error()} />
                  <WelcomeActionButton testID="swarm-signin-btn" variant="primaryCompact" fullWidth disabled={swBusy() || c.isPasting() || !directoryReady() || !sw.inviteInput().trim()} label={sw.busy() ? t('common.loading') : t('settings.swarm.account.signIn')} onPress={() => { void sw.onSignIn(); }} />
                  <If when={scanSupported()}>
                    <WelcomeScanButton testID="swarm-scan-login-btn" disabled={swBusy()} primary={false} active={props.active()} isScanning={c.isScanning()} isBusy={props.isBusy()} onPress={() => { void runWelcomeScan(props, swBusy()); }} />
                  </If>
                  <View style={{ flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 16 }}>
                    {modeLink('swarm-mode-directory', t('settings.swarm.account.directory'), 'directory')}
                  </View>
                </View>
              </If>
              <If when={mode() === 'directory'}>
                <View testID="swarm-directory-view" style={{ gap: 12 }}>
                  <Input testID="swarm-directory-url" class="android:placeholder:text-foreground/70" {...inputCommon} value={sw.directoryUrl()} onChange={e => { sw.setDirectoryUrl(e.value); sw.setError(null); }} placeholder={t('settings.swarm.account.directoryUrl')} accessibilityLabel={t('settings.swarm.account.directoryUrl')} keyboardType="url" autoCapitalize="none" autoCorrect={false} autoComplete="off" disabled={swBusy()} style={sheetFieldStyle()} />
                  <Input testID="swarm-issuer-id" class="android:placeholder:text-foreground/70" {...inputCommon} value={sw.issuerId()} onChange={e => { sw.setIssuerId(e.value); sw.setError(null); }} placeholder={t('settings.swarm.account.issuer')} accessibilityLabel={t('settings.swarm.account.issuer')} autoCapitalize="none" autoCorrect={false} autoComplete="off" disabled={swBusy()} style={sheetFieldStyle()} />
                  <Input testID="swarm-relay-url" class="android:placeholder:text-foreground/70" {...inputCommon} value={sw.relayUrl()} onChange={e => { sw.setRelayUrl(e.value); sw.setError(null); }} placeholder={t('settings.swarm.account.relay')} accessibilityLabel={t('settings.swarm.account.relay')} keyboardType="url" autoCapitalize="none" autoCorrect={false} autoComplete="off" disabled={swBusy()} style={sheetFieldStyle()} />
                  <WelcomeErrorText testID="swarm-sheet-error" message={sw.error()} />
                  <WelcomeActionButton testID="swarm-directory-save-btn" variant="primaryCompact" fullWidth disabled={swBusy() || !sw.directoryUrl().trim() || !customIssuerValid()} label={sw.busy() ? t('common.loading') : t('mobile.instances.saveEdit')} onPress={() => { void sw.onSaveDirectory(); }} />
                  <If when={hasBuiltIn()}>
                    <WelcomeActionButton testID="swarm-use-builtin-btn" variant="ghost" fullWidth disabled={swBusy()} label={t('settings.swarm.account.builtin')} onPress={() => { void sw.onUseBuiltIn(); }} />
                  </If>
                  <If when={directoryReady()}>
                    <WelcomeActionButton testID="swarm-directory-back" variant="ghost" fullWidth disabled={swBusy()} label={t('mobile.instances.cancelEdit')} onPress={() => switchMode('signIn')} />
                  </If>
                </View>
              </If>
            </If>
          </View>;
        })()}</If>
      </View>
    </Scroll>
  </>;

  if (android) {
    const canDismiss = () => !props.isBusy() && !c.isScanning();
    return <NativeSheet open={sheetOpen() && !!ui.displayed()} testID="welcome-options-sheet" accessibilityLabel={title()} popupClass="bg-background overflow-hidden" detents={androidDetents} grabberAccessibilityLabel={t('mobile.connect.options.resize')} onDetentChange={({ detent }) => { if (typeof detent === 'object' && 'fraction' in detent) setUi('expanded', detent.fraction > .8); }} closeOnSwipe={canDismiss()} closeOnBackdropPress={canDismiss()} closeOnEscape={canDismiss()} onOpenChange={e => { if (!e.open) closeSheet(); }} onClose={() => { if (!sheetOpen()) hide(props.active()); }}>{content()}<If when={sheetOpen() && !!ui.displayed()}><NativeConfirmDialogHost /></If></NativeSheet>;
  }
  return <If when={!!ui.displayed()}><Overlay margin={0} onCancel={closeSheet} style={absoluteFill}>
    <View testID="welcome-sheet-backdrop" onPress={closeSheet} accessible={false} focusable={false} accessibilityElementsHidden style={{ ...absoluteFill, backgroundColor: 'rgba(0,0,0,0.45)', opacity: progress }} />
    <View testID="welcome-sheet-viewport" class="flex-1 justify-end items-center" style={{ pointerEvents: 'box-none', paddingTop: Math.max(12, safeArea().top), paddingBottom: 'env(keyboard-inset-height)' }}>
      <View ref={ref => { surface = ref; }} testID="welcome-options-sheet" role="dialog" accessibilityLabel={title()} accessibilityElementsHidden={!sheetOpen()} onLayout={e => setUi('height', e.bounds.size.height)}
        style={{ width: '100%', maxWidth: optionsMaxWidth, flexShrink: 1, minHeight: 0, height: ui.previewHeight() ?? (ui.expanded() ? expandedHeight() : ui.contentHeight() ? fittedHeight() : undefined), borderTopLeftRadius: 16, borderTopRightRadius: 16, overflow: 'hidden', backgroundColor: p().background, opacity: progress, transform: [{ translateY: translate() }], pointerEvents: sheetOpen() ? 'auto' : 'none' }}
        onTouchStart={e => startDrag(e, 'surface')} onMoveShouldSetResponderCapture={e => dragIntent(e, 'surface')} {...responder}>
        <View testID="welcome-sheet-handle" role="button" accessibilityLabel={t('mobile.connect.options.resize')} accessibilityState={{ expanded: ui.expanded(), disabled: disabled() }} onPress={() => { if (!disabled()) commitHeight(!ui.expanded()); }}
          onKeyDown={e => { if (disabled()) return; if (e.key === 'ArrowUp' || e.key === 'Home') commitHeight(true); if (e.key === 'ArrowDown' || e.key === 'End') commitHeight(false); }}
          style={{ height: optionsHandleHeight, flexShrink: 0, alignItems: 'center', paddingTop: 12 }} panActivation={disabled() ? undefined : { activeOffsetY: 8, failOffsetX: 8 }}
          onTouchStart={e => { e.stopPropagation(); startDrag(e, 'handle'); }} onMoveShouldSetResponderCapture={e => dragIntent(e, 'handle')} {...responder}>
          <View style={{ width: 50, height: 8, borderRadius: 4, backgroundColor: p().foreground, opacity: 0.06 }} />
        </View>
        {content()}
      </View>
    </View>
  </Overlay></If>;
}

export function MobileConnectionWelcome(props: MobileConnectionWelcomeProps & { visible?: () => boolean }) {
  const c = props.controller, p = computed(colors), latest = computed(() => props.connections()[0]), latestError = () => c.connectionErrors().get(latest()?.id ?? '');
  const swarmPrimary = () => Boolean(props.swarm && hasVerifiedSwarmDirectory(props.swarm.status()) && !latest());
  const scanSupported = () => scanSupportedOf(props), linkPrimary = () => !latest() && !scanSupported() && !swarmPrimary(), sheetOpen = computed(() => c.panel() !== null || props.pendingConnection() !== null);
  const [overlay, setOverlay] = createStore({ sheetPresent: false, waitingForSheet: false }), historyOpen = computed(() => c.historyPhase() !== 'closed'), visible = createActive(() => props.visible?.() ?? true, false);
  let moreButton: ViewRef | null = null, linkButton: ViewRef | null = null, optionsTrigger: ViewRef | null = null, historyBackButton: ViewRef | null = null;
  const waiting = computed(() => props.swarm?.pendingJoinRequestId() ?? null);
  const covered = () => !visible() || sheetOpen() || overlay.sheetPresent() || historyOpen() || overlay.waitingForSheet(), disabled = () => covered() || props.isBusy() || c.isScanning();
  const progress = createAnimatedValue(0), slide = computed(() => progress.interpolate({ inputRange: [0, 1], outputRange: [windowSize().width, 0] }));
  const canDrag = () => visible() && lifecycle() === 'active' && !sheetOpen() && !overlay.sheetPresent() && !c.menuId() && !c.isScanning();
  let generation = 0, gesture: { id: number; x: number; y: number; width: number; lastPos: number; lastTime: number; lastMove: number; velocity: number; distance: number } | null = null;

  const retireHistory = () => { generation++; gesture = null; setOverlay('waitingForSheet', false); progress.set(0); clearMenu(c); c.historyPhase.set('closed'); };
  cleanup(() => { if (historyOpen()) { c.panel.set(null); c.password.set(''); } retireHistory(); });
  effect(() => {
    const shown = visible(), appState = lifecycle(), reduced = reduceMotion(), optionsRequested = sheetOpen();
    untracked(() => {
      if (!shown) { if (optionsRequested || overlay.waitingForSheet() || historyOpen()) { c.panel.set(null); c.password.set(''); retireHistory(); } return; }
      if (optionsRequested && overlay.waitingForSheet()) setOverlay('waitingForSheet', false);
      if (appState === 'active' && !reduced) return;
      // There is no animation to finish while covered by the OS or motion is disabled.
      const phase = c.historyPhase();
      if (phase === 'closing') retireHistory();
      if (phase === 'opening' || phase === 'returning' || phase === 'dragging') { generation++; gesture = null; progress.set(1); c.historyPhase.set('open'); }
    });
  });

  async function settleHistory(target: 0 | 1, from: number, interrupted = false) {
    const ticket = ++generation;
    c.historyPhase.set(target === 0 ? 'closing' : from === 0 ? 'opening' : 'returning');
    if (interrupted) from = (await progress.stop()).value;
    if (ticket !== generation || !visible()) return;
    if (!reduceMotion() && lifecycle() === 'active' && from !== target) { const result = await motionTiming(progress, target, from); if (ticket !== generation || !visible() || !result.finished) return; }
    if (target === 0) retireHistory();
    else { progress.set(1); c.historyPhase.set('open'); if (from === 0) focusLater(() => visible() && c.historyPhase() === 'open' && !sheetOpen(), () => historyBackButton); }
  }
  const openHistory = () => { if (!disabled() && !overlay.waitingForSheet()) { props.setError(null); void settleHistory(1, 0); } };
  // Follow each new request once. Going back must never reopen the list on a status refresh.
  let openedRequest: string | null = null;
  effect(() => {
    const id = waiting();
    if (!id) { openedRequest = null; return; }
    if (!visible() || openedRequest === id) return;
    openedRequest = id;
    untracked(() => {
      c.pairingLink.set('');
      c.panel.set(null);
      if (!historyOpen()) void settleHistory(1, 0);
    });
  });
  const backHistory = () => { if (!visible() || sheetOpen() || overlay.sheetPresent() || !historyOpen() || c.historyPhase() === 'closing') return; if (c.menuId()) { clearMenu(c); return; } gesture = null; void settleHistory(0, 1, c.historyPhase() !== 'open'); };
  const updateDrag = (e: GestureResponderEvent) => { if (!gesture || e.identifier !== gesture.id) return; updateDragVelocity(gesture, e.pageX, e.timestamp); gesture.distance = Math.max(0, e.pageX - gesture.x); progress.set(1 - Math.min(1, gesture.distance / gesture.width)); };
  const finishDrag = (release: boolean, e?: GestureResponderEvent) => {
    if (!gesture) return;
    if (c.historyPhase() !== 'dragging') { gesture = null; return; }
    if (e && release && e.identifier === gesture.id) updateDrag(e);
    const { distance, velocity, width } = gesture; gesture = null;
    void settleHistory(release && !!e && canDrag() && shouldDismissSwipe(width, distance, velocity) ? 0 : 1, 1 - Math.min(1, distance / width));
  };
  const historyResponder = dragResponders(
    e => { if (!gesture || !canDrag()) return false; generation++; c.historyPhase.set('dragging'); updateDrag(e); return true; },
    e => { if (canDrag() && e.touches.length === 1) updateDrag(e); else finishDrag(false); }, finishDrag,
  );
  const compactHeight = computed(() => windowSize().height > 0 && windowSize().height <= 680), headingFontSize = computed(() => Math.min(48, Math.max(40, (windowSize().width || 402) * 0.11)));

  return <View testID="welcome-screen" class="flex-1" style={{ backgroundColor: p().background }}>
    <View testID="welcome-page-content" class="flex-1" accessibilityElementsHidden={covered()} style={{ pointerEvents: covered() ? 'none' : 'auto' }}>
      <Scroll class="flex-1" keyboardDismissMode="interactive" contentStyle={{ flexDirection: 'column', flexGrow: 1, paddingTop: safeArea().top + 24, paddingBottom: safeArea().bottom + 24, paddingLeft: safeArea().left + 28, paddingRight: safeArea().right + 28 }}>
        <View style={{ alignSelf: 'flex-start', marginBottom: 8 }}><YuriWordmark pixelWidth={88} testID="welcome-wordmark" /></View>
        <View style={{ flex: 1, flexDirection: 'column', width: '100%', maxWidth: 400, alignSelf: 'center', gap: compactHeight() ? 24 : 48 }}>
          <View style={{ flex: 1, flexDirection: 'column', justifyContent: 'center' }}>
            <MobileWelcomeArt compact={compactHeight()} palette={p()} active={visible() && !covered() && !c.isScanning()} />
            <View style={{ paddingTop: 12, paddingBottom: linkPrimary() ? 15 : 12 }}>
              <Text testID="welcome-heading" style={{ color: p().foreground, fontSize: headingFontSize(), fontWeight: '600', lineHeight: Math.round(headingFontSize() * 1.2), letterSpacing: Number((-0.045 * headingFontSize()).toFixed(2)) }}>{t(latest() ? 'mobile.connect.history.welcomeBack' : 'mobile.connect.welcome.heading')}</Text>
              <Text testID="welcome-hint" style={{ marginTop: 12, color: p()['muted-foreground'], fontSize: 19, lineHeight: 31 }}>{t('mobile.connect.welcome.pairingHint')}</Text>
            </View>
          </View>
          <View class="w-full" style={{ flexDirection: 'column', gap: linkPrimary() ? 16 : 12, paddingBottom: linkPrimary() ? 4 : 0 }}>
            <If when={!!waiting() && !latest()}>
              <Button testID="welcome-pending-devices" disabled={disabled()} onPress={openHistory} class="flex-row items-center justify-center gap-2" style={{ minHeight: 44 }}>
                <Icon name="computer" size={18} color={p().foreground} />
                <Text style={{ color: p().foreground, fontSize: 15 }}>{t('settings.swarm.devices.section')}</Text>
                <Icon name="arrow-right-s" size={16} color={p()['muted-foreground']} />
              </Button>
            </If>
            <If when={!!latest()}>
              <View style={{ marginBottom: 8 }}>
                <Button testID="welcome-saved-device" disabled={disabled()} onPress={openHistory} style={{ minHeight: 76, padding: 16, borderRadius: 10, backgroundColor: p().muted, flexDirection: 'row', alignItems: 'center', gap: 16, opacity: disabled() ? 0.5 : 1 }}><Icon name="computer" size={28} color={p().foreground} /><WelcomeDeviceMeta label={latest()?.label ?? ''} status={latest() ? savedRowStatus(latest()!, latest(), props) : ''} padRight={latestError() ? 40 : 0} /><Icon name="arrow-right-s" size={20} color={p()['muted-foreground']} /></Button>
                <If when={!!latestError()}><View class="absolute right-10 top-0 bottom-0 justify-center" style={{ pointerEvents: 'box-none' }}><WelcomeConnectionError testID="welcome-saved-device-error" message={latestError()!} disabled={disabled()} /></View></If>
              </View>
              <WelcomeActionButton testID="welcome-continue" variant="primary" disabled={disabled()} label={props.isBusy() && c.attemptId() === latest()?.id ? t('mobile.connect.connecting') : t('mobile.connect.history.continue')} onPress={() => { const target = latest(); if (target && !disabled()) void connectWelcomeSaved(props, target); }} />
            </If>
            <If when={swarmPrimary() && !scanSupported()}>
              <WelcomeActionButton testID="welcome-tandem-login" variant="primary" fullWidth disabled={disabled()} label={t('settings.swarm.account.signIn')} onPress={() => { optionsTrigger = moreButton; props.swarm?.setError(null); props.swarm?.setMode('signIn'); openWelcomePanel(props, 'swarm'); void props.swarm?.onRefresh(); }} />
            </If>
            <If when={scanSupported()}><WelcomeScanButton testID="welcome-scan-qr" disabled={disabled()} primary={!latest()} active={visible()} isScanning={c.isScanning()} isBusy={props.isBusy()} onPress={() => { void runWelcomeScan(props, disabled()); }} /></If>
            <If when={linkPrimary()}><WelcomeActionButton testID="welcome-use-link" variant="primaryCompact" disabled={disabled()} ref={ref => { linkButton = ref; }} label={t('settings.swarm.login.paste')} onPress={() => { optionsTrigger = linkButton; openWelcomePanel(props, 'more'); }} /></If>
            <WelcomeErrorText testID="welcome-error" message={!sheetOpen() && !historyOpen() ? props.error() : null} />
            <Button testID="welcome-more-options" ref={ref => { moreButton = ref; }} disabled={disabled()} onPress={() => { optionsTrigger = moreButton; openWelcomePanel(props, 'more'); }} style={{ alignSelf: 'center', minHeight: 40, paddingHorizontal: 16, borderRadius: 12, alignItems: 'center', justifyContent: 'center', opacity: disabled() ? 0.5 : 1 }}><Text style={{ color: p()['muted-foreground'], fontSize: 15, fontWeight: '500' }}>{t('mobile.connect.welcome.moreOptions')}</Text></Button>
          </View>
        </View>
      </Scroll>
    </View>
    <If when={historyOpen() && visible()}><Overlay testID="welcome-history-overlay" margin={0} onCancel={backHistory} style={absoluteFill}>
      <View accessibilityElementsHidden style={{ ...absoluteFill, backgroundColor: 'rgba(0,0,0,0.45)', opacity: progress, pointerEvents: 'none' }} />
      <View testID="welcome-history-motion" role="dialog" accessibilityLabel={t(waiting() ? 'settings.swarm.devices.section' : 'mobile.connect.history.title')} accessibilityElementsHidden={sheetOpen() || overlay.sheetPresent() || c.historyPhase() === 'closing'}
        class="flex-1" style={{ opacity: progress, transform: [{ translateX: slide() }] }} panActivation={{ direction: 'right', activeOffsetX: 8 }}
        onTouchStartCapture={e => { if (e.touches.length !== 1) { finishDrag(false); return; } if (canDrag() && historyOpen() && c.historyPhase() !== 'closing' && e.pointerType === 'touch') gesture = { id: e.identifier, x: e.pageX, y: e.pageY, width: Math.max(1, windowSize().width), lastPos: e.pageX, lastTime: e.timestamp, lastMove: e.timestamp, velocity: 0, distance: 0 }; }}
        onMoveShouldSetResponderCapture={e => checkSwipeIntent(gesture, e, canDrag(), (dx, dy) => dx > 0 && Math.abs(dy) < dx, () => { gesture = null; })} {...historyResponder}>
        <WelcomeHistoryPage {...props} active={() => visible() && c.historyPhase() === 'open' && !sheetOpen() && !overlay.sheetPresent()} onBackRef={ref => { historyBackButton = ref; }} onCloseHistory={backHistory} />
      </View>
    </Overlay></If>
    <WelcomeOptionsSheet {...props} active={visible} onPresenceChange={present => setOverlay('sheetPresent', present)}
      onOpenHistory={() => { if (!historyOpen()) setOverlay('waitingForSheet', true); c.panel.set(null); }}
      onClose={() => { if (overlay.waitingForSheet()) { setOverlay('waitingForSheet', false); openHistory(); } else { const target = historyOpen() ? historyBackButton : optionsTrigger ?? moreButton; focusLater(() => visible() && !sheetOpen(), () => target); } optionsTrigger = null; }} />
  </View>;
}

function WelcomeHistoryPage(props: MobileConnectionWelcomeProps & { active: () => boolean; onBackRef: (ref: ViewRef | null) => void; onCloseHistory: () => void }) {
  const c = props.controller, nativeBack = hasUIKitNavigation(), p = computed(colors), latest = computed(() => props.connections()[0]);
  const disabled = computed(() => !props.active() || props.isBusy() || c.isScanning()), sheetOpen = computed(() => c.panel() !== null || props.pendingConnection() !== null);
  const pending = () => props.swarm?.pendingJoinRequestId();
  const title = () => t(pending() ? 'settings.swarm.devices.section' : 'mobile.connect.history.title');
  createInterval(() => {
    const sw = props.swarm;
    const id = pending();
    if (id && sw && !sw.busy() && !disabled()) {
      void sw.onClaimDecision(() => pending() === id && lifecycle() === 'active' && !disabled());
    }
  }, () => pending() ? 1500 : false, { active: props.active });
  const selectedMenuConnection = computed(() => props.connections().find(item => item.id === c.menuId()) ?? null);
  const systemMenu = platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0, historyActionStyle = () => iconBox(36, 36, { opacity: disabled() ? 0.5 : 1 });
  const selectHistoryAction = (connectionID: string | undefined, id: string) => {
    clearMenu(c);
    if (disabled() || (id !== 'rename' && id !== 'remove')) return;
    const target = props.connections().find(item => item.id === connectionID);
    if (target) { c.editingId.set(target.id); if (id === 'rename') c.name.set(target.label); openWelcomePanel(props, id); }
  };
  const menuItem = (testID: string, icon: 'edit' | 'delete-bin', label: string, color: string, action: 'rename' | 'remove'): JSX.Element =>
    <Button testID={testID} style={{ minHeight: 38, paddingHorizontal: 12, borderRadius: 8, flexDirection: 'row', alignItems: 'center', gap: 8 }} onPress={() => selectHistoryAction(selectedMenuConnection()?.id, action)}><Icon name={icon} size={16} color={color} /><Text style={{ color, fontSize: 13, fontWeight: '500' }}>{label}</Text></Button>;
  const content = <View testID="welcome-history" class="flex-1 bg-background">
    <View class="flex-1" style={{ backgroundColor: p().background, paddingTop: nativeBack ? safeArea().top + 44 : 0 }}>
      <If when={!nativeBack}><View style={{ paddingTop: Math.max(4, safeArea().top), paddingHorizontal: 16, minHeight: Math.max(4, safeArea().top) + 56, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Button testID="welcome-history-back" ref={props.onBackRef} accessibilityLabel={t('header.actions.backAria')} style={iconBox(40, 40, { borderRadius: 999, backgroundColor: p().muted })} onPress={props.onCloseHistory}><Icon name="arrow-left-s" size={20} color={p().foreground} /></Button>
        <View class="flex-1 items-center justify-center px-1"><Text style={{ color: p().foreground, fontSize: 15, fontWeight: '600', numberOfLines: 1 }}>{title()}</Text></View>
        <View style={{ width: 40, height: 40 }} />
      </View></If>
      <Scroll class="flex-1" contentStyle={{ paddingHorizontal: 24, paddingVertical: 24 }}>
        <If when={!!pending()}>
          <View testID="swarm-pending-view" style={{ borderBottomWidth: 1, borderBottomColor: p().border, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <View class="flex-1 flex-row items-center" style={{ minHeight: 68, gap: 16 }}>
              <Icon name="computer" size={28} color={p().foreground} />
              <WelcomeDeviceMeta label={props.swarm?.status().accountId || t('settings.swarm.devices.unknown')} status={t('settings.swarm.joinPending.section')} />
            </View>
            <Button testID="welcome-remove-pending" accessibilityLabel={t('mobile.instances.cancelEdit')} accessibilityHint={t('mobile.connect.history.remove')}
              disabled={disabled()} class="shrink-0 justify-center active:opacity-70 disabled:opacity-40" style={{ minHeight: 44 }}
              onPress={() => { if (pending() && !disabled()) props.swarm?.onCancelPending(); }}>
              <View testID="welcome-cancel-pill" class="items-center justify-center" style={{ minHeight: 34, paddingHorizontal: 16, borderRadius: 999, backgroundColor: p().foreground }}>
                <Text style={{ fontSize: 14, fontWeight: '500', color: p().background }}>{t('mobile.instances.cancelEdit')}</Text>
              </View>
            </Button>
          </View>
        </If>
        <If when={!pending() && props.connections().length === 0}><Text style={{ color: p()['muted-foreground'], fontSize: 13, fontWeight: '400', lineHeight: 19 }}>{t('mobile.connect.saved.empty')}</Text></If>
        <Each of={props.connections()}>{saved => {
          const rowBusy = () => props.isBusy() && c.attemptId() === saved().id && !sheetOpen(), rowError = () => c.connectionErrors().get(saved().id);
          let anchorNode: ViewRef | null = null;
          return <View style={{ borderBottomWidth: 1, borderBottomColor: p().border, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Button testID={`welcome-history-row-${saved().id}`} disabled={disabled()} onPress={() => { if (!disabled()) void connectWelcomeSaved(props, saved()); }} style={{ flex: 1, minWidth: 0, minHeight: 68, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 16, opacity: disabled() ? 0.5 : 1 }}><Icon name={rowBusy() ? 'loader-4' : 'computer'} size={28} color={p().foreground} /><WelcomeDeviceMeta label={saved().label} status={savedRowStatus(saved(), latest(), props)} /></Button>
            <If when={!!rowError()}><WelcomeConnectionError testID={`welcome-history-error-${saved().id}`} message={rowError()!} disabled={disabled()} /></If>
            {systemMenu
              ? <MenuButton testID={`welcome-history-actions-${saved().id}`} disabled={disabled()} accessibilityLabel={t('mobile.connect.history.actions', { name: saved().label })} style={historyActionStyle()} items={[{ id: `rename:${saved().id}`, label: t('mobile.connect.history.rename'), icon: 'pencil' }, { id: `remove:${saved().id}`, label: t('mobile.connect.history.remove'), icon: 'trash', destructive: true }]} onSelect={({ id }) => { const cid = saved().id; if (id === `rename:${cid}`) selectHistoryAction(cid, 'rename'); if (id === `remove:${cid}`) selectHistoryAction(cid, 'remove'); }}><Icon name="more" size={20} color={p().foreground} /></MenuButton>
              : <View ref={ref => { anchorNode = ref; }}><Button testID={`welcome-history-actions-${saved().id}`} disabled={disabled()} accessibilityLabel={t('mobile.connect.history.actions', { name: saved().label })} style={historyActionStyle()} onPress={() => { if (disabled()) return; c.menuAnchor.set(anchorNode); c.menuId.set(c.menuId() === saved().id ? null : saved().id); }}><Icon name="more" size={20} color={p().foreground} /></Button></View>}
          </View>;
        }}</Each>
        <WelcomeErrorText testID="welcome-history-error" message={!sheetOpen() ? props.error() : null} marginTop={12} />
      </Scroll>
      <View style={{ paddingTop: 16, paddingHorizontal: 24, paddingBottom: Math.max(16, safeArea().bottom), alignItems: 'center' }}>
        <View style={{ marginBottom: 20 }}><YuriMark pixelSize={36} opacity={0.4} decorative /></View>
        <If when={scanSupportedOf(props)}><WelcomeScanButton testID="welcome-history-scan" disabled={disabled()} primary={false} fullWidth active={props.active()} isScanning={c.isScanning()} isBusy={props.isBusy()} onPress={() => { void runWelcomeScan(props, disabled()); }} /></If>
        <WelcomeActionButton testID="welcome-history-use-link" variant="ghost" fullWidth disabled={disabled()} label={t('settings.swarm.login.paste')} onPress={() => openWelcomePanel(props, 'more')} />
      </View>
    </View>
    <If when={!!selectedMenuConnection() && !!c.menuAnchor()}><Overlay testID="welcome-history-menu" anchor={c.menuAnchor()!} placement="bottom" align="end" offset={6} margin={12} onPressOutside={() => c.menuId.set(null)} onCancel={() => c.menuId.set(null)}><View style={{ minWidth: 180, borderRadius: 12, backgroundColor: p().card, borderWidth: 1, borderColor: p().border, padding: 4, gap: 2 }}>{menuItem('welcome-history-menu-rename', 'edit', t('mobile.connect.history.rename'), p().foreground, 'rename')}{menuItem('welcome-history-menu-remove', 'delete-bin', t('mobile.connect.history.remove'), p().destructive, 'remove')}</View></Overlay></If>
  </View>;
  return nativeBack ? <SubviewNavigation transparent title={title()} backID="welcome-history-back" onBack={props.onCloseHistory} titleView={<View ref={props.onBackRef} accessible role="header" accessibilityLabel={title()}><Text class="text-base font-semibold text-foreground" style={{ numberOfLines: 1 }}>{title()}</Text></View>}>{content}</SubviewNavigation> : content;
}
