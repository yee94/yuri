import { sleep } from 'radashi';
import { spawn, type ChildProcess } from 'node:child_process';
import { probeOpenCodeVersionOutput } from './opencode-probe.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Effect, Scope } from 'effect';
import type { CanonicalEventBusService } from '../../core/event-bus.ts';
import { isRecord, trimTrailingSlashes } from '../../core/values.ts';
import type { ProviderTransport } from '../../domains/swarm/provider/index.ts';
import type { BuiltinServerHandler } from './opencode-builtin.ts';
import {
  PRESERVE_UPSTREAM_EVENT_ID_TYPES,
  startIsolatedProviderLoopbackBridge,
  stripHopByHopHeaders,
  type IsolatedProviderLoopbackBridge,
  type ProviderTransportCapability,
} from './shared.ts';

const STARTUP_TIMEOUT_MS = 30_000;
const HEALTH_POLL_INTERVAL_MS = 150;
const SSE_RECONNECT_INITIAL_MS = 300;
const SSE_RECONNECT_MAX_MS = 3_000;
const SHUTDOWN_KILL_GRACE_MS = 2_000;
const SESSION_DIR_CACHE_LIMIT = 4_096;

const CLIENT_CREDENTIAL_HEADERS = new Set([
  'authorization',
  'cookie',
  'host',
  'origin',
  'referer',
  'forwarded',
  'x-real-ip',
]);

const HIGH_FREQ_DELTA_TYPES = new Set([
  'session.text.delta',
  'session.reasoning.delta',
  'session.tool.input.delta',
  'session.compaction.delta',
  'message.part.delta',
]);

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const baseEventType = (type: string): string => type.replace(/\.\d+$/, '');

const normalizeDir = (value: unknown): string | undefined => {
  const raw = str(value);
  if (!raw || raw === 'global') return undefined;
  return trimTrailingSlashes(raw);
};

export function parseOpenCodeMajorVersion(output: string): { version: string; major: number } | null {
  const match = /\bv?(\d+)\.(\d+)\.(\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(output);
  if (!match) return null;
  const major = Number(match[1]);
  if (!Number.isFinite(major)) return null;
  return { version: `${match[1]}.${match[2]}.${match[3]}`, major };
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface DiscoveredOpenCodeBinary {
  readonly path: string;
  readonly version: string;
}

/**
 * Discovers a local OpenCode v2 binary (fail-closed against v1 binaries).
 * Searches explicit env vars first, then app resources, standard install locations, and PATH.
 */
export async function discoverOpenCodeBinary(
  env: NodeJS.ProcessEnv = process.env,
): Promise<DiscoveredOpenCodeBinary | null> {
  const binName = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
  const home = os.homedir();
  const candidates: string[] = [];

  const pushUnique = (candidate: string | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    if (!candidates.includes(trimmed)) candidates.push(trimmed);
  };

  pushUnique(env.YURI_OPENCODE_BINARY);
  pushUnique(env.OPENCODE_BINARY);

  if (env.YURI_RESOURCES_DIR?.trim()) {
    pushUnique(path.join(env.YURI_RESOURCES_DIR.trim(), 'opencode-cli', binName));
  }

  pushUnique(path.join(home, '.opencode', 'bin', binName));
  pushUnique(path.join(home, '.bun', 'bin', binName));
  pushUnique(path.join(home, '.local', 'bin', binName));

  const pathEntries = (env.PATH ?? '').split(path.delimiter);
  for (const dir of pathEntries) {
    if (dir.trim()) pushUnique(path.join(dir.trim(), binName));
  }

  if (process.platform === 'darwin') {
    pushUnique('/Applications/Yuri.app/Contents/Resources/opencode-cli/opencode');
  }

  for (const candidate of candidates) {
    if (!isExecutableFile(candidate)) continue;
    try {
      const parsed = parseOpenCodeMajorVersion(await probeOpenCodeVersionOutput(candidate, { probeTimeoutMs: 5_000 }));
      if (parsed && parsed.major >= 2) {
        return { path: candidate, version: parsed.version };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function allocateLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('Failed to allocate loopback port'));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function buildBasicAuthHeader(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
}

function forwardHeaders(input: Headers, authHeader: string | null): Headers {
  const headers = stripHopByHopHeaders(input);
  for (const name of [...headers.keys()]) {
    if (CLIENT_CREDENTIAL_HEADERS.has(name) || name.startsWith('x-forwarded-') || name.startsWith('x-yuri-')) {
      headers.delete(name);
    }
  }
  if (authHeader) headers.set('authorization', authHeader);
  return headers;
}

function extractSessionId(data: Record<string, unknown>): string | undefined {
  const info = isRecord(data.info) ? data.info : undefined;
  const part = isRecord(data.part) ? data.part : undefined;
  return (
    str(data.sessionID) ??
    str(data.sessionId) ??
    str(info?.sessionID) ??
    str(info?.id) ??
    str(part?.sessionID)
  );
}

function extractDirectory(
  envelope: Record<string, unknown>,
  data: Record<string, unknown>,
  eventType?: string,
): string | undefined {
  const envLocation = isRecord(envelope.location) ? envelope.location : undefined;
  const dataLocation = isRecord(data.location) ? data.location : undefined;
  const info = isRecord(data.info) ? data.info : undefined;
  const infoLocation = isRecord(info?.location) ? info.location : undefined;
  if (eventType === 'session.moved') {
    return (
      normalizeDir(dataLocation?.directory) ??
      normalizeDir(dataLocation?.path) ??
      normalizeDir(data.directory) ??
      normalizeDir(infoLocation?.directory) ??
      normalizeDir(info?.directory) ??
      normalizeDir(envLocation?.directory) ??
      normalizeDir(envLocation?.path)
    );
  }
  return (
    normalizeDir(envLocation?.directory) ??
    normalizeDir(envLocation?.path) ??
    normalizeDir(dataLocation?.directory) ??
    normalizeDir(dataLocation?.path) ??
    normalizeDir(data.directory) ??
    normalizeDir(infoLocation?.directory) ??
    normalizeDir(info?.directory)
  );
}

export interface ManagedOpenCodeOptions {
  readonly privateEnv?: NodeJS.ProcessEnv;
  readonly bus: CanonicalEventBusService;
  readonly instanceId: string;
  readonly directory: string;
  readonly disableOpenCodeNativeAutomations: boolean;
  /** Optional explicit OpenCode v2 HTTP base URL (e.g. from `YURI_OPENCODE_URL`). */
  readonly upstreamUrl?: string;
  readonly upstreamPassword?: string;
  /** Optional explicit binary path override (primarily for tests). */
  readonly binaryPath?: string;
  readonly fetchImpl?: typeof fetch;
  /** Optional Y6 ProviderTransport exposed via a per-process isolated loopback adapter (never global proxy). */
  readonly providerTransport?: ProviderTransport;
}

export interface ManagedOpenCodeServer extends BuiltinServerHandler {
  readonly version: string;
  readonly baseUrl: string;
  readonly providerBridge?: Omit<IsolatedProviderLoopbackBridge, 'close'>;
  readonly providerTransportCapability: () => ProviderTransportCapability;
  readonly close: () => Promise<void>;
}

/**
 * Boots (or attaches to) a real OpenCode v2 HTTP server inside the Effect `Scope` and bridges its
 * `/api/event` SSE stream onto Yuri's `CanonicalEventBus`.
 */
export function bootManagedOpenCodeServer(
  options: ManagedOpenCodeOptions,
): Effect.Effect<ManagedOpenCodeServer, Error, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () => startManagedOpenCodeServer(options),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (server) => Effect.promise(() => server.close()),
  );
}

async function startManagedOpenCodeServer(options: ManagedOpenCodeOptions): Promise<ManagedOpenCodeServer> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const explicitUrl = options.privateEnv ? undefined : options.upstreamUrl?.trim() || process.env.YURI_OPENCODE_URL?.trim();

  let baseUrl: string;
  let authHeader: string | null = null;
  let version = '2.x';
  let child: ChildProcess | null = null;
  let childExited = false;
  let childExitSummary = '';
  let providerBridge: IsolatedProviderLoopbackBridge | undefined;

  if (explicitUrl) {
    baseUrl = explicitUrl.replace(/\/+$/, '');
    const explicitPassword = options.upstreamPassword ?? process.env.YURI_OPENCODE_PASSWORD?.trim();
    if (explicitPassword) authHeader = buildBasicAuthHeader(explicitPassword);
  } else {
    const discovered = options.binaryPath
      ? { path: options.binaryPath, version: '2.x' }
      : await discoverOpenCodeBinary();
    if (!discovered) {
      throw new Error(
        'OpenCode v2 binary not found. Install @opencode/cli (>= 2.0.0) or set YURI_OPENCODE_BINARY / YURI_OPENCODE_URL.',
      );
    }
    version = discovered.version;
    const port = await allocateLoopbackPort();
    const password = crypto.randomBytes(24).toString('base64url');
    baseUrl = `http://127.0.0.1:${port}`;
    authHeader = buildBasicAuthHeader(password);

    const cwd = fs.existsSync(options.directory) ? options.directory : os.homedir();
    if (options.providerTransport) providerBridge = await startIsolatedProviderLoopbackBridge(options.providerTransport);
    const childEnv: NodeJS.ProcessEnv = {
      ...(options.privateEnv ?? process.env),
      OPENCODE_SERVER_PASSWORD: password,
      ...(options.disableOpenCodeNativeAutomations ? { OPENCODE_DISABLE_AUTOMATIONS: '1' } : {}),
      ...(providerBridge
        ? {
            YURI_PROVIDER_BRIDGE_URL: providerBridge.url,
            YURI_PROVIDER_BRIDGE_TOKEN: providerBridge.token,
          }
        : {}),
    };

    const stderrChunks: string[] = [];
    child = spawn(discovered.path, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout?.resume();
    child.once('error', () => { childExited = true; });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrChunks.length < 20) stderrChunks.push(chunk.toString('utf8'));
    });
    child.once('exit', (code, signal) => {
      childExited = true;
      const tail = stderrChunks.join('').trim().slice(-400);
      childExitSummary = `code=${code ?? 'null'} signal=${signal ?? 'null'}${tail ? ` stderr=${tail}` : ''}`;
    });
  }

  const waitForReady = async (): Promise<void> => {
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    const headers: Record<string, string> = authHeader ? { authorization: authHeader } : {};
    while (Date.now() < deadline) {
      if (childExited) {
        throw new Error(`Managed OpenCode server exited during startup (${childExitSummary})`);
      }
      try {
        const probe = await fetchImpl(`${baseUrl}/api/session/active`, {
          headers,
          signal: AbortSignal.timeout(2_000),
        });
        if (probe.ok) return;
      } catch {
        // Still booting
      }
      await sleep(HEALTH_POLL_INTERVAL_MS);
    }
    throw new Error(`Managed OpenCode server did not become ready within ${STARTUP_TIMEOUT_MS}ms at ${baseUrl}`);
  };

  try {
    await waitForReady();
  } catch (err) {
    if (providerBridge) await providerBridge.close().catch(() => {});
    if (child && !childExited) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    throw err;
  }

  let closed = false;
  let sseController: AbortController | null = null;
  const activeSessions = new Set<string>();
  const sessionDirCache = new Map<string, string>();

  const rememberSessionDir = (sessionId: string | undefined, directory: string | undefined) => {
    if (!sessionId || !directory) return;
    if (sessionDirCache.size >= SESSION_DIR_CACHE_LIMIT && !sessionDirCache.has(sessionId)) {
      const oldest = sessionDirCache.keys().next().value;
      if (oldest) sessionDirCache.delete(oldest);
    }
    sessionDirCache.set(sessionId, directory);
  };

  const handleSsePayload = async (rawData: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    const rawType = str(parsed.type);
    if (!rawType || rawType === 'server.connected') return;

    const type = baseEventType(rawType);
    const data = isRecord(parsed.data)
      ? parsed.data
      : isRecord(parsed.properties)
        ? parsed.properties
        : {};
    const sessionId = extractSessionId(data);
    const explicitDir = extractDirectory(parsed, data, type);
    if (sessionId && explicitDir) rememberSessionDir(sessionId, explicitDir);
    const directory = explicitDir ?? (sessionId ? sessionDirCache.get(sessionId) : undefined);

    if (sessionId) {
      if (type === 'session.execution.started' || type === 'turn.started') activeSessions.add(sessionId);
      else if (
        type === 'session.execution.succeeded' ||
        type === 'session.execution.failed' ||
        type === 'session.execution.interrupted' ||
        type === 'turn.completed' || type === 'turn.failed' || type === 'turn.interrupted' ||
        type === 'session.idle'
      ) {
        activeSessions.delete(sessionId);
      }
    }

    await Effect.runPromise(
      options.bus.publish({
        type,
        ...(PRESERVE_UPSTREAM_EVENT_ID_TYPES.has(type) && str(parsed.id) ? { id: str(parsed.id) } : {}),
        instanceId: options.instanceId,
        ...(directory ? { directory } : {}),
        ...(sessionId ? { sessionId } : {}),
        properties: data,
        persist: !HIGH_FREQ_DELTA_TYPES.has(type),
      }),
    ).catch(() => {});
  };

  const runEventBridge = async () => {
    let backoffMs = SSE_RECONNECT_INITIAL_MS;
    while (!closed) {
      const ac = new AbortController();
      sseController = ac;
      try {
        const headers: Record<string, string> = { accept: 'text/event-stream' };
        if (authHeader) headers.authorization = authHeader;
        const response = await fetchImpl(`${baseUrl}/api/event`, { headers, signal: ac.signal });
        if (!response.ok || !response.body) {
          throw new Error(`OpenCode event stream failed (${response.status})`);
        }
        backoffMs = SSE_RECONNECT_INITIAL_MS;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!closed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r/g, '');
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const data = frame
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
              .join('\n');
            if (data) await handleSsePayload(data);
          }
        }
      } catch {
        // Reconnect below unless closed
      } finally {
        if (sseController === ac) sseController = null;
      }
      if (closed) break;
      await sleep(backoffMs);
      backoffMs = Math.min(SSE_RECONNECT_MAX_MS, backoffMs * 2);
    }
  };

  void runEventBridge();

  const proxyFetch = async (request: Request): Promise<Response> => {
    const incoming = new URL(request.url);
    const target = new URL(`${baseUrl}${incoming.pathname}${incoming.search}`);
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
    const headers = forwardHeaders(request.headers, authHeader);
    if (hasBody) headers.delete('content-length');

    const upstream = await fetchImpl(target, {
      method: request.method,
      headers,
      signal: request.signal,
      redirect: 'manual',
      ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
    } as RequestInit);

    const outHeaders = stripHopByHopHeaders(upstream.headers);
    outHeaders.delete('set-cookie');
    outHeaders.delete('content-encoding');
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    sseController?.abort();
    sseController = null;
    activeSessions.clear();
    if (providerBridge) await providerBridge.close().catch(() => {});
    if (!child || childExited) return;
    const proc = child;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      proc.once('exit', done);
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, SHUTDOWN_KILL_GRACE_MS);
      killTimer.unref?.();
      try {
        proc.kill('SIGTERM');
      } catch {
        done();
      }
    });
  };

  return {
    version,
    baseUrl,
    ...(providerBridge
      ? {
          providerBridge: {
            url: providerBridge.url,
            token: providerBridge.token,
            providerBaseUrl: providerBridge.providerBaseUrl,
          },
        }
      : {}),
    providerTransportCapability: (): ProviderTransportCapability =>
      providerBridge
        ? { supported: true, mode: 'isolated-loopback', isolated: true }
        : {
            supported: false,
            mode: 'unsupported',
            isolated: true,
            reason: 'provider_transport_unconfigured',
          },
    fetch: proxyFetch,
    activeTurns: () => activeSessions.size,
    drain: async () => {},
    close,
  };
}
