import { randomUUID } from 'node:crypto';
import { shake } from 'radashi';
import { Effect, Option } from 'effect';
import type {
  CleanLlmCompletionInput,
  CleanLlmCompletionResponse,
  CleanLlmToolCall,
  CreateChatCompletionFn,
} from '../assistants/harness-types.ts';
import {
  createLlmBridgeRuntime,
  generateCleanCompletion,
  runAbortable,
  type CleanBridgeResult,
  type GenerateCleanCompletionInput,
} from './bridge-client.ts';
import { isConnectedModel, loadConnectedCatalog, parseModelRef, type LlmModelRef } from './catalog.ts';
import type { BridgeHttpTransport } from './bridge-plugin.ts';
import type { ProviderTransport } from '../swarm/provider/index.ts';
import { OpenCode } from '@opencode/client';

const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export class LlmError extends Error {
  /** Lets Effect error channels discriminate with `Effect.catchTag`. */
  readonly _tag = 'LlmError' as const;
  readonly code: string;
  readonly statusCode: number;
  /** Same value as `statusCode`, under the name gateway routes read. */
  readonly status: number;
  providerFailure?: Record<string, unknown>;
  bridgeErrorType?: string;

  constructor(code: string, statusCode: number, message?: string) {
    super(message || code);
    this.code = code;
    this.statusCode = statusCode;
    this.status = statusCode;
  }
}

/** Single attachment payload cap (decoded bytes). Composer UI allows larger drafts; gateway enforces this. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const TEXT_FILE_MIME = /^(text\/|application\/(json|javascript|xml|sql|yaml|x-yaml|toml))/i;

/**
 * Strict data-URL parse. Returns null when the URI is not a well-formed data URL.
 * Decoded size is checked against MAX_ATTACHMENT_BYTES.
 */
export function parseDataUrl(url: unknown) {
  if (typeof url !== 'string' || !url.startsWith('data:')) return null;
  const comma = url.indexOf(',');
  if (comma < 5) return null;
  const meta = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  if (!meta || !payload) return null;
  const parts = meta.split(';');
  const mime = /^[\w.+-]+\/[\w.+-]+$/.test(parts[0]!) ? parts[0]! : null;
  if (!mime) return null;
  const isBase64 = parts.some(part => part.toLowerCase() === 'base64');
  let bytes: Buffer;
  try { bytes = isBase64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8'); }
  catch { return null; }
  // Reject corrupt base64 that decodes to empty while payload was non-empty.
  if (isBase64 && !bytes.length && payload.replace(/\s/g, '').length) return null;
  if (bytes.length > MAX_ATTACHMENT_BYTES) throw Object.assign(new Error(`Attachment exceeds ${MAX_ATTACHMENT_BYTES} byte limit`), { code: 'validation_error' });
  return { mime, bytes, isBase64, byteLength: bytes.length };
}

const prepareMessages = (messages: ReadonlyArray<any>, forwardImageParts: boolean) => messages.map(message => {
  const descriptions: string[] = [];
  const images: any[] = [];
  for (const part of message.parts ?? []) {
    const parsed = parseDataUrl(part.url);
    if (!parsed) throw Object.assign(new Error('Attachment data URL is malformed'), { code: 'validation_error' });
    if (forwardImageParts && part.mime.startsWith('image/')) {
      images.push({ ...part, url: `data:${part.mime};base64,${parsed.bytes.toString('base64')}` });
    } else {
      const label = `[${part.mime.startsWith('image/') ? 'image' : 'file'}: ${part.filename || 'attachment'} (${part.mime})]`;
      descriptions.push(TEXT_FILE_MIME.test(part.mime) ? `${label}\n${parsed.bytes.toString('utf8').slice(0, 100_000)}` : label);
    }
  }
  return { ...message, content: [message.content, ...descriptions].filter(Boolean).join('\n'), ...(images.length ? { parts: images } : { parts: undefined }) };
});

export type GenerateCompletionFn = (input: GenerateCleanCompletionInput) => Promise<CleanBridgeResult>;

export interface GenerateTextInput extends Omit<GenerateCleanCompletionInput, 'messages' | 'signal'> {
  readonly messages: ReadonlyArray<any>;
  readonly signal?: AbortSignal | null;
  readonly timeoutMs?: number;
  readonly retryEmptyTextUntilCancelled?: boolean;
  readonly forwardImageParts?: boolean;
  readonly generateCompletion?: GenerateCompletionFn;
}

// Retrying this single inference call cannot replay tools: their execution belongs to the caller.
export async function generateOpenCodeText({ messages, signal, timeoutMs = 0,
  retryEmptyTextUntilCancelled = false, forwardImageParts = false,
  generateCompletion = generateCleanCompletion, ...options }: GenerateTextInput): Promise<CleanBridgeResult> {
  signal?.throwIfAborted();
  const attempts = Effect.gen(function* () {
    const prepared = yield* Effect.try({ try: () => prepareMessages(messages, forwardImageParts), catch: (cause) => cause });
    const cacheKey = options.cacheKey || randomUUID();
    for (let attempt = 0; ; attempt++) {
      const result = yield* Effect.tryPromise({
        // The caller's signal goes first so its abort reason reaches the bridge.
        try: (fiberSignal) => generateCompletion({ ...options, cacheKey, messages: prepared,
          signal: signal ? AbortSignal.any([signal, fiberSignal]) : fiberSignal }),
        catch: (cause) => cause,
      });
      if (result.finishReason === 'length' || result.finishReason === 'content-filter' || result.finishReason === 'error') {
        return yield* Effect.fail(Object.assign(new Error(`LLM inference ended with ${result.finishReason}`), { code: 'upstream_error' }));
      }
      if (result.text?.trim() || result.toolCalls?.length) return result;
      if (!retryEmptyTextUntilCancelled && attempt >= 2) {
        return yield* Effect.fail(Object.assign(new Error('LLM returned no text or tool calls'), { code: 'upstream_error' }));
      }
      yield* Effect.sleep(Math.min(500 * (2 ** Math.min(attempt, 6)), 30_000));
    }
  });
  const bounded = timeoutMs > 0
    ? attempts.pipe(
        Effect.timeoutOption(timeoutMs),
        Effect.flatMap(Option.match({
          onNone: () => Effect.fail(new Error('LLM inference timed out')),
          onSome: (result) => Effect.succeed(result),
        })),
      )
    : attempts;
  return runAbortable(bounded, signal);
}

const normalizeCompletionFilePart = (part: unknown) => {
  if (!isRecord(part) || part.type !== 'file') return null;
  if (typeof part.mime !== 'string' || !part.mime.trim()) return null;
  if (typeof part.url !== 'string' || !part.url.trim()) return null;
  const url = part.url.trim();
  if (!url.startsWith('data:')) {
    throw new LlmError('validation_error', 400, 'file part url must be a data URL');
  }
  let parsed;
  try {
    parsed = parseDataUrl(url);
  } catch (error: any) {
    if (error?.code === 'validation_error') {
      throw new LlmError('validation_error', 400, error.message || 'attachment too large');
    }
    throw error;
  }
  if (!parsed) {
    throw new LlmError('validation_error', 400, 'file part data URL is malformed');
  }
  if (parsed.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new LlmError('validation_error', 400, `Attachment exceeds ${MAX_ATTACHMENT_BYTES} byte limit`);
  }
  return {
    type: 'file',
    mime: part.mime.trim(),
    url,
    ...(typeof part.filename === 'string' && part.filename.trim() ? { filename: part.filename.trim() } : {}),
  };
};

const normalizeMessages = (messages: unknown) => {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new LlmError('validation_error', 400, 'messages is required');
  }
  return messages.map((message) => {
    if (!isRecord(message) || (typeof message.content !== 'string' && !(message.role === 'assistant' && message.content == null && Array.isArray(message.tool_calls)))) {
      throw new LlmError('validation_error', 400, 'each message needs role and string content');
    }
    const role = message.role;
    if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') {
      throw new LlmError('validation_error', 400, 'message role must be system, user, assistant, or tool');
    }
    const parts = Array.isArray(message.parts)
      ? message.parts.map(normalizeCompletionFilePart).filter(Boolean)
      : [];
    const normalized: Record<string, unknown> = { role, content: message.content ?? '' };
    if (role === 'tool') {
      if (typeof message.tool_call_id !== 'string' || !message.tool_call_id || typeof message.name !== 'string' || !message.name) throw new LlmError('validation_error', 400, 'tool result needs name and tool_call_id');
      normalized.tool_call_id = message.tool_call_id;
      normalized.name = message.name;
    }
    if (role === 'assistant' && message.tool_calls != null) {
      if (!Array.isArray(message.tool_calls)) throw new LlmError('validation_error', 400, 'tool_calls must be an array');
      normalized.tool_calls = message.tool_calls.map((call: any) => {
        if (typeof call?.id !== 'string' || !call.id || typeof call.function?.name !== 'string' || !call.function.name || typeof call.function?.arguments !== 'string') throw new LlmError('validation_error', 400, 'Invalid assistant tool call');
        try { JSON.parse(call.function.arguments); } catch { throw new LlmError('validation_error', 400, 'Invalid tool arguments'); }
        return { id: call.id, type: 'function', function: { name: call.function.name, arguments: call.function.arguments } };
      });
    }
    return parts.length > 0 ? { ...normalized, parts } : normalized;
  });
};

const completionId = () => `chatcmpl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

export function toOpenAICompletion({ id, model, text, toolCalls = [], usage, created = Math.floor(Date.now() / 1000) }: {
  id: string;
  model: string;
  text: string;
  toolCalls?: CleanBridgeResult['toolCalls'];
  usage?: CleanBridgeResult['usage'];
  created?: number;
}) {
  const calls: CleanLlmToolCall[] = toolCalls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }));
  return {
    id,
    object: 'chat.completion' as const,
    created,
    model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls } : {}) },
      finish_reason: calls.length ? 'tool_calls' : 'stop',
    }],
    usage: { prompt_tokens: usage?.inputTokens ?? 0, completion_tokens: usage?.outputTokens ?? 0, total_tokens: (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0), prompt_tokens_details: { cached_tokens: usage?.cacheReadInputTokens ?? 0 } },
  };
}

/** In-process limits of one completion; an HTTP body can never set them. */
export interface LlmCompleteOptions {
  readonly maxOutputTokens?: number;
}

/** Inference over the connected agent runtime. */
export interface LlmDelegate {
  readonly catalog: (signal?: AbortSignal) => Promise<{ connected: string[]; providers: unknown[]; models: unknown[] }>;
  readonly complete: (
    input: Record<string, unknown>,
    signal: AbortSignal,
    options?: LlmCompleteOptions,
  ) => Promise<Record<string, unknown>>;
}

/** Metadata attached to a Y6 streaming provider passthrough request. */
export interface ProviderForwardMeta {
  readonly requestId?: string;
  readonly attemptId?: string;
  readonly callId?: string;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly agent?: string;
  readonly model?: string;
  readonly purpose?: string;
  readonly signal?: AbortSignal;
}

/**
 * Adapts a Y6 `ProviderTransport` into `bridge-plugin`'s `httpTransport` seam.
 * Returns `null` for providers not managed by Y6 so non-shared providers keep their direct path.
 */
export function createBridgeHttpTransport(providerTransport: ProviderTransport): BridgeHttpTransport {
  return async ({ providerID, modelID, baseURL, request }) => {
    const targetProviderId =
      providerID && (await providerTransport.hasBinding(providerID))
        ? providerID
        : await providerTransport.resolveProviderIdByUrl(request.url);
    if (!targetProviderId) return null;

    let pathAndQuery: string;
    if (providerTransport.relativePathForUrl) {
      pathAndQuery = await providerTransport.relativePathForUrl(targetProviderId, request.url);
    } else {
      const parsed = new URL(request.url);
      let pathname = parsed.pathname || '/';
      if (baseURL) {
        try {
          const basePath = new URL(baseURL).pathname.replace(/\/+$/, '');
          if (basePath && basePath !== '/' && (pathname === basePath || pathname.startsWith(`${basePath}/`))) {
            pathname = pathname.slice(basePath.length) || '/';
          }
        } catch {
          // keep parsed pathname
        }
      }
      pathAndQuery = `${pathname}${parsed.search}`;
    }

    const method = request.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD' && request.body !== null;
    const body = hasBody ? new Uint8Array(await request.arrayBuffer()) : undefined;
    return providerTransport.fetch(targetProviderId, pathAndQuery, {
      method,
      headers: request.headers,
      ...(body ? { body } : {}),
      signal: request.signal,
      model: modelID ? `${providerID}/${modelID}` : undefined,
      purpose: 'llm.bridge',
    });
  };
}

/** Host-side collaborators of one completion. None of them can be set by an HTTP body. */
export interface ChatCompletionDeps {
  readonly buildOpenCodeUrl?: GenerateCleanCompletionInput['buildOpenCodeUrl'];
  readonly getOpenCodeAuthHeaders?: GenerateCleanCompletionInput['getOpenCodeAuthHeaders'];
  readonly clientFactory?: GenerateCleanCompletionInput['clientFactory'];
  readonly ensureBridgeDirectory?: GenerateCleanCompletionInput['ensureBridgeDirectory'];
  readonly runtime?: GenerateCleanCompletionInput['runtime'];
  readonly loadCatalog?: (client: any, options?: { signal?: AbortSignal }) => Promise<{ models: ReadonlyArray<LlmModelRef & { acceptsImages?: boolean }> }>;
  readonly generateText?: (input: GenerateTextInput) => Promise<CleanBridgeResult>;
  /** Optional Y6 Swarm ProviderTransport for local-first & Tandem streaming passthrough. */
  readonly providerTransport?: ProviderTransport;
}

export interface RunChatCompletionInput extends ChatCompletionDeps {
  readonly body: unknown;
  readonly signal?: AbortSignal | null;
  readonly timeoutMs?: number;
  readonly retryEmptyTextUntilCancelled?: boolean;
  readonly cacheKey?: string;
  readonly maxOutputTokens?: number;
  readonly validateToolCalls?: boolean;
}

/**
 * OpenAI-shaped completions against OpenCode's already-connected providers.
 *
 * Non-streaming (`stream: true` → validation_error). The one-shot bridge does
 * not fabricate token callbacks. `body` is untrusted; every other field is an
 * in-process option.
 */
export async function runChatCompletion({
  body,
  buildOpenCodeUrl,
  getOpenCodeAuthHeaders,
  clientFactory,
  ensureBridgeDirectory,
  runtime,
  providerTransport,
  loadCatalog = loadConnectedCatalog,
  generateText = generateOpenCodeText,
  signal = null,
  timeoutMs,
  retryEmptyTextUntilCancelled = false,
  cacheKey,
  maxOutputTokens,
  validateToolCalls = true,
}: RunChatCompletionInput) {
  signal?.throwIfAborted();
  if (!isRecord(body)) throw new LlmError('validation_error', 400, 'JSON body is required');
  // The external inference RPC returns a full turn. This HTTP gateway
  // does not token-stream. Do not emit fake SSE after the fact.
  if (body.stream === true) {
    throw new LlmError(
      'validation_error',
      400,
      'This gateway is non-streaming; omit stream or set stream:false',
    );
  }
  const resolved = parseModelRef(body.model, body.providerID, body.modelID);
  if (!resolved) throw new LlmError('validation_error', 400, 'model or providerID/modelID is required');
  const messages = normalizeMessages(body.messages);
  if (body.variant != null && typeof body.variant !== 'string') {
    throw new LlmError('validation_error', 400, 'variant must be a string or null');
  }
  const variant = body.variant?.trim() || undefined;
  if (body.tools != null && !Array.isArray(body.tools)) throw new LlmError('validation_error', 400, 'tools must be an array');
  const tools = ((body.tools ?? []) as any[]).map(tool => {
    if (tool?.type !== 'function' || typeof tool.function?.name !== 'string' || !tool.function.name || !isRecord(tool.function.parameters)) throw new LlmError('validation_error', 400, 'Invalid tool schema');
    return { name: tool.function.name as string, description: tool.function.description || tool.function.name, inputSchema: tool.function.parameters };
  });

  const client = clientFactory?.() ?? null;
  const catalog = await loadCatalog(client ?? {
    provider: { list: async () => { throw new Error('no client'); } },
    model: { list: async () => { throw new Error('no client'); } },
  }, signal ? { signal } : undefined).catch((error) => {
    signal?.throwIfAborted();
    throw error;
  });
  signal?.throwIfAborted();
  if (!isConnectedModel(catalog, resolved.providerID, resolved.modelID)) {
    throw new LlmError(
      'no_provider',
      400,
      `No connected OpenCode provider for ${resolved.providerID}/${resolved.modelID}`,
    );
  }

  let generated: CleanBridgeResult;
  try {
    generated = await generateText({
      buildOpenCodeUrl,
      getOpenCodeAuthHeaders,
      providerID: resolved.providerID,
      modelID: resolved.modelID,
      ...(variant ? { variant } : {}),
      messages,
      clientFactory,
      ...shake({ ensureBridgeDirectory, runtime, providerTransport }, (value) => !value),
      forwardImageParts: Boolean(catalog.models.find((entry) => (
        entry.providerID === resolved.providerID && entry.modelID === resolved.modelID
      ))?.acceptsImages),
      signal,
      timeoutMs,
      retryEmptyTextUntilCancelled,
      tools,
      ...shake({ cacheKey, maxOutputTokens }, (value) => !value),
    });
  } catch (error: any) {
    if (error instanceof LlmError) throw error;
    if (error?.code === 'validation_error') {
      throw new LlmError('validation_error', 400, error.message || 'validation_error');
    }
    if (error?.code === 'llm_attachment_generation_unavailable') {
      throw new LlmError(
        'llm_attachment_generation_unavailable',
        502,
        typeof error?.message === 'string' && error.message.trim()
          ? error.message
          : 'LLM attachment generation is unavailable',
      );
    }
    const providerFailure = error?.type === 'generation_failed' && isRecord(error.data) ? error.data : null;
    const failureReason = typeof providerFailure?.reason === 'string' ? providerFailure.reason.trim() : '';
    const failureStatus = Number.isInteger(providerFailure?.status) ? `HTTP ${providerFailure.status}` : '';
    const failureSuffix = [failureReason, failureStatus].filter(Boolean).join(', ');
    const baseMessage = typeof error?.message === 'string' && error.message.trim()
      ? error.message
      : 'OpenCode generate failed';
    const failure = new LlmError(
      'upstream_error',
      502,
      failureSuffix && !baseMessage.includes(failureSuffix) ? `${baseMessage} (${failureSuffix})` : baseMessage,
    );
    if (providerFailure) {
      failure.providerFailure = providerFailure;
    }
    if (typeof error?.type === 'string' && error.type.trim()) {
      failure.bridgeErrorType = error.type.trim();
    }
    throw failure;
  }
  const text = typeof generated?.text === 'string' ? generated.text.trim() : '';
  if (!text && !generated?.toolCalls?.length) throw new LlmError('upstream_error', 502, 'OpenCode returned no assistant text');
  if (validateToolCalls && generated.toolCalls?.some(call => !tools.some(tool => tool.name === call.name))) throw new LlmError('upstream_error', 502, 'Model returned an unavailable tool');

  const model = `${resolved.providerID}/${resolved.modelID}`;
  return {
    completion: toOpenAICompletion({ id: completionId(), model, text, toolCalls: generated.toolCalls, usage: generated.usage }),
    providerID: resolved.providerID,
    modelID: resolved.modelID,
    source: generated.source,
    firstTextMs: generated.firstTextMs,
  };
}

/**
 * In-process completion (`CreateChatCompletionFn` once `deps` is bound).
 *
 * `jsonTextEnvelope` is accepted and has no effect: tool calls travel natively,
 * so replies need no JSON text framing.
 */
export async function createChatCompletion(
  input: CleanLlmCompletionInput,
  deps: ChatCompletionDeps = {},
): Promise<CleanLlmCompletionResponse> {
  const { completion, source, firstTextMs } = await runChatCompletion({
    ...deps,
    body: {
      model: input.model,
      providerID: input.providerID,
      modelID: input.modelID,
      variant: input.variant,
      messages: input.messages,
      tools: input.tools,
    },
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    retryEmptyTextUntilCancelled: input.retryEmptyForever === true,
    cacheKey: input.cacheKey,
    maxOutputTokens: input.maxOutputTokens ?? input.max_tokens,
    validateToolCalls: input.validateToolCalls,
  });
  return {
    ...completion,
    source,
    ...(firstTextMs === undefined ? {} : { firstTextMs }),
    usage: { ...completion.usage, cache_read_tokens: completion.usage.prompt_tokens_details.cached_tokens },
  };
}

export interface GatewayLlmDelegateOptions extends Omit<ChatCompletionDeps, 'runtime'> {
  /** Same shape as the sessions domain's `SessionUpstreamService`. Ignored when `clientFactory` is set. */
  readonly upstream?: {
    readonly apiBaseUrl: () => string | null;
    readonly fetch: typeof globalThis.fetch;
  };
}

export interface GatewayLlmDelegate extends LlmDelegate {
  readonly createChatCompletion: CreateChatCompletionFn;
  /** Streams a raw provider HTTP request through Y6 ProviderTransport without one-shot conversion. */
  readonly forwardProviderRequest?: (
    providerID: string,
    request: Request,
    meta?: ProviderForwardMeta,
  ) => Promise<Response>;
  readonly stop: () => Promise<void>;
}

// Catalog failures carry only a code; routes need the status to answer 502 instead of 500.
const withUpstreamStatus = <T>(work: Promise<T>): Promise<T> => work.catch((error) => {
  if (error?.code === 'upstream_error' && !(error instanceof LlmError)) Object.assign(error, { status: 502 });
  throw error;
});

export function createGatewayLlmDelegate({ upstream, ...deps }: GatewayLlmDelegateOptions): GatewayLlmDelegate {
  // One client per upstream identity, so concurrent callers share a single Location repair.
  let cached: { baseUrl: string; client: unknown } | null = null;
  const clientFactory = deps.clientFactory ?? (upstream
    ? () => {
        const baseUrl = upstream.apiBaseUrl() ?? 'http://opencode.internal';
        if (cached?.baseUrl !== baseUrl) cached = { baseUrl, client: OpenCode.make({ baseUrl, fetch: upstream.fetch }) };
        return cached.client;
      }
    : undefined);
  const runtime = createLlmBridgeRuntime();
  const bound: ChatCompletionDeps = { ...deps, clientFactory, runtime };
  const loadCatalog = deps.loadCatalog ?? loadConnectedCatalog;

  const forwardProviderRequest = async (
    providerID: string,
    request: Request,
    meta: ProviderForwardMeta = {},
  ): Promise<Response> => {
    const transport = deps.providerTransport;
    if (!transport || !(await transport.hasBinding(providerID))) {
      throw new LlmError('no_provider', 400, `No Y6 provider transport binding for ${providerID}`);
    }
    const pathAndQuery = transport.relativePathForUrl
      ? await transport.relativePathForUrl(providerID, request.url)
      : (() => {
          const parsed = new URL(request.url);
          return `${parsed.pathname}${parsed.search}`;
        })();
    const method = request.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD' && request.body !== null;
    const body = hasBody ? new Uint8Array(await request.arrayBuffer()) : undefined;
    const signal = meta.signal
      ? AbortSignal.any([meta.signal, request.signal])
      : request.signal;
    return transport.fetch(providerID, pathAndQuery, {
      method,
      headers: request.headers,
      ...(body ? { body } : {}),
      signal,
      requestId: meta.requestId,
      attemptId: meta.attemptId,
      callId: meta.callId,
      projectId: meta.projectId,
      sessionId: meta.sessionId,
      turnId: meta.turnId,
      agent: meta.agent,
      model: meta.model,
      purpose: meta.purpose,
    });
  };

  return {
    catalog: (signal) => withUpstreamStatus(Promise.resolve().then(async () => {
      const client = clientFactory?.();
      if (!client) throw new LlmError('upstream_error', 502, 'OpenCode provider catalog is unavailable');
      return loadCatalog(client, signal ? { signal } : undefined) as ReturnType<LlmDelegate['catalog']>;
    })),
    complete: async (body, signal, options) => (await withUpstreamStatus(runChatCompletion({
      ...bound, body, signal, maxOutputTokens: options?.maxOutputTokens,
    }))).completion,
    createChatCompletion: (input) => withUpstreamStatus(createChatCompletion(input, bound)),
    forwardProviderRequest,
    stop: async () => {
      cached = null;
      await runtime.stop();
    },
  };
}
