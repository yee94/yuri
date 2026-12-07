import { Effect } from 'effect';
import { GatewayHttpError, type GatewayError } from '../../core/errors.ts';
import { readJsonBody, type RouteContext, type RouteHandler } from '../../core/router.ts';

export type Body = Record<string, unknown>;

export const fail = (status: number, code: string, message: string = code, details?: unknown) =>
  new GatewayHttpError({ status, code, message, details });

const toGatewayError = (cause: unknown): GatewayError => {
  if (cause && typeof cause === 'object' && '_tag' in cause) return cause as GatewayError;
  const error = cause as { code?: unknown; status?: unknown; message?: unknown };
  const message = typeof error?.message === 'string' ? error.message : String(cause);
  if (error?.code === 'ENOENT') return fail(404, 'not_found', 'Not found');
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return fail(403, 'access_denied', 'Access denied');
  const status = typeof error?.status === 'number' ? error.status : 500;
  return fail(status, typeof error?.code === 'string' ? error.code : 'internal_error', message);
};

export const route =
  (handler: (ctx: RouteContext) => Promise<Response> | Response): RouteHandler =>
  (ctx) =>
    Effect.tryPromise({ try: async () => handler(ctx), catch: toGatewayError });

export const json = (data: unknown, status = 200, headers?: Record<string, string>) =>
  Response.json(data, { status, headers });

export async function body(ctx: RouteContext, maxBytes = 1024 * 1024): Promise<Body> {
  let parsed: unknown;
  try {
    parsed = await readJsonBody(ctx.request, maxBytes);
  } catch (error) {
    const tooLarge = error instanceof Error && error.message.startsWith('Payload exceeds');
    throw tooLarge ? fail(413, 'payload_too_large', 'Payload too large') : fail(400, 'invalid_body', 'Invalid JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw fail(400, 'invalid_body', 'Request body must be a JSON object');
  }
  return parsed as Body;
}

export const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export function required(value: unknown, name: string): string {
  const result = text(value);
  if (!result) throw fail(400, 'validation_error', `${name} is required`);
  return result;
}

export const isRecord = (value: unknown): value is Body =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function requestDirectory(ctx: RouteContext): string {
  const header = ctx.headers.get('x-opencode-directory');
  if (header) {
    try {
      return decodeURIComponent(header).trim();
    } catch {
      return header.trim();
    }
  }
  return text(ctx.query.get('directory'));
}
