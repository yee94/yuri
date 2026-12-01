import { keyboardFrame, platform, safeArea, signal, Text, View, windowSize, type GestureResponderEvent } from 'nsh';
import { Button, type SheetProps } from 'nsh/base';
import { modelPickerVariantOptions, modelVariants, pickerSheetHeight, variantLabel, type PickerModel } from './chat-models-helpers';
import { t } from './i18n';
import { Icon } from './Icon';
import { NativeModelLogo } from './chat-identity';
import { modelLabel } from './chat-models-helpers';
import { releaseHeightVelocity, resolveHeightSnap, sampleHeight, type HeightSample } from '../ui/src/components/ui/heightSnapPhysics';

export function createModelPickerSheet(onClose: () => void, native = false) {
  const expanded = signal(false), dragging = signal<number | null>(null);
  const resultsScrolling = signal(false), providersScrolling = signal(false);
  const collapsed = () => pickerSheetHeight(windowSize().height, safeArea());
  const maximum = () => pickerSheetHeight(windowSize().height, safeArea(), true);
  const height = () => dragging() ?? (expanded() ? maximum() : collapsed());
  const lower = .72, upper = .98;
  let start = 0;
  const samples: HeightSample[] = [];
  return {
    native,
    height,
    scrolling: () => resultsScrolling() || providersScrolling(),
    setResultsScrolling: resultsScrolling.set,
    setProvidersScrolling: providersScrolling.set,
    nativeProps(): Pick<SheetProps, 'detent' | 'onDetentChange' | 'grabber' | 'grabberClass' | 'grabberStyle' | 'grabberAccessibilityLabel'> {
      return {
        detent: { fraction: expanded() ? upper : lower },
        onDetentChange: ({ detent }) => {
          if (typeof detent === 'object' && 'fraction' in detent) expanded.set(detent.fraction > (lower + upper) / 2);
        },
        grabber: true,
        grabberClass: 'self-center rounded-full bg-muted-foreground/40',
        grabberStyle: { width: 46, height: 5, marginVertical: 10.5 },
        grabberAccessibilityLabel: t('contextPanel.actions.resizePanel'),
      };
    },
    // NSH lays out the largest panel and translates it down at the lower detent.
    clippedBottom() { return native && !expanded() && keyboardFrame().height <= 0 ? Math.max(0, windowSize().height - safeArea().top) * (upper - lower) : 0; },
    reset() { expanded.set(false); dragging.set(null); resultsScrolling.set(false); providersScrolling.set(false); },
    start(time = Date.now()) { start = height(); samples.length = 0; sampleHeight(samples, start, time); },
    move(dy: number, end = false, time = Date.now()) {
      const next = Math.max(0, Math.min(maximum(), start - dy));
      sampleHeight(samples, next, time);
      if (!end) { dragging.set(next); return; }
      dragging.set(null);
      const velocity = releaseHeightVelocity(samples, time);
      if (next <= collapsed() - 64 || velocity < -0.55 && start <= collapsed() + 1 && next < collapsed() - 8) { onClose(); return; }
      expanded.set(resolveHeightSnap([{ id: false, height: collapsed() }, { id: true, height: maximum() }], expanded(), next, velocity, -dy));
    },
    cancel() { dragging.set(null); },
  };
}
export type ModelPickerSheet = ReturnType<typeof createModelPickerSheet>;

/** Only the fallback grabber claims resize gestures; list scrolling stays with Sheet/Scroll. */
export function NativeModelPickerHandle(props: { sheet?: ModelPickerSheet }) {
  if (platform.os === 'ios' || props.sheet?.native) return null;
  let drag: { finger: number; origin: number } | undefined;
  function cancel() { drag = undefined; props.sheet?.cancel(); }
  function move(event: GestureResponderEvent, released: boolean) {
    if (!drag || drag.finger !== event.identifier) return;
    if (event.touches.length > 1) { cancel(); return; }
    const distance = event.pageY - drag.origin;
    if (released) drag = undefined;
    props.sheet?.move(distance, released, event.timestamp);
  }
  return <View testID="model-picker-resize" accessibilityLabel={t('contextPanel.actions.resizePanel')} class="items-center justify-center" style={{ height: 26 }}
    onStartShouldSetResponder={event => !!props.sheet && event.touches.length === 1}
    onResponderGrant={event => { drag = { finger: event.identifier, origin: event.pageY }; props.sheet?.start(event.timestamp); return true; }}
    onResponderMove={event => move(event, false)} onResponderRelease={event => move(event, true)}
    onTouchEnd={event => { if (!event.touches.length) move(event, true); }}
    onResponderTerminate={cancel} onTouchCancel={cancel} onResponderTerminationRequest={() => false}>
    <View class="bg-muted-foreground/40 rounded-full" style={{ width: 46, height: 5 }} />
  </View>;
}

export function NativeModelVariants(props: { entry: PickerModel; selected?: string; disabled: boolean; id: string; full?: boolean; onSelect: (variant: string) => void; onMore?: () => void }) {
  return <View class={props.full ? 'gap-1.5' : 'flex-row flex-wrap gap-2 px-3 pb-3'}><Each of={modelPickerVariantOptions(props.entry, props.full)}>{variant => <Button testID={`${props.id}-${variant() || 'default'}`} class={(props.full ? 'min-h-11 px-3 py-2 rounded-xl flex-row items-center justify-between ' : 'min-h-9 px-3 rounded-full items-center justify-center ') + 'border border-border/40 active:bg-accent disabled:opacity-40 ' + ((props.selected || '') === variant() ? 'bg-accent/15' : '')} selected={(props.selected || '') === variant()} disabled={props.disabled} onPress={() => props.onSelect(variant())}><Text class="text-sm text-foreground">{variantLabel(variant(), t('chat.modelControls.default'))}</Text><If when={props.full && (props.selected || '') === variant()}><Icon name="check" size={16} /></If></Button>}</Each><If when={!props.full && modelVariants(props.entry).length > 7}><Button testID={`${props.id}-more`} class="min-h-9 px-3 rounded-full border border-border/40 items-center justify-center" disabled={props.disabled} accessibilityLabel={t('chat.modelControls.moreThinkingModes')} onPress={() => props.onMore?.()}><Text class="text-sm text-muted-foreground">{t('inlineComment.actions.showMore')}</Text></Button></If></View>;
}

export function NativeModelVariantHeader(props: { entry: PickerModel; onBack: () => void; onClose: () => void }) {
  return <View class="min-h-11 flex-row items-center px-2 gap-2"><Button testID="model-variant-back" class="min-h-11 min-w-11 items-center justify-center" accessibilityLabel={t('header.actions.backAria')} onPress={props.onBack}><Icon name="arrow-left" size={18} /></Button><NativeModelLogo providerID={props.entry.providerID} modelID={props.entry.modelID} size={16} /><Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{modelLabel(props.entry)}</Text><Button testID="model-picker-close" class="min-h-11 min-w-11 items-center justify-center" accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.onClose}><Icon name="close" size={18} /></Button></View>;
}
