import { cleanup, colorScheme, createMotion, effect, keymap, nativeComponent, platform, reduceMotion, signal, token, untracked, View, windowSize, type NativeComponentRef, type ViewStyle } from 'nsh';
import { Dialog, Sheet, type SheetProps } from 'nsh/base';
import { createSheetPresentation, systemSheetContentStyle, systemSheetOpeningDetents, type SheetPresentation } from './sheet-presentation';
import { nativeDensity } from './appearance';
import { nativeSheetSpacing } from './native-density';
import { AndroidNavigationHeaderInsetProvider, AndroidNavigationSheetProvider } from './navigation-inset';
import { desktopGlassModalStyle, stripDesktopSurfaceClasses } from './desktop-theme';
import { t } from './i18n';

export type NativeSheetDiagnostic = Readonly<{ owner: number; ticket: number; intent: number; ownerGeneration: number; revision: number; open: boolean; active: boolean; current: boolean; status: 'none' | 'pending' | 'complete' | 'failed' | 'cancelled' }>;

const Presentation = nativeComponent<{ generation: number; detents: readonly number[]; initialDetent: number; viewportDetents: boolean; dismissible: boolean; diagnostic?: NativeSheetDiagnostic }, {
  ready: { generation: number };
  opened: { generation: number };
  dismissed: { generation: number; interactive: boolean };
  cancel: { generation: number };
}>('yuri.sheet.presentation', { props: ['generation', 'detents', 'initialDetent', 'viewportDetents', 'dismissible', 'diagnostic'], events: ['ready', 'opened', 'dismissed', 'cancel'] });

export type NativeSheetProps = Omit<SheetProps, 'detents'> & { detents?: readonly number[]; initialDetent?: number; viewportDetents?: boolean; diagnostic?: NativeSheetDiagnostic };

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

/** iOS uses a presented system sheet; desktop uses a centered Dialog modal (never a mobile half-sheet). */
export function NativeSheet(props: NativeSheetProps) {
  if (platform.desktop) {
    return <DesktopDialogSheet {...props} />;
  }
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
    let finished = false;
    const dismiss = () => native()?.command('dismiss', { generation: id });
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
        onDismissed={event => { if (event.generation === id) finish(event.interactive); }}
        onCancel={() => props.onCancel?.()} />
      <View testID={props.testID} class={`flex-1 ${(props.popupClass ?? '').split(/\s+/).filter(name => !/^rounded(?:-|$)/.test(name)).join(' ')}`}
        style={[{ paddingTop: 12 }, ...nativeSheetSpacing(props.popupClass, nativeDensity()), systemSheetContentStyle(props.popupStyle)]}>{props.children}</View>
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
      backdropStyle={{
        backgroundColor: dark() ? 'rgba(0, 0, 0, 0.36)' : 'rgba(0, 0, 0, 0.20)',
      }}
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
    </Dialog>
  );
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
  </Sheet>;
}

function SheetLayoutProbe(props: { onLayout: () => void; onDispose: () => void }) {
  cleanup(props.onDispose);
  return <View accessible={false} style={{ position: 'absolute', width: 1, height: 1, pointerEvents: 'none' }} onLayout={props.onLayout} />;
}
