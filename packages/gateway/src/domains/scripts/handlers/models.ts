import { ScriptCallError, type JsonValue, type ScriptHandlerMap } from '../contract.ts';
import {
  optionalToken,
  optionsArg,
  parseTarget,
  requireArgCount,
  invalid,
  withTarget,
  type ExecutionTarget,
} from './script-args.ts';
import { serviceCall, toJson, type MaybePromise } from './service-result.ts';

export interface ModelCatalog {
  readonly models: ReadonlyArray<Record<string, unknown>>;
  readonly providers?: ReadonlyArray<Record<string, unknown>>;
  /** `false` means availability is unknown, not that no model is connected. */
  readonly catalogAvailable?: boolean;
}

export interface ModelPreferences {
  readonly defaultModel?: unknown;
  readonly defaultVariant?: unknown;
  readonly favoriteModels?: ReadonlyArray<unknown>;
  readonly recentModels?: ReadonlyArray<unknown>;
}

export interface ModelsHandlerDeps {
  /** Wire to `AssistantsPortsData.loadModels` (assistants/ports.ts:98). */
  readonly loadModels: (input: {
    readonly target?: ExecutionTarget;
    readonly directory?: string;
    readonly signal?: AbortSignal;
  }) => Promise<ModelCatalog>;
  /** Wire to `AssistantsPortsData.readModelPreferences` (assistants/ports.ts:109). Local Hub only. */
  readonly readModelPreferences?: () => MaybePromise<ModelPreferences | null>;
  /**
   * The remote machine's own preferences (its `/api/config/settings`). Errors are not swallowed: a
   * remote target never falls back to local preferences, and an unreadable remote fails the call.
   */
  readonly readRemoteModelPreferences?: (
    target: ExecutionTarget,
    signal: AbortSignal,
  ) => MaybePromise<ModelPreferences | null>;
}

export interface ModelRef {
  readonly providerID: string;
  readonly modelID: string;
  readonly variant?: string;
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

const tokenize = (value: string): string[] =>
  value
    .toLowerCase()
    .split(/[\s/_-]+/)
    .map((part) => part.trim())
    .filter(Boolean);

const compact = (value: string): string => value.toLowerCase().replace(/[\s/_-]+/g, '');

const modelKey = (providerID: string, modelID: string) => JSON.stringify([providerID, modelID]);

interface MatchScore {
  readonly tier: number;
  readonly exactPhrase: number;
  readonly exactWords: number;
  readonly nameHits: number;
  readonly preferred: number;
  readonly extraTokens: number;
  readonly length: number;
  readonly index: number;
}

const scoreModelMatch = (
  model: ConnectedModel,
  rawQuery: string,
  queryTokens: readonly string[],
  preferredKeys: ReadonlySet<string>,
  index: number,
): MatchScore | null => {
  const queryLower = rawQuery.toLowerCase();
  const queryCompact = compact(rawQuery);
  const fullId = `${model.providerID}/${model.modelID}`.toLowerCase();
  const idLower = model.modelID.toLowerCase();
  const nameLower = model.name.toLowerCase();
  const providerLower = `${model.providerID} ${model.providerName}`.toLowerCase();
  const idTokens = tokenize(model.modelID);
  const nameTokens = tokenize(model.name);
  const primaryTokens = new Set([...idTokens, ...nameTokens]);
  const allTokens = new Set([...primaryTokens, ...tokenize(model.providerID), ...tokenize(model.providerName)]);
  const primaryHaystack = `${idLower} ${nameLower}`;
  const fullHaystack = `${fullId} ${nameLower} ${providerLower}`;

  let exactWords = 0;
  let nameHits = 0;
  for (const token of queryTokens) {
    const inPrimaryWord = primaryTokens.has(token);
    const inAllWord = allTokens.has(token);
    const inPrimarySub = inPrimaryWord || primaryHaystack.includes(token);
    const inFullSub = inAllWord || fullHaystack.includes(token);
    if (!inFullSub) return null;
    if (inAllWord) exactWords += 1;
    if (inPrimarySub) nameHits += 1;
  }

  let tier = 0;
  if (fullId === queryLower) {
    tier = 4;
  } else if (
    idLower === queryLower ||
    nameLower === queryLower ||
    compact(model.modelID) === queryCompact ||
    compact(model.name) === queryCompact
  ) {
    tier = 3;
  } else if (nameHits === queryTokens.length && exactWords === queryTokens.length) {
    tier = 2;
  } else if (nameHits === queryTokens.length) {
    tier = 1;
  }

  const normalizedPhrase = queryTokens.join(' ');
  const exactPhrase =
    idTokens.join(' ').includes(normalizedPhrase) || nameTokens.join(' ').includes(normalizedPhrase) ? 1 : 0;
  const preferred = preferredKeys.has(modelKey(model.providerID, model.modelID)) ? 1 : 0;
  const extraTokens = Math.max(0, Math.min(idTokens.length, nameTokens.length) - queryTokens.length);
  const length = Math.min(model.modelID.length, model.name.length);
  return { tier, exactPhrase, exactWords, nameHits, preferred, extraTokens, length, index };
};

const compareMatchScore = (a: MatchScore, b: MatchScore): number =>
  b.tier - a.tier ||
  b.exactPhrase - a.exactPhrase ||
  b.exactWords - a.exactWords ||
  b.nameHits - a.nameHits ||
  b.preferred - a.preferred ||
  a.extraTokens - b.extraTokens ||
  a.length - b.length ||
  a.index - b.index;

/** Fuzzy-matches connected models against a human-friendly query (e.g. "auto deepseek flash"). */
export function matchConnectedModel(
  models: ReadonlyArray<ConnectedModel>,
  rawQuery: string,
  preferredKeys: ReadonlySet<string> = new Set(),
): ConnectedModel | null {
  const query = rawQuery.trim();
  const queryTokens = tokenize(query);
  if (!query || queryTokens.length === 0) return null;
  let best: { model: ConnectedModel; score: MatchScore } | null = null;
  for (let i = 0; i < models.length; i += 1) {
    const model = models[i]!;
    const score = scoreModelMatch(model, query, queryTokens, preferredKeys, i);
    if (!score) continue;
    if (!best || compareMatchScore(score, best.score) < 0) best = { model, score };
  }
  return best?.model ?? null;
}

const refOf = (value: unknown): ModelRef | null => {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const providerID = text(record.providerID);
  const modelID = text(record.modelID);
  if (!providerID || !modelID) return null;
  const variant = text(record.variant);
  return { providerID, modelID, ...(variant ? { variant } : {}) };
};

const sanitizeModel = (entry: Record<string, unknown>, providerNames: Map<string, string>): ConnectedModel | null => {
  const providerID = text(entry.providerID);
  const modelID = text(entry.modelID ?? entry.id);
  if (!providerID || !modelID) return null;
  const name = text(entry.name) || modelID;
  const providerName = text(entry.providerName) || providerNames.get(providerID) || providerID;
  return { providerID, modelID, name, providerName, acceptsImages: entry.acceptsImages === true };
};

interface ConnectedModel {
  readonly providerID: string;
  readonly modelID: string;
  readonly name: string;
  readonly providerName: string;
  readonly acceptsImages: boolean;
}

interface Snapshot {
  readonly models: ReadonlyArray<ConnectedModel>;
  readonly catalogAvailable: boolean;
  readonly preferences: { defaultModel: ModelRef | null; favoriteModels: ModelRef[]; recentModels: ModelRef[] } | null;
}

/** `provider/model`: the model id may itself contain slashes, so only the first one separates. */
export function parseModelCandidate(candidate: string): ModelRef | null {
  const slash = candidate.indexOf('/');
  if (slash <= 0) return null;
  const providerID = candidate.slice(0, slash).trim();
  const modelID = candidate.slice(slash + 1).trim();
  return providerID && modelID ? { providerID, modelID } : null;
}

export function makeModelsHandlers(deps: ModelsHandlerDeps): ScriptHandlerMap {
  const snapshot = async (
    input: { target?: ExecutionTarget; directory?: string },
    signal: AbortSignal,
  ): Promise<Snapshot> => {
    const [loaded, prefs] = await Promise.all([
      serviceCall(() => deps.loadModels({ ...input, signal }), 'upstream_error'),
      // Local preferences never apply to a remote target; it uses its own, or none when unreadable here.
      input.target
        ? deps.readRemoteModelPreferences
          ? serviceCall(() => deps.readRemoteModelPreferences!(input.target!, signal), 'upstream_error')
          : Promise.resolve(null)
        : deps.readModelPreferences
          ? Promise.resolve()
              .then(() => deps.readModelPreferences!())
              .catch(() => null)
          : Promise.resolve(null),
    ]);
    const providerNames = new Map<string, string>();
    for (const provider of loaded.providers ?? []) {
      const id = text(provider.id) || text(provider.providerID);
      if (id) providerNames.set(id, text(provider.name) || id);
    }
    const models = (loaded.models ?? []).flatMap((entry) => {
      const model = sanitizeModel(entry, providerNames);
      return model ? [model] : [];
    });
    const available = new Set(models.map((model) => JSON.stringify([model.providerID, model.modelID])));
    // Disconnected models cannot become selection candidates, so preferences are filtered to the catalog.
    const connected = (refs: ReadonlyArray<unknown> | undefined, limit: number) =>
      (Array.isArray(refs) ? refs : [])
        .slice(0, limit)
        .flatMap((raw) => {
          const ref = refOf(raw);
          return ref && available.has(JSON.stringify([ref.providerID, ref.modelID])) ? [ref] : [];
        });
    const defaultRef = prefs ? refOf(prefs.defaultModel) : null;
    const defaultVariant = prefs ? text(prefs.defaultVariant) : '';
    const preferences = prefs
      ? {
          defaultModel:
            defaultRef && available.has(JSON.stringify([defaultRef.providerID, defaultRef.modelID]))
              ? { ...defaultRef, ...(!defaultRef.variant && defaultVariant ? { variant: defaultVariant } : {}) }
              : null,
          favoriteModels: connected(prefs.favoriteModels, 64),
          recentModels: connected(prefs.recentModels, 16),
        }
      : null;
    return { models, catalogAvailable: loaded.catalogAvailable !== false, preferences };
  };

  return {
    'models.list': async (args, ctx) => {
      requireArgCount(args, 0, 1, 'models.list({ target?, directory? })');
      const options = optionsArg(args[0], ['target', 'directory'], 'models.list');
      const target = options.target === undefined ? undefined : parseTarget(options.target);
      const directory = optionalToken(options.directory, 'directory');
      const result = await snapshot({ target, directory }, ctx.signal);
      return toJson({
        ...withTarget(target),
        ...(directory ? { directory } : {}),
        models: result.models,
        catalogAvailable: result.catalogAvailable,
        preferences: result.preferences,
      });
    },

    'models.match': async (args, ctx) => {
      requireArgCount(args, 1, 2, 'models.match(query, { target? })');
      const raw = args[0];
      const queries = Array.isArray(raw) ? raw : [raw];
      if (queries.length === 0) throw invalid('query must be a non-empty string or array of strings.');
      const normalized = queries.map((item) => {
        if (typeof item !== 'string' || !item.trim()) throw invalid('Each query must be a non-empty string.');
        return item.trim();
      });
      const options = optionsArg(args[1], ['target'], 'models.match');
      const target = options.target === undefined ? undefined : parseTarget(options.target);
      const result = await snapshot({ target }, ctx.signal);
      if (!result.catalogAvailable) {
        throw new ScriptCallError(
          'model_unavailable',
          'The connected model catalog is unavailable, so model availability is unknown.',
        );
      }
      const preferredKeys = new Set<string>();
      if (result.preferences?.defaultModel) {
        preferredKeys.add(modelKey(result.preferences.defaultModel.providerID, result.preferences.defaultModel.modelID));
      }
      for (const fav of result.preferences?.favoriteModels ?? []) {
        preferredKeys.add(modelKey(fav.providerID, fav.modelID));
      }
      const defaultRef = result.preferences?.defaultModel;
      for (const query of normalized) {
        const hit = matchConnectedModel(result.models, query, preferredKeys);
        if (hit) {
          const variant =
            defaultRef && defaultRef.providerID === hit.providerID && defaultRef.modelID === hit.modelID
              ? defaultRef.variant
              : undefined;
          return toJson({
            providerID: hit.providerID,
            modelID: hit.modelID,
            ...(variant ? { variant } : {}),
          }) as JsonValue;
        }
      }
      const scope = target ? 'on the selected target' : 'on this Hub';
      throw new ScriptCallError(
        'model_unavailable',
        `No available model matched ${scope}. Tried: ${normalized.join(', ')}.`,
      );
    },

    'models.pick': async (args, ctx) => {
      requireArgCount(args, 1, 2, 'models.pick(candidates, { target? })');
      const candidates = args[0];
      if (!Array.isArray(candidates) || candidates.length === 0) {
        throw invalid('candidates must be a non-empty array of strings.');
      }
      const names = candidates.map((candidate) => {
        if (typeof candidate !== 'string' || !candidate.trim()) throw invalid('Each candidate must be a non-empty string.');
        return candidate.trim();
      });
      const options = optionsArg(args[1], ['target'], 'models.pick');
      const target = options.target === undefined ? undefined : parseTarget(options.target);
      const result = await snapshot({ target }, ctx.signal);
      if (!result.catalogAvailable) {
        throw new ScriptCallError(
          'model_unavailable',
          'The connected model catalog is unavailable, so model availability is unknown.',
        );
      }
      const available = new Set(result.models.map((model) => JSON.stringify([model.providerID, model.modelID])));
      const isAvailable = (ref: ModelRef) => available.has(JSON.stringify([ref.providerID, ref.modelID]));
      const tried: string[] = [];
      for (const name of names) {
        let refs: ModelRef[];
        if (name === '@default') {
          refs = result.preferences?.defaultModel ? [result.preferences.defaultModel] : [];
        } else if (name === '@favorite') {
          refs = result.preferences?.favoriteModels ?? [];
        } else {
          const ref = parseModelCandidate(name);
          if (!ref) throw invalid(`Candidate "${name}" must be "provider/model", "@default" or "@favorite".`);
          refs = [ref];
        }
        const hit = refs.find(isAvailable);
        if (hit) return toJson(hit) as JsonValue;
        tried.push(name);
      }
      const scope = target ? 'on the selected target' : 'on this Hub';
      throw new ScriptCallError(
        'model_unavailable',
        `None of the candidates is currently available ${scope}. Tried: ${tried.join(', ')}.`,
      );
    },
  };
}
