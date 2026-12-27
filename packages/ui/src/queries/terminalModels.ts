import { useQuery } from '@tanstack/react-query';
import { useHostRuntime } from '@/contexts/HostRuntimeProvider';
import { captureProjectScope } from '@/lib/api/project-scope';
import { opencodeClient, type LocationOpencodeService } from '@/lib/opencode/client';
import { isBlockedProviderId } from '@/lib/opencode/blockedProviders';
import { isDelegationPrompt, terminalForProvider } from '@/lib/opencode/terminal-model';
import type { Session } from '@/lib/opencode/v2-types';
import { queryClient, queryKeys } from '@/lib/queryRuntime';
import { buildModelSearchText, matchesModelSearch } from '@/lib/search/modelSearch';
import { readSessionModelId, readSessionModelProviderId, readSessionModelVariant, resolveSessionSelection, toOfficialModelRef, type DesiredSendSelection } from '@/sync/session-send-selection';
import { asString, record } from '@/sync/wire-guards';

export type ModelOption = Readonly<{ providerID: string; modelID: string; name: string; providerName: string }>;
type TerminalGroup = Readonly<{ id: string; name: string; available: boolean; reason?: string; models: readonly ModelOption[] }>;
type OpenCodeCatalog = { models: readonly ModelOption[]; defaultModel?: ModelOption };
export type PickerInput = {
  directory: string;
  sessionID?: string;
  /** The composer's scoped OpenCode selection, also used when returning from a CLI. */
  initial?: DesiredSendSelection;
  refresh?: boolean;
};

function engineGroups(payload: unknown): TerminalGroup[] {
  if (!record(payload) || !Array.isArray(payload.data)) throw new Error('Invalid terminal catalog');
  const groups: TerminalGroup[] = [];
  for (const item of payload.data) {
    if (!record(item) || typeof item.id !== 'string' || !item.id.trim()) throw new Error('Invalid terminal ID');
    if (typeof item.available !== 'boolean' || !Array.isArray(item.models)) throw new Error('Invalid terminal entry');
    const id = item.id;
    const name = asString(item.name) ?? id;
    const models: ModelOption[] = [];
    for (const model of item.models) {
      if (!record(model) || typeof model.id !== 'string' || !model.id.trim()) continue;
      models.push({ providerID: `yuri-cli-${id}`, modelID: model.id, name: asString(model.name) ?? model.id, providerName: name });
    }
    groups.push({ id, name, available: item.available, reason: asString(item.reason), models });
  }
  return groups;
}

function catalogOptions(service: LocationOpencodeService, directory: string, refresh = false) {
  const entry = service.getHostRuntimeEntry();
  if (!directory || (entry && directory !== entry.location.directory)) throw new Error('Invalid terminal directory');
  const scope = captureProjectScope(entry);
  const key = scope.key(queryKeys.scoped('terminal-models', directory, entry?.location.instanceId));
  const external = {
    queryKey: [...key, 'engines'],
    retry: false,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const response = await scope.fetch('/api/engines', { query: { directory, ...(refresh ? { refresh: '1' } : {}) }, signal });
      if (response.status === 404) return [];
      if (!response.ok) throw new Error(`Terminal catalog failed (${response.status})`);
      const groups = engineGroups(await response.json());
      scope.assertCurrent(signal);
      return groups;
    },
  };
  const openCode = {
    queryKey: [...key, 'opencode'],
    retry: false,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<OpenCodeCatalog> => {
      scope.assertCurrent(signal);
      const sdk = service.getScopedSdkClient(directory);
      const location = { directory };
      const [providers, models, preferred] = await Promise.all([
        sdk.provider.list({ location }, { signal }),
        sdk.model.list({ location, types: ['chat'] }, { signal }),
        sdk.model.default({ location }, { signal }).catch(() => null),
      ]);
      scope.assertCurrent(signal);
      const names = new Map(providers.data.map(provider => [provider.id, provider.name]));
      const options: ModelOption[] = [];
      for (const model of models.data) {
        const providerID = model.providerID;
        const modelID = model.modelID || model.id;
        if (!modelID || !providerID || isBlockedProviderId(providerID) || terminalForProvider(providerID) !== 'opencode') continue;
        options.push({ providerID, modelID, name: model.name || modelID, providerName: names.get(providerID) || providerID });
      }
      const primary = preferred?.data;
      const defaultModel = primary && options.find(option => option.providerID === primary.providerID && option.modelID === (primary.modelID || primary.id));
      return { models: options, defaultModel: defaultModel || undefined };
    },
  };
  return { external, openCode };
}

function combineGroups(external?: readonly TerminalGroup[], openCode?: OpenCodeCatalog): TerminalGroup[] {
  const primary = { id: 'opencode', name: 'OpenCode', available: !!openCode, models: openCode?.models ?? [] };
  const groups = (external ?? []).map(group => group.id === 'opencode' ? primary : group);
  if (!groups.some(group => group.id === 'opencode')) groups.unshift(primary);
  return groups;
}

export function visibleModels(groups: readonly TerminalGroup[], active: string, query: string) {
  if (!query.trim()) return groups.find(group => group.id === active)?.models ?? [];
  return groups.flatMap(group => group.available ? group.models.filter(model =>
    matchesModelSearch(`${group.name} ${buildModelSearchText({ ...model, modelName: model.name })}`, query)) : []);
}

export function useTerminalModels(directory: string, enabled = true, terminal?: string) {
  const host = useHostRuntime();
  const service = host?.entry.service() ?? opencodeClient;
  const options = catalogOptions(service, directory);
  const external = useQuery({ ...options.external, enabled: enabled && terminal !== 'opencode' });
  const openCode = useQuery({ ...options.openCode, enabled: enabled && (!terminal || terminal === 'opencode') });
  return { groups: combineGroups(external.data, openCode.data), external, openCode };
}

type Prompt = Omit<Parameters<LocationOpencodeService['sendMessage']>[0],
  'id' | 'providerID' | 'modelID' | 'agent' | 'variant' | 'switchModel' | 'switchAgent' | 'directory'>;

/** One picker belongs to one draft or session. Only the catalog is shared across pickers. */
export async function openTerminalPicker(service: LocationOpencodeService, input: PickerInput) {
  const { directory, sessionID, initial } = input;
  const scope = captureProjectScope(service.getHostRuntimeEntry());
  const options = catalogOptions(service, directory, input.refresh);
  const freshness = input.refresh ? { staleTime: 0 } : {};
  const [[external, primary], restored] = await Promise.all([
    Promise.allSettled([queryClient.fetchQuery({ ...options.external, ...freshness }), queryClient.fetchQuery({ ...options.openCode, ...freshness })]),
    sessionID ? service.getSession(sessionID, directory) : undefined,
  ]);
  scope.assertCurrent();
  const terminals = external.status === 'fulfilled' ? external.value : queryClient.getQueryData<TerminalGroup[]>(options.external.queryKey);
  const providers = primary.status === 'fulfilled' ? primary.value : queryClient.getQueryData<OpenCodeCatalog>(options.openCode.queryKey);
  if (!providers && !terminals?.some(group => group.id !== 'opencode') && primary.status === 'rejected') throw primary.reason;
  const catalog = { groups: combineGroups(terminals, providers), defaultModel: providers?.defaultModel };
  if (restored && (restored.id !== sessionID || (restored.directory && restored.directory !== directory))) {
    throw new Error('Session does not belong to this picker');
  }
  let session: Session | undefined = restored;
  const providerID = readSessionModelProviderId(session);
  const modelID = readSessionModelId(session);
  const role = session?.agent ?? initial?.agent;
  let selected: DesiredSendSelection | undefined = providerID && modelID
    ? { providerID, modelID, variant: readSessionModelVariant(session) }
    : initial ?? catalog.defaultModel;
  let openCode: DesiredSendSelection | undefined = initial && terminalForProvider(initial.providerID) === 'opencode' ? initial : catalog.defaultModel;
  if (selected && terminalForProvider(selected.providerID) === 'opencode') openCode = selected;
  let pending = false;
  let needsReload = false;
  const find = (id: string) => catalog.groups.find(group => group.id === id);
  const restoredTerminal = terminalForProvider(selected?.providerID);
  let active = find(restoredTerminal)?.available ? restoredTerminal : find('opencode')?.available ? 'opencode' : catalog.groups.find(group => group.available)?.id ?? 'opencode';
  const canSelect = (provider: string, model: string) => {
    const group = find(terminalForProvider(provider));
    return !!group?.available && group.models.some(option => option.providerID === provider && option.modelID === model);
  };
  const choose = (providerID: string, modelID: string, variant?: string) => {
    scope.assertCurrent();
    if (pending || !canSelect(providerID, modelID)) return false;
    active = terminalForProvider(providerID);
    selected = active === 'opencode' ? { providerID, modelID, variant } : { providerID, modelID };
    if (active === 'opencode') openCode = selected;
    return true;
  };
  const selection = (): DesiredSendSelection => {
    scope.assertCurrent();
    if (!selected || !canSelect(selected.providerID, selected.modelID)) throw new Error('Model unavailable on this Host');
    const { providerID, modelID, variant } = selected;
    return terminalForProvider(providerID) === 'opencode' ? { providerID, modelID, variant, agent: session?.agent ?? role } : { providerID, modelID };
  };
  const run = async <T>(operation: (desired: DesiredSendSelection) => Promise<T>) => {
    if (pending) throw new Error('Selection is being applied');
    pending = true;
    try {
      scope.assertCurrent();
      if (needsReload && session) {
        const latest = await service.getSession(session.id, directory);
        scope.assertCurrent();
        if (latest.id !== session.id || (latest.directory && latest.directory !== directory)) throw new Error('Session scope changed');
        session = latest;
        needsReload = false;
      }
      const result = await operation(selection());
      scope.assertCurrent();
      return result;
    } catch (error) {
      // A switch may already have committed even when the following prompt failed.
      needsReload = !!session;
      throw error;
    } finally { pending = false; }
  };
  const create = async (desired: DesiredSendSelection, title?: string) => {
    if (session) throw new Error('Session already created');
    const created = await service.createSession({ title, model: toOfficialModelRef(desired), agent: desired.agent }, directory);
    scope.assertCurrent();
    session = created;
    return created;
  };
  return {
    errors: { external: external.status === 'rejected' ? external.reason : undefined, openCode: primary.status === 'rejected' ? primary.reason : undefined },
    get sessionID() { return session?.id; },
    get activeTerminal() { return active; },
    get selected() { return selected && { ...selected, terminal: terminalForProvider(selected.providerID), available: canSelect(selected.providerID, selected.modelID) }; },
    get groups() { return catalog.groups; },
    focus(id: string) {
      if (!find(id)?.available) return false;
      active = id;
      return true;
    },
    models: (query = '') => visibleModels(catalog.groups, active, query),
    choose,
    returnToOpenCode: () => !!openCode && choose(openCode.providerID, openCode.modelID, openCode.variant),
    create: (title?: string) => run(desired => create(desired, title)),
    apply: () => run(async desired => {
      if (!session) throw new Error('No session selected');
      const delta = resolveSessionSelection(session, desired);
      await service.applySendSelection(session.id, delta, directory);
      session = { ...session, model: delta.model ?? session.model, agent: delta.agent ?? session.agent };
    }),
    send: (prompt: Prompt) => run(async desired => {
      const current = session ?? await create(desired);
      const delta = resolveSessionSelection(current, desired);
      const id = await service.sendMessage({ ...prompt, ...desired, id: current.id, directory, switchModel: delta.model, switchAgent: delta.agent });
      if (prompt.delivery !== 'queue' && !isDelegationPrompt(prompt.text)) {
        session = { ...current, model: delta.model ?? current.model, agent: delta.agent ?? current.agent };
      }
      return id;
    }),
  };
}
