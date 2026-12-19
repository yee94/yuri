import { cleanup, createAnimatedValue, effect, keymap, Overlay, platform, reduceMotion, safeArea, Scroll, signal, Text, untracked, View, windowSize, type Signal, type ViewStyle } from 'nsh';
import { colorScheme } from './appearance-colors';
import { Button } from 'nsh/base';
import { NoticeBadge, noticeSurfaceStyle, type NoticeIcon, type NoticeKind } from './error-notice';
import { currentDesktopWindowId } from './desktop-state';
import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';

export type NativeConfirmRole = 'default' | 'cancel' | 'destructive';
export type NativeConfirmAction = { id: string; label: string; role?: NativeConfirmRole };
export type NativeConfirmOptions = { title?: string | null; description?: string | null; actions: readonly NativeConfirmAction[]; closeOnEscape?: boolean | null; closeOnBackdropPress?: boolean | null };
export type NativeConfirmResult = { action: string | null };

type ConfirmRequest = { id: number; scope: string; options: NativeConfirmOptions; resolve: (result: NativeConfirmResult) => void };
type ConfirmScopeState = { hosts: Signal<symbol[]>; queue: Signal<ConfirmRequest[]> };
const GLOBAL_SCOPE = '';
const confirmScopes = new Map<string, ConfirmScopeState>(), fill = { position: 'absolute' as const, top: 0, right: 0, bottom: 0, left: 0 };
let nextConfirmId = 0;

function confirmScope(windowId?: string): string {
  if (windowId) return windowId;
  return platform.desktop === true ? currentDesktopWindowId() : GLOBAL_SCOPE;
}

function confirmScopeState(scope: string): ConfirmScopeState {
  let state = confirmScopes.get(scope);
  if (!state) {
    state = { hosts: signal<symbol[]>([]), queue: signal<ConfirmRequest[]>([]) };
    confirmScopes.set(scope, state);
  }
  return state;
}

export const hasNativeConfirmation = (windowId?: string) => confirmScopeState(confirmScope(windowId)).queue().length > 0;

/**
 * Always place Cancel on the left and the Confirm / Destructive action on the right
 * for 1–2 action confirmations. Multi-option dialogs stack choices with Cancel last.
 */
export function orderConfirmActions(actions: readonly NativeConfirmAction[]): { layout: 'row' | 'stack'; ordered: NativeConfirmAction[] } {
  const cancels = actions.filter(a => a.role === 'cancel'), confirms = actions.filter(a => a.role !== 'cancel');
  return actions.length <= 2 ? { layout: 'row', ordered: [...cancels, ...confirms] } : { layout: 'stack', ordered: [...confirms, ...cancels] };
}
const confirmTone = (actions: readonly NativeConfirmAction[]): { kind: NoticeKind; icon: NoticeIcon } => actions.some(a => a.role === 'destructive') ? { kind: 'error', icon: 'error-warning' } : { kind: 'info', icon: 'information' };
const canDismiss = (o: NativeConfirmOptions, flag: 'closeOnBackdropPress' | 'closeOnEscape') => o[flag] !== false && o.actions.some(a => a.role === 'cancel');

/**
 * Show a Liquid Glass confirmation dialog matching NativeToast / NativeErrorNotice.
 * Never delegates to the native OS AlertDialog.
 */
export const showNativeConfirm = (options: NativeConfirmOptions): Promise<NativeConfirmResult> => new Promise(resolve => {
  const scope = confirmScope(), state = confirmScopeState(scope);
  state.queue.set([...untracked(state.queue), { id: ++nextConfirmId, scope, options, resolve }]);
});
const settleConfirm = (entry: ConfirmRequest, action: string | null) => {
  const state = confirmScopes.get(entry.scope);
  if (!state) return;
  const cur = untracked(state.queue);
  if (cur.includes(entry)) { state.queue.set(cur.filter(i => i !== entry)); entry.resolve({ action }); }
};
const roleButtonClass = (role: NativeConfirmRole | undefined, stacked: boolean) => `${stacked ? 'w-full' : 'shrink-0'} min-h-10 px-4 py-2 rounded-full items-center justify-center ${role === 'cancel' ? 'bg-secondary active:bg-accent' : role === 'destructive' ? 'bg-destructive active:opacity-90' : 'bg-primary active:opacity-90'}`;
const roleLabelClass = (role: NativeConfirmRole | undefined) => role === 'cancel' ? 'text-xs font-medium text-foreground' : role === 'destructive' ? 'text-xs font-semibold' : 'text-xs font-semibold text-primary-foreground';

/**
 * Mount in the app root and inside modal sheet Dialogs so the topmost host renders
 * the Liquid Glass confirmation overlay above the active surface.
 */
export function NativeConfirmDialogHost() {
  const scope = confirmScope(), state = confirmScopeState(scope), hostId = Symbol('native-confirm-host');
  state.hosts.set([...untracked(state.hosts), hostId]);
  cleanup(() => {
    const remaining = untracked(state.hosts).filter(id => id !== hostId);
    state.hosts.set(remaining);
    if (!scope || remaining.length) return;
    confirmScopes.delete(scope);
    const pending = untracked(state.queue);
    state.queue.set([]);
    for (const request of pending) request.resolve({ action: null });
  });
  const active = () => state.hosts().at(-1) === hostId ? state.queue()[0] ?? null : null;
  const backdropOpacity = createAnimatedValue(1), cardOpacity = createAnimatedValue(1), cardScale = createAnimatedValue(1), cardY = createAnimatedValue(0);
  const anims = [[backdropOpacity, 0, 1, 180], [cardOpacity, 0, 1, 200], [cardScale, 0.95, 1, 220], [cardY, 8, 0, 220]] as const;

  const desktop = () => platform.desktop === true;
  const desktopBtnStyle = (): ViewStyle | undefined =>
    !desktop()
      ? undefined
      : reduceMotion()
        ? { transitionProperty: 'background-color, border-color, color, opacity', transitionDuration: '100ms', transitionTimingFunction: 'ease-out' }
        : { transitionProperty: 'background-color, border-color, color, opacity, transform, box-shadow', transitionTimingFunction: 'spring(560, 44)' };
  const desktopBtnHover = (): ViewStyle | undefined =>
    !desktop() ? undefined : { opacity: 0.92 };
  const desktopBtnActive: ViewStyle | undefined = platform.desktop === true ? { transform: [{ scale: 0.97 }] } : undefined;

  effect(() => {
    const entry = active(); if (!entry) return;
    if (desktop() && !desktopWindowAcceptsKeys()) return;
    return keymap.bind('escape', () => { if (canDismiss(entry.options, 'closeOnEscape')) settleConfirm(entry, null); }, { when: 'always' });
  });

  effect(() => {
    const entry = active(); if (!entry) return;
    if (reduceMotion()) { anims.forEach(([v, , end]) => v.set(end)); return; }
    if (desktop()) {
      backdropOpacity.set(0); void backdropOpacity.timing(1, { duration: 160, easing: 'easeOut' });
      cardOpacity.set(0); void cardOpacity.timing(1, { duration: 160, easing: 'easeOut' });
      cardScale.set(0.94); void cardScale.spring(1, { stiffness: 380, damping: 28 });
      cardY.set(10); void cardY.spring(0, { stiffness: 380, damping: 28 });
    } else {
      anims.forEach(([v, start, end, duration]) => { v.set(start); void v.timing(end, { duration, easing: 'easeOut' }); });
    }
    return () => { anims.forEach(([v]) => { void v.stop(); }); };
  });

  return <If when={active()}>{entry => {
    const plan = () => orderConfirmActions(entry().options.actions), tone = () => confirmTone(entry().options.actions), area = () => safeArea();
    const dismiss = (flag: 'closeOnEscape' | 'closeOnBackdropPress') => () => { const cur = entry(); if (canDismiss(cur.options, flag)) settleConfirm(cur, null); };
    return <Overlay testID="native-confirm-overlay" margin={0} onCancel={dismiss('closeOnEscape')} style={fill}>
      <View testID="native-confirm-backdrop" accessible={false} focusable={false} accessibilityElementsHidden onPress={dismiss('closeOnBackdropPress')} style={{ ...fill, backgroundColor: colorScheme() === 'dark' ? 'rgba(0, 0, 0, 0.48)' : 'rgba(0, 0, 0, 0.24)', opacity: backdropOpacity }} />
      <View class="flex-1 items-center justify-center" style={{ pointerEvents: 'box-none', paddingHorizontal: Math.max(area().left, area().right) + 24, paddingTop: area().top + 24, paddingBottom: area().bottom + 24 }}>
        <View testID="native-confirm-dialog" role="alertdialog" accessibilityLabel={entry().options.title ?? undefined} accessibilityDescription={entry().options.description ?? undefined} style={{ width: '100%', maxWidth: 340, ...noticeSurfaceStyle(26), paddingHorizontal: 18, paddingTop: 18, paddingBottom: 16, gap: 16, opacity: cardOpacity, transform: [{ scale: cardScale }, { translateY: cardY }] }}>
          <View class="flex-row items-start min-w-0" style={{ gap: 12 }}>
            <NoticeBadge kind={tone().kind} icon={tone().icon} />
            <View class="flex-1 min-w-0">
              <If when={!!entry().options.title}><Text testID="native-confirm-title" class="text-base font-semibold text-foreground" style={{ lineHeight: 22 }} allowFontScaling maxFontSizeMultiplier={0}>{entry().options.title}</Text></If>
              <If when={!!entry().options.description}><Scroll style={{ maxHeight: Math.min(260, Math.max(120, windowSize().height * 0.36)), marginTop: entry().options.title ? 4 : 0 }}><Text testID="native-confirm-description" class="text-xs text-muted-foreground" style={{ lineHeight: 18 }} allowFontScaling maxFontSizeMultiplier={0}>{entry().options.description}</Text></Scroll></If>
            </View>
          </View>
          <View testID="native-confirm-actions" class={plan().layout === 'row' ? 'flex-row flex-wrap items-center justify-end' : 'flex-col'} style={{ gap: 8 }}>
            <Each of={plan().ordered}>{item => <Button testID={`native-confirm-action-${item().id}`} class={roleButtonClass(item().role, plan().layout === 'stack')} style={desktopBtnStyle()} hoverStyle={desktopBtnHover()} activeStyle={desktopBtnActive} onPress={() => settleConfirm(entry(), item().id)}><Text class={roleLabelClass(item().role)} style={item().role === 'destructive' ? { color: '#ffffff' } : undefined} allowFontScaling maxFontSizeMultiplier={0}>{item().label}</Text></Button>}</Each>
          </View>
        </View>
      </View>
    </Overlay>;
  }}</If>;
}
