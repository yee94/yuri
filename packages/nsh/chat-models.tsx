import { cleanup, computed, effect, List, locale, platform, safeArea, signal, Scroll, Text, untracked, View, type ListRef, type ScrollEvent, type ScrollRef, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { NavPage } from './navigation-page';
import { NativeToast } from './error-notice';
import { chatPressFeedback } from './chat-haptics';
import { NativeSheetSearch } from './sheet-search';
import { createNewSessionCatalog } from './new-session-selection';
import { catalogHydrationRevision, stableCatalogScope } from './catalog-persistence';
import { language, t } from './i18n';
import { app, captureHostOperation, captureHostRequest, epoch } from './state';
import { assistantPath, bindRemoteRequest, query, sessionPath } from './runtime';
import { list, record, text, unwrap, type ChatTarget, type Row } from './model';
import { Icon } from './Icon';
import { NativeAgentAvatar, NativeModelLogo, nativeAgentAccent } from './chat-identity';
import { NativeProviderLogo } from './provider-logo';
import { NativeModelPickerEmpty, NativeModelPickerHandle, NativeModelVariants, NativeModelVariantHeader, type ModelPickerSheet } from './model-picker-presentation';
import { openModelVariantMemory, rememberedModelVariant } from './model-variant-memory';
import { contextLabel, modelCapabilities, modelLabel, modelRefs, modelVariants, pickerBrowseRows, pickerLists, pickerModelRows, pickerModels, rankPickerSearchEntries, rankedPickerGroups, resolvedVariant, sameModel, variantHostID, variantLabel as formatPickerVariantLabel, wireModelOf, type ModelRef, type PickerModel, type PickerRow } from './chat-models-helpers';
import { NativeNewSessionInputAX } from './new-session-native-owners';
import type { NativeNewSessionOwner } from './new-session';
import { agentDraftSelection, draftAgentLabel } from './new-session-ui-helpers';

type ModelPickerSource =
  | { target: ChatTarget; draft?: never; sessionSelection?: { value: () => Row; ready: () => boolean; loading: () => boolean; reload: () => Promise<boolean>; choose: (ref: ModelRef) => void; catalogScope?: string } }
  | { target?: never; sessionSelection?: never; draft: Pick<NativeNewSessionOwner, 'directory' | 'current' | 'selection' | 'select'> & Partial<Pick<NativeNewSessionOwner, 'remoteProject' | 'captureOperation'>> & { status: () => ReturnType<NativeNewSessionOwner['status']> }; active: () => boolean };

/** The picker renders the same controls for a draft, a session, and an assistant. */
export function ChatModels(props: ModelPickerSource & { onDone: () => void; onOpenProviders?: () => void; initialTab?: 'model' | 'agent'; embedded?: boolean; sheet?: ModelPickerSheet }) {
  const tab = props.initialTab ?? 'model', compact = platform.os === 'android' && tab === 'model';
  const rowLayout = compact
    ? { minHeight: 48, minHeightWithProvider: 60, estimatedHeight: 58, paddingVertical: 6, title: { fontSize: 13, lineHeight: 19 }, meta: { fontSize: 11.5, lineHeight: 15 }, providerLineHeight: 14, logoSize: 13, checkSize: 15, capabilitySize: 11, capabilityBox: 14, dividerHeight: 10, chevronSize: 13, starSize: 15 }
    : { minHeight: 52, minHeightWithProvider: 66, estimatedHeight: 64, paddingVertical: 8, title: { fontSize: 14, lineHeight: 20 }, meta: { fontSize: 12, lineHeight: 16 }, providerLineHeight: 15, logoSize: 14, checkSize: 16, capabilitySize: 12, capabilityBox: 15, dividerHeight: 11, chevronSize: 14, starSize: 16 };
  const draft = props.draft, target = props.target, remote = draft?.remoteProject?.remote ?? target?.remote, directory = draft?.directory ?? target!.directory;
  const captured = epoch();
  let alive = true, attempt = 0; cleanup(() => { alive = false; attempt++; });
  const baseRequest = remote ? bindRemoteRequest(app.runtimeScope(), remote) : captureHostRequest();
  const request: ReturnType<typeof captureHostRequest> = (p, m, b) => draft?.captureOperation ? draft.captureOperation().request(p, m, b) : baseRequest(p, m, b);
  const current = () => alive && epoch() === captured && (!draft || (props.active() && draft.current())), sessionSelection = props.sessionSelection;
  const resolvedScope = sessionSelection?.catalogScope ?? stableCatalogScope(app.connection?.(), remote) ?? (remote ? JSON.stringify([app.runtimeScope(), remote]) : app.runtimeScope() ? JSON.stringify(app.runtimeScope()) : undefined);
  const catalog = createNewSessionCatalog(directory, current, request, resolvedScope, !!remote);
  cleanup(catalog.dispose);
  effect(() => { catalogHydrationRevision(); untracked(() => catalog.syncFromCache?.()); });
  const { providers, agents, preferences, preferencesReady, partial, persistPreference } = catalog;
  const localSelection = signal<Row>({}), localSelectionReady = signal(false), search = signal(''), expandedModel = signal('');
  const readingSelection = signal(false), pending = signal(false), error = signal(''), variantTarget = signal<PickerModel | null>(null), memory = signal<Row>({}), activeProvider = signal<string | null>(null);
  const selection = draft?.selection ?? sessionSelection?.value ?? localSelection, selectionReady = draft ? () => draft.status() === 'ready' : sessionSelection?.ready ?? localSelectionReady;
  const loading = () => catalog.busy() || (draft ? draft.status() === 'loading' : sessionSelection?.loading() ?? readingSelection());
  const loadError = () => error() || catalog.error() || (!loading() && !selectionReady() ? t(tab === 'model' ? 'chat.modelControls.loadFailed' : 'chat.modelControls.agentLoadFailed') : '');
  const hostID = app.connection?.()?.id ?? app.runtimeScope()?.hostID, variantMemory = openModelVariantMemory(target?.kind === 'session' && hostID ? { hostID: variantHostID(hostID, remote), directory, sessionID: target.id } : null);
  const selectedModel = (): ModelRef => { const v = record(selection()), m = target?.kind === 'assistant' ? { providerID: v.providerID, id: v.modelID, variant: v.variant } : record(v.model); return { providerID: text(m.providerID), modelID: text(m.id), ...(text(m.variant) ? { variant: text(m.variant) } : {}) }; };

  async function load(preserveError = false) {
    const serial = ++attempt; if (!current()) return;
    readingSelection.set(!selectionReady()); if (!preserveError) error.set('');
    const applySelection = async () => {
      if (!target) return;
      if (sessionSelection) { if (!selectionReady() && !sessionSelection.loading()) await sessionSelection.reload(); return; }
      const value = await request(target.kind === 'session' ? `/api/session/${encodeURIComponent(target.id)}?${query(directory)}` : '/api/yuri/assistants/snapshot');
      if (!current() || serial !== attempt) return;
      const result = target.kind === 'session' ? record(unwrap(value)) : list(record(value).assistants).find(b => b.id === target.id);
      if (!result || result.id !== target.id) throw new Error(t('assistants.state.invalidConfiguration'));
      localSelection.set(result); localSelectionReady.set(true); readingSelection.set(false);
    };
    const results = await Promise.allSettled([catalog.load(tab), applySelection(), tab === 'model' ? variantMemory.read().then(v => { if (current() && serial === attempt) memory.set(record(v)); }) : Promise.resolve()]);
    if (!current() || serial !== attempt) { if (alive && serial === attempt) readingSelection.set(false); return; }
    const failures = [...results.flatMap(r => r.status === 'rejected' ? [String(r.reason instanceof Error ? r.reason.message : r.reason)] : []), ...(catalog.error() ? [catalog.error()] : [])];
    if (failures.length) error.set([preserveError ? error() : '', ...failures].filter(Boolean).join('\n'));
    readingSelection.set(false);
  }

  const hasModels = computed(() => providers().some(p => Object.keys(record(p.models)).length > 0));
  const entries = computed(() => tab === 'model' && (preferencesReady() || hasModels()) ? pickerModels(providers(), preferences()) : []);
  const lists = computed(() => pickerLists(entries(), preferences(), selectedModel())), groups = computed(() => rankedPickerGroups(entries(), '', preferences(), selectedModel()));
  const hasQuery = computed(() => search().trim().length > 0), results = computed(() => hasQuery() ? rankPickerSearchEntries(entries(), search().trim(), preferences(), selectedModel()) : []);
  const rows = computed(() => hasQuery() ? pickerModelRows('search', results()) : pickerBrowseRows(lists(), groups(), { favorites: t('chat.modelControls.favorites'), recents: t('chat.modelControls.recent') }));
  let topRow: PickerRow | undefined, scrollTop = 0, modelList: ListRef | null = null, modelScroll: ScrollRef | null = null, railPin: { offset?: number } | undefined;
  const railRefs = new Map<string | null, ViewRef>();
  const setActiveProvider = (id: string | null) => { if (activeProvider() !== id) { activeProvider.set(id); railRefs.get(id)?.reveal({ vertical: 'nearest', animated: false }); } };
  const jumpToProvider = (id: string | null) => {
    const i = id === null ? 0 : rows().findIndex(r => r.section === 'provider' && r.providerID === id);
    if (hasQuery() || i < 0) return;
    railPin = {}; setActiveProvider(id);
    if (id === null) modelScroll?.scrollTo({ y: 0, animated: false }); else modelList?.scrollToIndex({ index: i, animated: false });
  };
  const updateSearch = (value: string) => {
    if (value === search()) return;
    search.set(value); expandedModel.set(''); railPin = undefined; setActiveProvider(null); modelScroll?.scrollTo({ y: 0, animated: false });
  };
  const followTopRow = () => { if (!variantTarget() && !hasQuery() && !railPin) setActiveProvider(scrollTop > 1 && topRow?.section === 'provider' ? topRow.providerID ?? null : null); };
  const onModelScroll = ({ offset }: ScrollEvent) => {
    scrollTop = offset.y; if (tab !== 'model' || variantTarget() || hasQuery()) return;
    if (railPin) { railPin.offset ??= offset.y; if (Math.abs(offset.y - railPin.offset) < 2) return; railPin = undefined; }
    followTopRow();
  };
  const filteredAgents = computed(() => tab === 'agent' ? agents().filter(a => `${text(a.name)} ${text(a.displayName)} ${text(a.description)}`.toLocaleLowerCase().includes(search().trim().toLocaleLowerCase())) : []);
  const favorite = (e: ModelRef) => modelRefs(preferences().favoriteModels).some(r => sameModel(r, e));
  const resolveVariant = (e: PickerModel, clickRemembered = false) => resolvedVariant(e, selectedModel(), preferences(), clickRemembered, draft ? text(preferences().defaultVariant) : rememberedModelVariant(memory(), text(selection().agent), e));
  const displayVariant = (e: PickerModel, showProvider = false) => resolveVariant(e, showProvider && !sameModel(e, selectedModel()));
  const busyOrLocked = () => pending() || loading() || !selectionReady();

  async function toggleFavorite(entry: PickerModel) {
    if (!current() || pending() || loading() || !preferencesReady()) return;
    pending.set(true); error.set('');
    const remembered = modelRefs(preferences().favoriteModels).find(r => sameModel(r, entry))?.variant ?? modelRefs(preferences().recentModels).find(r => sameModel(r, entry))?.variant;
    const variant = sameModel(entry, selectedModel()) ? selectedModel().variant : remembered;
    try { await persistPreference('favorite', { providerID: entry.providerID, modelID: entry.modelID, ...(variant ? { variant } : {}) }); }
    catch (c) { if (current()) { error.set(c instanceof Error ? c.message : String(c)); await load(true); } }
    finally { if (current()) pending.set(false); }
  }
  // Recents are bookkeeping: they outlive the sheet, never hold it open and never surface an error.
  function rememberRecent(model: { providerID: string; id: string; variant?: string }) {
    const ref: ModelRef = { providerID: text(model.providerID), modelID: text(model.id), ...(text(model.variant) ? { variant: text(model.variant) } : {}) }, agent = text(selection().agent);
    let capturedOp: { current: () => boolean; request: typeof request } | undefined;
    try { capturedOp = draft?.captureOperation ? draft.captureOperation() : captureHostOperation(remote); } catch { /* fallback below */ }
    if (!capturedOp || !capturedOp.current()) capturedOp = { current: () => epoch() === captured, request: baseRequest };
    const { current: valid, request: sendRecent } = capturedOp;
    void (async () => { if (!draft) memory.set(await variantMemory.save(agent, ref, valid)); await persistPreference('recent', ref, valid, sendRecent); })().catch(() => {});
  }
  async function save(body: { model?: { providerID: string; id: string; variant?: string }; agent?: string }) {
    if (!current() || busyOrLocked()) return;
    pending.set(true); error.set('');
    try {
      if (draft) {
        if (body.agent && record(agents().find(r => r.name === body.agent)?.model).modelID && !catalog.providersReady()) { await catalog.load('model'); if (!current()) return; if (catalog.error()) throw new Error(t('common.unavailable')); }
        const prev = draft.selection(), selecting = draft.select(body.agent ? agentDraftSelection(prev, body.agent, agents(), providers(), true) : { ...prev, ...body });
        if (body.model) {
          // A model pick is optimistic: a rejected write leaves the previous selection in place without a notice.
          const m = body.model; void selecting.then(() => rememberRecent(m), () => {}); props.onDone(); return;
        }
        await selecting;
      } else if (target?.kind === 'session') {
        await request(`${sessionPath(target.id, body.model ? 'model' : 'agent')}?${query(directory)}`, 'POST', body);
      } else if (target) {
        const v = record(selection()), bot = typeof v.revision === 'number' ? v : app.bots().find(i => i.id === target.id);
        if (!bot || typeof bot.revision !== 'number') throw new Error(t('assistants.composer.selectionSaveFailed'));
        await request(assistantPath(target.id, '').replace(/\/$/, ''), 'PATCH', { expectedRevision: bot.revision, ...(body.model ? { providerID: body.model.providerID, modelID: body.model.id, variant: text(body.model.variant) } : { agent: body.agent }) });
      }
      if (!current()) return;
      if (body.model) rememberRecent(body.model);
      props.onDone();
    } catch (c) { if (current()) { error.set(c instanceof Error ? c.message : String(c)); await load(true); } }
    finally { if (current()) pending.set(false); }
  }
  const retry = async () => { if (current() && !pending() && !loading()) await load(); };
  const selectModel = (entry: PickerModel, variant?: string) => {
    if (!current() || busyOrLocked() || !(preferencesReady() || hasModels())) return;
    chatPressFeedback();
    if (sessionSelection) sessionSelection.choose({ providerID: entry.providerID, modelID: entry.modelID, variant });
    else void save({ model: wireModelOf({ providerID: entry.providerID, modelID: entry.modelID, variant }) });
  };
  if (draft) {
    let wasActive = false;
    effect(() => { const a = current(); if (a !== wasActive) { wasActive = a; if (a) untracked(() => { void load(); }); } });
  } else void load();

  const inset = compact ? 'px-3' : tab === 'model' ? 'px-4' : 'px-2', usesGrabber = props.embedded && platform.os === 'ios';
  const bottomPad = () => 24 + (props.embedded ? safeArea().bottom : 0) + (props.sheet?.clippedBottom() ?? 0);
  const showingModels = () => tab === 'model' && !variantTarget(), hasItems = () => tab === 'model' ? groups().length > 0 : agents().length > 0;
  const blockingError = () => !variantTarget() && !loading() && !!loadError() && !hasItems(), blockingCatalogEmpty = () => !variantTarget() && !loading() && !loadError() && !hasItems() && (tab === 'model' ? preferencesReady() && catalog.providersReady() : (catalog.agentsReady?.() ?? true));
  const blockingEmpty = () => blockingError() || blockingCatalogEmpty(), searchEmpty = () => !variantTarget() && !loading() && !blockingEmpty() && hasQuery() && (tab === 'model' ? results().length === 0 : filteredAgents().length === 0);
  const emptySpec = () => {
    if (blockingError()) return { kind: 'unavailable' as const, alert: true, testID: 'model-picker-error', message: t(tab === 'model' ? 'chat.modelControls.loadFailed' : 'chat.modelControls.agentLoadFailed'), actionLabel: t('chat.questionDelegate.retry'), actionIcon: 'refresh' as const, actionTestID: 'model-picker-retry', actionDisabled: loading() || pending(), onAction: () => { void retry(); } };
    if (blockingCatalogEmpty()) { const add = tab === 'model' && !!props.onOpenProviders; return { kind: 'empty' as const, testID: 'model-picker-empty', message: t(tab === 'model' ? 'chat.modelControls.emptyCatalog' : 'chat.modelControls.emptyAgents'), actionLabel: t(add ? 'chat.modelControls.addNewProvider' : 'chat.questionDelegate.retry'), actionIcon: (add ? 'add' : 'refresh') as 'add' | 'refresh', actionTestID: add ? 'model-picker-open-providers' : 'model-picker-retry', actionDisabled: loading() || pending(), onAction: () => { if (add) props.onOpenProviders!(); else void retry(); } }; }
    return searchEmpty() ? { kind: 'search' as const, testID: 'model-picker-search-empty', message: t(tab === 'model' ? 'chat.modelControls.noProvidersOrModelsFound' : 'commandPalette.empty.noResults'), actionLabel: t('chat.modelControls.clearSearch'), actionIcon: 'close' as const, actionTestID: 'model-picker-clear-search', onAction: () => { if (current()) updateSearch(''); } } : null;
  };
  const sectionID = (r: PickerRow) => r.section === 'favorite' ? 'model-favorites' : r.section === 'recent' ? 'model-recents' : r.section === 'provider' ? `model-provider-group-${r.providerID}` : undefined;
  const railButton = (id: string | null, label: string) => {
    const sel = () => !hasQuery() && activeProvider() === id;
    return <Button testID={id === null ? 'model-rail-all' : `model-provider-${id}`} ref={n => { if (n) railRefs.set(id, n); else railRefs.delete(id); }} class={`h-11 w-11 items-center justify-center rounded-xl ${sel() ? 'bg-secondary' : 'active:bg-accent'}`} accessibilityLabel={label} selected={sel()} disabled={hasQuery()} onPress={() => jumpToProvider(id)}>{id === null ? <Icon name="list-unordered" size={16} /> : <NativeProviderLogo providerID={id} size={16} />}</Button>;
  };
  const renderModel = (row: () => PickerRow) => {
    const entry = () => row().entry!, showProvider = () => row().section !== 'provider', expanded = () => expandedModel() === row().key;
    const pressed = signal(false), fb = { onPressDown: () => pressed.set(true), onPressUp: () => pressed.set(false) }, ctx = () => contextLabel(entry().model, language() === 'system' ? locale() : language());
    return <View>
      <View class="mx-1 px-2 rounded-lg flex-row items-center gap-1.5 hover:bg-accent" classList={{ 'bg-accent': pressed() }}>
        <Button testID={`model-${entry().providerID}-${entry().modelID}`} {...fb} class="min-w-0 flex-1 flex-row items-center disabled:opacity-40" style={{ minHeight: showProvider() ? rowLayout.minHeightWithProvider : rowLayout.minHeight, paddingVertical: rowLayout.paddingVertical }} disabled={busyOrLocked()} onPress={() => selectModel(entry(), resolveVariant(entry(), showProvider()))}>
          <View class="min-w-0 flex-1 gap-0.5">
            <If when={showProvider()}><Text class="text-muted-foreground" style={{ ...rowLayout.meta, lineHeight: rowLayout.providerLineHeight, opacity: 0.6, numberOfLines: 1 }}>{text(entry().provider.name) || entry().providerID}</Text></If>
            <View class="flex-row items-center gap-1.5"><NativeModelLogo modelID={entry().modelID} providerID={entry().providerID} size={rowLayout.logoSize} /><Text class="text-foreground" style={{ minWidth: 0, flexShrink: 1, numberOfLines: 1, ...rowLayout.title, fontWeight: '500' }}>{modelLabel(entry())}</Text><If when={sameModel(entry(), selectedModel())}><Icon name="check" size={rowLayout.checkSize} /></If></View>
            <View class="flex-row items-center gap-1.5"><If when={ctx()}><Text class="text-muted-foreground" style={rowLayout.meta}>{ctx()}</Text></If><If when={ctx() && modelCapabilities(entry().model).length > 0}><View class="bg-border/50" style={{ width: 1, height: rowLayout.dividerHeight }} /></If><View class="flex-row items-center gap-1 pl-0.5"><Each of={modelCapabilities(entry().model)}>{cap => <View class="items-center justify-center" style={{ width: rowLayout.capabilityBox, height: rowLayout.capabilityBox, opacity: 0.6 }} accessibilityLabel={t(`chat.modelControls.${cap().label}`)}><Icon name={cap().icon} size={rowLayout.capabilitySize} /></View>}</Each></View></View>
          </View>
        </Button>
        <If when={modelVariants(entry()).length > 0}><Button testID={`model-variant-${entry().providerID}-${entry().modelID}`} {...fb} class="min-h-11 px-1 flex-row items-center gap-0.5" style={compact ? { maxWidth: '32%' } : undefined} accessibilityLabel={t(expanded() ? 'chat.modelControls.hideThinkingModes' : 'chat.modelControls.showThinkingModes')} disabled={pending()} onPress={() => expandedModel.set(expanded() ? '' : row().key)}><Text class="text-muted-foreground" style={{ minWidth: 0, flexShrink: 1, numberOfLines: 1, ...rowLayout.meta, fontWeight: '500' }}>{formatPickerVariantLabel(displayVariant(entry(), showProvider()), t('chat.modelControls.default'))}</Text><Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={rowLayout.chevronSize} /></Button></If>
        <Button testID={`model-favorite-${entry().providerID}-${entry().modelID}`} {...fb} class="min-h-11 min-w-9 items-center justify-center" accessibilityLabel={t(favorite(entry()) ? 'chat.modelControls.removeFromFavorites' : 'chat.modelControls.addToFavorites')} disabled={pending() || loading() || !preferencesReady()} onPress={() => { void toggleFavorite(entry()); }}><Icon name={favorite(entry()) ? 'star-fill' : 'star'} size={rowLayout.starSize} opacity={favorite(entry()) ? undefined : 0.6} /></Button>
      </View>
      <If when={expanded() && modelVariants(entry()).length > 0}><NativeModelVariants entry={entry()} selected={displayVariant(entry(), showProvider())} disabled={busyOrLocked()} id={`model-effort-${entry().providerID}-${entry().modelID}`} onSelect={v => selectModel(entry(), v)} onMore={() => variantTarget.set({ ...entry(), variant: displayVariant(entry(), showProvider()) })} /></If>
    </View>;
  };

  const content = <View class={tab === 'model' ? 'flex-1 gap-3' : 'flex-1 gap-2'} style={props.sheet?.native ? { paddingTop: tab === 'model' ? 12 : 8 } : undefined}>
    <NativeToast testID="model-picker-error" active={current()} message={!!loadError() && !blockingError() ? { kind: 'error', title: t(tab === 'model' ? 'chat.modelControls.loadFailed' : 'chat.modelControls.agentLoadFailed'), action: loading() || pending() ? undefined : { label: t('chat.questionDelegate.retry'), onPress: () => { void retry(); } } } : null} />
    <If when={props.embedded}><NativeModelPickerHandle sheet={props.sheet} /></If>
    <If when={variantTarget()}><NativeModelVariantHeader entry={variantTarget()!} onBack={() => variantTarget.set(null)} onClose={props.onDone} /></If>
    <If when={(!variantTarget() && !blockingEmpty()) || (partial() && tab === 'model')}><View class={`${inset} gap-2${usesGrabber && !variantTarget() ? ' pt-3' : ''}`}>
      <If when={!variantTarget() && !blockingEmpty()}><NativeSheetSearch compact testID={draft ? 'new-session-selection-search' : tab === 'model' ? 'model-search' : 'model-agent-search'} value={search()} readonly={!!draft && !current()} onChange={event => { if (current()) updateSearch(event.value); }} placeholder={t(tab === 'model' ? 'chat.modelControls.searchProvidersOrModels' : 'chat.modelControls.searchAgents')} accessibilityLabel={t(tab === 'model' ? 'chat.modelControls.searchProvidersOrModels' : 'chat.modelControls.searchAgents')} registration={draft ? <NativeNewSessionInputAX field="selection" label={t(tab === 'model' ? 'chat.modelControls.searchProvidersOrModels' : 'chat.modelControls.searchAgents')} /> : undefined} clearTestID="model-search-clear" onClear={() => { if (current()) updateSearch(''); }} /></If>
      <If when={partial() && tab === 'model'}><Text class="text-sm text-muted-foreground">{t('chat.modelControls.partialCatalog')}</Text></If>
    </View></If>
    <View class={`flex-1 flex-row gap-1 ${inset}`}>
      <If when={showingModels() && groups().length > 0 && !searchEmpty()}><Scroll class="w-11 shrink-0" contentClass="gap-1" contentStyle={{ paddingBottom: bottomPad() }} scrollbar={false} accessibilityLabel={t('chat.modelControls.provider')} style={{ opacity: hasQuery() ? 0.4 : 1 }}>{railButton(null, t('chat.modelControls.modeValue.all'))}<Each of={groups()}>{g => railButton(g().providerID, text(g().provider.name) || g().providerID)}</Each></Scroll></If>
      <Scroll testID="model-results" ref={n => { modelScroll = n; }} class="flex-1" contentClass={blockingEmpty() || searchEmpty() ? 'grow justify-center' : 'gap-2'} contentStyle={{ paddingBottom: bottomPad() }} keyboardShouldPersistTaps="handled" onScroll={tab === 'model' ? onModelScroll : undefined} onScrollDragStart={tab === 'model' ? () => { railPin = undefined; } : undefined}>
        <If when={variantTarget()}><NativeModelVariants entry={variantTarget()!} selected={sameModel(variantTarget()!, selectedModel()) ? resolveVariant(variantTarget()!) : variantTarget()!.variant} disabled={busyOrLocked()} id="model-variant-option" full onSelect={v => selectModel(variantTarget()!, v)} /></If>
        <If when={!!emptySpec()}><NativeModelPickerEmpty {...emptySpec()!} /></If>
        <If when={showingModels() && rows().length > 0}><View class="bg-card rounded-2xl overflow-hidden pb-1.5">
          {/* A list keeps its reading position when rows change, so each query starts with a new one at the top. */}
          <Each of={[search().trim()]}>{() => <List viewport="parent" ref={n => { if (n) modelList = n; }} each={rows()} keyExtractor={r => r.key} estimatedItemSize={rowLayout.estimatedHeight} onViewableItemsChange={({ viewableItems }) => { topRow = viewableItems[0]?.item; followTopRow(); }}>{(row, index) => <View testID={sectionID(row())}><If when={row().entry} else={<View class={index() > 0 ? 'px-3 pt-4 pb-1' : 'px-3 pt-2.5 pb-1'}><Text class="font-semibold text-muted-foreground" style={{ fontSize: 12, lineHeight: 16 }}>{row().title}</Text></View>}>{() => renderModel(row)}</If></View>}</List>}</Each>
        </View></If>
        <If when={tab === 'agent' && !blockingEmpty() && !searchEmpty()}><Each of={filteredAgents()}>{a => {
          const name = text(a().name), id = draft ? name : text(a().id) || name, sel = () => selection().agent === id;
          return <Button testID={`model-agent-${id}`} class={`p-3 flex-row items-start gap-2 rounded-xl border ${sel() ? 'bg-card border-primary' : 'border-border/40'}`} selected={sel()} disabled={busyOrLocked()} onPress={() => { void save({ agent: id }); }}><NativeAgentAvatar name={name} size={18} /><View class="flex-1 gap-1.5"><Text style={{ color: nativeAgentAccent(name), fontSize: 14, lineHeight: 18, fontWeight: '600' }}>{draftAgentLabel(a())}</Text><Text class="text-muted-foreground" style={{ fontSize: 13, lineHeight: 19 }}>{text(a().description)}</Text></View><If when={sel()}><Icon name="check" size={16} /></If></Button>;
        }}</Each></If>
      </Scroll>
    </View>
  </View>;
  return props.embedded ? <View class="flex-1 bg-background" role="group" accessible={false} accessibilityLabel={t(tab === 'model' ? 'chat.modelControls.selectModel' : 'chat.modelControls.selectAgent')}>{content}</View> : <NavPage title={t(tab === 'model' ? 'chat.modelControls.selectModel' : 'chat.modelControls.selectAgent')} class="flex-1 bg-background">{content}</NavPage>;
}
