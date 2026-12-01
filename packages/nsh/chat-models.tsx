import { cleanup, computed, effect, locale, platform, safeArea, signal, Scroll, Text, token, untracked, View, type ScrollEvent, type ScrollRef, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { NavPage } from './navigation-page';
import { chatPressFeedback } from './chat-haptics';
import { NativeSheetSearch } from './sheet-search';
import { createNewSessionCatalog } from './new-session-selection';
import { language, t } from './i18n';
import { app, captureHostRequest, epoch } from './state';
import { assistantPath, query, sessionPath } from './runtime';
import { list, record, text, unwrap, type ChatTarget, type Row } from './model';
import { Icon } from './Icon';
import { NativeAgentAvatar, NativeModelLogo, nativeAgentAccent } from './chat-identity';
import { NativeProviderLogo } from './provider-logo';
import { NativeModelPickerHandle, NativeModelVariants, NativeModelVariantHeader, type ModelPickerSheet } from './model-picker-presentation';
import { openModelVariantMemory, rememberedModelVariant } from './model-variant-memory';
import { variantLabel as formatPickerVariantLabel } from './chat-models-helpers';
import { contextLabel, modelCapabilities, modelKey, modelLabel, modelRefs, modelVariants, pickerLists, pickerModels, rankPickerSearchEntries, rankedPickerGroups, resolvedVariant, sameModel, type ModelRef, type PickerModel } from './chat-models-helpers';
import { NativeNewSessionInputAX } from './new-session-native-owners';
import type { NativeNewSessionOwner } from './new-session';
import { agentDraftSelection, draftAgentLabel } from './new-session-ui-helpers';

const rowClass = 'min-h-11 px-2 py-2 flex-row items-center gap-2 active:bg-accent disabled:opacity-40';
const searchPageSize = 40;

type ModelPickerSource = { target: ChatTarget; draft?: never; sessionSelection?: {
  value: () => Row; ready: () => boolean; loading: () => boolean; reload: () => Promise<boolean>; choose: (ref: ModelRef) => void; catalogScope?: string;
} } | { target?: never; sessionSelection?: never; draft: Pick<NativeNewSessionOwner, 'directory' | 'current' | 'selection' | 'select'> & { status: () => ReturnType<NativeNewSessionOwner['status']> }; active: () => boolean };

/** The picker renders the same controls for a draft, a session, and an assistant. */
export function ChatModels(props: ModelPickerSource & { onDone: () => void; initialTab?: 'model' | 'agent'; embedded?: boolean; sheet?: ModelPickerSheet }) {
  const request = captureHostRequest();
  const generation = epoch(), tab = props.initialTab ?? 'model';
  const draft = props.draft, target = props.target;
  const directory = draft?.directory ?? target!.directory;
  let alive = true, attempt = 0;
  let retryOperation: (() => Promise<void>) | undefined;
  cleanup(() => { alive = false; attempt++; });
  const current = () => alive && epoch() === generation && (!props.draft || props.active() && props.draft.current());
  const sessionSelection = props.sessionSelection;
  const catalog = createNewSessionCatalog(directory, current, request, sessionSelection?.catalogScope ?? (app.runtimeScope() ? JSON.stringify(app.runtimeScope()) : undefined));
  cleanup(catalog.dispose);
  const { providers, agents, preferences, preferencesReady, partial } = catalog;
  const localSelection = signal<Row>({}), localSelectionReady = signal(false);
  const selection = draft?.selection ?? sessionSelection?.value ?? localSelection;
  const selectionReady = draft ? () => draft.status() === 'ready' : sessionSelection?.ready ?? localSelectionReady;
  const search = signal(''), expandedModel = signal('');
  const readingSelection = signal(false), pending = signal(false), error = signal('');
  const loading = () => catalog.busy() || (draft ? draft.status() === 'loading' : sessionSelection?.loading() ?? readingSelection());
  const loadError = () => error() || (!loading() && !selectionReady() ? t('common.unavailable') : '');
  const variantTarget = signal<PickerModel | null>(null), memory = signal<Row>({});
  const variantMemory = openModelVariantMemory(target?.kind === 'session' && app.runtimeScope() ? { hostID: app.runtimeScope()!.hostID, directory, sessionID: target.id } : null);
  const selectedModel = (): ModelRef => {
    const value = record(selection());
    const model = target?.kind === 'assistant' ? { providerID: value.providerID, id: value.modelID, variant: value.variant } : record(value.model);
    return { providerID: text(model.providerID), modelID: text(model.id), ...(text(model.variant) ? { variant: text(model.variant) } : {}) };
  };
  async function load(preserveError = false) {
    const serial = ++attempt;
    if (!current()) return;
    readingSelection.set(!selectionReady()); if (!preserveError) error.set('');
    const applySelection = async () => {
      if (!target) return;
      if (sessionSelection) {
        if (!selectionReady() && !sessionSelection.loading()) await sessionSelection.reload();
        return;
      }
      const value = target.kind === 'session'
        ? await request(`/api/session/${encodeURIComponent(target.id)}?${query(directory)}`)
        : await request('/api/yuri/assistants/snapshot');
      if (!current() || serial !== attempt) return;
      const result = target.kind === 'session' ? record(unwrap(value)) : list(record(value).assistants).find(bot => bot.id === target.id);
      if (!result || result.id !== target.id) throw new Error(t('assistants.state.invalidConfiguration'));
      localSelection.set(result); localSelectionReady.set(true); readingSelection.set(false);
    };
    const results = await Promise.allSettled([
      catalog.load(tab),
      applySelection(),
      tab === 'model' ? variantMemory.read().then(value => { if (current() && serial === attempt) memory.set(record(value)); }) : Promise.resolve(),
    ]);
    if (!current() || serial !== attempt) return;
    const failures: string[] = [];
    for (const result of results) {
      if (result.status === 'rejected') { failures.push(String(result.reason instanceof Error ? result.reason.message : result.reason)); continue; }
    }
    if (catalog.error()) failures.push(catalog.error());
    if (failures.length) error.set([preserveError ? error() : '', ...failures].filter(Boolean).join('\n'));
    readingSelection.set(false);
  }
  const entries = computed(() => tab === 'model' && preferencesReady() ? pickerModels(providers(), preferences()) : []);
  const lists = computed(() => pickerLists(entries(), preferences(), selectedModel()));
  const groups = computed(() => rankedPickerGroups(entries(), '', preferences(), selectedModel()));
  const hasQuery = computed(() => search().trim().length > 0);
  const results = computed(() => hasQuery() ? rankPickerSearchEntries(entries(), search().trim(), preferences(), selectedModel()) : []);
  const searchLimit = signal(searchPageSize);
  const activeProvider = signal<string | null>(null);
  const sectionTops = new Map<string, number>();
  const sectionRefs = new Map<string, ViewRef>();
  const railRefs = new Map<string | null, ViewRef>();
  let modelScroll: ScrollRef | null = null;
  let railPin: { offset?: number } | undefined;
  const setActiveProvider = (providerID: string | null) => {
    if (activeProvider() === providerID) return;
    activeProvider.set(providerID);
    railRefs.get(providerID)?.reveal({ vertical: 'nearest', animated: false });
  };
  const jumpToProvider = (providerID: string | null) => {
    if (hasQuery() || (providerID !== null && !sectionRefs.has(providerID))) return;
    railPin = {};
    setActiveProvider(providerID);
    if (providerID === null) modelScroll?.scrollTo({ y: 0, animated: false });
    else sectionRefs.get(providerID)?.reveal({ animated: false });
  };
  const updateSearch = (value: string) => {
    if (value === search()) return;
    search.set(value);
    expandedModel.set('');
    searchLimit.set(searchPageSize);
    railPin = undefined;
    setActiveProvider(null);
    modelScroll?.scrollTo({ y: 0, animated: false });
  };
  const onModelScroll = ({ offset, size, contentSize }: ScrollEvent) => {
    if (tab !== 'model' || variantTarget()) return;
    if (hasQuery()) {
      if (searchLimit() < results().length && contentSize.height - offset.y - size.height < 160) searchLimit.set(searchLimit() + searchPageSize);
      return;
    }
    if (railPin) {
      railPin.offset ??= offset.y;
      if (Math.abs(offset.y - railPin.offset) < 2) return;
      railPin = undefined;
    }
    let providerID: string | null = null;
    if (offset.y > 1) {
      for (const group of groups()) {
        const top = sectionTops.get(group.providerID);
        if (top === undefined || top > offset.y + 8) break;
        providerID = group.providerID;
      }
    }
    setActiveProvider(providerID);
  };
  const filteredAgents = computed(() => tab === 'agent' ? agents().filter(agent => `${text(agent.name)} ${text(agent.displayName)} ${text(agent.description)}`.toLocaleLowerCase().includes(search().trim().toLocaleLowerCase())) : []);
  const favorite = (entry: ModelRef) => modelRefs(preferences().favoriteModels).some(ref => sameModel(ref, entry));
  const resolveVariant = (entry: PickerModel, clickRemembered = false) => resolvedVariant(entry, selectedModel(), preferences(), clickRemembered, draft ? text(preferences().defaultVariant) : rememberedModelVariant(memory(), text(selection().agent), entry));
  const displayVariant = (entry: PickerModel, showProvider = false) => resolveVariant(entry, showProvider && !sameModel(entry, selectedModel()));
  const persistPreference = catalog.persistPreference;
  async function toggleFavorite(entry: PickerModel) {
    if (!current() || pending() || loading() || !preferencesReady() || retryOperation) return;
    pending.set(true); error.set(''); retryOperation = undefined;
    const remembered = modelRefs(preferences().favoriteModels).find(ref => sameModel(ref, entry))?.variant ?? modelRefs(preferences().recentModels).find(ref => sameModel(ref, entry))?.variant;
    const variant = sameModel(entry, selectedModel()) ? selectedModel().variant : remembered;
    const ref = { providerID: entry.providerID, modelID: entry.modelID, ...(variant ? { variant } : {}) };
    try { await persistPreference('favorite', ref); }
    catch (cause) { if (current()) { error.set(cause instanceof Error ? cause.message : String(cause)); await load(true); } }
    finally { if (current()) pending.set(false); }
  }
  async function save(body: { model?: { providerID: string; id: string; variant?: string }; agent?: string }) {
    if (!current() || pending() || loading() || !selectionReady() || retryOperation) return;
    pending.set(true); error.set(''); retryOperation = undefined;
    try {
      if (draft) {
        if (body.agent && record(agents().find(row => row.name === body.agent)?.model).modelID && !catalog.providersReady()) {
          await catalog.load('model');
          if (!current()) return;
          if (catalog.error()) throw new Error(t('common.unavailable'));
        }
        const previous = draft.selection();
        await draft.select(body.agent ? agentDraftSelection(previous, body.agent, agents(), providers(), true) : { ...previous, ...body });
      } else if (target?.kind === 'session') {
        await request(`${sessionPath(target.id, body.model ? 'model' : 'agent')}?${query(directory)}`, 'POST', body);
      } else if (target) {
        const value = record(selection());
        const bot = typeof value.revision === 'number' ? value : app.bots().find(item => item.id === target.id);
        if (!bot || typeof bot.revision !== 'number') throw new Error(t('assistants.composer.selectionSaveFailed'));
        await request(assistantPath(target.id, '').replace(/\/$/, ''), 'PATCH', {
          expectedRevision: bot.revision,
          ...(body.model ? { providerID: body.model.providerID, modelID: body.model.id, variant: text(body.model.variant) } : { agent: body.agent }),
        });
      }
      if (!current()) return;
      if (body.model) {
        const ref: ModelRef = { providerID: text(body.model.providerID), modelID: text(body.model.id), ...(text(body.model.variant) ? { variant: text(body.model.variant) } : {}) };
        // The model is already saved. A failed recent-list write retries only that write.
        const agent = text(selection().agent);
        retryOperation = async () => {
          if (!draft) {
            const saved = await variantMemory.save(agent, ref, current);
            if (!current()) return;
            memory.set(saved);
          }
          await persistPreference('recent', ref);
          if (current()) props.onDone();
        };
        await retryOperation(); retryOperation = undefined;
      } else props.onDone();
    } catch (cause) {
      if (current()) { error.set(cause instanceof Error ? cause.message : String(cause)); await load(true); }
    } finally { if (current()) pending.set(false); }
  }
  async function retry() {
    if (!current() || pending() || loading()) return;
    if (!retryOperation) { await load(); return; }
    pending.set(true); error.set('');
    try { await retryOperation(); retryOperation = undefined; }
    catch (cause) { if (current()) error.set(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (current()) pending.set(false); }
  }
  const selectModel = (entry: PickerModel, variant?: string) => {
    if (!current() || pending() || loading() || !selectionReady() || !preferencesReady() || retryOperation) return;
    chatPressFeedback();
    if (sessionSelection) sessionSelection.choose({ providerID: entry.providerID, modelID: entry.modelID, variant });
    else void save({ model: { providerID: entry.providerID, id: entry.modelID, ...(variant ? { variant } : {}) } });
  };
  const variantLabel = (variant?: string) => formatPickerVariantLabel(variant, t('chat.modelControls.default'));
  const contextText = (entry: PickerModel) => contextLabel(entry.model, language() === 'system' ? locale() : language());
  const renderModel = (entry: PickerModel, section?: 'favorite' | 'recent' | 'search') => {
    const showProvider = section !== undefined;
    const key = `${section ?? 'provider'}:${modelKey(entry)}`;
    const expanded = () => expandedModel() === key;
    const pressed = signal(false);
    const pressFeedback = { onPressDown: () => pressed.set(true), onPressUp: () => pressed.set(false) };
    return <View>
      <View class="mx-1 px-1 rounded-lg flex-row items-center gap-1 hover:bg-accent" classList={{ 'bg-accent': pressed() }}>
        <Button testID={`model-${entry.providerID}-${entry.modelID}`} {...pressFeedback} class="flex-1 flex-row items-center disabled:opacity-40" style={{ minHeight: showProvider ? 66 : 54, paddingVertical: 6 }} disabled={pending() || loading() || !selectionReady() || !!retryOperation} onPress={() => selectModel(entry, resolveVariant(entry, showProvider))}>
          <View class="flex-1 gap-0.5">
            <If when={showProvider}><Text class="text-muted-foreground" style={{ fontSize: 10, lineHeight: 10, opacity: 0.6, numberOfLines: 1 }}>{text(entry.provider.name) || entry.providerID}</Text></If>
            <View class="flex-row items-center gap-1.5"><NativeModelLogo modelID={entry.modelID} providerID={entry.providerID} size={14} /><Text class="text-foreground" style={{ fontSize: 14, lineHeight: 21, fontWeight: '500', flexShrink: 1, numberOfLines: 1 }}>{modelLabel(entry)}</Text><If when={sameModel(entry, selectedModel())}><Icon name="check" size={16} /></If></View>
            <View class="flex-row items-center gap-1.5">
              <If when={contextText(entry)}><Text class="text-muted-foreground" style={{ fontSize: 13, lineHeight: 19.5 }}>{contextText(entry)}</Text></If>
              <If when={contextText(entry) && modelCapabilities(entry.model).length > 0}><View class="bg-border/50" style={{ width: 1, height: 12 }} /></If>
              <View class="flex-row items-center gap-1 pl-0.5"><Each of={modelCapabilities(entry.model)}>{capability => <View class="items-center justify-center" style={{ width: 16, height: 16, opacity: 0.6 }} accessibilityLabel={t(`chat.modelControls.${capability().label}`)}><Icon name={capability().icon} size={12} /></View>}</Each></View>
            </View>
          </View>
        </Button>
        <If when={modelVariants(entry).length > 0}><Button testID={`model-variant-${entry.providerID}-${entry.modelID}`} {...pressFeedback} class="min-h-11 px-1 flex-row items-center gap-1" accessibilityLabel={t(expanded() ? 'chat.modelControls.hideThinkingModes' : 'chat.modelControls.showThinkingModes')} disabled={pending()} onPress={() => expandedModel.set(expanded() ? '' : key)}><Text class="text-muted-foreground" style={{ fontSize: 13, lineHeight: 19.5, fontWeight: '500' }}>{variantLabel(displayVariant(entry, showProvider))}</Text><Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={14} /></Button></If>
        <Button testID={`model-favorite-${entry.providerID}-${entry.modelID}`} {...pressFeedback} class="min-h-11 min-w-9 items-center justify-center" accessibilityLabel={t(favorite(entry) ? 'chat.modelControls.removeFromFavorites' : 'chat.modelControls.addToFavorites')} disabled={pending() || loading() || !preferencesReady()} onPress={() => { void toggleFavorite(entry); }}><Icon name={favorite(entry) ? 'star-fill' : 'star'} size={16} opacity={favorite(entry) ? undefined : 0.6} /></Button>
      </View>
      <If when={expanded() && modelVariants(entry).length > 0}><NativeModelVariants entry={entry} selected={displayVariant(entry, showProvider)} disabled={pending() || loading() || !selectionReady() || !!retryOperation} id={`model-effort-${entry.providerID}-${entry.modelID}`} onSelect={variant => selectModel(entry, variant)} onMore={() => variantTarget.set({ ...entry, variant: displayVariant(entry, showProvider) })} /></If>
    </View>;
  };
  if (draft) {
    let wasActive = false;
    effect(() => {
      const active = current();
      if (active === wasActive) return;
      wasActive = active;
      if (active) untracked(() => { void load(); });
    });
  }
  else void load();
  const modelInset = tab === 'model' ? 'px-4' : 'px-2';
  const usesSystemGrabber = props.embedded && platform.os === 'ios';
  const scrollBottomPadding = () => 24 + (props.embedded ? safeArea().bottom : 0) + (props.sheet?.clippedBottom() ?? 0);
  const nativeSheet = props.sheet?.native ? props.sheet : undefined;
  cleanup(() => { nativeSheet?.setResultsScrolling(false); nativeSheet?.setProvidersScrolling(false); });
  const hasRail = () => tab === 'model' && !variantTarget();
  const railButton = (providerID: string | null, label: string) => {
    const selected = () => !hasQuery() && activeProvider() === providerID;
    return <Button testID={providerID === null ? 'model-rail-all' : `model-provider-${providerID}`}
      ref={node => { if (node) railRefs.set(providerID, node); else railRefs.delete(providerID); }}
      class={selected() ? 'h-11 w-11 items-center justify-center rounded-xl bg-secondary' : 'h-11 w-11 items-center justify-center rounded-xl active:bg-accent'}
      accessibilityLabel={label} selected={selected()} disabled={hasQuery()} onPress={() => jumpToProvider(providerID)}>
      {providerID === null ? <Icon name="list-unordered" size={16} /> : <NativeProviderLogo providerID={providerID} size={16} />}
    </Button>;
  };
  const content = <View class={tab === 'model' ? 'flex-1 gap-3' : 'flex-1 gap-2'} style={props.sheet?.native ? { paddingTop: tab === 'model' ? 12 : 8 } : undefined}>
    <If when={props.embedded}><NativeModelPickerHandle sheet={props.sheet} /></If>
    <If when={variantTarget()}><NativeModelVariantHeader entry={variantTarget()!} onBack={() => variantTarget.set(null)} onClose={props.onDone} /></If>
    <If when={!variantTarget() || loadError() || loading()}><View class={`${modelInset} gap-2${usesSystemGrabber && !variantTarget() ? ' pt-3' : ''}`}>
      <If when={!variantTarget()}><NativeSheetSearch compact testID={draft ? 'new-session-selection-search' : tab === 'model' ? 'model-search' : 'model-agent-search'}
        value={search()} readonly={!!draft && !current()} onChange={event => { if (current()) updateSearch(event.value); }}
        placeholder={t(tab === 'model' ? 'chat.modelControls.searchProvidersOrModels' : 'chat.modelControls.searchAgents')}
        accessibilityLabel={t(tab === 'model' ? 'chat.modelControls.searchProvidersOrModels' : 'chat.modelControls.searchAgents')}
        registration={draft ? <NativeNewSessionInputAX field="selection" label={t(tab === 'model' ? 'chat.modelControls.searchProvidersOrModels' : 'chat.modelControls.searchAgents')} /> : undefined}
        clearTestID="model-search-clear" onClear={() => { if (current()) updateSearch(''); }} /></If>
      <If when={loadError()}><Text class="text-sm text-destructive">{loadError()}</Text><Button testID="model-picker-retry" class={rowClass + ' bg-secondary rounded-xl'} disabled={loading() || pending()} onPress={() => { void retry(); }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If>
      <If when={loading()}><View class="flex-row items-center gap-1.5"><View class="animate-spin"><Icon name="loader-4" size={16} color={token('muted-foreground')} /></View><Text class="text-sm text-muted-foreground">{t('common.loading')}</Text></View></If>
      <If when={partial() && tab === 'model'}><Text class="text-sm text-muted-foreground">{t('chat.modelControls.partialCatalog')}</Text></If>
    </View></If>
    <View class={`flex-1 flex-row gap-1 ${modelInset}`}>
    <If when={hasRail()}><Scroll class="w-11 shrink-0" contentClass="gap-1" contentStyle={{ paddingBottom: scrollBottomPadding() }} scrollbar={false} accessibilityLabel={t('chat.modelControls.provider')} style={{ opacity: hasQuery() ? 0.4 : 1 }}
      ref={nativeSheet ? node => { if (!node) nativeSheet.setProvidersScrolling(false); } : undefined}
      onScrollDragStart={nativeSheet ? () => nativeSheet.setProvidersScrolling(true) : undefined} onScrollEnd={nativeSheet ? () => nativeSheet.setProvidersScrolling(false) : undefined}>
      {railButton(null, t('chat.modelControls.modeValue.all'))}
      <Each of={groups()}>{group => railButton(group().providerID, text(group().provider.name) || group().providerID)}</Each>
    </Scroll></If>
    <Scroll testID="model-results" ref={node => { modelScroll = node; }} class="flex-1" contentClass="gap-2" contentStyle={{ paddingBottom: scrollBottomPadding() }} keyboardShouldPersistTaps="handled" onScroll={tab === 'model' ? onModelScroll : undefined}
      onScrollDragStart={tab === 'model' || nativeSheet ? () => { railPin = undefined; nativeSheet?.setResultsScrolling(true); } : undefined}
      onScrollEnd={nativeSheet ? () => nativeSheet.setResultsScrolling(false) : undefined}>
      <If when={variantTarget()}><NativeModelVariants entry={variantTarget()!} selected={sameModel(variantTarget()!, selectedModel()) ? resolveVariant(variantTarget()!) : variantTarget()!.variant} disabled={pending() || loading() || !selectionReady() || !!retryOperation} id="model-variant-option" full onSelect={variant => selectModel(variantTarget()!, variant)} /></If>
      <If when={hasRail()}>
        <If when={hasQuery()} else={<If when={groups().length > 0}><View class="bg-card rounded-2xl overflow-hidden">
          <If when={lists().favorites.length > 0}><View testID="model-favorites"><Text class="px-3 py-2 text-xs font-semibold text-muted-foreground">{t('chat.modelControls.favorites')}</Text><Each of={lists().favorites}>{entry => renderModel(entry(), 'favorite')}</Each></View></If>
          <If when={lists().recents.length > 0}><View testID="model-recents"><Text class="px-3 py-2 text-xs font-semibold text-muted-foreground">{t('chat.modelControls.recent')}</Text><Each of={lists().recents}>{entry => renderModel(entry(), 'recent')}</Each></View></If>
          <Each of={groups()}>{group => {
            const providerID = group().providerID;
            return <View testID={`model-provider-group-${providerID}`}
              ref={node => { if (node) sectionRefs.set(providerID, node); else { sectionRefs.delete(providerID); sectionTops.delete(providerID); } }}
              onLayout={event => { sectionTops.set(providerID, event.bounds.origin.y); }}>
              <Text class="px-3 py-2 text-xs font-semibold text-muted-foreground">{text(group().provider.name) || providerID}</Text>
              <Each of={group().entries}>{entry => renderModel(entry())}</Each>
            </View>;
          }}</Each>
        </View></If>}>
          <If when={results().length > 0}><View class="bg-card rounded-2xl overflow-hidden"><Each of={results().slice(0, searchLimit())}>{entry => renderModel(entry(), 'search')}</Each></View></If>
        </If>
        <If when={!loading() && preferencesReady() && (hasQuery() ? results().length === 0 : groups().length === 0)}><Text class="p-4 text-sm text-muted-foreground">{t('chat.modelControls.noProvidersOrModelsFound')}</Text></If>
      </If>
      <If when={tab === 'agent'}><Each of={filteredAgents()}>{agent => {
        const name = text(agent().name), id = draft ? name : text(agent().id) || name;
        const selected = () => selection().agent === id;
        return <Button testID={`model-agent-${id}`} class={'p-3 flex-row items-start gap-2 rounded-xl border ' + (selected() ? 'bg-card border-primary' : 'border-border/40')}
          selected={selected()} disabled={pending() || loading() || !selectionReady()} onPress={() => { void save({ agent: id }); }}>
          <NativeAgentAvatar name={name} size={18} /><View class="flex-1 gap-1.5"><Text style={{ color: nativeAgentAccent(name), fontSize: 14, lineHeight: 18, fontWeight: '600' }}>{draftAgentLabel(agent())}</Text><Text class="text-muted-foreground" style={{ fontSize: 13, lineHeight: 19 }}>{text(agent().description)}</Text></View>
          <If when={selected()}><Icon name="check" size={16} /></If>
        </Button>;
      }}</Each><If when={!loading() && filteredAgents().length === 0}><Text class="p-4 text-sm text-muted-foreground">{t('commandPalette.empty.noResults')}</Text></If></If>
    </Scroll>
    </View>
  </View>;
  return props.embedded ? <View class="flex-1 bg-background" role="group" accessible={false} accessibilityLabel={t(tab === 'model' ? 'chat.modelControls.selectModel' : 'chat.modelControls.selectAgent')}>{content}</View> : <NavPage title={t(tab === 'model' ? 'chat.modelControls.selectModel' : 'chat.modelControls.selectAgent')} class="flex-1 bg-background">{content}</NavPage>;
}
