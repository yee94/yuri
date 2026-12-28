import { cleanup, createMotion, effect, keymap, nativeComponent, platform, reduceMotion, signal, untracked, View, windowSize, type NativeComponentRef, type ViewStyle } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Dialog, Sheet, type SheetProps } from 'nsh/base';
import { createSheetPresentation, systemSheetContentStyle, systemSheetOpeningDetents, systemSheetPreferredWidth, wideSheetPopupStyle, type SheetPresentation } from './sheet-presentation';
import { PaneSizeProvider, wideLayout, wideSheetFrame, type WideSheetSize } from './wide-layout';
import { nativeDensity } from './appearance';
import { nativeSheetSpacing } from './native-density';
import { AndroidNavigationHeaderInsetProvider, AndroidNavigationSheetProvider } from './navigation-inset';
import { NativeConfirmDialogHost } from './confirm-dialog';
import { desktopGlassModalStyle, desktopModalBackdropStyle, stripDesktopSurfaceClasses } from './desktop-theme';
import { t } from './i18n';

export type NativeSheetDiagnostic = Readonly<{ owner: number; ticket: number; intent: number; ownerGeneration: number; revision: number; open: boolean; active: boolean; current: boolean; status: 'none' | 'pending' | 'complete' | 'failed' | 'cancelled' }>;
export type NativeSheetProps = Omit<SheetProps, 'detents'> & {
  detents?: readonly number[]; initialDetent?: number; viewportDetents?: boolean; diagnostic?: NativeSheetDiagnostic;
  /** Width tier in the wide tablet/foldable layout; 'expanded' gives rich content previews an extra-large sheet. */
  wideSize?: WideSheetSize;
  /**
   * iOS only: the close is committed and the panel is leaving; content stays until `onClose`.
   * A committed swipe arrives here before its `onOpenChange`. Other platforms only report `onClose`.
   */
  onDismissing?: (event: { interactive: boolean }) => void;
};

const Presentation = nativeComponent<{ generation: number; detents: readonly number[]; initialDetent: number; viewportDetents: boolean; dismissible: boolean; preferredWidth: number; diagnostic?: NativeSheetDiagnostic }, { ready: { generation: number }; opened: { generation: number }; dismissing: { generation: number; interactive: boolean }; dismissed: { generation: number; interactive: boolean }; cancel: { generation: number } }>('yuri.sheet.presentation', { props: ['generation', 'detents', 'initialDetent', 'viewportDetents', 'dismissible', 'preferredWidth', 'diagnostic'], events: ['ready', 'opened', 'dismissing', 'dismissed', 'cancel'] });
const androidGrabberStyle = { width: 44, height: 6, marginVertical: 8 }, androidSheetEdgeReset: ViewStyle = { borderLeftWidth: 0, borderRightWidth: 0, borderBottomWidth: 0 };
export const androidSheetGrabberHeight = androidGrabberStyle.height + androidGrabberStyle.marginVertical * 2;
const androidSheetSurfaceStyle = (): ViewStyle => ({ borderTopLeftRadius: 28, borderTopRightRadius: 28, borderTopWidth: 0.5, borderTopColor: colorScheme() === 'dark' ? 'rgb(255 255 255 / 0.10)' : `color-mix(in srgb, ${token('foreground')} 10%, transparent)`, glassEffect: 'none', backdropFilter: 'none' });
const androidSheetBackdropStyle = (): ViewStyle => ({ backgroundColor: colorScheme() === 'dark' ? 'rgb(0 0 0 / 0.55)' : 'rgb(0 0 0 / 0.36)' });
const stripRoundedClasses = (v?: string | null) => v ? v.split(/\s+/).filter(n => n && !/^rounded(?:-|$)/.test(n)).join(' ') : undefined;

/** iOS uses a presented system sheet; desktop uses a centered Dialog modal (never a mobile half-sheet). */
export function NativeSheet(props: NativeSheetProps) {
  if (platform.desktop) return <DesktopDialogSheet {...props} />;
  if (platform.os !== 'ios') return <NativeBaseSheet {...props} />;
  const local = signal(props.defaultOpen ?? false), presentation = signal<SheetPresentation | null>(null), owner = createSheetPresentation(v => presentation.set(v)), open = () => props.open ?? local();
  const cancel = () => { if (!open() || props.closeOnEscape === false) return; local.set(false); props.onCancel?.(); props.onOpenChange?.({ open: false, reason: 'cancel' }); };
  effect(() => { const req = open(); untracked(() => owner.request(req)); });
  effect(() => { if (presentation()?.phase === 'open' && open() && props.closeOnEscape !== false) cleanup(keymap.bind('escape', cancel, { when: 'always' })); });
  cleanup(owner.dispose);

  return <Each of={presentation() ? [presentation()!.generation] : []}>{generation => {
    const id = generation(), ready = signal(false), headlessDialog = signal(false), native = signal<NativeComponentRef | null>(null);
    // Configure the first frame before the registration view can reach its UIKit controller.
    const opening = untracked(() => systemSheetOpeningDetents(props.detents, props.initialDetent, Number.parseInt(platform.version, 10), props.viewportDetents ? windowSize().height : undefined));
    let finished = false, leaving = false;
    const dismiss = () => native()?.command('dismiss', { generation: id });
    const leave = (interactive: boolean) => { if (!finished && !leaving) { leaving = true; props.onDismissing?.({ interactive }); } };
    const finish = (interactive: boolean) => { if (finished) return; finished = true; if (interactive) { local.set(false); props.onCancel?.(); props.onOpenChange?.({ open: false, reason: 'swipe' }); } owner.dismissed(id, interactive); props.onClose?.(); };
    effect(() => {
      if (presentation()?.generation !== id || presentation()!.phase !== 'closing') return;
      if (ready() && native()) untracked(dismiss); else if (headlessDialog() && !ready()) untracked(() => finish(false));
    });
    cleanup(dismiss);
    return <Dialog open={!headlessDialog() || presentation()?.phase !== 'closing'} presentation={wideLayout() ? 'formSheet' : 'pageSheet'} detents={opening.detents} defaultDetent={opening.defaultDetent} grabber class="flex-1 bg-background" style={{ paddingBottom: 'env(keyboard-inset-height)' }} closeOnSwipe={false} closeOnBackdropPress={false} closeOnEscape={false}
      onOpen={() => { if (!ready()) { headlessDialog.set(true); if (owner.opened(id)) props.onOpen?.(); } }} onCancel={cancel}>
      <Presentation generation={id} detents={props.detents ?? [.5, 1]} initialDetent={props.initialDetent ?? 0} viewportDetents={props.viewportDetents === true} preferredWidth={systemSheetPreferredWidth(wideLayout(), windowSize().width, props.wideSize)} diagnostic={props.diagnostic} dismissible={props.closeOnSwipe !== false && props.closeOnBackdropPress !== false}
        ref={r => native.set(r)} accessible={false} accessibilityElementsHidden style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }}
        onReady={e => { if (e.generation === id) ready.set(true); }} onOpened={e => { if (e.generation === id && owner.opened(id)) props.onOpen?.(); }}
        onDismissing={e => { if (e.generation === id) leave(e.interactive); }} onDismissed={e => { if (e.generation === id) finish(e.interactive); }} onCancel={() => props.onCancel?.()} />
      <View testID={props.testID} class={`flex-1 ${stripRoundedClasses(props.popupClass) ?? ''}`} style={[{ paddingTop: 12 }, ...nativeSheetSpacing(props.popupClass, nativeDensity()), systemSheetContentStyle(props.popupStyle)]}><PaneSizeProvider value={sheetPaneSize(() => props.wideSize)}>{props.children}</PaneSizeProvider></View>
      <NativeConfirmDialogHost />
    </Dialog>;
  }}</Each>;
}

function DesktopDialogSheet(props: NativeSheetProps) {
  const local = signal(props.defaultOpen ?? false);
  const open = () => props.open ?? local();
  const dark = () => colorScheme() === 'dark';
  const cardMotion = createMotion({ initial: { opacity: 0, scale: 0.98 } });
  const maxFraction = () => {
    const detents = props.detents;
    if (!detents || detents.length === 0) return 0.72;
    return Math.max(...detents);
  };
  const isCompactDialog = () => maxFraction() <= 0.6;
  const dialogMaxWidth = () => {
    const frac = maxFraction();
    if (frac >= 0.95) return 860;
    if (frac <= 0.6) return 520;
    return 660;
  };
  const dialogHeight = () => {
    const winH = windowSize().height || 820;
    const rawFrac = maxFraction();
    const frac = Math.min(0.86, Math.max(0.54, rawFrac));
    const cap = rawFrac >= 0.95 ? 780 : 720;
    return Math.round(Math.min(cap, Math.max(380, winH * frac)));
  };

  effect(() => {
    if (open()) {
      if (reduceMotion()) {
        cardMotion.reset();
        return;
      }
      cardMotion.stop();
      cardMotion.opacity.set(0);
      cardMotion.scale.set(0.98);
      void cardMotion.play(
        { keyframes: [{ opacity: 0, scale: 0.98 }, { opacity: 1, scale: 1 }] },
        { duration: 150, easing: 'easeOut' },
      );
    } else {
      cardMotion.stop();
      if (reduceMotion()) {
        cardMotion.reset();
      } else {
        cardMotion.opacity.set(0);
        cardMotion.scale.set(0.98);
      }
    }
  });
  cleanup(() => cardMotion.stop());

  function handleOpenChange(event: { open: boolean; reason: 'cancel' | 'backdropPress' | 'swipe' }) {
    if (event.open) {
      local.set(true);
      props.onOpenChange?.({ open: true, reason: 'triggerPress' });
      return;
    }
    local.set(false);
    props.onOpenChange?.({ open: false, reason: event.reason });
  }

  return (
    <Dialog
      open={open()}
      animation={reduceMotion() ? 'none' : 'fade'}
      accessibilityLabel={props.accessibilityLabel ?? undefined}
      closeOnEscape={props.closeOnEscape !== false}
      closeOnBackdropPress={props.closeOnBackdropPress !== false}
      onOpen={props.onOpen}
      onClose={props.onClose}
      onCancel={props.onCancel}
      onOpenChange={handleOpenChange}
      backdropStyle={desktopModalBackdropStyle(dark())}
      style={{
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 28,
        pointerEvents: 'box-none',
      }}
    >
      <View
        style={{
          ...cardMotion.style,
          width: '100%',
          maxWidth: dialogMaxWidth(),
          ...(isCompactDialog() ? {} : { height: dialogHeight() }),
          maxHeight: dialogHeight(),
        }}
      >
        <View
          testID={props.testID}
          class={`w-full overflow-hidden ${stripDesktopSurfaceClasses(props.popupClass) ?? ''}`}
          style={[
            {
              width: '100%',
              ...(isCompactDialog() ? {} : { flex: 1 }),
              maxHeight: dialogHeight(),
              ...desktopGlassModalStyle(20),
            },
            props.popupStyle,
            {
              ...desktopGlassModalStyle(20),
              borderTopLeftRadius: 20,
              borderTopRightRadius: 20,
              borderBottomLeftRadius: 20,
              borderBottomRightRadius: 20,
            },
          ]}
        >
          {props.children}
        </View>
      </View>
      <If when={open()}><NativeConfirmDialogHost /></If>
    </Dialog>
  );
}

const sheetPaneSize = (wideSize: () => WideSheetSize | undefined) => () => { const size = windowSize(); return wideLayout() ? { width: wideSheetFrame(size.width, wideSize()).width, height: size.height } : size; };

function NativeBaseSheet(props: NativeSheetProps) {
  const android = platform.os === 'android', androidBottom = () => android && (props.side ?? 'bottom') === 'bottom', laidOut = signal(false);
  let revealFrame: number | undefined;
  // Android can draw the resting panel before applying the first native translation.
  const revealPanel = () => { if (!laidOut() && revealFrame === undefined) revealFrame = requestAnimationFrame(() => { revealFrame = undefined; laidOut.set(true); }); };
  const resetPanel = () => { if (revealFrame !== undefined) cancelAnimationFrame(revealFrame); revealFrame = undefined; laidOut.set(false); };
  return <Sheet {...props} detents={props.detents?.map(f => f === 0.5 ? 'medium' : f === 1 ? 'large' : { fraction: f })} closeOnSwipe={props.closeOnSwipe ?? androidBottom()} grabber={androidBottom() || props.grabber}
    grabberClass={androidBottom() ? 'self-center shrink-0 rounded-full bg-muted-foreground/40' : props.grabberClass} grabberStyle={androidBottom() ? androidGrabberStyle : props.grabberStyle}
    grabberAccessibilityLabel={props.grabberAccessibilityLabel ?? (androidBottom() ? t('contextPanel.actions.resizePanel') : undefined)}
    popupClass={androidBottom() ? (stripRoundedClasses(props.popupClass) || 'bg-background') : props.popupClass}
    backdropClass={androidBottom() && !props.backdropStyle ? undefined : props.backdropClass} backdropStyle={props.backdropStyle ?? (androidBottom() ? androidSheetBackdropStyle() : undefined)}
    popupStyle={[androidBottom() ? androidSheetSurfaceStyle() : undefined, ...nativeSheetSpacing(props.popupClass, nativeDensity()), props.popupStyle, androidBottom() ? wideSheetPopupStyle(wideLayout(), windowSize().width, props.wideSize) : undefined, androidBottom() ? androidSheetEdgeReset : undefined, android && !reduceMotion() && !laidOut() ? { opacity: 0, pointerEvents: 'none' } : undefined]}>
    <If when={android}><SheetLayoutProbe onLayout={revealPanel} onDispose={resetPanel} /></If>
    {android ? <AndroidNavigationSheetProvider value={true}><AndroidNavigationHeaderInsetProvider value={() => 0}><PaneSizeProvider value={sheetPaneSize(() => props.wideSize)}>{props.children}</PaneSizeProvider></AndroidNavigationHeaderInsetProvider></AndroidNavigationSheetProvider> : props.children}
    <If when={!!props.open}><NativeConfirmDialogHost /></If>
  </Sheet>;
}

function SheetLayoutProbe(props: { onLayout: () => void; onDispose: () => void }) { cleanup(props.onDispose); return <View accessible={false} style={{ position: 'absolute', width: 1, height: 1, pointerEvents: 'none' }} onLayout={props.onLayout} />; }
