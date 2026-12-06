import { cleanup, computed, effect, List, locale, platform, safeArea, signal, Scroll, Text, token, untracked, View, type ListRef, type ScrollEvent, type ScrollRef, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { NavPage } from './navigation-page';
import { NativeToast } from './error-notice';
import { chatPressFeedback } from './chat-haptics';
import { NativeSheetSearch } from './sheet-search';
import { createNewSessionCatalog } from './new-session-selection';
import { catalogHydrationRevision, stableCatalogScope } from './catalog-persistence';
import { createPageOperations } from './page-operations';
import { language, t } from './i18n';
import { app, captureHostOperation, captureHostRequest } from './state';
import { assistantPath, query, sessionPath } from './runtime';
import { list, record, text, unwrap, type ChatTarget, type Row } from './model';
import { Icon } from './Icon';
import { NativeAgentAvatar, NativeModelLogo, nativeAgentAccent } from './chat-identity';
import { NativeProviderLogo } from './provider-logo';
import { NativeModelPickerEmpty, NativeModelPickerHandle, NativeModelVariants, NativeModelVariantHeader, type ModelPickerSheet } from './model-picker-presentation';
import { openModelVariantMemory, rememberedModelVariant } from './model-variant-memory';
import { variantLabel as formatPickerVariantLabel } from './chat-models-helpers';
import { contextLabel, modelCapabilities, modelKey, modelLabel, modelRefs, modelVariants, pickerBrowseRows, pickerLists, pickerModelRows, pickerModels, rankPickerSearchEntries, rankedPickerGroups, resolvedVariant, sameModel, type ModelRef, type PickerModel, type PickerRow } from './chat-models-helpers';
import { NativeNewSessionInputAX } from './new-session-native-owners';
import type { NativeNewSessionOwner } from './new-session';
import { agentDraftSelection, draftAgentLabel } from './new-session-ui-helpers';

type ModelPickerSource = { target: ChatTarget; draft?: never; sessionSelection?: {
  value: () => Row; ready: () => boolean; loading: () => boolean; reload: () => Promise<boolean>; choose: (ref: ModelRef) => void; catalogScope?: string;
} } | { target?: never; sessionSelection?: never; draft: Pick<NativeNewSessionOwner, 'directory' | 'current' | 'selection' | 'select'> & Partial<Pick<NativeNewSessionOwner, 'remoteProject' | 'captureOperation'>> & { status: () => ReturnType<NativeNewSessionOwner['status']> }; active: () => boolean };

/** The picker renders the same controls for a draft, a session, and an assistant. */
export function ChatModels(props: ModelPickerSource & { onDone: () => void; onOpenProviders?: () => void; initialTab?: 'model' | 'agent'; embedded?: boolean; sheet?: ModelPickerSheet }) {
  const tab = props.initialTab ?? 'model';
  const compactModelPicker = platform.os === 'android' && tab === 'model';
  const modelRowLayout = compactModelPicker ? {
    minHeight: 48,
    minHeightWithProvider: 60,
    estimatedHeight: 58,
    paddingVertical: 6,
    title: { fontSize: 13, lineHeight: 19 },
    meta: { fontSize: 11.5, lineHeight: 15 },
    providerLineHeight: 14,
    logoSize: 13,
    checkSize: 15,
    capabilitySize: 11,
    capabilityBox: 14,
    dividerHeight: 10,
    chevronSize: 13,
    starSize: 15,
  } : {
    minHeight: 52,
    minHeightWithProvider: 66,
    estimatedHeight: 64,
    paddingVertical: 8,
    title: { fontSize: 14, lineHeight: 20 },
    meta: { fontSize: 12, lineHeight: 16 },
    providerLineHeight: 15,
    logoSize: 14,
    checkSize: 16,
    capabilitySize: 12,
    capabilityBox: 15,
    dividerHeight: 11,
    chevronSize: 14,
    starSize: 16,
  };
  const draft = props.draft, target = props.target;
  const remote = draft?.remoteProject?.remote ?? target?.remote;
  let alive = true, attempt = 0;
  cleanup(() => { alive = false; attempt++; });
  const operations = !draft ? createPageOperations(() => alive, remote) : undefined;
  const fallbackRequest = draft && !draft.captureOperation ? (remote ? captureHostOperation(remote).request : captureHostRequest()) : undefined;
  const request: ReturnType<typeof captureHostRequest> = (path, method, body) => {
    if (draft?.captureOperation) return draft.captureOperation().request(path, method, body);
    if (operations) return operations.capture().request(path, method, body);
    return fallbackRequest!(path, method, body);
  };
  const directory = draft?.directory ?? target!.directory;
  const current = () => alive && (draft ? props.active() && draft.current() : operations!.current());
  const sessionSelection = props.sessionSelection;
  const resolvedScope = sessionSelection?.catalogScope ?? stableCatalogScope(app.connection?.(), remote) ?? (remote ? JSON.stringify([app.runtimeScope(), remote]) : app.runtimeScope() ? JSON.stringify(app.runtimeScope()) : undefined);
  const catalog = createNewSessionCatalog(directory, current, request, resolvedScope, !!remote);
  cleanup(catalog.dispose);
  effect(() => { catalogHydrationRevision(); untracked(() => catalog.syncFromCache?.()); });
  const { providers, agents, preferences, preferencesReady, partial } = catalog;
  const localSelection = signal<Row>({}), localSelectionReady = signal(false);
  const selection = draft?.selection ?? sessionSelection?.value ?? localSelection;
  const selectionReady = draft ? () => draft.status() === 'ready' : sessionSelection?.ready ?? localSelectionReady;
  const search = signal(''), expandedModel = signal('');
  const readingSelection = signal(false), pending = signal(false), error = signal('');
  const loading = () => catalog.busy() || (draft ? draft.status() === 'loading' : sessionSelection?.loading() ?? readingSelection());
  const loadError = () => error() || (!loading() && !selectionReady() ? t(tab === 'model' ? 'chat.modelControls.loadFailed' : 'chat.modelControls.agentLoadFailed') : '');
  const variantTarget = signal<PickerModel | null>(null), memory = signal<Row>({});
  const hostID = app.connection?.()?.id ?? app.runtimeScope()?.hostID;
  const variantMemory = openModelVariantMemory(target?.kind === 'session' && hostID ? { hostID: remote ? JSON.stringify([hostID, remote.hubId, remote.hostId, remote.instanceId]) : hostID, directory, sessionID: target.id } : null);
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
    if (!current() || serial !== attempt) { if (alive && serial === attempt) readingSelection.set(false); return; }
    const failures: string[] = [];
    for (const result of results) {
      if (result.status === 'rejected') { failures.push(String(result.reason instanceof Error ? result.reason.message : result.reason)); continue; }
    }
    if (catalog.error()) failures.push(catalog.error());
    if (failures.length) error.set([preserveError ? error() : '', ...failures].filter(Boolean).join('\n'));
    readingSelection.set(false);
  }
  const hasModels = computed(() => providers().some(provider => Object.keys(record(provider.models)).length > 0));
  const entries = computed(() => tab === 'model' && (preferencesReady() || hasModels()) ? pickerModels(providers(), preferences()) : []);
  const lists = computed(() => pickerLists(entries(), preferences(), selectedModel()));
  const groups = computed(() => rankedPickerGroups(entries(), '', preferences(), selectedModel()));
  const hasQuery = computed(() => search().trim().length > 0);
  const results = computed(() => hasQuery() ? rankPickerSearchEntries(entries(), search().trim(), preferences(), selectedModel()) : []);
  const rows = computed(() => hasQuery() ? pickerModelRows('search', results())
    : pickerBrowseRows(lists(), groups(), { favorites: t('chat.modelControls.favorites'), recents: t('chat.modelControls.recent') }));
  const activeProvider = signal<string | null>(null);
  let topRow: PickerRow | undefined, scrollTop = 0;
  let modelList: ListRef | null = null;
  const railRefs = new Map<string | null, ViewRef>();
  let modelScroll: ScrollRef | null = null;
  let railPin: { offset?: number } | undefined;
  const setActiveProvider = (providerID: string | null) => {
    if (activeProvider() === providerID) return;
    activeProvider.set(providerID);
    railRefs.get(providerID)?.reveal({ vertical: 'nearest', animated: false });
  };
  const jumpToProvider = (providerID: string | null) => {
    const index = providerID === null ? 0 : rows().findIndex(row => row.section === 'provider' && row.providerID === providerID);
    if (hasQuery() || index < 0) return;
    railPin = {};
    setActiveProvider(providerID);
    if (providerID === null) modelScroll?.scrollTo({ y: 0, animated: false });
    else modelList?.scrollToIndex({ index, animated: false });
  };
  const updateSearch = (value: string) => {
    if (value === search()) return;
    search.set(value);
    expandedModel.set('');
    railPin = undefined;
    setActiveProvider(null);
    modelScroll?.scrollTo({ y: 0, animated: false });
  };
  const followTopRow = () => {
    if (variantTarget() || hasQuery() || railPin) return;
    setActiveProvider(scrollTop > 1 && topRow?.section === 'provider' ? topRow.providerID ?? null : null);
  };
  const onModelScroll = ({ offset }: ScrollEvent) => {
    scrollTop = offset.y;
    if (tab !== 'model' || variantTarget() || hasQuery()) return;
    if (railPin) {
      railPin.offset ??= offset.y;
      if (Math.abs(offset.y - railPin.offset) < 2) return;
      railPin = undefined;
    }
    followTopRow();
  };
  const filteredAgents = computed(() => tab === 'agent' ? agents().filter(agent => `${text(agent.name)} ${text(agent.displayName)} ${text(agent.description)}`.toLocaleLowerCase().includes(search().trim().toLocaleLowerCase())) : []);
  const favorite = (entry: ModelRef) => modelRefs(preferences().favoriteModels).some(ref => sameModel(ref, entry));
  const resolveVariant = (entry: PickerModel, clickRemembered = false) => resolvedVariant(entry, selectedModel(), preferences(), clickRemembered, draft ? text(preferences().defaultVariant) : rememberedModelVariant(memory(), text(selection().agent), entry));
  const displayVariant = (entry: PickerModel, showProvider = false) => resolveVariant(entry, showProvider && !sameModel(entry, selectedModel()));
  const persistPreference = catalog.persistPreference;
  async function toggleFavorite(entry: PickerModel) {
    if (!current() || pending() || loading() || !preferencesReady()) return;
    pending.set(true); error.set('');
    const remembered = modelRefs(preferences().favoriteModels).find(ref => sameModel(ref, entry))?.variant ?? modelRefs(preferences().recentModels).find(ref => sameModel(ref, entry))?.variant;
    const variant = sameModel(entry, selectedModel()) ? selectedModel().variant : remembered;
    const ref = { providerID: entry.providerID, modelID: entry.modelID, ...(variant ? { variant } : {}) };
    try { await persistPreference('favorite', ref); }
    catch (cause) { if (current()) { error.set(cause instanceof Error ? cause.message : String(cause)); await load(true); } }
    finally { if (current()) pending.set(false); }
  }
  // Recents are bookkeeping: they outlive the sheet, never hold it open and never surface an error.
  function rememberRecent(model: { providerID: string; id: string; variant?: string }) {
    const ref: ModelRef = { providerID: text(model.providerID), modelID: text(model.id), ...(text(model.variant) ? { variant: text(model.variant) } : {}) };
    const agent = text(selection().agent);
    let captured: { current: () => boolean; request: typeof request } | undefined;
    try {
      captured = draft?.captureOperation ? draft.captureOperation() : operations ? operations.capture() : captureHostOperation(remote);
    } catch {
      if (fallbackRequest) captured = { current: () => true, request: fallbackRequest };
    }
    if (!captured) return;
    const valid = captured.current, sendRecent = captured.request;
    void (async () => {
      if (!draft) memory.set(await variantMemory.save(agent, ref, valid));
      await persistPreference('recent', ref, valid, sendRecent);
    })().catch(() => {});
  }
  async function save(body: { model?: { providerID: string; id: string; variant?: string }; agent?: string }) {
    if (!current() || pending() || loading() || !selectionReady()) return;
    pending.set(true); error.set('');
    try {
      if (draft) {
        if (body.agent && record(agents().find(row => row.name === body.agent)?.model).modelID && !catalog.providersReady()) {
          await catalog.load('model');
          if (!current()) return;
          if (catalog.error()) throw new Error(t('common.unavailable'));
        }
        const previous = draft.selection();
        const selecting = draft.select(body.agent ? agentDraftSelection(previous, body.agent, agents(), providers(), true) : { ...previous, ...body });
        if (body.model) {
          // A model pick is optimistic: a rejected write leaves the previous selection in place without a notice.
          const model = body.model;
          void selecting.then(() => rememberRecent(model), () => {});
          props.onDone();
          return;
        }
        await selecting;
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
      if (body.model) rememberRecent(body.model);
      props.onDone();
    } catch (cause) {
      if (current()) { error.set(cause instanceof Error ? cause.message : String(cause)); await load(true); }
    } finally { if (current()) pending.set(false); }
  }
  async function retry() {
    if (!current() || pending() || loading()) return;
    await load();
  }
  const selectModel = (entry: PickerModel, variant?: string) => {
    if (!current() || pending() || loading() || !selectionReady() || !(preferencesReady() || hasModels())) return;
    chatPressFeedback();
    if (sessionSelection) sessionSelection.choose({ providerID: entry.providerID, modelID: entry.modelID, variant });
    else void save({ model: { providerID: entry.providerID, id: entry.modelID, ...(variant ? { variant } : {}) } });
  };
  const variantLabel = (variant?: string) => formatPickerVariantLabel(variant, t('chat.modelControls.default'));
  const contextText = (entry: PickerModel) => contextLabel(entry.model, language() === 'system' ? locale() : language());
  const renderModel = (row: () => PickerRow) => {
    const entry = () => row().entry!;
    const showProvider = () => row().section !== 'provider';
    const expanded = () => expandedModel() === row().key;
    const pressed = signal(false);
    const pressFeedback = { onPressDown: () => pressed.set(true), onPressUp: () => pressed.set(false) };
    return <View>
      <View class="mx-1 px-2 rounded-lg flex-row items-center gap-1.5 hover:bg-accent" classList={{ 'bg-accent': pressed() }}>
        <Button testID={`model-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="min-w-0 flex-1 flex-row items-center disabled:opacity-40"
          style={{ minHeight: showProvider() ? modelRowLayout.minHeightWithProvider : modelRowLayout.minHeight, paddingVertical: modelRowLayout.paddingVertical }}
          disabled={pending() || loading() || !selectionReady()} onPress={() => selectModel(entry(), resolveVariant(entry(), showProvider()))}>
          <View class="min-w-0 flex-1 gap-0.5">
            <If when={showProvider()}><Text class="text-muted-foreground" style={{ ...modelRowLayout.meta, lineHeight: modelRowLayout.providerLineHeight, opacity: 0.6, numberOfLines: 1 }}>{text(entry().provider.name) || entry().providerID}</Text></If>
            <View class="flex-row items-center gap-1.5">
              <NativeModelLogo modelID={entry().modelID} providerID={entry().providerID} size={modelRowLayout.logoSize} />
              <Text class="text-foreground" style={{ minWidth: 0, flexShrink: 1, numberOfLines: 1, ...modelRowLayout.title, fontWeight: '500' }}>{modelLabel(entry())}</Text>
              <If when={sameModel(entry(), selectedModel())}><Icon name="check" size={modelRowLayout.checkSize} /></If>
            </View>
            <View class="flex-row items-center gap-1.5">
              <If when={contextText(entry())}><Text class="text-muted-foreground" style={modelRowLayout.meta}>{contextText(entry())}</Text></If>
              <If when={contextText(entry()) && modelCapabilities(entry().model).length > 0}><View class="bg-border/50" style={{ width: 1, height: modelRowLayout.dividerHeight }} /></If>
              <View class="flex-row items-center gap-1 pl-0.5"><Each of={modelCapabilities(entry().model)}>{capability => <View class="items-center justify-center" style={{ width: modelRowLayout.capabilityBox, height: modelRowLayout.capabilityBox, opacity: 0.6 }} accessibilityLabel={t(`chat.modelControls.${capability().label}`)}><Icon name={capability().icon} size={modelRowLayout.capabilitySize} /></View>}</Each></View>
            </View>
          </View>
        </Button>
        <If when={modelVariants(entry()).length > 0}><Button testID={`model-variant-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="min-h-11 px-1 flex-row items-center gap-0.5"
          style={compactModelPicker ? { maxWidth: '32%' } : undefined} accessibilityLabel={t(expanded() ? 'chat.modelControls.hideThinkingModes' : 'chat.modelControls.showThinkingModes')}
          disabled={pending()} onPress={() => expandedModel.set(expanded() ? '' : row().key)}>
          <Text class="text-muted-foreground" style={{ minWidth: 0, flexShrink: 1, numberOfLines: 1, ...modelRowLayout.meta, fontWeight: '500' }}>{variantLabel(displayVariant(entry(), showProvider()))}</Text>
          <Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={modelRowLayout.chevronSize} />
        </Button></If>
        <Button testID={`model-favorite-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="min-h-11 min-w-9 items-center justify-center" accessibilityLabel={t(favorite(entry()) ? 'chat.modelControls.removeFromFavorites' : 'chat.modelControls.addToFavorites')} disabled={pending() || loading() || !preferencesReady()} onPress={() => { void toggleFavorite(entry()); }}><Icon name={favorite(entry()) ? 'star-fill' : 'star'} size={modelRowLayout.starSize} opacity={favorite(entry()) ? undefined : 0.6} /></Button>
      </View>
      <If when={expanded() && modelVariants(entry()).length > 0}><NativeModelVariants entry={entry()} selected={displayVariant(entry(), showProvider())} disabled={pending() || loading() || !selectionReady()} id={`model-effort-${entry().providerID}-${entry().modelID}`} onSelect={variant => selectModel(entry(), variant)} onMore={() => variantTarget.set({ ...entry(), variant: displayVariant(entry(), showProvider()) })} /></If>
    </View>;
  };
  const sectionID = (row: PickerRow) => row.section === 'favorite' ? 'model-favorites' : row.section === 'recent' ? 'model-recents' : row.section === 'provider' ? `model-provider-group-${row.providerID}` : undefined;
  let wasActive = false;
  effect(() => {
    const active = current();
    if (active === wasActive) return;
    wasActive = active;
    if (active) untracked(() => { void load(); });
  });
  const modelInset = compactModelPicker ? 'px-3' : tab === 'model' ? 'px-4' : 'px-2';
  const usesSystemGrabber = props.embedded && platform.os === 'ios';
  const scrollBottomPadding = () => 24 + (props.embedded ? safeArea().bottom : 0) + (props.sheet?.clippedBottom() ?? 0);
  const showingModels = () => tab === 'model' && !variantTarget();
  const hasCatalogItems = () => tab === 'model' ? groups().length > 0 : agents().length > 0;
  const blockingError = () => !variantTarget() && !loading() && !!loadError() && !hasCatalogItems();
  const blockingCatalogEmpty = () => !variantTarget() && !loading() && !loadError() && !hasCatalogItems() && (tab === 'model' ? preferencesReady() : (catalog.agentsReady?.() ?? true));
  const blockingEmpty = () => blockingError() || blockingCatalogEmpty();
  const searchEmpty = () => !variantTarget() && !loading() && !blockingEmpty() && hasQuery() && (tab === 'model' ? results().length === 0 : filteredAgents().length === 0);
  const inlineError = () => !!loadError() && !blockingError();
  const hasRail = () => showingModels() && groups().length > 0 && !searchEmpty();
  const railButton = (providerID: string | null, label: string) => {
    const selected = () => !hasQuery() && activeProvider() === providerID;
    return <Button testID={providerID === null ? 'model-rail-all' : `model-provider-${providerID}`}
      ref={node => { if (node) railRefs.set(providerID, node); else railRefs.delete(providerID); }}
      class={selected() ? 'h-11 w-11 items-center justify-center rounded-xl bg-secondary' : 'h-11 w-11 items-center justify-center rounded-xl active:bg-accent'}
      accessibilityLabel={label} selected={selected()} disabled={hasQuery()} onPress={() => jumpToProvider(providerID)}>
      {providerID === null ? <Icon name="list-unordered" size={16} /> : <NativeProviderLogo providerID={providerID} size={16} />}
    </Button>;
  };
  const showTopBar = () => (!variantTarget() && !blockingEmpty()) || (partial() && tab === 'model');
  const content = <View class={tab === 'model' ? 'flex-1 gap-3' : 'flex-1 gap-2'} style={props.sheet?.native ? { paddingTop: tab === 'model' ? 12 : 8 } : undefined}>
    <NativeToast testID="model-picker-error" active={current()} message={inlineError() ? { kind: 'error', title: t(tab === 'model' ? 'chat.modelControls.loadFailed' : 'chat.modelControls.agentLoadFailed'), action: loading() || pending() ? undefined : { label: t('chat.questionDelegate.retry'), onPress: () => { void retry(); } } } : null} />
    <If when={props.embedded}><NativeModelPickerHandle sheet={props.sheet} /></If>
    <If when={variantTarget()}><NativeModelVariantHeader entry={variantTarget()!} onBack={() => variantTarget.set(null)} onClose={props.onDone} /></If>
    <If when={showTopBar()}><View class={`${modelInset} gap-2${usesSystemGrabber && !variantTarget() ? ' pt-3' : ''}`}>
       <If when={!variantTarget() && !blockingEmpty()}><NativeSheetSearch compact testID={draft ? 'new-session-selection-search' : tab === 'model' ? 'model-search' : 'model-agent-search'}
        value={search()} readonly={!!draft && !current()} onChange={event => { if (current()) updateSearch(event.value); }}
        placeholder={t(tab === 'model' ? 'chat.modelControls.searchProvidersOrModels' : 'chat.modelControls.searchAgents')}
        accessibilityLabel={t(tab === 'model' ? 'chat.modelControls.searchProvidersOrModels' : 'chat.modelControls.searchAgents')}
        registration={draft ? <NativeNewSessionInputAX field="selection" label={t(tab === 'model' ? 'chat.modelControls.searchProvidersOrModels' : 'chat.modelControls.searchAgents')} /> : undefined}
        clearTestID="model-search-clear" onClear={() => { if (current()) updateSearch(''); }} /></If>
      <If when={partial() && tab === 'model'}><Text class="text-sm text-muted-foreground">{t('chat.modelControls.partialCatalog')}</Text></If>
    </View></If>
    <View class={`flex-1 flex-row gap-1 ${modelInset}`}>
    <If when={hasRail()}><Scroll class="w-11 shrink-0" contentClass="gap-1" contentStyle={{ paddingBottom: scrollBottomPadding() }} scrollbar={false} accessibilityLabel={t('chat.modelControls.provider')} style={{ opacity: hasQuery() ? 0.4 : 1 }}>
      {railButton(null, t('chat.modelControls.modeValue.all'))}
      <Each of={groups()}>{group => railButton(group().providerID, text(group().provider.name) || group().providerID)}</Each>
    </Scroll></If>
    <Scroll testID="model-results" ref={node => { modelScroll = node; }} class="flex-1" contentClass={blockingEmpty() || searchEmpty() ? 'grow justify-center' : 'gap-2'} contentStyle={{ paddingBottom: scrollBottomPadding() }} keyboardShouldPersistTaps="handled" onScroll={tab === 'model' ? onModelScroll : undefined}
      onScrollDragStart={tab === 'model' ? () => { railPin = undefined; } : undefined}>
      <If when={variantTarget()}><NativeModelVariants entry={variantTarget()!} selected={sameModel(variantTarget()!, selectedModel()) ? resolveVariant(variantTarget()!) : variantTarget()!.variant} disabled={pending() || loading() || !selectionReady()} id="model-variant-option" full onSelect={variant => selectModel(variantTarget()!, variant)} /></If>
      <If when={blockingError()}>
        <NativeModelPickerEmpty kind="unavailable" alert testID="model-picker-error"
          message={t(tab === 'model' ? 'chat.modelControls.loadFailed' : 'chat.modelControls.agentLoadFailed')}
          actionLabel={t('chat.questionDelegate.retry')} actionIcon="refresh" actionTestID="model-picker-retry"
          actionDisabled={loading() || pending()} onAction={() => { void retry(); }} />
      </If>
      <If when={blockingCatalogEmpty()}>
        <NativeModelPickerEmpty kind="empty" testID="model-picker-empty"
          message={t(tab === 'model' ? 'chat.modelControls.emptyCatalog' : 'chat.modelControls.emptyAgents')}
          actionLabel={tab === 'model' && props.onOpenProviders ? t('chat.modelControls.addNewProvider') : t('chat.questionDelegate.retry')}
          actionIcon={tab === 'model' && props.onOpenProviders ? 'add' : 'refresh'}
          actionTestID={tab === 'model' && props.onOpenProviders ? 'model-picker-open-providers' : 'model-picker-retry'}
          actionDisabled={loading() || pending()}
          onAction={() => { if (tab === 'model' && props.onOpenProviders) props.onOpenProviders(); else void retry(); }} />
      </If>
      <If when={searchEmpty()}>
        <NativeModelPickerEmpty kind="search" testID="model-picker-search-empty"
          message={t(tab === 'model' ? 'chat.modelControls.noProvidersOrModelsFound' : 'commandPalette.empty.noResults')}
          actionLabel={t('chat.modelControls.clearSearch')} actionIcon="close" actionTestID="model-picker-clear-search"
          onAction={() => { if (current()) updateSearch(''); }} />
      </If>
      <If when={showingModels() && rows().length > 0}><View class="bg-card rounded-2xl overflow-hidden pb-1.5">
        {/* A list keeps its reading position when rows change, so each query starts with a new one at the top. */}
        <Each of={[search().trim()]}>{() => <List viewport="parent" ref={node => { if (node) modelList = node; }} each={rows()} keyExtractor={row => row.key} estimatedItemSize={modelRowLayout.estimatedHeight} onViewableItemsChange={({ viewableItems }) => { topRow = viewableItems[0]?.item; followTopRow(); }}>
          {(row, index) => <View testID={sectionID(row())}><If when={row().entry} else={<View class={index() > 0 ? 'px-3 pt-4 pb-1' : 'px-3 pt-2.5 pb-1'}><Text class="font-semibold text-muted-foreground" style={{ fontSize: 12, lineHeight: 16 }}>{row().title}</Text></View>}>{() => renderModel(row)}</If></View>}
        </List>}</Each>
      </View></If>
      <If when={tab === 'agent' && !blockingEmpty() && !searchEmpty()}><Each of={filteredAgents()}>{agent => {
        const name = text(agent().name), id = draft ? name : text(agent().id) || name;
        const selected = () => selection().agent === id;
        return <Button testID={`model-agent-${id}`} class={'p-3 flex-row items-start gap-2 rounded-xl border ' + (selected() ? 'bg-card border-primary' : 'border-border/40')}
          selected={selected()} disabled={pending() || loading() || !selectionReady()} onPress={() => { void save({ agent: id }); }}>
          <NativeAgentAvatar name={name} size={18} /><View class="flex-1 gap-1.5"><Text style={{ color: nativeAgentAccent(name), fontSize: 14, lineHeight: 18, fontWeight: '600' }}>{draftAgentLabel(agent())}</Text><Text class="text-muted-foreground" style={{ fontSize: 13, lineHeight: 19 }}>{text(agent().description)}</Text></View>
          <If when={selected()}><Icon name="check" size={16} /></If>
        </Button>;
      }}</Each></If>
    </Scroll>
    </View>
  </View>;
  return props.embedded ? <View class="flex-1 bg-background" role="group" accessible={false} accessibilityLabel={t(tab === 'model' ? 'chat.modelControls.selectModel' : 'chat.modelControls.selectAgent')}>{content}</View> : <NavPage title={t(tab === 'model' ? 'chat.modelControls.selectModel' : 'chat.modelControls.selectAgent')} class="flex-1 bg-background">{content}</NavPage>;
}
