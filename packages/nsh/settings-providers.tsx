import { cleanup, effect, platform, Scroll, Text, untracked, View } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button, Input } from 'nsh/base';
import { Icon } from './Icon';
import { nativeDensity } from './appearance';
import { NativeModelLogo } from './chat-identity';
import { NativeProviderLogo } from './provider-logo';
import { NativeSheet as Sheet } from './native-sheet';
import { effectiveLocale, t } from './i18n';
import { record, text, type Row } from './model';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { confirmDiscardChanges, confirmSettingsAction, createStore, SettingsActionButton, SettingsConfirmButton, SettingsEditorSheetHeader, SettingsFeedback, SettingsGroup, SettingsHeaderIconButton, SettingsInputRow, SettingsPageActions, SettingsRow, SettingsSelectRow, SettingsTextInput, SettingsToggleRow, SettingsValue, settingsCanvasStyle, settingsPageContent, settingsPageLifetime, settingsPalette, settingsRowColumnsGeometry, settingsRowGeometry, settingsSearchSurfaceStyle, settingsType, settingsWideSurface, useSettingsInvalidation, type SettingsOperation } from './settings-controls';
import { providerStartupErrorKey, readSettingsCollection, scopedSettingsPath, settingsObject, settingsProviderModelsPatch, settingsRows } from './settings-protocol';
import { customProviderProtocols, resolveCustomProviderURL } from '../web/shared/custom-provider-protocol';
import { isBlockedProviderId } from '../ui/src/lib/opencode/blockedProviders';
import { SettingsIntegration } from './settings-integration';
import { createProviderRemoval, providerRemovalBlock, ProviderRemovalError, type ProviderRemovalSnapshot } from './settings-provider-removal';
import { SettingsQuotaCredentials } from './settings-quota-credentials';
import { quotaCredentialProviderFor } from './settings-quota-credentials-core';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';

type ModelDraft = { id: string; name: string; context: string; output: string; tools: boolean; vision: boolean };
type ProviderSourceEntry = {
  auth?: { exists?: boolean; type?: string };
  user?: { exists?: boolean; path?: string | null };
  project?: { exists?: boolean; path?: string | null };
  custom?: { exists?: boolean; path?: string | null };
  files?: Array<{ scope?: string; path?: string }>;
  origin?: string;
};
type IntegrationEntry = {
  id: string;
  name?: string;
  methods: Row[];
  connections: Row[];
};

const ADD_PROVIDER_ENTITY = '__add__';
const CUSTOM_PROVIDER_SELECTION = '__custom__';
const MAX_VISIBLE_MODELS = 100;

const newModel = (): ModelDraft => ({ id: '', name: '', context: '', output: '', tools: true, vision: false });
const tokenFormatCache = new Map<string, Intl.NumberFormat>();
const formatTokens = (v: unknown, localized: boolean): string => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '';
  if (v === 0) return '0';
  let loc = 'en-US';
  if (localized) {
    try { loc = effectiveLocale() || 'en-US'; } catch { loc = 'en-US'; }
  }
  let fmt = tokenFormatCache.get(loc);
  if (!fmt) {
    fmt = new Intl.NumberFormat(loc, { notation: 'compact', compactDisplay: 'short', maximumFractionDigits: 1, minimumFractionDigits: 0 });
    tokenFormatCache.set(loc, fmt);
  }
  const formatted = fmt.format(v);
  return formatted.endsWith('.0') ? formatted.slice(0, -2) : formatted;
};
const modelCaps = (v: unknown) => record(record(v).capabilities);
const modelInput = (v: unknown) => { const i = modelCaps(v).input; return Array.isArray(i) ? i.filter((x): x is string => typeof x === 'string') : Object.keys(record(i)).filter(k => record(i)[k] === true); };
const modelTools = (v: unknown) => { const c = modelCaps(v); return c.toolcall === true || (c.toolcall === undefined && c.tools === true); };
const QUOTA_NAMES = { 'opencode-go': 'OpenCode Go', 'ollama-cloud': 'Ollama Cloud', cursor: 'Cursor' } as const;

function parseSourcesMap(raw: unknown): Record<string, ProviderSourceEntry> {
  const obj = record(raw);
  const out: Record<string, ProviderSourceEntry> = {};
  for (const [key, val] of Object.entries(obj)) {
    const entry = record(val);
    if (entry.origin !== undefined || Array.isArray(entry.files) || entry.auth !== undefined || entry.user !== undefined || entry.project !== undefined) {
      out[key] = entry as ProviderSourceEntry;
    }
  }
  return out;
}

function parseIntegrations(raw: unknown): IntegrationEntry[] {
  const list = Array.isArray(raw) ? raw : record(raw).data;
  if (!Array.isArray(list)) return [];
  const out: IntegrationEntry[] = [];
  for (const item of list) {
    const row = record(item);
    const id = text(row.id);
    if (!id) continue;
    out.push({
      id,
      name: text(row.name) || undefined,
      methods: Array.isArray(row.methods) ? row.methods.filter((m): m is Row => !!m && typeof m === 'object' && !Array.isArray(m)) : [],
      connections: Array.isArray(row.connections) ? row.connections.filter((c): c is Row => !!c && typeof c === 'object' && !Array.isArray(c)) : [],
    });
  }
  return out;
}

function authSummary(source: ProviderSourceEntry | undefined, integration: IntegrationEntry | undefined, consoleIntegration?: IntegrationEntry): { account: boolean; label: I18nKey } {
  const hasOAuthConn = (entry: IntegrationEntry | undefined) =>
    (entry?.connections ?? []).some(c => c.type === 'credential' && c.method === 'oauth');
  const account = hasOAuthConn(integration)
    || hasOAuthConn(consoleIntegration)
    || source?.auth?.type === 'oauth'
    || source?.auth?.type === 'external';
  if (account) return { account: true, label: 'settings.providers.auth.account' };
  const hasKey = source?.auth?.type === 'api'
    || (integration?.connections ?? []).some(c => c.type === 'credential' && (c.method === 'key' || c.method === 'api'));
  if (hasKey) return { account: false, label: 'settings.providers.page.auth.apiKeyLabel' };
  const hasEnv = source?.auth?.type === 'env'
    || (integration?.connections ?? []).some(c => c.type === 'env');
  if (hasEnv) return { account: false, label: 'settings.providers.auth.environment' };
  return { account: false, label: 'settings.providers.auth.managed' };
}

function formatConfiguredSource(source: ProviderSourceEntry | undefined, loading: boolean, failed: boolean): string {
  if (!source) {
    return t(failed ? 'settings.providers.page.toast.providerSourcesLoadFailed' : loading ? 'settings.providers.page.state.loading' : 'settings.providers.page.connectionDetails.noActiveSource');
  }
  if (source.origin === 'runtime') return t('settings.providers.source.runtime');
  if (source.origin === 'builtin') return t('settings.providers.source.builtin');
  const files = Array.isArray(source.files) ? source.files : [];
  if (!files.length) return t('settings.providers.page.connectionDetails.noActiveSource');
  return files.map(file => {
    const scopeKey: I18nKey = file.scope === 'project'
      ? 'settings.providers.page.connectionDetails.source.projectConfig'
      : file.scope === 'custom'
        ? 'settings.providers.page.connectionDetails.source.customConfig'
        : 'settings.providers.page.connectionDetails.source.userConfig';
    const base = (file.path || '').split(/[\\/]/).pop() || '';
    return base ? `${t(scopeKey)} / ${base}` : t(scopeKey);
  }).join(', ');
}

function integrationMethodsSummary(methods: readonly Row[]): string {
  const labels = new Set<string>();
  for (const method of methods) {
    const label = text(method.label) || text(method.name);
    if (label) { labels.add(label); continue; }
    const kind = text(method.type);
    labels.add(t(
      kind === 'oauth' ? 'settings.providers.auth.account'
        : kind === 'key' || kind === 'api' ? 'settings.providers.page.auth.apiKeyLabel'
          : kind === 'env' ? 'settings.providers.auth.environment'
            : 'settings.providers.auth.managed',
    ));
  }
  return [...labels].join(' / ') || t('settings.providers.auth.managed');
}

export function SettingsProviders(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; selectedEntity?: string; onSetupConnected?: () => void; onSetupOpenCode?: () => void }) {
  const isDesktop = () => { try { return platform?.desktop === true; } catch { return false; } };
  const isAddMode = () => props.entity === ADD_PROVIDER_ENTITY || (!!props.onSetupConnected && !props.create);
  const isDetailMode = () => !!props.entity && props.entity !== ADD_PROVIDER_ENTITY;
  const isListMode = () => !props.entity && !props.create && !isAddMode();
  const state = settingsPageLifetime();
  const [s, setS] = createStore({
    providers: [] as Row[], providerName: '', baseURL: '', apiKey: '', protocol: customProviderProtocols[0].package,
    models: [] as ModelDraft[], edit: null as ModelDraft | null, editingID: null as string | null,
    savedProvider: '', modelSaved: false, hiddenModels: [] as Row[], filter: '', providerSearch: '', removedModel: '',
    pendingModel: null as { draft: ModelDraft; id: string } | null, pendingVisibility: null as { modelIDs: string[]; added: boolean } | null,
    removalSnapshot: null as ProviderRemovalSnapshot | null, removalMetadataFailed: false, removalStarted: false,
    sources: {} as Record<string, ProviderSourceEntry>, sourcesLoaded: false, sourcesFailed: false,
    integrations: [] as IntegrationEntry[], integrationsLoaded: false, integrationsFailed: false,
    showAuth: false, connectSearch: '', candidateId: '' as string,
    searchFocused: false, connectSearchFocused: false,
  });
  const creationID = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let creationAttempted = false;
  const initOp = state.operation();
  const removal = createProviderRemoval(initOp?.request ?? (async () => { throw new Error('Runtime changed'); }), { providerID: isDetailMode() ? (props.entity || '') : '', directory: props.directory, current: initOp?.current ?? (() => false) });
  state.observeOperation(op => { removal.replaceLane(op); if (op) void load(op); });
  const publishCatalog = useSettingsInvalidation({ key: ['settings-providers', state.identityKey, props.directory || ''], enabled: () => isListMode(), active: () => props.active === true, refreshOnActivate: true, busy: state.busy, current: state.current, onRefresh: () => { void load(); } });
  const currentProvider = () => isDetailMode() ? s.providers().find(i => i.id === props.entity) : undefined;
  const quotaProvider = () => isDetailMode() ? quotaCredentialProviderFor(props.entity || '') : null;
  const quotaProviderName = () => quotaProvider() ? QUOTA_NAMES[quotaProvider()!] : 'Cursor';
  const detailLocked = () => state.busy() || s.removalStarted(), creationLocked = () => state.busy() || creationAttempted || !!s.savedProvider();
  const createLocked = () => state.busy() || creationAttempted, modelLocked = () => state.busy() || !!s.pendingModel();
  const changeCreation = (work: () => void) => { if (state.current() && !creationLocked()) work(); };
  const run = (work: (op: SettingsOperation) => Promise<void>, op: SettingsOperation | null = state.operation()) => op?.current() ? state.perform(work, op) : Promise.resolve();
  cleanup(() => setS('apiKey', ''));

  if ((isDesktop() || settingsWideSurface()) && props.onCollectionDirectory) {
    const scopeSwitchLocked = () => state.busy() || s.removalStarted() || s.pendingModel() || s.pendingVisibility() || s.showAuth() || creationAttempted && !s.savedProvider();
    const dirty = () => Boolean(s.edit() || props.create && !s.savedProvider());
    const changeDirectory = async (directory?: string) => {
      const op = state.operation();
      if (directory === props.directory || !op?.current() || scopeSwitchLocked()) return;
      if (dirty() && !(await confirmDiscardChanges({ current: op.current }))) return;
      if (op.current() && !scopeSwitchLocked()) props.onCollectionDirectory?.(directory, { page: 'providers', directory });
    };
    effect(() => {
      const canSwitch = !scopeSwitchLocked();
      const hasCandidate = !isDesktop() && isAddMode() && !!s.candidateId();
      untracked(() => props.onCollectionNavigation?.({
        blocked: !canSwitch || hasCandidate,
        back: () => { if (hasCandidate) setS('candidateId', ''); else props.onBack(); },
        changeDirectory: canSwitch ? next => { void changeDirectory(next); } : undefined,
      }));
    });
  } else if (!isDesktop() && isAddMode() && props.onCollectionNavigation) {
    effect(() => {
      const hasCandidate = !!s.candidateId();
      untracked(() => props.onCollectionNavigation?.({ blocked: hasCandidate, back: () => { if (s.candidateId()) setS('candidateId', ''); } }));
    });
  }

  const locationQuery = () => props.directory ? `?location%5Bdirectory%5D=${encodeURIComponent(props.directory)}` : '';

  async function loadSourcesQuiet(op: SettingsOperation) {
    try {
      const raw = await op.request(scopedSettingsPath('/api/config/providers/sources', props.directory));
      if (!op.current()) return;
      setS({ sources: parseSourcesMap(raw), sourcesLoaded: true, sourcesFailed: false });
    } catch {
      if (op.current()) setS({ sourcesLoaded: true, sourcesFailed: true });
    }
  }

  async function loadIntegrationsQuiet(op: SettingsOperation) {
    try {
      const raw = await op.request(`/api/integration${locationQuery()}`);
      if (!op.current()) return;
      const integrations = parseIntegrations(raw);
      if (props.onSetupConnected) {
        for (const entry of integrations) entry.methods = entry.methods.filter(method => method.type !== 'env');
      }
      setS({ integrations, integrationsLoaded: true, integrationsFailed: false });
    } catch (error) {
      if (!op.current()) return;
      setS({ integrationsLoaded: true, integrationsFailed: true });
      const startupError = providerStartupErrorKey(error);
      if (props.onSetupConnected && startupError) state.error.set(t(startupError));
    }
  }

  async function loadRemoval(op: SettingsOperation | null = state.operation()) {
    if (!op?.current() || !isDetailMode()) return;
    try {
      const snapshot = await removal.inspect();
      if (!op.current()) return;
      const nextSources = snapshot.source && props.entity
        ? { ...s.sources(), [props.entity]: snapshot.source as ProviderSourceEntry }
        : s.sources();
      const nextIntegrations: IntegrationEntry[] = [];
      if (snapshot.connections) {
        nextIntegrations.push({ id: snapshot.integrationID, methods: [], connections: snapshot.connections });
      }
      if (snapshot.consoleConnections && snapshot.integrationID !== 'opencode') {
        nextIntegrations.push({ id: 'opencode', methods: [], connections: snapshot.consoleConnections });
      }
      setS({
        removalSnapshot: snapshot,
        removalMetadataFailed: false,
        sources: nextSources,
        sourcesLoaded: true,
        sourcesFailed: false,
        ...(nextIntegrations.length ? { integrations: nextIntegrations, integrationsLoaded: true, integrationsFailed: false } : { integrationsLoaded: true }),
      });
    }
    catch {
      if (op.current()) setS({ removalMetadataFailed: true, sourcesLoaded: true, sourcesFailed: true, integrationsLoaded: true });
    }
  }
  const load = (operation: SettingsOperation | null = state.operation()) => isDetailMode() && removal.started() ? run(loadRemoval, operation) : run(async op => {
    if (isAddMode()) {
      if (props.onSetupConnected) {
        await loadIntegrationsQuiet(op);
        return;
      }
      const [rows] = await Promise.all([
        readSettingsCollection(op.request, 'providers', props.directory).catch(() => [] as Row[]),
        loadIntegrationsQuiet(op),
      ]);
      if (!op.current()) return;
      setS('providers', rows);
      state.ready.set(true);
      return;
    }
    const rows = await readSettingsCollection(op.request, 'providers', props.directory).catch(error => {
      const startupError = providerStartupErrorKey(error);
      if (isDesktop() && startupError) throw new Error(t(startupError));
      throw error;
    });
    const prefs = isDetailMode() ? settingsObject(await op.request('/api/config/settings')) : {};
    if (!op.current()) return;
    adoptVisibility(prefs); setS('hiddenModels', prefs.hiddenModels === undefined ? [] : settingsRows(prefs.hiddenModels));
    adoptCreation(rows); adoptModel(rows); setS('providers', rows); state.ready.set(true);
    if (isDetailMode() && !rows.some(i => i.id === props.entity)) throw new Error(t('common.unavailable'));
    if (isDetailMode()) {
      await loadRemoval(op);
    } else if (isListMode() && op.current()) {
      void loadSourcesQuiet(op);
    }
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
  const addedCount = () => providerModels().filter(([id]) => isAdded(id)).length;
  const visibleModels = () => {
    const q = s.filter().trim().toLocaleLowerCase();
    const list = providerModels().filter(([id, v]) => !q || `${id} ${text(record(v).name)}`.toLocaleLowerCase().includes(q));
    return list.sort((a, b) => Number(!isAdded(a[0])) - Number(!isAdded(b[0])));
  };
  const visibleProviders = () => {
    const q = s.providerSearch().trim().toLowerCase();
    return s.providers().filter(p => !isBlockedProviderId(text(p.id)) && (!q || `${text(p.name)} ${text(p.id)}`.toLowerCase().includes(q)));
  };
  const userProviders = () => visibleProviders().filter(p => !s.sources()[text(p.id)]?.project?.exists);
  const projectProviders = () => visibleProviders().filter(p => s.sources()[text(p.id)]?.project?.exists === true);
  const unconnectedIntegrations = () => {
    const q = s.connectSearch().trim().toLowerCase();
    return s.integrations()
      .filter(entry => !entry.id.startsWith('mcp_') && !isBlockedProviderId(entry.id) && entry.connections.length === 0)
      .filter(entry => !q || `${entry.name || ''} ${entry.id}`.toLowerCase().includes(q))
      .sort((a, b) => (a.name || a.id).toLowerCase().localeCompare((b.name || b.id).toLowerCase()));
  };
  const unconnectedPairs = () => {
    const list = unconnectedIntegrations();
    const pairs: Array<[IntegrationEntry, IntegrationEntry | null]> = [];
    for (let i = 0; i < list.length; i += 2) {
      pairs.push([list[i]!, list[i + 1] ?? null]);
    }
    return pairs;
  };
  const currentSource = () => (props.entity ? s.sources()[props.entity] : undefined);
  const currentIntegration = () => {
    const iid = text(currentProvider()?.integrationID) || props.entity || '';
    return s.integrations().find(entry => entry.id === iid);
  };
  const consoleIntegration = () => props.entity === 'opencode-go' ? s.integrations().find(entry => entry.id === 'opencode') : undefined;
  const currentAuth = () => authSummary(currentSource(), currentIntegration(), consoleIntegration());
  const modelLimitsText = (val: unknown, localized: boolean) => {
    const limit = record(record(val).limit);
    const ctx = formatTokens(limit.context, localized);
    const out = formatTokens(limit.output, localized);
    return [
      ctx && `${ctx} ${t('settings.providers.page.models.tokenBadge.context')}`,
      out && `${out} ${t('settings.providers.page.models.tokenBadge.output')}`,
    ].filter(Boolean).join(' · ');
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
    if (props.onSetupConnected) { props.onSetupConnected(); return; }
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

  const handleConnectedCandidate = async (candidateID: string) => {
    publishCatalog();
    if (props.onSetupConnected) { props.onSetupConnected(); return; }
    const op = state.operation();
    if (!op?.current()) return;
    try {
      const refreshed = await readSettingsCollection(op.request, 'providers', props.directory);
      if (!op.current()) return;
      setS('providers', refreshed);
      const matched = refreshed.find(item => text(item.id) === candidateID || text(item.integrationID) === candidateID);
      setS('candidateId', '');
      if (matched) {
        props.onOpen({ page: 'providers', entity: text(matched.id), directory: props.directory });
        return;
      }
      await loadIntegrationsQuiet(op);
    } catch {
      if (op.current()) void load(op);
    }
  };

  const p = () => desktopPalette();
  const mp = () => settingsPalette();
  const isDark = () => { try { return typeof colorScheme === 'function' ? colorScheme() === 'dark' : false; } catch { return false; } };

  const renderMobileProviderRow = (prov: () => Row, index: () => number) => {
    const id = () => text(prov().id);
    const name = () => text(prov().name) || id();
    const count = () => Object.keys(record(prov().models)).length;
    const subtitle = () => t(authSummary(s.sources()[id()], undefined).label);
    const wide = () => settingsWideSurface();
    const selected = () => wide() && props.selectedEntity === id();
    return (
      <SettingsRow layout="flush" separated={index() > 0} dividerInset={wide() ? 0 : nativeDensity().settings.navigationDividerInset}>
        <Button
          testID={`settings-provider-item-${id()}`}
          class="w-full active:bg-accent"
          style={selected() ? { backgroundColor: token('accent') } : undefined}
          accessibilityLabel={name()}
          onPress={() => props.onOpen({ page: 'providers', entity: id(), directory: props.directory })}
        >
          <View class="flex-row items-center min-w-0" style={{ ...settingsRowGeometry(), ...settingsRowColumnsGeometry() }}>
            <NativeProviderLogo providerID={id()} size={wide() ? 22 : 28} />
            <View class="flex-1 min-w-0" style={{ gap: nativeDensity().settings.rowCopy.gap }}>
              <Text style={{ ...settingsType('label'), fontWeight: selected() ? '500' : '400', color: mp().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {name()}
              </Text>
              <Text style={{ ...settingsType('helper'), color: mp().secondaryLabel, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {subtitle()}
              </Text>
            </View>
            <Text class="shrink-0" style={{ ...settingsType('helper'), color: mp().value, fontVariant: ['tabular-nums'] }}>
              {String(count())}
            </Text>
            <Icon name="arrow-right-s" size={16} color={mp().chevron} />
          </View>
        </Button>
      </SettingsRow>
    );
  };

  const renderMobileModelRow = (pair: () => [string, unknown], index: () => number) => {
    const id = () => pair()[0];
    const value = () => pair()[1];
    const added = () => isAdded(id());
    const displayName = () => text(record(value()).name) || id();
    const limits = () => modelLimitsText(value(), false);
    const caps = () => modelCaps(value());
    const hasTools = () => modelTools(value());
    const hasReasoning = () => caps().reasoning === true;
    const hasImage = () => modelInput(value()).includes('image');
    const hasAnyCap = () => hasTools() || hasReasoning() || hasImage();
    const wide = () => settingsWideSurface();
    return (
      <SettingsRow separated={index() >= 0} layout="flush" dividerInset={wide() ? 14 : nativeDensity().settings.navigationDividerInset}>
        <View class="flex-row items-center min-w-0" style={{ ...settingsRowGeometry(), ...settingsRowColumnsGeometry() }}>
          <NativeModelLogo modelID={id()} providerID={props.entity} size={wide() ? 20 : 24} />
          <Button
            testID={`settings-provider-edit-${id()}`}
            class="flex-1 min-w-0 items-start"
            style={{ gap: 3, opacity: added() ? 1 : 0.65 }}
            disabled={modelLocked() || s.removalStarted()}
            onPress={() => openModel(pair())}
          >
            <Text style={{ ...settingsType('label'), fontWeight: '500', color: mp().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {displayName()}
            </Text>
            <If when={displayName() !== id()}>
              <Text style={{ fontSize: 11.5, lineHeight: 15, fontFamily: 'monospace', color: mp().secondaryLabel, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {id()}
              </Text>
            </If>
            <If when={!!limits() || hasAnyCap()}>
              <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
                <If when={!!limits()}>
                  <Text style={{ ...settingsType('helper'), color: mp().secondaryLabel, numberOfLines: 1 }}>
                    {limits()}
                  </Text>
                </If>
                <If when={hasAnyCap()}>
                  <View class="flex-row items-center shrink-0" style={{ gap: 4 }}>
                    <If when={hasTools()}>
                      <View
                        accessible
                        accessibilityLabel={t('settings.providers.page.models.capability.toolCalling')}
                        style={{ paddingHorizontal: 6, paddingVertical: 3, borderRadius: 999, backgroundColor: mp().inset, alignItems: 'center', justifyContent: 'center' }}
                      >
                        <Icon name="tools" size={12} color={mp().secondaryLabel} />
                      </View>
                    </If>
                    <If when={hasReasoning()}>
                      <View
                        accessible
                        accessibilityLabel={t('settings.providers.page.models.capability.reasoning')}
                        style={{ paddingHorizontal: 6, paddingVertical: 3, borderRadius: 999, backgroundColor: mp().inset, alignItems: 'center', justifyContent: 'center' }}
                      >
                        <Icon name="brain-ai-3" size={12} color={mp().secondaryLabel} />
                      </View>
                    </If>
                    <If when={hasImage()}>
                      <View
                        accessible
                        accessibilityLabel={t('settings.providers.page.models.capability.imageInput')}
                        style={{ paddingHorizontal: 6, paddingVertical: 3, borderRadius: 999, backgroundColor: mp().inset, alignItems: 'center', justifyContent: 'center' }}
                      >
                        <Icon name="file-image" size={12} color={mp().secondaryLabel} />
                      </View>
                    </If>
                  </View>
                </If>
              </View>
            </If>
          </Button>
          <If when={added()}>
            <Button
              class="shrink-0 items-center justify-center rounded-full active:bg-accent disabled:opacity-40"
              style={{ width: 32, height: 32 }}
              hitSlop={4}
              accessibilityLabel={t('settings.providers.custom.editModel')}
              disabled={modelLocked() || s.removalStarted()}
              onPress={() => openModel(pair())}
            >
              <Icon name="settings-3" size={16} color={mp().secondaryLabel} />
            </Button>
          </If>
          <Button
            testID={`settings-provider-toggle-${id()}`}
            class="shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-40"
            style={{ width: 32, height: 32, backgroundColor: mp().inset }}
            hitSlop={6}
            disabled={detailLocked()}
            accessibilityLabel={t(added() ? 'settings.providers.custom.removeModel' : 'settings.providers.custom.addModel')}
            onPress={() => { void setAdded([id()], !added()); }}
          >
            <Text style={{ fontSize: 16, lineHeight: 18, fontWeight: '600', color: added() ? mp().label : mp().accent }}>
              {added() ? '−' : '+'}
            </Text>
          </Button>
        </View>
      </SettingsRow>
    );
  };

  const renderDesktopSidebarRow = (prov: () => Row) => {
    const id = () => text(prov().id);
    const name = () => text(prov().name) || id();
    const count = () => Object.keys(record(prov().models)).length;
    const selected = () => props.selectedEntity === id();
    const subtitle = () => t(authSummary(s.sources()[id()], undefined).label);
    return (
      <Button
        testID={`settings-provider-item-${id()}`}
        onPress={() => props.onOpen({ page: 'providers', entity: id(), directory: props.directory })}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          paddingHorizontal: 8,
          paddingVertical: 7,
          minHeight: 42,
          borderRadius: 10,
          backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
        }}
        hoverStyle={{ backgroundColor: selected() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
        activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
      >
        <NativeProviderLogo providerID={id()} size={20} />
        <View class="flex-1 min-w-0" style={{ gap: 1 }}>
          <Text style={{ fontSize: 13, fontWeight: selected() ? '500' : '400', lineHeight: 18, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
            {name()}
          </Text>
          <Text style={{ fontSize: 11, lineHeight: 15, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
            {subtitle()}
          </Text>
        </View>
        <Text style={{ fontSize: 11, lineHeight: 16, color: p().mutedForeground, opacity: 0.65, fontVariant: ['tabular-nums'], flexShrink: 0 }}>
          {String(count())}
        </Text>
      </Button>
    );
  };

  const renderDesktopModelRow = (pair: () => [string, unknown], index: () => number) => {
    const id = () => pair()[0];
    const value = () => pair()[1];
    const added = () => isAdded(id());
    const limits = () => modelLimitsText(value(), true);
    const caps = () => modelCaps(value());
    const hasTools = () => modelTools(value());
    const hasReasoning = () => caps().reasoning === true;
    const hasImage = () => modelInput(value()).includes('image');
    const pillBg = () => p().dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.05)';
    return (
      <SettingsRow layout="flush" separated={index() > 0} dividerInset={0}>
        <View
          class="flex-row items-center min-w-0"
          style={{ minHeight: 42, paddingHorizontal: 14, paddingVertical: 7, gap: 10 }}
          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
        >
          <NativeModelLogo modelID={id()} providerID={props.entity} size={20} />
          <Button
            testID={`settings-provider-edit-${id()}`}
            class="flex-1 min-w-0 flex-row items-baseline"
            style={{ gap: 8, justifyContent: 'flex-start', opacity: added() ? 1 : 0.65 }}
            disabled={modelLocked() || s.removalStarted()}
            onPress={() => { if (added()) openModel(pair()); else void setAdded([id()], true); }}
          >
            <Text style={{ fontSize: 13.5, fontWeight: '500', lineHeight: 19, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis', flexShrink: 1 }}>
              {text(record(value()).name) || id()}
            </Text>
            <If when={!!limits()}>
              <Text style={{ fontSize: 11, lineHeight: 16, color: p().mutedForeground, numberOfLines: 1, flexShrink: 0 }}>
                {limits()}
              </Text>
            </If>
          </Button>
          <View class="flex-row items-center shrink-0" style={{ gap: 5 }}>
            <If when={hasTools()}>
              <View
                accessible
                accessibilityLabel={t('settings.providers.page.models.capability.toolCalling')}
                style={{ paddingHorizontal: 7, paddingVertical: 4, borderRadius: 999, backgroundColor: pillBg(), alignItems: 'center', justifyContent: 'center' }}
              >
                <Icon name="tools" size={13} color={p().mutedForeground} />
              </View>
            </If>
            <If when={hasReasoning()}>
              <View
                accessible
                accessibilityLabel={t('settings.providers.page.models.capability.reasoning')}
                style={{ paddingHorizontal: 7, paddingVertical: 4, borderRadius: 999, backgroundColor: pillBg(), alignItems: 'center', justifyContent: 'center' }}
              >
                <Icon name="brain-ai-3" size={13} color={p().mutedForeground} />
              </View>
            </If>
            <If when={hasImage()}>
              <View
                accessible
                accessibilityLabel={t('settings.providers.page.models.capability.imageInput')}
                style={{ paddingHorizontal: 7, paddingVertical: 4, borderRadius: 999, backgroundColor: pillBg(), alignItems: 'center', justifyContent: 'center' }}
              >
                <Icon name="file-image" size={13} color={p().mutedForeground} />
              </View>
            </If>
          </View>
          <If when={added()}>
            <Button
              accessibilityLabel={t('settings.providers.custom.editModel')}
              disabled={modelLocked() || s.removalStarted()}
              onPress={() => openModel(pair())}
              style={{ ...desktopIconButtonStyle('ghost', 'sm'), opacity: modelLocked() || s.removalStarted() ? 0.35 : 1 }}
              hoverStyle={desktopIconButtonHoverStyle('ghost')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            >
              <Icon name="settings-3" size={15} color={p().mutedForeground} />
            </Button>
          </If>
          <Button
            testID={`settings-provider-toggle-${id()}`}
            accessibilityLabel={t(added() ? 'settings.providers.custom.removeModel' : 'settings.providers.custom.addModel')}
            disabled={detailLocked()}
            onPress={() => { void setAdded([id()], !added()); }}
            style={{ ...desktopIconButtonStyle('ghost', 'sm'), opacity: detailLocked() ? 0.35 : 1 }}
            hoverStyle={desktopIconButtonHoverStyle('ghost')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
          >
            <Icon name={added() ? 'subtract' : 'add'} size={15} color={p().mutedForeground} />
          </Button>
        </View>
      </SettingsRow>
    );
  };

  return <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="always">
    <If when={isListMode()}>
      <SettingsPageActions register={props.registerHeader}>
        <SettingsHeaderIconButton
          testID="settings-provider-add"
          placement={props.registerHeader ? 'navigation' : 'sheet'}
          accessibilityLabel={t('settings.providers.sidebar.actions.connectProviderAria')}
          onPress={() => props.onOpen({ page: 'providers', entity: ADD_PROVIDER_ENTITY, directory: props.directory })}
        >
          <Icon name="add" size={isDesktop() ? 15 : 20} color={isDesktop() ? p().foreground : undefined} />
        </SettingsHeaderIconButton>
      </SettingsPageActions>
    </If>
    <If when={!!props.create && !s.edit()}>
      <SettingsPageActions register={props.registerHeader}><SettingsConfirmButton inNavigationBar={!!props.registerHeader} testID="settings-provider-save" label={t(s.savedProvider() ? 'gitView.common.done' : 'settings.plugins.page.action.save')} disabled={state.busy()} onPress={() => { void saveProvider(); }} /></SettingsPageActions>
    </If>
    <If when={isDetailMode() && !!currentProvider() && !s.edit() && !isDesktop()}>
      <SettingsPageActions register={props.registerHeader}>
        <SettingsHeaderIconButton
          testID="settings-provider-delete"
          placement={props.registerHeader ? 'navigation' : 'sheet'}
          accessibilityLabel={t(s.removalStarted() ? 'settings.voice.volcengine.retry' : 'mobile.instances.delete')}
          disabled={state.busy() || !s.removalSnapshot() || !!removalHint()}
          onPress={() => { void deleteProvider(); }}
        >
          <Icon name={s.removalStarted() ? 'refresh' : 'delete-bin'} size={20} color={s.removalStarted() ? undefined : token('destructive')} />
        </SettingsHeaderIconButton>
      </SettingsPageActions>
    </If>
    <If when={!(isAddMode() && !!props.onSetupConnected)}>
      <If when={isDesktop() && !!state.error() && (!state.ready() || !!props.onSetupConnected)} else={<SettingsFeedback state={state} />}>
        <View role="alert" style={{ gap: 6, alignItems: 'flex-start' }}>
          <Text style={{ fontSize: 12, color: p().error }}>{state.error()}</Text>
          <If when={!state.ready()}><SettingsActionButton compact label={t('settings.providers.quota.retry')} disabled={state.busy()} onPress={() => { void load(); }} /></If>
        </View>
      </If>
    </If>

    {/* List view (left master column on desktop, main list on mobile) */}
    <If when={isListMode() && !isDesktop()}>
      <View class="flex-row items-center" style={settingsSearchSurfaceStyle(s.searchFocused())}>
        <Icon name="search" size={16} color={mp().value} />
        <Input
          testID="settings-provider-search"
          class="flex-1 min-w-0 bg-transparent text-foreground android:placeholder:text-foreground/70"
          style={{ ...settingsType('label'), height: settingsWideSurface() ? 34 : 44, paddingHorizontal: 0, paddingVertical: 0, borderWidth: 0, color: mp().label, placeholderColor: platform.os === 'android' ? undefined : mp().value }}
          value={s.providerSearch()}
          placeholder={t('settings.providers.page.connect.searchProvidersPlaceholder')}
          accessibilityLabel={t('settings.providers.page.connect.searchProvidersPlaceholder')}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          onFocus={() => setS('searchFocused', true)}
          onBlur={() => setS('searchFocused', false)}
          onChange={e => setS('providerSearch', e.value)}
        />
        <If when={s.providerSearch().length > 0}>
          <Button
            testID="settings-provider-search-clear"
            class="items-center justify-center rounded-full"
            style={{ width: 22, height: 22, backgroundColor: isDark() ? 'rgba(118, 118, 128, 0.28)' : 'rgba(120, 120, 128, 0.14)' }}
            hitSlop={8}
            accessibilityLabel={t('settings.view.search.clear')}
            onPress={() => setS('providerSearch', '')}
          >
            <Icon name="close" size={12} color={mp().secondaryLabel} />
          </Button>
        </If>
      </View>
      <SettingsGroup>
        <SettingsRow layout="flush">
          <Button
            testID="settings-provider-custom-entry"
            class="w-full active:bg-accent"
            style={settingsWideSurface() && props.selectedEntity === CUSTOM_PROVIDER_SELECTION ? { backgroundColor: token('accent') } : undefined}
            accessibilityLabel={t('settings.providers.custom.title')}
            onPress={() => props.onOpen({ page: 'providers', create: true, directory: props.directory })}
          >
            <View class="flex-row items-center min-w-0" style={{ ...settingsRowGeometry(), ...settingsRowColumnsGeometry() }}>
              <View accessible={false} class="shrink-0 items-center justify-center" style={{ width: settingsWideSurface() ? 22 : 28, height: settingsWideSurface() ? 22 : 28, borderRadius: 7, backgroundColor: mp().inset }}>
                <Icon name="add" size={settingsWideSurface() ? 14 : 16} color={mp().label} />
              </View>
              <View class="flex-1 min-w-0" style={{ gap: nativeDensity().settings.rowCopy.gap }}>
                <Text style={{ ...settingsType('label'), color: mp().label, numberOfLines: 1 }}>{t('settings.providers.custom.title')}</Text>
                <Text style={{ ...settingsType('helper'), color: mp().secondaryLabel, numberOfLines: 1 }}>{t('settings.providers.custom.description')}</Text>
              </View>
              <Icon name="arrow-right-s" size={16} color={mp().chevron} />
            </View>
          </Button>
        </SettingsRow>
      </SettingsGroup>
      <If when={state.ready()}>
        <If when={userProviders().length > 0}>
          <SettingsGroup label={t(projectProviders().length > 0 ? 'settings.providers.sidebar.section.userProviders' : 'settings.page.providers.title')}>
            <Each of={userProviders()} key={item => text(item.id)}>{(item, i) => renderMobileProviderRow(item, i)}</Each>
          </SettingsGroup>
        </If>
        <If when={projectProviders().length > 0}>
          <SettingsGroup label={t('settings.providers.sidebar.section.projectProviders')}>
            <Each of={projectProviders()} key={item => text(item.id)}>{(item, i) => renderMobileProviderRow(item, i)}</Each>
          </SettingsGroup>
        </If>
        <If when={!visibleProviders().length}>
          <SettingsGroup label={t('settings.page.providers.title')}>
            <SettingsRow description={t(s.providers().length ? 'settings.providers.page.connect.noProvidersFound' : 'settings.providers.sidebar.empty.description')} />
          </SettingsGroup>
        </If>
      </If>
    </If>
    <If when={isListMode() && isDesktop()}>
      <View style={{ gap: 10 }}>
          <View class="flex-row items-center" style={{ height: 32, borderRadius: 8, borderWidth: 0.5, borderColor: desktopGlassDividerColor(), backgroundColor: desktopGlassInsetFill(), paddingHorizontal: 8, gap: 6 }}>
            <Icon name="search" size={14} color={p().mutedForeground} />
            <Input
              testID="settings-provider-search"
              accessibilityLabel={t('settings.providers.page.connect.searchProvidersPlaceholder')}
              placeholder={t('settings.providers.page.connect.searchProvidersPlaceholder')}
              value={s.providerSearch()}
              onChange={e => setS('providerSearch', e.value)}
              style={{ flex: 1, fontSize: 13, color: p().foreground }}
            />
            <If when={s.providerSearch().length > 0}>
              <Button
                accessibilityLabel={t('settings.view.search.clear')}
                onPress={() => setS('providerSearch', '')}
                style={{ ...desktopIconButtonStyle('ghost', 'sm'), width: 20, height: 20, borderRadius: 6 }}
                hoverStyle={desktopIconButtonHoverStyle('ghost')}
              >
                <Icon name="close" size={12} color={p().mutedForeground} />
              </Button>
            </If>
          </View>

          <Button
            testID="settings-provider-custom-entry"
            onPress={() => props.onOpen({ page: 'providers', create: true, directory: props.directory })}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 10,
              paddingHorizontal: 8,
              paddingVertical: 7,
              minHeight: 40,
              borderRadius: 10,
              backgroundColor: props.selectedEntity === CUSTOM_PROVIDER_SELECTION ? desktopGlassActiveFill() : 'transparent',
            }}
            hoverStyle={{ backgroundColor: props.selectedEntity === CUSTOM_PROVIDER_SELECTION ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
          >
            <View style={{ width: 24, height: 24, borderRadius: 7, borderWidth: 1, borderColor: p().border, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <Icon name="add" size={14} color={p().foreground} />
            </View>
            <Text style={{ flex: 1, fontSize: 13, fontWeight: props.selectedEntity === CUSTOM_PROVIDER_SELECTION ? '500' : '400', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {t('settings.providers.custom.title')}
            </Text>
            <Icon name="arrow-right-s" size={15} color={p().mutedForeground} />
          </Button>

          <Button testID="settings-provider-sharing" accessibilityLabel={t('settings.swarm.traffic.models')}
            onPress={() => props.onOpen({ page: 'swarm', target: 'swarm.config' })}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 8, minHeight: 40, borderRadius: 10 }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }} activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}>
            <View style={{ width: 24, height: 24, borderRadius: 7, borderWidth: 1, borderColor: p().border, alignItems: 'center', justifyContent: 'center' }}>
              <Icon name="devices-connected" size={14} color={p().foreground} />
            </View>
            <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>{t('settings.swarm.traffic.models')}</Text>
            <Icon name="arrow-right-s" size={15} color={p().mutedForeground} />
          </Button>
          <If when={state.ready()}>
            <If when={s.providers().length === 0}>
              <View style={{ paddingVertical: 28, paddingHorizontal: 12, alignItems: 'center', gap: 6 }}>
                <Icon name="stack" size={28} color={p().mutedForeground} opacity={0.5} />
                <Text style={{ fontSize: 13, fontWeight: '500', color: p().mutedForeground, textAlign: 'center' }}>{t('settings.providers.sidebar.empty.title')}</Text>
                <Text style={{ fontSize: 11.5, color: p().mutedForeground, opacity: 0.75, textAlign: 'center' }}>{t('settings.providers.sidebar.empty.description')}</Text>
              </View>
            </If>
            <If when={userProviders().length > 0}>
              <View style={{ gap: 3 }}>
                <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().mutedForeground, paddingHorizontal: 8, paddingTop: 4, paddingBottom: 2 }}>
                  {t('settings.providers.sidebar.section.userProviders')}
                </Text>
                <Each of={userProviders()} key={item => text(item.id)}>{item => renderDesktopSidebarRow(item)}</Each>
              </View>
            </If>
            <If when={projectProviders().length > 0}>
              <View style={{ gap: 3 }}>
                <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().mutedForeground, paddingHorizontal: 8, paddingTop: 6, paddingBottom: 2 }}>
                  {t('settings.providers.sidebar.section.projectProviders')}
                </Text>
                <Each of={projectProviders()} key={item => text(item.id)}>{item => renderDesktopSidebarRow(item)}</Each>
              </View>
            </If>
            <If when={s.providerSearch().trim().length > 0 && !visibleProviders().length}>
              <Text style={{ fontSize: 12, color: p().mutedForeground, paddingHorizontal: 8, paddingVertical: 8 }}>
                {t('settings.providers.page.connect.noProvidersFound')}
              </Text>
            </If>
          </If>
      </View>
    </If>

    {/* Connect provider choices screen (__add__) */}
    <If when={isAddMode() && !!s.candidateId() && !isDesktop()}>
      <View style={{ gap: 16 }}>
        <Button
          testID="settings-provider-connect-back"
          class="self-start flex-row items-center rounded-full active:bg-accent"
          style={{ gap: 4, paddingHorizontal: 10, paddingVertical: 6 }}
          onPress={() => setS('candidateId', '')}
        >
          <Icon name="arrow-left-s" size={16} color={mp().label} />
          <Text style={{ ...settingsType('label'), fontWeight: '500', color: mp().label }}>{t('settings.providers.page.connect.selectProviderTitle')}</Text>
        </Button>
        <View class="flex-row items-center min-w-0" style={{ gap: 12, paddingHorizontal: 4 }}>
          <NativeProviderLogo providerID={s.candidateId()} size={36} />
          <View class="flex-1 min-w-0" style={{ gap: 2 }}>
            <Text style={{ fontSize: 17, fontWeight: '600', color: mp().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {s.integrations().find(entry => entry.id === s.candidateId())?.name || s.candidateId()}
            </Text>
            <Text style={{ ...settingsType('helper'), color: mp().secondaryLabel }}>{t('settings.providers.page.auth.title')}</Text>
          </View>
        </View>
        <SettingsIntegration integrationID={s.candidateId()} directory={props.directory} onSaved={() => { void handleConnectedCandidate(s.candidateId()); }} />
      </View>
    </If>
    <If when={isAddMode() && !s.candidateId() && !isDesktop()}>
      <View class="flex-row items-center" style={settingsSearchSurfaceStyle(s.connectSearchFocused())}>
        <Icon name="search" size={16} color={mp().value} />
        <Input
          testID="settings-provider-connect-search"
          class="flex-1 min-w-0 bg-transparent text-foreground android:placeholder:text-foreground/70"
          style={{ ...settingsType('label'), height: 44, paddingHorizontal: 0, paddingVertical: 0, borderWidth: 0, color: mp().label, placeholderColor: platform.os === 'android' ? undefined : mp().value }}
          value={s.connectSearch()}
          placeholder={t('settings.providers.page.connect.searchProvidersPlaceholder')}
          accessibilityLabel={t('settings.providers.page.connect.searchProvidersPlaceholder')}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          onFocus={() => setS('connectSearchFocused', true)}
          onBlur={() => setS('connectSearchFocused', false)}
          onChange={e => setS('connectSearch', e.value)}
        />
        <If when={s.connectSearch().length > 0}>
          <Button
            class="items-center justify-center rounded-full"
            style={{ width: 22, height: 22, backgroundColor: isDark() ? 'rgba(118, 118, 128, 0.28)' : 'rgba(120, 120, 128, 0.14)' }}
            hitSlop={8}
            accessibilityLabel={t('settings.view.search.clear')}
            onPress={() => setS('connectSearch', '')}
          >
            <Icon name="close" size={12} color={mp().secondaryLabel} />
          </Button>
        </If>
      </View>
      <SettingsGroup>
        <SettingsRow layout="flush">
          <Button
            testID="settings-provider-choice-custom"
            class="w-full active:bg-accent"
            accessibilityLabel={t('settings.providers.custom.title')}
            onPress={() => props.onOpen({ page: 'providers', create: true, directory: props.directory })}
          >
            <View class="flex-row items-center min-w-0" style={{ ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns }}>
              <View accessible={false} class="shrink-0 items-center justify-center" style={{ width: 28, height: 28, borderRadius: 8, backgroundColor: mp().inset }}>
                <Icon name="settings-3" size={16} color={mp().label} />
              </View>
              <View class="flex-1 min-w-0" style={{ gap: nativeDensity().settings.rowCopy.gap }}>
                <Text style={{ ...settingsType('label'), color: mp().label, numberOfLines: 1 }}>{t('settings.providers.custom.title')}</Text>
                <Text style={{ ...settingsType('helper'), color: mp().secondaryLabel, numberOfLines: 2 }}>{t('settings.providers.custom.description')}</Text>
              </View>
              <Icon name="arrow-right-s" size={16} color={mp().chevron} />
            </View>
          </Button>
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup label={t('settings.providers.page.connect.providerField')}>
        <If when={!s.integrationsLoaded()}>
          <SettingsRow description={t('settings.providers.page.state.loading')} />
        </If>
        <If when={s.integrationsLoaded() && !unconnectedIntegrations().length}>
          <SettingsRow description={t(s.connectSearch().trim() ? 'settings.providers.page.connect.noProvidersFound' : 'settings.providers.page.connect.allProvidersConnected')} />
        </If>
        <Each of={unconnectedIntegrations()} key={entry => entry.id}>{(entry, index) => (
          <SettingsRow layout="flush" separated={index() > 0} dividerInset={nativeDensity().settings.navigationDividerInset}>
            <Button
              testID={`settings-provider-choice-${entry().id}`}
              class="w-full active:bg-accent"
              accessibilityLabel={entry().name || entry().id}
              onPress={() => setS('candidateId', entry().id)}
            >
              <View class="flex-row items-center min-w-0" style={{ ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns }}>
                <NativeProviderLogo providerID={entry().id} size={28} />
                <View class="flex-1 min-w-0" style={{ gap: nativeDensity().settings.rowCopy.gap }}>
                  <Text style={{ ...settingsType('label'), color: mp().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {entry().name || entry().id}
                  </Text>
                  <Text style={{ ...settingsType('helper'), color: mp().secondaryLabel, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {integrationMethodsSummary(entry().methods)}
                  </Text>
                </View>
                <Icon name="arrow-right-s" size={16} color={mp().chevron} />
              </View>
            </Button>
          </SettingsRow>
        )}</Each>
      </SettingsGroup>
      <If when={s.integrationsFailed()}>
        <Text style={{ ...settingsType('helper'), color: mp().badgeDot, paddingHorizontal: 16 }}>{t('settings.providers.page.state.unableToLoadProviderList')}</Text>
      </If>
    </If>
    <If when={isAddMode() && !!s.candidateId() && isDesktop()}>
      <View style={{ gap: 16 }}>
        <Button
          onPress={() => setS('candidateId', '')}
          style={{ ...desktopButtonStyle('ghost', 'sm'), paddingHorizontal: 6 }}
          hoverStyle={desktopButtonHoverStyle('ghost')}
          activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
        >
          <Icon name="arrow-left-s" size={15} color={p().foreground} />
          <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>{t('settings.providers.page.connect.selectProviderTitle')}</Text>
        </Button>
        <View class="flex-row items-center min-w-0" style={{ gap: 12 }}>
          <NativeProviderLogo providerID={s.candidateId()} size={38} />
          <View class="flex-1 min-w-0" style={{ gap: 2 }}>
            <Text style={{ fontSize: 17, fontWeight: '600', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {s.integrations().find(entry => entry.id === s.candidateId())?.name || s.candidateId()}
            </Text>
            <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('settings.providers.page.auth.title')}</Text>
          </View>
        </View>
        <SettingsIntegration
          integrationID={s.candidateId()}
          directory={props.directory}
          setupMode={props.onSetupConnected ? (s.integrations().find(entry => entry.id === s.candidateId())?.methods.some(m => m.type === 'key' || m.type === 'api') ? 'key' : 'oauth') : undefined}
          onSetupOpenCode={props.onSetupOpenCode}
          onSaved={() => { void handleConnectedCandidate(s.candidateId()); }}
        />
      </View>
    </If>
    <If when={isAddMode() && !s.candidateId() && isDesktop()}>
      <View style={{ gap: 16 }}>
          <Text style={{ fontSize: 17, fontWeight: '600', color: p().foreground }}>{t('settings.providers.page.connect.title')}</Text>
          <SettingsGroup>
            <SettingsRow layout="flush">
              <Button
                testID="settings-provider-choice-custom"
                accessibilityLabel={t('settings.providers.custom.title')}
                onPress={() => props.onOpen({ page: 'providers', create: true, directory: props.directory })}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 18, paddingVertical: 16 }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              >
                <Icon name="settings-3" size={26} color={p().mutedForeground} />
                <View class="flex-1 min-w-0" style={{ gap: 2 }}>
                  <Text style={{ fontSize: 14, fontWeight: '500', color: p().foreground }}>{t('settings.providers.custom.title')}</Text>
                  <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('settings.providers.custom.description')}</Text>
                  <Text style={{ fontSize: 11, color: p().mutedForeground, opacity: 0.85 }}>OpenAI · Anthropic · Gemini</Text>
                </View>
                <Icon name="arrow-right-s" size={16} color={p().mutedForeground} />
              </Button>
            </SettingsRow>
          </SettingsGroup>
          <SettingsGroup
            label={t('settings.providers.page.connect.providerField')}
            actions={
              <View class="flex-row items-center" style={{ width: 152, height: 28, borderRadius: 7, borderWidth: 0.5, borderColor: desktopGlassDividerColor(), backgroundColor: desktopGlassInsetFill(), paddingHorizontal: 8, gap: 6 }}>
                <Icon name="search" size={13} color={p().mutedForeground} />
                <Input
                  testID="settings-provider-connect-search"
                  accessibilityLabel={t('settings.providers.page.connect.searchProvidersPlaceholder')}
                  placeholder={t('settings.providers.page.connect.searchProvidersPlaceholder')}
                  value={s.connectSearch()}
                  onChange={e => setS('connectSearch', e.value)}
                  style={{ flex: 1, fontSize: 12, color: p().foreground }}
                />
              </View>
            }
          >
            <If when={!s.integrationsLoaded()}>
              <SettingsRow description={t('settings.providers.page.state.loading')} />
            </If>
            <If when={s.integrationsLoaded() && !s.integrationsFailed() && !unconnectedIntegrations().length}>
              <SettingsRow description={t(s.connectSearch().trim() ? 'settings.providers.page.connect.noProvidersFound' : 'settings.providers.page.connect.allProvidersConnected')} />
            </If>
            <Each of={unconnectedPairs()} key={pair => pair[0].id}>{(pair, rowIndex) => (
              <SettingsRow layout="flush" separated={rowIndex() > 0} dividerInset={0}>
                <View class="flex-row items-stretch min-w-0">
                  <Button
                    testID={`settings-provider-choice-${pair()[0].id}`}
                    accessibilityLabel={pair()[0].name || pair()[0].id}
                    onPress={() => setS('candidateId', pair()[0].id)}
                    style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 13 }}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                  >
                    <NativeProviderLogo providerID={pair()[0].id} size={22} />
                    <View class="flex-1 min-w-0" style={{ gap: 2 }}>
                      <Text style={{ fontSize: 13.5, fontWeight: '500', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                        {pair()[0].name || pair()[0].id}
                      </Text>
                      <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                        {integrationMethodsSummary(pair()[0].methods)}
                      </Text>
                    </View>
                    <Icon name="arrow-right-s" size={14} color={p().mutedForeground} />
                  </Button>
                  <View accessible={false} style={{ width: 0.5, backgroundColor: desktopGlassDividerColor() }} />
                  <If when={!!pair()[1]} else={<View style={{ flex: 1 }} />}>
                    <Button
                      testID={`settings-provider-choice-${pair()[1]?.id ?? ''}`}
                      accessibilityLabel={pair()[1]?.name || pair()[1]?.id || ''}
                      onPress={() => { const right = pair()[1]; if (right) setS('candidateId', right.id); }}
                      style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 13 }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                    >
                      <NativeProviderLogo providerID={pair()[1]?.id ?? ''} size={22} />
                      <View class="flex-1 min-w-0" style={{ gap: 2 }}>
                        <Text style={{ fontSize: 13.5, fontWeight: '500', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                          {pair()[1]?.name || pair()[1]?.id || ''}
                        </Text>
                        <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                          {integrationMethodsSummary(pair()[1]?.methods ?? [])}
                        </Text>
                      </View>
                      <Icon name="arrow-right-s" size={14} color={p().mutedForeground} />
                    </Button>
                  </If>
                </View>
              </SettingsRow>
            )}</Each>
          </SettingsGroup>
          <If when={s.integrationsFailed()}>
            <Text style={{ fontSize: 12, color: p().error }}>{state.error() || t('settings.providers.page.state.unableToLoadProviderList')}</Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <SettingsActionButton compact testID="settings-provider-list-retry" label={t('settings.providers.quota.retry')} disabled={state.busy()} onPress={() => { void load(); }} />
              <If when={!!props.onSetupOpenCode}><SettingsActionButton compact label={t('onboarding.localSetup.title')} onPress={() => props.onSetupOpenCode?.()} /></If>
            </View>
          </If>
      </View>
    </If>

    {/* Custom provider creation */}
    <If when={!!props.create && !s.edit()}>
      <SettingsGroup label={t('settings.providers.custom.title')}>
        <SettingsSelectRow label={t('settings.providers.custom.protocol')} value={s.protocol()} items={customProviderProtocols.map(i => ({ value: i.package, title: i.label }))} disabled={creationLocked()} onChange={next => changeCreation(() => setS('protocol', next))} />
        <SettingsInputRow testID="settings-provider-name" label={t('settings.providers.custom.name')} accessibilityLabel={t('settings.providers.custom.name')} value={s.providerName()} disabled={creationLocked()} separated onChange={next => changeCreation(() => setS('providerName', next))} />
        <SettingsInputRow testID="settings-provider-url" label={t('settings.providers.custom.baseURL')} accessibilityLabel={t('settings.providers.custom.baseURL')} description={endpoint() ? t(endpoint()?.inferredVersion ? 'settings.providers.custom.urlAuto' : 'settings.providers.custom.urlExact', { url: endpoint()?.requestURL || '' }) : undefined} value={s.baseURL()} disabled={creationLocked()} separated onChange={next => changeCreation(() => setS('baseURL', next))} />
        <SettingsInputRow label={t('settings.voice.page.field.apiKey')} accessibilityLabel={t('settings.voice.page.field.apiKey')} value={s.apiKey()} masked disabled={creationLocked()} separated onChange={next => changeCreation(() => setS('apiKey', next))} />
      </SettingsGroup>
      <SettingsGroup
        label={t('settings.providers.custom.modelsCount', { count: s.models().length })}
        actions={isDesktop() ? (
          <View class="flex-row items-center" style={{ gap: 6 }}>
            <SettingsActionButton compact label={t('settings.providers.custom.fetchModels')} disabled={creationLocked()} onPress={() => { void fetchModels(); }} />
            <SettingsActionButton compact testID="settings-provider-add-model" label={t('settings.providers.custom.addModel')} disabled={createLocked()} onPress={() => { if (state.current() && !createLocked()) setS({ editingID: null, edit: newModel() }); }} />
          </View>
        ) : undefined}
      >
        <If when={!isDesktop()}>
          <SettingsRow layout="stacked"><View class="flex-row flex-wrap justify-end gap-2">
            <SettingsActionButton compact label={t('settings.providers.custom.fetchModels')} disabled={creationLocked()} onPress={() => { void fetchModels(); }} />
            <SettingsActionButton compact testID="settings-provider-add-model" label={t('settings.providers.custom.addModel')} disabled={createLocked()} onPress={() => { if (state.current() && !createLocked()) setS({ editingID: null, edit: newModel() }); }} />
          </View></SettingsRow>
        </If>
        <Each of={s.models()} key={m => m.id}>{(m, i) => <SettingsRow separated={isDesktop() ? i() > 0 : true} layout="flush" dividerInset={isDesktop() ? 0 : nativeDensity().settings.navigationDividerInset}>
          <View class="flex-row items-center min-w-0" style={{ ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns }}>
            <NativeModelLogo modelID={m().id} size={22} />
            <Button class="flex-1 min-w-0 items-start" style={{ gap: nativeDensity().settings.rowCopy.gap }} disabled={createLocked()} onPress={() => { if (state.current() && !createLocked()) setS({ editingID: m().id, edit: { ...m() } }); }}>
              <Text style={{ ...settingsType('label'), color: mp().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>{m().name || m().id}</Text>
              <If when={!!m().name}><Text style={{ ...settingsType('helper'), color: mp().secondaryLabel, fontFamily: 'monospace', numberOfLines: 1, textOverflow: 'ellipsis' }}>{m().id}</Text></If>
            </Button>
            <SettingsActionButton compact label="−" accessibilityLabel={t('settings.providers.custom.removeModel')} disabled={createLocked()} onPress={() => { if (state.current() && !createLocked()) setS('models', s.models().filter(item => item.id !== m().id)); }} />
          </View>
        </SettingsRow>}</Each>
        <If when={!s.models().length}>
          <SettingsRow separated={!isDesktop()} description={t('settings.providers.custom.modelsEmpty')} />
        </If>
      </SettingsGroup>
    </If>

    {/* Provider detail view */}
    <If when={isDetailMode() && !!currentProvider() && !s.edit() && !isDesktop()}>
      {/* Provider Identity Header */}
      <View testID="settings-provider-identity" class="flex-row items-center min-w-0" style={{ gap: 12, paddingHorizontal: 4 }}>
        <NativeProviderLogo providerID={props.entity!} size={38} />
        <View class="flex-1 min-w-0" style={{ gap: 2 }}>
          <Text style={{ fontSize: 18, fontWeight: '600', lineHeight: 24, color: mp().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>
            {text(currentProvider()?.name) || props.entity}
          </Text>
          <Text style={{ fontSize: 12, lineHeight: 16, color: mp().secondaryLabel, fontFamily: 'monospace', numberOfLines: 1, textOverflow: 'ellipsis' }}>
            {props.entity}
          </Text>
        </View>
      </View>

      {/* Connection Details Card */}
      <SettingsGroup label={t('settings.providers.page.connectionDetails.title')}>
        <SettingsRow label={t('settings.providers.page.auth.title')}>
          <View class="flex-row items-center justify-end shrink min-w-0" style={{ gap: 6 }}>
            <Icon name={currentAuth().account ? 'global' : 'key'} size={14} color={mp().value} />
            <SettingsValue>{!s.integrationsLoaded() && !s.sourcesLoaded() ? t('settings.providers.page.state.loading') : t(currentAuth().label)}</SettingsValue>
          </View>
        </SettingsRow>
        <SettingsRow separated label={t('settings.providers.page.connectionDetails.configuredIn')}>
          <SettingsValue>{formatConfiguredSource(currentSource(), !s.sourcesLoaded(), s.sourcesFailed())}</SettingsValue>
        </SettingsRow>
        <If when={!!quotaProvider() && !!props.onManageQuotaCredentials && !s.removalStarted()}>
          <SettingsQuotaCredentials
            embedded
            providerId={quotaProvider()!}
            providerName={quotaProviderName()}
            active={props.active === true}
            directory={props.directory}
            target={props.target}
            onManage={() => { const qp = quotaProvider(); if (qp && state.current() && props.active === true && !detailLocked()) props.onManageQuotaCredentials?.(qp, quotaProviderName(), props.directory); }}
          />
        </If>
      </SettingsGroup>

      {/* Interactive Authentication */}
      <SettingsIntegration integrationID={text(currentProvider()?.integrationID) || props.entity || ''} directory={props.directory} disabled={detailLocked()} hideEmptyAuthNotice onSaved={() => { void load(); }} />

      {/* Models Section */}
      <SettingsGroup
        label={t('settings.providers.custom.modelsCount', { count: addedCount() })}
        actions={
          <View class="flex-row items-center justify-end" style={{ gap: 6 }}>
            <SettingsActionButton compact testID="settings-provider-add-all" label={t('settings.providers.custom.addAllModels')} disabled={detailLocked() || providerModels().every(([id]) => isAdded(id))} onPress={() => { void setAdded(providerModels().map(([id]) => id), true); }} />
            <SettingsActionButton compact testID="settings-provider-remove-all" label={t('settings.providers.models.removeAll')} disabled={detailLocked() || !providerModels().some(([id]) => isAdded(id))} onPress={() => { void setAdded(providerModels().map(([id]) => id), false); }} />
          </View>
        }
      >
        <SettingsRow layout="flush">
          <View class="flex-row items-center min-w-0" style={{ paddingHorizontal: 14, paddingVertical: 6, gap: 8 }}>
            <Icon name="search" size={15} color={mp().value} />
            <View class="flex-1 min-w-0">
              <SettingsTextInput fullWidth testID="settings-provider-filter" accessibilityLabel={t('settings.providers.page.models.filterPlaceholder')} placeholder={t('settings.providers.page.models.filterPlaceholder')} bordered={false} inputStyle={{ textAlign: 'left', paddingHorizontal: 0 }} value={s.filter()} onChange={next => setS('filter', next)} />
            </View>
            <If when={s.filter().length > 0}>
              <Button
                class="items-center justify-center rounded-full"
                style={{ width: 22, height: 22, backgroundColor: isDark() ? 'rgba(118, 118, 128, 0.28)' : 'rgba(120, 120, 128, 0.14)' }}
                hitSlop={8}
                accessibilityLabel={t('settings.view.search.clear')}
                onPress={() => setS('filter', '')}
              >
                <Icon name="close" size={12} color={mp().secondaryLabel} />
              </Button>
            </If>
          </View>
        </SettingsRow>
        <Each of={visibleModels().slice(0, MAX_VISIBLE_MODELS)} key={pair => pair[0]}>{(pair, index) => renderMobileModelRow(pair, index)}</Each>
        <If when={!visibleModels().length}><SettingsRow separated description={t('settings.providers.page.models.noModelsMatchFilter')} /></If>
        <If when={!!s.removedModel() && !isAdded(s.removedModel())}><SettingsRow separated description={t('settings.providers.models.removed', { name: s.removedModel() })}><SettingsActionButton compact label={t('settings.providers.models.undo')} disabled={detailLocked()} onPress={() => { void setAdded([s.removedModel()], true); }} /></SettingsRow></If>
      </SettingsGroup>
      <If when={visibleModels().length > MAX_VISIBLE_MODELS}>
        <Text style={{ ...settingsType('helper'), color: mp().secondaryLabel, paddingHorizontal: 16 }}>
          {t('settings.providers.models.limit', { count: visibleModels().length })}
        </Text>
      </If>
      <If when={s.modelSaved()}><SettingsActionButton compact label={t('settings.voice.volcengine.retry')} onPress={() => { void load(); }} /></If>
      <If when={!!removalHint()}><Text testID="settings-provider-delete-hint" style={{ ...settingsType('helper'), color: mp().secondaryLabel, paddingHorizontal: 16 }}>{removalHint()}</Text></If>
      <If when={s.removalMetadataFailed() || s.removalSnapshot()?.environment === true}><SettingsActionButton compact testID="settings-provider-delete-metadata-retry" label={t('settings.voice.volcengine.retry')} disabled={state.busy()} onPress={() => { void state.perform(loadRemoval); }} /></If>
    </If>
    <If when={isDetailMode() && !!currentProvider() && !s.edit() && isDesktop()}>
      <View style={{ gap: 20 }}>
          {/* Provider Identity Header (aligned with Electron ProvidersPage) */}
          <View class="flex-row items-center min-w-0" style={{ gap: 12 }}>
            <NativeProviderLogo providerID={props.entity!} size={38} />
            <View class="flex-1 min-w-0" style={{ gap: 2 }}>
              <Text style={{ fontSize: 17, fontWeight: '600', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {text(currentProvider()?.name) || props.entity}
              </Text>
              <Text style={{ fontSize: 12, color: p().mutedForeground, fontFamily: 'monospace', numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {props.entity}
              </Text>
            </View>
            <Button
              testID="settings-provider-delete"
              accessibilityLabel={t(s.removalStarted() ? 'settings.voice.volcengine.retry' : 'mobile.instances.delete')}
              disabled={state.busy() || !s.removalSnapshot() || !!removalHint()}
              onPress={() => { void deleteProvider(); }}
              style={{
                ...desktopIconButtonStyle('ghost', 'md'),
                opacity: state.busy() || !s.removalSnapshot() || !!removalHint() ? 0.35 : 1,
              }}
              hoverStyle={state.busy() || !s.removalSnapshot() || !!removalHint() ? undefined : desktopIconButtonHoverStyle('ghost')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            >
              <Icon name={s.removalStarted() ? 'refresh' : 'delete-bin'} size={16} color={s.removalStarted() ? p().foreground : p().mutedForeground} />
            </Button>
          </View>

          {/* Connection Details Card */}
          <SettingsGroup label={t('settings.providers.page.connectionDetails.title')}>
            <SettingsRow label={t('settings.providers.page.auth.title')}>
              <View class="flex-row items-center justify-end shrink min-w-0" style={{ gap: 10 }}>
                <View class="flex-row items-center shrink min-w-0" style={{ gap: 6 }}>
                  <Icon name={currentAuth().account ? 'global' : 'key'} size={14} color={p().mutedForeground} />
                  <Text class="shrink min-w-0" style={{ fontSize: 13, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {!s.integrationsLoaded() && !s.sourcesLoaded() ? t('settings.providers.page.state.loading') : t(currentAuth().label)}
                  </Text>
                </View>
                <Button
                  testID="settings-provider-reconnect"
                  class="shrink-0"
                  disabled={detailLocked()}
                  onPress={() => setS('showAuth', true)}
                  style={{ ...desktopButtonStyle('secondary', 'sm'), height: 26, paddingHorizontal: 9, gap: 5, opacity: detailLocked() ? 0.4 : 1 }}
                  hoverStyle={detailLocked() ? undefined : desktopButtonHoverStyle('secondary')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                >
                  <Icon name="refresh" size={12.5} color={p().mutedForeground} />
                  <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground, numberOfLines: 1 }}>
                    {t('settings.providers.page.actions.reconnect')}
                  </Text>
                </Button>
              </View>
            </SettingsRow>
            <SettingsRow separated label={t('settings.providers.page.connectionDetails.configuredIn')}>
              <Text style={{ fontSize: 13, color: p().mutedForeground, textAlign: 'right' }}>
                {formatConfiguredSource(currentSource(), !s.sourcesLoaded(), s.sourcesFailed())}
              </Text>
            </SettingsRow>
            <If when={!!quotaProvider() && !!props.onManageQuotaCredentials && !s.removalStarted()}>
              <SettingsQuotaCredentials
                embedded
                providerId={quotaProvider()!}
                providerName={quotaProviderName()}
                active={props.active === true}
                directory={props.directory}
                target={props.target}
                onManage={() => { const qp = quotaProvider(); if (qp && state.current() && props.active === true && !detailLocked()) props.onManageQuotaCredentials?.(qp, quotaProviderName(), props.directory); }}
              />
            </If>
          </SettingsGroup>

          {/* Compact nested auth dialog (dialog-over-dialog) */}
          <If when={s.showAuth()}>
            <Sheet
              testID="settings-provider-auth-sheet"
              open
              detents={[.58]}
              closeOnSwipe={!detailLocked()}
              closeOnEscape={!detailLocked()}
              closeOnBackdropPress={!detailLocked()}
              onOpenChange={event => { if (!event.open && !detailLocked()) setS('showAuth', false); }}
              popupStyle={settingsCanvasStyle()}
            >
              <View
                class="flex-row items-center min-w-0"
                style={{
                  paddingLeft: 18,
                  paddingRight: 12,
                  paddingVertical: 12,
                  gap: 10,
                  borderBottomWidth: 0.5,
                  borderBottomColor: desktopGlassDividerColor(),
                }}
              >
                <NativeProviderLogo providerID={props.entity!} size={28} />
                <View class="flex-1 min-w-0" style={{ gap: 2 }}>
                  <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {text(currentProvider()?.name) || props.entity || t('settings.providers.page.auth.title')}
                  </Text>
                  <View class="flex-row items-center min-w-0" style={{ gap: 6 }}>
                    <View
                      class="flex-row items-center"
                      style={{
                        gap: 5,
                        paddingHorizontal: 7,
                        paddingVertical: 2,
                        borderRadius: 999,
                        backgroundColor: desktopColorWithAlpha(p().success, p().dark ? 0.14 : 0.10),
                      }}
                    >
                      <View
                        accessible={false}
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 3,
                          backgroundColor: p().success,
                          flexShrink: 0,
                        }}
                      />
                      <Text style={{ fontSize: 11, fontWeight: '500', color: p().success, numberOfLines: 1 }}>
                        {t('settings.providers.page.auth.connected')}
                      </Text>
                    </View>
                    <Text style={{ fontSize: 11.5, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                      {!s.integrationsLoaded() && !s.sourcesLoaded() ? t('settings.providers.page.state.loading') : t(currentAuth().label)}
                    </Text>
                  </View>
                </View>
                <Button
                  testID="settings-provider-auth-close"
                  accessibilityLabel={t('mobile.surface.closeAria')}
                  disabled={detailLocked()}
                  onPress={() => { if (!detailLocked()) setS('showAuth', false); }}
                  style={{ ...desktopIconButtonStyle('ghost', 'sm'), opacity: detailLocked() ? 0.4 : 1 }}
                  hoverStyle={detailLocked() ? undefined : desktopIconButtonHoverStyle('ghost')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                >
                  <Icon name="close" size={15} color={p().mutedForeground} />
                </Button>
              </View>
              <Scroll style={{ flexShrink: 1, maxHeight: 540 }} contentStyle={{ paddingHorizontal: 18, paddingTop: 14, paddingBottom: 18, gap: 12 }} keyboardShouldPersistTaps="always">
                <SettingsIntegration
                  integrationID={text(currentProvider()?.integrationID) || props.entity || ''}
                  directory={props.directory}
                  disabled={detailLocked()}
                  onSaved={() => { setS('showAuth', false); void load(); }}
                />
              </Scroll>
            </Sheet>
          </If>

          {/* Models Section with inline toolbar */}
          <SettingsGroup
            label={t('settings.providers.custom.modelsCount', { count: addedCount() })}
            actions={
              <View class="flex-row items-center justify-end" style={{ gap: 6 }}>
                <View class="flex-row items-center" style={{ width: 148, height: 28, borderRadius: 7, borderWidth: 0.5, borderColor: desktopGlassDividerColor(), backgroundColor: desktopGlassInsetFill(), paddingHorizontal: 8, gap: 6 }}>
                  <Icon name="search" size={13} color={p().mutedForeground} />
                  <Input
                    testID="settings-provider-filter"
                    accessibilityLabel={t('settings.providers.page.models.filterPlaceholder')}
                    placeholder={t('settings.providers.page.models.filterPlaceholder')}
                    value={s.filter()}
                    onChange={e => setS('filter', e.value)}
                    style={{ flex: 1, fontSize: 12, color: p().foreground }}
                  />
                </View>
                <Button
                  testID="settings-provider-add-all"
                  disabled={detailLocked() || providerModels().every(([id]) => isAdded(id))}
                  onPress={() => { void setAdded(providerModels().map(([id]) => id), true); }}
                  style={{
                    ...desktopButtonStyle('ghost', 'sm'),
                    opacity: detailLocked() || providerModels().every(([id]) => isAdded(id)) ? 0.38 : 1,
                  }}
                  hoverStyle={detailLocked() || providerModels().every(([id]) => isAdded(id)) ? undefined : desktopButtonHoverStyle('ghost')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                >
                  <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>{t('settings.providers.custom.addAllModels')}</Text>
                </Button>
                <Button
                  testID="settings-provider-remove-all"
                  disabled={detailLocked() || !providerModels().some(([id]) => isAdded(id))}
                  onPress={() => { void setAdded(providerModels().map(([id]) => id), false); }}
                  style={{
                    ...desktopButtonStyle('ghost', 'sm'),
                    opacity: detailLocked() || !providerModels().some(([id]) => isAdded(id)) ? 0.38 : 1,
                  }}
                  hoverStyle={detailLocked() || !providerModels().some(([id]) => isAdded(id)) ? undefined : desktopButtonHoverStyle('ghost')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                >
                  <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>{t('settings.providers.models.removeAll')}</Text>
                </Button>
              </View>
            }
          >
            <Each of={visibleModels().slice(0, MAX_VISIBLE_MODELS)} key={pair => pair[0]}>{(pair, index) => renderDesktopModelRow(pair, index)}</Each>
            <If when={!visibleModels().length}><SettingsRow description={t('settings.providers.page.models.noModelsMatchFilter')} /></If>
          </SettingsGroup>

          <If when={visibleModels().length > MAX_VISIBLE_MODELS}>
            <Text style={{ fontSize: 12, color: p().mutedForeground, paddingHorizontal: 4 }}>
              {t('settings.providers.models.limit', { count: visibleModels().length })}
            </Text>
          </If>
          <If when={!!s.removedModel() && !isAdded(s.removedModel())}>
            <View class="flex-row items-center justify-between min-w-0" style={{ paddingHorizontal: 4, gap: 12 }}>
              <Text class="flex-1 min-w-0" style={{ fontSize: 12, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>{t('settings.providers.models.removed', { name: s.removedModel() })}</Text>
              <SettingsActionButton compact label={t('settings.providers.models.undo')} disabled={detailLocked()} onPress={() => { void setAdded([s.removedModel()], true); }} />
            </View>
          </If>
          <If when={s.modelSaved()}>
            <SettingsActionButton compact label={t('settings.voice.volcengine.retry')} onPress={() => { void load(); }} />
          </If>
          <If when={s.removalMetadataFailed()}>
            <SettingsGroup>
              <SettingsRow description={t('settings.providers.page.toast.providerSourcesLoadFailed')}>
                <SettingsActionButton compact testID="settings-provider-delete-metadata-retry" label={t('settings.voice.volcengine.retry')} disabled={state.busy()} onPress={() => { void state.perform(loadRemoval); }} />
              </SettingsRow>
            </SettingsGroup>
          </If>
      </View>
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
