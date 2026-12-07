import { cleanup, platform, Scroll, Text, token, View } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { navigationIconActionClass } from './navigation-actions';
import { NativeSheet as Sheet } from './native-sheet';
import { t } from './i18n';
import { record, text, type Row } from './model';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { confirmSettingsAction, createStore, SettingsActionButton, SettingsConfirmButton, SettingsEditorSheetHeader, SettingsFeedback, SettingsField, SettingsGroup, SettingsInputRow, SettingsPageActions, SettingsRow, SettingsSelectRow, SettingsTextInput, SettingsToggleRow, settingsAction, settingsCanvasStyle, settingsPageContent, settingsPageLifetime, useSettingsInvalidation, type SettingsOperation } from './settings-controls';
import { readSettingsCollection, settingsObject, settingsProviderModelsPatch, settingsRows } from './settings-protocol';
import { customProviderProtocols, resolveCustomProviderURL } from '../web/shared/custom-provider-protocol';
import { SettingsIntegration } from './settings-integration';
import { createProviderRemoval, providerRemovalBlock, ProviderRemovalError, type ProviderRemovalSnapshot } from './settings-provider-removal';
import { SettingsQuotaCredentials } from './settings-quota-credentials';
import { quotaCredentialProviderFor } from './settings-quota-credentials-core';

type ModelDraft = { id: string; name: string; context: string; output: string; tools: boolean; vision: boolean };
const newModel = (): ModelDraft => ({ id: '', name: '', context: '', output: '', tools: true, vision: false });
const tokenFormat = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const modelCaps = (v: unknown) => record(record(v).capabilities);
const modelInput = (v: unknown) => { const i = modelCaps(v).input; return Array.isArray(i) ? i.filter((x): x is string => typeof x === 'string') : Object.keys(record(i)).filter(k => record(i)[k] === true); };
const modelTools = (v: unknown) => { const c = modelCaps(v); return c.toolcall === true || (c.toolcall === undefined && c.tools === true); };
const QUOTA_NAMES = { 'opencode-go': 'OpenCode Go', 'ollama-cloud': 'Ollama Cloud', cursor: 'Cursor' } as const;

export function SettingsProviders(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; selectedEntity?: string }) {
  const isDesktop = () => platform?.desktop === true;
  const state = settingsPageLifetime();
  const [s, setS] = createStore({
    providers: [] as Row[], providerName: '', baseURL: '', apiKey: '', protocol: customProviderProtocols[0].package,
    models: [] as ModelDraft[], edit: null as ModelDraft | null, editingID: null as string | null,
    savedProvider: '', modelSaved: false, hiddenModels: [] as Row[], filter: '', providerSearch: '', removedModel: '',
    pendingModel: null as { draft: ModelDraft; id: string } | null, pendingVisibility: null as { modelIDs: string[]; added: boolean } | null,
    removalSnapshot: null as ProviderRemovalSnapshot | null, removalMetadataFailed: false, removalStarted: false,
  });
  const creationID = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let creationAttempted = false;
  const initOp = state.operation();
  const removal = createProviderRemoval(initOp?.request ?? (async () => { throw new Error('Runtime changed'); }), { providerID: props.entity || '', directory: props.directory, current: initOp?.current ?? (() => false) });
  state.observeOperation(op => { removal.replaceLane(op); if (op) void load(op); });
  const publishCatalog = useSettingsInvalidation({ key: ['settings-providers', state.identityKey, props.directory || ''], enabled: () => !props.entity && !props.create, active: () => props.active === true, refreshOnActivate: true, busy: state.busy, current: state.current, onRefresh: () => { void load(); } });
  const currentProvider = () => s.providers().find(i => i.id === props.entity);
  const quotaProvider = () => quotaCredentialProviderFor(props.entity || '');
  const quotaProviderName = () => quotaProvider() ? QUOTA_NAMES[quotaProvider()!] : 'Cursor';
  const detailLocked = () => state.busy() || s.removalStarted(), creationLocked = () => state.busy() || creationAttempted || !!s.savedProvider();
  const createLocked = () => state.busy() || creationAttempted, modelLocked = () => state.busy() || !!s.pendingModel();
  const changeCreation = (work: () => void) => { if (state.current() && !creationLocked()) work(); };
  const run = (work: (op: SettingsOperation) => Promise<void>, op: SettingsOperation | null = state.operation()) => op?.current() ? state.perform(work, op) : Promise.resolve();
  cleanup(() => setS('apiKey', ''));

  async function loadRemoval(op: SettingsOperation | null = state.operation()) {
    if (!op?.current()) return;
    try { const snapshot = await removal.inspect(); if (op.current()) setS({ removalSnapshot: snapshot, removalMetadataFailed: false }); }
    catch { if (op.current()) setS('removalMetadataFailed', true); }
  }
  const load = (operation: SettingsOperation | null = state.operation()) => props.entity && removal.started() ? run(loadRemoval, operation) : run(async op => {
    const rows = await readSettingsCollection(op.request, 'providers', props.directory);
    const prefs = props.entity ? settingsObject(await op.request('/api/config/settings')) : {};
    if (!op.current()) return;
    adoptVisibility(prefs); setS('hiddenModels', prefs.hiddenModels === undefined ? [] : settingsRows(prefs.hiddenModels));
    adoptCreation(rows); adoptModel(rows); setS('providers', rows); state.ready.set(true);
    if (props.entity && !rows.some(i => i.id === props.entity)) throw new Error(t('common.unavailable'));
    if (props.entity) await loadRemoval(op);
  }, operation);
  void load();

  const removalHint = () => s.removalMetadataFailed() ? t('settings.providers.page.toast.providerSourcesLoadFailed')
    : !s.removalSnapshot() ? '' : s.removalSnapshot()?.environment ? t('settings.providers.delete.environmentHint')
    : !s.removalStarted() && providerRemovalBlock(s.removalSnapshot()!) ? t('settings.providers.delete.runtimeHint') : '';

  const deleteProvider = (operation: SettingsOperation | null = state.operation()) => run(async op => {
    try {
      if (!removal.started()) {
        const consent = await removal.inspect();
        if (!op.current()) return;
        setS({ removalSnapshot: consent, removalMetadataFailed: false });
        const block = providerRemovalBlock(consent);
        if (block) throw new ProviderRemovalError(block);
        if (!(await confirmSettingsAction({ title: t('mobile.instances.delete'), description: t('settings.providers.delete.description'), confirmLabel: t('settings.common.actions.delete'), confirmId: 'remove', current: op.current })) || !op.current()) return;
        await removal.remove(consent);
      } else await removal.remove();
      if (op.current()) { publishCatalog(); props.onBack(); }
    } catch (error) {
      if (!op.current()) return;
      setS('removalStarted', removal.started());
      const reason = error instanceof ProviderRemovalError ? error.reason : null;
      if (reason === 'environment' && s.removalSnapshot()) setS('removalSnapshot', { ...s.removalSnapshot()!, environment: true });
      if (reason === 'metadata') setS('removalMetadataFailed', true);
      throw new Error(t(reason === 'environment' ? 'settings.providers.delete.environmentHint' : reason === 'unavailable' ? 'settings.providers.delete.unavailable' : 'settings.providers.delete.failed'));
    }
  }, operation);

  const isAdded = (id: string) => !s.hiddenModels().some(i => i.providerID === props.entity && i.modelID === id);
  const providerModels = () => Object.entries(record(currentProvider()?.models));
  const visibleModels = () => providerModels().filter(([id, v]) => `${id} ${text(record(v).name)}`.toLocaleLowerCase().includes(s.filter().trim().toLocaleLowerCase()));
  const visibleProviders = () => s.providers().filter(p => `${text(p.name)} ${text(p.id)}`.toLowerCase().includes(s.providerSearch().trim().toLowerCase()));
  const modelDetails = (val: unknown) => {
    const row = record(val), caps = modelCaps(val), limit = record(row.limit), fmt = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? tokenFormat.format(v) : '';
    return [modelTools(val) && t('settings.providers.page.models.capability.toolCalling'), caps.reasoning === true && t('settings.providers.page.models.capability.reasoning'), modelInput(val).includes('image') && t('settings.providers.page.models.capability.imageInput'),
      fmt(limit.context) && `${fmt(limit.context)} ${t('settings.providers.page.models.tokenBadge.context')}`, fmt(limit.output) && `${fmt(limit.output)} ${t('settings.providers.page.models.tokenBadge.output')}`].filter(Boolean).join(' · ');
  };

  function adoptCreation(rows: Row[]) {
    if (!creationAttempted || s.savedProvider()) return;
    if (!rows.some(r => r.id === creationID)) throw new Error(t('settings.providers.custom.refreshFailed'));
    setS({ savedProvider: creationID, apiKey: '' }); publishCatalog(); state.notice.set(t('settings.agents.page.toast.savedNextRequest'));
  }
  function adoptModel(rows: Row[]) {
    const pending = s.pendingModel(); if (!pending) return;
    const row = record(record(rows.find(i => i.id === props.entity)?.models)[pending.id]), limit = record(row.limit), d = pending.draft;
    if (!(row.name === (d.name.trim() || pending.id) && modelTools(row) === d.tools && modelInput(row).includes('image') === d.vision && (limit.context ?? null) === (d.context ? Number(d.context) : null) && (limit.output ?? null) === (d.output ? Number(d.output) : null))) throw new Error(t('settings.providers.custom.refreshFailed'));
    setS({ pendingModel: null, edit: null, modelSaved: false }); publishCatalog();
  }
  function adoptVisibility(val: Row) {
    const pending = s.pendingVisibility(); if (!pending) return;
    const hidden = val.hiddenModels === undefined ? [] : settingsRows(val.hiddenModels);
    if (!pending.modelIDs.every(id => !hidden.some(i => i.providerID === props.entity && i.modelID === id) === pending.added)) throw new Error(t('settings.providers.custom.refreshFailed'));
    setS({ hiddenModels: hidden, removedModel: pending.added || pending.modelIDs.length !== 1 ? '' : pending.modelIDs[0] || '', pendingVisibility: null });
  }

  const setAdded = (modelIDs: string[], added: boolean, operation: SettingsOperation | null = state.operation()) => removal.started() ? Promise.resolve() : run(async op => {
    const fresh = await op.request('/api/config/settings');
    if (!op.current()) return;
    if (s.pendingVisibility()) { adoptVisibility(settingsObject(fresh)); return; }
    const patch = settingsProviderModelsPatch(fresh, props.entity || '', modelIDs, added);
    setS('pendingVisibility', { modelIDs: [...modelIDs], added });
    const result = await op.transaction('/api/config/settings', 'PUT', patch);
    if (!op.current()) return;
    if (!Array.isArray(result.hiddenModels)) throw new Error(t('settings.providers.custom.refreshFailed'));
    adoptVisibility(result);
  }, operation);

  const endpoint = () => resolveCustomProviderURL(s.baseURL(), s.protocol(), s.models()[0]?.id);
  const editValue = <K extends keyof ModelDraft>(key: K, next: ModelDraft[K]) => { if (state.current() && !state.busy() && !s.pendingModel() && s.edit()) setS('edit', { ...s.edit()!, [key]: next }); };
  const saveModel = (operation: SettingsOperation | null = state.operation()) => removal.started() ? Promise.resolve() : run(async op => {
    if (s.pendingModel()) { const refreshed = await readSettingsCollection(op.request, 'providers', props.directory); if (op.current()) { adoptModel(refreshed); setS('providers', refreshed); } return; }
    const model = s.edit(); if (!model) return;
    const badNum = (v: string) => !!v && (!Number.isSafeInteger(Number(v)) || Number(v) < 1);
    if (!model.id.trim() || /\s/.test(model.id) || model.name.length > 1024 || badNum(model.context) || badNum(model.output) || (model.context && model.output && Number(model.output) > Number(model.context))) throw new Error(t('settings.providers.custom.invalidModel'));
    if (s.models().some(i => i.id === model.id && i.id !== s.editingID())) throw new Error(t('settings.providers.custom.invalidModels'));
    if (!props.create) {
      const targetId = s.editingID() || model.id, orig = record(record(currentProvider()?.models)[targetId]);
      setS({ pendingModel: { draft: { ...model }, id: targetId }, modelSaved: true });
      let receipt: Row;
      try { receipt = await op.transaction('/api/config/providers/model', 'PUT', { directory: props.directory, providerId: props.entity, modelId: s.editingID(), name: model.name, tools: model.tools, vision: model.vision, inputModalities: modelInput(orig), context: model.context ? Number(model.context) : null, output: model.output ? Number(model.output) : null }); }
      catch (error) {
        const rej = record(error);
        // This route maps its pre-write INVALID_MODEL to this exact HTTP response.
        if (op.current() && rej.status === 400 && (rej.code === 'INVALID_MODEL' || rej.message === 'HTTP 400: Unable to save provider model')) { setS({ pendingModel: null, modelSaved: false }); throw new Error(t('settings.providers.custom.invalidModel')); }
        throw error;
      }
      if (!op.current()) return;
      if (receipt.providerId !== props.entity || receipt.modelId !== targetId) throw new Error(t('settings.providers.custom.refreshFailed'));
      setS('modelSaved', true); state.notice.set(t('settings.agents.page.toast.savedNextRequest'));
      const refreshed = await readSettingsCollection(op.request, 'providers', props.directory);
      if (op.current()) { adoptModel(refreshed); setS('providers', refreshed); }
    } else setS({ models: s.editingID() ? s.models().map(i => i.id === s.editingID() ? model : i) : [...s.models(), model], edit: null, editingID: null });
  }, operation);

  const saveProvider = (operation: SettingsOperation | null = state.operation()) => run(async op => {
    if (s.savedProvider()) { props.onBack(); return; }
    if (creationAttempted) { const refreshed = await readSettingsCollection(op.request, 'providers', props.directory); if (op.current()) { adoptCreation(refreshed); setS('providers', refreshed); } return; }
    const resolved = endpoint(), list = s.models();
    if (!resolved || !s.providerName().trim()) throw new Error(t('settings.providers.custom.saveFailed'));
    if (!list.length) throw new Error(t('settings.providers.custom.modelsEmpty'));
    if (new Set(list.map(m => m.id.trim())).size !== list.length) throw new Error(t('settings.providers.custom.invalidModels'));
    const config = { name: s.providerName().trim(), package: s.protocol(), settings: { baseURL: resolved.baseURL }, models: Object.fromEntries(list.map(m => [m.id.trim(), { ...(m.name.trim() ? { name: m.name.trim() } : {}), capabilities: { tools: m.tools, input: m.vision ? ['text', 'image'] : ['text'], output: ['text'] }, ...(m.context || m.output ? { limit: { ...(m.context ? { context: Number(m.context) } : {}), ...(m.output ? { output: Number(m.output) } : {}) } } : {}) }])) };
    creationAttempted = true;
    let result: Row;
    try { result = await op.transaction('/api/config/providers/custom', 'POST', { providerId: creationID, config, ...(s.apiKey().trim() ? { apiKey: s.apiKey().trim() } : {}), directory: props.directory }); }
    catch (error) { if (op.current() && (error instanceof Error && error.message === 'scope_required' || (error && typeof error === 'object' && 'status' in error && error.status === 400))) creationAttempted = false; throw error; }
    if (!op.current()) return;
    if (result.providerId !== creationID) throw new Error(t('settings.providers.custom.refreshFailed'));
    setS({ savedProvider: creationID, apiKey: '' }); publishCatalog();
    if (!s.savedProvider()) throw new Error(t('settings.providers.custom.refreshFailed'));
    state.notice.set(t('settings.agents.page.toast.savedNextRequest'));
  }, operation);

  const fetchModels = () => creationAttempted || s.savedProvider() ? Promise.resolve() : state.perform(async op => {
    const resolved = endpoint(); if (!resolved) throw new Error(t('settings.providers.custom.discoveryFailed'));
    const response = settingsObject(await op.request('/api/config/providers/custom/models', 'POST', { package: s.protocol(), baseURL: resolved.baseURL, apiKey: s.apiKey() }));
    if (!op.current()) return;
    const existing = new Set(s.models().map(m => m.id));
    setS('models', [...s.models(), ...settingsRows(response.models).filter(i => !existing.has(text(i.id))).map(i => ({ ...newModel(), id: text(i.id), name: text(i.name), context: i.context ? String(i.context) : '', output: i.output ? String(i.output) : '' }))]);
  });

  const openModel = ([id, item]: [string, unknown]) => {
    if (!state.current() || state.busy() || removal.started() || s.pendingModel()) return;
    const row = record(item), limit = record(row.limit);
    setS({ editingID: id, edit: { id, name: text(row.name), context: limit.context ? String(limit.context) : '', output: limit.output ? String(limit.output) : '', tools: modelTools(row), vision: modelInput(row).includes('image') } });
  };

  return <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="always">
    <If when={!!props.create && !s.edit()}>
      <SettingsPageActions register={props.registerHeader}><SettingsConfirmButton inNavigationBar={!!props.registerHeader} testID="settings-provider-save" label={t(s.savedProvider() ? 'gitView.common.done' : 'settings.plugins.page.action.save')} disabled={state.busy()} onPress={() => { void saveProvider(); }} /></SettingsPageActions>
    </If>
    <If when={!!props.entity && !!currentProvider() && !s.edit()}>
      <SettingsPageActions register={props.registerHeader}><Button testID="settings-provider-delete" class={isDesktop() ? 'size-7 rounded-md items-center justify-center hover:bg-accent active:bg-accent disabled:opacity-40' : navigationIconActionClass(props.registerHeader ? 'navigation' : 'sheet')} accessibilityLabel={t(s.removalStarted() ? 'settings.voice.volcengine.retry' : 'mobile.instances.delete')} disabled={state.busy() || !s.removalSnapshot() || !!removalHint()} onPress={() => { void deleteProvider(); }}><Icon name={s.removalStarted() ? 'refresh' : 'delete-bin'} size={isDesktop() ? 15 : 20} color={s.removalStarted() ? undefined : token('destructive')} /></Button></SettingsPageActions>
    </If>
    <SettingsFeedback state={state} />
    <If when={!props.entity && !props.create}>
      <SettingsField layout="flush"><SettingsTextInput fullWidth accessibilityLabel={t('settings.providers.page.connect.searchProvidersPlaceholder')} placeholder={t('settings.providers.page.connect.searchProvidersPlaceholder')} inputStyle={{ textAlign: 'left' }} bordered value={s.providerSearch()} onChange={next => setS('providerSearch', next)} /></SettingsField>
      <SettingsGroup><SettingsRow label={t('settings.providers.custom.title')} onLabelPress={() => props.onOpen({ page: 'providers', create: true })} /></SettingsGroup>
      <If when={state.ready()}><SettingsGroup label={t('settings.page.providers.title')}>
        <Each of={visibleProviders()} key={p => text(p.id)}>{(p, i) => <SettingsRow separated={i() > 0} label={text(p().name) || text(p().id)} description={text(p().id)} labelPressed={isDesktop() && props.selectedEntity === text(p().id)} onLabelPress={() => props.onOpen({ page: 'providers', entity: text(p().id) })} />}</Each>
        <If when={!visibleProviders().length}><SettingsRow description={t(s.providers().length ? 'settings.providers.page.connect.noProvidersFound' : 'settings.providers.sidebar.empty.description')} /></If>
      </SettingsGroup></If>
    </If>
    <If when={!!props.create && !s.edit()}>
      <SettingsGroup label={t('settings.providers.custom.title')}>
        <SettingsSelectRow label={t('settings.providers.custom.protocol')} value={s.protocol()} items={customProviderProtocols.map(i => ({ value: i.package, title: i.label }))} disabled={creationLocked()} onChange={next => changeCreation(() => setS('protocol', next))} />
        <SettingsInputRow testID="settings-provider-name" label={t('settings.providers.custom.name')} accessibilityLabel={t('settings.providers.custom.name')} value={s.providerName()} disabled={creationLocked()} separated onChange={next => changeCreation(() => setS('providerName', next))} />
        <SettingsInputRow testID="settings-provider-url" label={t('settings.providers.custom.baseURL')} accessibilityLabel={t('settings.providers.custom.baseURL')} description={endpoint() ? t(endpoint()?.inferredVersion ? 'settings.providers.custom.urlAuto' : 'settings.providers.custom.urlExact', { url: endpoint()?.requestURL || '' }) : undefined} value={s.baseURL()} disabled={creationLocked()} separated onChange={next => changeCreation(() => setS('baseURL', next))} />
        <SettingsInputRow label={t('settings.voice.page.field.apiKey')} accessibilityLabel={t('settings.voice.page.field.apiKey')} value={s.apiKey()} masked disabled={creationLocked()} separated onChange={next => changeCreation(() => setS('apiKey', next))} />
      </SettingsGroup>
      <SettingsGroup label={t('settings.providers.custom.modelsCount', { count: s.models().length })}>
        <SettingsRow layout="stacked"><View class="flex-row flex-wrap justify-end gap-2">
          <SettingsActionButton label={t('settings.providers.custom.fetchModels')} disabled={creationLocked()} onPress={() => { void fetchModels(); }} />
          <SettingsActionButton testID="settings-provider-add-model" label={t('settings.providers.custom.addModel')} disabled={createLocked()} onPress={() => { if (state.current() && !createLocked()) setS({ editingID: null, edit: newModel() }); }} />
        </View></SettingsRow>
        <Each of={s.models()} key={m => m.id}>{m => <SettingsRow separated label={m().name || m().id} description={m().name ? m().id : undefined} labelDisabled={createLocked()} onLabelPress={() => { if (state.current() && !createLocked()) setS({ editingID: m().id, edit: { ...m() } }); }}>
          <SettingsActionButton label="−" accessibilityLabel={t('settings.providers.custom.removeModel')} disabled={createLocked()} onPress={() => { if (state.current() && !createLocked()) setS('models', s.models().filter(i => i.id !== m().id)); }} />
        </SettingsRow>}</Each>
      </SettingsGroup>
    </If>
    <If when={!!props.entity && !!currentProvider() && !s.edit()}>
      <SettingsIntegration integrationID={text(currentProvider()?.integrationID) || props.entity || ''} directory={props.directory} disabled={detailLocked()} onSaved={() => { void load(); }} />
      <If when={!!quotaProvider() && !!props.onManageQuotaCredentials && !s.removalStarted()}>
        <SettingsQuotaCredentials providerId={quotaProvider()!} providerName={quotaProviderName()} active={props.active === true} directory={props.directory} target={props.target}
          onManage={() => { const p = quotaProvider(); if (p && state.current() && props.active === true && !detailLocked()) props.onManageQuotaCredentials?.(p, quotaProviderName(), props.directory); }} />
      </If>
      <SettingsGroup label={t('settings.providers.custom.modelsCount', { count: providerModels().filter(([id]) => isAdded(id)).length })}>
        <SettingsRow layout="flush"><SettingsTextInput fullWidth testID="settings-provider-filter" accessibilityLabel={t('settings.providers.page.models.filterPlaceholder')} placeholder={t('settings.providers.page.models.filterPlaceholder')} bordered inputStyle={{ textAlign: 'left' }} value={s.filter()} onChange={next => setS('filter', next)} /></SettingsRow>
        <SettingsRow separated layout="stacked"><View class="flex-row flex-wrap justify-end gap-2">
          <SettingsActionButton testID="settings-provider-add-all" label={t('settings.providers.custom.addAllModels')} disabled={detailLocked() || providerModels().every(([id]) => isAdded(id))} onPress={() => { void setAdded(providerModels().map(([id]) => id), true); }} />
          <SettingsActionButton label={t('settings.providers.models.removeAll')} disabled={detailLocked() || !providerModels().some(([id]) => isAdded(id))} onPress={() => { void setAdded(providerModels().map(([id]) => id), false); }} />
        </View></SettingsRow>
        <Each of={visibleModels()} key={pair => pair[0]}>{pair => <SettingsRow separated layout="stacked">
          <View class="flex-row items-center gap-2">
            <Button testID={`settings-provider-edit-${pair()[0]}`} class={isDesktop() ? 'flex-1 min-w-0 gap-1 rounded-md px-1.5 py-1 hover:bg-accent' : 'flex-1 min-w-0 gap-1'} disabled={modelLocked() || s.removalStarted()} onPress={() => openModel(pair())}>
              <Text class="text-foreground">{text(record(pair()[1]).name) || pair()[0]}</Text>
              <Text class="text-xs text-muted-foreground">{pair()[0]}</Text>
              <Text class="text-xs text-muted-foreground">{modelDetails(pair()[1])}</Text>
            </Button>
            <Button testID={`settings-provider-toggle-${pair()[0]}`} class={settingsAction} disabled={detailLocked()} accessibilityLabel={t(isAdded(pair()[0]) ? 'settings.providers.custom.removeModel' : 'settings.providers.custom.addModel')} onPress={() => { void setAdded([pair()[0]], !isAdded(pair()[0])); }}><Text class="text-sm font-medium text-foreground">{isAdded(pair()[0]) ? '−' : '+'}</Text></Button>
          </View>
        </SettingsRow>}</Each>
        <If when={!visibleModels().length}><SettingsRow separated description={t('settings.providers.page.models.noModelsMatchFilter')} /></If>
        <If when={!!s.removedModel() && !isAdded(s.removedModel())}><SettingsRow separated description={t('settings.providers.models.removed', { name: s.removedModel() })}><SettingsActionButton label={t('settings.providers.models.undo')} disabled={detailLocked()} onPress={() => { void setAdded([s.removedModel()], true); }} /></SettingsRow></If>
      </SettingsGroup>
      <If when={s.modelSaved()}><SettingsActionButton label={t('settings.voice.volcengine.retry')} onPress={() => { void load(); }} /></If>
      <If when={!!removalHint()}><Text testID="settings-provider-delete-hint" class="text-sm text-muted-foreground">{removalHint()}</Text></If>
      <If when={s.removalMetadataFailed() || s.removalSnapshot()?.environment === true}><SettingsActionButton testID="settings-provider-delete-metadata-retry" label={t('settings.voice.volcengine.retry')} disabled={state.busy()} onPress={() => { void state.perform(loadRemoval); }} /></If>
    </If>
    <Sheet testID="settings-provider-model-sheet" open={!!s.edit()} closeOnSwipe={!state.busy()} closeOnEscape={!state.busy()} closeOnBackdropPress={!state.busy()} onOpenChange={e => { if (!e.open && !state.busy()) setS('edit', null); }} popupStyle={settingsCanvasStyle()} detents={[.85, 1]}>
      <SettingsEditorSheetHeader title={t('settings.providers.custom.editModel')} onClose={() => { if (!state.busy()) setS('edit', null); }} closeDisabled={state.busy()} actions={<SettingsConfirmButton testID="settings-provider-model-save" label={t('settings.plugins.page.action.save')} disabled={state.busy()} onPress={() => { void saveModel(); }} />} />
      <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
        <SettingsFeedback state={state} />
        <SettingsGroup>
          <SettingsInputRow testID="settings-provider-model-id" label={t('settings.providers.custom.modelId')} accessibilityLabel={t('settings.providers.custom.modelId')} value={s.edit()?.id || ''} disabled={!props.create || state.busy()} onChange={next => editValue('id', next)} />
          <SettingsInputRow testID="settings-model-name" label={t('settings.providers.custom.modelName')} accessibilityLabel={t('settings.providers.custom.modelName')} value={s.edit()?.name || ''} disabled={modelLocked()} separated onChange={next => editValue('name', next)} />
          <SettingsInputRow label={t('settings.providers.custom.context')} value={s.edit()?.context || ''} disabled={modelLocked()} separated onChange={next => editValue('context', next)} />
          <SettingsInputRow label={t('settings.providers.custom.output')} value={s.edit()?.output || ''} disabled={modelLocked()} separated onChange={next => editValue('output', next)} />
          <SettingsToggleRow label={t('settings.providers.custom.tools')} checked={s.edit()?.tools === true} disabled={modelLocked()} separated onChange={next => editValue('tools', next)} />
          <SettingsToggleRow label={t('settings.providers.custom.vision')} checked={s.edit()?.vision === true} disabled={modelLocked()} separated onChange={next => editValue('vision', next)} />
        </SettingsGroup>
      </Scroll>
    </Sheet>
  </Scroll>;
}
