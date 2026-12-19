import { guard } from 'radashi';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { OpenCode, type OpenCodeClient } from '@opencode/client';
import { Context, Effect, Layer } from 'effect';
import type { RouteContext, RouteHandler } from '../../core/router.ts';

export type Json = Record<string, any>;

/**
 * Upstream OpenCode port. The gateway composition root adapts the active runtime
 * driver to this shape (portless built-in or remote); this domain never opens sockets.
 */
export interface SessionUpstreamService {
  /** Base URL identity of a remote runtime; null for the locally managed runtime. */
  readonly apiBaseUrl: () => string | null;
  readonly fetch: typeof globalThis.fetch;
}

export class SessionUpstream extends Context.Service<SessionUpstream, SessionUpstreamService>()(
  '@yuriai/gateway/sessions/SessionUpstream',
) {}

export const SessionUpstreamLive = (service: SessionUpstreamService) => Layer.succeed(SessionUpstream, service);

export const openCodeClient = (upstream: SessionUpstreamService): OpenCodeClient =>
  OpenCode.make({ baseUrl: upstream.apiBaseUrl() ?? 'http://opencode.internal', fetch: upstream.fetch });

/** Non-loopback upstreams never use this Host's filesystem as evidence. */
export const isLocalUpstream = (upstream: SessionUpstreamService): boolean => {
  const base = upstream.apiBaseUrl();
  if (!base) return true;
  return guard(() => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(base).hostname)) ?? false;
};

export const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

export const isPlainObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const canonical = (value: unknown): string | undefined => {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : undefined;
  if (Array.isArray(value)) {
    const entries = value.map(canonical);
    return entries.includes(undefined) ? undefined : `[${entries.join(',')}]`;
  }
  if (!isPlainObject(value)) return undefined;
  const entries: string[] = [];
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    const entry = canonical(value[key]);
    if (entry === undefined) return undefined;
    entries.push(`${JSON.stringify(key)}:${entry}`);
  }
  return `{${entries.join(',')}}`;
};

export const errorStatus = (error: unknown): number | undefined => {
  const value = error as { status?: unknown; cause?: { status?: unknown }; response?: { status?: unknown } } | null;
  for (const status of [value?.cause?.status, value?.status, value?.response?.status]) {
    if (typeof status === 'number' && Number.isFinite(status)) return status;
  }
  return undefined;
};

export const isNotFound = (error: unknown): boolean => {
  const tag = (error as { _tag?: unknown } | null)?._tag;
  return errorStatus(error) === 404 || tag === 'SessionNotFoundError' || tag === 'MessageNotFoundError';
};

export const route = (handler: (ctx: RouteContext) => Promise<Response> | Response): RouteHandler =>
  (ctx) => Effect.tryPromise({
    try: async () => handler(ctx),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const json = (body: unknown, status = 200): Response => Response.json(body, { status });
export const noContent = (): Response => new Response(null, { status: 204 });

export class BodyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export const readBody = async (ctx: RouteContext, maxBytes = 1024 * 1024): Promise<Json> => {
  if (Number(ctx.headers.get('content-length') || 0) > maxBytes) throw new BodyError(413, 'Payload too large');
  const text = await ctx.request.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new BodyError(413, 'Payload too large');
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BodyError(400, 'Invalid JSON body');
  }
  if (!isPlainObject(parsed)) throw new BodyError(400, 'Body must be an object');
  return parsed;
};

/** `route` plus body-error mapping. */
export const bodyRoute = (
  handler: (ctx: RouteContext, body: Json) => Promise<Response> | Response,
  maxBytes?: number,
): RouteHandler => route(async (ctx) => {
  let body: Json;
  try {
    body = await readBody(ctx, maxBytes);
  } catch (error) {
    if (error instanceof BodyError) return json({ error: error.message }, error.status);
    throw error;
  }
  return handler(ctx, body);
});

export const hasPreviewProxyCredential = (ctx: RouteContext): boolean =>
  ctx.query.has('yuri_preview_token') || /(?:^|;\s*)yuri_preview_token=/.test(ctx.headers.get('cookie') ?? '');

/** Atomic write: a failed write leaves the previous file intact. */
export const writeJsonText = async (file: string, raw: string | Uint8Array): Promise<void> => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fs.writeFile(tmp, raw);
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
};

export const writeJsonFile = async (file: string, value: unknown): Promise<void> => writeJsonText(file, JSON.stringify(value));

/** Missing file is `undefined`; unreadable or corrupt files throw (never empty success). */
export const readJsonFile = async (file: string): Promise<unknown> => {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
};

export const createSerialQueue = () => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work);
    tail = next.catch(() => {});
    return next;
  };
};
