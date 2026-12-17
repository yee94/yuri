import { cleanup, computed, effect, signal, untracked, windowSize, List, Text, View, type Accessor, type JSX, type ListRef } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { createMixedReferenceSearch, type MixedReferenceSearchState, type ReferenceCandidate, type ReferenceScope } from './composer-references';
import { Icon } from './Icon';
import { NativeAgentAvatar } from './chat-identity';
import type { ComposerAutocompleteListRow } from '../ui/src/lib/composer-autocomplete/types';
import { nativeAppearance } from './appearance';
import { nativeCssVarsForVariant } from './appearance-core';
import { referenceDescriptionStyle, referenceHighlightColor, referencePanelMetrics, referenceQuerySpans, referenceQuerySpanStyle, referenceRowClass, referenceRowDensity, referenceTitleStyle } from './composer-references-presentation';
import type { NativeReferenceKeyboard } from './composer-reference-keyboard-native';
import type { ReferenceKeyboardOwner } from './composer-reference-keyboard';
import { nativeAutocompleteSurface } from './composer-surface';
import { androidFloatingSurface } from './glass-surface';

export const NativeAutocompleteRowIcon = (props: { row: ComposerAutocompleteListRow }) => <View class="items-center justify-center" style={{ width: referenceRowDensity.iconWell, height: referenceRowDensity.iconWell }}><If when={props.row.agentName !== undefined} else={<Icon name={props.row.iconName} size={referenceRowDensity.icon} strokeWidth={1.5} tintColor={props.row.iconColor === 'muted-foreground' ? token('muted-foreground') : props.row.iconColor} />}><NativeAgentAvatar name={props.row.agentName} size={referenceRowDensity.iconWell} /></If></View>;
export function NativeAutocompleteRowText(props: { value: string; query: string; color?: string; description?: boolean; path?: boolean }) {
  const color = () => {
    const scheme = colorScheme(), v = nativeAppearance.current();
    return props.color ?? referenceHighlightColor(v ? nativeCssVarsForVariant(v, scheme) : undefined, v?.themeIDs[scheme], scheme === 'dark');
  };
  return <Text class={props.description ? 'text-muted-foreground' : 'flex-1 text-foreground'} style={{ ...(props.description ? referenceDescriptionStyle : referenceTitleStyle), numberOfLines: 1, textOverflow: props.path ? 'ellipsis-middle' : 'ellipsis' }}><Each of={referenceQuerySpans(props.value, props.query)}>{span => <Text style={referenceQuerySpanStyle(span().matched, color())}>{span().text}</Text>}</Each></Text>;
}
/** Shared scrollable autocomplete list with keyboard-selection auto-reveal and non-focusable press rows. */
export function NativeAutocompleteList<T extends { presentation: ComposerAutocompleteListRow }>(props: { testID: string; rows: readonly T[]; active: () => { id?: string; index: number } | undefined; maxHeight?: number; rowTestID: (row: T) => string; onSelect: (row: T) => void; children: (item: Accessor<T>) => JSX.Element }) {
  const listRef = signal<ListRef | undefined>(undefined); let visible = new Set<string>();
  effect(() => { const active = props.active(), ref = listRef(); if (active?.id && ref && !visible.has(active.id)) untracked(() => ref.scrollToIndex({ index: active.index, animated: false, viewPosition: 0.5 })); });
  return <List testID={props.testID} ref={node => listRef.set(node)} keyboardDismissMode="none" keyboardShouldPersistTaps="always" viewabilityConfig={{ itemVisibleThreshold: 1 }} onViewableItemsChange={info => { visible = new Set(info.viewableItems.filter(i => i.isViewable).map(i => i.key)); }} each={props.rows} keyExtractor={row => row.presentation.id} style={{ height: referencePanelMetrics(props.rows, windowSize().height, props.maxHeight).listHeight }}>{item => {
    const selected = computed(() => props.active()?.id === item().presentation.id);
    // NSH 0.4 Button does not forward focusable; a pressable native row must not take Input focus.
    return <View testID={props.rowTestID(item())} role="button" accessible focusable={false} accessibilityState={{ selected: selected() }} class={referenceRowClass(selected())} style={{ minHeight: referenceRowDensity.minHeight, marginHorizontal: referenceRowDensity.marginHorizontal, paddingHorizontal: referenceRowDensity.paddingHorizontal, paddingVertical: referenceRowDensity.paddingVertical }} onPress={() => props.onSelect(item())}><View class="flex-row items-center" style={{ gap: referenceRowDensity.gap }}><NativeAutocompleteRowIcon row={item().presentation} /><View class="flex-1">{props.children(item)}</View></View></View>;
  }}</List>;
}
/** Mount inside the owner's picker presence boundary. No app/catalog subscriptions. */
export function NativeReferencePicker(props: { scope: ReferenceScope; open: boolean; query?: string; currentSessionID?: string; sessionOnly?: boolean; localSessions?: (scope: ReferenceScope, currentSessionID?: string) => readonly ReferenceCandidate[]; /** Optional smaller anchor/keyboard budget. The panel otherwise follows Web's 40% viewport cap, up to 320pt. */ maxHeight?: number; keyboard?: NativeReferenceKeyboard; request: (path: string) => Promise<unknown>; onChoose?: (candidate: ReferenceCandidate) => void; onClose: () => void }) {
  const state = signal<MixedReferenceSearchState>({ rows: [], busy: false, failed: false }), retry = signal(0); let owner: ReferenceKeyboardOwner | undefined;
  const search = createMixedReferenceSearch(
    props.request,
    value => { state.set(value); if (owner) props.keyboard?.core.rows(owner, value.rows, value.busy); },
    180,
    props.sessionOnly || props.localSessions
      ? {
          ...(props.sessionOnly ? { sessionOnly: true } : {}),
          ...(props.localSessions ? { localSessions: props.localSessions } : {}),
        }
      : undefined,
  );
  // The button token `primary` is intentionally neutral. Query spans use Web's primary-base instead.
  const queryColor = computed(() => { const a = nativeAppearance.current(), v = colorScheme(); return referenceHighlightColor(a?.cssVars[v], a?.themeIDs[v], v === 'dark'); });
  cleanup(() => search.dispose());
  effect(() => { retry(); /* Read the complete scope, even when its container object keeps identity. */ const scope = { host: props.scope.host, draft: props.scope.draft, directory: props.scope.directory }; owner = { scope, query: props.query || '' }; search.update(scope, props.query || '', props.open, props.currentSessionID); });
  return <If when={props.open}><View testID="reference-picker" style={{ ...nativeAutocompleteSurface, ...androidFloatingSurface(), paddingVertical: referenceRowDensity.panelPadding }}>
    <If when={state().failed}><Button testID="reference-retry" class="min-h-8 px-3 py-1" onPress={() => retry.set(retry() + 1)}><Text class="text-xs text-muted-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If>
    <If when={!!state().rows.length}><NativeAutocompleteList testID="reference-mixed-list" rows={state().rows} active={() => props.keyboard?.state()} maxHeight={props.maxHeight} rowTestID={row => `reference-result-${row.candidate.kind}-${row.candidate.value}`} onSelect={row => { if (props.keyboard) props.keyboard.choose(row.presentation.id); else props.onChoose?.(row.candidate); }}>{item => <>
      <View class="flex-row items-baseline gap-2"><NativeAutocompleteRowText value={item().presentation.title} query={props.query || ''} color={queryColor()} path={item().candidate.kind === 'file' || item().candidate.kind === 'directory'} /><If when={!!item().presentation.trailingLabel}><Text class="text-muted-foreground" style={{ ...referenceDescriptionStyle, numberOfLines: 1 }}>{item().presentation.trailingLabel}</Text></If></View>
      <If when={!!item().presentation.subtitle}><NativeAutocompleteRowText value={item().presentation.subtitle!} query={props.query || ''} color={queryColor()} description /></If>
    </>}</NativeAutocompleteList></If>
    <If when={!state().busy && !state().rows.length}><View class="flex-row items-center justify-between px-3 py-1"><Text class="text-xs text-muted-foreground">{t('chat.commandAutocomplete.empty')}</Text><Button testID="reference-close" accessibilityLabel={t('gitView.common.close')} class="min-h-8 min-w-8 items-center justify-center" onPress={props.onClose}><Icon name="close" size={14} /></Button></View></If>
  </View></If>;
}
