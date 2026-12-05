import { signal } from 'nsh';
import { isPrimaryMode } from '../ui/src/components/chat/mobileControlsUtils';
import { pickerPreferences, preferenceUpdate, type ModelRef } from './chat-models-helpers';
import { query, type request } from './runtime';
import { list, record, text, unwrap, type Row } from './model';
import { projectDraftAgent } from './new-session-ui-helpers';
import { createNativeCatalogCache, nativeCatalogCache } from './catalog-cache';
import { t } from './i18n';

type Providers = { providers: Row[]; partial: boolean; complete: boolean };
const catalogKey = (scope: string | undefined, directory: string, domain: string) => JSON.stringify([scope ?? null, domain === 'preferences' ? null : directory, domain]);

/** Providers a scoped picker already confirmed for this directory; never reads the Host. */
export function peekNewSessionProviders(directory: string, scope: string | undefined): Row[] {
  return scope ? nativeCatalogCache.peek<Providers>(catalogKey(scope, directory, 'providers'))?.providers ?? [] : [];
}

/** Publishes a complete catalog another reader already fetched; partial or invalid bodies never enter the picker cache. */
export function rememberNewSessionProviders(directory: string, scope: string | undefined, body: Row) {
  if (!scope || body.schemaVersion !== 1 || body.ok === false || body.failed === true || body.partial === true || body.complete === false || !Array.isArray(body.providers)) return;
  nativeCatalogCache.write<Providers>(catalogKey(scope, directory, 'providers'), { providers: list(body.providers), partial: false, complete: true });
}

/** One present picker owns its reads. No session reads or selection mutations. */
export function createNewSessionCatalog(directory: string, current: () => boolean, send: typeof request, scope?: string, remote = false) {
  const cache = scope ? nativeCatalogCache : createNativeCatalogCache();
  const key = (domain: string) => catalogKey(scope, directory, domain);
  const seed = cache.peek<Providers>(key('providers')), saved = cache.peek<Row>(key('preferences')), agentSeed = cache.peek<Row[]>(key('agents'));
  const providers = signal<Row[]>(seed?.providers ?? []), agents = signal<Row[]>(agentSeed ?? []), preferences = signal<Row>(saved ?? {});
  const populated = (rows: Row[]) => rows.some(provider => Object.keys(record(provider.models)).length > 0);
  const providersReady = signal(!!seed && (seed.complete || populated(seed.providers))), preferencesReady = signal(!!saved), agentsReady = signal(!!agentSeed);
  const opencode = signal<{ defaultAgent?: string; defaultModel?: string }>(cache.peek(key('opencode')) ?? {});
  const busy = signal(false), refreshing = signal(false), error = signal(''), partial = signal(seed?.partial ?? false), resolved = signal(false);
  let alive = true, serial = 0;
  const ready = (mode: 'model' | 'agent') => mode === 'model' ? providersReady() && preferencesReady() : agentsReady();
  function setPreferences(value: Row) {
    // Never retain the full settings response (it can contain unrelated secrets).
    const picked: Row = {};
    for (const name of ['favoriteModels', 'recentModels', 'hiddenModels', 'providerOrder', 'defaultVariant', 'defaultModel', 'defaultAgent']) if (value[name] !== undefined) picked[name] = value[name];
    cache.write(key('preferences'), picked); preferences.set(picked); preferencesReady.set(true);
  }
  async function persistPreference(action: 'favorite' | 'recent', entry: ModelRef, valid = current, request = send) {
    if (remote && action === 'recent') return;
    const path = remote ? '/model-favorites' : '/api/config/settings';
    const latest = pickerPreferences(await request(path));
    if (!valid()) return;
    if (!latest) throw new Error(t('assistants.state.invalidConfiguration'));
    const patch = preferenceUpdate(latest, action, entry);
    const response = record(await request(path, 'PUT', patch));
    if (!valid()) return;
    if (response.ok === false || response.success === false) throw new Error(t('assistants.composer.selectionSaveFailed'));
    setPreferences({ ...latest, ...patch });
  }
  async function load(mode: 'model' | 'agent') {
    if (!alive || !current()) return;
    const ticket = ++serial, valid = () => alive && ticket === serial && current();
    resolved.set(ready(mode)); busy.set(!ready(mode)); refreshing.set(true); error.set('');
    const failures: string[] = [];
    const apply = async <T>(domain: string, read: (previous: T | undefined) => Promise<T>, publish: (value: T) => void) => {
      try {
        const value = await cache.refresh(key(domain), read);
        if (valid()) { publish(value); resolved.set(ready(mode)); busy.set(!ready(mode)); }
      } catch (failure) { if (valid()) { failures.push(failure instanceof Error ? failure.message : 'new-session-catalog-failed'); error.set([...new Set(failures)].join('\n')); } }
    };
    if (mode === 'agent') await apply<Row[]>('agents', async () => {
      const value = await send(`/api/agent?location%5Bdirectory%5D=${encodeURIComponent(directory)}`), envelope = record(value), response = unwrap(value);
      if (!Array.isArray(response) || envelope.ok === false || envelope.failed === true || envelope.partial === true || envelope.complete === false) throw new Error('new-session-invalid-agent-catalog');
      return list(response).filter(agent => agent.hidden !== true && text(agent.name) && isPrimaryMode(typeof agent.mode === 'string' ? agent.mode : undefined)).map(projectDraftAgent);
    }, value => { agents.set(value); agentsReady.set(true); });
    else await Promise.all([
      apply<Providers>('providers', async previous => {
        const body = record(await send(`/api/config/catalog/providers?${query(directory)}`));
        if (body.schemaVersion !== 1 || body.ok === false || body.failed === true || !Array.isArray(body.providers)) throw new Error('new-session-invalid-model-catalog');
        const partial = body.partial === true || body.complete === false;
        const retainComplete = partial && previous?.complete && populated(previous.providers);
        return { providers: retainComplete ? previous.providers : list(body.providers), partial, complete: !partial || retainComplete === true };
       }, value => { providers.set(value.providers); partial.set(value.partial); providersReady.set(value.complete || populated(value.providers)); }),
      apply<Row>('preferences', async () => {
        const value = pickerPreferences(await send(remote ? '/model-favorites' : '/api/config/settings'));
        if (!value || value.failed === true || value.partial === true || value.complete === false) throw new Error('new-session-invalid-settings');
        return Object.fromEntries(['favoriteModels', 'recentModels', 'hiddenModels', 'providerOrder', 'defaultVariant', 'defaultModel', 'defaultAgent'].filter(name => value[name] !== undefined).map(name => [name, value[name]]));
      }, value => { preferences.set(value); preferencesReady.set(true); }),
    ]);
    if (valid()) { busy.set(false); refreshing.set(false); }
  }
  /** Optional OpenCode default agent/model (Web's synced config). Only default resolution calls this;
   *  absence or failure never blocks or errors the picker. */
  async function loadOpencode() {
    if (!alive || !current()) return;
    try {
      const value = await cache.refresh(key('opencode'), async () => {
        const entries = unwrap(await send(`/api/config?${query(directory)}`));
        const merged: Row = Array.isArray(entries) ? Object.assign({}, ...list(entries).map(entry => entry.type === 'document' ? record(entry.info) : {})) : record(entries);
        return { ...(text(merged.default_agent) ? { defaultAgent: text(merged.default_agent) } : {}), ...(text(merged.model) ? { defaultModel: text(merged.model) } : {}) };
      });
      if (alive && current()) opencode.set(value);
    } catch { /* optional layer */ }
  }
  const dispose = () => { alive = false; serial++; };
  return { providers, agents, preferences, opencode, loadOpencode, providersReady, preferencesReady, agentsReady, setPreferences, persistPreference, busy, refreshing, error, partial, resolved, load, dispose };
}
