import { computed, List, locale, platform, safeArea, Scroll, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { NativeSheetSearch } from './sheet-search';
import { Icon } from './Icon';
import { NativeModelLogo } from './chat-identity';
import { NativeProviderLogo } from './provider-logo';
import { NativeSheet } from './native-sheet';
import { NativeToast } from './error-notice';
import { createModelPickerSheet, NativeModelPickerEmpty, NativeModelPickerHandle, NativeModelVariants, NativeModelVariantHeader } from './model-picker-presentation';
import { contextLabel, createPickerPreferenceIndex, isFavoriteModel, modelCapabilities, modelKey, modelLabel, modelMatches, modelVariants, pickerLists, pickerModels, rankedPickerGroups, resolvedVariant, sameModel, variantLabel, type ModelRef, type PickerModel } from './chat-models-helpers';
import { language, t } from './i18n';
import { text, type Row } from './model';
import { createFeaturePicker } from './features-picker-core';
import { createActive, createKeySet, createStore } from './kit';
import { nativeDensity } from './appearance';
import { SettingsValue, settingsCanvasStyle, settingsPalette, settingsType } from './settings-controls';

type Props = {
  providers: Row[]; selected: ModelRef; disabled: boolean; loading: boolean; error: string; partial: boolean;
  current: () => boolean; request: (path: string, method?: string, body?: unknown) => Promise<unknown>;
  reload: () => void; onChange: (value: ModelRef) => void; botSettings?: boolean;
};

export function FeaturesModelPicker(props: Props) {
  const [st, setSt] = createStore({ open: false, mounted: false, ready: false, revision: 0 });
  const close = () => setSt('open', false), sheet = createModelPickerSheet(close, platform.os === 'android'), alive = createActive(undefined, false);
  let presentation = 0, actionPresentation = 0;
  // The editor supplies its captured Host/generation fence. Presentation state
  // must not retire an admitted preference operation when its Sheet closes.
  const ownerCurrent = props.current, current = () => alive() && ownerCurrent();
  const picker = createFeaturePicker({ current, changed: () => setSt('revision', r => r + 1), select: props.onChange, close: () => { if (presentation === actionPresentation) close(); }, request: props.request });
  const canAct = () => st.open() && st.ready() && !props.disabled && current() && !picker.busy();
  const act = <T,>(guard: boolean, fn: () => T) => { if (!canAct() || !guard) return; actionPresentation = presentation; return fn(); };
  const show = () => { if (!current() || props.disabled) return; presentation++; sheet.reset(); setSt({ mounted: true, ready: false, open: true }); props.reload(); void picker.load(); };
  return <View>
    <Button testID="features-model-picker" class="flex-row items-center active:bg-accent focus:bg-accent disabled:opacity-40" style={nativeDensity().settings.control} disabled={props.disabled} accessibilityLabel={t('chat.modelControls.selectModel')} onPress={show}>
      <NativeModelLogo providerID={props.selected.providerID} modelID={props.selected.modelID} size={16} />
      <Text class="flex-1 min-w-0 text-foreground" style={settingsType('label')}>{props.selected.modelID ? `${props.selected.providerID}/${props.selected.modelID}` : t('settings.agents.modelSelector.notSelected')}</Text>
      <SettingsValue>{variantLabel(props.selected.variant, t('chat.modelControls.default'))}</SettingsValue>
      <Icon name="arrow-right-s" size={14} color={settingsPalette().chevron} />
    </Button>
    <NativeSheet detent={sheet.detent()} onDetentChange={sheet.onDetentChange} testID="features-model-sheet" open={st.open()} closeOnSwipe closeOnBackdropPress closeOnEscape detents={[.72, .98]} popupStyle={{ ...settingsCanvasStyle(), height: sheet.native ? undefined : sheet.height() }} onOpen={() => setSt('ready', true)} onOpenChange={e => setSt('open', e.open)} onClose={() => setSt({ ready: false, ...(st.open() ? {} : { mounted: false }) })}>
      <If when={st.mounted()}><PickerContent {...props} picker={picker} revision={st.revision} choose={async v => { await act(!picker.pending() && picker.loaded(), () => picker.choose(v)); }} retry={async () => { await act(true, () => picker.retry()); }} clear={() => { act(!picker.pending(), () => picker.clear()); }} current={() => st.open() && st.ready() && current()} close={close} sheet={sheet} /></If>
    </NativeSheet>
  </View>;
}

function PickerContent(props: Props & { close: () => void; picker: ReturnType<typeof createFeaturePicker>; revision: () => number; choose: (value: ModelRef) => Promise<void>; retry: () => Promise<void>; clear: () => void; sheet: ReturnType<typeof createModelPickerSheet> }) {
  const [ui, setUi] = createStore({ search: '', effort: '', target: null as PickerModel | null });
  const expanded = createKeySet<string>(props.selected.providerID ? [props.selected.providerID] : []), alive = createActive(undefined, false), target = ui.target;
  const read = () => { props.revision(); return props.picker; };
  const entries = computed(() => pickerModels(props.providers, read().preferences()));
  const lists = computed(() => pickerLists(entries(), read().preferences(), props.selected));
  const groups = computed(() => rankedPickerGroups(entries(), ui.search(), read().preferences(), props.selected).map(g => ({ providerID: g.providerID, provider: g.provider, models: g.entries })));
  // Providers and models share one list: an expanded provider or a broad search mounts only the rows near the viewport.
  const rows = computed(() => groups().flatMap(group => {
    const models = !!ui.search() || expanded.has(group.providerID) ? group.models : [];
    return [{ key: `provider:${group.providerID}`, group, entry: undefined, last: !models.length }, ...models.map((entry, index) => ({ key: modelKey(entry), group, entry, last: index === models.length - 1 }))];
  }));
  const preferenceIndex = computed(() => createPickerPreferenceIndex(read().preferences()));
  const blocked = () => !alive() || !props.current() || props.disabled || props.loading || read().busy() || read().pending() || !read().loaded();
  const resolve = (entry: PickerModel, remembered = false) => resolvedVariant(entry, props.selected, read().preferences(), remembered, undefined, preferenceIndex());
  const choose = (entry: PickerModel, variant?: string) => { if (!blocked()) void props.choose({ providerID: entry.providerID, modelID: entry.modelID, variant: variant ?? '' }); };
  const favorite = (entry: PickerModel) => isFavoriteModel(entry, preferenceIndex());
  const row = (entry: () => PickerModel, section: string) => {
    const key = () => `${section}:${modelKey(entry())}`, selectedVariant = () => resolve(entry(), section !== 'all' && !sameModel(entry(), props.selected));
    const pressed = signal(false), pressFeedback = { onPressDown: () => pressed.set(true), onPressUp: () => pressed.set(false) };
    return <View>
      <View class="mx-1 px-1 rounded-lg flex-row gap-1 items-center hover:bg-accent" classList={{ 'bg-accent': pressed() }}>
        <Button testID={`features-model-${section}-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="flex-1 min-h-14 py-2" disabled={blocked()} onPress={() => choose(entry(), selectedVariant())}>
          <View class="gap-1"><If when={section !== 'all'}><Text class="text-xs text-muted-foreground">{text(entry().provider.name) || entry().providerID}</Text></If><View class="flex-row gap-1.5 items-center"><NativeModelLogo modelID={entry().modelID} providerID={entry().providerID} size={14} /><Text class="text-sm text-foreground" style={{ flexShrink: 1 }}>{modelLabel(entry())}</Text><If when={sameModel(entry(), props.selected)}><Icon name="check" size={16} /></If></View>
            <View class="flex-row items-center gap-1.5"><Text class="text-xs text-muted-foreground">{contextLabel(entry().model, language() === 'system' ? locale() : language())}</Text><Each of={modelCapabilities(entry().model)}>{cap => <View accessibilityLabel={t(`chat.modelControls.${cap().label}`)}><Icon name={cap().icon} size={12} /></View>}</Each></View>
          </View>
        </Button>
        <If when={modelVariants(entry()).length > 0}><Button testID={`features-effort-${section}-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="min-h-11 px-1 flex-row gap-1 items-center" disabled={blocked()} accessibilityLabel={t(ui.effort() === key() ? 'chat.modelControls.hideThinkingModes' : 'chat.modelControls.showThinkingModes')} onPress={() => setUi('effort', ui.effort() === key() ? '' : key())}><Text class="text-xs text-muted-foreground">{variantLabel(selectedVariant(), t('chat.modelControls.default'))}</Text><Icon name={ui.effort() === key() ? 'arrow-down-s' : 'arrow-right-s'} size={12} /></Button></If>
        <Button testID={`features-favorite-${section}-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="min-h-11 min-w-9 items-center justify-center" disabled={blocked()} accessibilityLabel={t(favorite(entry()) ? 'chat.modelControls.removeFromFavorites' : 'chat.modelControls.addToFavorites')} onPress={() => { if (!blocked()) void props.picker.favorite({ providerID: entry().providerID, modelID: entry().modelID, variant: sameModel(entry(), props.selected) ? props.selected.variant ?? '' : selectedVariant() ?? '' }); }}><Icon name={favorite(entry()) ? 'star-fill' : 'star'} size={16} /></Button>
      </View>
      <If when={ui.effort() === key()}><NativeModelVariants entry={entry()} selected={selectedVariant()} disabled={blocked()} id={`features-variant-${section}-${entry().providerID}-${entry().modelID}`} onSelect={v => choose(entry(), v)} onMore={() => setUi('target', { ...entry(), variant: selectedVariant() })} /></If>
    </View>;
  };
  const retryAction = () => { if (!alive() || !props.current() || props.disabled || read().busy()) return; if (props.error) props.reload(); void props.retry(); };
  const hasError = () => !!(props.error || read().error()), blockingError = () => !target() && !props.loading && hasError() && rows().length === 0;
  const blockingEmpty = () => !target() && !props.loading && !hasError() && read().loaded() && groups().length === 0;
  const searchEmpty = () => blockingEmpty() && ui.search().trim().length > 0, canRetry = () => !props.botSettings || read().pending();
  const errTitle = () => props.botSettings ? t('chat.modelControls.loadFailed') : props.error || read().error() || t('chat.modelControls.loadFailed');
  const retryLabel = () => t(props.botSettings ? 'chat.questionDelegate.refreshStatus' : 'chat.questionDelegate.retry');
  return <View class="flex-1 gap-2" style={props.sheet.native ? { paddingTop: 8 } : undefined}><NativeModelPickerHandle sheet={props.sheet} />
    <If when={target()}><NativeModelVariantHeader entry={target()!} onBack={() => setUi('target', null)} onClose={props.close} /></If>
    <If when={!target()}><View class="px-3 gap-2 flex-row items-center"><View class="flex-1"><If when={!blockingError() && !(blockingEmpty() && !searchEmpty())}><NativeSheetSearch testID="features-model-search" value={ui.search()} placeholder={t('chat.modelControls.searchProvidersOrModels')} accessibilityLabel={t('chat.modelControls.searchProvidersOrModels')} onChange={e => setUi({ search: e.value, effort: '' })} clearTestID="features-model-search-clear" onClear={() => setUi({ search: '', effort: '' })} /></If></View><Button testID="features-model-close" class="min-h-11 min-w-11 items-center justify-center" accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.close}><Icon name="close" size={18} /></Button></View></If>
    <NativeToast testID="features-model-error" active={props.current()} message={hasError() && !blockingError() ? { kind: 'error', title: errTitle(), action: canRetry() && !read().busy() ? { label: retryLabel(), onPress: retryAction } : undefined } : null} />
    <If when={props.partial}><Text class="px-3 text-muted-foreground">{t('chat.modelControls.partialCatalog')}</Text></If>
    <Scroll class="flex-1" contentClass={blockingError() || blockingEmpty() ? 'grow justify-center px-2 pb-6' : 'px-2 pb-6 gap-2'} contentStyle={{ ...nativeDensity().pages.modelPicker, paddingBottom: nativeDensity().pages.modelPicker.paddingBottom + safeArea().bottom + props.sheet.clippedBottom() }}>
      <If when={target()}><NativeModelVariants entry={target()!} selected={sameModel(target()!, props.selected) ? props.selected.variant : target()!.variant} full disabled={blocked()} id="features-variant-option" onSelect={v => choose(target()!, v)} /></If>
      <If when={blockingError()}><NativeModelPickerEmpty kind="unavailable" alert message={errTitle()} actionLabel={canRetry() ? retryLabel() : undefined} actionIcon="refresh" actionTestID="features-model-retry" actionDisabled={read().busy()} onAction={canRetry() ? retryAction : undefined} /></If>
      <If when={blockingEmpty()}><NativeModelPickerEmpty kind={searchEmpty() ? 'search' : 'empty'} message={t(searchEmpty() ? 'chat.modelControls.noProvidersOrModelsFound' : 'chat.modelControls.emptyCatalog')} actionLabel={t(searchEmpty() ? 'chat.modelControls.clearSearch' : 'chat.questionDelegate.retry')} actionIcon={searchEmpty() ? 'close' : 'refresh'} actionTestID={searchEmpty() ? 'features-model-clear-search' : 'features-model-retry'} actionDisabled={!searchEmpty() && read().busy()} onAction={() => { if (searchEmpty()) setUi({ search: '', effort: '' }); else retryAction(); }} /></If>
      <If when={!target() && !blockingError() && !blockingEmpty()}><Button testID="features-model-default" class="min-h-11 px-3" disabled={blocked()} onPress={() => { if (!blocked()) props.clear(); }}><Text class="text-muted-foreground">{t('settings.agents.modelSelector.notSelected')}</Text></Button>
        <Each of={(['favorites', 'recents'] as const)}>{section => <If when={lists()[section()].filter(e => modelMatches(e, ui.search())).length > 0}><View class="bg-card rounded-xl"><Text class="px-3 py-2 text-xs text-muted-foreground">{t(section() === 'favorites' ? 'chat.modelControls.favorites' : 'chat.modelControls.recent')}</Text><Each of={lists()[section()].filter(e => modelMatches(e, ui.search()))}>{entry => row(entry, section())}</Each></View></If>}</Each>
        <If when={rows().length > 0}><Each of={[ui.search().trim()]}>{() => <List viewport="parent" each={rows()} keyExtractor={item => item.key} estimatedItemSize={56}>
          {(item, index) => <View style={{ paddingTop: !item().entry && index() > 0 ? 8 : 0 }}><View class="bg-card" classList={{ 'rounded-t-xl': !item().entry, 'rounded-b-xl': item().last }}><If when={item().entry} else={<Button testID={`features-provider-${item().group.providerID}`} class="min-h-11 px-3 flex-row items-center gap-2" accessibilityLabel={t(expanded.has(item().group.providerID) ? 'chat.modelControls.collapseProvider' : 'chat.modelControls.expandProvider')} onPress={() => { if (!ui.search().trim()) expanded.toggle(item().group.providerID); }}><NativeProviderLogo providerID={item().group.providerID} /><Text class="flex-1 text-foreground">{text(item().group.provider.name) || item().group.providerID}</Text><If when={props.selected.providerID === item().group.providerID}><Text class="text-xs text-muted-foreground">{t('chat.modelControls.current')}</Text></If><Icon name={ui.search() || expanded.has(item().group.providerID) ? 'arrow-down-s' : 'arrow-right-s'} size={14} /></Button>}>{() => row(() => item().entry!, 'all')}</If></View></View>}
        </List>}</Each></If>
      </If>
    </Scroll>
  </View>;
}
