import { cleanup, colorScheme, createAnimatedValue, effect, Image, Overlay, PanResponder, platform, reduceMotion, safeArea, Scroll, signal, Text, token, View, windowSize, type JSX, type ViewStyle, type WheelEvent } from 'nsh';
import { Button } from 'nsh/base';
import { feedbackGeometry } from './error-feedback';
import { androidMenuSurface } from './glass-surface';
import { desktopGlassPillStyle } from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import { native } from './runtime';
import theme from './theme.json';

export type NoticeIcon = Parameters<typeof Icon>[0]['name'];
export type NoticeKind = 'success' | 'error' | 'warning' | 'info';
/** A message with `dismiss` stays until the user acts on it. */
export type ToastMessage = { title: string; kind: NoticeKind; icon?: NoticeIcon; description?: string; action?: ToastAction; dismiss?: ToastAction };
type ToastAction = { label: string; onPress: () => void };
type ActionableToast = { title: string; deadline: number; duration: number; undo: ToastAction; secondary?: ToastAction };

const noticeTones: Record<NoticeKind, { icon: NoticeIcon; light: [string, string]; dark: [string, string] }> = {
  success: { icon: 'check', light: ['#1E8E3E', 'rgba(52, 199, 89, 0.14)'], dark: ['#30D158', 'rgba(48, 209, 88, 0.18)'] },
  error: { icon: 'close', light: ['#D93025', 'rgba(255, 59, 48, 0.13)'], dark: ['#FF453A', 'rgba(255, 69, 58, 0.20)'] },
  warning: { icon: 'error-warning', light: ['#B25E00', 'rgba(255, 149, 0, 0.15)'], dark: ['#FF9F0A', 'rgba(255, 159, 10, 0.20)'] },
  info: { icon: 'information', light: ['#007AFF', 'rgba(0, 122, 255, 0.12)'], dark: ['#0A84FF', 'rgba(10, 132, 255, 0.18)'] },
};
const noticeTone = (kind: NoticeKind, dark: boolean) => { const e = noticeTones[kind], [fg, tint] = dark ? e.dark : e.light; return { fg, tint, icon: e.icon }; };

export function noticeSurfaceStyle(radius: number): ViewStyle {
  const dark = colorScheme() === 'dark', ios26Glass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  const curve = platform.os !== 'android' && radius < 999 ? { borderCurve: 'continuous' as const } : {};
  return {
    borderRadius: radius,
    ...(platform.os === 'android' ? androidMenuSurface()
      : platform.desktop ? desktopGlassPillStyle(radius)
      : ios26Glass ? { glassEffect: 'regular' as const, ...curve }
      : { backgroundColor: token('toast-fill'), borderWidth: 0.5, borderColor: dark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(255, 255, 255, 0.92)', backdropFilter: 'blur(26px) saturate(190%)', boxShadow: theme.cssVars[dark ? 'dark' : 'light']['toast-shadow'], ...curve }),
  };
}

export function NoticeBadge(props: { kind: NoticeKind; icon?: NoticeIcon; compact?: boolean }) {
  const tone = () => noticeTone(props.kind, colorScheme() === 'dark'), size = () => props.compact ? 24 : 30;
  return <View accessibilityElementsHidden class="shrink-0 items-center justify-center" style={{ width: size(), height: size(), borderRadius: size() / 2, backgroundColor: tone().tint, marginTop: props.compact ? 0 : 1 }}>
    <Icon name={props.icon ?? tone().icon} size={props.compact ? 14 : 16} color={tone().fg} strokeWidth={props.compact ? 2.4 : 2.1} />
  </View>;
}

export function UndoCountdown(props: { deadline: number; duration: number }) {
  const remaining = signal(0), progress = createAnimatedValue(1);
  const rightAngle = progress.interpolate({ inputRange: [0, .5], outputRange: ['-180deg', '0deg'] });
  const leftAngle = progress.interpolate({ inputRange: [.5, 1], outputRange: ['0deg', '180deg'] });
  const arc = () => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17"><path d="M8.5 .85a7.65 7.65 0 0 1 0 15.3" fill="none" stroke="${token('primary-foreground')}" stroke-width="1.7"/></svg>`);
  effect(() => {
    const { deadline, duration } = props, reduced = reduceMotion(), time = Math.max(0, deadline - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => { const left = Math.max(0, deadline - Date.now()); remaining.set(Math.max(0, Math.ceil(left / 1000) - 1)); if (left > 1000) timer = setTimeout(tick, left % 1000 || 1000); };
    tick(); progress.set(reduced ? 0 : Math.min(1, time / duration));
    if (!reduced && time > 0) void progress.timing(0, { duration: time, easing: 'linear' });
    return () => { clearTimeout(timer); void progress.stop(); };
  });
  // Two clipped semicircles let the native animation graph shrink the arc
  // without running JS or redrawing the image on each frame.
  return <View accessibilityElementsHidden class="shrink-0 items-center justify-center" style={{ width: 17, height: 17 }}>
    <View class="absolute inset-0 rounded-full" style={{ borderWidth: 1.7, borderColor: token('primary-foreground'), opacity: 0.28 }} />
    <View class="absolute inset-y-0 right-0 overflow-hidden" style={{ width: 8.5 }}><Image src={arc()} style={{ position: 'absolute', left: -8.5, width: 17, height: 17, transform: [{ rotate: rightAngle }] }} /></View>
    <View class="absolute inset-y-0 left-0 overflow-hidden" style={{ width: 8.5 }}><Image src={arc()} style={{ position: 'absolute', left: 0, width: 17, height: 17, transform: [{ rotate: leftAngle }] }} /></View>
    <Text class="text-primary-foreground font-semibold" style={{ fontSize: 9, lineHeight: 12, fontVariant: ['tabular-nums'] }}>{remaining()}</Text>
  </View>;
}

type SwipeNoticeDirection = 'left' | 'up';

const SWIPE_CLAIM_PX = 8, SWIPE_DISMISS_DY = -28, SWIPE_DISMISS_DX = -48, SWIPE_DISMISS_V = -450, SWIPE_EXIT_Y = -110, SWIPE_EXIT_X = -220, SWIPE_RESISTANCE = 0.18, WHEEL_SETTLE_MS = 140;
export function createSwipeNotice(options: { canStart: () => boolean; directions?: readonly SwipeNoticeDirection[]; onDragChange?: (dragging: boolean) => void; onDismiss: () => void }) {
  const dirs = options.directions ?? (['left', 'up'] as const);
  const allowLeft = dirs.includes('left'), allowUp = dirs.includes('up');
  const opacity = createAnimatedValue(1), translateY = createAnimatedValue(0), translateX = createAnimatedValue(0);
  let dragging = false, dismissing = false, generation = 0, axis: 'x' | 'y' | null = null;
  let wheelX = 0, wheelActive = false, wheelTimer: ReturnType<typeof setTimeout> | undefined;
  const setDragging = (next: boolean) => { if (dragging !== next) { dragging = next; options.onDragChange?.(next); } };
  const clearWheelTimer = () => { if (wheelTimer !== undefined) { clearTimeout(wheelTimer); wheelTimer = undefined; } };
  const clearWheel = () => { clearWheelTimer(); wheelX = 0; if (wheelActive) { wheelActive = false; options.onDragChange?.(false); } };
  const stopMotion = () => { void opacity.stop(); void translateX.stop(); void translateY.stop(); };
  const snapBack = () => {
    axis = null;
    if (reduceMotion()) { translateX.set(0); translateY.set(0); opacity.set(1); return; }
    if (allowLeft) void translateX.timing(0, { duration: 200, easing: 'easeOut' });
    if (allowUp) void translateY.timing(0, { duration: 200, easing: 'easeOut' });
    void opacity.timing(1, { duration: 180, easing: 'easeOut' });
  };
  const reset = () => { generation++; dismissing = false; axis = null; clearWheel(); setDragging(false); };
  const resolveAxis = (g: { dx: number; dy: number }): 'x' | 'y' | null =>
    allowLeft && allowUp ? (g.dx < 0 && Math.abs(g.dx) >= Math.abs(g.dy) ? 'x' : 'y') : allowLeft ? 'x' : allowUp ? 'y' : null;
  const commitDismiss = (dir: 'x' | 'y', offset: number) => {
    dismissing = true; axis = null; const cap = ++generation;
    if (reduceMotion()) { dismissing = false; options.onDismiss(); return; }
    void opacity.timing(0, { duration: 150, easing: 'easeIn' });
    const exit = dir === 'x'
      ? translateX.timing(Math.min(SWIPE_EXIT_X, offset - 120), { duration: 170, easing: 'easeIn' })
      : translateY.timing(Math.min(SWIPE_EXIT_Y, offset - 64), { duration: 170, easing: 'easeIn' });
    void exit.then(() => { if (generation === cap) { dismissing = false; options.onDismiss(); } });
  };
  const pan = PanResponder.create({
    onMoveShouldSetPanResponderCapture: (_, g) => {
      if (dismissing || !options.canStart() || g.numberActiveTouches > 1) return false;
      if (allowLeft && g.dx <= -SWIPE_CLAIM_PX && Math.abs(g.dx) > Math.abs(g.dy) * 1.2) { axis = 'x'; return true; }
      if (allowUp && g.dy <= -SWIPE_CLAIM_PX && Math.abs(g.dy) > Math.abs(g.dx) * 1.2) { axis = 'y'; return true; }
      return false;
    },
    onPanResponderGrant: () => { clearWheel(); setDragging(true); stopMotion(); },
    onPanResponderMove: (_, g) => {
      if (!dragging || dismissing) return;
      const cur = axis ?? (axis = resolveAxis(g));
      if (cur === 'x') {
        const x = g.dx <= 0 ? g.dx : Math.min(12, g.dx * SWIPE_RESISTANCE);
        translateX.set(x); opacity.set(1 - Math.min(1, Math.max(0, -x / 140)) * 0.65);
        return;
      }
      if (cur === 'y') {
        const y = g.dy <= 0 ? g.dy : Math.min(12, g.dy * SWIPE_RESISTANCE);
        translateY.set(y); opacity.set(1 - Math.min(1, Math.max(0, -y / 96)) * 0.45);
      }
    },
    onPanResponderRelease: (_, g) => {
      if (!dragging) return;
      setDragging(false);
      const cur = axis ?? resolveAxis(g);
      if (cur === 'x' && (g.dx <= SWIPE_DISMISS_DX || (g.vx <= SWIPE_DISMISS_V && g.dx < -SWIPE_CLAIM_PX))) { commitDismiss('x', g.dx); return; }
      if (cur === 'y' && (g.dy <= SWIPE_DISMISS_DY || (g.vy <= SWIPE_DISMISS_V && g.dy < -SWIPE_CLAIM_PX))) { commitDismiss('y', g.dy); return; }
      snapBack();
    },
    onPanResponderTerminate: () => { if (!dragging) return; setDragging(false); if (!dismissing) snapBack(); },
  });
  const onWheel = allowLeft ? (e: WheelEvent) => {
    if (dismissing || dragging || !options.canStart() || e.deltaMode !== 'points') return;
    const dx = Number.isFinite(e.delta.x) ? e.delta.x : 0, dy = Number.isFinite(e.delta.y) ? e.delta.y : 0;
    if (dx === 0 || Math.abs(dx) < Math.abs(dy) * (wheelActive ? 1 : 1.2)) return;
    const nextX = wheelX - dx;
    if (!wheelActive && nextX >= 0) return;
    wheelX = nextX;
    if (!wheelActive) { wheelActive = true; stopMotion(); options.onDragChange?.(true); }
    const x = wheelX <= 0 ? wheelX : Math.min(12, wheelX * SWIPE_RESISTANCE);
    translateX.set(x); opacity.set(1 - Math.min(1, Math.max(0, -x / 140)) * 0.65);
    if (wheelX <= SWIPE_DISMISS_DX) { clearWheel(); commitDismiss('x', x); return; }
    clearWheelTimer();
    wheelTimer = setTimeout(() => { wheelTimer = undefined; clearWheel(); if (!dismissing && !dragging) snapBack(); }, WHEEL_SETTLE_MS);
  } : undefined;
  cleanup(reset);
  const transform: NonNullable<ViewStyle['transform']> = [
    ...(allowLeft ? [{ translateX }] : []),
    ...(allowUp ? [{ translateY }] : []),
  ];
  return { panHandlers: pan.panHandlers, onWheel, opacity, translateX, translateY, reset, stopMotion, style: { opacity, transform } as ViewStyle };
}

const pillBtn = 'shrink-0 h-8 rounded-full flex-row items-center justify-center', noticeBtn = 'min-h-10 px-4 py-2 rounded-full items-center justify-center';
const PillAction = (props: { testID: string; label: string; class: string; textClass: string; accessibilityLabel?: string; disabled?: boolean; allowFontScaling?: boolean; onPress: () => void; trailing?: JSX.Element }) =>
  <Button testID={props.testID} class={props.class} disabled={props.disabled} accessibilityLabel={props.accessibilityLabel} onPress={props.onPress}>
    <Text class={props.textClass} allowFontScaling={props.allowFontScaling} maxFontSizeMultiplier={props.allowFontScaling ? 0 : undefined}>{props.label}</Text>{props.trailing}
  </Button>;

export function NativeToast(props: { testID: string; message: ToastMessage | ActionableToast | null; active?: boolean; topInset?: number }) {
  const expired = signal<typeof props.message>(null), dragging = signal(false);
  effect(() => {
    const m = props.message; if (!m || 'deadline' in m || m.dismiss || dragging()) return;
    const timer = setTimeout(() => expired.set(m), 3500);
    return () => clearTimeout(timer);
  });
  const visible = () => props.active !== false && props.message && props.message !== expired() ? props.message : null;
  const swipe = createSwipeNotice({ canStart: () => !!visible(), onDragChange: next => dragging.set(next), onDismiss: () => { const cur = visible(); if (!cur) return; expired.set(cur); if ('kind' in cur) cur.dismiss?.onPress(); } });
  effect(() => {
    swipe.reset(); if (!visible()) return;
    swipe.translateX.set(0);
    if (reduceMotion()) { swipe.opacity.set(1); swipe.translateY.set(0); return; }
    swipe.opacity.set(0); swipe.translateY.set(-10);
    void swipe.opacity.timing(1, { duration: 200, easing: 'easeOut' }); void swipe.translateY.timing(0, { duration: 240, easing: 'easeOut' });
    return swipe.stopMotion;
  });
  const actionable = () => { const m = visible(); return m && 'undo' in m ? m : null; };
  const toast = () => { const m = visible(); return m && 'kind' in m ? m : null; };
  const inset = () => { const a = safeArea(); return Math.max(Math.max(a.left, a.right) + 16, (windowSize().width - 340) / 2); };
  const stacked = () => !!(toast()?.dismiss || toast()?.action), compact = () => !stacked() && !actionable() && !toast()?.description;
  const surface = () => compact() ? { ...noticeSurfaceStyle(999), paddingLeft: 9, paddingRight: 16, paddingVertical: 8, gap: 9, minHeight: 40 }
    : actionable() ? { ...noticeSurfaceStyle(999), paddingLeft: 10, paddingRight: 8, paddingVertical: 7, gap: 8, minHeight: 46 }
    : { ...noticeSurfaceStyle(24), paddingHorizontal: 14, paddingVertical: 13, gap: 11 };
  const invoke = (msg: NonNullable<typeof props.message>, fn: () => void) => () => { expired.set(msg); fn(); };

  return <If when={visible()}>{message => <Overlay style={{ top: Math.max(safeArea().top, props.topInset ?? 0) + 16, left: inset(), right: inset(), alignItems: 'center', pointerEvents: 'box-none' }}>
    <View {...swipe.panHandlers} onWheel={swipe.onWheel} style={{ alignSelf: compact() ? 'center' : 'stretch', maxWidth: '100%', ...swipe.style }}>
      <View testID={props.testID} role={toast()?.kind === 'error' ? 'alert' : toast()?.kind ? 'summary' : undefined} class={compact() || actionable() ? 'flex-row items-center' : undefined} style={surface()}>
        <If when={compact()}><If when={toast()}>{info => <NoticeBadge kind={info().kind} icon={info().icon} compact />}</If><Text class="shrink text-sm font-semibold text-foreground">{message().title}</Text></If>
        <If when={actionable()}>{actions => <>
          <NoticeBadge kind="success" compact />
          <Text class="flex-1 min-w-0 text-sm font-semibold text-foreground" style={{ numberOfLines: 1 }}>{message().title}</Text>
          <View class="shrink-0 flex-row items-center gap-1.5">
            <If when={actions().secondary}>{s => <PillAction testID={`${props.testID}-secondary`} label={s().label} class={`${pillBtn} px-2.5 active:bg-accent`} textClass="text-xs font-medium text-muted-foreground" onPress={() => s().onPress()} />}</If>
            <PillAction testID={`${props.testID}-undo`} label={actions().undo.label} accessibilityLabel={actions().undo.label} class={`${pillBtn} pl-3 pr-2.5 bg-primary gap-1.5 active:opacity-90`} textClass="text-xs font-semibold text-primary-foreground" onPress={() => actions().undo.onPress()} trailing={<UndoCountdown deadline={actions().deadline} duration={actions().duration} />} />
          </View>
        </>}</If>
        <If when={!compact() && !actionable()}>
          <View class="flex-row items-start min-w-0" style={{ gap: 11 }}>
            <If when={toast()}>{info => <NoticeBadge kind={info().kind} icon={info().icon} />}</If>
            <View class="flex-1 min-w-0"><Text class="text-sm font-semibold text-foreground">{message().title}</Text><If when={toast()?.description}><Text class="text-xs text-muted-foreground" style={{ marginTop: 2 }}>{toast()?.description}</Text></If></View>
          </View>
          <If when={stacked()}><View class="flex-row flex-wrap items-center justify-end" style={{ gap: 8 }}>
            <If when={toast()?.dismiss}>{close => <PillAction testID={`${props.testID}-dismiss`} label={close().label} class={`${pillBtn} px-3.5 bg-secondary active:bg-accent`} textClass="text-xs font-medium text-foreground" onPress={invoke(message(), close().onPress)} />}</If>
            <If when={toast()?.action}>{retry => <PillAction testID={`${props.testID}-action`} label={retry().label} class={`${pillBtn} px-4 bg-primary active:opacity-90`} textClass="text-xs font-semibold text-primary-foreground" onPress={invoke(message(), retry().onPress)} />}</If>
          </View></If>
        </If>
      </View>
    </View>
  </Overlay>}</If>;
}

/** One root overlay: UIKit safeArea is measured, never guessed from CSS env classes. */
export function NativeFeedbackLayer(props: { children?: JSX.Element; layoutKey?: unknown }) {
  const top = signal<number | null>(null);
  let generation = 0;
  effect(() => {
    props.layoutKey; windowSize();
    const area = safeArea(), cap = ++generation; top.set(null);
    void native<{ top: number }>('feedback.layout').then(v => { if (cap === generation) top.set(typeof v?.top === 'number' && Number.isFinite(v.top) ? Math.max(area.top, v.top) : area.top); })
      .catch(() => {
        // Non-iOS/headless hosts have no UIKit navigation bars. Their actual root
        // safe area remains the presentation boundary; no Host call is replayed.
        if (cap === generation) top.set(area.top);
      });
  });
  cleanup(() => { generation++; });
  const geometry = () => feedbackGeometry(windowSize(), { ...safeArea(), top: top() ?? safeArea().top });
  return <Overlay testID="native-feedback-layer" style={{ ...geometry(), opacity: top() === null ? 0 : 1, pointerEvents: top() === null ? 'none' : 'box-none' }}>
    <Scroll contentClass="gap-2" style={{ maxHeight: geometry().maxHeight }}>{props.children}</Scroll>
  </Overlay>;
}

/** Safe, localized copy only. A notice has no access to exceptions, URLs or credentials. */
export function NativeErrorNotice(props: { testID: string; message: string; severity?: 'error' | 'warning'; busy?: boolean; onRetry?: () => void; onClose: () => void }) {
  const swipe = createSwipeNotice({ canStart: () => true, onDismiss: () => props.onClose() });
  effect(() => { props.message; swipe.reset(); swipe.opacity.set(1); swipe.translateX.set(0); swipe.translateY.set(0); return swipe.stopMotion; });
  return <View {...swipe.panHandlers} onWheel={swipe.onWheel} style={swipe.style}>
    <View testID={props.testID} style={{ ...noticeSurfaceStyle(24), paddingHorizontal: 14, paddingVertical: 13, gap: 11 }}>
      <View class="flex-row items-start min-w-0" style={{ gap: 11 }}>
        <NoticeBadge kind={props.severity === 'warning' ? 'warning' : 'error'} />
        <Text testID={props.testID + '-message'} role={props.severity === 'warning' ? 'summary' : 'alert'} class="flex-1 min-w-0 text-sm font-medium text-foreground" allowFontScaling maxFontSizeMultiplier={0}>{props.message}</Text>
      </View>
      <View class="flex-row flex-wrap justify-end gap-2">
        <PillAction testID={props.testID + '-close'} label={t('mobile.surface.closeAria')} class={`${noticeBtn} bg-secondary active:bg-accent`} textClass="text-xs font-medium text-foreground" allowFontScaling onPress={props.onClose} />
        <If when={!!props.onRetry}><PillAction testID={props.testID + '-retry'} label={t('chat.questionDelegate.retry')} class={`${noticeBtn} bg-primary active:opacity-90 disabled:opacity-40`} textClass="text-xs font-semibold text-primary-foreground" disabled={props.busy} allowFontScaling onPress={() => props.onRetry?.()} /></If>
      </View>
    </View>
  </View>;
}
