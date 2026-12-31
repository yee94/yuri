import { Cause, Context, Effect, Option, Redacted, Schema, SchemaGetter, SchemaIssue, Stream } from 'effect';
import { createHash } from 'node:crypto';
import { Headers, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { AIClient, LLM, LLMRequest, LanguageModel, HttpOptions, Message, Media, Usage } from '@opencode/ai/effect';
import { Auth, Route } from '@opencode/ai/route';
import { Service as ModelResolverService } from '@opencode/core/model-resolver';
import { Service as PluginHooksService } from '@opencode/core/plugin/hooks';
import { LlmBridge, LLM_BRIDGE_VERSION } from './bridge-contract.ts';

const sensitiveBodyKeys = ['messages', 'input', 'system', 'instructions', 'tools', 'tool_choice'];
const generationKeys = ['maxTokens', 'temperature', 'topP', 'topK', 'frequencyPenalty', 'presencePenalty', 'seed', 'stop'];
export interface BridgeResolveRetry {
  readonly initialDelayMs?: number;
  readonly maxWaitMs?: number;
}

export interface BridgeHttpTransportContext {
  readonly providerID: string;
  readonly modelID: string;
  readonly cacheKey: string;
  readonly baseURL?: string;
  readonly request: Request;
}

/** Optional in-process HTTP transport interceptor (used by Y6 Swarm ProviderTransport). */
export type BridgeHttpTransport = (context: BridgeHttpTransportContext) => Promise<Response | null>;

const isLoopbackBridgeUrl = (rawUrl: string): string | null => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') return null;
    return parsed.origin;
  } catch {
    return null;
  }
};

/**
 * Resolves an isolated loopback provider bridge transport from either per-call
 * `input.providerBridge` (passed by Yuri Gateway's `bridge-client.ts`) or
 * per-process `YURI_PROVIDER_BRIDGE_URL` + `YURI_PROVIDER_BRIDGE_TOKEN` (set by
 * `opencode-managed.ts` for isolated managed runtimes). Returns `null` for
 * unmapped providers so native non-shared providers keep their direct path.
 */
const resolveLoopbackBridgeTransport = (input: any): BridgeHttpTransport | null => {
  const rawUrl =
    (typeof input?.providerBridge?.url === 'string' && input.providerBridge.url.trim()) ||
    (typeof process !== 'undefined' ? process.env?.YURI_PROVIDER_BRIDGE_URL?.trim() : '');
  const rawToken =
    (typeof input?.providerBridge?.token === 'string' && input.providerBridge.token.trim()) ||
    (typeof process !== 'undefined' ? process.env?.YURI_PROVIDER_BRIDGE_TOKEN?.trim() : '');
  if (!rawUrl || !rawToken) return null;
  const origin = isLoopbackBridgeUrl(rawUrl);
  if (!origin) return null;

  return async ({ providerID, baseURL, request }) => {
    const parsed = new URL(request.url);
    let pathname = parsed.pathname || '/';
    if (baseURL) {
      try {
        const basePath = new URL(baseURL).pathname.replace(/\/+$/, '');
        if (basePath && basePath !== '/' && (pathname === basePath || pathname.startsWith(`${basePath}/`))) {
          pathname = pathname.slice(basePath.length) || '/';
        }
      } catch {
        // Keep parsed pathname
      }
    }
    const targetUrl = `${origin}/provider/${encodeURIComponent(providerID)}${pathname.startsWith('/') ? pathname : `/${pathname}`}${parsed.search}`;
    const headers = new globalThis.Headers(request.headers);
    headers.delete('host');
    headers.delete('content-length');
    headers.set('x-yuri-bridge-token', rawToken);
    const method = request.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD' && request.body !== null;
    const body = hasBody ? new Uint8Array(await request.clone().arrayBuffer()) : undefined;
    const response = await fetch(targetUrl, {
      method,
      headers,
      ...(body ? { body } : {}),
      redirect: 'manual',
      signal: request.signal,
    });
    if (response.status === 404 && response.headers.get('x-yuri-provider-bridge') === 'unmapped') {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    return response;
  };
};

export interface BridgeResponse {
  readonly firstTextMs?: number;
  readonly text: string;
  readonly toolCalls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly arguments: unknown }>;
  readonly finishReason: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadInputTokens: number };
}

// OpenCode 2.2.6 uses flat request/model options; the bundled SDK uses nested defaults.
const legacyDefaults = (options: any, api: any) => {
  if (!options) return undefined;
  const timeout = api ? options.http?.timeout : options.timeout;
  return {
    generation: Object.fromEntries(generationKeys.filter(key => options[key] !== undefined).map(key => [key, options[key]])),
    providerOptions: options.providerOptions,
    http: {
      ...options.http, headers: api ? options.http?.headers : options.headers,
      timeout: typeof timeout === 'object' ? timeout.total : timeout,
      headerTimeout: timeout?.headers, chunkTimeout: timeout?.chunk,
    },
  };
};
const flatRequest = (request: any, model: any) => {
  const { generation, http, ...rest } = request;
  const { headers, timeout, headerTimeout, chunkTimeout, ...wire } = http ?? {};
  return { ...rest, ...generation, model, headers, http: wire, timeout: { total: timeout, headers: headerTimeout, chunk: chunkTimeout } };
};
// OpenCode 2.5.1 reports usage.cost as { usd, source }; the bundled SDK schema only accepts a numeric cost.
const bundledUsage = (usage: any): any => {
  const cost = usage?.cost;
  if (typeof cost === 'number' || cost === undefined) return Usage.from(usage);
  const normalized = { ...usage };
  const usd = typeof cost?.usd === 'number' && Number.isFinite(cost.usd) ? cost.usd : undefined;
  if (usd === undefined) delete normalized.cost; else normalized.cost = usd;
  return Usage.from(normalized);
};
// OpenCode 2.4.4 flattened finish reasons; the bundled SDK folds only the nested shape.
const bundledEvent = (event: any) => {
  if (event.usage && !(event.usage instanceof Usage)) event = { ...event, usage: bundledUsage(event.usage) };
  if ((event.type !== 'finish' && event.type !== 'step-finish') || typeof event.reason !== 'string') return event;
  const { reason, raw, detail, ...rest } = event;
  return { ...rest, reason: { normalized: reason, raw, explanation: detail } };
};

const modelValue = (value: any, model: any): any => typeof value === 'function' ? value(model.id) : value;

// OpenCode 2.5 shows models a read-only API view and keeps the record and the
// custom auth handler behind package-private symbols.
const hidden = (value: any, description: string): any => {
  if (!value) return undefined;
  const key = Object.getOwnPropertySymbols(value).find(symbol => symbol.description === description);
  return key ? value[key] : undefined;
};

// OpenCode 2.5 moved the credential source from the API onto the model.
const sourceAuth = (apiAuth: any, source: any): any => {
  if (source.type === 'custom') return hidden(source, 'opencode.ai.auth');
  if (source.type === 'none') return Auth.none;
  const format = apiAuth?.type === 'api-key' ? apiAuth : { type: 'api-key', env: [], header: 'authorization', prefix: 'Bearer ' };
  if (source.type === 'env') return { ...format, env: source.vars };
  if (source.type !== 'key') return undefined;
  // The host's Secret class is the only reader of its private value.
  const secret = source.key.constructor.value(source.key);
  return Auth.custom(({ headers }: any) => Effect.succeed(Headers.set(headers, format.header, `${format.prefix}${secret}`)));
};

// OpenCode 2.4.5 hosts expose the protocol and transport on model.api. Reuse them
// through the bundled driver's route constructor and keep its stream validation.
const routeFromHostApi = (model: any, baseURL: any, decodeUnknownEffect: any, mapEvent: typeof bundledEvent): any => {
  const { api } = model;
  const { protocol, transport } = api;
  const decodeFrame = decodeUnknownEffect(protocol.stream.event);
  const event = Schema.Unknown.pipe(Schema.decodeTo(Schema.Unknown, {
    decode: SchemaGetter.transformEffect((frame: unknown) => (decodeFrame(frame) as Effect.Effect<unknown, unknown>).pipe(
      Effect.mapError(() => new SchemaIssue.InvalidValue({ message: 'Invalid provider stream frame' }, Option.none())),
    )),
    encode: SchemaGetter.passthrough(),
  }));
  const toHostRequest = ({ generation, http, promptCacheKey, providerOptions: _providerOptions, ...request }: any) => {
    const { timeout, headerTimeout, chunkTimeout, ...wire } = http ?? {};
    return {
      ...request, ...generation, model, affinity: promptCacheKey, native: model.options?.native,
      http: { ...wire, tls: model.options?.http?.tls, timeout: { total: timeout, headers: headerTimeout, chunk: chunkTimeout } },
    };
  };
  let auth = api.auth;
  if (auth?.type === 'api-key') {
    const { env, header, prefix } = auth;
    const credential = env.reduce((current: any, name: string) => current.orElse(Auth.config(name)), Auth.optional(undefined));
    auth = Auth.custom(({ headers }: any) => credential.load.pipe(
      Effect.map((secret: any) => Headers.set(headers, header, `${prefix}${Redacted.value(secret)}`)),
    ));
  }
  return (Route.make as any)({
    id: api.name,
    endpoint: { baseURL, path: api.path, query: api.query },
    auth,
    headers: api.headers && (({ request }: any) => api.headers({ request: toHostRequest(request) })),
    protocol: {
      ...protocol,
      body: { ...protocol.body, from: (request: any) => protocol.body.from(toHostRequest(request)) },
      stream: {
        ...protocol.stream,
        event,
        initial: (request: any) => protocol.stream.initial(toHostRequest(request)),
        step: (state: any, frame: any) => protocol.stream.step(state, frame).pipe(
          Effect.map(([next, events]: any) => [next, events.map(mapEvent)]),
        ),
        onHalt: protocol.stream.onHalt && ((state: any) => protocol.stream.onHalt(state).pipe(Effect.map((events: any) => events.map(mapEvent)))),
      },
    },
    transport: {
      ...transport,
      prepare: (input: any) => transport.prepare({ ...input, request: toHostRequest(input.request) }),
      execute: (prepared: any, request: any, runtime: any, options: any) => transport.execute(prepared, toHostRequest(request), runtime, options),
    },
  });
};

const MODEL_RESOLVE_INITIAL_DELAY_MS = 50;
const MODEL_RESOLVE_MAX_DELAY_MS = 400;
const MODEL_RESOLVE_MAX_WAIT_MS = 1500;
const runtimeIncompatible = () => Object.assign(new Error('External OpenCode clean inference runtime is unavailable or incompatible'), { code: 'runtime_incompatible' });
const modelNotFound = (providerID: string, modelID: string) => Object.assign(new Error(`Model ${providerID}/${modelID} could not be resolved in the external OpenCode runtime`), { code: 'model_not_found' });
const invalidModelOptions = () => Object.assign(new Error('Model configuration overrides reserved inference request fields'), { code: 'invalid_model_options' });
const providerFailureData = (error: any) => {
  const reason = error?.reason;
  const known = new Set(['Authentication', 'RateLimit', 'QuotaExceeded', 'InvalidRequest', 'ProviderConfiguration', 'UnsupportedOperation', 'NoRoute', 'ContentPolicy', 'ProviderInternal', 'Transport', 'Timeout', 'InvalidProviderOutput', 'UnknownProvider']);
  return {
    reason: known.has(reason?._tag) ? reason._tag : 'UnknownProvider',
    ...(Number.isInteger(reason?.http?.status) ? { status: reason.http.status } : {}),
    ...(!known.has(reason?._tag) ? { diagnostic: error?.message?.includes('Schema validation failed') ? 'runtime_schema_mismatch'
      : error?.message?.includes('Service not found') ? 'missing_runtime_service'
        : error?.name === 'TypeError' ? 'type_error' : error?.name === 'ReferenceError' ? 'reference_error' : 'unclassified' } : {}),
  };
};

const toMessage = (message: any): any => {
  if (message.role === 'tool') return Message.tool({ id: message.tool_call_id, name: message.name, result: { type: 'text', value: message.content } });
  if (message.role === 'assistant') return Message.assistant([
    ...(message.content ? [Message.text(message.content)] : []),
    ...(message.tool_calls ?? []).map((call: any) => ({ type: 'tool-call', id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) })),
  ]);
  const content: any[] = [Message.text(message.content)];
  for (const part of message.parts ?? []) {
    if (part.mime?.startsWith('image/')) {
      const comma = part.url.indexOf(',');
      content.push(Message.media(Media.base64(part.url.slice(comma + 1), part.mime)));
    } else content.push(Message.text(`[file: ${part.filename || part.mime}] ${part.url}`));
  }
  return Message.user(content);
};

// RPC effects run in the external service's Location context. Never build a parallel runtime.
const hostRuntime = Effect.context<never>().pipe(Effect.flatMap((context: any) => {
  const resolver: any = Context.getOption(context, ModelResolverService as any);
  const hooks: any = Context.getOption(context, PluginHooksService as any);
  return resolver._tag === 'Some' && typeof resolver.value.resolve === 'function'
    && hooks._tag === 'Some' && typeof hooks.value.trigger === 'function'
    ? Effect.succeed({ resolver: resolver.value, hooks: hooks.value })
    : Effect.fail(runtimeIncompatible());
}));

// Cold-started Locations load their provider/model catalog asynchronously after
// plugin registration. Bound a pre-inference wait on resolver.resolve returning
// undefined; upstream failures and caller interrupts short-circuit immediately.
const resolveHostModel = (resolver: any, ref: any, retryOptions: BridgeResolveRetry = {}) => Effect.gen(function* () {
  const initialDelayMs = Math.max(1, Number.isFinite(retryOptions.initialDelayMs) ? retryOptions.initialDelayMs! : MODEL_RESOLVE_INITIAL_DELAY_MS);
  const maxWaitMs = Math.max(0, Number.isFinite(retryOptions.maxWaitMs) ? retryOptions.maxWaitMs! : MODEL_RESOLVE_MAX_WAIT_MS);
  let delayMs = initialDelayMs;
  let waitedMs = 0;
  for (;;) {
    const resolved: any = yield* resolver.resolve(ref);
    if (resolved) return resolved;
    if (waitedMs >= maxWaitMs) return undefined;
    const stepMs = Math.min(delayMs, maxWaitMs - waitedMs);
    yield* Effect.sleep(stepMs);
    waitedMs += stepMs;
    delayMs = Math.min(delayMs * 2, MODEL_RESOLVE_MAX_DELAY_MS);
  }
});

// No Session creation, context builder, instruction hooks or tool executors belong here.
export const generateBridgeResponse = (
  input: any,
  options: { resolveRetry?: BridgeResolveRetry; httpTransport?: BridgeHttpTransport } = {},
): Effect.Effect<BridgeResponse, any, any> => Effect.gen(function* () {
  const started = performance.now();
  let firstTextMs: number | undefined;
  const mapEvent = (event: Parameters<typeof bundledEvent>[0]) => {
    if (firstTextMs === undefined && event.type === 'text-delta' && event.text) {
      firstTextMs = Math.round(performance.now() - started);
    }
    return bundledEvent(event);
  };
  const { resolver, hooks } = yield* hostRuntime;
  const model = yield* resolveHostModel(
    resolver,
    { providerID: input.providerID, id: input.modelID, ...(input.variant ? { variant: input.variant } : {}) },
    options.resolveRetry,
  );
  if (!model) return yield* Effect.fail(modelNotFound(input.providerID, input.modelID));
  const resolvedModel = model.model;
  const record = hidden(resolvedModel.api, 'opencode.ai.api');
  const auth = record && resolvedModel.auth ? sourceAuth(record.auth, resolvedModel.auth) : undefined;
  if (record && resolvedModel.auth && !auth) return yield* Effect.fail(runtimeIncompatible());
  const selected = record ? { ...resolvedModel, api: auth ? { ...record, auth } : record } : resolvedModel;
  const hostRoute = selected.route;
  const api = hostRoute ? undefined : selected.api;
  if ([selected.defaults?.http?.body, hostRoute?.defaults?.http?.body, selected.options?.http?.body,
    hostRoute?.options?.http?.body, modelValue(api?.options, selected)?.http?.body]
    .some((body: any) => sensitiveBodyKeys.some(key => Object.hasOwn(body ?? {}, key)))) {
    return yield* Effect.fail(invalidModelOptions());
  }
  if (!hostRoute && (!api?.protocol?.stream || !api.transport)) return yield* Effect.fail(runtimeIncompatible());
  const rawBaseURL = api ? modelValue(api.baseURL, selected) : hostRoute.endpoint.baseURL;
  const baseURL = Effect.isEffect(rawBaseURL) ? yield* rawBaseURL : rawBaseURL;
  const flatOptions = hostRoute?.defaults === undefined;
  // This ID is cache affinity only; it does not create a durable OpenCode Session.
  const scope = { sessionID: `ses_${createHash('sha256').update(input.cacheKey).digest('hex')}`, agent: 'yuri-inference', model: model.ref, kind: 'generate' };
  const base: any = (LLM.request as any)({
    // The host and bundled SDK have distinct constructors; preserve the host's route, normalize its value wrapper.
    model: (LanguageModel.make as any)(flatOptions ? {
      ...selected,
      defaults: legacyDefaults(selected.options, api),
      compatibility: {
        ...selected.compatibility,
        supportsPromptCacheKey: api ? selected.capabilities?.cache?.affinity : selected.capabilities?.promptCacheKey,
        supportsEffortUpdates: selected.capabilities?.reasoning?.updates,
      },
    } : selected),
    system: input.messages.filter((message: any) => message.role === 'system').map((message: any) => message.content).join('\n\n'),
    messages: input.messages.filter((message: any) => message.role !== 'system').map(toMessage),
    tools: input.tools ?? [],
    promptCacheKey: input.cacheKey,
    ...(model.cache?.ttl === undefined ? {} : { cache: { ttl: model.cache.ttl } }),
    http: { headers: { 'x-opencode-session': input.cacheKey, 'x-session-affinity': input.cacheKey, 'X-Session-Id': input.cacheKey, 'X-Magpie-Session': input.cacheKey } },
    ...(input.maxOutputTokens ? { generation: { maxTokens: input.maxOutputTokens } } : {}),
  });
  // Only transport hooks run. Context/generate hooks could append Agent instructions.
  const adapted: any = yield* hooks.trigger('session', 'model.request', { ...scope, baseURL, headers: { ...base.http?.headers } });
  const effectiveBaseURL = adapted.baseURL ?? baseURL;
  let bridgedRoute: any;
  if (api) {
    const hostModel = effectiveBaseURL === api.baseURL ? selected
      : record ? { ...selected, api: { ...api, baseURL: effectiveBaseURL } }
      : selected.constructor.update(selected, { api: api.with({ baseURL: effectiveBaseURL }) });
    // The host's schema AST must be decoded by the same Effect runtime that built it.
    const { decodeUnknownEffect }: any = yield* Effect.tryPromise({ try: () => import('effect/Schema'), catch: runtimeIncompatible });
    bridgedRoute = routeFromHostApi(hostModel, effectiveBaseURL, decodeUnknownEffect, mapEvent);
  } else {
    const route = effectiveBaseURL !== baseURL ? hostRoute.with({ endpoint: { baseURL: effectiveBaseURL } }) : hostRoute;
    // Provider transports may construct requests with their own SDK's nominal model schema.
    // Cross that boundary with the original host wrapper, not the bundled SDK wrapper.
    const hostModel = route === hostRoute ? selected : selected.constructor.update(selected, { route });
    const hostRequest = (request: any) => flatOptions ? flatRequest(request, hostModel) : ({ ...request, model: hostModel });
    bridgedRoute = {
      ...route,
      ...(flatOptions ? { defaults: {}, headers: route.headers && (({ request }: any) => route.headers({ request: hostRequest(request) })) } : {}),
      body: { ...route.body, from: (request: any) => route.body.from(hostRequest(request)) },
      prepareTransport: (body: any, request: any, options: any) => route.prepareTransport(body, hostRequest(request), options),
      streamPrepared: (prepared: any, request: any, runtime: any, options: any) => route.streamPrepared(prepared, hostRequest(request), runtime, options)
        .pipe(Stream.map(mapEvent)),
    };
  }
  const request: any = (LLMRequest.update as any)(base, {
    model: (LanguageModel.update as any)(base.model, { route: bridgedRoute }),
    http: new HttpOptions({ ...base.http, headers: adapted.headers }),
  });
  const result: any = yield* (LLM.generate as any)(request, {
    http: (req: any, handler: any) => Effect.gen(function* () {
      const original = yield* HttpClientRequest.toWeb(req);
      const before: any = yield* hooks.trigger('session', 'http.request', { ...scope, request: original });
      const sent = before.request === original
        ? HttpClientRequest.setBody(HttpClientRequest.fromWeb(original), req.body)
        : before.request.body
          ? HttpClientRequest.bodyUint8Array(HttpClientRequest.fromWeb(before.request),
            new Uint8Array(yield* Effect.promise<ArrayBuffer>(() => before.request.clone().arrayBuffer())), before.request.headers.get('content-type') ?? undefined)
          : HttpClientRequest.fromWeb(before.request);
      const activeTransport = options.httpTransport ?? resolveLoopbackBridgeTransport(input);
      if (activeTransport) {
        const routed = yield* Effect.tryPromise({
          try: () => activeTransport({
            providerID: input.providerID,
            modelID: input.modelID,
            cacheKey: input.cacheKey,
            baseURL: typeof effectiveBaseURL === 'string' ? effectiveBaseURL : undefined,
            request: before.request,
          }),
          catch: (cause) => cause,
        });
        if (routed) {
          const afterRouted: any = yield* hooks.trigger('session', 'http.response', {
            ...scope,
            request: before.request,
            response: routed,
          });
          return HttpClientResponse.fromWeb(sent, afterRouted.response);
        }
      }
      const response: any = yield* handler(sent);
      const after: any = yield* hooks.trigger('session', 'http.response', {
        ...scope, request: before.request,
        response: new Response([204, 205, 304].includes(response.status) ? null : yield* (Stream.toReadableStreamEffect as any)(response.stream), { status: response.status, headers: response.headers }),
      });
      return HttpClientResponse.fromWeb(sent, after.response);
    }),
  }).pipe(Effect.provide(AIClient.layer));
  return {
    text: result.text,
    ...(firstTextMs === undefined ? {} : { firstTextMs }),
    toolCalls: result.toolCalls.map((call: any) => ({ id: call.id, name: call.name, arguments: call.input })),
    finishReason: result.finishReason.normalized,
    usage: { inputTokens: result.usage?.inputTokens ?? 0, outputTokens: result.usage?.outputTokens ?? 0, cacheReadInputTokens: result.usage?.cacheReadInputTokens ?? 0 },
  };
});

export default {
  id: 'yuri.llm.bridge',
  effect: (ctx: any) => ctx.rpc.register(LlmBridge, {
    ready: () => hostRuntime.pipe(Effect.as({ version: LLM_BRIDGE_VERSION })),
    generate: (input: any, call: any) => generateBridgeResponse(input).pipe(Effect.catchCause((cause: Cause.Cause<unknown>) => {
      if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
      // Upstream failures and defects can contain credentials or private prompts. Never forward or log them.
      const error: any = Cause.squash(cause);
      if (error?.code === 'runtime_incompatible') {
        return Effect.fail(call.error('runtime_incompatible', runtimeIncompatible().message, {}));
      }
      if (error?.code === 'model_not_found') {
        return Effect.fail(call.error('model_not_found', error.message || modelNotFound(input.providerID, input.modelID).message, {
          providerID: input.providerID,
          modelID: input.modelID,
        }));
      }
      if (error?.code === 'invalid_model_options') {
        return Effect.fail(call.error('invalid_model_options', invalidModelOptions().message, {
          providerID: input.providerID,
          modelID: input.modelID,
        }));
      }
      return Effect.fail(call.error('generation_failed', 'LLM provider generation failed', providerFailureData(error)));
    })),
  }),
};
