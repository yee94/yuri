import { cleanup, colorScheme, createAnimatedValue, effect, Image, Overlay, platform, reduceMotion, safeArea, Scroll, signal, Text, token, View, windowSize, type JSX } from 'nsh';
import { Button } from 'nsh/base';
import { feedbackGeometry } from './error-feedback';
import { androidMenuSurface } from './glass-surface';
import { Icon } from './Icon';
import { t } from './i18n';
import { native } from './runtime';
import theme from './theme.json';

/** A message with `dismiss` stays until the user acts on it. */
export type ToastMessage = { title: string; kind: 'success' | 'error' | 'info'; description?: string; action?: ToastAction; dismiss?: ToastAction };

type ToastAction = { label: string; onPress: () => void };
type ActionableToast = { title: string; deadline: number; duration: number; undo: ToastAction; secondary?: ToastAction };

function UndoCountdown(props: { deadline: number; duration: number }) {
  const remaining = signal(0);
  const progress = createAnimatedValue(1);
  const rightAngle = progress.interpolate({ inputRange: [0, .5], outputRange: ['-180deg', '0deg'] });
  const leftAngle = progress.interpolate({ inputRange: [.5, 1], outputRange: ['0deg', '180deg'] });
  const arc = () => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15"><path d="M7.5 .75a6.75 6.75 0 0 1 0 13.5" fill="none" stroke="${token('primary')}" stroke-width="1.5"/></svg>`);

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
  return <View accessibilityElementsHidden class="shrink-0 items-center justify-center" style={{ width: 15, height: 15 }}>
    <View class="absolute inset-0 rounded-full" style={{ borderWidth: 1.5, borderColor: token('border') }} />
    <View class="absolute inset-y-0 right-0 overflow-hidden" style={{ width: 7.5 }}>
      <Image src={arc()} style={{ position: 'absolute', left: -7.5, width: 15, height: 15, transform: [{ rotate: rightAngle }] }} />
    </View>
    <View class="absolute inset-y-0 left-0 overflow-hidden" style={{ width: 7.5 }}>
      <Image src={arc()} style={{ position: 'absolute', left: 0, width: 15, height: 15, transform: [{ rotate: leftAngle }] }} />
    </View>
    <Text class="text-foreground font-semibold" style={{ fontSize: 8, lineHeight: 12, fontVariant: ['tabular-nums'] }}>{remaining()}</Text>
  </View>;
}

export function NativeToast(props: { testID: string; message: ToastMessage | ActionableToast | null; active?: boolean; topInset?: number }) {
  const expired = signal<typeof props.message>(null);
  effect(() => {
    const message = props.message;
    if (!message || 'deadline' in message || message.dismiss) return;
    const timer = setTimeout(() => expired.set(message), 3500);
    return () => clearTimeout(timer);
  });
  const visible = () => props.active !== false && props.message && props.message !== expired() ? props.message : null;
  const actionable = () => { const message = visible(); return message && 'undo' in message ? message : null; };
  const status = () => { const message = visible(); return message && 'kind' in message ? message.kind : undefined; };
  const action = () => { const message = visible(); return message && 'kind' in message ? message.action : undefined; };
  const dismiss = () => { const message = visible(); return message && 'kind' in message ? message.dismiss : undefined; };
  const description = () => { const message = visible(); return message && 'kind' in message ? message.description : undefined; };
  const inset = () => {
    const area = safeArea();
    return Math.max(Math.max(area.left, area.right) + 16, (windowSize().width - 320) / 2);
  };
  const actionClass = 'shrink-0 h-[26px] px-2 rounded-md flex-row items-center gap-1 active:bg-accent';
  return <If when={visible()}>{message => <Overlay style={{ top: Math.max(safeArea().top, props.topInset ?? 0) + 16, left: inset(), right: inset(), pointerEvents: action() || dismiss() || actionable() ? 'box-none' : 'none' }}>
    <View testID={props.testID} role={status() === 'error' ? 'alert' : status() ? 'summary' : undefined} class="flex-row items-center" style={{
      borderRadius: 14, paddingHorizontal: 12, paddingVertical: 10, gap: 10, minHeight: actionable() ? 48 : undefined,
      ...(platform.os === 'android' ? androidMenuSurface() : {
        backgroundColor: token('toast-fill'), backdropFilter: 'blur(20px)',
        boxShadow: theme.cssVars[colorScheme() === 'dark' ? 'dark' : 'light']['toast-shadow'],
      }),
    }}>
      <If when={status()}><Icon name={status() === 'error' ? 'close-circle' : status() === 'info' ? 'download' : 'checkbox-circle'} size={20} color={token(status() === 'error' ? 'destructive' : status() === 'info' ? 'muted-foreground' : 'success')} /></If>
      <View class="flex-1 min-w-0">
        <Text class="text-sm font-medium text-foreground" style={{ numberOfLines: actionable() ? 1 : undefined }}>{message().title}</Text>
        <If when={description()}><Text class="text-xs text-muted-foreground">{description()}</Text></If>
      </View>
      <If when={dismiss()}>{close => <Button testID={`${props.testID}-dismiss`} class={actionClass} onPress={() => {
        const onPress = close().onPress;
        expired.set(message());
        onPress();
      }}><Text class="text-xs text-muted-foreground">{close().label}</Text></Button>}</If>
      <If when={action()}>{retry => <Button testID={`${props.testID}-action`} class={actionClass} onPress={() => {
        const onPress = retry().onPress;
        expired.set(message());
        onPress();
      }}><Text class="text-xs text-foreground">{retry().label}</Text></Button>}</If>
      <If when={actionable()}>{actions => <View class="shrink-0 flex-row items-center gap-1.5">
        <If when={actions().secondary}>{action => <Button testID={`${props.testID}-secondary`} class={actionClass} onPress={() => action().onPress()}>
          <Text class="text-xs text-foreground">{action().label}</Text>
        </Button>}</If>
        <Button testID={`${props.testID}-undo`} class={actionClass} accessibilityLabel={actions().undo.label} onPress={() => actions().undo.onPress()}>
          <Text class="text-xs text-foreground">{actions().undo.label}</Text>
          <UndoCountdown deadline={actions().deadline} duration={actions().duration} />
        </Button>
      </View>}</If>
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
  return <View testID={props.testID} class="rounded-2xl bg-card px-4 py-3 gap-2">
    <Text testID={props.testID + '-message'} role={props.severity === 'warning' ? 'summary' : 'alert'} class={props.severity === 'warning' ? 'text-base text-foreground' : 'text-base text-destructive'} allowFontScaling maxFontSizeMultiplier={0}>{props.message}</Text>
    <View class="flex-row flex-wrap justify-end gap-2">
      <Button testID={props.testID + '-close'} class="min-h-11 px-3 py-2 rounded-xl bg-secondary active:bg-accent items-center justify-center" onPress={props.onClose}><Text class="text-foreground" allowFontScaling maxFontSizeMultiplier={0}>{t('mobile.surface.closeAria')}</Text></Button>
      <If when={!!props.onRetry}><Button testID={props.testID + '-retry'} class="min-h-11 px-3 py-2 rounded-xl bg-secondary active:bg-accent items-center justify-center disabled:opacity-40" disabled={props.busy} onPress={props.onRetry}><Text class="text-foreground" allowFontScaling maxFontSizeMultiplier={0}>{t('chat.questionDelegate.retry')}</Text></Button></If>
    </View>
  </View>;
}
