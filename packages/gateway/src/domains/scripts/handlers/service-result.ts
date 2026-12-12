import { ScriptCallError, type JsonValue } from '../contract.ts';
import { asScriptError } from './script-args.ts';

export type MaybePromise<T> = T | Promise<T>;

/** Service results may hold `undefined` or class instances; scripts only ever see plain JSON. */
export const toJson = (value: unknown): JsonValue => {
  const text = JSON.stringify(value ?? null);
  return text === undefined ? null : (JSON.parse(text) as JsonValue);
};

/** Maps service failures to `ScriptCallError`, keeping existing codes. Abort errors pass through unchanged. */
export function serviceError(error: unknown, fallbackCode = 'upstream_error'): Error {
  if (error instanceof ScriptCallError) return error;
  if ((error as { name?: string } | null)?.name === 'AbortError') return error as Error;
  const tag = (error as { _tag?: string } | null)?.['_tag'];
  if (tag === 'GatewayNotFoundError') {
    const message = (error as { message?: unknown }).message;
    return new ScriptCallError('not_found', typeof message === 'string' && message ? message : 'Not found.');
  }
  return asScriptError(error, fallbackCode);
}

export async function serviceCall<T>(work: () => MaybePromise<T>, fallbackCode?: string): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw serviceError(error, fallbackCode);
  }
}
