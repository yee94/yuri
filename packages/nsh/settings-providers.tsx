import { cleanup, effect, platform, Scroll, signal, Text, token, untracked, View } from 'nsh';
import { AlertDialog, Button } from 'nsh/base';
import { Icon } from './Icon';
import { navigationIconActionClass } from './navigation-actions';
import { NativeSheet as Sheet } from './native-sheet';
import { t } from './i18n';
import { record, text, type Row } from './model';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { SettingsConfirmButton, SettingsEditorSheetHeader, SettingsPageActions, SettingsFeedback, SettingsField, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, SettingsToggleRow, settingsAction, settingsPageContent, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { readSettingsCollection, settingsObject, settingsRows, settingsProviderModelsPatch } from './settings-protocol';
import { customProviderProtocols, resolveCustomProviderURL } from '../web/shared/custom-provider-protocol';
import { SettingsIntegration } from './settings-integration';
import { createProviderRemoval, providerRemovalBlock, ProviderRemovalError, type ProviderRemovalSnapshot } from './settings-provider-removal';
import { SettingsQuotaCredentials } from './settings-quota-credentials';
import { quotaCredentialProviderFor } from './settings-quota-credentials-core';

type ModelDraft = { id: string; name: string; context: string; output: string; tools: boolean; vision: boolean };
const newModel = (): ModelDraft => ({ id: '', name: '', context: '', output: '', tools: true, vision: false });
const providerCatalogRevision = signal({ key: '', serial: 0 });
const providerTokenFormat = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
export function SettingsProviders(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; selectedEntity?: string }) {
  const isDesktop = () => platform?.desktop === true;
  const state = settingsPageLifetime(), providers = signal<Row[]>([]);

  const providerName = signal(''), baseURL = signal(''), apiKey = signal('');
  const protocol = signal(customProviderProtocols[0].package);
  const models = signal<ModelDraft[]>([]), edit = signal<ModelDraft | null>(null), editingID = signal<string | null>(null);
  const savedProvider = signal(''), modelSaved = signal(false);
  const creationID = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const publishCatalog = () => providerCatalogRevision.set({ key: revisionKey, serial: providerCatalogRevision().serial + 1 });
  let creationAttempted = false;
  const pendingModel = signal<{ draft: ModelDraft; id: string } | null>(null);
  const pendingVisibility = signal<{ modelIDs: string[]; added: boolean } | null>(null);
  const hiddenModels = signal<Row[]>([]), filter = signal(''), removedModel = signal('');
  const removalSnapshot = signal<ProviderRemovalSnapshot | null>(null), removalMetadataFailed = signal(false), removalStarted = signal(false);
  const initialOperation = state.operation();
  const removal = createProviderRemoval(initialOperation?.request ?? (async () => { throw new Error('Runtime changed'); }), { providerID: props.entity || '', directory: props.directory, current: initialOperation?.current ?? (() => false) });
  state.observeOperation(operation => { removal.replaceLane(operation); if (operation) void load(operation); });
  const revisionKey = `${state.identityKey}:${props.directory || ''}`;
  const currentProvider = () => providers().find(item => item.id === props.entity);
  const quotaProvider = () => quotaCredentialProviderFor(props.entity || '');
  const quotaProviderName = () => quotaProvider() === 'opencode-go' ? 'OpenCode Go' : quotaProvider() === 'ollama-cloud' ? 'Ollama Cloud' : 'Cursor';
  cleanup(() => apiKey.set(''));
  async function load(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (props.entity && removal.started()) { await state.perform(loadRemoval, operation); return; }
    await state.perform(async (operation) => {
      const rows = await readSettingsCollection(operation.request, 'providers', props.directory);
      const preferences = props.entity ? settingsObject(await operation.request('/api/config/settings')) : {};
      if (!operation.current()) return;
      adoptVisibility(preferences);
      hiddenModels.set(preferences.hiddenModels === undefined ? [] : settingsRows(preferences.hiddenModels));
      adoptCreation(rows); adoptModel(rows);
      providers.set(rows); state.ready.set(true);
      if (props.entity && !rows.some(item => item.id === props.entity)) throw new Error(t('common.unavailable'));
      if (props.entity) await loadRemoval(operation);
    }, operation);
  }
  async function loadRemoval(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    try {
      const snapshot = await removal.inspect();
      if (operation.current()) { removalSnapshot.set(snapshot); removalMetadataFailed.set(false); }
    } catch { if (operation.current()) removalMetadataFailed.set(true); }
  }
  void load();
  let seenRevision = providerCatalogRevision().serial;
  let refreshNeeded = false, previouslyActive = props.active === true;
  effect(() => {
    const next = providerCatalogRevision(), active = props.active === true, busy = state.busy(), current = state.current();
    if (!props.entity && !props.create && next.serial !== seenRevision && next.key === revisionKey || active && !previouslyActive) refreshNeeded = true;
    previouslyActive = active;
    if (refreshNeeded && !busy && current) {
      seenRevision = next.serial; refreshNeeded = false;
      untracked(() => { void load(); });
    }
  });
  const removalHint = () => removalMetadataFailed() ? t('settings.providers.page.toast.providerSourcesLoadFailed')
    : !removalSnapshot() ? ''
      : removalSnapshot()?.environment ? t('settings.providers.delete.environmentHint')
        : !removalStarted() && providerRemovalBlock(removalSnapshot()!) ? t('settings.providers.delete.runtimeHint') : '';
  async function deleteProvider(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async (operation) => {
      try {
        if (!removal.started()) {
          const consent = await removal.inspect();
          if (!operation.current()) return;
          removalSnapshot.set(consent); removalMetadataFailed.set(false);
          const block = providerRemovalBlock(consent);
          if (block) throw new ProviderRemovalError(block);
          const choice = await AlertDialog.show({ title: t('mobile.instances.delete'), description: t('settings.providers.delete.description'), actions: [
            { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
            { id: 'remove', label: t('settings.common.actions.delete'), role: 'destructive' },
          ] });
          if (choice.action !== 'remove' || !operation.current()) return;
          await removal.remove(consent);
        } else await removal.remove();
        if (!operation.current()) return;
        providerCatalogRevision.set({ key: revisionKey, serial: providerCatalogRevision().serial + 1 });
        props.onBack();
      } catch (error) {
        if (!operation.current()) return;
        removalStarted.set(removal.started());
        if (error instanceof ProviderRemovalError && error.reason === 'environment') {
          const previous = removalSnapshot(); if (previous) removalSnapshot.set({ ...previous, environment: true });
        }
        if (error instanceof ProviderRemovalError && error.reason === 'metadata') removalMetadataFailed.set(true);
        throw new Error(t(error instanceof ProviderRemovalError && error.reason === 'environment' ? 'settings.providers.delete.environmentHint'
          : error instanceof ProviderRemovalError && error.reason === 'unavailable' ? 'settings.providers.delete.unavailable'
            : 'settings.providers.delete.failed'));
      }
    }, operation);
  }
  const isAdded = (modelID: string) => !hiddenModels().some(item => item.providerID === props.entity && item.modelID === modelID);
  const providerModels = () => Object.entries(record(currentProvider()?.models));
  const visibleModels = () => providerModels().filter(([id, value]) => `${id} ${text(record(value).name)}`.toLocaleLowerCase().includes(filter().trim().toLocaleLowerCase()));
  const modelCapabilities = (value: unknown) => record(record(value).capabilities);
  const modelInput = (value: unknown) => { const input = modelCapabilities(value).input; return Array.isArray(input) ? input.filter((item): item is string => typeof item === 'string') : Object.keys(record(input)).filter(key => record(input)[key] === true); };
  const modelTools = (value: unknown) => { const capabilities = modelCapabilities(value); return capabilities.toolcall === true || capabilities.toolcall === undefined && capabilities.tools === true; };
  const modelDetails = (value: unknown) => {
    const row = record(value), capabilities = modelCapabilities(value), limit = record(row.limit);
    const tokens = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? providerTokenFormat.format(value) : '';
    return [modelTools(value) ? t('settings.providers.page.models.capability.toolCalling') : '', capabilities.reasoning === true ? t('settings.providers.page.models.capability.reasoning') : '', modelInput(value).includes('image') ? t('settings.providers.page.models.capability.imageInput') : '',
      tokens(limit.context) ? `${tokens(limit.context)} ${t('settings.providers.page.models.tokenBadge.context')}` : '', tokens(limit.output) ? `${tokens(limit.output)} ${t('settings.providers.page.models.tokenBadge.output')}` : ''].filter(Boolean).join(' · ');
  };
  function adoptCreation(rows: Row[]) {
    if (!creationAttempted || savedProvider()) return;
    if (!rows.some(row => row.id === creationID)) throw new Error(t('settings.providers.custom.refreshFailed'));
    savedProvider.set(creationID); apiKey.set(''); publishCatalog(); state.notice.set(t('settings.agents.page.toast.savedNextRequest'));
  }
  function adoptModel(rows: Row[]) {
    const pending = pendingModel(); if (!pending) return;
    const row = record(record(rows.find(item => item.id === props.entity)?.models)[pending.id]), limit = record(row.limit), draft = pending.draft;
    if (!(row.name === (draft.name.trim() || pending.id) && modelTools(row) === draft.tools && modelInput(row).includes('image') === draft.vision && (limit.context ?? null) === (draft.context ? Number(draft.context) : null) && (limit.output ?? null) === (draft.output ? Number(draft.output) : null))) throw new Error(t('settings.providers.custom.refreshFailed'));
    pendingModel.set(null); edit.set(null); modelSaved.set(false); publishCatalog();
  }
  function adoptVisibility(value: Row) {
    const pending = pendingVisibility(); if (!pending) return;
    const hidden = value.hiddenModels === undefined ? [] : settingsRows(value.hiddenModels);
    if (!pending.modelIDs.every(id => !hidden.some(item => item.providerID === props.entity && item.modelID === id) === pending.added)) throw new Error(t('settings.providers.custom.refreshFailed'));
    hiddenModels.set(hidden); removedModel.set(pending.added || pending.modelIDs.length !== 1 ? '' : pending.modelIDs[0] || ''); pendingVisibility.set(null);
  }
  async function setAdded(modelIDs: string[], added: boolean, operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (removal.started()) return;
    await state.perform(async (operation) => {
      const fresh = await operation.request('/api/config/settings');
      if (!operation.current()) return;
      if (pendingVisibility()) { adoptVisibility(settingsObject(fresh)); return; }
      const patch = settingsProviderModelsPatch(fresh, props.entity || '', modelIDs, added);
      pendingVisibility.set({ modelIDs: [...modelIDs], added });
      const result = await operation.transaction('/api/config/settings', 'PUT', patch);
      if (!operation.current()) return;
      if (!Array.isArray(result.hiddenModels)) throw new Error(t('settings.providers.custom.refreshFailed'));
      adoptVisibility(result);
    }, operation);
  }
  const endpoint = () => resolveCustomProviderURL(baseURL(), protocol(), models()[0]?.id);
  function editValue<K extends keyof ModelDraft>(key: K, next: ModelDraft[K]) { if (!state.current() || state.busy() || pendingModel()) return; const current = edit(); if (current) edit.set({ ...current, [key]: next }); }
  function validModel(model: ModelDraft) {
    if (!model.id.trim() || /\s/.test(model.id) || model.name.length > 1024 || (model.context && (!Number.isSafeInteger(Number(model.context)) || Number(model.context) < 1)) || (model.output && (!Number.isSafeInteger(Number(model.output)) || Number(model.output) < 1)) || (model.context && model.output && Number(model.output) > Number(model.context))) throw new Error(t('settings.providers.custom.invalidModel'));
    if (models().some(item => item.id === model.id && item.id !== editingID())) throw new Error(t('settings.providers.custom.invalidModels'));
  }
  async function saveModel(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (removal.started()) return;
    await state.perform(async (operation) => {
      if (pendingModel()) {
        const refreshed = await readSettingsCollection(operation.request, 'providers', props.directory);
        if (!operation.current()) return;
        adoptModel(refreshed); providers.set(refreshed); return;
      }
      const model = edit(); if (!model) return;
      validModel(model);
      if (!props.create) {
        const original = record(record(currentProvider()?.models)[editingID() || model.id]);
        pendingModel.set({ draft: { ...model }, id: editingID() || model.id });
        modelSaved.set(true);
        let receipt: Row;
        try {
          receipt = await operation.transaction('/api/config/providers/model', 'PUT', { directory: props.directory, providerId: props.entity, modelId: editingID(), name: model.name, tools: model.tools, vision: model.vision, inputModalities: modelInput(original), context: model.context ? Number(model.context) : null, output: model.output ? Number(model.output) : null });
        } catch (error) {
          const rejection = record(error);
          // This route maps its pre-write INVALID_MODEL to this exact HTTP response.
          if (operation.current() && rejection.status === 400 && (rejection.code === 'INVALID_MODEL' || rejection.message === 'HTTP 400: Unable to save provider model')) {
            pendingModel.set(null); modelSaved.set(false);
            throw new Error(t('settings.providers.custom.invalidModel'));
          }
          throw error;
        }
        if (!operation.current()) return;
        if (receipt.providerId !== props.entity || receipt.modelId !== (editingID() || model.id)) throw new Error(t('settings.providers.custom.refreshFailed'));
        modelSaved.set(true);
        state.notice.set(t('settings.agents.page.toast.savedNextRequest'));
        const refreshed = await readSettingsCollection(operation.request, 'providers', props.directory);
        if (!operation.current()) return;
        adoptModel(refreshed); providers.set(refreshed);
      } else {
        models.set(editingID() ? models().map(item => item.id === editingID() ? model : item) : [...models(), model]);
        edit.set(null); editingID.set(null);
      }
    }, operation);
  }
  async function saveProvider(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async (operation) => {
      if (savedProvider()) { props.onBack(); return; }
      if (creationAttempted) {
        const refreshed = await readSettingsCollection(operation.request, 'providers', props.directory);
        if (!operation.current()) return;
        adoptCreation(refreshed); providers.set(refreshed); return;
      }
      const resolved = endpoint();
      if (!resolved || !providerName().trim()) throw new Error(t('settings.providers.custom.saveFailed'));
      if (!models().length) throw new Error(t('settings.providers.custom.modelsEmpty'));
      if (new Set(models().map(model => model.id.trim())).size !== models().length) throw new Error(t('settings.providers.custom.invalidModels'));
      const config = { name: providerName().trim(), package: protocol(), settings: { baseURL: resolved.baseURL }, models: Object.fromEntries(models().map(model => [model.id.trim(), { ...(model.name.trim() ? { name: model.name.trim() } : {}), capabilities: { tools: model.tools, input: model.vision ? ['text', 'image'] : ['text'], output: ['text'] }, ...(model.context || model.output ? { limit: { ...(model.context ? { context: Number(model.context) } : {}), ...(model.output ? { output: Number(model.output) } : {}) } } : {}) }])) };
      creationAttempted = true;
      let result: Row;
      try { result = await operation.transaction('/api/config/providers/custom', 'POST', { providerId: creationID, config, ...(apiKey().trim() ? { apiKey: apiKey().trim() } : {}), directory: props.directory }); }
      catch (error) { if (operation.current() && (error instanceof Error && error.message === 'scope_required' || error && typeof error === 'object' && 'status' in error && error.status === 400)) creationAttempted = false; throw error; }
      if (!operation.current()) return;
      if (result.providerId !== creationID) throw new Error(t('settings.providers.custom.refreshFailed'));
      savedProvider.set(creationID); apiKey.set(''); publishCatalog();
      if (!savedProvider()) throw new Error(t('settings.providers.custom.refreshFailed'));
      state.notice.set(t('settings.agents.page.toast.savedNextRequest'));
    }, operation);
  }
  const creationLocked = () => state.busy() || creationAttempted || !!savedProvider();
  const changeCreation = (work: () => void) => { if (state.current() && !creationLocked()) work(); };
  const providerSearch = signal('');
  const visibleProviders = () => providers().filter(provider => `${text(provider.name)} ${text(provider.id)}`.toLowerCase().includes(providerSearch().trim().toLowerCase()));
  const createLocked = () => state.busy() || creationAttempted;
  const modelLocked = () => state.busy() || !!pendingModel();
  async function fetchModels() {
    if (creationAttempted || savedProvider()) return;
    await state.perform(async operation => {
      const resolved = endpoint();
      if (!resolved) throw new Error(t('settings.providers.custom.discoveryFailed'));
      const response = settingsObject(await operation.request('/api/config/providers/custom/models', 'POST', { package: protocol(), baseURL: resolved.baseURL, apiKey: apiKey() }));
      if (!operation.current()) return;
      const discovered = settingsRows(response.models);
      const existing = new Set(models().map(model => model.id));
      models.set([...models(), ...discovered.filter(item => !existing.has(text(item.id))).map(item => ({ ...newModel(), id: text(item.id), name: text(item.name), context: item.context ? String(item.context) : '', output: item.output ? String(item.output) : '' }))]);
    });
  }
  function openModel([id, item]: [string, unknown]) {
    if (!state.current() || state.busy() || removal.started() || pendingModel()) return;
    const row = record(item), limit = record(row.limit);
    editingID.set(id);
    edit.set({ id, name: text(row.name), context: limit.context ? String(limit.context) : '', output: limit.output ? String(limit.output) : '', tools: modelTools(row), vision: modelInput(row).includes('image') });
  }
  return <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="always">
    <If when={!!props.create && !edit()}>
      <SettingsPageActions register={props.registerHeader}><SettingsConfirmButton inNavigationBar={!!props.registerHeader} testID="settings-provider-save" label={t(savedProvider() ? 'gitView.common.done' : 'settings.plugins.page.action.save')} disabled={state.busy()} onPress={() => { void saveProvider(); }} /></SettingsPageActions>
    </If>
    <If when={!!props.entity && !!currentProvider() && !edit()}>
      <SettingsPageActions register={props.registerHeader}><Button testID="settings-provider-delete" class={isDesktop() ? 'size-7 rounded-md items-center justify-center hover:bg-accent active:bg-accent disabled:opacity-40' : navigationIconActionClass(props.registerHeader ? 'navigation' : 'sheet')}
        accessibilityLabel={t(removalStarted() ? 'settings.voice.volcengine.retry' : 'mobile.instances.delete')}
        disabled={state.busy() || !removalSnapshot() || !!removalHint()} onPress={() => { void deleteProvider(); }}><Icon name={removalStarted() ? 'refresh' : 'delete-bin'} size={isDesktop() ? 15 : 20} color={removalStarted() ? undefined : token('destructive')} /></Button></SettingsPageActions>
    </If>
    <SettingsFeedback state={state} retry={!state.ready() ? () => { void load(); } : undefined} />
    <If when={!props.entity && !props.create}>
      <SettingsField layout="flush"><SettingsTextInput fullWidth accessibilityLabel={t('settings.providers.page.connect.searchProvidersPlaceholder')}
        placeholder={t('settings.providers.page.connect.searchProvidersPlaceholder')} inputStyle={{ textAlign: 'left' }}
        bordered value={providerSearch()} onChange={next => providerSearch.set(next)} /></SettingsField>
      <SettingsGroup><SettingsRow label={t('settings.providers.custom.title')} onLabelPress={() => props.onOpen({ page: 'providers', create: true })} /></SettingsGroup>
      <If when={state.ready()}><SettingsGroup label={t('settings.page.providers.title')}>
        <Each of={visibleProviders()} key={provider => text(provider.id)}>{(provider, index) => <SettingsRow separated={index() > 0}
          label={text(provider().name) || text(provider().id)} description={text(provider().id)}
          labelPressed={isDesktop() && props.selectedEntity === text(provider().id)}
          onLabelPress={() => props.onOpen({ page: 'providers', entity: text(provider().id) })} />}</Each>
        <If when={!visibleProviders().length}>
          <SettingsRow description={t(providers().length ? 'settings.providers.page.connect.noProvidersFound' : 'settings.providers.sidebar.empty.description')} />
        </If>
      </SettingsGroup></If>
    </If>
    <If when={!!props.create && !edit()}>
      <SettingsGroup label={t('settings.providers.custom.title')}>
        <SettingsRow label={t('settings.providers.custom.protocol')}>
          <SettingsSelect label={t('settings.providers.custom.protocol')} value={protocol()} items={customProviderProtocols.map(item => ({ value: item.package, title: item.label }))} disabled={creationLocked()} onChange={next => changeCreation(() => protocol.set(next))} />
        </SettingsRow>
        <SettingsRow label={t('settings.providers.custom.name')} separated>
          <SettingsTextInput testID="settings-provider-name" accessibilityLabel={t('settings.providers.custom.name')} value={providerName()} disabled={creationLocked()} autoCapitalize="none" autoCorrect={false} onChange={next => changeCreation(() => providerName.set(next))} />
        </SettingsRow>
        <SettingsRow label={t('settings.providers.custom.baseURL')} separated
          description={endpoint() ? t(endpoint()?.inferredVersion ? 'settings.providers.custom.urlAuto' : 'settings.providers.custom.urlExact', { url: endpoint()?.requestURL || '' }) : undefined}>
          <SettingsTextInput testID="settings-provider-url" accessibilityLabel={t('settings.providers.custom.baseURL')} value={baseURL()} disabled={creationLocked()} autoCapitalize="none" autoCorrect={false} onChange={next => changeCreation(() => baseURL.set(next))} />
        </SettingsRow>
        <SettingsRow label={t('settings.voice.page.field.apiKey')} separated>
          <SettingsTextInput accessibilityLabel={t('settings.voice.page.field.apiKey')} value={apiKey()} masked disabled={creationLocked()} autoCapitalize="none" autoCorrect={false} onChange={next => changeCreation(() => apiKey.set(next))} />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup label={t('settings.providers.custom.modelsCount', { count: models().length })}>
        <SettingsRow>
          <View class="flex-row flex-wrap justify-end gap-2">
            <Button class={settingsAction} disabled={creationLocked()} onPress={() => { void fetchModels(); }}><Text class="text-foreground">{t('settings.providers.custom.fetchModels')}</Text></Button>
            <Button testID="settings-provider-add-model" class={settingsAction} disabled={createLocked()} onPress={() => { if (!state.current() || createLocked()) return; editingID.set(null); edit.set(newModel()); }}><Text class="text-foreground">{t('settings.providers.custom.addModel')}</Text></Button>
          </View>
        </SettingsRow>
        <Each of={models()} key={model => model.id}>{model => <SettingsRow separated label={model().name || model().id} description={model().name ? model().id : undefined}
          labelDisabled={createLocked()} onLabelPress={() => { if (!state.current() || createLocked()) return; editingID.set(model().id); edit.set({ ...model() }); }}>
          <Button class={settingsAction} accessibilityLabel={t('settings.providers.custom.removeModel')} disabled={createLocked()} onPress={() => { if (!state.current() || createLocked()) return; models.set(models().filter(item => item.id !== model().id)); }}><Text class="text-foreground">−</Text></Button>
        </SettingsRow>}</Each>
      </SettingsGroup>
    </If>
    <If when={!!props.entity && !!currentProvider() && !edit()}>
      <SettingsIntegration integrationID={text(currentProvider()?.integrationID) || props.entity || ''} directory={props.directory} disabled={state.busy() || removalStarted()} onSaved={() => { void load(); }} />
      <If when={!!quotaProvider() && !!props.onManageQuotaCredentials && !removalStarted()}>
        <SettingsQuotaCredentials providerId={quotaProvider()!} providerName={quotaProviderName()} active={props.active === true} directory={props.directory} target={props.target}
          onManage={() => { const provider = quotaProvider(); if (provider && state.current() && props.active === true && !state.busy() && !removalStarted()) props.onManageQuotaCredentials?.(provider, quotaProviderName(), props.directory); }} />
      </If>
      <SettingsGroup label={t('settings.providers.custom.modelsCount', { count: providerModels().filter(([id]) => isAdded(id)).length })}>
        <SettingsRow layout="flush"><SettingsTextInput fullWidth testID="settings-provider-filter" accessibilityLabel={t('settings.providers.page.models.filterPlaceholder')}
          placeholder={t('settings.providers.page.models.filterPlaceholder')} bordered inputStyle={{ textAlign: 'left' }} value={filter()} onChange={next => filter.set(next)} /></SettingsRow>
        <SettingsRow separated><View class="flex-row flex-wrap justify-end gap-2">
          <Button testID="settings-provider-add-all" class={settingsAction} disabled={state.busy() || removalStarted() || providerModels().every(([id]) => isAdded(id))} onPress={() => { void setAdded(providerModels().map(([id]) => id), true); }}><Text class="text-foreground">{t('settings.providers.custom.addAllModels')}</Text></Button>
          <Button class={settingsAction} disabled={state.busy() || removalStarted() || !providerModels().some(([id]) => isAdded(id))} onPress={() => { void setAdded(providerModels().map(([id]) => id), false); }}><Text class="text-foreground">{t('settings.providers.models.removeAll')}</Text></Button>
        </View></SettingsRow>
        <Each of={visibleModels()} key={pair => pair[0]}>{pair => <SettingsRow separated layout="stacked">
          <View class="flex-row items-center gap-2">
            <Button testID={`settings-provider-edit-${pair()[0]}`} class={isDesktop() ? 'flex-1 min-w-0 gap-1 rounded-md px-1.5 py-1 hover:bg-accent' : 'flex-1 min-w-0 gap-1'} disabled={modelLocked() || removalStarted()} onPress={() => openModel(pair())}>
              <Text class="text-foreground">{text(record(pair()[1]).name) || pair()[0]}</Text>
              <Text class="text-xs text-muted-foreground">{pair()[0]}</Text>
              <Text class="text-xs text-muted-foreground">{modelDetails(pair()[1])}</Text>
            </Button>
            <Button testID={`settings-provider-toggle-${pair()[0]}`} class={settingsAction} disabled={state.busy() || removalStarted()} accessibilityLabel={t(isAdded(pair()[0]) ? 'settings.providers.custom.removeModel' : 'settings.providers.custom.addModel')} onPress={() => { void setAdded([pair()[0]], !isAdded(pair()[0])); }}><Text class="text-foreground">{isAdded(pair()[0]) ? '−' : '+'}</Text></Button>
          </View>
        </SettingsRow>}</Each>
        <If when={!visibleModels().length}><SettingsRow separated description={t('settings.providers.page.models.noModelsMatchFilter')} /></If>
        <If when={!!removedModel() && !isAdded(removedModel())}><SettingsRow separated description={t('settings.providers.models.removed', { name: removedModel() })}><Button class={settingsAction} disabled={state.busy() || removalStarted()} onPress={() => { void setAdded([removedModel()], true); }}><Text class="text-foreground">{t('settings.providers.models.undo')}</Text></Button></SettingsRow></If>
      </SettingsGroup>
      <If when={modelSaved()}><Button class={settingsAction} onPress={() => { void load(); }}><Text class="text-foreground">{t('settings.voice.volcengine.retry')}</Text></Button></If>
      <If when={!!removalHint()}><Text testID="settings-provider-delete-hint" class="text-sm text-muted-foreground">{removalHint()}</Text></If>
      <If when={removalMetadataFailed() || removalSnapshot()?.environment === true}><Button testID="settings-provider-delete-metadata-retry" class={settingsAction} disabled={state.busy()} onPress={() => { void state.perform(loadRemoval); }}><Text class="text-foreground">{t('settings.voice.volcengine.retry')}</Text></Button></If>
    </If>
    <Sheet testID="settings-provider-model-sheet" open={!!edit()} closeOnSwipe={!state.busy()} closeOnEscape={!state.busy()} closeOnBackdropPress={!state.busy()} onOpenChange={event => { if (!event.open && !state.busy()) edit.set(null); }} popupClass="bg-background" detents={[.85, 1]}>
      <SettingsEditorSheetHeader title={t('settings.providers.custom.editModel')} onClose={() => { if (!state.busy()) edit.set(null); }} closeDisabled={state.busy()}
        actions={<SettingsConfirmButton testID="settings-provider-model-save" label={t('settings.plugins.page.action.save')} disabled={state.busy()} onPress={() => { void saveModel(); }} />} />
      <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
      <SettingsFeedback state={state} />
      <SettingsGroup>
        <SettingsRow label={t('settings.providers.custom.modelId')}>
          <SettingsTextInput testID="settings-provider-model-id" accessibilityLabel={t('settings.providers.custom.modelId')} value={edit()?.id || ''} disabled={!props.create || state.busy()} autoCapitalize="none" autoCorrect={false} onChange={next => editValue('id', next)} />
        </SettingsRow>
        <SettingsRow label={t('settings.providers.custom.modelName')} separated>
          <SettingsTextInput testID="settings-model-name" accessibilityLabel={t('settings.providers.custom.modelName')} value={edit()?.name || ''} disabled={modelLocked()} autoCapitalize="none" autoCorrect={false} onChange={next => editValue('name', next)} />
        </SettingsRow>
        <SettingsRow label={t('settings.providers.custom.context')} separated>
          <SettingsTextInput accessibilityLabel={t('settings.providers.custom.context')} value={edit()?.context || ''} disabled={modelLocked()} autoCapitalize="none" autoCorrect={false} onChange={next => editValue('context', next)} />
        </SettingsRow>
        <SettingsRow label={t('settings.providers.custom.output')} separated>
          <SettingsTextInput accessibilityLabel={t('settings.providers.custom.output')} value={edit()?.output || ''} disabled={modelLocked()} autoCapitalize="none" autoCorrect={false} onChange={next => editValue('output', next)} />
        </SettingsRow>
        <SettingsToggleRow label={t('settings.providers.custom.tools')} checked={edit()?.tools === true} disabled={modelLocked()} separated onChange={next => editValue('tools', next)} />
        <SettingsToggleRow label={t('settings.providers.custom.vision')} checked={edit()?.vision === true} disabled={modelLocked()} separated onChange={next => editValue('vision', next)} />
      </SettingsGroup>
    </Scroll></Sheet>
  </Scroll>;
}
