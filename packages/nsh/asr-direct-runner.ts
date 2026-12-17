import { isPluginSttProvider } from '../ui/src/lib/voice/speechSettings';
import type { RuntimeScope } from './runtime-scope';
import type { VoiceTestAsrSession } from './settings-voice-test-core';

export type DirectAsrAudioFormat = 'opus-20ms' | 'pcm16-16k';

export type DirectAsrCapabilities = {
  audioFormats: readonly DirectAsrAudioFormat[];
  driverRuntime: 'native';
  maximumSeconds: number;
};

type CachedDirectTicket = {
  providerId: string;
  driverHash: string;
  audioFormat: DirectAsrAudioFormat;
  expiresAt: number;
  allowedOrigins: readonly string[];
  ticket: Record<string, unknown>;
};

export type DirectAsrBridgeCall = (name: string, input: Record<string, unknown>) => Promise<unknown>;
export type DirectAsrBridgeOn = (name: string, callback: (value: unknown) => void) => () => void;

const MAX_CACHED_DRIVERS = 16;
const MAX_CACHED_TICKETS = 16;
const MAX_DRIVER_CODE_BYTES = 256 * 1024;
const TICKET_REFRESH_MARGIN_MS = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAudioFormat(value: unknown): value is DirectAsrAudioFormat {
  return value === 'opus-20ms' || value === 'pcm16-16k';
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      i += 1;
      bytes += 4;
    } else bytes += 3;
  }
  return bytes;
}

function isForbiddenHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
    return true;
  }
  if (host.startsWith('::ffff:')) return isForbiddenHost(host.slice(7));
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function parseWssOrigin(raw: string): string | null {
  const match = /^wss:\/\/([^/?#\s@]+)(?:[/?#]|$)/i.exec(raw.trim());
  if (!match) return null;
  const authority = match[1];
  let host = authority;
  let port = '';
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end < 0) return null;
    host = authority.slice(0, end + 1).toLowerCase();
    const rest = authority.slice(end + 1);
    if (rest) {
      if (!/^:\d+$/.test(rest)) return null;
      port = rest === ':443' ? '' : rest;
    }
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon >= 0) {
      host = authority.slice(0, colon).toLowerCase();
      const portStr = authority.slice(colon + 1);
      if (!/^\d+$/.test(portStr)) return null;
      port = portStr === '443' ? '' : `:${portStr}`;
    } else {
      host = authority.toLowerCase();
    }
  }
  if (isForbiddenHost(host)) return null;
  return `wss://${host}${port}`;
}

function extractErrorReason(status: number, body: unknown): string {
  if (isRecord(body)) {
    const code = typeof body.code === 'string' && body.code.trim() ? body.code.trim() : '';
    const msg =
      (typeof body.error === 'string' && body.error.trim()) ||
      (typeof body.message === 'string' && body.message.trim()) ||
      '';
    if (code && msg && msg !== code) return `${code}: ${msg}`;
    if (code) return code;
    if (msg) return msg;
  }
  return `http_${status}`;
}

// ============================================================================
// Persistent Memory Caches (Native-Compiled Driver Registry & Ticket Cache)
// ============================================================================

const nativeLoadedDrivers = new Map<string, DirectAsrAudioFormat>();
const inFlightNativeDrivers = new Map<string, Promise<void>>();
const ticketCache = new Map<string, CachedDirectTicket>();
const inFlightTickets = new Map<string, Promise<CachedDirectTicket>>();

let cachedCapabilities: DirectAsrCapabilities | null = null;
let capabilityProbe: Promise<DirectAsrCapabilities | null> | null = null;
let directSequence = 0;

// Instrumentation counters for tests
let compileCount = 0;
let driverFetchCount = 0;
let ticketFetchCount = 0;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function ticketCacheKey(scope: RuntimeScope, providerId: string): string {
  return `${scope.hostID}|${scope.lease}|${providerId}`;
}

async function probeDirectCapabilities(call: DirectAsrBridgeCall): Promise<DirectAsrCapabilities | null> {
  if (cachedCapabilities) return cachedCapabilities;
  if (!capabilityProbe) {
    capabilityProbe = call('asrDirect.capabilities', {})
      .then((raw) => {
        if (!isRecord(raw)) return null;
        const formatsRaw = raw.audioFormats;
        const formats = Array.isArray(formatsRaw) ? formatsRaw.filter(isAudioFormat) : [];
        if (formats.length === 0 || raw.driverRuntime !== 'native') return null;
        const maxSec =
          typeof raw.maximumSeconds === 'number' && Number.isFinite(raw.maximumSeconds) && raw.maximumSeconds > 0
            ? Math.min(300, Math.floor(raw.maximumSeconds))
            : 60;
        const parsed: DirectAsrCapabilities = {
          audioFormats: formats,
          driverRuntime: 'native',
          maximumSeconds: maxSec,
        };
        cachedCapabilities = parsed;
        return parsed;
      })
      .catch(() => null)
      .finally(() => {
        capabilityProbe = null;
      });
  }
  return capabilityProbe;
}

/**
 * Returns true if the current native host advertises the `asrDirect` native driver runtime
 * (iOS / Android / macOS / Windows). All NSH clients share this isomorphic direct path for
 * `plugin:*` providers so audio never traverses SSH or Relay tunnels.
 */
export async function hasDirectAsrRuntime(call: DirectAsrBridgeCall): Promise<boolean> {
  return (await probeDirectCapabilities(call)) !== null;
}

async function runtimeJsonRequest(
  call: DirectAsrBridgeCall,
  expectedHost: RuntimeScope,
  path: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  const payload: Record<string, unknown> = {
    path,
    method,
    expectedHost,
    ...(body === undefined ? {} : { body }),
  };
  const raw = await call('runtime.request', payload);
  if (!isRecord(raw)) return { status: 0, body: null };
  const status = typeof raw.status === 'number' ? raw.status : 0;
  let parsed: unknown = null;
  if (typeof raw.body === 'string' && raw.body.trim()) {
    try {
      parsed = JSON.parse(raw.body);
    } catch {
      parsed = null;
    }
  } else if (raw.body !== undefined) {
    parsed = raw.body;
  }
  return { status, body: parsed };
}

function parseDirectTicketResponse(providerId: string, body: unknown): CachedDirectTicket | null {
  if (!isRecord(body)) return null;
  if (body.transport !== 'plugin-direct') return null;
  if (typeof body.providerId !== 'string' || body.providerId !== providerId) return null;
  if (typeof body.driverHash !== 'string' || !body.driverHash.trim()) return null;
  if (!isAudioFormat(body.audioFormat)) return null;
  if (typeof body.expiresAt !== 'number' || !Number.isFinite(body.expiresAt)) return null;
  if (!Array.isArray(body.allowedOrigins) || body.allowedOrigins.length === 0) return null;
  const origins = body.allowedOrigins
    .map((o) => (typeof o === 'string' ? parseWssOrigin(o) : null))
    .filter((o): o is string => o !== null);
  if (origins.length === 0) return null;
  if (!isRecord(body.ticket)) return null;
  return {
    providerId,
    driverHash: body.driverHash.trim(),
    audioFormat: body.audioFormat,
    expiresAt: body.expiresAt,
    allowedOrigins: [...new Set(origins)],
    ticket: body.ticket,
  };
}

async function fetchDirectTicket(
  call: DirectAsrBridgeCall,
  expectedHost: RuntimeScope,
  providerId: string,
  forceRefresh: boolean,
): Promise<CachedDirectTicket> {
  const key = ticketCacheKey(expectedHost, providerId);
  if (!forceRefresh) {
    const existing = ticketCache.get(key);
    if (existing && existing.expiresAt - Date.now() > TICKET_REFRESH_MARGIN_MS) {
      return existing;
    }
    const inflight = inFlightTickets.get(key);
    if (inflight) return inflight;
  } else {
    ticketCache.delete(key);
  }

  const work = (async (): Promise<CachedDirectTicket> => {
    ticketFetchCount += 1;
    const res = await runtimeJsonRequest(call, expectedHost, '/api/voice/session', 'POST', {
      kind: 'asr',
      provider: providerId,
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`asr_direct_ticket_failed:${extractErrorReason(res.status, res.body)}`);
    }
    const parsed = parseDirectTicketResponse(providerId, res.body);
    if (!parsed) {
      throw new Error('asr_direct_ticket_invalid');
    }
    setBounded(ticketCache, key, parsed, MAX_CACHED_TICKETS);
    return parsed;
  })();

  if (!forceRefresh) {
    inFlightTickets.set(key, work);
    void work
      .finally(() => {
        if (inFlightTickets.get(key) === work) inFlightTickets.delete(key);
      })
      .catch(() => {});
  }
  return work;
}

async function ensureNativeDriverLoaded(
  call: DirectAsrBridgeCall,
  expectedHost: RuntimeScope,
  providerId: string,
  expectedHash: string,
  expectedAudioFormat: DirectAsrAudioFormat,
): Promise<void> {
  if (nativeLoadedDrivers.get(expectedHash) === expectedAudioFormat) return;

  const inflight = inFlightNativeDrivers.get(expectedHash);
  if (inflight) return inflight;

  const work = (async (): Promise<void> => {
    driverFetchCount += 1;
    const res = await runtimeJsonRequest(
      call,
      expectedHost,
      `/api/voice/asr-plugins/${encodeURIComponent(providerId)}/driver`,
      'GET',
    );
    if (res.status < 200 || res.status >= 300 || !isRecord(res.body)) {
      throw new Error(`asr_direct_driver_fetch_failed:${extractErrorReason(res.status, res.body)}`);
    }
    const code = res.body.code;
    const hash = res.body.hash;
    const format = res.body.audioFormat;
    if (typeof code !== 'string' || !code.trim() || utf8ByteLength(code) > MAX_DRIVER_CODE_BYTES) {
      throw new Error('asr_direct_driver_invalid_code');
    }
    if (typeof hash !== 'string' || hash !== expectedHash) {
      throw new Error('asr_direct_driver_hash_mismatch');
    }
    if (!isAudioFormat(format) || format !== expectedAudioFormat) {
      throw new Error('asr_direct_driver_format_mismatch');
    }

    let loadRes: unknown;
    try {
      loadRes = await call('asrDirect.driverLoad', { hash, code });
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : String(err);
      throw new Error(`asr_direct_driver_load_failed:${msg}`);
    }
    if (isRecord(loadRes) && loadRes.compiled !== false) {
      compileCount += 1;
    }
    setBounded(nativeLoadedDrivers, expectedHash, expectedAudioFormat, MAX_CACHED_DRIVERS);
  })();

  inFlightNativeDrivers.set(expectedHash, work);
  void work
    .finally(() => {
      if (inFlightNativeDrivers.get(expectedHash) === work) inFlightNativeDrivers.delete(expectedHash);
    })
    .catch(() => {});
  return work;
}

export function invalidateDirectAsrTickets(): void {
  ticketCache.clear();
}

export function resetDirectAsrCachesForTest(): void {
  nativeLoadedDrivers.clear();
  inFlightNativeDrivers.clear();
  ticketCache.clear();
  inFlightTickets.clear();
  cachedCapabilities = null;
  capabilityProbe = null;
  compileCount = 0;
  driverFetchCount = 0;
  ticketFetchCount = 0;
}

export function getDirectAsrStatsForTest() {
  return {
    compileCount,
    driverFetchCount,
    ticketFetchCount,
    compiledDriverCount: nativeLoadedDrivers.size,
    cachedTicketCount: ticketCache.size,
  };
}

/**
 * Silent background prewarm: fetches the ticket and compiles the client driver
 * ONCE per driverHash inside the native runtime (iOS JavaScriptCore / Android WebView V8)
 * while the user is idle on Chat/NewSession, so pressing the mic starts with
 * 0ms Host RTT and 0ms JS compilation.
 */
export async function prewarmDirectAsr(input: {
  expectedHost: RuntimeScope | null | undefined;
  provider: string | null | undefined;
  call: DirectAsrBridgeCall;
}): Promise<void> {
  const { expectedHost, provider, call } = input;
  if (!expectedHost || !provider || !isPluginSttProvider(provider)) return;
  try {
    const caps = await probeDirectCapabilities(call);
    if (!caps) return;
    const ticket = await fetchDirectTicket(call, expectedHost, provider, false);
    if (!caps.audioFormats.includes(ticket.audioFormat)) return;
    await ensureNativeDriverLoaded(call, expectedHost, provider, ticket.driverHash, ticket.audioFormat);
  } catch {
    // Prewarm is best-effort; explicit errors surface when the user actually starts dictation.
  }
}

// ============================================================================
// Live Direct ASR Session Runner (Native Driver Runtime Only)
// ============================================================================

export type StartDirectAsrInput = {
  owner: string;
  revision: number;
  provider: VoiceTestAsrSession['provider'];
  expectedHost: RuntimeScope;
  call: DirectAsrBridgeCall;
  on: DirectAsrBridgeOn;
  current: () => boolean;
  partial: (text: string) => void;
  level?: (value: number) => void;
  captureReady?: () => void;
  invalidated?: () => void;
};

/**
 * Starts a direct client-to-upstream plugin ASR session strictly through the
 * native driver runtime (`asrDirect.*`). Never returns `null` or silently falls
 * back to the legacy Host/Relay WebSocket path.
 */
export async function startDirectAsrSession(
  input: StartDirectAsrInput,
): Promise<VoiceTestAsrSession> {
  const { provider, expectedHost, call, on, current } = input;
  if (!isPluginSttProvider(provider)) {
    throw new Error('asr_direct_not_plugin_provider');
  }

  const caps = await probeDirectCapabilities(call);
  if (!caps) {
    throw new Error('asr_direct_native_runtime_unavailable');
  }
  if (!current()) throw new Error('voice-recognition-stale-start');

  let activeTicket = await fetchDirectTicket(call, expectedHost, provider, false);
  if (!current()) throw new Error('voice-recognition-stale-start');
  if (!caps.audioFormats.includes(activeTicket.audioFormat)) {
    throw new Error(`asr_direct_unsupported_audio_format:${activeTicket.audioFormat}`);
  }

  await ensureNativeDriverLoaded(call, expectedHost, provider, activeTicket.driverHash, activeTicket.audioFormat);
  if (!current()) throw new Error('voice-recognition-stale-start');

  const sessionId = `asr-sess-${++directSequence}`;
  let cancelled = false;
  let invalidated = false;
  let retriedTicket = false;
  let recoveryPromise: Promise<void> | null = null;
  let finishPromise: Promise<{ text: string }> | null = null;
  let terminalError: Error | null = null;
  let lastPartial = '';

  const unsubscribers: Array<() => void> = [];
  const cleanupListeners = () => {
    while (unsubscribers.length > 0) {
      try {
        unsubscribers.pop()?.();
      } catch {
        // ignore
      }
    }
  };

  unsubscribers.push(
    on('asrDirect.partial', (raw) => {
      if (!isRecord(raw) || raw.sessionId !== sessionId) return;
      if (cancelled || invalidated || !current()) return;
      if (typeof raw.text === 'string' && raw.text.length <= 65536) {
        lastPartial = raw.text;
        input.partial(raw.text);
      }
    }),
    on('asrDirect.level', (raw) => {
      if (!isRecord(raw) || raw.sessionId !== sessionId) return;
      if (cancelled || invalidated || !current()) return;
      if (typeof raw.level === 'number' && raw.level >= 0 && raw.level <= 1) {
        input.level?.(raw.level);
      }
    }),
    on('asrDirect.captureReady', (raw) => {
      if (!isRecord(raw) || raw.sessionId !== sessionId) return;
      if (cancelled || invalidated || !current()) return;
      input.captureReady?.();
    }),
    on('asrDirect.error', (raw) => {
      if (!isRecord(raw) || raw.sessionId !== sessionId) return;
      if (cancelled || invalidated) return;
      const msg = typeof raw.message === 'string' && raw.message.trim() ? raw.message : 'asr_direct_error';
      if (raw.ticketExpired === true && !retriedTicket && !recoveryPromise) {
        retriedTicket = true;
        recoveryPromise = (async () => {
          try {
            const refreshed = await fetchDirectTicket(call, expectedHost, provider, true);
            if (cancelled || invalidated || !current()) {
              terminalError = new Error(msg);
              return;
            }
            if (!caps.audioFormats.includes(refreshed.audioFormat)) {
              terminalError = new Error(`asr_direct_unsupported_audio_format:${refreshed.audioFormat}`);
              return;
            }
            await ensureNativeDriverLoaded(
              call,
              expectedHost,
              provider,
              refreshed.driverHash,
              refreshed.audioFormat,
            );
            if (cancelled || invalidated || !current()) {
              terminalError = new Error(msg);
              return;
            }
            activeTicket = refreshed;
            await call('asrDirect.sessionReplay', {
              sessionId,
              hash: refreshed.driverHash,
              ticket: refreshed.ticket,
              allowedOrigins: [...refreshed.allowedOrigins],
            });
          } catch (retryErr) {
            terminalError = retryErr instanceof Error ? retryErr : new Error(String(retryErr));
          } finally {
            recoveryPromise = null;
          }
        })();
        return;
      }
      terminalError = new Error(msg);
    }),
    on('asrDirect.invalidated', (raw) => {
      if (isRecord(raw) && typeof raw.sessionId === 'string' && raw.sessionId !== sessionId) return;
      if (cancelled || invalidated) return;
      invalidated = true;
      cleanupListeners();
      input.invalidated?.();
    }),
  );

  try {
    await call('asrDirect.sessionStart', {
      sessionId,
      hash: activeTicket.driverHash,
      format: activeTicket.audioFormat,
      maximumSeconds: caps.maximumSeconds,
      ticket: activeTicket.ticket,
      allowedOrigins: [...activeTicket.allowedOrigins],
    });
    if (cancelled || invalidated || !current()) {
      throw new Error('voice-recognition-stale-start');
    }
  } catch (err) {
    cancelled = true;
    cleanupListeners();
    await call('asrDirect.sessionCancel', { sessionId }).catch(() => {});
    throw err;
  }

  return {
    provider,
    async cancel() {
      if (cancelled) return;
      cancelled = true;
      cleanupListeners();
      await call('asrDirect.sessionCancel', { sessionId }).catch(() => {});
    },
    finish() {
      if (finishPromise) return finishPromise;
      finishPromise = (async () => {
        if (cancelled || invalidated || !current()) throw new Error('voice-recognition-stale-session');
        if (recoveryPromise) {
          await recoveryPromise;
        }
        if (cancelled || invalidated || !current()) throw new Error('voice-recognition-stale-result');
        if (terminalError) {
          cleanupListeners();
          await call('asrDirect.sessionCancel', { sessionId }).catch(() => {});
          throw terminalError;
        }
        try {
          try {
            const res = await call('asrDirect.sessionFinish', { sessionId });
            if (cancelled || invalidated || !current()) throw new Error('voice-recognition-stale-result');
            const text = isRecord(res) && typeof res.text === 'string' ? res.text : '';
            return { text: text || lastPartial };
          } catch (finishErr) {
            const msg = finishErr instanceof Error ? finishErr.message : String(finishErr);
            if (msg.includes('asr_direct_ticket_expired') && !retriedTicket && !cancelled && !invalidated && current()) {
              retriedTicket = true;
              const refreshed = await fetchDirectTicket(call, expectedHost, provider, true);
              if (cancelled || invalidated || !current()) throw finishErr;
              if (!caps.audioFormats.includes(refreshed.audioFormat)) {
                throw new Error(`asr_direct_unsupported_audio_format:${refreshed.audioFormat}`);
              }
              await ensureNativeDriverLoaded(
                call,
                expectedHost,
                provider,
                refreshed.driverHash,
                refreshed.audioFormat,
              );
              if (cancelled || invalidated || !current()) throw finishErr;
              activeTicket = refreshed;
              await call('asrDirect.sessionReplay', {
                sessionId,
                hash: refreshed.driverHash,
                ticket: refreshed.ticket,
                allowedOrigins: [...refreshed.allowedOrigins],
              });
              const res2 = await call('asrDirect.sessionFinish', { sessionId });
              if (cancelled || invalidated || !current()) throw new Error('voice-recognition-stale-result');
              const text2 = isRecord(res2) && typeof res2.text === 'string' ? res2.text : '';
              return { text: text2 || lastPartial };
            }
            throw finishErr;
          }
        } finally {
          cleanupListeners();
        }
      })();
      return finishPromise;
    },
  };
}
