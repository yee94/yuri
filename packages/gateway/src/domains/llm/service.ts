import { OpenCode } from '@opencode/client';
import { Context, Effect, Layer } from 'effect';
import type {
  CleanLlmCompletionInput,
  CleanLlmCompletionResponse,
  CreateChatCompletionFn,
} from '../assistants/harness-types.ts';
import { loadConnectedCatalog } from './catalog.ts';
import {
  LlmError,
  createGatewayLlmDelegate,
  type GatewayLlmDelegate,
  type GatewayLlmDelegateOptions,
  type LlmDelegate,
  type ProviderForwardMeta,
} from './completions.ts';

export interface LlmGatewayDelegate extends Omit<GatewayLlmDelegate, 'catalog'> {
  readonly catalog: (
    signal?: AbortSignal,
    directory?: string,
  ) => ReturnType<LlmDelegate['catalog']>;
}

/**
 * First-class Effect v4 service wrapping the stateless Clean LLM Gateway.
 * Owns bridge lifecycle cleanup via `Effect.addFinalizer` on the gateway Scope.
 */
export interface LlmGatewayServiceShape {
  readonly delegate: LlmGatewayDelegate;
  readonly catalog: (directory?: string) => Effect.Effect<Awaited<ReturnType<LlmDelegate['catalog']>>, LlmError>;
  readonly listConnectedCatalog: (
    directory?: string,
  ) => Effect.Effect<Awaited<ReturnType<LlmDelegate['catalog']>>, LlmError>;
  readonly complete: (
    body: Record<string, unknown>,
  ) => Effect.Effect<Record<string, unknown>, LlmError>;
  readonly createChatCompletion: (
    input: CleanLlmCompletionInput,
  ) => Effect.Effect<CleanLlmCompletionResponse, LlmError>;
  readonly createChatCompletionFn: CreateChatCompletionFn;
  readonly forwardProviderRequest: (
    providerID: string,
    request: Request,
    meta?: ProviderForwardMeta,
  ) => Effect.Effect<Response, LlmError>;
}

export class LlmGateway extends Context.Service<LlmGateway, LlmGatewayServiceShape>()(
  '@yuriai/gateway/LlmGateway',
) {}

const toLlmError = (error: unknown): LlmError => {
  if (error instanceof LlmError) return error;
  const failure = new LlmError('upstream_error', 502, error instanceof Error ? error.message : undefined);
  failure.cause = error;
  return failure;
};

const withUpstreamStatus = <T>(work: Promise<T>): Promise<T> =>
  work.catch((error) => {
    if (error?.code === 'upstream_error' && !(error instanceof LlmError)) Object.assign(error, { status: 502 });
    throw error;
  });

/** Wraps an existing delegate; closing the layer Scope calls `delegate.stop()`. */
export const makeLlmGatewayFromDelegate = (delegate: GatewayLlmDelegate | LlmGatewayDelegate) =>
  Layer.effect(
    LlmGateway,
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => delegate.stop().catch(() => {})));

      const wrappedDelegate: LlmGatewayDelegate = {
        ...delegate,
        catalog: (signal?: AbortSignal, directory?: string) =>
          (delegate.catalog as (signal?: AbortSignal, directory?: string) => ReturnType<LlmDelegate['catalog']>)(
            signal,
            directory,
          ),
      };
      const loadCatalog = (directory?: string) =>
        Effect.tryPromise({ try: (signal) => wrappedDelegate.catalog(signal, directory), catch: toLlmError });

      return {
        delegate: wrappedDelegate,
        catalog: loadCatalog,
        listConnectedCatalog: loadCatalog,
        complete: (body) =>
          Effect.tryPromise({ try: (signal) => delegate.complete(body, signal), catch: toLlmError }),
        createChatCompletion: (input) =>
          Effect.tryPromise({
            try: (signal) =>
              delegate.createChatCompletion({
                ...input,
                signal: input.signal ? AbortSignal.any([input.signal, signal]) : signal,
              }),
            catch: toLlmError,
          }),
        createChatCompletionFn: delegate.createChatCompletion,
        forwardProviderRequest: (providerID, request, meta) =>
          Effect.tryPromise({
            try: (signal) => {
              if (!delegate.forwardProviderRequest) {
                throw new LlmError('no_provider', 400, 'Provider streaming passthrough is not configured');
              }
              return delegate.forwardProviderRequest(providerID, request, {
                ...meta,
                signal: meta?.signal ? AbortSignal.any([meta.signal, signal]) : signal,
              });
            },
            catch: toLlmError,
          }),
      } satisfies LlmGatewayServiceShape;
    }),
  );

export const makeLlmGatewayLive = (options: GatewayLlmDelegateOptions) => {
  const baseDelegate = createGatewayLlmDelegate(options);
  let cached: { baseUrl: string; client: unknown } | null = null;
  const clientFactory =
    options.clientFactory ??
    (options.upstream
      ? () => {
          const baseUrl = options.upstream!.apiBaseUrl() ?? 'http://opencode.internal';
          if (cached?.baseUrl !== baseUrl) {
            cached = { baseUrl, client: OpenCode.make({ baseUrl, fetch: options.upstream!.fetch }) };
          }
          return cached.client;
        }
      : undefined);
  const loadCatalog = options.loadCatalog ?? loadConnectedCatalog;

  const delegate: LlmGatewayDelegate = {
    ...baseDelegate,
    catalog: (signal?: AbortSignal, directory?: string) => {
      const normalizedDir = typeof directory === 'string' && directory.trim() ? directory.trim() : undefined;
      if (!normalizedDir) return baseDelegate.catalog(signal);
      return withUpstreamStatus(
        Promise.resolve().then(async () => {
          const client = clientFactory?.();
          if (!client) throw new LlmError('upstream_error', 502, 'OpenCode provider catalog is unavailable');
          return loadCatalog(client, {
            ...(signal ? { signal } : {}),
            directory: normalizedDir,
          }) as ReturnType<LlmDelegate['catalog']>;
        }),
      );
    },
    stop: async () => {
      cached = null;
      await baseDelegate.stop();
    },
  };

  return makeLlmGatewayFromDelegate(delegate);
};
