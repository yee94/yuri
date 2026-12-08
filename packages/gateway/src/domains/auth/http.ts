import { Effect } from 'effect';
import { GatewayHttpError, type GatewayError } from '../../core/errors.ts';
import { readJsonBody, type RouteContext, type RouteHandler } from '../../core/router.ts';

export function httpError(status: number, message: string, code = 'REQUEST_FAILED'): GatewayHttpError {
  return new GatewayHttpError({ status, code, message });
}

export const route = (handler: (ctx: RouteContext) => Response | Promise<Response>): RouteHandler =>
  (ctx) =>
    Effect.tryPromise({
      try: async () => handler(ctx),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))) as GatewayError | Error,
    });

/**
 * Only `application/json` bodies are parsed. A cross-origin page can send `text/plain` without a
 * preflight, so any other content type must read as an empty body.
 */
export async function readBody(request: Request, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  const type = (request.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
  if (type !== 'application/json') return {};
  let body: unknown;
  try {
    body = await readJsonBody(request, maxBytes);
  } catch {
    throw httpError(400, 'Invalid request body', 'INVALID_BODY');
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

export const optionalString = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};
