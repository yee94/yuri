import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RouteContext } from '../../core/router.ts';

const SKILL_BRIDGE_SECRET_FILE = '.skill-bridge-secret';
const SKILL_BRIDGE_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Session helper bindings outlive a Gateway restart, so the bridge secret is kept in a
 * `0600` file beside the per-session token files that already carry it. A missing or
 * malformed file is replaced; an unwritable data directory falls back to a process-only secret.
 */
export function loadOrCreateSkillBridgeSecret(dataDir: string | undefined): string {
  if (!dataDir) return randomBytes(32).toString('base64url');
  const dir = path.join(dataDir, 'session-skills');
  const file = path.join(dir, SKILL_BRIDGE_SECRET_FILE);
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (SKILL_BRIDGE_SECRET_PATTERN.test(saved)) return saved;
  } catch {
    // Missing file: create below.
  }
  const secret = randomBytes(32).toString('base64url');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, secret, { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch {
    // Keep the process-only secret; bindings stay valid until the next restart.
  }
  return secret;
}

export type SkillCaller =
  | { readonly kind: 'session'; readonly id: string }
  | { readonly kind: 'assistant'; readonly id: string };

export interface SkillSessionClient {
  readonly session: {
    readonly get: (input: { sessionID: string }, options?: { signal?: AbortSignal }) => Promise<Record<string, unknown> | null | undefined>;
    readonly create?: (input: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<Record<string, unknown>>;
    readonly remove?: (input: { sessionID: string }, options?: { signal?: AbortSignal }) => Promise<unknown>;
    readonly move?: (
      input: { sessionID: string; directory: string; delivery?: 'steer' | 'queue' },
      options?: { signal?: AbortSignal },
    ) => Promise<unknown>;
    readonly import?: (transfer: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<Record<string, unknown>>;
    readonly instructions?: {
      readonly entry?: {
        readonly put?: (input: { sessionID: string; key: string; value: string }) => Promise<unknown>;
        readonly remove?: (input: { sessionID: string; key: string }) => Promise<unknown>;
      };
    };
  };
  readonly model?: {
    readonly default?: (input?: { location?: { directory?: string }; directory?: string }) => Promise<{ data?: Record<string, unknown> } | Record<string, unknown>>;
  };
}

export interface SkillAuthOptions {
  /** Only set on the in-process router. No HTTP header conveys a private session binding. */
  readonly privateBinding?: (req: Request, sessionID: string) => Promise<boolean>;
  /** Returns expected auth headers (e.g. `{ Authorization: 'Basic ...' }` or `{ 'X-Yuri-Skill-Token': '...' }`). */
  readonly getAuthHeaders?: () => Record<string, string> | null | undefined;
  /** Optional custom verifier; takes precedence when provided. */
  readonly verifyCallerAuth?: (ctx: RouteContext) => boolean | Promise<boolean>;
  /** Optional peer IP resolver from the active HTTP listener (`peerIps.get(req)`). */
  readonly getClientIp?: (request: Request) => string | null | undefined;
  /** Optional gate (e.g. shared-service readiness). When provided and false, rejects fail-closed. */
  readonly isEnabled?: () => boolean;
}

export interface BoundCallerOptions extends Pick<SkillAuthOptions, 'privateBinding'> {
  readonly createClient: () => SkillSessionClient;
  readonly hasAssistant?: (assistantID: string) => boolean | Promise<boolean>;
  /** Explicit Host origin (`http://127.0.0.1:<port>` or `http://[::1]:<port>`) or resolver from the request. */
  readonly hostOrigin?: string | ((req: Request) => string | null | undefined);
  /** Session-bound skills use metadata. Host tools such as Fleet follow the Host instance. */
  readonly scope?: 'session' | 'host';
}

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_URL_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const SUPPORTED_AUTH_HEADERS = new Set(['authorization', 'x-yuri-skill-token', 'x-opencode-service-token']);

const validID = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256;

const safeEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
};

/** Format a shell invocation for a staged session-skill `.mjs` helper without leaking credentials. */
export function formatSessionSkillCommand(
  executable: string,
  script: string,
  encoded: string,
  operation: string,
): string {
  const args = [executable, script, encoded, operation];
  const quote = (value: string) => `'${String(value).replaceAll("'", "'\\''")}'`;
  if (process.platform !== 'win32') return `ELECTRON_RUN_AS_NODE=1 ${args.map(quote).join(' ')}`;
  const psQuote = (value: string) => `'${String(value).replaceAll("'", "''")}'`;
  const ps = `$env:ELECTRON_RUN_AS_NODE='1'; & ${args.map(psQuote).join(' ')}`;
  return `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${Buffer.from(ps, 'utf16le').toString('base64')}`;
}

/** A bridge caller is exactly one admitted Session or one live Assistant contact. */
export function parseSkillCaller(body: unknown): SkillCaller | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { sessionID, assistantID } = body as { sessionID?: unknown; assistantID?: unknown };
  if (validID(sessionID) && assistantID === undefined) return { kind: 'session', id: sessionID };
  if (validID(assistantID) && sessionID === undefined) return { kind: 'assistant', id: assistantID };
  return null;
}

/** Normalize a loopback origin into canonical `http://127.0.0.1:<port>` or `http://[::1]:<port>` form. */
export function normalizeLoopbackOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' || !parsed.port || parsed.username || parsed.password) return null;
    if (parsed.hostname === '::1' || parsed.hostname === '[::1]') return `http://[::1]:${parsed.port}`;
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') return `http://127.0.0.1:${parsed.port}`;
    return null;
  } catch {
    return null;
  }
}

/** Derive the canonical loopback hostOrigin (`http://127.0.0.1:<port>` or `http://[::1]:<port>`) for a Request. */
export function resolveHostOrigin(
  req: Request,
  explicit?: string | ((req: Request) => string | null | undefined),
): string | null {
  if (explicit !== undefined) {
    const value = typeof explicit === 'function' ? explicit(req) : explicit;
    return normalizeLoopbackOrigin(value);
  }
  return normalizeLoopbackOrigin(req.url);
}

/**
 * Verify loopback, no browser Origin, no relay tunneling, and either a custom verifier
 * or timing-safe match against shared-service / local-gateway skill credentials.
 * Fails closed when no credentials or verifier are configured.
 */
export async function authorizeSkillRequest(ctx: RouteContext, options: SkillAuthOptions): Promise<boolean> {
  if (options.isEnabled && !options.isEnabled()) return false;
  if (ctx.request.method.toUpperCase() !== 'POST') return false;
  if (ctx.headers.get('origin')) return false;
  if (ctx.headers.get('x-yuri-relay-connection')) return false;

  if (options.getClientIp) {
    const peerIp = options.getClientIp(ctx.request);
    if (!peerIp || !LOOPBACK_ADDRESSES.has(peerIp)) return false;
  } else {
    const hostname = ctx.url.hostname.toLowerCase();
    if (!LOOPBACK_URL_HOSTS.has(hostname)) return false;
  }

  if (options.verifyCallerAuth) {
    return Boolean(await options.verifyCallerAuth(ctx));
  }

  const expectedHeaders = options.getAuthHeaders?.();
  if (!expectedHeaders || typeof expectedHeaders !== 'object') return false;

  const expectedEntries = Object.entries(expectedHeaders).filter(
    ([key, value]) =>
      SUPPORTED_AUTH_HEADERS.has(key.toLowerCase()) && typeof value === 'string' && value.length > 0,
  );
  if (expectedEntries.length === 0) return false;

  return expectedEntries.every(([key, expected]) => {
    const provided = ctx.headers.get(key);
    return typeof provided === 'string' && safeEqual(expected, provided);
  });
}

/** Loopback and service credential are checked by the route; this binds the caller to this Host. */
export async function isBoundSkillCaller(
  req: Request,
  caller: SkillCaller,
  { createClient, hasAssistant, hostOrigin, privateBinding, scope = 'session' }: BoundCallerOptions,
): Promise<boolean> {
  if (caller.kind === 'assistant') return Boolean(await hasAssistant?.(caller.id));
  const expectedOrigin = resolveHostOrigin(req, hostOrigin);
  if (!expectedOrigin) return false;
  if (scope === 'host') return true;
  const client = createClient();
  let sessionID: string | undefined = caller.id;
  const visited = new Set<string>();
  for (let depth = 0; sessionID && depth < 16 && !visited.has(sessionID); depth += 1) {
    visited.add(sessionID);
    const session = await client.session.get({ sessionID }, { signal: req.signal });
    if (!session || req.signal.aborted) return false;
    const metadata = session?.metadata as Record<string, unknown> | undefined;
    const yuri = metadata?.yuri as Record<string, unknown> | undefined;
    const boundOrigin = (yuri?.scheduledTaskSkill as Record<string, unknown> | undefined)?.hostOrigin;
    if (yuri?.scheduledTaskSkill !== undefined) {
      return typeof boundOrigin === 'string' && normalizeLoopbackOrigin(boundOrigin) === expectedOrigin;
    }
    sessionID = typeof session?.parentID === 'string' ? session.parentID : undefined;
    if (!sessionID && privateBinding) return privateBinding(req, caller.id);
  }
  return false;
}
