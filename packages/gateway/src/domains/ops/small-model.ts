/**
 * Summary AI (commit / session-title) and the generic small-model path (TTS
 * summaries, PR text). OpenCode-backed calls go through the clean LLM gateway;
 * custom mode calls the user's own OpenAI-compatible endpoint.
 */
import { guard } from 'radashi';
import { Effect } from 'effect';
import type { SettingsStore } from '../config/settings-store.ts';
import { isBlockedProviderId, parseModelRef, type LlmDelegate, type LlmModelRef } from '../llm/index.ts';
import type { ProviderTransport } from '../swarm/provider/index.ts';
import { fail, isRecord, text, type Body } from '../workspace/http.ts';

const TEST_TIMEOUT_MS = 15_000;
const MODELS_TIMEOUT_MS = 8_000;
const GENERATE_TIMEOUT_MS = 60_000;
// Generous default: thinking models that can't be switched off spend part of
// this budget on reasoning before the actual answer.
const DEFAULT_MAX_OUTPUT_TOKENS = 4_000;
const DEFAULT_CONTEXT_TOKENS = 64_000;
const OUTPUT_RESERVE_TOKENS = 4_000;
const SUMMARY_PROMPT_KEYS: Record<string, string> = {
  commit: 'summaryCommitPrompt',
  'session-title': 'summarySessionTitlePrompt',
};
const extractionPurposes = new Set(['automation:memory', 'automation:matter', 'automation:summary']);

/** In-process metering only. Never serialize provider responses into the public result. */
interface GenerationObserver {
  begin(model: LlmModelRef): Promise<void>;
  receipt(meta: { id?: unknown; usage?: unknown }): void;
}

export type SmallModelSource =
  | 'request' | 'settings' | 'family-scan' | 'keyword-scan' | 'session-model'
  | 'summary-provider' | 'summary-default' | 'summary-custom';

export interface ResolvedSmallModel extends LlmModelRef {
  readonly source: SmallModelSource;
}

export interface SmallModelResult extends ResolvedSmallModel {
  readonly text: string;
  /** `providerID/modelID` */
  readonly model: string;
  readonly inputTruncated?: true;
}

export interface SmallModelGenerateInput {
  readonly prompt?: unknown;
  readonly system?: unknown;
  readonly maxOutputTokens?: unknown;
  readonly model?: unknown;
  readonly directory?: unknown;
  readonly preferredProviderID?: unknown;
  readonly preferredModelID?: unknown;
  readonly restrictToPreferredProvider?: unknown;
  readonly purpose?: unknown;
}

export interface SmallModelDescribeInput {
  readonly directory?: string;
  readonly preferredProviderID?: string;
  readonly preferredModelID?: string;
  readonly purpose?: string;
}

export type SmallModelTestResult = { ok: true } | { ok: false; code: string; message?: string };

export interface SmallModelDeps {
  readonly settings: SettingsStore;
  readonly llm?: LlmDelegate;
  readonly fetchImpl?: typeof fetch;
  /** OpenCode's own default model. Without it the first connected catalog model stands in. */
  readonly defaultModel?: (directory: string | undefined, signal: AbortSignal) => Promise<LlmModelRef | null>;
  /** Optional Y6 Swarm ProviderTransport for local-first & Tandem-routed provider HTTP calls. */
  readonly providerTransport?: ProviderTransport;
}

type CatalogModel = LlmModelRef & { family?: string; release_date?: string; cost?: { input?: number } };
export interface SmallModelCatalog {
  readonly connected: readonly string[];
  readonly models: readonly unknown[];
}

export function summaryErrorMessage(error: unknown, secrets: readonly string[] = []): string {
  let message = typeof error === 'string' ? error : (error as { message?: unknown } | null)?.message;
  if (typeof message !== 'string' || !message.trim()) message = 'Model request failed';
  let redacted = message as string;
  for (const secret of secrets) {
    if (secret.trim()) redacted = redacted.split(secret).join('[REDACTED]');
  }
  return redacted
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/((?:api[_-]?key|api[_-]?token|access[_-]?token|authorization|password|secret)["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi, '$1[REDACTED]')
    .replace(/\bsk-[a-zA-Z0-9_-]+/g, '[REDACTED]')
    .slice(0, 2000);
}

const FAMILY_PRIORITY = ['gemini-flash', 'gpt-nano', 'claude-haiku'];

// Tokenize model ids so "mini" does not match inside "gemini".
const hasToken = (id: string, token: string) => id.toLowerCase().split(/[^a-z0-9]+/).includes(token);

const KEYWORD_TIERS: ReadonlyArray<(model: CatalogModel) => boolean> = [
  (model) => model.family === 'gemini-flash' || hasToken(model.modelID, 'flash'),
  (model) => model.family === 'gpt-nano' || hasToken(model.modelID, 'nano'),
  (model) => model.family === 'claude-haiku' || hasToken(model.modelID, 'haiku'),
  ...['mini', 'lite', 'turbo', 'instant', 'small', 'chat'].map((token) => (model: CatalogModel) => hasToken(model.modelID, token)),
];

const keywordTier = (model: CatalogModel) => {
  const tier = KEYWORD_TIERS.findIndex((test) => test(model));
  return tier < 0 ? Number.POSITIVE_INFINITY : tier;
};

const inputCost = (model: CatalogModel) => {
  const input = model.cost?.input;
  return typeof input === 'number' && Number.isFinite(input) ? input : Number.POSITIVE_INFINITY;
};

/** Cheapest input cost first; missing cost last; newer release_date wins ties. */
const compareCandidates = (a: CatalogModel, b: CatalogModel) =>
  (inputCost(a) === inputCost(b) ? 0 : inputCost(a) - inputCost(b))
  || String(b.release_date || '').localeCompare(String(a.release_date || ''));

const rankSmallModels = (models: readonly CatalogModel[]) => models
  .filter((model) => Number.isFinite(keywordTier(model)))
  .sort((a, b) => keywordTier(a) - keywordTier(b) || compareCandidates(a, b));

/**
 * Settings override, then the preferred (session) provider, then a family /
 * keyword + cheapest-first scan of the other connected providers.
 */
export function resolveSmallModel(input: {
  catalog: SmallModelCatalog | null;
  settingsSmallModel?: string | null;
  preferredProviderID?: string;
  preferredModelID?: string;
}): ResolvedSmallModel | null {
  const fromSettings = modelRef(input.settingsSmallModel);
  if (fromSettings && !isBlockedProviderId(fromSettings.providerID)) return { ...fromSettings, source: 'settings' };

  const connected = (input.catalog?.connected ?? []).filter((id) => !isBlockedProviderId(id));
  const models = (input.catalog?.models ?? []) as readonly CatalogModel[];
  const modelsOf = (providerID: string) => models.filter((model) => model.providerID === providerID);
  const pick = (model: CatalogModel, source: SmallModelSource): ResolvedSmallModel =>
    ({ providerID: model.providerID, modelID: model.modelID, source });
  const byFamily = (providerIDs: readonly string[]) => {
    for (const family of FAMILY_PRIORITY) {
      for (const providerID of providerIDs) {
        const [match] = modelsOf(providerID).filter((model) => model.family === family).sort(compareCandidates);
        if (match) return pick(match, 'family-scan');
      }
    }
    return null;
  };

  // A caller with a session context stays on that provider: never silently
  // switch to a different provider's subscription.
  const preferred = input.preferredProviderID && connected.includes(input.preferredProviderID) ? input.preferredProviderID : null;
  if (preferred) {
    const family = byFamily([preferred]);
    if (family) return family;
    const [ranked] = rankSmallModels(modelsOf(preferred));
    if (ranked) return pick(ranked, 'keyword-scan');
    if (input.preferredModelID) return { providerID: preferred, modelID: input.preferredModelID, source: 'session-model' };
  }

  const others = connected.filter((id) => id !== preferred);
  const family = byFamily(others);
  if (family) return family;
  const [best] = rankSmallModels(others.flatMap(modelsOf));
  return best ? pick(best, 'keyword-scan') : null;
}

function modelRef(value: unknown): LlmModelRef | null {
  const ref = parseModelRef(value);
  return ref?.modelID ? ref : null;
}

/** ~4 chars/token, so a huge input never blows the model's context window. */
export function clampPromptToModelLimit(prompt: string, contextTokens?: number) {
  const context = contextTokens && contextTokens > 0 ? contextTokens : DEFAULT_CONTEXT_TOKENS;
  const maxChars = Math.max(1_000, context - OUTPUT_RESERVE_TOKENS) * 4;
  return prompt.length <= maxChars
    ? { prompt, truncated: false }
    : { prompt: `${prompt.slice(0, maxChars)}…`, truncated: true };
}

const parseBaseURL = (value: string): string | null => {
  return guard(() => {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
    return url.toString().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  }) ?? null;
};

const parseJson = (value: string): any => {
  return guard(() => JSON.parse(value)) ?? null;
};

const responseDetail = (bodyText: string, fallback: string): string => {
  const payload = parseJson(bodyText);
  const message = [payload?.error?.message, payload?.error, payload?.message].find((value) => typeof value === 'string');
  if (message) return message;
  return (!payload && bodyText && !bodyText.trimStart().startsWith('<') ? bodyText : fallback) || 'Custom API request failed';
};

const messageContent = (completion: Body) =>
  String(((completion.choices as Array<{ message?: { content?: unknown } }> | undefined)?.[0]?.message?.content) ?? '').trim();

interface CustomTarget {
  readonly baseURL: string;
  readonly apiToken: string;
  readonly modelID: string;
  readonly swarmProviderID?: string;
}

export function createSmallModelService(deps: SmallModelDeps) {
  const { settings, providerTransport } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;

  const llm = () => {
    if (!deps.llm) throw fail(503, 'runtime_unavailable', 'Agent runtime inference is not available');
    return deps.llm;
  };

  const savedCustom = (saved: Body): CustomTarget => ({
    baseURL: text(saved.summaryCustomBaseURL),
    apiToken: text(saved.summaryCustomAPIToken),
    modelID: text(saved.summaryCustomModelID) || text(saved.summaryModelID),
    ...(text(saved.summarySwarmProviderID) ? { swarmProviderID: text(saved.summarySwarmProviderID) } : {}),
  });

  /** Blank request fields reuse saved values: the settings page never holds the redacted token. */
  const requestedCustom = async (input: Body): Promise<CustomTarget> => {
    const saved = savedCustom(await settings.read());
    const swarmProviderID = text(input.swarmProviderID) || saved.swarmProviderID;
    return {
      baseURL: text(input.baseURL) || saved.baseURL,
      apiToken: text(input.apiToken) || saved.apiToken,
      modelID: text(input.modelID) || saved.modelID,
      ...(swarmProviderID ? { swarmProviderID } : {}),
    };
  };

  const resolveSwarmProviderId = async (target: CustomTarget, baseURL: string | null): Promise<string | null> => {
    if (!providerTransport) return null;
    if (target.swarmProviderID && (await providerTransport.hasBinding(target.swarmProviderID))) {
      return target.swarmProviderID;
    }
    return baseURL ? providerTransport.resolveProviderIdByUrl(baseURL) : null;
  };

  const completeCustomTarget = async (saved: Body): Promise<CustomTarget> => {
    const target = savedCustom(saved);
    const baseURL = parseBaseURL(target.baseURL);
    const swarmProviderID = await resolveSwarmProviderId(target, baseURL);
    if (swarmProviderID && target.modelID) {
      return { ...target, swarmProviderID };
    }
    if (!target.baseURL || !target.apiToken || !target.modelID) {
      throw fail(400, 'validation_error', 'Custom summary API requires a Base URL, model ID, and API token');
    }
    return target;
  };

  const request = (url: string, token: string, signal: AbortSignal, payload?: unknown) => fetchImpl(url, {
    method: payload === undefined ? 'GET' : 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    redirect: 'error',
    signal,
  });

  const requestCustom = async (
    target: CustomTarget,
    baseURL: string | null,
    subPath: string,
    signal: AbortSignal | undefined,
    timeoutMs: number | null,
    payload?: unknown,
    meta: { readonly model?: string; readonly purpose?: string } = {},
  ): Promise<Response> => {
    const swarmProviderId = await resolveSwarmProviderId(target, baseURL);
    if (swarmProviderId && providerTransport) {
      return providerTransport.fetch(swarmProviderId, subPath, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: {
          Accept: 'application/json',
          ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        ...(signal ? { signal } : {}),
        ...(meta.model ? { model: meta.model } : {}),
        ...(meta.purpose ? { purpose: meta.purpose } : {}),
      });
    }
    if (!baseURL) throw fail(400, 'validation_error', 'Custom summary API Base URL is invalid');
    const effectiveSignal = timeoutMs != null ? timed(timeoutMs, signal) : (signal ?? new AbortController().signal);
    return request(`${baseURL}${subPath}`, target.apiToken, effectiveSignal, payload);
  };

  const timed = (timeoutMs: number, signal?: AbortSignal) =>
    signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);

  async function completeCustom(
    target: CustomTarget,
    messages: unknown[],
    maxTokens: number | undefined,
    signal?: AbortSignal,
    purpose?: string,
    observer?: GenerationObserver,
  ) {
    const baseURL = parseBaseURL(target.baseURL);
    const swarmProviderId = await resolveSwarmProviderId(target, baseURL);
    if (!baseURL && !swarmProviderId) throw fail(400, 'validation_error', 'Custom summary API Base URL is invalid');
    const failure = (status: number, message: string) => fail(status, 'upstream_error', summaryErrorMessage(message, [target.apiToken]));
    const response = await requestCustom(
      target,
      baseURL,
      '/chat/completions',
      signal,
      swarmProviderId ? null : GENERATE_TIMEOUT_MS,
      { model: target.modelID, messages, max_tokens: maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS, stream: false },
      { model: target.modelID, purpose: purpose || 'small-model' },
    ).catch((error) => { throw failure(502, summaryErrorMessage(error, [target.apiToken])); });
    const bodyText = await response.text().catch(() => '');
    if (!response.ok) {
      throw failure(response.status, `Custom summary API request failed with ${response.status}: ${responseDetail(bodyText, response.statusText)}`);
    }
    const payload = parseJson(bodyText);
    observer?.receipt({ id: payload?.id, usage: payload?.usage });
    const choice = payload?.choices?.[0];
    const content = choice?.message?.content;
    const answer = typeof content === 'string'
      ? content
      : Array.isArray(content) ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('') : '';
    if (answer.trim()) return answer.trim();
    if (text(choice?.message?.reasoning_content)) {
      throw failure(502, 'Custom summary API spent the output budget on reasoning and returned no answer'
        + (choice.finish_reason ? ` (finish_reason: ${choice.finish_reason})` : ''));
    }
    throw failure(502, 'Custom summary API returned no message content');
  }

  async function defaultModel(directory: string | undefined, signal: AbortSignal): Promise<LlmModelRef> {
    let resolved: LlmModelRef | null;
    try {
      resolved = (await deps.defaultModel?.(directory, signal)) ?? null;
      if (!resolved) {
        const catalog = await llm().catalog(signal);
        resolved = (catalog.models as LlmModelRef[]).find((model) =>
          catalog.connected.includes(model.providerID) && !isBlockedProviderId(model.providerID)) ?? null;
      }
    } catch (error) {
      if ((error as { code?: unknown }).code === 'runtime_unavailable') throw error;
      throw fail(502, 'upstream_error', `OpenCode default model is unavailable (${summaryErrorMessage(error)})`);
    }
    if (!resolved?.providerID || !resolved.modelID) throw fail(404, 'no_provider', 'No OpenCode default model is configured');
    return { providerID: resolved.providerID, modelID: resolved.modelID };
  }

  const summaryModel = async (saved: Body, directory: string | undefined, signal: AbortSignal): Promise<ResolvedSmallModel> => {
    const providerID = text(saved.summaryProviderID);
    const modelID = text(saved.summaryModelID);
    if (providerID && modelID) return { providerID, modelID, source: 'summary-provider' };
    return { ...(await defaultModel(directory, signal)), source: 'summary-default' };
  };

  const settingsOverride = (saved: Body) => (saved.smallModelUseDefault === false ? text(saved.smallModelOverride) : '');

  const genericModel = async (saved: Body, input: SmallModelDescribeInput, signal: AbortSignal) => {
    const settingsSmallModel = settingsOverride(saved);
    // An explicit override never depends on the catalog being reachable.
    const override = resolveSmallModel({ catalog: null, settingsSmallModel });
    if (override) return override;
    if (!deps.llm) return null;
    return resolveSmallModel({
      catalog: await deps.llm.catalog(signal),
      preferredProviderID: input.preferredProviderID,
      preferredModelID: input.preferredModelID,
    });
  };

  async function throughGateway(
    resolved: ResolvedSmallModel,
    prompt: string,
    system: string,
    maxOutputTokens: number | undefined,
    signal: AbortSignal,
    observer?: GenerationObserver,
  ): Promise<SmallModelResult> {
    const clamped = clampPromptToModelLimit(prompt);
    const model = `${resolved.providerID}/${resolved.modelID}`;
    const inference = llm();
    await observer?.begin(resolved);
    const completion = await inference.complete(
      { model, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: clamped.prompt }] },
      signal,
      maxOutputTokens ? { maxOutputTokens } : undefined,
    ).catch((error) => {
      const status = typeof error?.status === 'number' ? error.status : 502;
      throw fail(status, typeof error?.code === 'string' ? error.code : 'upstream_error', summaryErrorMessage(error));
    });
    observer?.receipt({ id: completion.id ?? completion.requestId, usage: completion.usage });
    return { text: messageContent(completion), ...resolved, model, ...(clamped.truncated ? { inputTruncated: true } : {}) };
  }

  async function generate(input: SmallModelGenerateInput, signal: AbortSignal = new AbortController().signal, observer?: GenerationObserver): Promise<SmallModelResult> {
    const prompt = text(input.prompt);
    if (!prompt) throw fail(400, 'validation_error', 'prompt is required');
    const requested = Number(input.maxOutputTokens);
    const maxOutputTokens = Number.isSafeInteger(requested) && requested > 0 ? requested : undefined;
    const directory = text(input.directory) || undefined;
    const purpose = text(input.purpose);
    const saved = await settings.read();

    const promptKey = SUMMARY_PROMPT_KEYS[purpose];
    if (promptKey || (extractionPurposes.has(purpose) && input.model == null)) {
      const system = (promptKey && text(saved[promptKey])) || text(input.system);
      let resolved: ResolvedSmallModel | null = null;
      try {
        if (saved.summaryModelMode === 'custom') {
          const target = await completeCustomTarget(saved);
          await observer?.begin({ providerID: 'custom', modelID: target.modelID });
          const clamped = clampPromptToModelLimit(prompt);
          const answer = await completeCustom(
            target,
            [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: clamped.prompt }],
            maxOutputTokens,
            signal,
            purpose,
            observer,
          );
          return {
            text: answer, providerID: 'custom', modelID: target.modelID, model: `custom/${target.modelID}`, source: 'summary-custom',
            ...(clamped.truncated ? { inputTruncated: true } : {}),
          };
        }
        resolved = await summaryModel(saved, directory, signal);
        return await throughGateway(resolved, prompt, system, maxOutputTokens, signal, observer);
      } catch (error) {
        const isCustom = saved.summaryModelMode === 'custom';
        console.error('[small-model] summary generation failed:', {
          purpose,
          providerID: isCustom ? 'custom' : resolved?.providerID ?? 'default',
          modelID: isCustom ? savedCustom(saved).modelID : resolved?.modelID ?? 'default',
          code: (error as { code?: unknown }).code,
          status: (error as { status?: unknown }).status,
          message: summaryErrorMessage(error, [savedCustom(saved).apiToken]),
        });
        throw error;
      }
    }

    const preferredProviderID = text(input.preferredProviderID) || undefined;
    const explicit = modelRef(input.model);
    if (extractionPurposes.has(purpose) && !explicit) throw fail(400, 'validation_error', 'Invalid extraction model');
    const resolved: ResolvedSmallModel | null = explicit
      ? { ...explicit, source: 'request' }
      : await genericModel(saved, { preferredProviderID, preferredModelID: text(input.preferredModelID) || undefined }, signal);
    if (!resolved) {
      llm();
      throw fail(404, 'no_provider', 'No small model available — no connected OpenCode provider has a suitable model');
    }
    if (input.restrictToPreferredProvider === true
      && resolved.source !== 'settings' && resolved.source !== 'request'
      && resolved.providerID !== preferredProviderID) {
      throw fail(404, 'no_provider', 'No small model available within the session provider');
    }
    return throughGateway(resolved, prompt, text(input.system), maxOutputTokens, signal, observer);
  }

  /** Reports which model would be used, without calling it. */
  async function describe(input: SmallModelDescribeInput = {}, signal: AbortSignal = new AbortController().signal) {
    const saved = await settings.read();
    if (!SUMMARY_PROMPT_KEYS[input.purpose ?? ''] && !extractionPurposes.has(input.purpose ?? '')) return genericModel(saved, input, signal);
    if (saved.summaryModelMode === 'custom') {
      const { baseURL, apiToken, modelID } = savedCustom(saved);
      return baseURL && apiToken && modelID ? { providerID: 'custom', modelID, source: 'summary-custom' as const } : null;
    }
    if (!deps.llm) return null;
    return summaryModel(saved, input.directory, signal).catch((error) => {
      if ((error as { status?: unknown }).status === 404) return null;
      throw error;
    });
  }

  async function testCustom(input: Body, signal?: AbortSignal): Promise<SmallModelTestResult> {
    const target = await requestedCustom(input);
    const baseURL = parseBaseURL(target.baseURL);
    const swarmProviderId = await resolveSwarmProviderId(target, baseURL);
    if ((!baseURL || !target.apiToken) && !swarmProviderId) return { ok: false, code: 'incomplete' };
    if (!target.modelID) return { ok: false, code: 'incomplete' };
    try {
      const response = await requestCustom(
        target,
        baseURL,
        '/chat/completions',
        signal,
        TEST_TIMEOUT_MS,
        { model: target.modelID, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false },
        { model: target.modelID, purpose: 'small-model-test' },
      );
      const bodyText = await response.text().catch(() => '');
      if (!response.ok) {
        const { status } = response;
        const code = status === 401 || status === 403 ? 'token'
          : status === 404 || /model_not_found|invalid_model|model[_ ]?not[_ ]found/i.test(bodyText)
            || (status === 400 && /model/i.test(bodyText)) ? 'model'
          : 'baseURL';
        return { ok: false, code, message: summaryErrorMessage(`HTTP ${status}: ${responseDetail(bodyText, response.statusText)}`, [target.apiToken]) };
      }
      const payload = parseJson(bodyText);
      if (!isRecord(payload) || !Array.isArray(payload.choices)) {
        return { ok: false, code: 'baseURL', message: 'The endpoint returned an invalid OpenAI-compatible response.' };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, code: 'baseURL', message: summaryErrorMessage(error, [target.apiToken]) };
    }
  }

  async function testProvider(input: Body, signal: AbortSignal): Promise<SmallModelTestResult> {
    const providerID = text(input.providerID);
    const modelID = text(input.modelID);
    if (Boolean(providerID) !== Boolean(modelID)) return { ok: false, code: 'model', message: 'Select both a provider and a model.' };
    try {
      const resolved = await summaryModel({ summaryProviderID: providerID, summaryModelID: modelID }, undefined, signal);
      const result = await throughGateway(resolved, 'Reply with OK only.', '', undefined, signal);
      return result.text ? { ok: true } : { ok: false, code: 'empty_response', message: 'The provider returned no assistant text.' };
    } catch (error) {
      const { code, status } = error as { code?: unknown; status?: unknown };
      return {
        ok: false,
        code: code === 'no_provider' ? 'no_provider' : status === 404 ? 'model' : 'generation_failed',
        message: summaryErrorMessage(error),
      };
    }
  }

  const test = (input: Body, signal: AbortSignal = new AbortController().signal) =>
    input.mode === 'provider' ? testProvider(input, signal) : testCustom(input, signal);

  /** Any failure is an empty list: the settings field stays free-form. */
  async function listCustomModels(input: Body, callerSignal?: AbortSignal): Promise<string[]> {
    const target = await requestedCustom(input);
    const baseURL = parseBaseURL(target.baseURL);
    const swarmProviderId = await resolveSwarmProviderId(target, baseURL);
    if ((!baseURL || !target.apiToken) && !swarmProviderId) return [];
    return Effect.runPromise(Effect.tryPromise(async (fiberSignal) => {
      const signal = callerSignal ? AbortSignal.any([callerSignal, fiberSignal]) : fiberSignal;
      const response = await requestCustom(
        target,
        baseURL,
        '/models',
        signal,
        null,
        undefined,
        { purpose: 'small-model-list' },
      );
      if (!response.ok) return [];
      const payload = parseJson(await response.text());
      const rows: unknown[] = [payload?.data, payload?.models, payload].find(Array.isArray) ?? [];
      return [...new Set(rows.map((row) => text(typeof row === 'string' ? row : (row as Body | null)?.id)).filter(Boolean))];
    }).pipe(Effect.timeout(MODELS_TIMEOUT_MS), Effect.orElseSucceed((): string[] => [])));
  }

  return { generate, describe, test, listCustomModels };
}

export type SmallModelService = ReturnType<typeof createSmallModelService>;
