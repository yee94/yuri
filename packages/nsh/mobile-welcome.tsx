import { Clipboard, cleanup, colorScheme, computed, createAnimatedValue, effect, keyboardFrame, lifecycle, Overlay, platform, reduceMotion, safeArea, Scroll, setAccessibilityFocus, signal, Storage, Text, untracked, View, windowSize, type GestureResponderEvent, type JSX, type ViewRef } from 'nsh';
import { Button, Input } from 'nsh/base';
import { releaseHeightVelocity, resolveHeightSnap, sampleHeight, type HeightSample } from '../ui/src/components/ui/heightSnapPhysics';
import { formatTandemLogin, parseTandemEnrollment } from '../ui/src/lib/tandemLogin';
import { Icon } from './Icon';
import { YuriMark, YuriWordmark } from './branding';
import { NativeConfirmDialogHost, showNativeConfirm } from './confirm-dialog';
import { t } from './i18n';
import { createActive, createInterval, createStore } from './kit';
import { parseLoginLink, type HomeSurfacePhase } from './mobile-init-model';
import { MobileWelcomeArt, reliefPalette, welcomePalette } from './mobile-welcome-art';
import { NativeInputMetadata } from './native-input-metadata';
import { NativeSheet } from './native-sheet';
import { hasUIKitNavigation, SubviewNavigation } from './subview-navigation';

import type { SwarmStatus } from './swarm-types';

export type WelcomePanel = 'more' | null;
export type MobileWelcomeSwarmProps = Readonly<{
  status: () => SwarmStatus;
  scope: () => string | null;
  connect: (deviceId: string, current: () => boolean) => Promise<boolean>;
  pendingJoinRequestId: () => string | null;
  onClaimDecision: (current: () => boolean) => Promise<void>;
  onCancelPending: () => void;
}>;
export type MobileConnectionWelcomeProps = {
  canScanQr?: () => boolean; isBusy: () => boolean; error: () => string | null; setError: (message: string | null) => void;
  onScanQr: () => Promise<void>; onRedeemPairing: (link: string) => Promise<void>;
  controller: WelcomeUiController; testIDPrefix?: string;
  swarm?: MobileWelcomeSwarmProps;
};
type WelcomeHistoryPhase = 'closed' | 'opening' | 'open' | 'dragging' | 'returning' | 'closing';
export type WelcomeUiController = ReturnType<typeof createWelcomeUiController>;

export function createWelcomeUiController() {
  const [state, setState] = createStore({
    panel: null as WelcomePanel, isScanning: false, isPasting: false, pairingLink: '', pasteError: '', historyPhase: 'closed' as WelcomeHistoryPhase,
  });
  const bind = <K extends keyof typeof state>(key: K) => Object.assign(() => state[key](), { set: (value: ReturnType<(typeof state)[K]>) => setState(key, value as never) });
  return {
    panel: bind('panel'), isScanning: bind('isScanning'), isPasting: bind('isPasting'), pairingLink: bind('pairingLink'), pasteError: bind('pasteError'), historyPhase: bind('historyPhase'),
    resetAll() { setState.reset({ pairingLink: '' }); },
  };
}

const colors = reliefPalette, motionEasing: [number, number, number, number] = [0.32, 0.72, 0, 1];
const optionsHandleHeight = 32, optionsMaxWidth = 512, pairingInputRowID = 'welcome-pairing-input-row', pairingInputID = 'welcome-pairing-link';
const absoluteFill = { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 } as const;
const scanSupportedOf = (props: MobileConnectionWelcomeProps) => props.canScanQr?.() ?? true;
const focusLater = (when: () => boolean, target: () => ViewRef | null) => queueMicrotask(() => { const ref = target(); if (ref && when()) setAccessibilityFocus(ref); });
const motionTiming = (v: ReturnType<typeof createAnimatedValue>, target: 0 | 1, from: number) => v.timing(target, { duration: Math.max(80, 200 * Math.abs(target - from)), easing: motionEasing });
const shouldDismissSwipe = (size: number, distance: number, velocity: number) => distance >= Math.min(64, Math.max(40, size * 0.1)) || (distance >= 12 && velocity >= 0.65);
const openWelcomePanel = (props: MobileConnectionWelcomeProps, next: WelcomePanel) => { props.setError(null); props.controller.pasteError.set(''); props.controller.panel.set(next); };
const iconBox = (width: number, height = width, extra?: Record<string, unknown>) => ({ width, height, alignItems: 'center' as const, justifyContent: 'center' as const, borderRadius: 10, ...extra });

async function runWelcomeScan(props: MobileConnectionWelcomeProps, disabled: boolean, clearPaste = false) {
  if (disabled || !scanSupportedOf(props)) return;
  const c = props.controller;
  c.isScanning.set(true); props.setError(null); if (clearPaste) c.pasteError.set('');
  try { await props.onScanQr(); } finally { c.isScanning.set(false); }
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
const WelcomeErrorText = (props: { testID: string; message: string | null | undefined; marginTop?: number }) => {
  const p = computed(colors);
  return <If when={!!props.message}><Text testID={props.testID} role="alert" style={{ color: p().foreground, fontSize: 13, ...(props.marginTop ? { marginTop: props.marginTop } : {}) }}>{props.message ?? ''}</Text></If>;
};
const WelcomeDeviceMeta = (props: { label: string; status: string; padRight?: number }) => {
  const p = computed(colors);
  return <View class="flex-1 min-w-0" style={props.padRight ? { paddingRight: props.padRight } : undefined}>
    <Text style={{ color: p().foreground, fontSize: 16, fontWeight: '500', numberOfLines: 1 }}>{props.label}</Text>
    <Text style={{ color: p()['muted-foreground'], fontSize: 13, marginTop: 4, fontWeight: '400', numberOfLines: 1 }}>{props.status}</Text>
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
function StartupBusyLine(props: { text: string; accessibilityLabel: string; color: string }) {
  const dot = (delay: number) => <Text style={{ color: props.color, fontSize: 12, opacity: createOpacityPulse(() => true, [0.2, 1, 0.2], 1200, delay) }}>.</Text>;
  return <View class="flex-row justify-center items-baseline" accessible accessibilityLabel={props.accessibilityLabel}><Text accessibilityElementsHidden style={{ color: props.color, fontSize: 12, textAlign: 'center', flexShrink: 1 }}>{props.text}</Text><View accessibilityElementsHidden class="flex-row" style={{ marginLeft: 3 }}>{dot(0)}{dot(200)}{dot(400)}</View></View>;
}
export function StartupConnectionSplash(props: { surface?: Extract<HomeSurfacePhase, { phase: 'splash' }>; connecting?: boolean; onCancel?: () => void }) {
  const p = computed(welcomePalette), recovery = () => props.surface?.recovery ?? 'none', label = () => props.surface?.connectingLabel ?? undefined, opacity = createOpacityPulse(() => recovery() === 'none', [1, 0.65, 1], 1800);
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

export function WelcomeOptionsSheet(props: MobileConnectionWelcomeProps & { active: () => boolean; onPresenceChange: (present: boolean) => void; onOpenHistory: () => void; onClose?: () => void }) {
  const c = props.controller, android = platform.os === 'android', p = computed(colors);
  const sheetOpen = computed(() => props.active() && (c.panel() !== null)), disabled = computed(() => !sheetOpen() || props.isBusy() || c.isScanning());
  const [ui, setUi] = createStore({ displayed: null as { panel: WelcomePanel } | null, height: 0, contentHeight: 0, expanded: false, previewHeight: null as number | null, inputFocused: false, atScrollTop: true });
  const progress = createAnimatedValue(0), androidDetents = [Math.min(.72, 246 / Math.max(1, windowSize().height - safeArea().top)), .98];
  const available = () => Math.max(0, windowSize().height - Math.max(12, safeArea().top) - keyboardFrame().height), expandedHeight = () => Math.min(windowSize().height * 0.98, available());
  const androidClippedBottom = () => android && !ui.expanded() && keyboardFrame().height <= 0 ? Math.max(0, windowSize().height - safeArea().top) * (androidDetents[1] - androidDetents[0]) : 0;
  const fittedHeight = () => Math.min(available(), ui.contentHeight() + optionsHandleHeight), sideMargin = () => Math.max(0, (windowSize().width - optionsMaxWidth) / 2);
  const translate = computed(() => progress.interpolate({ inputRange: [0, 1], outputRange: [ui.height(), 0] }));
  let surface: ViewRef | null = null, input: ViewRef | null = null, scrollHeight = 0, generation = 0, leaving = false;
  let gesture: { id: number; x: number; y: number; lastPos: number; lastTime: number; lastMove: number; velocity: number; source: 'surface' | 'body' | 'handle'; startHeight: number; collapsedHeight: number; distance: number; captured: boolean; samples: HeightSample[] } | null = null;

  const hide = (notify: boolean) => { generation++; leaving = false; gesture = null; progress.set(0); setUi({ previewHeight: null, expanded: false, displayed: null }); props.onPresenceChange(false); if (notify) props.onClose?.(); };
  async function exit() {
    const ticket = ++generation; leaving = true; gesture = null; input?.blur();
    if (!reduceMotion() && lifecycle() === 'active') { const { value } = await progress.stop(); if (ticket !== generation) return; if (value > 0) { await motionTiming(progress, 0, value); if (ticket !== generation) return; } }
    // The history handoff must run after the sheet's exit, including a dragged exit.
    hide(true);
  }
  effect(() => {
    const active = props.active(), open = sheetOpen(), immediate = reduceMotion() || lifecycle() !== 'active', current = open ? { panel: c.panel() } : null;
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
    if (/^yuri:\/\/(?:login|connect)\b/i.test(c.pairingLink().trim()) || parseTandemEnrollment(c.pairingLink())) c.pairingLink.set('');
    openPanel(null);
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
  const inputCommon = { onTouchStart: (e: GestureResponderEvent) => { finishDrag(false); e.stopPropagation(); }, ref: (ref: ViewRef | null) => { input = ref; if (ref) focusLater(() => input === ref && sheetOpen(), () => ref); setUi('inputFocused', false); }, onFocus: () => setUi('inputFocused', true), onBlur: () => setUi('inputFocused', false) };
  // A native pan gate inside Scroll wins against scrolling, so attach it only
  // to non-editable regions at the top boundary.
  const bodyResponder = { ...responder, onTouchStart: (e: GestureResponderEvent) => { e.stopPropagation(); startDrag(e, 'body'); }, onMoveShouldSetResponderCapture: (e: GestureResponderEvent) => dragIntent(e, 'body') };
  const bodyPan = () => (!android && !disabled() && ui.atScrollTop() ? { direction: 'down' as const, activeOffsetY: 8 } : undefined);
  const pasteLink = async () => {
    if (disabled() || c.isPasting()) return;
    c.isPasting.set(true); c.pasteError.set('');
    const ticket = generation;
    try { const value = await Clipboard.readText(); if (ticket !== generation || !sheetOpen()) return; c.pairingLink.set(value); props.setError(null); if (value.trim() && parseLoginLink(value).kind !== 'login' && !parseTandemEnrollment(value)) props.setError(t('settings.swarm.login.invalid')); }
    catch { c.pasteError.set(t('mobile.connect.link.pasteFallback')); } finally { c.isPasting.set(false); }
  };
  const submitPairingLink = async () => {
    if (!sheetOpen() || c.panel() !== 'more' || disabled() || c.isPasting() || !c.pairingLink().trim()) return;
    const parsed = parseLoginLink(c.pairingLink());
    if (parsed.kind !== 'login' && !parseTandemEnrollment(c.pairingLink())) { props.setError(t('settings.swarm.login.invalid')); return; }
    await props.onRedeemPairing(parsed.kind === 'login' ? formatTandemLogin(parsed.login) : c.pairingLink().trim());
    if (!props.error()) {
      c.pairingLink.set('');
      if (props.swarm && (props.swarm.pendingJoinRequestId() || props.swarm.status().pendingJoinRequestId)) {
        c.panel.set(null);
      }
    }
  };
  const title = () => t('mobile.connect.welcome.moreOptions');
  const content = () => <>
    <Scroll testID="welcome-sheet-scroll" style={{ flexShrink: 1, minHeight: 0, flexGrow: android || ui.expanded() || ui.previewHeight() !== null ? 1 : 0 }}
      onLayout={e => { const next = e.bounds.size.height; if (ui.inputFocused() && next < scrollHeight && keyboardFrame().height > 0) input?.reveal({ vertical: 'nearest', animated: false }); scrollHeight = next; }}
      onScroll={e => setUi('atScrollTop', e.offset.y <= 1)} scrollEventThrottle={16} keyboardDismissMode="none" keyboardShouldPersistTaps="always">
      <View onLayout={e => setUi('contentHeight', e.bounds.size.height)} style={{ paddingLeft: Math.max(25, safeArea().left - sideMargin()), paddingRight: Math.max(25, safeArea().right - sideMargin()), paddingTop: 4, paddingBottom: 22 + Math.max(16, safeArea().bottom) + androidClippedBottom() }}>
        <View style={{ gap: 14 }}>
            <View testID={pairingInputRowID} class="flex-row items-center" style={{ borderRadius: 16, paddingRight: 4, backgroundColor: p().muted }}>
              <Input masked testID={pairingInputID} class="android:placeholder:text-foreground/70" {...inputCommon} value={c.pairingLink()} onChange={e => { c.pairingLink.set(e.value); c.pasteError.set(''); props.setError(null); }} placeholder={t('settings.swarm.login.paste')} accessibilityLabel={t('settings.swarm.login.link')} keyboardType="url" autoCapitalize="none" autoCorrect={false} autoComplete="off" returnKeyType="default" onSubmit={() => { void submitPairingLink(); }} disabled={disabled() || c.isPasting()} style={{ flex: 1, minWidth: 0, height: 52, borderRadius: 16, paddingHorizontal: 12, color: p().foreground, borderWidth: ui.inputFocused() ? 2 : 0, borderColor: p().ring, fontSize: 16 }} />
              <If when={platform.os === 'ios'}><NativeInputMetadata ownerID={pairingInputRowID} inputID={pairingInputID} expectedKind="singleline" label={t('settings.swarm.login.link')} active={sheetOpen()} /></If>
              <If when={!c.pairingLink().trim()}><Button testID="welcome-pairing-paste" disabled={disabled() || c.isPasting()} accessibilityLabel={t('settings.swarm.login.paste')} style={iconBox(44)} onPress={() => { void pasteLink(); }}><Icon name="clipboard" size={20} color={p().foreground} /></Button></If>
              <If when={!!c.pairingLink().trim()}><Button testID="welcome-pairing-submit" disabled={disabled() || c.isPasting()} accessibilityLabel={t('settings.swarm.login.confirm')} style={iconBox(44)} onPress={() => { void submitPairingLink(); }}>
                <View style={iconBox(34, 34, { backgroundColor: p().foreground, borderRadius: 17 })}><Icon name="arrow-right" size={20} color={p().background} /></View>
              </Button></If>
            </View>
            <WelcomeErrorText testID="welcome-sheet-error" message={props.error() || c.pasteError()} />
            <View panActivation={bodyPan()} {...bodyResponder}><WelcomeActionButton testID="welcome-open-history" variant="primaryCompact" fullWidth disabled={disabled()} label={t('mobile.connect.viewDevices')} onPress={() => { if (!disabled()) { props.onOpenHistory(); closeSheet(); } }} /></View>
        </View>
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
          <View style={{ width: 38, height: 5, borderRadius: 4, backgroundColor: p().foreground, opacity: 0.06 }} />
        </View>
        {content()}
      </View>
    </View>
  </Overlay></If>;
}

export function MobileConnectionWelcome(props: MobileConnectionWelcomeProps & { visible?: () => boolean }) {
  const c = props.controller, p = computed(colors);
  const scanSupported = () => scanSupportedOf(props), linkPrimary = () => !scanSupported(), sheetOpen = computed(() => c.panel() !== null);
  const [overlay, setOverlay] = createStore({ sheetPresent: false }), historyOpen = computed(() => c.historyPhase() !== 'closed'), visible = createActive(() => props.visible?.() ?? true, false);
  let moreButton: ViewRef | null = null, linkButton: ViewRef | null = null, optionsTrigger: ViewRef | null = null, historyBackButton: ViewRef | null = null;
  const waiting = computed(() => props.swarm?.pendingJoinRequestId() ?? null);
  const covered = () => !visible() || sheetOpen() || overlay.sheetPresent() || historyOpen(), disabled = () => covered() || props.isBusy() || c.isScanning();
  const progress = createAnimatedValue(0), slide = computed(() => progress.interpolate({ inputRange: [0, 1], outputRange: [windowSize().width, 0] }));
  const canDrag = () => visible() && lifecycle() === 'active' && !sheetOpen() && !overlay.sheetPresent() && !c.isScanning();
  let generation = 0, gesture: { id: number; x: number; y: number; width: number; lastPos: number; lastTime: number; lastMove: number; velocity: number; distance: number } | null = null;

  const retireHistory = () => { generation++; gesture = null; progress.set(0); c.historyPhase.set('closed'); };
  cleanup(() => { if (historyOpen()) { c.panel.set(null); } retireHistory(); });
  effect(() => {
    const shown = visible(), appState = lifecycle(), reduced = reduceMotion(), optionsRequested = sheetOpen();
    untracked(() => {
      if (!shown) { if (optionsRequested || historyOpen()) { c.panel.set(null); retireHistory(); } return; }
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
  let showDevicesOnClose = false;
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
  const backHistory = () => { if (!visible() || sheetOpen() || overlay.sheetPresent() || !historyOpen() || c.historyPhase() === 'closing') return; gesture = null; void settleHistory(0, 1, c.historyPhase() !== 'open'); };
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
            <MobileWelcomeArt compact={compactHeight()} active={visible() && !covered() && !c.isScanning()} />
            <View style={{ paddingTop: 12, paddingBottom: linkPrimary() ? 15 : 12 }}>
              <Text testID="welcome-heading" style={{ color: p().foreground, fontSize: headingFontSize(), fontWeight: '600', lineHeight: Math.round(headingFontSize() * 1.2), letterSpacing: Number((-0.045 * headingFontSize()).toFixed(2)) }}>{t('mobile.connect.welcome.heading')}</Text>
              <Text testID="welcome-hint" style={{ marginTop: 12, color: p()['muted-foreground'], fontSize: 19, lineHeight: 31 }}>{t('mobile.connect.welcome.pairingHint')}</Text>
            </View>
          </View>
          <View class="w-full" style={{ flexDirection: 'column', gap: linkPrimary() ? 16 : 12, paddingBottom: linkPrimary() ? 4 : 0 }}>
            <If when={scanSupported()}><WelcomeScanButton testID="welcome-scan-qr" disabled={disabled()} primary active={visible()} isScanning={c.isScanning()} isBusy={props.isBusy()} onPress={() => { void runWelcomeScan(props, disabled()); }} /></If>
            <If when={linkPrimary()}><WelcomeActionButton testID="welcome-use-link" variant="primaryCompact" disabled={disabled()} ref={ref => { linkButton = ref; }} label={t('settings.swarm.login.paste')} onPress={() => { optionsTrigger = linkButton; openWelcomePanel(props, 'more'); }} /></If>
            <WelcomeErrorText testID="welcome-error" message={!sheetOpen() && !historyOpen() ? props.error() : null} />
            <Button testID="welcome-more-options" ref={ref => { moreButton = ref; }} disabled={disabled()} onPress={() => { optionsTrigger = moreButton; openWelcomePanel(props, 'more'); }} style={{ alignSelf: 'center', minHeight: 40, paddingHorizontal: 16, borderRadius: 12, alignItems: 'center', justifyContent: 'center', opacity: disabled() ? 0.5 : 1 }}><Text style={{ color: p()['muted-foreground'], fontSize: 15, fontWeight: '500' }}>{t('mobile.connect.welcome.moreOptions')}</Text></Button>
          </View>
        </View>
      </Scroll>
    </View>
    <If when={historyOpen() && visible()}><Overlay testID="welcome-history-overlay" margin={0} onCancel={backHistory} style={absoluteFill}>
      <View accessibilityElementsHidden style={{ ...absoluteFill, backgroundColor: 'rgba(0,0,0,0.45)', opacity: progress, pointerEvents: 'none' }} />
      <View testID="welcome-history-motion" role="dialog" accessibilityLabel={t('settings.swarm.devices.section')} accessibilityElementsHidden={sheetOpen() || overlay.sheetPresent() || c.historyPhase() === 'closing'}
        class="flex-1" style={{ opacity: progress, transform: [{ translateX: slide() }] }} panActivation={{ direction: 'right', activeOffsetX: 8 }}
        onTouchStartCapture={e => { if (e.touches.length !== 1) { finishDrag(false); return; } if (canDrag() && historyOpen() && c.historyPhase() !== 'closing' && e.pointerType === 'touch') gesture = { id: e.identifier, x: e.pageX, y: e.pageY, width: Math.max(1, windowSize().width), lastPos: e.pageX, lastTime: e.timestamp, lastMove: e.timestamp, velocity: 0, distance: 0 }; }}
        onMoveShouldSetResponderCapture={e => checkSwipeIntent(gesture, e, canDrag(), (dx, dy) => dx > 0 && Math.abs(dy) < dx, () => { gesture = null; })} {...historyResponder}>
        <WelcomeDevicePage {...props} active={() => visible() && c.historyPhase() === 'open' && !sheetOpen() && !overlay.sheetPresent()} onBackRef={ref => { historyBackButton = ref; }} onCloseHistory={backHistory} />
      </View>
    </Overlay></If>
    <WelcomeOptionsSheet {...props} active={visible} onOpenHistory={() => { showDevicesOnClose = true; }} onPresenceChange={present => setOverlay('sheetPresent', present)}
      onClose={() => {
        if (showDevicesOnClose) {
          showDevicesOnClose = false;
          if (visible() && !historyOpen()) void settleHistory(1, 0);
        }
        const target = historyOpen() ? historyBackButton : optionsTrigger ?? moreButton; focusLater(() => visible() && !sheetOpen(), () => target); optionsTrigger = null; }} />
  </View>;
}

export function WelcomeDevicePage(props: MobileConnectionWelcomeProps & { signedIn?: boolean; active: () => boolean; onBackRef: (ref: ViewRef | null) => void; onCloseHistory: () => void }) {
  const c = props.controller, nativeBack = hasUIKitNavigation(), p = computed(colors);
  const disabled = computed(() => !props.active() || props.isBusy() || c.isScanning()), sheetOpen = computed(() => c.panel() !== null);
  const pending = () => props.swarm?.pendingJoinRequestId();
  const title = () => t('settings.swarm.devices.section');
  const applicant = () => props.swarm?.status().accountId || t('settings.swarm.devices.unknown');
  createInterval(() => {
    const sw = props.swarm;
    const id = pending();
    if (id && sw && !disabled()) {
      void sw.onClaimDecision(() => pending() === id && lifecycle() === 'active' && !disabled());
    }
  }, () => pending() ? 1500 : false, { active: props.active });
  const scope = computed(() => props.swarm?.scope() ?? null);
  const prefs = signal<Record<string, string | null>>({});
  const ready = signal(false), saving = signal(false), connecting = signal('');
  const selected = signal(''), editing = signal(false), draft = signal('');
  let generation = 0;
  const key = (id: string) => `yuri.mobile.devices.${id}`;
  cleanup(() => { generation++; });
  effect(() => {
    const account = scope(), ticket = ++generation;
    prefs.set({}); selected.set(''); connecting.set(''); saving.set(false); ready.set(false);
    if (!account) return;
    void Storage.getItem(key(account)).then(raw => {
      if (ticket !== generation) return;
      const data: unknown = raw ? JSON.parse(raw) : {};
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      prefs.set(Object.fromEntries(Object.entries(data).filter(([, value]) => value === null || typeof value === 'string')));
      ready.set(true);
    }).catch(() => { if (ticket === generation) props.setError(t('mobile.connect.history.updateFailed')); });
  });
  const devices = computed(() => {
    const st = props.swarm?.status();
    return st && scope() && ready() ? st.devices.filter(d => d.deviceId !== (st.self?.deviceId ?? st.deviceId) && prefs()[d.deviceId] !== null) : [];
  });
  const names = computed(() => new Map(devices().map(d => [d.deviceId, (Object.hasOwn(prefs(), d.deviceId) && prefs()[d.deviceId]) || d.name])));
  const name = (id: string) => names().get(id) || t('settings.swarm.devices.unknown');
  const chosen = computed(() => devices().find(d => d.deviceId === selected()));
  async function save(value: string | null) {
    const account = scope(), id = selected(), ticket = generation;
    if (!account || !chosen() || saving() || value === '') return;
    saving.set(true);
    const next = { ...prefs(), [id]: value };
    try {
      await Storage.setItem(key(account), JSON.stringify(next));
      if (ticket !== generation) return;
      prefs.set(next); selected.set(''); props.setError(null);
    } catch {
      if (ticket === generation) props.setError(t('mobile.connect.history.updateFailed'));
    } finally { if (ticket === generation) saving.set(false); }
  }
  async function connect(id: string) {
    const ticket = generation;
    const current = () => ticket === generation && props.active() && devices().some(d => d.deviceId === id);
    if (disabled() || connecting() || !current()) return;
    connecting.set(id); props.setError(null);
    try {
      const ok = await props.swarm?.connect(id, current);
      if (!ok && current()) props.setError(t('mobile.connect.history.failed'));
    } catch {
      if (current()) props.setError(t('mobile.connect.history.failed'));
    } finally { if (ticket === generation) connecting.set(''); }
  }
  const removing = signal(false);
  const pressed = signal('');
  const rowFeedback = (id: string) => ({
    onTouchStartCapture: () => pressed.set(id), onTouchEndCapture: () => pressed.set(''), onTouchCancelCapture: () => pressed.set(''),
    hoverStyle: { backgroundColor: p().muted },
  });
  const rowStyle = (id: string) => ({ backgroundColor: pressed() === id ? p().border : 'transparent', borderBottomWidth: 1, borderBottomColor: p().border, flexDirection: 'row' as const, alignItems: 'center' as const });
  const content = <View testID="welcome-history" class="flex-1 bg-background">
    <View class="flex-1" style={{ backgroundColor: p().background, paddingTop: nativeBack ? safeArea().top + 44 : 0 }}>
      <If when={!nativeBack}><View style={{ paddingTop: Math.max(4, safeArea().top), paddingHorizontal: 16, minHeight: Math.max(4, safeArea().top) + 56, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Button testID="welcome-history-back" ref={props.onBackRef} accessibilityLabel={t('header.actions.backAria')} style={iconBox(40, 40, { borderRadius: 999, backgroundColor: p().muted })} onPress={props.onCloseHistory}><Icon name="arrow-left-s" size={20} color={p().foreground} /></Button>
        <View class="flex-1 items-center justify-center px-1"><Text style={{ color: p().foreground, fontSize: 15, fontWeight: '600', numberOfLines: 1 }}>{title()}</Text></View>
        <View style={{ width: 40, height: 40 }} />
      </View></If>
      <Scroll class="flex-1" contentStyle={{ paddingVertical: 24 }}>
        <If when={!!pending()}>
          <View testID="swarm-pending-view" {...rowFeedback('pending')} style={rowStyle('pending')}>
            <Button class="flex-1 flex-row items-center" style={{ minHeight: 86, paddingLeft: 24, gap: 16 }} onPress={() => { void showNativeConfirm({ title: applicant(), description: t('settings.swarm.joinPending.description'), actions: [{ id: 'back', label: t('header.actions.backAria') }] }); }}>
              <Icon name="computer" size={28} color={p().foreground} />
              <WelcomeDeviceMeta label={applicant()} status={t('settings.swarm.joinPending.section')} />
            </Button>
            <Button testID="welcome-remove-pending" accessibilityLabel={t('mobile.instances.cancelEdit')} accessibilityHint={t('mobile.connect.history.remove')}
              disabled={disabled()} class="shrink-0 justify-center active:opacity-70 disabled:opacity-40" style={{ minHeight: 86, paddingLeft: 8, paddingRight: 24 }}
              onPress={() => { if (pending() && !disabled()) props.swarm?.onCancelPending(); }}>
              <View testID="welcome-cancel-pill" class="items-center justify-center" style={{ minHeight: 34, paddingHorizontal: 16, borderRadius: 999, backgroundColor: p().foreground }}>
                <Text style={{ fontSize: 14, fontWeight: '500', color: p().background }}>{t('mobile.instances.cancelEdit')}</Text>
              </View>
            </Button>
          </View>
        </If>
        <Each of={devices()} key={d => d.deviceId}>{device => <View testID={`welcome-device-row-${device().deviceId}`} {...rowFeedback(device().deviceId)} style={rowStyle(device().deviceId)}>
          <Button testID={`welcome-device-${device().deviceId}`} disabled={disabled() || !!connecting()} class="flex-1 flex-row items-center" style={{ minHeight: 86, paddingLeft: 24, gap: 16 }} onPress={() => { void connect(device().deviceId); }}>
            <Icon name={connecting() === device().deviceId ? 'loader-4' : 'computer'} size={28} color={p().foreground} />
            <WelcomeDeviceMeta label={name(device().deviceId)} status={t(connecting() === device().deviceId ? 'mobile.connect.connecting' : device().online ? 'settings.swarm.status.online' : 'settings.swarm.status.offline')} />
          </Button>
          <Button testID={`welcome-manage-${device().deviceId}`} accessibilityLabel={t('mobile.connect.history.actions', { name: name(device().deviceId) })} style={iconBox(64, 86, { paddingRight: 16 })} onPress={() => {
            editing.set(false); removing.set(false); selected.set(device().deviceId); draft.set(name(device().deviceId)); props.setError(null);
          }}><Icon name="more-2" size={20} color={p().foreground} /></Button>
        </View>}</Each>
        <If when={!pending() && !devices().length && (!scope() || ready()) && !props.error()}><View testID="welcome-empty-devices" class="items-center" style={{ gap: 10, marginTop: 60, paddingHorizontal: 24 }}><Icon name="computer" size={36} color={p()['muted-foreground']} /><Text style={{ color: p().foreground, fontSize: 17 }}>{t('settings.swarm.devices.empty')}</Text><Text style={{ color: p()['muted-foreground'], textAlign: 'center' }}>{t('mobile.connect.welcome.scanHint')}</Text></View></If>
        <WelcomeErrorText testID="welcome-history-error" message={!sheetOpen() ? props.error() : null} marginTop={12} />
      </Scroll>
      <If when={!!chosen()}><NativeSheet open testID="welcome-device-actions" detents={[.38,.92]} closeOnSwipe={!saving()} accessibilityLabel={name(selected())} onOpenChange={e => { if (!e.open && !saving()) selected.set(''); }}>
        <View style={{ padding: 24, gap: 16 }}>
          <Text style={{ color: p().foreground, fontSize: 18, fontWeight: '600' }}>{removing() ? t('mobile.connect.history.removeHint', { name: name(selected()) }) : name(selected())}</Text>
          <If when={!editing() && !removing()}>
            <WelcomeActionButton testID="welcome-device-rename" variant="muted" label={t('mobile.connect.history.rename')} onPress={() => editing.set(true)} />
            <WelcomeActionButton testID="welcome-device-remove" variant="destructive" label={t('mobile.connect.history.remove')} onPress={() => removing.set(true)} />
          </If>
          <If when={editing()}>
            <Input testID="welcome-device-name" value={draft()} onChange={e => draft.set(e.value)} accessibilityLabel={t('mobile.instances.label.label')} style={{ height: 48, paddingHorizontal: 14, borderRadius: 12, backgroundColor: p().muted, color: p().foreground }} />
            <WelcomeActionButton testID="welcome-device-save" variant="primaryCompact" label={t('mobile.instances.saveEdit')} disabled={saving() || !draft().trim() || draft().trim().length > 30} onPress={() => { void save(draft().trim()); }} />
          </If>
          <If when={removing()}><WelcomeActionButton testID="welcome-device-confirm" variant="destructive" label={t('mobile.connect.history.remove')} disabled={saving()} onPress={() => { void save(null); }} /></If>
          <WelcomeErrorText testID="welcome-device-error" message={props.error()} />
        </View>
      </NativeSheet></If>
      <If when={!props.signedIn}><NativeConfirmDialogHost />
      <View style={{ paddingTop: 16, paddingHorizontal: 24, paddingBottom: Math.max(16, safeArea().bottom), alignItems: 'center' }}>
        <View style={{ marginBottom: 20 }}><YuriMark pixelSize={36} opacity={0.4} decorative /></View>
        <If when={scanSupportedOf(props)}><WelcomeScanButton testID="welcome-history-scan" disabled={disabled()} primary={false} fullWidth active={props.active()} isScanning={c.isScanning()} isBusy={props.isBusy()} onPress={() => { void runWelcomeScan(props, disabled()); }} /></If>
        <WelcomeActionButton testID="welcome-history-use-link" variant="ghost" fullWidth disabled={disabled()} label={t('settings.swarm.login.paste')} onPress={() => openWelcomePanel(props, 'more')} />
      </View></If>
    </View>
  </View>;
  return nativeBack ? <SubviewNavigation transparent title={title()} backID="welcome-history-back" onBack={props.onCloseHistory} titleView={<View ref={props.onBackRef} accessible role="header" accessibilityLabel={title()}><Text class="text-base font-semibold text-foreground" style={{ numberOfLines: 1 }}>{title()}</Text></View>}>{content}</SubviewNavigation> : content;
}
