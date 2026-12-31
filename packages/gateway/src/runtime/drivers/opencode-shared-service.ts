import { guard, shake } from 'radashi';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  Service as OpenCodeService,
  type DiscoverOptions,
  type Endpoint,
  type EnsureOptions,
} from '@opencode/client/service';
import { Effect, Exit, Scope, Semaphore } from 'effect';
import type { CanonicalEventBusService, PublishEventInput } from '../../core/event-bus.ts';
import type { GatewayError } from '../../core/errors.ts';
import { isSessionGenerateRequest } from '../../core/router.ts';
import type { AgentRuntimeDriver, RuntimeCapabilities, RuntimeInstance } from '../../core/types.ts';
import { isRecord, trimTrailingSlashes } from '../../core/values.ts';
import type { ProviderTransport } from '../../domains/swarm/provider/index.ts';
import {
  openCodeSessionHandle,
  PRESERVE_UPSTREAM_EVENT_ID_TYPES,
  runtimeError,
  stripHopByHopHeaders,
  type ProviderTransportCapability,
} from './shared.ts';
import { discoverOpenCodeBinary } from './opencode-managed.ts';

export const SHARED_SERVICE_INSTANCE_ID = 'opencode:shared';

export const OPENCODE_SHARED_SERVICE_CAPABILITIES: RuntimeCapabilities = Object.freeze({
  sessions: true,
  streaming: true,
  fork: true,
  rewind: true,
  midTurnSteer: true,
  subagents: true,
  structuredQuestions: true,
  approvals: true,
  nativeTools: true,
  // Loopback official `opencode serve --service` authenticated through local 0600 service.json.
  guiPlugins: true,
  pty: true,
  builtinInProcess: false,
  extensionPassThrough: true,
});

const CLIENT_CREDENTIAL_HEADERS = new Set([
  'authorization',
  'cookie',
  'origin',
  'referer',
  'forwarded',
  'x-real-ip',
]);
const CLIENT_CREDENTIAL_QUERY = ['yuri_url_token', 'auth_token'];
const EPHEMERAL_DELTA_EVENTS = new Set([
  'message.part.delta',
  'session.text.delta',
  'session.reasoning.delta',
  'session.next.reasoning.delta',
  'session.tool.input.delta',
  'session.compaction.delta',
]);
const SESSION_DIR_CACHE_LIMIT = 4_096;
const PROBE_TIMEOUT_MS = 4_000;
const RECONNECT_BACKOFF_MS = [500, 1_000, 2_000, 5_000];
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface SharedServiceEndpointInfo {
  readonly url: string;
  readonly port: number | null;
}

export interface OpenCodeSharedServiceDriverOptions {
  readonly bus: CanonicalEventBusService;
  /** Optional override for the registration file (`~/.local/state/opencode/service.json`). */
  readonly serviceFile?: string;
  /** Explicit external OpenCode URL (skips `Service.ensure()` discovery/spawning). */
  readonly endpointUrl?: string;
  /** Password paired with explicit `endpointUrl`. */
  readonly password?: string;
  /** Optional explicit command override; defaults to `[resolveBinary() ?? 'opencode', 'serve', '--service']`. */
  readonly command?: ReadonlyArray<string>;
  /** Dynamic resolver for the configured `opencodeBinary` setting. */
  readonly resolveBinary?: () => string | undefined;
  /** Optional version gate passed to `@opencode/client/service`. */
  readonly version?: DiscoverOptions['version'];
  /** Injectable service discovery/ensure/fetch for tests. */
  readonly discoverService?: (options?: DiscoverOptions) => Promise<Endpoint | undefined>;
  readonly ensureService?: (options?: EnsureOptions) => Promise<Endpoint>;
  readonly fetch?: typeof fetch;
  /** Enables background `/api/event` SSE bridge into `CanonicalEventBus`. Defaults to true. */
  readonly bridgeEvents?: boolean;
  readonly probeTimeoutMs?: number;
  readonly reconnectBackoffMs?: ReadonlyArray<number>;
  /** Optional Y6 ProviderTransport used solely to surface non-isolatable capability gaps. */
  readonly providerTransport?: ProviderTransport;
}

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized === '0.0.0.0' ||
    normalized === '::' ||
    normalized === '[::]'
  );
}

/**
 * Normalizes a local OpenCode service endpoint and rejects non-loopback targets
 * unless `allowNonLoopback` is explicitly set (used only when an explicit external URL is configured).
 */
export function normalizeServiceEndpoint(
  endpoint: Endpoint,
  options: { readonly allowNonLoopback?: boolean } = {},
): { readonly origin: string; readonly port: number | null; readonly endpoint: Endpoint; readonly loopback: boolean } | null {
  const parsed: URL | undefined = guard((): URL => new URL(endpoint.url));
  if (parsed === undefined) return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const loopback = isLoopbackHostname(parsed.hostname);
  if (!loopback && !options.allowNonLoopback) return null;

  if (parsed.hostname === '0.0.0.0') parsed.hostname = '127.0.0.1';
  else if (parsed.hostname === '::' || parsed.hostname === '[::]') parsed.hostname = '[::1]';

  const portNum = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === 'https:'
      ? 443
      : 80;
  const port = Number.isInteger(portNum) && portNum > 0 ? portNum : null;
  const normalizedEndpoint: Endpoint = {
    url: parsed.origin,
    ...(endpoint.auth ? { auth: endpoint.auth } : {}),
  };
  return { origin: parsed.origin, port, endpoint: normalizedEndpoint, loopback };
}

/**
 * Builds the env overrides passed to `@opencode/client/service`'s `Service.ensure()`.
 * Strips Yuri-specific and private managed-server credentials so the long-lived shared
 * OpenCode daemon never inherits Yuri's secrets, while ensuring `~/.opencode/bin` is on PATH.
 */
export function buildSharedServiceEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const overrides: Record<string, string | undefined> = {};
  for (const key of Object.keys(baseEnv)) {
    if (key.startsWith('YURI_') || key === 'OPENCODE_SERVER_PASSWORD' || key === 'OPENCODE_PASSWORD') {
      overrides[key] = undefined;
    }
  }
  const home = os.homedir();
  const sep = path.delimiter;
  const opencodeBin = path.join(home, '.opencode', 'bin');
  const currentPath = baseEnv.PATH ?? '';
  const parts = currentPath.split(sep).filter(Boolean);
  if (opencodeBin && !parts.includes(opencodeBin)) {
    parts.push(opencodeBin);
  }
  overrides.PATH = parts.join(sep);
  return overrides;
}

async function desktopServiceArgs(): Promise<string[]> {
  const args = ['serve', '--service'];
  if (process.env.YURI_RUNTIME !== 'desktop') return args;
  const config = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode', 'service.json');
  // OpenCode creates this file on first start even when no port was set.
  // Leave explicit listeners and unreadable config to the service itself.
  try {
    const settings: unknown = JSON.parse(await fs.promises.readFile(config, 'utf8'));
    if (!isRecord(settings) || settings.port != null || settings.hostname != null) return args;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return args;
  }
  const occupied = await new Promise<boolean>(resolve => {
    const server = net.createServer();
    server.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'EADDRINUSE' || error.code === 'EACCES'));
    server.listen(28894, '127.0.0.1', () => server.close(() => resolve(false)));
  });
  return occupied ? [...args, '--port', '0'] : args;
}

export async function resolveOpenCodeCommand(configuredBinary?: string): Promise<ReadonlyArray<string>> {
  const trimmed = configuredBinary?.trim();
  const args = await desktopServiceArgs();
  if (trimmed) return [trimmed, ...args];
  const discovered = await discoverOpenCodeBinary();
  if (discovered?.path) {
    return [discovered.path, ...args];
  }
  const exe = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
  const defaultBin = path.join(os.homedir(), '.opencode', 'bin', exe);
  if (fs.existsSync(defaultBin)) {
    return [defaultBin, ...args];
  }
  return ['opencode', ...args];
}

/** Strips Yuri-scoped headers & browser Fetch Metadata, then attaches OpenCode Basic auth. */
export function sharedServiceRequestHeaders(input: Headers, endpoint: Endpoint): Headers {
  const headers = stripHopByHopHeaders(input);
  for (const name of [...headers.keys()]) {
    const lower = name.toLowerCase();
    if (
      CLIENT_CREDENTIAL_HEADERS.has(lower) ||
      lower.startsWith('x-forwarded-') ||
      lower.startsWith('x-yuri-') ||
      lower.startsWith('sec-fetch-')
    ) {
      headers.delete(name);
    }
  }
  const authHeaders = OpenCodeService.headers(endpoint);
  if (authHeaders) {
    for (const [name, value] of Object.entries(authHeaders)) {
      headers.set(name, value);
    }
  }
  return headers;
}

const normalizeDir = (value: unknown): string | undefined => {
  const raw = nonEmpty(value);
  if (!raw || raw === 'global') return undefined;
  return trimTrailingSlashes(raw);
};

/**
 * Normalizes an upstream OpenCode v2 SSE event frame into a Gateway `PublishEventInput`.
 * Strips versioned event suffixes (e.g. `.1`), preserves native OpenCode event names
 * (`session.execution.*`, `message.updated`, etc.), and propagates session directory
 * across delta frames so directory-scoped realtime subscribers receive them reliably.
 */
export function normalizeUpstreamOpenCodeEvent(
  raw: unknown,
  sessionDirectories?: Map<string, string>,
): PublishEventInput | null {
  if (!isRecord(raw)) return null;
  const rawType = nonEmpty(raw.type);
  if (!rawType) return null;
  const type = rawType.replace(/\.\d+$/, '');
  if (!type || type === 'server.connected' || type === 'heartbeat') return null;

  const data = isRecord(raw.data)
    ? raw.data
    : isRecord(raw.properties)
      ? raw.properties
      : {};
  const info = isRecord(data.info) ? data.info : undefined;
  const rawLocation = isRecord(raw.location) ? raw.location : undefined;
  const dataLocation = isRecord(data.location) ? data.location : undefined;

  const sessionId =
    nonEmpty(data.sessionID) ??
    nonEmpty(data.sessionId) ??
    nonEmpty(info?.sessionID) ??
    (type.startsWith('session.') ? nonEmpty(info?.id) ?? nonEmpty(data.id) : undefined);

  // For `session.moved`, envelope `location.directory` is the old source directory,
  // while `data.location.directory` is the authoritative new target directory.
  let directory =
    type === 'session.moved'
      ? normalizeDir(dataLocation?.directory) ??
        normalizeDir(data.directory) ??
        normalizeDir(info?.directory) ??
        normalizeDir(rawLocation?.directory) ??
        normalizeDir(raw.directory)
      : normalizeDir(rawLocation?.directory) ??
        normalizeDir(raw.directory) ??
        normalizeDir(dataLocation?.directory) ??
        normalizeDir(data.directory) ??
        normalizeDir(info?.directory);

  if (sessionId && sessionDirectories) {
    if (directory) {
      if (sessionDirectories.size >= SESSION_DIR_CACHE_LIMIT && !sessionDirectories.has(sessionId)) {
        const oldest = sessionDirectories.keys().next().value;
        if (oldest !== undefined) sessionDirectories.delete(oldest);
      }
      sessionDirectories.set(sessionId, directory);
    } else {
      directory = sessionDirectories.get(sessionId);
    }
  }

  const properties: Record<string, unknown> = { ...data };
  if (rawLocation && properties.location === undefined) properties.location = rawLocation;
  if (isRecord(raw.durable) && properties.durable === undefined) properties.durable = raw.durable;
  if (typeof raw.created === 'number' && properties.created === undefined) properties.created = raw.created;

  return {
    type,
    instanceId: SHARED_SERVICE_INSTANCE_ID,
    ...(PRESERVE_UPSTREAM_EVENT_ID_TYPES.has(type) && nonEmpty(raw.id) ? { id: nonEmpty(raw.id) } : {}),
    ...(directory ? { directory } : {}),
    ...(sessionId ? { sessionId } : {}),
    properties,
    persist: !EPHEMERAL_DELTA_EVENTS.has(type),
  };
}

interface ResolvedConnection {
  readonly origin: string;
  readonly port: number | null;
  readonly endpoint: Endpoint;
  readonly loopback: boolean;
}

/**
 * Local independent OpenCode daemon driver (`opencode serve --service`).
 *
 * Lifecycle invariant: the OpenCode process is strictly independent of Yuri.
 * Closing or restarting Yuri Gateway ONLY detaches HTTP/SSE subscriptions and
 * NEVER stops or kills the shared OpenCode service.
 */
export class OpenCodeSharedServiceDriver implements AgentRuntimeDriver {
  readonly kind = 'opencode-shared-service' as const;
  private connection: ResolvedConnection | null = null;
  private lastVersion: string | null = null;
  private lastError: string | null = null;
  private ensureInFlight: Promise<ResolvedConnection> | null = null;
  private disposed = false;
  private bridgeAbort: AbortController | null = null;
  private bridgeTimer: ReturnType<typeof setTimeout> | null = null;
  private bridgeGeneration = 0;
  private readonly sessionDirectories = new Map<string, string>();
  private readonly lifecycle = Semaphore.makeUnsafe(1);

  private constructor(private readonly options: OpenCodeSharedServiceDriverOptions) {
    this.options.providerTransport?.reportCapabilityGap({
      runtimeKind: this.kind,
      instanceId: SHARED_SERVICE_INSTANCE_ID,
      reason: 'shared_external_runtime_not_isolatable',
      message:
        'External shared OpenCode service cannot isolate Yuri Y6 provider routing without mutating native config or global proxy; use an isolated managed or built-in runtime.',
    });
  }

  static make(
    options: OpenCodeSharedServiceDriverOptions,
  ): Effect.Effect<OpenCodeSharedServiceDriver, never, Scope.Scope> {
    return Effect.gen(function* () {
      const driver = new OpenCodeSharedServiceDriver(options);
      yield* Effect.addFinalizer(() => driver.detach());
      yield* Effect.promise(() => driver.initializeBestEffort());
      return driver;
    });
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetch ?? fetch;
  }

  private get discoverImpl(): (options?: DiscoverOptions) => Promise<Endpoint | undefined> {
    return this.options.discoverService ?? ((opts) => OpenCodeService.discover(opts));
  }

  private get ensureImpl(): (options?: EnsureOptions) => Promise<Endpoint> {
    return this.options.ensureService ?? ((opts) => OpenCodeService.ensure(opts));
  }

  private get probeTimeoutMs(): number {
    return this.options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  }

  private get bridgeEnabled(): boolean {
    return this.options.bridgeEvents !== false;
  }

  private async initializeBestEffort(): Promise<void> {
    try {
      await this.ensureConnection();
      if (!this.disposed && this.bridgeEnabled) {
        this.startEventBridge();
      }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'OpenCode shared service is unavailable';
    }
  }

  private resolveExplicitConnection(): ResolvedConnection | null {
    const rawUrl = this.options.endpointUrl?.trim();
    if (!rawUrl) return null;
    const password = this.options.password?.trim();
    const endpoint: Endpoint = {
      url: rawUrl,
      ...(password ? { auth: { type: 'basic', username: 'opencode', password } } : {}),
    };
    return normalizeServiceEndpoint(endpoint, { allowNonLoopback: true });
  }

  private async ensureConnection(): Promise<ResolvedConnection> {
    if (this.connection) return this.connection;
    if (this.ensureInFlight) return this.ensureInFlight;

    const work = (async (): Promise<ResolvedConnection> => {
      const explicit = this.resolveExplicitConnection();
      if (explicit) {
        this.connection = explicit;
        this.lastError = null;
        return explicit;
      }

      const command = this.options.command ?? await resolveOpenCodeCommand(this.options.resolveBinary?.());
      const env = buildSharedServiceEnv();
      const options: EnsureOptions = {
        ...(this.options.serviceFile ? { file: this.options.serviceFile } : {}),
        ...(this.options.version ? { version: this.options.version } : {}),
        command,
        env: env as Readonly<Record<string, string>>,
      };
      const endpoint = await this.ensureImpl(options).catch(error => {
        // OpenCode reports bind failures through child stderr. Keep custom commands and non-local listeners strict.
        if (this.options.command || command.includes('--port') || !(error instanceof Error) ||
          !/Managed service port \d+ on (?:127\.0\.0\.1|localhost|::1) is already in use\b/.test(error.message)) {
          throw error;
        }
        return this.ensureImpl({ ...options, command: [...command, '--port', '0'] });
      });
      const normalized = normalizeServiceEndpoint(endpoint, { allowNonLoopback: false });
      if (!normalized) {
        throw new Error('OpenCode shared service registered a non-loopback or invalid endpoint');
      }
      this.connection = normalized;
      this.lastError = null;
      return normalized;
    })();

    this.ensureInFlight = work;
    try {
      return await work;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'OpenCode shared service is unavailable';
      throw error;
    } finally {
      if (this.ensureInFlight === work) this.ensureInFlight = null;
    }
  }

  private async discoverConnection(): Promise<ResolvedConnection | null> {
    const explicit = this.resolveExplicitConnection();
    if (explicit) {
      this.connection = explicit;
      return explicit;
    }
    try {
      const discovered = await this.discoverImpl({
        ...(this.options.serviceFile ? { file: this.options.serviceFile } : {}),
        ...(this.options.version ? { version: this.options.version } : {}),
      });
      if (!discovered) return null;
      const normalized = normalizeServiceEndpoint(discovered, { allowNonLoopback: false });
      if (!normalized) return null;
      this.connection = normalized;
      this.lastError = null;
      return normalized;
    } catch {
      return null;
    }
  }

  private invalidateConnection(reason?: string): void {
    this.connection = null;
    if (reason) this.lastError = reason;
  }

  private stopEventBridge(): void {
    this.bridgeGeneration += 1;
    if (this.bridgeTimer) {
      clearTimeout(this.bridgeTimer);
      this.bridgeTimer = null;
    }
    if (this.bridgeAbort) {
      this.bridgeAbort.abort();
      this.bridgeAbort = null;
    }
  }

  private startEventBridge(): void {
    if (this.disposed || !this.bridgeEnabled) return;
    this.stopEventBridge();
    const generation = this.bridgeGeneration;
    const backoff = this.options.reconnectBackoffMs ?? RECONNECT_BACKOFF_MS;
    let attempt = 0;

    const scheduleNext = () => {
      if (this.disposed || this.bridgeGeneration !== generation) return;
      const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 5_000;
      attempt += 1;
      this.bridgeTimer = setTimeout(() => {
        this.bridgeTimer = null;
        void runLoop();
      }, delay);
      this.bridgeTimer.unref?.();
    };

    const runLoop = async () => {
      if (this.disposed || this.bridgeGeneration !== generation) return;
      let conn: ResolvedConnection;
      try {
        conn = await this.ensureConnection();
      } catch {
        scheduleNext();
        return;
      }
      if (this.disposed || this.bridgeGeneration !== generation) return;

      const controller = new AbortController();
      this.bridgeAbort = controller;
      try {
        const target = new URL('/api/event', conn.origin);
        const headers = sharedServiceRequestHeaders(
          new Headers({ accept: 'text/event-stream' }),
          conn.endpoint,
        );
        const response = await this.fetchImpl(target, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
        if (response.status === 401 || response.status === 403) {
          this.invalidateConnection('OpenCode shared service credentials rotated');
          scheduleNext();
          return;
        }
        if (!response.ok || !response.body) {
          void response.body?.cancel().catch(() => {});
          scheduleNext();
          return;
        }
        attempt = 0;
        this.lastError = null;
        await this.consumeEventStream(response.body, generation);
      } catch {
        if (!this.disposed && this.bridgeGeneration === generation) {
          this.invalidateConnection();
        }
      } finally {
        if (this.bridgeAbort === controller) this.bridgeAbort = null;
      }
      scheduleNext();
    };

    void runLoop();
  }

  private async consumeEventStream(body: ReadableStream<Uint8Array>, generation: number): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!this.disposed && this.bridgeGeneration === generation) {
        const { done, value } = await reader.read();
        if (done) return;
        const decoded = decoder.decode(value, { stream: true });
        buffer += decoded.includes('\r') ? decoded.replace(/\r/g, '') : decoded;
        let start = 0;
        let sep = buffer.indexOf('\n\n', start);
        while (sep !== -1) {
          const frame = buffer.slice(start, sep);
          start = sep + 2;
          sep = buffer.indexOf('\n\n', start);
          if (!frame || !frame.includes('data:')) continue;
          let data = '';
          let lineStart = 0;
          while (lineStart <= frame.length) {
            const lineEnd = frame.indexOf('\n', lineStart);
            const line = lineEnd === -1 ? frame.slice(lineStart) : frame.slice(lineStart, lineEnd);
            if (line.startsWith('data:')) {
              const rest = line.length > 5 && line[5] === ' ' ? line.slice(6) : line.slice(5).trimStart();
              data = data ? `${data}\n${rest}` : rest;
            }
            if (lineEnd === -1) break;
            lineStart = lineEnd + 1;
          }
          data = data.trim();
          if (!data) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue;
          }
          const normalized = normalizeUpstreamOpenCodeEvent(parsed, this.sessionDirectories);
          if (!normalized) continue;
          if (this.options.bus.publishSync) {
            this.options.bus.publishSync(normalized);
          } else {
            await Effect.runPromise(this.options.bus.publish(normalized));
          }
        }
        if (start > 0) {
          buffer = start < buffer.length ? buffer.slice(start) : '';
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  /**
   * Detaches local subscriptions only.
   * NEVER stops or kills the independent OpenCode service process.
   */
  private detach(): Effect.Effect<void> {
    return Effect.sync(() => {
      this.disposed = true;
      this.stopEventBridge();
      this.connection = null;
    });
  }

  /**
   * Re-discovers or ensures the shared OpenCode service without terminating a healthy daemon.
   * Used by `restartInstance` and `/api/opencode/retry`.
   */
  reconnect(): Effect.Effect<void> {
    return this.lifecycle
      .withPermits(1)(
        Effect.promise(async () => {
          if (this.disposed) return;
          this.stopEventBridge();
          this.invalidateConnection();
          try {
            await this.ensureConnection();
            if (!this.disposed && this.bridgeEnabled) {
              this.startEventBridge();
            }
          } catch (error) {
            this.lastError = error instanceof Error ? error.message : 'OpenCode shared service is unavailable';
          }
        }),
      )
      .pipe(Effect.uninterruptible);
  }

  readonly capabilities = (): RuntimeCapabilities => {
    const explicit = this.resolveExplicitConnection();
    if (explicit && !explicit.loopback) {
      return Object.freeze({ ...OPENCODE_SHARED_SERVICE_CAPABILITIES, guiPlugins: false });
    }
    return OPENCODE_SHARED_SERVICE_CAPABILITIES;
  };

  readonly providerTransportCapability = (): ProviderTransportCapability => ({
    supported: false,
    mode: 'unsupported',
    isolated: false,
    reason: 'shared_external_runtime_not_isolatable',
  });

  readonly currentEndpoint = (): SharedServiceEndpointInfo | null =>
    this.connection ? { url: this.connection.origin, port: this.connection.port } : null;

  readonly isConnected = (): boolean => this.connection !== null && this.lastError === null;

  readonly shutdown = (): Effect.Effect<void> => this.detach();

  private async fetchInfo(conn: ResolvedConnection): Promise<{ ok: true; version: string | null } | { ok: false; status?: number; error: string }> {
    try {
      const target = new URL('/api/info', conn.origin);
      const response = await this.fetchImpl(target, {
        method: 'GET',
        headers: sharedServiceRequestHeaders(new Headers({ accept: 'application/json' }), conn.endpoint),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.probeTimeoutMs),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return { ok: false, status: response.status, error: `OpenCode shared service returned HTTP ${response.status}` };
      }
      const payload = (await response.json().catch(() => null)) as { version?: unknown } | null;
      const version = nonEmpty(payload?.version)?.replace(/^v/, '') ?? null;
      return { ok: true, version };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'OpenCode shared service is unreachable',
      };
    }
  }

  readonly probe: AgentRuntimeDriver['probe'] = () =>
    Effect.promise(async () => {
      let conn = this.connection ?? (await this.discoverConnection());
      if (!conn) {
        return {
          available: false,
          ready: false,
          version: null,
          mode: 'unavailable' as const,
          error: this.lastError ?? 'OpenCode background service is not running',
        };
      }
      let check = await this.fetchInfo(conn);
      if (!check.ok) {
        // Service may have been restarted externally on a new port/password; try fresh discovery once.
        this.invalidateConnection(check.error);
        const rediscovered = await this.discoverConnection();
        if (rediscovered) {
          conn = rediscovered;
          check = await this.fetchInfo(conn);
          if (check.ok && this.bridgeEnabled && !this.disposed) {
            this.startEventBridge();
          }
        }
      }
      if (!check.ok) {
        this.invalidateConnection(check.error);
        return {
          available: false,
          ready: false,
          version: null,
          mode: 'unavailable' as const,
          error: check.error,
        };
      }
      this.lastVersion = check.version;
      this.lastError = null;
      if (this.bridgeEnabled && !this.disposed && !this.bridgeAbort && !this.bridgeTimer) {
        this.startEventBridge();
      }
      return {
        available: true,
        ready: true,
        version: check.version ?? this.lastVersion,
        mode: 'shared-service' as const,
      };
    });

  private async forwardOnce(
    conn: ResolvedConnection,
    request: Request,
    strippedPath: string,
    signal: AbortSignal,
  ): Promise<Response> {
    const source = new URL(request.url);
    const target = new URL(conn.origin);
    const queryIdx = strippedPath.indexOf('?');
    target.pathname = queryIdx < 0 ? strippedPath : strippedPath.slice(0, queryIdx);
    target.search = queryIdx >= 0 ? strippedPath.slice(queryIdx) : source.search;
    for (const name of CLIENT_CREDENTIAL_QUERY) {
      if (target.searchParams.has(name)) target.searchParams.delete(name);
    }

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
    const upstream = await this.fetchImpl(target, {
      method: request.method,
      headers: sharedServiceRequestHeaders(request.headers, conn.endpoint),
      ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
      ...(isSessionGenerateRequest(request.method, target.pathname) ? { timeout: false } : {}),
      redirect: 'manual',
      signal: AbortSignal.any([signal, request.signal]),
    } as RequestInit);

    const headers = stripHopByHopHeaders(upstream.headers);
    headers.delete('set-cookie');
    headers.delete('content-encoding');
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  }

  readonly handleRequest = (
    instance: RuntimeInstance,
    request: Request,
    strippedPath: string,
  ): Effect.Effect<Response, GatewayError> =>
    Effect.gen({ self: this }, function* () {
      const conn = yield* Effect.tryPromise({
        try: () => this.ensureConnection(),
        catch: error => {
          const cause = error instanceof Error ? error.cause : undefined;
          if (isRecord(cause) && typeof cause.syscall === 'string' && /^spawn(?: |$)/.test(cause.syscall)) {
            if (cause.code === 'ENOENT') {
              return runtimeError(instance.id, 'SHARED_SERVICE_BINARY_NOT_FOUND', 'OpenCode executable not found');
            }
            if (cause.code === 'EACCES' || cause.code === 'EPERM') {
              return runtimeError(instance.id, 'SHARED_SERVICE_BINARY_DENIED', 'Permission to run OpenCode denied');
            }
          }
          return runtimeError(instance.id, 'SHARED_SERVICE_UNAVAILABLE', this.lastError ?? 'OpenCode background service is unavailable');
        },
      });

      const execute = (active: ResolvedConnection) =>
        Effect.tryPromise({
          try: (signal) => this.forwardOnce(active, request, strippedPath, signal),
          catch: () =>
            runtimeError(instance.id, 'SHARED_SERVICE_UNAVAILABLE', 'OpenCode background service request failed'),
        });

      const first = yield* Effect.exit(execute(conn));
      if (Exit.isSuccess(first)) {
        const res = first.value;
        if (res.status === 401 && IDEMPOTENT_METHODS.has(request.method.toUpperCase())) {
          void res.body?.cancel().catch(() => {});
          this.invalidateConnection('OpenCode shared service credentials rotated');
          const refreshed = yield* Effect.tryPromise({
            try: () => this.ensureConnection(),
            catch: () =>
              runtimeError(instance.id, 'SHARED_SERVICE_UNAVAILABLE', 'OpenCode background service is unavailable'),
          });
          if (this.bridgeEnabled && !this.disposed) this.startEventBridge();
          return yield* execute(refreshed);
        }
        if (res.status >= 300 && res.status < 400 && res.status !== 304) {
          void res.body?.cancel().catch(() => {});
          return yield* Effect.fail(
            runtimeError(instance.id, 'SHARED_SERVICE_REDIRECT_REJECTED', 'OpenCode service attempted a redirect', false),
          );
        }
        return res;
      }

      // Transport failure: drop stale cached endpoint (service may have restarted on another port).
      this.invalidateConnection();
      if (IDEMPOTENT_METHODS.has(request.method.toUpperCase()) && !request.signal.aborted) {
        const refreshed = yield* Effect.tryPromise({
          try: () => this.ensureConnection(),
          catch: () =>
            runtimeError(
              instance.id,
              'SHARED_SERVICE_UNAVAILABLE',
              this.lastError ?? 'OpenCode background service is unavailable',
            ),
        });
        if (this.bridgeEnabled && !this.disposed) this.startEventBridge();
        return yield* execute(refreshed);
      }
      return yield* Effect.failCause(first.cause);
    });

  readonly activeTurns = (instance: RuntimeInstance): Effect.Effect<number | null> =>
    this.handleRequest(instance, new Request('http://runtime.invalid/api/session/active'), '/api/session/active').pipe(
      Effect.timeout(this.probeTimeoutMs),
      Effect.flatMap((response) =>
        response.ok
          ? Effect.tryPromise({
              try: () => response.json() as Promise<{ data?: Record<string, unknown> }>,
              catch: () => runtimeError(instance.id, 'RUNTIME_INVALID_RESPONSE', 'Invalid response'),
            })
          : Effect.fail(runtimeError(instance.id, 'RUNTIME_REQUEST_FAILED', 'Failed to read active sessions')),
      ),
      Effect.map((payload) =>
        payload.data && typeof payload.data === 'object' ? Object.keys(payload.data).length : null,
      ),
      Effect.catch(() => Effect.succeed(null)),
    );

  readonly openSession: AgentRuntimeDriver['openSession'] = (instance, spec) =>
    Effect.gen({ self: this }, function* () {
      const send = (request: Request, reqPath: string) => this.handleRequest(instance, request, reqPath);
      const reqPath = spec.sessionId ? `/api/session/${encodeURIComponent(spec.sessionId)}` : '/api/session';
      const [providerID, ...model] = spec.model?.split('/') ?? [];
      const response = yield* send(
        new Request(
          `http://runtime.invalid${reqPath}`,
          spec.sessionId
            ? undefined
            : {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  location: { directory: spec.directory },
                  ...shake({ title: spec.title, agent: spec.agent, metadata: spec.metadata }, (value) => !value),
                  ...(spec.model ? { model: { providerID, id: model.join('/') } } : {}),
                }),
              },
        ),
        reqPath,
      );
      const payload = yield* Effect.tryPromise({
        try: () => response.json() as Promise<{ data?: { id?: string }; id?: string }>,
        catch: () => runtimeError(instance.id, 'RUNTIME_INVALID_RESPONSE', 'Runtime returned an invalid response'),
      });
      const sessionId = response.ok ? (payload.data?.id ?? payload.id) : undefined;
      if (!sessionId) {
        return yield* Effect.fail(runtimeError(instance.id, 'SESSION_OPEN_FAILED', 'Runtime did not open the session'));
      }
      return openCodeSessionHandle({
        instance,
        sessionId,
        directory: spec.directory,
        bus: this.options.bus,
        send,
      });
    });
}
