import { Context, Effect, Layer } from 'effect';
import type {
  CleanLlmCompletionInput,
  CleanLlmCompletionResponse,
  CreateChatCompletionFn,
} from '../assistants/harness-types.ts';
import {
  LlmError,
  createGatewayLlmDelegate,
  type GatewayLlmDelegate,
  type GatewayLlmDelegateOptions,
  type LlmDelegate,
} from './completions.ts';

/**
 * First-class Effect v4 service wrapping the stateless Clean LLM Gateway.
 * Owns bridge lifecycle cleanup via `Effect.addFinalizer` on the gateway Scope.
 */
export interface LlmGatewayServiceShape {
  readonly delegate: GatewayLlmDelegate;
  readonly catalog: () => Effect.Effect<Awaited<ReturnType<LlmDelegate['catalog']>>, LlmError>;
  readonly complete: (
    body: Record<string, unknown>,
  ) => Effect.Effect<Record<string, unknown>, LlmError>;
  readonly createChatCompletion: (
    input: CleanLlmCompletionInput,
  ) => Effect.Effect<CleanLlmCompletionResponse, LlmError>;
  readonly createChatCompletionFn: CreateChatCompletionFn;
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

/** Wraps an existing delegate; closing the layer Scope calls `delegate.stop()`. */
export const makeLlmGatewayFromDelegate = (delegate: GatewayLlmDelegate) =>
  Layer.effect(
    LlmGateway,
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => delegate.stop().catch(() => {})));

      return {
        delegate,
        catalog: () => Effect.tryPromise({ try: (signal) => delegate.catalog(signal), catch: toLlmError }),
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
      } satisfies LlmGatewayServiceShape;
    }),
  );

export const makeLlmGatewayLive = (options: GatewayLlmDelegateOptions) =>
  makeLlmGatewayFromDelegate(createGatewayLlmDelegate(options));
