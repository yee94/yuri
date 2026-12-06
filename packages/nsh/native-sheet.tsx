import { cleanup, colorScheme, effect, keymap, nativeComponent, platform, reduceMotion, signal, token, untracked, View, windowSize, type NativeComponentRef, type ViewStyle } from 'nsh';
import { Dialog, Sheet, type SheetProps } from 'nsh/base';
import { createSheetPresentation, systemSheetContentStyle, systemSheetOpeningDetents, type SheetPresentation } from './sheet-presentation';
import { nativeDensity } from './appearance';
import { nativeSheetSpacing } from './native-density';
import { AndroidNavigationHeaderInsetProvider, AndroidNavigationSheetProvider } from './navigation-inset';
import { NativeConfirmDialogHost } from './confirm-dialog';
import { t } from './i18n';

export type NativeSheetDiagnostic = Readonly<{ owner: number; ticket: number; intent: number; ownerGeneration: number; revision: number; open: boolean; active: boolean; current: boolean; status: 'none' | 'pending' | 'complete' | 'failed' | 'cancelled' }>;

const Presentation = nativeComponent<{ generation: number; detents: readonly number[]; initialDetent: number; viewportDetents: boolean; dismissible: boolean; diagnostic?: NativeSheetDiagnostic }, {
  ready: { generation: number };
  opened: { generation: number };
  dismissing: { generation: number; interactive: boolean };
  dismissed: { generation: number; interactive: boolean };
  cancel: { generation: number };
}>('yuri.sheet.presentation', { props: ['generation', 'detents', 'initialDetent', 'viewportDetents', 'dismissible', 'diagnostic'], events: ['ready', 'opened', 'dismissing', 'dismissed', 'cancel'] });

export type NativeSheetProps = Omit<SheetProps, 'detents'> & {
  detents?: readonly number[]; initialDetent?: number; viewportDetents?: boolean; diagnostic?: NativeSheetDiagnostic;
  /**
   * iOS only: the close is committed and the panel is leaving; content stays until `onClose`.
   * A committed swipe arrives here before its `onOpenChange`. Other platforms only report `onClose`.
   */
  onDismissing?: (event: { interactive: boolean }) => void;
};

const androidGrabberStyle = { width: 44, height: 6, marginVertical: 8 };
export const androidSheetGrabberHeight = androidGrabberStyle.height + androidGrabberStyle.marginVertical * 2;
const androidSheetCornerRadius = 28;

function androidSheetSurfaceStyle(): ViewStyle {
  const dark = colorScheme() === 'dark';
  const foreground = token('foreground');
  return {
    borderTopLeftRadius: androidSheetCornerRadius,
    borderTopRightRadius: androidSheetCornerRadius,
    borderTopWidth: 0.5,
    borderTopColor: dark ? 'rgb(255 255 255 / 0.10)' : `color-mix(in srgb, ${foreground} 10%, transparent)`,
  };
}

const androidSheetEdgeReset: ViewStyle = { borderLeftWidth: 0, borderRightWidth: 0, borderBottomWidth: 0 };

function androidSheetBackdropStyle(): ViewStyle {
  return { backgroundColor: colorScheme() === 'dark' ? 'rgb(0 0 0 / 0.55)' : 'rgb(0 0 0 / 0.36)' };
}

function stripRoundedClasses(value?: string | null) {
  if (!value) return undefined;
  return value.split(/\s+/).filter(name => name && !/^rounded(?:-|$)/.test(name)).join(' ');
}

/** iOS uses a presented system sheet, never a View backdrop or app-owned pan. */
export function NativeSheet(props: NativeSheetProps) {
  if (platform.os !== 'ios') {
    return <NativeBaseSheet {...props} />;
  }
  const local = signal(props.defaultOpen ?? false), presentation = signal<SheetPresentation | null>(null);
  const owner = createSheetPresentation(value => presentation.set(value));
  const open = () => props.open ?? local();
  const cancel = () => {
    if (!open() || props.closeOnEscape === false) return;
    local.set(false); props.onCancel?.(); props.onOpenChange?.({ open: false, reason: 'cancel' });
  };
  effect(() => { const requested = open(); untracked(() => owner.request(requested)); });
  effect(() => {
    if (presentation()?.phase === 'open' && open() && props.closeOnEscape !== false) cleanup(keymap.bind('escape', cancel, { when: 'always' }));
  });
  cleanup(owner.dispose);
  return <Each of={presentation() ? [presentation()!.generation] : []}>{generation => {
    const id = generation(), ready = signal(false), headlessDialog = signal(false), native = signal<NativeComponentRef | null>(null);
    // Configure the first frame before the registration view can reach its UIKit controller.
    const opening = untracked(() => systemSheetOpeningDetents(props.detents, props.initialDetent,
      Number.parseInt(platform.version, 10), props.viewportDetents ? windowSize().height : undefined));
    let finished = false, leaving = false;
    const dismiss = () => native()?.command('dismiss', { generation: id });
    const leave = (interactive: boolean) => {
      if (finished || leaving) return;
      leaving = true; props.onDismissing?.({ interactive });
    };
    const finish = (interactive: boolean) => {
      if (finished) return;
      finished = true;
      if (interactive) {
        local.set(false); props.onCancel?.(); props.onOpenChange?.({ open: false, reason: 'swipe' });
      }
      owner.dismissed(id, interactive); props.onClose?.();
    };
    effect(() => {
      const closing = presentation()?.generation === id && presentation()!.phase === 'closing';
      if (!closing) return;
      if (ready() && native()) untracked(dismiss);
      else if (headlessDialog() && !ready()) untracked(() => finish(false));
    });
    cleanup(dismiss);
    return <Dialog open={!headlessDialog() || presentation()?.phase !== 'closing'} presentation="pageSheet" detents={opening.detents} defaultDetent={opening.defaultDetent} grabber
      class="flex-1 bg-background" style={{ paddingBottom: 'env(keyboard-inset-height)' }} closeOnSwipe={false} closeOnBackdropPress={false} closeOnEscape={false}
      onOpen={() => { if (!ready()) { headlessDialog.set(true); if (owner.opened(id)) props.onOpen?.(); } }}
      onCancel={cancel}>
      <Presentation generation={id} detents={props.detents ?? [.5, 1]} initialDetent={props.initialDetent ?? 0} viewportDetents={props.viewportDetents === true}
        diagnostic={props.diagnostic}
        dismissible={props.closeOnSwipe !== false && props.closeOnBackdropPress !== false}
        ref={ref => native.set(ref)} accessible={false} accessibilityElementsHidden style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }}
        onReady={event => { if (event.generation === id) ready.set(true); }}
        onOpened={event => { if (event.generation === id && owner.opened(id)) props.onOpen?.(); }}
        onDismissing={event => { if (event.generation === id) leave(event.interactive); }}
        onDismissed={event => { if (event.generation === id) finish(event.interactive); }}
        onCancel={() => props.onCancel?.()} />
      <View testID={props.testID} class={`flex-1 ${(props.popupClass ?? '').split(/\s+/).filter(name => !/^rounded(?:-|$)/.test(name)).join(' ')}`}
        style={[{ paddingTop: 12 }, ...nativeSheetSpacing(props.popupClass, nativeDensity()), systemSheetContentStyle(props.popupStyle)]}>{props.children}</View>
      <NativeConfirmDialogHost />
    </Dialog>;
  }}</Each>;
}

function NativeBaseSheet(props: NativeSheetProps) {
  const android = platform.os === 'android';
  const androidBottom = () => android && (props.side ?? 'bottom') === 'bottom';
  const laidOut = signal(false);
  let revealFrame: number | undefined;

  function revealPanel() {
    if (laidOut() || revealFrame !== undefined) return;
    // Android can draw the resting panel before applying the first native translation.
    revealFrame = requestAnimationFrame(() => {
      revealFrame = undefined;
      laidOut.set(true);
    });
  }

  function resetPanel() {
    if (revealFrame !== undefined) cancelAnimationFrame(revealFrame);
    revealFrame = undefined;
    laidOut.set(false);
  }

  return <Sheet {...props} detents={props.detents?.map(fraction => fraction === 0.5 ? 'medium' : fraction === 1 ? 'large' : { fraction })}
    closeOnSwipe={props.closeOnSwipe ?? androidBottom()}
    grabber={androidBottom() || props.grabber}
    grabberClass={androidBottom() ? 'self-center shrink-0 rounded-full bg-muted-foreground/40' : props.grabberClass}
    grabberStyle={androidBottom() ? androidGrabberStyle : props.grabberStyle}
    grabberAccessibilityLabel={props.grabberAccessibilityLabel ?? (androidBottom() ? t('contextPanel.actions.resizePanel') : undefined)}
    popupClass={androidBottom() ? (stripRoundedClasses(props.popupClass) || 'bg-background') : props.popupClass}
    backdropClass={androidBottom() && !props.backdropStyle ? undefined : props.backdropClass}
    backdropStyle={props.backdropStyle ?? (androidBottom() ? androidSheetBackdropStyle() : undefined)}
    popupStyle={[androidBottom() ? androidSheetSurfaceStyle() : undefined,
      ...nativeSheetSpacing(props.popupClass, nativeDensity()), props.popupStyle,
      androidBottom() ? androidSheetEdgeReset : undefined,
      android && !reduceMotion() && !laidOut() ? { opacity: 0, pointerEvents: 'none' } : undefined]}>
    <If when={android}><SheetLayoutProbe onLayout={revealPanel} onDispose={resetPanel} /></If>
    {android ? <AndroidNavigationSheetProvider value={true}><AndroidNavigationHeaderInsetProvider value={() => 0}>{props.children}</AndroidNavigationHeaderInsetProvider></AndroidNavigationSheetProvider> : props.children}
    <If when={!!props.open}><NativeConfirmDialogHost /></If>
  </Sheet>;
}

function SheetLayoutProbe(props: { onLayout: () => void; onDispose: () => void }) {
  cleanup(props.onDispose);
  return <View accessible={false} style={{ position: 'absolute', width: 1, height: 1, pointerEvents: 'none' }} onLayout={props.onLayout} />;
}
