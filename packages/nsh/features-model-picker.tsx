import { cleanup, computed, List, locale, platform, safeArea, signal, Scroll, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { NativeSheetSearch } from './sheet-search';
import { Icon } from './Icon';
import { NativeModelLogo } from './chat-identity';
import { NativeProviderLogo } from './provider-logo';
import { NativeSheet } from './native-sheet';
import { createModelPickerSheet, NativeModelPickerEmpty, NativeModelPickerHandle, NativeModelVariants, NativeModelVariantHeader } from './model-picker-presentation';
import { contextLabel, modelCapabilities, modelKey, modelLabel, modelMatches, modelRefs, modelVariants, pickerLists, pickerModels, rankedPickerGroups, resolvedVariant, sameModel, variantLabel, type ModelRef, type PickerModel } from './chat-models-helpers';
import { language, t } from './i18n';
import { text, type Row } from './model';
import { createFeaturePicker } from './features-picker-core';
import { nativeDensity } from './appearance';
import { SettingsValue, settingsCanvasStyle, settingsPalette, settingsType } from './settings-controls';

type Props = {
  providers: Row[]; selected: ModelRef; disabled: boolean; loading: boolean; error: string; partial: boolean;
  current: () => boolean; request: (path: string, method?: string, body?: unknown) => Promise<unknown>;
  reload: () => void; onChange: (value: ModelRef) => void;
  botSettings?: boolean;
};

export function FeaturesModelPicker(props: Props) {
  const open = signal(false), mounted = signal(false), ready = signal(false), revision = signal(0);
  const close = () => open.set(false), sheet = createModelPickerSheet(close, platform.os === 'android');
  let alive = true, presentation = 0, actionPresentation = 0;
  cleanup(() => { alive = false; });
  // The editor supplies its captured Host/generation fence. Presentation state
  // must not retire an admitted preference operation when its Sheet closes.
  const ownerCurrent = props.current;
  const current = () => alive && ownerCurrent();
  const picker = createFeaturePicker({ current, changed: () => revision.set(revision() + 1), select: props.onChange, close: () => { if (presentation === actionPresentation) close(); }, request: props.request });
  const canAct = () => open() && ready() && !props.disabled && current() && !picker.busy();
  const choose = async (value: ModelRef) => { if (!canAct() || picker.pending() || !picker.loaded()) return; actionPresentation = presentation; await picker.choose(value); };
  const retry = async () => { if (!canAct()) return; actionPresentation = presentation; await picker.retry(); };
  const clear = () => { if (!canAct() || picker.pending()) return; actionPresentation = presentation; picker.clear(); };
  const show = () => {
    if (!current() || props.disabled) return;
    presentation++; mounted.set(true); ready.set(false); sheet.reset(); open.set(true);
    props.reload(); void picker.load();
  };
  return <View>
    <Button testID="features-model-picker" class="flex-row items-center active:bg-accent focus:bg-accent disabled:opacity-40"
      style={nativeDensity().settings.control} disabled={props.disabled} accessibilityLabel={t('chat.modelControls.selectModel')} onPress={show}>
      <NativeModelLogo providerID={props.selected.providerID} modelID={props.selected.modelID} size={16} />
      <Text class="flex-1 min-w-0 text-foreground" style={settingsType('label')}>{props.selected.modelID ? `${props.selected.providerID}/${props.selected.modelID}` : t('settings.agents.modelSelector.notSelected')}</Text>
      <SettingsValue>{variantLabel(props.selected.variant, t('chat.modelControls.default'))}</SettingsValue>
      <Icon name="arrow-right-s" size={14} color={settingsPalette().chevron} />
    </Button>
    <NativeSheet detent={sheet.detent()} onDetentChange={sheet.onDetentChange} testID="features-model-sheet" open={open()} closeOnSwipe closeOnBackdropPress closeOnEscape detents={[.72, .98]} popupStyle={{ ...settingsCanvasStyle(), height: sheet.native ? undefined : sheet.height() }} onOpen={() => ready.set(true)} onOpenChange={event => open.set(event.open)} onClose={() => { ready.set(false); if (!open()) mounted.set(false); }}>
      <If when={mounted()}><PickerContent {...props} picker={picker} revision={revision} choose={choose} retry={retry} clear={clear} current={() => open() && ready() && current()} close={close} sheet={sheet} /></If>
    </NativeSheet>
  </View>;
}

function PickerContent(props: Props & { close: () => void; picker: ReturnType<typeof createFeaturePicker>; revision: () => number; choose: (value: ModelRef) => Promise<void>; retry: () => Promise<void>; clear: () => void; sheet: ReturnType<typeof createModelPickerSheet> }) {
  const search = signal(''), effort = signal(''), expanded = signal<string[]>([props.selected.providerID]), target = signal<PickerModel | null>(null);
  let alive = true;
  cleanup(() => { alive = false; });
  const picker = props.picker;
  const read = () => { props.revision(); return picker; };
  const entries = computed(() => pickerModels(props.providers, read().preferences()));
  const lists = computed(() => pickerLists(entries(), read().preferences(), props.selected));
  const groups = computed(() => rankedPickerGroups(entries(), search(), read().preferences(), props.selected).map(group => ({ providerID: group.providerID, provider: group.provider, models: group.entries })));
  // Providers and models share one list: an expanded provider or a broad search mounts only the rows near the viewport.
  const rows = computed(() => groups().flatMap(group => {
    const open = !!search() || expanded().includes(group.providerID), models = open ? group.models : [];
    return [
      { key: `provider:${group.providerID}`, group, entry: undefined, last: !models.length },
      ...models.map((entry, index) => ({ key: modelKey(entry), group, entry, last: index === models.length - 1 })),
    ];
  }));
  const blocked = () => !alive || !props.current() || props.disabled || props.loading || read().busy() || read().pending() || !read().loaded();
  const resolve = (entry: PickerModel, remembered = false) => resolvedVariant(entry, props.selected, read().preferences(), remembered);
  const choose = (entry: PickerModel, variant?: string) => { if (!blocked()) void props.choose({ providerID: entry.providerID, modelID: entry.modelID, variant: variant ?? '' }); };
  const favorite = (entry: PickerModel) => modelRefs(read().preferences().favoriteModels).some(ref => sameModel(ref, entry));
  const row = (entry: () => PickerModel, section: string) => {
    const key = () => `${section}:${modelKey(entry())}`, selectedVariant = () => resolve(entry(), section !== 'all' && !sameModel(entry(), props.selected));
    const pressed = signal(false);
    const pressFeedback = { onPressDown: () => pressed.set(true), onPressUp: () => pressed.set(false) };
    return <View>
      <View class="mx-1 px-1 rounded-lg flex-row gap-1 items-center hover:bg-accent" classList={{ 'bg-accent': pressed() }}>
        <Button testID={`features-model-${section}-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="flex-1 min-h-14 py-2" disabled={blocked()} onPress={() => choose(entry(), selectedVariant())}>
          <View class="gap-1"><If when={section !== 'all'}><Text class="text-xs text-muted-foreground">{text(entry().provider.name) || entry().providerID}</Text></If><View class="flex-row gap-1.5 items-center"><NativeModelLogo modelID={entry().modelID} providerID={entry().providerID} size={14} /><Text class="text-sm text-foreground" style={{ flexShrink: 1 }}>{modelLabel(entry())}</Text><If when={sameModel(entry(), props.selected)}><Icon name="check" size={16} /></If></View>
            <View class="flex-row items-center gap-1.5"><Text class="text-xs text-muted-foreground">{contextLabel(entry().model, language() === 'system' ? locale() : language())}</Text><Each of={modelCapabilities(entry().model)}>{capability => <View accessibilityLabel={t(`chat.modelControls.${capability().label}`)}><Icon name={capability().icon} size={12} /></View>}</Each></View>
          </View>
        </Button>
        <If when={modelVariants(entry()).length > 0}><Button testID={`features-effort-${section}-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="min-h-11 px-1 flex-row gap-1 items-center" disabled={blocked()} accessibilityLabel={t(effort() === key() ? 'chat.modelControls.hideThinkingModes' : 'chat.modelControls.showThinkingModes')} onPress={() => effort.set(effort() === key() ? '' : key())}><Text class="text-xs text-muted-foreground">{variantLabel(selectedVariant(), t('chat.modelControls.default'))}</Text><Icon name={effort() === key() ? 'arrow-down-s' : 'arrow-right-s'} size={12} /></Button></If>
        <Button testID={`features-favorite-${section}-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="min-h-11 min-w-9 items-center justify-center" disabled={blocked()} accessibilityLabel={t(favorite(entry()) ? 'chat.modelControls.removeFromFavorites' : 'chat.modelControls.addToFavorites')} onPress={() => { if (blocked()) return; void picker.favorite({ providerID: entry().providerID, modelID: entry().modelID, variant: sameModel(entry(), props.selected) ? props.selected.variant ?? '' : selectedVariant() ?? '' }); }}><Icon name={favorite(entry()) ? 'star-fill' : 'star'} size={16} /></Button>
      </View>
      <If when={effort() === key()}><NativeModelVariants entry={entry()} selected={selectedVariant()} disabled={blocked()} id={`features-variant-${section}-${entry().providerID}-${entry().modelID}`} onSelect={value => choose(entry(), value)} onMore={() => target.set({ ...entry(), variant: selectedVariant() })} /></If>
    </View>;
  };
  const retryAction = () => { if (!alive || !props.current() || props.disabled || read().busy()) return; if (props.error) props.reload(); void props.retry(); };
  const hasError = () => !!(props.error || read().error());
  const blockingError = () => !target() && !props.loading && hasError() && rows().length === 0;
  const blockingEmpty = () => !target() && !props.loading && !hasError() && read().loaded() && groups().length === 0;
  const searchEmpty = () => blockingEmpty() && search().trim().length > 0;
  const canRetry = () => !props.botSettings || read().pending();
  return <View class="flex-1 gap-2" style={props.sheet.native ? { paddingTop: 8 } : undefined}><NativeModelPickerHandle sheet={props.sheet} />
    <If when={target()}><NativeModelVariantHeader entry={target()!} onBack={() => target.set(null)} onClose={props.close} /></If>
    <If when={!target()}><View class="px-3 gap-2 flex-row items-center"><View class="flex-1"><If when={!blockingError() && !(blockingEmpty() && !searchEmpty())}><NativeSheetSearch testID="features-model-search" value={search()} placeholder={t('chat.modelControls.searchProvidersOrModels')} accessibilityLabel={t('chat.modelControls.searchProvidersOrModels')} onChange={event => { search.set(event.value); effort.set(''); }} clearTestID="features-model-search-clear" onClear={() => { search.set(''); effort.set(''); }} /></If></View><Button testID="features-model-close" class="min-h-11 min-w-11 items-center justify-center" accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.close}><Icon name="close" size={18} /></Button></View></If>
    <If when={hasError() && !blockingError()}>
      <View class="mx-3 flex-row items-center gap-2 rounded-xl bg-secondary/70 px-3 py-2">
        <Icon name="alert" size={15} />
        <Text class={props.botSettings ? 'flex-1 text-sm text-muted-foreground' : 'flex-1 text-sm text-destructive'}>{props.botSettings ? t('common.unavailable') : props.error || read().error()}</Text>
        <If when={canRetry()}><Button testID="features-model-retry" class="min-h-8 px-3 rounded-full bg-card border border-border/50 items-center justify-center active:bg-accent disabled:opacity-40" disabled={read().busy()} onPress={retryAction}><Text class="text-xs font-medium text-foreground">{t(props.botSettings ? 'chat.questionDelegate.refreshStatus' : 'chat.questionDelegate.retry')}</Text></Button></If>
      </View>
    </If>
    <If when={props.partial}><Text class="px-3 text-muted-foreground">{t('chat.modelControls.partialCatalog')}</Text></If>
    <Scroll class="flex-1" contentClass={blockingError() || blockingEmpty() ? 'grow justify-center px-2 pb-6' : 'px-2 pb-6 gap-2'} contentStyle={{ ...nativeDensity().pages.modelPicker, paddingBottom: nativeDensity().pages.modelPicker.paddingBottom + safeArea().bottom + props.sheet.clippedBottom() }}>
      <If when={target()}><NativeModelVariants entry={target()!} selected={sameModel(target()!, props.selected) ? props.selected.variant : target()!.variant} full disabled={blocked()} id="features-variant-option" onSelect={value => choose(target()!, value)} /></If>
      <If when={blockingError()}>
        <NativeModelPickerEmpty kind="unavailable" alert message={props.botSettings ? t('chat.modelControls.loadFailed') : props.error || read().error()}
          actionLabel={canRetry() ? t(props.botSettings ? 'chat.questionDelegate.refreshStatus' : 'chat.questionDelegate.retry') : undefined}
          actionIcon="refresh" actionTestID="features-model-retry" actionDisabled={read().busy()} onAction={canRetry() ? retryAction : undefined} />
      </If>
      <If when={blockingEmpty()}>
        <NativeModelPickerEmpty kind={searchEmpty() ? 'search' : 'empty'}
          message={t(searchEmpty() ? 'chat.modelControls.noProvidersOrModelsFound' : 'chat.modelControls.emptyCatalog')}
          actionLabel={t(searchEmpty() ? 'chat.modelControls.clearSearch' : 'chat.questionDelegate.retry')}
          actionIcon={searchEmpty() ? 'close' : 'refresh'}
          actionTestID={searchEmpty() ? 'features-model-clear-search' : 'features-model-retry'}
          actionDisabled={!searchEmpty() && read().busy()}
          onAction={() => { if (searchEmpty()) { search.set(''); effort.set(''); } else retryAction(); }} />
      </If>
      <If when={!target() && !blockingError() && !blockingEmpty()}><Button testID="features-model-default" class="min-h-11 px-3" disabled={blocked()} onPress={() => { if (!blocked()) props.clear(); }}><Text class="text-muted-foreground">{t('settings.agents.modelSelector.notSelected')}</Text></Button>
        <Each of={(['favorites', 'recents'] as const)}>{section => <If when={lists()[section()].filter(entry => modelMatches(entry, search())).length > 0}><View class="bg-card rounded-xl"><Text class="px-3 py-2 text-xs text-muted-foreground">{t(section() === 'favorites' ? 'chat.modelControls.favorites' : 'chat.modelControls.recent')}</Text><Each of={lists()[section()].filter(entry => modelMatches(entry, search()))}>{entry => row(entry, section())}</Each></View></If>}</Each>
        <If when={rows().length > 0}><Each of={[search().trim()]}>{() => <List viewport="parent" each={rows()} keyExtractor={item => item.key} estimatedItemSize={56}>
          {(item, index) => <View style={{ paddingTop: !item().entry && index() > 0 ? 8 : 0 }}><View class="bg-card" classList={{ 'rounded-t-xl': !item().entry, 'rounded-b-xl': item().last }}><If when={item().entry} else={<Button testID={`features-provider-${item().group.providerID}`} class="min-h-11 px-3 flex-row items-center gap-2" accessibilityLabel={t(expanded().includes(item().group.providerID) ? 'chat.modelControls.collapseProvider' : 'chat.modelControls.expandProvider')} onPress={() => { if (!search().trim()) expanded.set(expanded().includes(item().group.providerID) ? expanded().filter(value => value !== item().group.providerID) : [...expanded(), item().group.providerID]); }}><NativeProviderLogo providerID={item().group.providerID} /><Text class="flex-1 text-foreground">{text(item().group.provider.name) || item().group.providerID}</Text><If when={props.selected.providerID === item().group.providerID}><Text class="text-xs text-muted-foreground">{t('chat.modelControls.current')}</Text></If><Icon name={search() || expanded().includes(item().group.providerID) ? 'arrow-down-s' : 'arrow-right-s'} size={14} /></Button>}>{() => row(() => item().entry!, 'all')}</If></View></View>}
        </List>}</Each></If>
      </If>
    </Scroll>
  </View>;
}
