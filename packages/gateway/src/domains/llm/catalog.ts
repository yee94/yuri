import { Effect, Option } from 'effect';
import { runAbortable } from './bridge-client.ts';

/**
 * Built-in OpenCode provider IDs that Yuri must never surface or select.
 * Note: `opencode-go` is a separate provider and remains allowed.
 */
export const BLOCKED_PROVIDER_IDS: ReadonlySet<string> = new Set(['opencode']);

export const isBlockedProviderId = (providerId: unknown): boolean => (
  typeof providerId === 'string' && BLOCKED_PROVIDER_IDS.has(providerId.trim())
);

export interface LlmModelEntry {
  providerID: string;
  modelID: string;
  name: string;
  acceptsImages: boolean;
}

export interface LlmProviderEntry {
  id: string;
  name: string;
  models: Array<{ id: string; name: string }>;
}

export interface LlmCatalog {
  connected: string[];
  providers: LlmProviderEntry[];
  models: LlmModelEntry[];
}

export interface LlmModelRef {
  providerID: string;
  modelID: string;
}

export interface LoadCatalogOptions {
  location?: { directory?: string; workspace?: string };
  directory?: string;
  workspace?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const isRecord = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);

const stringID = (value: unknown): string => (typeof value === 'string' && value.trim() ? value.trim() : '');

const listIncludesImage = (value: unknown): boolean => Array.isArray(value)
  && value.some((item) => String(item).toLowerCase() === 'image');

/**
 * Vision capability projection.
 * Prefer authoritative OpenCode Model.capabilities (`input.image` boolean /
 * `attachment`, or v2 list `input` containing `"image"`), then fall back to
 * legacy modalities/input/attachment shapes used by older fixtures.
 * Do not treat model titles or unrelated flags as vision isolation.
 */
export function modelAcceptsImages(model: unknown): boolean {
  if (!isRecord(model)) return false;
  if (isRecord(model.capabilities)) {
    if (isRecord(model.capabilities.input) && typeof model.capabilities.input.image === 'boolean') {
      return model.capabilities.input.image === true;
    }
    if (listIncludesImage(model.capabilities.input)) return true;
    if (model.capabilities.attachment === true) return true;
  }
  if (isRecord(model.modalities) && listIncludesImage(model.modalities.input)) return true;
  if (listIncludesImage(model.input)) return true;
  return model.attachment === true;
}

/**
 * Project official v2 provider.list + model.list into the LLM gateway catalog.
 *
 * ModelInfo.id is the external modelID used in generate/session model refs.
 * ModelInfo.modelID is a separate internal field and must not be preferred.
 */
export function projectConnectedModels(source?: { providers?: unknown; models?: unknown }): LlmCatalog {
  const providersIn = Array.isArray(source?.providers) ? source.providers : [];
  const modelsIn = Array.isArray(source?.models) ? source.models : [];

  const hasProvidersList = providersIn.length > 0;
  const providerMeta = new Map<string, { id: string; name: string }>();
  for (const provider of providersIn) {
    if (!isRecord(provider)) continue;
    const providerID = stringID(provider.id);
    if (!providerID || isBlockedProviderId(providerID)) continue;
    providerMeta.set(providerID, {
      id: providerID,
      name: stringID(provider.name) || providerID,
    });
  }

  const models: LlmModelEntry[] = [];
  const modelsByProvider = new Map<string, LlmProviderEntry['models']>();
  for (const model of modelsIn) {
    if (!isRecord(model)) continue;
    const providerID = stringID(model.providerID);
    // External model id for session model refs.
    const modelID = stringID(model.id);
    if (!providerID || !modelID || isBlockedProviderId(providerID)) continue;
    if (hasProvidersList && !providerMeta.has(providerID)) continue;
    const name = stringID(model.name) || modelID;
    const entry = {
      providerID,
      modelID,
      name,
      acceptsImages: modelAcceptsImages(model),
    };
    models.push(entry);
    if (!modelsByProvider.has(providerID)) modelsByProvider.set(providerID, []);
    modelsByProvider.get(providerID)!.push({ id: modelID, name });
  }

  const connected: string[] = [];
  const providers: LlmProviderEntry[] = [];
  const providerIDs = hasProvidersList
    ? [...providerMeta.keys()]
    : [...modelsByProvider.keys()];
  for (const providerID of providerIDs) {
    const meta = providerMeta.get(providerID) || { id: providerID, name: providerID };
    const providerModels = modelsByProvider.get(providerID) || [];
    if (providerModels.length === 0 && providerMeta.size > 0) {
      // Provider listed with zero models is still "connected" but contributes no entries.
      connected.push(providerID);
      providers.push({ id: meta.id, name: meta.name, models: [] });
      continue;
    }
    if (providerModels.length === 0) continue;
    connected.push(providerID);
    providers.push({
      id: meta.id,
      name: meta.name,
      models: providerModels,
    });
  }

  return { connected, providers, models };
}

export function parseModelRef(model?: unknown, providerID?: unknown, modelID?: unknown): LlmModelRef | null {
  const explicitProvider = stringID(providerID);
  const explicitModel = stringID(modelID);
  if (explicitProvider && explicitModel) {
    return { providerID: explicitProvider, modelID: explicitModel };
  }
  const raw = stringID(model);
  if (!raw) return null;
  const slash = raw.indexOf('/');
  if (slash > 0) {
    return { providerID: raw.slice(0, slash), modelID: raw.slice(slash + 1) };
  }
  if (explicitProvider && raw) {
    return { providerID: explicitProvider, modelID: raw };
  }
  return null;
}

export function isConnectedModel(
  catalog: { models: ReadonlyArray<LlmModelRef> } | null | undefined,
  providerID: string,
  modelID: string,
): boolean {
  if (!catalog || !stringID(providerID) || !stringID(modelID) || isBlockedProviderId(providerID)) return false;
  return catalog.models.some((entry) => entry.providerID === providerID && entry.modelID === modelID);
}

/** Bound provider/model catalog loads so a pending SDK call cannot stall a contact lane. */
export const CONNECTED_CATALOG_TIMEOUT_MS = 8_000;

const isAbortError = (error: any): boolean => (
  error?.name === 'AbortError'
  || error?.code === 'ABORT_ERR'
  || (typeof error?.message === 'string' && /aborted|timed out/i.test(error.message))
);

const resolveCatalogLocation = (options: LoadCatalogOptions) => {
  if (!options || typeof options !== 'object') return undefined;
  if (isRecord(options.location)) return options.location;
  const directory = stringID(options.directory);
  const workspace = stringID(options.workspace);
  if (directory || workspace) {
    return {
      ...(directory ? { directory } : {}),
      ...(workspace ? { workspace } : {}),
    };
  }
  return undefined;
};

const upstreamError = (message: string, cause?: unknown) =>
  Object.assign(new Error(message), { code: 'upstream_error', ...(cause === undefined ? {} : { cause }) });

/**
 * Load the connected catalog from an official `@opencode/client`.
 * Uses model.list + provider.list only (no config.providers).
 * Failure is distinct from a successful empty catalog.
 *
 * Real client returns `{ location, data }` and throws declared JSON errors
 * (no `{ error }` envelope). Bounded by a timeout (default 8s); a timeout or an
 * aborted `options.signal` also aborts both upstream requests.
 */
export async function loadConnectedCatalog(client: any, options: LoadCatalogOptions = {}): Promise<LlmCatalog> {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs! > 0
    ? Math.trunc(options.timeoutMs!)
    : CONNECTED_CATALOG_TIMEOUT_MS;
  const location = resolveCatalogLocation(options);
  const request = location ? { location } : undefined;
  const parentSignal = options.signal;
  const timedOut = `Connected catalog timed out after ${timeoutMs}ms`;
  const aborted = 'Connected catalog request was aborted';

  const load = Effect.tryPromise({
    try: (signal) => Promise.all([
      client.provider.list(request, { signal }),
      client.model.list(request, { signal }),
    ]),
    catch: (error: any) => {
      if (isAbortError(error)) return upstreamError(/timed out/i.test(error?.message) ? timedOut : aborted);
      return upstreamError(
        typeof error?.message === 'string' && error.message.trim()
          ? error.message
          : 'OpenCode provider catalog is unavailable',
        error,
      );
    },
  }).pipe(
    Effect.timeoutOption(timeoutMs),
    Effect.flatMap(Option.match({
      onNone: () => Effect.fail(upstreamError(timedOut)),
      onSome: ([providers, models]) => Array.isArray(providers?.data) && Array.isArray(models?.data)
        ? Effect.succeed(projectConnectedModels({ providers: providers.data, models: models.data }))
        : Effect.fail(upstreamError('OpenCode provider catalog is unavailable')),
    })),
  );

  try {
    return await runAbortable(load, parentSignal);
  } catch (error) {
    if (!parentSignal?.aborted) throw error;
    throw upstreamError(/timed out/i.test(parentSignal.reason?.message) ? timedOut : aborted);
  }
}

/** Connected models of one OpenCode service; a failed load throws instead of reading as empty. */
export const listLlmModels = loadConnectedCatalog;

/** The connected entry named by `model` ("provider/model") or `providerID` + `modelID`, else null. */
export function resolveLlmModel(
  catalog: LlmCatalog,
  input: { model?: unknown; providerID?: unknown; modelID?: unknown },
): LlmModelEntry | null {
  const ref = parseModelRef(input.model, input.providerID, input.modelID);
  if (!ref || !isConnectedModel(catalog, ref.providerID, ref.modelID)) return null;
  return catalog.models.find((entry) => entry.providerID === ref.providerID && entry.modelID === ref.modelID) ?? null;
}
