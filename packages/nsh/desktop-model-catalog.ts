import { shake } from 'radashi';
import { getModelDisplayName } from '../ui/src/lib/modelDisplay';
import { normalizeModelIdentifier, parseModelIdentifier } from '../ui/src/lib/modelIdentifier';
import { orderModelVariants } from '../ui/src/lib/modelVariantOrder';
import { list, record, text, unwrap, type Project, type Row } from './model';
import type { NativeNewSessionSelection } from './new-session';
import { defaultDraftSelection, projectDraftAgent } from './new-session-ui-helpers';

export type DesktopCatalogModel = {
  providerID: string;
  id: string;
  name: string;
  variants: string[];
  contextLimit?: number;
};

export type DesktopOpencodeDefaults = {
  defaultAgent?: string;
  defaultModel?: string;
};

type DesktopCatalogCacheEntry = {
  models: DesktopCatalogModel[];
  providers: Row[];
  updatedAt: number;
};

const MAX_CATALOG_CACHE_ENTRIES = 64;
const catalogCache = new Map<string, DesktopCatalogCacheEntry>();
const primaryAgentsCache = new Map<string, { agents: string[]; updatedAt: number }>();

function normalizePath(value: string | undefined): string {
  if (!value) return '';
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function catalogCacheKey(scopeKey: string, dir?: string): string {
  return `${scopeKey}\0${normalizePath(dir)}`;
}

function extractVariants(raw: unknown): string[] {
  const seen = new Set<string>();
  const collected: string[] = [];

  const push = (candidate: string) => {
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.toLowerCase() === 'default' || seen.has(trimmed)) return;
    seen.add(trimmed);
    collected.push(trimmed);
  };

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        push(item);
      } else if (item && typeof item === 'object') {
        const row = record(item);
        const key = text(row.id) || text(row.name) || text(row.key) || text(row.value);
        if (key) push(key);
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const key of Object.keys(record(raw))) {
      push(key);
    }
  }

  return orderModelVariants(collected);
}

/** Extract provider rows from `{ providers }`, `{ data: { providers } }`, `{ data: [...] }`, or `[...]`. */
export function extractProviderRows(raw: unknown): Row[] {
  if (Array.isArray(raw)) return list(raw);
  const body = record(raw);
  if (Array.isArray(body.providers)) return list(body.providers);
  const inner = unwrap(raw);
  if (Array.isArray(inner)) return list(inner);
  const innerObj = record(inner);
  if (Array.isArray(innerObj.providers)) return list(innerObj.providers);
  return [];
}

/** Parse `/api/config` responses (either a document array or a plain config object). */
export function parseOpencodeConfig(raw: unknown): DesktopOpencodeDefaults {
  const unwrapped = unwrap(raw);
  const merged: Row = Array.isArray(unwrapped)
    ? Object.assign(
        {},
        ...list(unwrapped).map(entry => (entry.type === 'document' ? record(entry.info) : {})),
      )
    : record(unwrapped);
  const defaultAgent = text(merged.default_agent).trim();
  const defaultModel = text(merged.model).trim();
  return shake({
    defaultAgent: defaultAgent || undefined,
    defaultModel: defaultModel || undefined,
  });
}

/**
 * Parse `/api/config/catalog/providers` payloads into a flat model list.
 * Supports both `Array.isArray(provider.models)` and `Record<string, Model>` shapes.
 */
export function parseDesktopProviderCatalog(raw: unknown): DesktopCatalogModel[] {
  const providers = extractProviderRows(raw);
  const entries: DesktopCatalogModel[] = [];

  for (const provider of providers) {
    const providerID = text(provider.id).trim();
    if (!providerID) continue;

    const rawModels = provider.models;
    const modelPairs: Array<[string, Row]> = Array.isArray(rawModels)
      ? list(rawModels).map(m => [text(m.id) || text(m.modelID), m])
      : Object.entries(record(rawModels)).map(([key, val]) => [key, record(val)]);

    for (const [fallbackKey, model] of modelPairs) {
      const id = (text(model.id) || text(model.modelID) || fallbackKey).trim();
      if (!id) continue;
      const name = getModelDisplayName(model, id);
      const variants = extractVariants(model.variants);
      const rawLimit = record(model.limit).context;
      const contextLimit =
        typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
          ? rawLimit
          : undefined;
      entries.push(shake({
        providerID,
        id,
        name,
        variants,
        contextLimit,
      }));
    }
  }

  return entries;
}

function findCatalogModel(
  providerID: string | undefined,
  modelID: string | undefined,
  catalog: readonly DesktopCatalogModel[],
): DesktopCatalogModel | undefined {
  const rawModel = modelID?.trim();
  if (!rawModel || catalog.length === 0) return undefined;
  const rawProvider = providerID?.trim();

  if (rawProvider) {
    const exact = catalog.find(m => m.providerID === rawProvider && m.id === rawModel);
    if (exact) return exact;
  }

  if (rawModel.includes('/')) {
    const parsed = parseModelIdentifier(rawModel);
    if (parsed) {
      const exactParsed = catalog.find(
        m => m.providerID === parsed.providerId && m.id === parsed.modelId,
      );
      if (exactParsed) return exactParsed;
      if (rawProvider) {
        const providerScoped = catalog.find(
          m => m.providerID === rawProvider && m.id === parsed.modelId,
        );
        if (providerScoped) return providerScoped;
      }
      const byParsedId = catalog.find(m => m.id === parsed.modelId);
      if (byParsedId) return byParsedId;
    } else {
      const slashIndex = rawModel.indexOf('/');
      const prefix = rawModel.slice(0, slashIndex).trim();
      const stripped = rawModel.slice(slashIndex + 1).trim();
      if (prefix && stripped) {
        const exactSplit = catalog.find(m => m.providerID === prefix && m.id === stripped);
        if (exactSplit) return exactSplit;
      }
      if (stripped) {
        const byStripped = catalog.find(m => m.id === stripped);
        if (byStripped) return byStripped;
      }
    }
  }

  return catalog.find(m => m.id === rawModel);
}

/**
 * Resolve a human-readable model display name from the provider catalog.
 * Exact `(providerID, modelID)` match first, then parsed `provider/model` pair,
 * then `modelID` match, falling back to `modelID` only when absent from catalog.
 */
export function resolveModelDisplayName(
  providerID: string | undefined,
  modelID: string | undefined,
  catalog: readonly DesktopCatalogModel[],
): string {
  const rawModel = modelID?.trim() ?? '';
  if (!rawModel) return '';
  const match = findCatalogModel(providerID, rawModel, catalog);
  const fallbackId = parseModelIdentifier(rawModel)?.modelId ?? rawModel.split('#')[0] ?? rawModel;
  return getModelDisplayName(match, fallbackId, { maxLength: 40 });
}

function readDefaultModelString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  return normalizeModelIdentifier(value);
}

/**
 * Resolve a project's configured `defaultModel` by matching `settings.projects`
 * on project `id` or normalized `path`, falling back to `project.defaultModel`.
 */
export function resolveProjectDefaultModel(
  project: Project | null,
  directory: string | undefined,
  settings: Row,
): string | undefined {
  const projectId = project?.id?.trim() ?? '';
  const targetDir = normalizePath(directory);
  const projectPath = normalizePath(project?.path);

  const settingsProjects = Array.isArray(settings.projects) ? list(settings.projects) : [];
  for (const entry of settingsProjects) {
    const entryId = text(entry.id).trim();
    const entryPath = normalizePath(text(entry.path));
    const entryPaths = Array.isArray(entry.paths)
      ? entry.paths.filter((p): p is string => typeof p === 'string').map(normalizePath)
      : [];

    const matchesId = Boolean(projectId && entryId && entryId === projectId);
    const matchesPath = Boolean(
      (targetDir && (entryPath === targetDir || entryPaths.includes(targetDir))) ||
        (projectPath && (entryPath === projectPath || entryPaths.includes(projectPath))),
    );

    if (matchesId || matchesPath) {
      const configured = readDefaultModelString(entry.defaultModel);
      if (configured) return configured;
    }
  }

  return readDefaultModelString(record(project).defaultModel);
}

function normalizeProvidersForSelection(providers: Row[]): Row[] {
  return providers.map(provider => {
    const rawModels = provider.models;
    if (Array.isArray(rawModels)) return provider;
    const entries = Object.entries(record(rawModels)).map(([key, val]) => {
      const m = record(val);
      return {
        ...m,
        id: text(m.id) || text(m.modelID) || key,
      };
    });
    return { ...provider, models: entries };
  });
}

function normalizeSettingsForSelection(settings: Row): Row {
  const rawDefaultModel = text(settings.defaultModel).trim();
  const rawDefaultProvider = text(settings.defaultProvider).trim();
  if (rawDefaultModel && !parseModelIdentifier(rawDefaultModel) && rawDefaultProvider) {
    return {
      ...settings,
      defaultModel: `${rawDefaultProvider}/${rawDefaultModel}`,
    };
  }
  return settings;
}

/**
 * Electron-aligned new-session default model & agent resolution:
 * 1. Agent via `defaultDraftSelection` (`settings.defaultAgent` -> `opencode.defaultAgent` -> `build` -> first primary)
 * 2. Project `defaultModel` (verified present when providers loaded; preserves `#variant` or matching `settings.defaultVariant`)
 * 3. Global `settings.defaultModel` (+ `settings.defaultVariant`)
 * 4. Agent-pinned `agent.model` (+ `agent.variant`)
 * 5. OpenCode `/api/config` `model` (`opencode.defaultModel`)
 * 6. `settings.recentModels[0]` (first existing ref in catalog)
 * 7. Fallback (`opencode/big-pickle` -> first available catalog model)
 */
export function resolveNewSessionDefaultSelection(input: {
  project: Project | null;
  directory?: string;
  agents: Row[];
  providers: Row[];
  settings: Row;
  opencode?: DesktopOpencodeDefaults;
}): NativeNewSessionSelection {
  const normalizedAgents = input.agents.map(projectDraftAgent);
  const normalizedProviders = normalizeProvidersForSelection(input.providers);
  const normalizedSettings = normalizeSettingsForSelection(input.settings);
  const opencode = input.opencode ?? {};

  const base = defaultDraftSelection(
    normalizedAgents,
    normalizedProviders,
    normalizedSettings,
    opencode,
  );
  const agent =
    base.agent ||
    (normalizedAgents.length === 0
      ? text(normalizedSettings.defaultAgent).trim() ||
        text(opencode.defaultAgent).trim() ||
        undefined
      : undefined);

  const catalog = parseDesktopProviderCatalog(normalizedProviders);
  const projectDefault = resolveProjectDefaultModel(
    input.project,
    input.directory,
    normalizedSettings,
  );

  if (projectDefault) {
    const parsed = parseModelIdentifier(projectDefault);
    if (parsed) {
      const catalogEntry = catalog.find(
        m => m.providerID === parsed.providerId && m.id === parsed.modelId,
      );
      if (catalog.length === 0 || catalogEntry) {
        const defaultVariant = text(normalizedSettings.defaultVariant).trim() || undefined;
        let variant = parsed.variant;
        if (!variant && defaultVariant) {
          const globalParsed = parseModelIdentifier(normalizedSettings.defaultModel);
          const sameAsGlobal =
            globalParsed?.providerId === parsed.providerId &&
            globalParsed?.modelId === parsed.modelId;
          if (catalogEntry && catalogEntry.variants.length > 0) {
            if (catalogEntry.variants.includes(defaultVariant)) {
              variant = defaultVariant;
            }
          } else if (sameAsGlobal) {
            variant = defaultVariant;
          }
        }
        return shake({
          agent: agent || undefined,
          model: shake({
            providerID: parsed.providerId,
            id: parsed.modelId,
            variant: variant || undefined,
          }),
        });
      }
    }
  }

  let model = base.model;
  if (model?.variant && catalog.length > 0) {
    const catalogEntry = catalog.find(
      m => m.providerID === model!.providerID && m.id === model!.id,
    );
    if (
      catalogEntry &&
      catalogEntry.variants.length > 0 &&
      !catalogEntry.variants.includes(model.variant)
    ) {
      model = { providerID: model.providerID, id: model.id };
    }
  }

  return shake({
    agent: agent || undefined,
    model: model || undefined,
  });
}

/**
 * Cycle thinking variant through `[undefined (Default), ...model.variants]`.
 * Returns `null` when the model is absent or exposes no variants.
 */
export function nextThinkingVariant(
  providerID: string | undefined,
  modelID: string | undefined,
  currentVariant: string | undefined,
  catalog: readonly DesktopCatalogModel[],
): string | undefined | null {
  const model = findCatalogModel(providerID, modelID, catalog);
  if (!model || model.variants.length === 0) return null;

  const cycle: Array<string | undefined> = [undefined, ...model.variants];
  const trimmed = currentVariant?.trim();
  const normalized = trimmed && trimmed.toLowerCase() !== 'default' ? trimmed : undefined;
  const idx = normalized ? cycle.findIndex(v => v === normalized) : 0;
  return cycle[(idx + 1) % cycle.length];
}

export function cachedCatalogFor(
  scopeKey: string,
  dir?: string,
): DesktopCatalogModel[] | undefined {
  if (!scopeKey) return undefined;
  const key = catalogCacheKey(scopeKey, dir);
  const entry = catalogCache.get(key);
  if (!entry) return undefined;
  return entry.models;
}

export function cachedCatalogProvidersFor(scopeKey: string, dir?: string): Row[] | undefined {
  if (!scopeKey) return undefined;
  const key = catalogCacheKey(scopeKey, dir);
  return catalogCache.get(key)?.providers;
}

export function cacheDesktopCatalog(
  scopeKey: string,
  dir: string | undefined,
  rawOrProviders: unknown,
): DesktopCatalogModel[] {
  const providers = extractProviderRows(rawOrProviders);
  const models = parseDesktopProviderCatalog(providers);
  if (scopeKey && models.length > 0) {
    const key = catalogCacheKey(scopeKey, dir);
    if (catalogCache.has(key)) catalogCache.delete(key);
    catalogCache.set(key, { models, providers, updatedAt: Date.now() });
    if (catalogCache.size > MAX_CATALOG_CACHE_ENTRIES) {
      const oldest = catalogCache.keys().next().value;
      if (oldest !== undefined) catalogCache.delete(oldest);
    }
  }
  return models;
}

export function cachedPrimaryAgentsFor(scopeKey: string, dir?: string): string[] | undefined {
  if (!scopeKey) return undefined;
  const key = catalogCacheKey(scopeKey, dir);
  return primaryAgentsCache.get(key)?.agents;
}

export function cachePrimaryAgents(scopeKey: string, dir: string | undefined, agents: readonly string[]): string[] {
  const next = [...agents];
  if (scopeKey && next.length > 0) {
    const key = catalogCacheKey(scopeKey, dir);
    if (primaryAgentsCache.has(key)) primaryAgentsCache.delete(key);
    primaryAgentsCache.set(key, { agents: next, updatedAt: Date.now() });
    if (primaryAgentsCache.size > MAX_CATALOG_CACHE_ENTRIES) {
      const oldest = primaryAgentsCache.keys().next().value;
      if (oldest !== undefined) primaryAgentsCache.delete(oldest);
    }
  }
  return next;
}

export function clearDesktopCatalogCache(scopeKey?: string): void {
  if (!scopeKey) {
    catalogCache.clear();
    primaryAgentsCache.clear();
    return;
  }
  const prefix = `${scopeKey}\0`;
  for (const key of catalogCache.keys()) {
    if (key.startsWith(prefix)) catalogCache.delete(key);
  }
  for (const key of primaryAgentsCache.keys()) {
    if (key.startsWith(prefix)) primaryAgentsCache.delete(key);
  }
}
