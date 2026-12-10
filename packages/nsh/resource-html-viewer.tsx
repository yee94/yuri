import { cleanup, createAnimatedValue, effect, reduceMotion, signal, untracked, View, Text, windowSize } from 'nsh';
import type { JSX, PanEvent } from 'nsh/types';
import { Button, Dialog } from 'nsh/base';
import { t } from './i18n';
import { Icon } from './Icon';
import { navigationIconActionClass } from './navigation-actions';
import { createResourceHtmlViewer, type ResourceHtmlInput, type ResourceHtmlMount, type ResourceHtmlDialog, type ResourceHtmlViewerController } from './resource-html-viewer-state';

const SWIPE_BACK_MAX_THRESHOLD = 96;
const SWIPE_BACK_FRACTION = 0.25;
const SWIPE_BACK_VELOCITY = 500;
const SWIPE_BACK_MIN_FLICK = 20;

type ResourceHtmlViewerProps = {
  input: ResourceHtmlInput; title: string;
  /** Keep the lifecycle root while a changed path falls back to a non-HTML body. */
  inlineVisible?: boolean; identifyMount(): string; closePreview(owner: string): Promise<void>;
  sourceAvailable?: boolean;
  renderPreview(mountIdentity: ResourceHtmlMount): JSX.Element; renderSource(): JSX.Element; renderStatus(): JSX.Element;
  renderActions(presentationOwner?: ResourceHtmlDialog): JSX.Element; renderInlineHeader?(actions: JSX.Element): JSX.Element;
  /** Native phase: register this exact dialog controller through responder ancestry. */
  presentationAnchor(owner: ResourceHtmlDialog, lifecycle: { readonly closing: boolean; readonly closeAttempt: number; opened(): void; closed(): void; failed(attempt: number): void }): JSX.Element;
  onBack(): void;
  /** Parent retains this controller until async disposal/retirement is acknowledged. */
  controllerReady?(controller: ResourceHtmlViewerController): void;
};

/** Display/lifecycle only. The caller remains the only read/stat/lease/GUI owner. */
export function ResourceHtmlViewer(props: ResourceHtmlViewerProps) {
  const state = signal<ReturnType<ResourceHtmlViewerController['state']>>({ mode: 'preview', eligible: false, transitioning: false, mount: null, dialog: null, error: '' });
  const controller = createResourceHtmlViewer({ identifyMount: props.identifyMount, closePreview: props.closePreview, changed: v => state.set(v), back: props.onBack });
  let displayLive = true;
  cleanup(() => { displayLive = false; controller.detachDisplay(); void controller.dispose().catch(() => {}); });
  props.controllerReady?.(controller);
  effect(() => { if (!displayLive) return; const value = props.input; untracked(() => { void controller.update(value); }); });

  const compact = () => !!props.renderInlineHeader;
  const inlineIconAction = () => navigationIconActionClass('sheet');
  const actions = () => <View testID="resource-html-actions" class={compact() ? 'flex-row shrink-0 items-center gap-2' : 'w-full min-w-0 gap-2'}>
    <If when={state().eligible}><View class={props.renderInlineHeader ? 'flex-row shrink-0 items-center gap-2' : 'flex-row flex-wrap items-center gap-2'}>
      <If when={props.sourceAvailable !== false || state().mode === 'source'}><Button testID="resource-html-mode" class={inlineIconAction()} disabled={state().transitioning || !!state().error} onPress={() => { void controller.toggleMode(); }} accessibilityLabel={t(state().mode === 'preview' ? 'mobile.files.html.viewSourceAria' : 'mobile.files.html.viewPreviewAria')}><Icon name={state().mode === 'preview' ? 'file-code' : 'eye'} size={18} /></Button></If>
      <Button testID="resource-html-fullscreen" class={inlineIconAction()} disabled={state().transitioning || !!state().error} onPress={() => { void controller.setFullscreen(true); }} accessibilityLabel={t('mobile.files.html.fullscreenAria')}><Icon name="fullscreen" size={18} /></Button>
    </View></If>
    <View class={compact() ? 'shrink-0' : 'w-full min-w-0'} style={{ pointerEvents: state().transitioning ? 'none' : 'auto' }}>{props.renderActions()}</View>
  </View>;
  const body = (presentation: 'inline' | 'fullScreen') => <View class="flex-1">
    {props.renderStatus()}
    <Each of={state().mount?.presentation === presentation ? [state().mount!] : []} key={v => v.owner}>{v => props.renderPreview(v())}</Each>
    <If when={!state().mount && (state().mode === 'source' || !state().eligible)}>{() => props.renderSource()}</If>
    <If when={!!state().error}><View class={presentation === 'fullScreen' ? 'gap-2 p-4' : undefined} style={presentation === 'fullScreen' ? { paddingTop: 'calc(env(safe-area-inset-top) + 16px)', paddingBottom: 'calc(env(safe-area-inset-bottom) + 16px)' } : undefined}><Text testID="resource-html-close-error" class="text-destructive">{t('mobile.files.error.readUnavailable')}</Text><Button testID="resource-html-retry" class={inlineIconAction()} accessibilityLabel={t('contextPanel.preview.actions.retry')} onPress={() => { void controller.retry(); }}><Icon name="refresh" size={18} /></Button></View></If>
  </View>;
  return <View testID="resource-html-viewer" class={props.inlineVisible === false ? '' : 'flex-1'}>
    <If when={props.inlineVisible !== false && !state().dialog}>{props.renderInlineHeader ? props.renderInlineHeader(actions()) : actions()}{body('inline')}</If>
    <Each of={state().dialog ? [state().dialog!.generation] : []} key={v => v}>{ticket => {
      const generation = ticket(), owner = state().dialog!, back = () => { void controller.back(generation); };
      const swipeX = createAnimatedValue(0);
      const translateX = swipeX.interpolate({ inputRange: [0, 10_000], outputRange: [0, 10_000], extrapolateLeft: 'clamp' });
      const backdropOpacity = swipeX.interpolate({ inputRange: [0, 280], outputRange: [0.35, 0], extrapolate: 'clamp' });
      const resetSwipe = (velocity = 0) => {
        if (reduceMotion()) swipeX.set(0);
        else void swipeX.spring(0, { velocity });
      };
      const settleSwipe = (event: PanEvent) => {
        const width = Math.max(1, windowSize().width);
        const commit = !event.cancelled && !state().transitioning && (
          event.translation.x >= Math.min(SWIPE_BACK_MAX_THRESHOLD, width * SWIPE_BACK_FRACTION)
          || (event.velocity.x >= SWIPE_BACK_VELOCITY && event.translation.x > SWIPE_BACK_MIN_FLICK)
        );
        if (!commit) { resetSwipe(event.velocity.x); return; }
        if (!reduceMotion()) void swipeX.timing(width, { duration: 180, easing: 'easeOut' });
        void controller.back(generation).then(() => {
          if (state().dialog?.generation === generation && state().dialog?.open) resetSwipe(0);
        });
      };
      const anchor = props.presentationAnchor(owner, { get closing() { return state().dialog?.generation === generation && !state().dialog!.open; }, get closeAttempt() { return state().dialog?.generation === generation ? state().dialog!.closeAttempt : 0; }, opened: () => { void controller.dialogOpened(generation); }, closed: () => { void controller.dialogClosed(generation); }, failed: attempt => { controller.dialogFailed(generation, attempt); } });
      return <Dialog testID="resource-html-dialog" presentation="fullScreen" android={{ statusBarTranslucent: true }} statusBar={{ hidden: true }} accessibilityLabel={props.title} open closeOnSwipe={false} closeOnBackdropPress={false} closeOnEscape={false} class="flex-1" onCancel={back} onOpen={() => { void controller.dialogOpened(generation); }} onClose={() => { void controller.dialogClosed(generation); }}>
        <View class="flex-1">
          {anchor}
          <View accessible={false} accessibilityElementsHidden class="absolute inset-0" style={{ backgroundColor: '#000000', opacity: backdropOpacity, pointerEvents: 'none' }} />
          <View testID="resource-html-fullscreen-surface" class="flex-1 bg-background" panActivation={state().transitioning ? undefined : { edge: 'left' }} pan={{ x: swipeX }} onPanEnd={settleSwipe} style={{ transform: [{ translateX }] }}>{body('fullScreen')}</View>
        </View>
      </Dialog>;
    }}</Each>
  </View>;
}
