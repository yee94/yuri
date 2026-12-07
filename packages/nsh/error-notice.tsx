import { cleanup, colorScheme, createAnimatedValue, effect, Image, Overlay, PanResponder, platform, reduceMotion, safeArea, Scroll, signal, Text, token, View, windowSize, type JSX, type ViewStyle } from 'nsh';
import { Button } from 'nsh/base';
import { feedbackGeometry } from './error-feedback';
import { androidMenuSurface } from './glass-surface';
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

function noticeTone(kind: NoticeKind, dark: boolean): { fg: string; tint: string; icon: NoticeIcon } {
  if (kind === 'success') return {
    fg: dark ? '#30D158' : '#1E8E3E',
    tint: dark ? 'rgba(48, 209, 88, 0.18)' : 'rgba(52, 199, 89, 0.14)',
    icon: 'check',
  };
  if (kind === 'error') return {
    fg: dark ? '#FF453A' : '#D93025',
    tint: dark ? 'rgba(255, 69, 58, 0.20)' : 'rgba(255, 59, 48, 0.13)',
    icon: 'close',
  };
  if (kind === 'warning') return {
    fg: dark ? '#FF9F0A' : '#B25E00',
    tint: dark ? 'rgba(255, 159, 10, 0.20)' : 'rgba(255, 149, 0, 0.15)',
    icon: 'error-warning',
  };
  return {
    fg: dark ? '#0A84FF' : '#007AFF',
    tint: dark ? 'rgba(10, 132, 255, 0.18)' : 'rgba(0, 122, 255, 0.12)',
    icon: 'information',
  };
}

export function noticeSurfaceStyle(radius: number): ViewStyle {
  const dark = colorScheme() === 'dark';
  const ios26Glass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  return {
    borderRadius: radius,
    ...(platform.os === 'android'
      ? androidMenuSurface()
      : ios26Glass
        ? {
          glassEffect: 'regular' as const,
          ...(radius < 999 ? { borderCurve: 'continuous' as const } : {}),
        }
        : {
          backgroundColor: token('toast-fill'),
          borderWidth: 0.5,
          borderColor: dark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(255, 255, 255, 0.92)',
          backdropFilter: 'blur(26px) saturate(190%)',
          boxShadow: theme.cssVars[dark ? 'dark' : 'light']['toast-shadow'],
          ...(radius < 999 ? { borderCurve: 'continuous' as const } : {}),
        }),
  };
}

export function NoticeBadge(props: { kind: NoticeKind; icon?: NoticeIcon; compact?: boolean }) {
  const tone = () => noticeTone(props.kind, colorScheme() === 'dark');
  const size = () => props.compact ? 24 : 30;
  const iconSize = () => props.compact ? 14 : 16;
  return <View accessibilityElementsHidden class="shrink-0 items-center justify-center"
    style={{ width: size(), height: size(), borderRadius: size() / 2, backgroundColor: tone().tint, marginTop: props.compact ? 0 : 1 }}>
    <Icon name={props.icon ?? tone().icon} size={iconSize()} color={tone().fg} strokeWidth={props.compact ? 2.4 : 2.1} />
  </View>;
}

export function UndoCountdown(props: { deadline: number; duration: number }) {
  const remaining = signal(0);
  const progress = createAnimatedValue(1);
  const rightAngle = progress.interpolate({ inputRange: [0, .5], outputRange: ['-180deg', '0deg'] });
  const leftAngle = progress.interpolate({ inputRange: [.5, 1], outputRange: ['0deg', '180deg'] });
  const arc = () => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17"><path d="M8.5 .85a7.65 7.65 0 0 1 0 15.3" fill="none" stroke="${token('primary-foreground')}" stroke-width="1.7"/></svg>`);

  effect(() => {
    const deadline = props.deadline, duration = props.duration, reduced = reduceMotion();
    const time = Math.max(0, deadline - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const time = Math.max(0, deadline - Date.now());
      remaining.set(Math.max(0, Math.ceil(time / 1000) - 1));
      if (time > 1000) timer = setTimeout(tick, time % 1000 || 1000);
    };
    tick();
    progress.set(reduced ? 0 : Math.min(1, time / duration));
    if (!reduced && time > 0) void progress.timing(0, { duration: time, easing: 'linear' });
    return () => { clearTimeout(timer); void progress.stop(); };
  });

  // Two clipped semicircles let the native animation graph shrink the arc
  // without running JS or redrawing the image on each frame.
  return <View accessibilityElementsHidden class="shrink-0 items-center justify-center" style={{ width: 17, height: 17 }}>
    <View class="absolute inset-0 rounded-full" style={{ borderWidth: 1.7, borderColor: token('primary-foreground'), opacity: 0.28 }} />
    <View class="absolute inset-y-0 right-0 overflow-hidden" style={{ width: 8.5 }}>
      <Image src={arc()} style={{ position: 'absolute', left: -8.5, width: 17, height: 17, transform: [{ rotate: rightAngle }] }} />
    </View>
    <View class="absolute inset-y-0 left-0 overflow-hidden" style={{ width: 8.5 }}>
      <Image src={arc()} style={{ position: 'absolute', left: 0, width: 17, height: 17, transform: [{ rotate: leftAngle }] }} />
    </View>
    <Text class="text-primary-foreground font-semibold" style={{ fontSize: 9, lineHeight: 12, fontVariant: ['tabular-nums'] }}>{remaining()}</Text>
  </View>;
}

const SWIPE_CLAIM_DY = -8;
const SWIPE_DISMISS_DY = -28;
const SWIPE_DISMISS_VY = -450;
const SWIPE_EXIT_Y = -110;
const SWIPE_DOWN_RESISTANCE = 0.18;

type NoticeMotion = ReturnType<typeof createAnimatedValue>;

function createSwipeUpDismiss(options: {
  motionY: NoticeMotion;
  motionOpacity: NoticeMotion;
  canStart: () => boolean;
  onDragChange?: (dragging: boolean) => void;
  onDismiss: () => void;
}) {
  let dragging = false;
  let dismissing = false;
  let generation = 0;

  function snapBack() {
    if (reduceMotion()) {
      options.motionY.set(0);
      options.motionOpacity.set(1);
      return;
    }
    void options.motionY.timing(0, { duration: 200, easing: 'easeOut' });
    void options.motionOpacity.timing(1, { duration: 180, easing: 'easeOut' });
  }

  function reset() {
    generation++;
    dismissing = false;
    if (dragging) {
      dragging = false;
      options.onDragChange?.(false);
    }
  }

  const pan = PanResponder.create({
    onMoveShouldSetPanResponderCapture: (_, gesture) =>
      !dismissing && options.canStart() && gesture.numberActiveTouches <= 1
      && gesture.dy <= SWIPE_CLAIM_DY && Math.abs(gesture.dy) > Math.abs(gesture.dx) * 1.2,
    onPanResponderGrant: () => {
      dragging = true;
      options.onDragChange?.(true);
      void options.motionY.stop();
      void options.motionOpacity.stop();
    },
    onPanResponderMove: (_, gesture) => {
      if (!dragging || dismissing) return;
      const offsetY = gesture.dy <= 0 ? gesture.dy : Math.min(12, gesture.dy * SWIPE_DOWN_RESISTANCE);
      const fade = Math.min(1, Math.max(0, -offsetY / 96));
      options.motionY.set(offsetY);
      options.motionOpacity.set(1 - fade * 0.45);
    },
    onPanResponderRelease: (_, gesture) => {
      if (!dragging) return;
      dragging = false;
      options.onDragChange?.(false);
      if (gesture.dy <= SWIPE_DISMISS_DY || (gesture.vy <= SWIPE_DISMISS_VY && gesture.dy < SWIPE_CLAIM_DY)) {
        dismissing = true;
        const captured = ++generation;
        if (reduceMotion()) {
          dismissing = false;
          options.onDismiss();
          return;
        }
        void options.motionOpacity.timing(0, { duration: 150, easing: 'easeIn' });
        void options.motionY.timing(Math.min(SWIPE_EXIT_Y, gesture.dy - 64), { duration: 170, easing: 'easeIn' }).then(() => {
          if (generation !== captured) return;
          dismissing = false;
          options.onDismiss();
        });
        return;
      }
      snapBack();
    },
    onPanResponderTerminate: () => {
      if (!dragging) return;
      dragging = false;
      options.onDragChange?.(false);
      if (!dismissing) snapBack();
    },
  });

  cleanup(reset);
  return { panHandlers: pan.panHandlers, reset };
}

export function NativeToast(props: { testID: string; message: ToastMessage | ActionableToast | null; active?: boolean; topInset?: number }) {
  const expired = signal<typeof props.message>(null);
  const dragging = signal(false);
  const motionOpacity = createAnimatedValue(1);
  const motionY = createAnimatedValue(0);
  effect(() => {
    const message = props.message;
    if (!message || 'deadline' in message || message.dismiss || dragging()) return;
    const timer = setTimeout(() => expired.set(message), 3500);
    return () => clearTimeout(timer);
  });
  const visible = () => props.active !== false && props.message && props.message !== expired() ? props.message : null;
  const swipe = createSwipeUpDismiss({
    motionY,
    motionOpacity,
    canStart: () => !!visible(),
    onDragChange: next => dragging.set(next),
    onDismiss: () => {
      const current = visible();
      if (current) expired.set(current);
    },
  });
  effect(() => {
    swipe.reset();
    if (!visible()) return;
    if (reduceMotion()) {
      motionOpacity.set(1);
      motionY.set(0);
      return;
    }
    motionOpacity.set(0);
    motionY.set(-10);
    void motionOpacity.timing(1, { duration: 200, easing: 'easeOut' });
    void motionY.timing(0, { duration: 240, easing: 'easeOut' });
    return () => {
      void motionOpacity.stop();
      void motionY.stop();
    };
  });
  const actionable = () => { const message = visible(); return message && 'undo' in message ? message : null; };
  const status = () => { const message = visible(); return message && 'kind' in message ? message.kind : undefined; };
  const icon = () => { const message = visible(); return message && 'kind' in message ? message.icon : undefined; };
  const action = () => { const message = visible(); return message && 'kind' in message ? message.action : undefined; };
  const dismiss = () => { const message = visible(); return message && 'kind' in message ? message.dismiss : undefined; };
  const description = () => { const message = visible(); return message && 'kind' in message ? message.description : undefined; };
  const inset = () => {
    const area = safeArea();
    return Math.max(Math.max(area.left, area.right) + 16, (windowSize().width - 340) / 2);
  };
  const stacked = () => !!(dismiss() || action());
  const compact = () => !stacked() && !actionable() && !description();
  const undoSecondaryClass = 'shrink-0 h-8 px-2.5 rounded-full flex-row items-center justify-center active:bg-accent';
  const undoPrimaryClass = 'shrink-0 h-8 pl-3 pr-2.5 rounded-full bg-primary flex-row items-center justify-center gap-1.5 active:opacity-90';
  const stackedDismissClass = 'shrink-0 h-8 px-3.5 rounded-full bg-secondary flex-row items-center justify-center active:bg-accent';
  const stackedActionClass = 'shrink-0 h-8 px-4 rounded-full bg-primary flex-row items-center justify-center active:opacity-90';
  return <If when={visible()}>{message => <Overlay style={{ top: Math.max(safeArea().top, props.topInset ?? 0) + 16, left: inset(), right: inset(), alignItems: 'center', pointerEvents: 'box-none' }}>
    <View {...swipe.panHandlers} style={{ alignSelf: compact() ? 'center' : 'stretch', maxWidth: '100%', opacity: motionOpacity, transform: [{ translateY: motionY }] }}>
      <View testID={props.testID} role={status() === 'error' ? 'alert' : status() ? 'summary' : undefined}
        class={compact() || actionable() ? 'flex-row items-center' : undefined}
        style={{
          ...(compact()
            ? { ...noticeSurfaceStyle(999), paddingLeft: 9, paddingRight: 16, paddingVertical: 8, gap: 9, minHeight: 40 }
            : actionable()
              ? { ...noticeSurfaceStyle(999), paddingLeft: 10, paddingRight: 8, paddingVertical: 7, gap: 8, minHeight: 46 }
              : { ...noticeSurfaceStyle(24), paddingHorizontal: 14, paddingVertical: 13, gap: 11 }),
        }}>
        <If when={compact()}>
          <If when={status()}><NoticeBadge kind={status()!} icon={icon()} compact /></If>
          <Text class="shrink text-sm font-semibold text-foreground">{message().title}</Text>
        </If>
        <If when={actionable()}>{actions => <>
          <NoticeBadge kind="success" compact />
          <Text class="flex-1 min-w-0 text-sm font-semibold text-foreground" style={{ numberOfLines: 1 }}>{message().title}</Text>
          <View class="shrink-0 flex-row items-center gap-1.5">
            <If when={actions().secondary}>{secondary => <Button testID={`${props.testID}-secondary`} class={undoSecondaryClass} onPress={() => secondary().onPress()}>
              <Text class="text-xs font-medium text-muted-foreground">{secondary().label}</Text>
            </Button>}</If>
            <Button testID={`${props.testID}-undo`} class={undoPrimaryClass} accessibilityLabel={actions().undo.label} onPress={() => actions().undo.onPress()}>
              <Text class="text-xs font-semibold text-primary-foreground">{actions().undo.label}</Text>
              <UndoCountdown deadline={actions().deadline} duration={actions().duration} />
            </Button>
          </View>
        </>}</If>
        <If when={!compact() && !actionable()}>
          <View class="flex-row items-start min-w-0" style={{ gap: 11 }}>
            <If when={status()}><NoticeBadge kind={status()!} icon={icon()} /></If>
            <View class="flex-1 min-w-0">
              <Text class="text-sm font-semibold text-foreground">{message().title}</Text>
              <If when={description()}><Text class="text-xs text-muted-foreground" style={{ marginTop: 2 }}>{description()}</Text></If>
            </View>
          </View>
          <If when={stacked()}><View class="flex-row flex-wrap items-center justify-end" style={{ gap: 8 }}>
            <If when={dismiss()}>{close => <Button testID={`${props.testID}-dismiss`} class={stackedDismissClass} onPress={() => {
              const onPress = close().onPress;
              expired.set(message());
              onPress();
            }}><Text class="text-xs font-medium text-foreground">{close().label}</Text></Button>}</If>
            <If when={action()}>{retry => <Button testID={`${props.testID}-action`} class={stackedActionClass} onPress={() => {
              const onPress = retry().onPress;
              expired.set(message());
              onPress();
            }}><Text class="text-xs font-semibold text-primary-foreground">{retry().label}</Text></Button>}</If>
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
    const area = safeArea(), captured = ++generation;
    top.set(null);
    void native<{ top: number }>('feedback.layout').then(value => {
      if (captured === generation) top.set(typeof value?.top === 'number' && Number.isFinite(value.top) ? Math.max(area.top, value.top) : area.top);
    }).catch(() => {
      // Non-iOS/headless hosts have no UIKit navigation bars. Their actual root
      // safe area remains the presentation boundary; no Host call is replayed.
      if (captured === generation) top.set(area.top);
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
  const kind = (): NoticeKind => props.severity === 'warning' ? 'warning' : 'error';
  const motionOpacity = createAnimatedValue(1);
  const motionY = createAnimatedValue(0);
  const swipe = createSwipeUpDismiss({
    motionY,
    motionOpacity,
    canStart: () => true,
    onDismiss: () => props.onClose(),
  });
  effect(() => {
    props.message;
    swipe.reset();
    motionOpacity.set(1);
    motionY.set(0);
    return () => {
      void motionOpacity.stop();
      void motionY.stop();
    };
  });
  return <View {...swipe.panHandlers} style={{ opacity: motionOpacity, transform: [{ translateY: motionY }] }}>
    <View testID={props.testID} style={{ ...noticeSurfaceStyle(24), paddingHorizontal: 14, paddingVertical: 13, gap: 11 }}>
      <View class="flex-row items-start min-w-0" style={{ gap: 11 }}>
        <NoticeBadge kind={kind()} />
        <Text testID={props.testID + '-message'} role={props.severity === 'warning' ? 'summary' : 'alert'} class="flex-1 min-w-0 text-sm font-medium text-foreground" allowFontScaling maxFontSizeMultiplier={0}>{props.message}</Text>
      </View>
      <View class="flex-row flex-wrap justify-end gap-2">
        <Button testID={props.testID + '-close'} class="min-h-10 px-4 py-2 rounded-full bg-secondary active:bg-accent items-center justify-center" onPress={props.onClose}><Text class="text-xs font-medium text-foreground" allowFontScaling maxFontSizeMultiplier={0}>{t('mobile.surface.closeAria')}</Text></Button>
        <If when={!!props.onRetry}><Button testID={props.testID + '-retry'} class="min-h-10 px-4 py-2 rounded-full bg-primary active:opacity-90 items-center justify-center disabled:opacity-40" disabled={props.busy} onPress={props.onRetry}><Text class="text-xs font-semibold text-primary-foreground" allowFontScaling maxFontSizeMultiplier={0}>{t('chat.questionDelegate.retry')}</Text></Button></If>
      </View>
    </View>
  </View>;
}
