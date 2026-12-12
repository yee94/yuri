import { Image, platform, safeArea, signal, Text, View, windowSize, type GestureResponderEvent, type JSX } from 'nsh';
import { token } from './appearance-colors';
import { Button, type SheetProps } from 'nsh/base';
import { modelLabel, modelPickerVariantOptions, modelVariants, pickerSheetHeight, variantLabel, type PickerModel } from './chat-models-helpers';
import { t } from './i18n';
import { Icon } from './Icon';
import { NativeModelLogo } from './chat-identity';
import { releaseHeightVelocity, resolveHeightSnap, sampleHeight, type HeightSample } from '../ui/src/components/ui/heightSnapPhysics';

export function createModelPickerSheet(onClose: () => void, native = false) {
  const expanded = signal(false), dragging = signal<number | null>(null), footer = signal<{ render: () => JSX.Element } | null>(null);
  const collapsed = () => pickerSheetHeight(windowSize().height, safeArea()), maximum = () => pickerSheetHeight(windowSize().height, safeArea(), true);
  const height = () => dragging() ?? (expanded() ? maximum() : collapsed()), lower = .72, upper = .98;
  let start = 0; const samples: HeightSample[] = [];
  return {
    native, height, footer,
    // Pass these as separate attributes. A spread call result is read once, so the Sheet would keep the first detent and spring back to it.
    detent: (): SheetProps['detent'] => native ? { fraction: expanded() ? upper : lower } : undefined,
    onDetentChange: (({ detent }) => { if (native && typeof detent === 'object' && 'fraction' in detent) expanded.set(detent.fraction > (lower + upper) / 2); }) as NonNullable<SheetProps['onDetentChange']>,
    // Android ScrollBox applies unclipped bottom scroll padding (`clipToPadding=false`) when
    // settled inside a lower-detent sheet, so dragging and opening never expose a blank bottom band.
    clippedBottom: () => 0,
    reset() { expanded.set(false); dragging.set(null); },
    start(time = Date.now()) { start = height(); samples.length = 0; sampleHeight(samples, start, time); },
    move(dy: number, end = false, time = Date.now()) {
      const next = Math.max(0, Math.min(maximum(), start - dy));
      sampleHeight(samples, next, time);
      if (!end) { dragging.set(next); return; }
      dragging.set(null);
      const velocity = releaseHeightVelocity(samples, time);
      if (next <= collapsed() - 64 || (velocity < -0.55 && start <= collapsed() + 1 && next < collapsed() - 8)) { onClose(); return; }
      expanded.set(resolveHeightSnap([{ id: false, height: collapsed() }, { id: true, height: maximum() }], expanded(), next, velocity, -dy));
    },
    cancel() { dragging.set(null); },
  };
}
export type ModelPickerSheet = ReturnType<typeof createModelPickerSheet>;

/** Only the fallback grabber claims resize gestures; list scrolling stays with Sheet/Scroll. */
export function NativeModelPickerHandle(props: { sheet?: ModelPickerSheet }) {
  if (platform.desktop || platform.os === 'ios' || props.sheet?.native) return null;
  let drag: { finger: number; origin: number } | undefined;
  const cancel = () => { drag = undefined; props.sheet?.cancel(); };
  const move = (e: GestureResponderEvent, released: boolean) => {
    if (!drag || drag.finger !== e.identifier) return;
    if (e.touches.length > 1) { cancel(); return; }
    const dist = e.pageY - drag.origin;
    if (released) drag = undefined;
    props.sheet?.move(dist, released, e.timestamp);
  };
  return <View testID="model-picker-resize" accessibilityLabel={t('contextPanel.actions.resizePanel')} class="items-center justify-center" style={{ height: 26 }}
    onStartShouldSetResponder={e => !!props.sheet && e.touches.length === 1}
    onResponderGrant={e => { drag = { finger: e.identifier, origin: e.pageY }; props.sheet?.start(e.timestamp); return true; }}
    onResponderMove={e => move(e, false)} onResponderRelease={e => move(e, true)}
    onTouchEnd={e => { if (!e.touches.length) move(e, true); }} onResponderTerminate={cancel} onTouchCancel={cancel} onResponderTerminationRequest={() => false}>
    <View class="rounded-full" style={{ backgroundColor: `color-mix(in srgb, ${token('muted-foreground')} 40%, transparent)`, width: 46, height: 5 }} />
  </View>;
}

export function NativeModelVariants(props: { entry: PickerModel; selected?: string; disabled: boolean; id: string; full?: boolean; onSelect: (variant: string) => void; onMore?: () => void }) {
  const desktop = platform.desktop;
  return <View class={props.full ? (desktop ? 'gap-1 p-1' : 'gap-1.5') : (desktop ? 'flex-row flex-wrap gap-1.5 px-2.5 pb-2 pt-1' : 'flex-row flex-wrap gap-2 px-3 pb-3')}><Each of={modelPickerVariantOptions(props.entry, props.full)}>{variant => <Button testID={`${props.id}-${variant() || 'default'}`} class={(props.full ? (desktop ? 'h-8 px-2.5 rounded-md flex-row items-center justify-between ' : 'min-h-11 px-3 py-2 rounded-xl flex-row items-center justify-between ') : (desktop ? 'h-6 px-2 rounded-md items-center justify-center ' : 'min-h-9 px-3 rounded-full items-center justify-center ')) + 'border disabled:opacity-40'} style={{ borderColor: `color-mix(in srgb, ${token('border')} 50%, transparent)`, backgroundColor: (props.selected || '') === variant() ? token('accent') : 'transparent' }} hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }} selected={(props.selected || '') === variant()} disabled={props.disabled} onPress={() => props.onSelect(variant())}><Text class={desktop ? 'text-xs' : 'text-sm'} style={{ color: token('foreground') }}>{variantLabel(variant(), t('chat.modelControls.default'))}</Text><If when={props.full && (props.selected || '') === variant()}><Icon name="check" size={desktop ? 13 : 16} /></If></Button>}</Each><If when={!props.full && modelVariants(props.entry).length > 7}><Button testID={`${props.id}-more`} hoverStyle={{ backgroundColor: token('accent') }} class={desktop ? 'h-6 px-2 rounded-md border items-center justify-center' : 'min-h-9 px-3 rounded-full border items-center justify-center'} style={{ borderColor: desktop ? `color-mix(in srgb, ${token('border')} 50%, transparent)` : `color-mix(in srgb, ${token('border')} 40%, transparent)` }} disabled={props.disabled} accessibilityLabel={t('chat.modelControls.moreThinkingModes')} onPress={() => props.onMore?.()}><Text class={desktop ? 'text-xs' : 'text-sm'} style={{ color: token('muted-foreground') }}>{t('inlineComment.actions.showMore')}</Text></Button></If></View>;
}

export function NativeModelVariantHeader(props: { entry: PickerModel; onBack: () => void; onClose: () => void }) {
  const desktop = platform.desktop;
  return <View class={desktop ? 'h-9 flex-row items-center px-1.5 gap-1.5 border-b' : 'min-h-11 flex-row items-center px-2 gap-2'} style={{ borderColor: token('border') }}><Button testID="model-variant-back" hoverStyle={{ backgroundColor: token('accent') }} class={desktop ? 'h-7 w-7 rounded-md items-center justify-center' : 'min-h-11 min-w-11 items-center justify-center'} accessibilityLabel={t('header.actions.backAria')} onPress={props.onBack}><Icon name="arrow-left" size={desktop ? 14 : 18} /></Button><NativeModelLogo providerID={props.entry.providerID} modelID={props.entry.modelID} size={desktop ? 14 : 16} /><Text class={desktop ? 'flex-1 text-xs font-medium' : 'flex-1 text-sm'} style={{ color: token('foreground'), numberOfLines: 1 }}>{modelLabel(props.entry)}</Text><Button testID="model-picker-close" hoverStyle={{ backgroundColor: token('accent') }} class={desktop ? 'h-7 w-7 rounded-md items-center justify-center' : 'min-h-11 min-w-11 items-center justify-center'} accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.onClose}><Icon name="close" size={desktop ? 14 : 18} /></Button></View>;
}

export type ModelPickerEmptyKind = 'unavailable' | 'empty' | 'search' | 'connecting';
export function modelPickerEmptyArtwork(kind: ModelPickerEmptyKind) {
  const fg = token('muted-foreground'), muted = token('muted'), card = token('card'), border = token('border'), destructive = token('destructive'), primary = token('primary');
  const body = kind === 'connecting'
    ? `<circle cx="120" cy="96" r="64" fill="${muted}" opacity="0.82"/><circle cx="120" cy="96" r="76" stroke="${fg}" stroke-opacity="0.1" stroke-width="1.5" stroke-dasharray="4 6"/><rect x="26" y="64" width="66" height="58" rx="12" fill="${card}" stroke="${border}" stroke-width="2"/><rect x="34" y="72" width="50" height="42" rx="7" stroke="${fg}" stroke-opacity="0.22" stroke-width="1.5" stroke-dasharray="3 4"/><rect x="42" y="85" width="32" height="5.5" rx="2.75" fill="${fg}" opacity="0.2"/><rect x="42" y="96" width="22" height="5.5" rx="2.75" fill="${fg}" opacity="0.13"/><rect x="148" y="58" width="66" height="30" rx="10" fill="${card}" stroke="${border}" stroke-width="2"/><circle cx="161" cy="73" r="3.5" fill="${primary}" opacity="0.5"/><rect x="171" y="70" width="30" height="5.5" rx="2.75" fill="${fg}" opacity="0.22"/><rect x="148" y="96" width="66" height="30" rx="10" fill="${card}" stroke="${border}" stroke-width="2"/><circle cx="161" cy="111" r="3.5" fill="${fg}" opacity="0.24"/><rect x="171" y="108" width="24" height="5.5" rx="2.75" fill="${fg}" opacity="0.16"/><path d="M94 93Q120 77 146 93" stroke="${fg}" stroke-opacity="0.32" stroke-width="2" stroke-dasharray="4 5" stroke-linecap="round"/><circle cx="108" cy="87" r="3" fill="${primary}" opacity="0.4"/><circle cx="120" cy="85" r="3.5" fill="${primary}" opacity="0.72"/><circle cx="132" cy="87" r="3" fill="${primary}" opacity="0.4"/><path d="M120 34v8m-4-4h8" stroke="${fg}" stroke-opacity="0.28" stroke-width="2" stroke-linecap="round"/>`
    : kind === 'unavailable'
    ? `<rect x="28" y="24" width="184" height="132" rx="18" fill="${muted}"/><rect x="44" y="40" width="152" height="100" rx="12" stroke="${fg}" stroke-opacity="0.28" stroke-width="2" stroke-dasharray="5 6"/><circle cx="68" cy="70" r="8" fill="${fg}" opacity="0.16"/><rect x="86" y="65" width="74" height="10" rx="5" fill="${fg}" opacity="0.18"/><circle cx="68" cy="106" r="8" fill="${fg}" opacity="0.12"/><rect x="86" y="101" width="52" height="10" rx="5" fill="${fg}" opacity="0.14"/><circle cx="182" cy="138" r="24" fill="${card}" stroke="${border}" stroke-width="2"/><path d="M182 126v14m0 7v1" stroke="${destructive}" stroke-width="3" stroke-linecap="round"/>`
    : kind === 'search'
      ? `<circle cx="120" cy="96" r="64" fill="${muted}" opacity="0.85"/><rect x="52" y="54" width="108" height="82" rx="14" fill="${card}" stroke="${border}" stroke-width="2" opacity="0.85"/><rect x="68" y="74" width="52" height="8" rx="4" fill="${fg}" opacity="0.16"/><rect x="68" y="92" width="38" height="8" rx="4" fill="${fg}" opacity="0.12"/><rect x="68" y="110" width="44" height="8" rx="4" fill="${fg}" opacity="0.1"/><circle cx="144" cy="104" r="28" fill="${card}" stroke="${fg}" stroke-opacity="0.55" stroke-width="2.5"/><path d="M164 124 182 142" stroke="${fg}" stroke-opacity="0.55" stroke-width="4" stroke-linecap="round"/><path d="M136 96 152 112M152 96 136 112" stroke="${fg}" stroke-opacity="0.42" stroke-width="2.5" stroke-linecap="round"/>`
      : `<circle cx="120" cy="96" r="64" fill="${muted}" opacity="0.85"/><rect x="66" y="44" width="112" height="72" rx="14" fill="${card}" stroke="${border}" stroke-width="2" opacity="0.65"/><rect x="56" y="64" width="128" height="78" rx="16" fill="${card}" stroke="${fg}" stroke-opacity="0.34" stroke-width="2" stroke-dasharray="6 6"/><path d="M120 87 136 95.5 120 104 104 95.5 120 87Z" stroke="${fg}" stroke-opacity="0.45" stroke-width="2" stroke-linejoin="round"/><path d="M104 104.5 120 113 136 104.5" stroke="${fg}" stroke-opacity="0.32" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M192 52v10m-5-5h10" stroke="${fg}" stroke-opacity="0.32" stroke-width="2" stroke-linecap="round"/><circle cx="48" cy="126" r="3.5" fill="${fg}" opacity="0.22"/>`;
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="240" height="192" viewBox="0 0 240 192" fill="none">${body}</svg>`);
}

export function NativeModelPickerEmpty(props: { kind: ModelPickerEmptyKind; message: string; subtitle?: string; testID?: string; alert?: boolean; actionLabel?: string; actionIcon?: 'refresh' | 'add' | 'close'; actionTestID?: string; actionDisabled?: boolean; onAction?: () => void }) {
  return <View class="flex-1 items-center justify-center px-6 py-8" style={{ minHeight: 220 }}><View class="w-full max-w-xs items-center">
    <Image testID="model-picker-empty-artwork" accessible={false} src={modelPickerEmptyArtwork(props.kind)} style={{ width: 120, height: 96 }} />
    <Text testID={props.testID} role={props.alert ? 'alert' : undefined} class="mt-4 text-center" style={{ color: token('muted-foreground'), fontSize: 14, lineHeight: 20 }}>{props.message}</Text>
    <If when={!!props.subtitle}>
      <Text class="mt-1 text-center" style={{ color: token('muted-foreground'), fontSize: 12, lineHeight: 16, opacity: 0.78 }}>{props.subtitle}</Text>
    </If>
    <If when={!!props.onAction && !!props.actionLabel}>
      <Button testID={props.actionTestID} class="relative flex-row items-center justify-center gap-2 rounded-full overflow-hidden disabled:opacity-40" activeStyle={{ backgroundColor: token('accent') }} style={{ marginTop: 20, minHeight: 40, paddingHorizontal: 20 }} disabled={props.actionDisabled} accessibilityLabel={props.actionLabel} onPress={() => { if (!props.actionDisabled) props.onAction?.(); }}>
        <View class="absolute inset-0 rounded-full" style={{ backgroundColor: token('foreground'), opacity: .14, pointerEvents: 'none' }} />
        <If when={!!props.actionIcon}><Icon name={props.actionIcon!} size={15} /></If>
        <Text class="font-medium" style={{ color: token('foreground'), fontSize: 14, lineHeight: 20 }}>{props.actionLabel}</Text>
      </Button>
    </If>
  </View></View>;
}
