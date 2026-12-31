import { randomUUID } from 'node:crypto';
import { isRecord } from '../../../core/values.ts';
import type { Caller, Context, Offer } from '../contracts.ts';
import {
  adaptSwarmConfig,
  adaptSwarmUsage,
  isSwarmConfigProviderLike,
  isSwarmUsageLedgerLike,
} from './adapters.ts';
import {
  healthCacheKey,
  opaqueProviderServiceId,
  resolveProviderTargetUrl,
  runLocalProviderProbe,
} from './health.ts';
import { ProviderTrafficStore } from './traffic.ts';
import {
  ProviderDispatchError,
  type LocalHealthObservation,
  type ProviderBinding,
  type ProviderCallOutcome,
  type ProviderCapabilityGap,
  type ProviderConfigSource,
  type ProviderExcludedCandidate,
  type ProviderExclusionReason,
  type ProviderFetchInit,
  type ProviderOpenRequest,
  type ProviderOpenResult,
  type ProviderOptions,
  type ProviderReceipt,
  type ProviderReceiptStage,
  type ProviderService,
  type ProviderStatusView,
  type ProviderTrafficQuery,
  type ProviderTrafficRecord,
  type RemoteCandidateView,
} from './types.ts';

const SERVICE_NAME = 'provider';
const PROTOCOL_VERSION = 'yuri.provider/1';

const HDR_STAGE = 'x-yuri-provider-stage';
const HDR_REASON = 'x-yuri-provider-reason';
const HDR_EXIT_INSTANCE = 'x-yuri-provider-exit-instance';
const HDR_REQUEST_ID = 'x-yuri-provider-request-id';
const HDR_ATTEMPT_ID = 'x-yuri-provider-attempt-id';
const HDR_CALL_ID = 'x-yuri-provider-call-id';
const HDR_BINDING_REV = 'x-yuri-provider-binding-revision';
const HDR_CRED_VER = 'x-yuri-provider-credential-version';
const HDR_PROJECT_ID = 'x-yuri-provider-project-id';
const HDR_HOP = 'x-yuri-provider-hop';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

const PROVIDER_REQUEST_ID_HEADERS = [
  'x-request-id',
  'request-id',
  'openai-request-id',
  'anthropic-request-id',
  'x-amzn-requestid',
];

interface AdvertisedProviderEntry {
  readonly serviceId: string;
  readonly bindingRevision: string;
  readonly credentialVersion: string;
  readonly health: 'healthy' | 'degraded';
  readonly observedAt: number;
  readonly expiresAt: number;
}

interface ParsedRemoteOffer {
  readonly offer: Offer;
  readonly entry: AdvertisedProviderEntry;
  readonly transport: 'direct' | 'relay' | 'unknown';
}

function stripForwardHeaders(input: Headers, stripAuth: boolean): Headers {
  const out = new Headers(input);
  const connectionListed = (out.get('connection') ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  for (const name of [...out.keys()]) {
    const lower = name.toLowerCase();
    if (
      HOP_BY_HOP.has(lower) ||
      connectionListed.includes(lower) ||
      lower.startsWith('x-yuri-provider-') ||
      (stripAuth && (lower === 'authorization' || lower === 'x-api-key' || lower === 'api-key'))
    ) {
      out.delete(name);
    }
  }
  return out;
}

function extractProviderRequestId(headers: Headers): string | undefined {
  for (const name of PROVIDER_REQUEST_ID_HEADERS) {
    const val = headers.get(name)?.trim();
    if (val) return val;
  }
  return undefined;
}

function parseOfferEntries(offer: Offer): readonly AdvertisedProviderEntry[] {
  const meta = offer.metadata;
  if (!isRecord(meta)) return [];
  const rawList = Array.isArray(meta.entries)
    ? meta.entries
    : typeof meta.serviceId === 'string'
      ? [meta]
      : [];
  const entries: AdvertisedProviderEntry[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const serviceId = typeof item.serviceId === 'string' ? item.serviceId : '';
    const bindingRevision = typeof item.bindingRevision === 'string' ? item.bindingRevision : '';
    const credentialVersion = typeof item.credentialVersion === 'string' ? item.credentialVersion : '';
    const health = item.health === 'healthy' || item.health === 'degraded' ? item.health : null;
    const observedAt = typeof item.observedAt === 'number' ? item.observedAt : 0;
    const expiresAt = typeof item.expiresAt === 'number' ? item.expiresAt : offer.expiresAt;
    if (!serviceId || !bindingRevision || !credentialVersion || !health) continue;
    entries.push({ serviceId, bindingRevision, credentialVersion, health, observedAt, expiresAt });
  }
  return entries;
}

function offerTransportKind(offer: Offer): 'direct' | 'relay' | 'unknown' {
  const raw = offer.metadata?.transport ?? offer.metadata?.pathKind ?? offer.metadata?.routeKind;
  if (raw === 'direct' || raw === 'relay') return raw;
  return 'unknown';
}

function isPreDispatchConnectError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    code?: unknown;
    cause?: { code?: unknown };
    transportFailedBeforeDispatch?: unknown;
    beforeDispatch?: unknown;
    message?: unknown;
  };
  if (err.transportFailedBeforeDispatch === true || err.beforeDispatch === true) return true;
  const code = String(err.code ?? err.cause?.code ?? '');
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'TRANSPORT_FAILED_BEFORE_DISPATCH' ||
    code === 'transportFailedBeforeDispatch' ||
    code === 'ConnectionRefused'
  ) {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message : '';
  return /ECONNREFUSED|Unable to connect|ConnectionRefused|ENOTFOUND|EHOSTUNREACH/i.test(msg);
}

function isReplayableBody(body: BodyInit | null | undefined): boolean {
  if (body == null) return true;
  return !(body instanceof ReadableStream);
}

function bodyByteLength(body: BodyInit | null | undefined): number {
  if (body == null) return 0;
  if (typeof body === 'string') return Buffer.byteLength(body, 'utf8');
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof URLSearchParams) return Buffer.byteLength(body.toString(), 'utf8');
  if (body instanceof Blob) return body.size;
  return 0;
}

function outcomeFromHttpStatus(status: number): ProviderCallOutcome {
  if (status >= 200 && status < 300) return 'ok';
  if (status >= 300 && status < 400) return 'http_3xx';
  if (status >= 400 && status < 500) return 'http_4xx';
  return 'http_5xx';
}

function jsonNoStore(payload: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(payload, {
    status,
    headers: { 'cache-control': 'private, no-store', ...extraHeaders },
  });
}

function normalizeUrlOriginAndPath(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export function createProvider(context: Context, options: ProviderOptions = {}): ProviderService {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const probeTtlMs = options.probeTtlMs ?? 30_000;
  const probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
  const offerTtlMs = options.offerTtlMs ?? 60_000;
  const degradedBackoffThreshold = options.degradedBackoffThreshold ?? 3;
  const degradedBackoffMs = options.degradedBackoffMs ?? 15_000;
  const rateLimitDefaultBackoffMs = options.rateLimitDefaultBackoffMs ?? 30_000;
  const maxReceipts = Math.max(16, options.maxReceipts ?? 2_000);

  const staticBindings = new Map<string, ProviderBinding>(
    (options.bindings ?? []).map((b) => [b.providerId, b]),
  );
  const configSource: ProviderConfigSource = options.config
    ? isSwarmConfigProviderLike(options.config)
      ? adaptSwarmConfig(options.config)
      : options.config
    : {
        getBinding: (id) => staticBindings.get(id) ?? null,
        listBindings: () => [...staticBindings.values()],
      };
  const usageSink = options.usage
    ? isSwarmUsageLedgerLike(options.usage)
      ? adaptSwarmUsage(options.usage)
      : options.usage
    : undefined;

  let networkGeneration = options.networkGeneration ?? 'net-0';
  let closed = false;
  let unpublishOffers: (() => void) | null = null;
  let offerRevisionSeq = 0;

  // Health cache keyed by (providerId, bindingRevision, credentialVersion, networkGeneration)
  const healthCache = new Map<string, LocalHealthObservation>();
  const probeInFlight = new Map<string, Promise<LocalHealthObservation>>();

  // Deduplication & receipt ledgers
  const callerReceipts = new Map<string, ProviderReceipt>();
  const exitReceipts = new Map<string, ProviderReceipt>();

  // Active abort controllers per providerId so revocation immediately cancels active streams
  const activeStreamsByProvider = new Map<string, Set<AbortController>>();

  // Traffic panel & capability gap registry
  const trafficStore = new ProviderTrafficStore(options.maxTrafficRecords ?? 500);
  const capabilityGaps: ProviderCapabilityGap[] = [];

  const rememberReceipt = (store: Map<string, ProviderReceipt>, key: string, receipt: ProviderReceipt) => {
    store.set(key, receipt);
    if (store.size > maxReceipts) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
  };

  const trackActiveStream = (providerId: string, controller: AbortController): (() => void) => {
    let set = activeStreamsByProvider.get(providerId);
    if (!set) {
      set = new Set();
      activeStreamsByProvider.set(providerId, set);
    }
    set.add(controller);
    return () => {
      set?.delete(controller);
      if (set && set.size === 0) activeStreamsByProvider.delete(providerId);
    };
  };

  const abortProviderStreams = (providerId: string, reason: Error) => {
    const set = activeStreamsByProvider.get(providerId);
    if (!set) return;
    for (const ac of set) {
      if (!ac.signal.aborted) ac.abort(reason);
    }
    activeStreamsByProvider.delete(providerId);
  };

  const sameSpace = (caller: Caller): boolean =>
    caller.principal.issuerId === context.network.self.issuerId &&
    caller.principal.accountId === context.network.self.accountId &&
    caller.principal.networkId === context.network.self.networkId &&
    caller.principal.appId === context.network.self.appId;

  const findBindingByOpaqueId = async (serviceId: string): Promise<ProviderBinding | null> => {
    const bindings = await configSource.listBindings();
    for (const binding of bindings) {
      if (opaqueProviderServiceId(context.network.self, binding.providerId) === serviceId) {
        return binding;
      }
    }
    return null;
  };

  const getObservation = (binding: ProviderBinding): LocalHealthObservation | undefined => {
    const key = healthCacheKey(binding, networkGeneration);
    const cached = healthCache.get(key);
    if (!cached) return undefined;
    if (cached.expiresAt <= now()) return undefined;
    return cached;
  };

  const evaluateLocalHealth = async (
    binding: ProviderBinding,
    opts: { force?: boolean } = {},
  ): Promise<LocalHealthObservation> => {
    const key = healthCacheKey(binding, networkGeneration);
    if (!opts.force) {
      const existing = healthCache.get(key);
      if (existing) {
        const current = now();
        if (existing.retryAfter && existing.retryAfter > current) return existing;
        if (existing.expiresAt > current) return existing;
      }
    }

    const inFlight = probeInFlight.get(key);
    if (inFlight && !opts.force) return inFlight;

    const previous = healthCache.get(key);
    const work = runLocalProviderProbe({
      binding,
      networkGeneration,
      fetchImpl,
      now,
      probeTtlMs,
      probeTimeoutMs,
      degradedBackoffThreshold,
      degradedBackoffMs,
      rateLimitDefaultBackoffMs,
      previous,
    }).then(async (obs) => {
      healthCache.set(key, obs);
      await syncOffers();
      return obs;
    }).finally(() => {
      if (probeInFlight.get(key) === work) probeInFlight.delete(key);
    });

    probeInFlight.set(key, work);
    return work;
  };

  const filterRemoteOffers = (
    binding: ProviderBinding,
  ): {
    readonly eligible: readonly ParsedRemoteOffer[];
    readonly excluded: readonly ProviderExcludedCandidate[];
  } => {
    const expectedServiceId = opaqueProviderServiceId(context.network.self, binding.providerId);
    const current = now();
    const eligible: ParsedRemoteOffer[] = [];
    const excluded: ProviderExcludedCandidate[] = [];

    for (const offer of context.network.list(SERVICE_NAME)) {
      if (offer.instanceId === context.network.self.instanceId) {
        continue;
      }
      if (offer.expiresAt <= current) {
        excluded.push({ instanceId: offer.instanceId, reason: 'offer_expired' });
        continue;
      }
      const entries = parseOfferEntries(offer);
      const match = entries.find((e) => e.serviceId === expectedServiceId);
      if (!match) continue;

      if (match.expiresAt <= current) {
        excluded.push({ instanceId: offer.instanceId, reason: 'offer_expired' });
        continue;
      }
      if (match.bindingRevision !== binding.bindingRevision) {
        excluded.push({ instanceId: offer.instanceId, reason: 'revision_mismatch' });
        continue;
      }
      if (match.credentialVersion !== binding.credentialVersion) {
        excluded.push({ instanceId: offer.instanceId, reason: 'credential_version_mismatch' });
        continue;
      }
      eligible.push({ offer, entry: match, transport: offerTransportKind(offer) });
    }

    return { eligible, excluded };
  };

  const buildStatusView = async (
    binding: ProviderBinding,
    observation?: LocalHealthObservation,
  ): Promise<ProviderStatusView> => {
    const obs =
      observation ??
      getObservation(binding) ?? {
        level: binding.authorized === false ? ('unavailable' as const) : ('unknown' as const),
        eligible: false,
        ...(binding.authorized === false ? { reason: 'unauthorized' as const } : {}),
        observedAt: now(),
        expiresAt: now(),
        consecutive5xx: 0,
        bindingRevision: binding.bindingRevision,
        credentialVersion: binding.credentialVersion,
        networkGeneration,
      };
    const { eligible, excluded } = filterRemoteOffers(binding);
    const remoteCandidates: RemoteCandidateView[] = eligible.map(({ offer, entry, transport }) => ({
      instanceId: offer.instanceId,
      deviceId: offer.deviceId,
      health: entry.health,
      transport,
      bindingRevision: entry.bindingRevision,
      credentialVersion: entry.credentialVersion,
      expiresAt: Math.min(offer.expiresAt, entry.expiresAt),
    }));
    return {
      providerId: binding.providerId,
      bindingRevision: binding.bindingRevision,
      credentialVersion: binding.credentialVersion,
      authorized: binding.authorized !== false,
      localHealth: obs,
      remoteCandidates,
      excludedRemote: excluded,
    };
  };

  /**
   * Wraps an upstream response body in a zero-buffering passthrough ReadableStream
   * that counts received bytes, records firstByteMs, and finalizes receipt/traffic/usage
   * cleanly on end, error (stream interruption), or cancellation.
   */
  const wrapStreamingResponse = (
    upstream: Response,
    callbacks: {
      readonly startedAt: number;
      readonly onFirstByte: (ms: number) => void;
      readonly onFinish: (info: {
        readonly bytesReceived: number;
        readonly outcome: 'completed' | 'stream_interrupted' | 'cancelled';
      }) => void;
    },
  ): Response => {
    const outHeaders = stripForwardHeaders(upstream.headers, false);
    outHeaders.delete('content-encoding');

    if (!upstream.body) {
      callbacks.onFinish({ bytesReceived: 0, outcome: 'completed' });
      return new Response(null, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: outHeaders,
      });
    }

    let bytesReceived = 0;
    let firstByteRecorded = false;
    let finished = false;
    const finalize = (outcome: 'completed' | 'stream_interrupted' | 'cancelled') => {
      if (finished) return;
      finished = true;
      callbacks.onFinish({ bytesReceived, outcome });
    };

    const reader = upstream.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            finalize('completed');
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            if (!firstByteRecorded) {
              firstByteRecorded = true;
              callbacks.onFirstByte(Math.max(0, now() - callbacks.startedAt));
            }
            bytesReceived += value.byteLength;
            controller.enqueue(value);
          }
        } catch (error) {
          finalize('stream_interrupted');
          controller.error(error);
        }
      },
      async cancel(reason) {
        finalize('cancelled');
        await reader.cancel(reason).catch(() => {});
      },
    });

    return new Response(stream, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  };

  /** Target-side Tandem handler: executes local direct fetch only and terminates recursion. */
  const handleRemoteProviderRequest = async (request: Request, caller: Caller): Promise<Response> => {
    if (!sameSpace(caller)) {
      return jsonNoStore(
        { error: 'denied', reason: 'cross_space_caller' },
        403,
        { [HDR_STAGE]: 'denied', [HDR_REASON]: 'unauthorized' },
      );
    }

    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/v1/receipt') {
      const requestId = url.searchParams.get('requestId')?.trim() ?? '';
      const attemptId = url.searchParams.get('attemptId')?.trim() ?? '';
      if (!requestId || !attemptId) {
        return jsonNoStore({ error: 'validation_error' }, 400);
      }
      const key = `${caller.principal.instanceId}:${requestId}:${attemptId}`;
      const existing = exitReceipts.get(key);
      if (!existing) {
        return jsonNoStore({
          receipt: {
            requestId,
            attemptId,
            callId: requestId,
            providerId: '',
            bindingRevision: '',
            targetInstanceId: context.network.self.instanceId,
            transport: 'local',
            stage: 'not_started',
            bytesSent: 0,
            bytesReceived: 0,
            updatedAt: now(),
          } satisfies ProviderReceipt,
        });
      }
      return jsonNoStore({ receipt: existing });
    }

    // Parse `/v1/open/<serviceId><relativePath><query>`
    const prefix = '/v1/open/';
    if (!url.pathname.startsWith(prefix)) {
      return jsonNoStore({ error: 'not_found' }, 404, { [HDR_STAGE]: 'pre_dispatch' });
    }
    const rest = url.pathname.slice(prefix.length);
    const slashIdx = rest.indexOf('/');
    const serviceId = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    const relativePath = (slashIdx >= 0 ? rest.slice(slashIdx) : '') + url.search;

    const requestId = request.headers.get(HDR_REQUEST_ID)?.trim() || randomUUID();
    const attemptId = request.headers.get(HDR_ATTEMPT_ID)?.trim() || '1';
    const callId = request.headers.get(HDR_CALL_ID)?.trim() || requestId;
    const expectedRev = request.headers.get(HDR_BINDING_REV)?.trim() || '';
    const expectedCredVer = request.headers.get(HDR_CRED_VER)?.trim() || '';
    const projectId = request.headers.get(HDR_PROJECT_ID)?.trim() || undefined;
    const hop = Number(request.headers.get(HDR_HOP) ?? '1');

    // Enforce single-hop recursion termination: exit node NEVER re-routes remotely.
    if (hop > 1) {
      return jsonNoStore(
        { error: 'recursion_terminated' },
        409,
        { [HDR_STAGE]: 'pre_dispatch', [HDR_REASON]: 'pre_dispatch_failed' },
      );
    }

    const binding = await findBindingByOpaqueId(serviceId);
    if (!binding) {
      return jsonNoStore(
        { error: 'provider_not_found' },
        404,
        { [HDR_STAGE]: 'pre_dispatch', [HDR_REASON]: 'unauthorized' },
      );
    }

    if (binding.authorized === false || binding.allowRemotePublish === false) {
      return jsonNoStore(
        { error: 'denied' },
        403,
        { [HDR_STAGE]: 'denied', [HDR_REASON]: 'revoked' },
      );
    }

    if (projectId && binding.allowedProjects && !binding.allowedProjects.includes(projectId)) {
      return jsonNoStore(
        { error: 'project_denied' },
        403,
        { [HDR_STAGE]: 'denied', [HDR_REASON]: 'unauthorized' },
      );
    }

    if (options.authorizeCaller) {
      const allowed = await options.authorizeCaller(caller, binding, projectId);
      if (!allowed) {
        return jsonNoStore(
          { error: 'caller_denied' },
          403,
          { [HDR_STAGE]: 'denied', [HDR_REASON]: 'unauthorized' },
        );
      }
    }

    if (expectedRev && expectedRev !== binding.bindingRevision) {
      return jsonNoStore(
        { error: 'revision_mismatch' },
        409,
        { [HDR_STAGE]: 'pre_dispatch', [HDR_REASON]: 'revision_mismatch' },
      );
    }
    if (expectedCredVer && expectedCredVer !== binding.credentialVersion) {
      return jsonNoStore(
        { error: 'credential_version_mismatch' },
        409,
        { [HDR_STAGE]: 'pre_dispatch', [HDR_REASON]: 'credential_version_mismatch' },
      );
    }

    const exitReceiptKey = `${caller.principal.instanceId}:${requestId}:${attemptId}`;
    const existingReceipt = exitReceipts.get(exitReceiptKey);
    if (existingReceipt && existingReceipt.stage !== 'pre_dispatch_failed' && existingReceipt.stage !== 'not_started') {
      return jsonNoStore(
        { error: 'duplicate_attempt', receipt: existingReceipt },
        409,
        { [HDR_STAGE]: 'duplicate', [HDR_EXIT_INSTANCE]: context.network.self.instanceId },
      );
    }

    // Target resolves authoritative URL & credentials strictly from local YQ binding.
    const targetUrl = resolveProviderTargetUrl(binding.baseURL, relativePath);
    if (!targetUrl) {
      return jsonNoStore(
        { error: 'invalid_path' },
        400,
        { [HDR_STAGE]: 'pre_dispatch', [HDR_REASON]: 'pre_dispatch_failed' },
      );
    }

    const headers = stripForwardHeaders(request.headers, true);
    const auth = await binding.resolveAuth?.(caller.signal);
    if (auth?.secret) {
      const headerName = auth.header?.trim() || 'authorization';
      const prefixStr = auth.prefix ?? 'Bearer ';
      headers.set(headerName, `${prefixStr}${auth.secret}`);
    }

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
    let bodyBytes: Uint8Array | undefined;
    if (hasBody) {
      bodyBytes = new Uint8Array(await request.arrayBuffer());
    }
    const bytesSent = bodyBytes?.byteLength ?? 0;

    const streamAbort = new AbortController();
    const untrack = trackActiveStream(binding.providerId, streamAbort);
    const signal = AbortSignal.any([caller.signal, streamAbort.signal]);
    const startedAt = now();

    let upstream: Response;
    try {
      // No fixed generation deadline (`timeout: false` disables Bun idle timeout during thinking).
      upstream = await fetchImpl(targetUrl, {
        method: request.method,
        headers,
        ...(bodyBytes ? { body: bodyBytes } : {}),
        redirect: 'manual',
        signal,
        timeout: false,
      } as RequestInit);
    } catch (error) {
      untrack();
      if (caller.signal.aborted || streamAbort.signal.aborted) {
        const stage: ProviderReceiptStage = streamAbort.signal.aborted && !caller.signal.aborted ? 'denied' : 'cancelled';
        const receipt: ProviderReceipt = {
          requestId,
          attemptId,
          callId,
          providerId: binding.providerId,
          bindingRevision: binding.bindingRevision,
          targetInstanceId: context.network.self.instanceId,
          transport: 'local',
          stage,
          bytesSent,
          bytesReceived: 0,
          updatedAt: now(),
        };
        rememberReceipt(exitReceipts, exitReceiptKey, receipt);
        void usageSink?.onExitTransfer?.({
          requestId,
          attemptId,
          callerInstanceId: caller.principal.instanceId,
          exitInstanceId: context.network.self.instanceId,
          bytesSent,
          bytesReceived: 0,
          stage: stage === 'denied' ? 'denied' : 'cancelled',
          finishedAt: now(),
        });
        return jsonNoStore(
          { error: stage },
          stage === 'denied' ? 403 : 499,
          { [HDR_STAGE]: stage, [HDR_EXIT_INSTANCE]: context.network.self.instanceId },
        );
      }

      if (isPreDispatchConnectError(error)) {
        const key = healthCacheKey(binding, networkGeneration);
        healthCache.set(key, {
          level: 'unavailable',
          eligible: false,
          reason: 'connect_failed',
          observedAt: now(),
          expiresAt: now() + probeTtlMs,
          consecutive5xx: 0,
          bindingRevision: binding.bindingRevision,
          credentialVersion: binding.credentialVersion,
          networkGeneration,
        });
        void syncOffers();
        void usageSink?.onExitTransfer?.({
          requestId,
          attemptId,
          callerInstanceId: caller.principal.instanceId,
          exitInstanceId: context.network.self.instanceId,
          bytesSent: 0,
          bytesReceived: 0,
          stage: 'pre_dispatch',
          finishedAt: now(),
        });
        return jsonNoStore(
          { error: 'connect_failed' },
          503,
          {
            [HDR_STAGE]: 'pre_dispatch',
            [HDR_REASON]: 'connect_failed',
            [HDR_EXIT_INSTANCE]: context.network.self.instanceId,
          },
        );
      }

      const receipt: ProviderReceipt = {
        requestId,
        attemptId,
        callId,
        providerId: binding.providerId,
        bindingRevision: binding.bindingRevision,
        targetInstanceId: context.network.self.instanceId,
        transport: 'local',
        stage: 'delivery_unknown',
        bytesSent,
        bytesReceived: 0,
        updatedAt: now(),
      };
      rememberReceipt(exitReceipts, exitReceiptKey, receipt);
      void usageSink?.onExitTransfer?.({
        requestId,
        attemptId,
        callerInstanceId: caller.principal.instanceId,
        exitInstanceId: context.network.self.instanceId,
        bytesSent,
        bytesReceived: 0,
        stage: 'dispatched',
        finishedAt: now(),
      });
      return jsonNoStore(
        { error: 'delivery_unknown', receipt },
        502,
        { [HDR_STAGE]: 'dispatched', [HDR_EXIT_INSTANCE]: context.network.self.instanceId },
      );
    }

    const providerRequestId = extractProviderRequestId(upstream.headers);
    const dispatchedReceipt: ProviderReceipt = {
      requestId,
      attemptId,
      callId,
      providerId: binding.providerId,
      bindingRevision: binding.bindingRevision,
      targetInstanceId: context.network.self.instanceId,
      transport: 'local',
      stage: 'dispatched',
      httpStatus: upstream.status,
      ...(providerRequestId ? { providerRequestId } : {}),
      bytesSent,
      bytesReceived: 0,
      updatedAt: now(),
    };
    rememberReceipt(exitReceipts, exitReceiptKey, dispatchedReceipt);

    // Update local health on clean 2xx evidence (never pollute on 400/422 param errors).
    if (upstream.status >= 200 && upstream.status < 300) {
      const key = healthCacheKey(binding, networkGeneration);
      healthCache.set(key, {
        level: 'healthy',
        eligible: true,
        httpStatus: upstream.status,
        observedAt: now(),
        expiresAt: now() + probeTtlMs,
        consecutive5xx: 0,
        bindingRevision: binding.bindingRevision,
        credentialVersion: binding.credentialVersion,
        networkGeneration,
      });
    }

    const wrapped = wrapStreamingResponse(upstream, {
      startedAt,
      onFirstByte: () => {},
      onFinish: ({ bytesReceived, outcome }) => {
        untrack();
        const finalStage: ProviderReceiptStage =
          outcome === 'completed'
            ? upstream.status >= 400
              ? 'http_error'
              : 'completed'
            : outcome === 'stream_interrupted'
              ? 'stream_interrupted'
              : 'cancelled';
        rememberReceipt(exitReceipts, exitReceiptKey, {
          ...dispatchedReceipt,
          stage: finalStage,
          bytesReceived,
          updatedAt: now(),
        });
        // Exit node records bytes and connection stage ONLY (never model tokens/usage).
        void usageSink?.onExitTransfer?.({
          requestId,
          attemptId,
          callerInstanceId: caller.principal.instanceId,
          exitInstanceId: context.network.self.instanceId,
          bytesSent,
          bytesReceived,
          stage: outcome === 'completed' ? 'completed' : outcome,
          finishedAt: now(),
        });
      },
    });

    const outHeaders = new Headers(wrapped.headers);
    outHeaders.set(HDR_STAGE, 'dispatched');
    outHeaders.set(HDR_EXIT_INSTANCE, context.network.self.instanceId);
    return new Response(wrapped.body, {
      status: wrapped.status,
      statusText: wrapped.statusText,
      headers: outHeaders,
    });
  };

  const syncOffers = async (): Promise<void> => {
    if (closed) return;
    const bindings = await configSource.listBindings();
    const current = now();
    const entries: AdvertisedProviderEntry[] = [];
    let minExpiresAt = current + offerTtlMs;

    for (const binding of bindings) {
      if (binding.authorized === false || binding.allowRemotePublish === false) continue;
      const obs = getObservation(binding);
      if (!obs || !obs.eligible) continue;
      if (obs.level !== 'healthy' && obs.level !== 'degraded') continue;
      const entryExpiresAt = Math.min(current + offerTtlMs, obs.expiresAt);
      if (entryExpiresAt <= current) continue;
      if (entryExpiresAt < minExpiresAt) minExpiresAt = entryExpiresAt;
      entries.push({
        serviceId: opaqueProviderServiceId(context.network.self, binding.providerId),
        bindingRevision: binding.bindingRevision,
        credentialVersion: binding.credentialVersion,
        health: obs.level,
        observedAt: obs.observedAt,
        expiresAt: entryExpiresAt,
      });
    }

    if (unpublishOffers) {
      unpublishOffers();
      unpublishOffers = null;
    }

    if (entries.length === 0) return;

    offerRevisionSeq += 1;
    unpublishOffers = context.network.publish(
      SERVICE_NAME,
      {
        protocol: PROTOCOL_VERSION,
        revision: `prov-${offerRevisionSeq}`,
        expiresAt: minExpiresAt,
        entries,
      },
      handleRemoteProviderRequest,
    );
  };

  const unsubscribeConfig = configSource.subscribe?.((providerIds) => {
    void (async () => {
      await invalidate(providerIds?.length === 1 ? providerIds[0] : undefined);
      // Cancel active streams for any binding that was removed or revoked.
      const targets = providerIds ?? [...activeStreamsByProvider.keys()];
      for (const id of targets) {
        const b = await configSource.getBinding(id);
        if (!b || b.authorized === false) {
          abortProviderStreams(id, new ProviderDispatchError('revoked', 403, 'Provider authorization revoked'));
        }
      }
    })();
  });

  const invalidate = async (providerId?: string): Promise<void> => {
    if (providerId) {
      const prefix = `${providerId}\0`;
      for (const key of [...healthCache.keys()]) {
        if (key.startsWith(prefix)) healthCache.delete(key);
      }
      for (const key of [...probeInFlight.keys()]) {
        if (key.startsWith(prefix)) probeInFlight.delete(key);
      }
    } else {
      healthCache.clear();
      probeInFlight.clear();
    }
    await syncOffers();
  };

  const setNetworkGeneration = async (generation: string): Promise<void> => {
    if (generation === networkGeneration) return;
    networkGeneration = generation;
    await invalidate();
  };

  const open = async (input: ProviderOpenRequest): Promise<ProviderOpenResult> => {
    if (closed) {
      throw new ProviderDispatchError('unavailable', 503, 'Provider transport is closed');
    }
    input.signal?.throwIfAborted();

    const requestId = input.requestId?.trim() || randomUUID();
    const attemptId = input.attemptId?.trim() || '1';
    const callId = input.callId?.trim() || requestId;
    const method = (input.method ?? 'GET').toUpperCase();
    const startedAt = now();

    // Caller-side deduplication: never send a second upstream request for an already-dispatched attempt.
    const callerKey = `${requestId}:${attemptId}`;
    const existingCaller = callerReceipts.get(callerKey);
    if (
      existingCaller &&
      existingCaller.stage !== 'not_started' &&
      existingCaller.stage !== 'pre_dispatch_failed'
    ) {
      throw new ProviderDispatchError(
        existingCaller.stage === 'delivery_unknown' ? 'delivery_unknown' : 'duplicate_attempt',
        409,
        `Attempt ${requestId}/${attemptId} was already dispatched (${existingCaller.stage})`,
        { receipt: existingCaller },
      );
    }

    const binding = await configSource.getBinding(input.providerId);
    if (!binding) {
      throw new ProviderDispatchError('provider_not_found', 404, `Provider ${input.providerId} is not configured`);
    }
    if (binding.authorized === false) {
      throw new ProviderDispatchError('unauthorized', 403, `Provider ${input.providerId} is not authorized`);
    }
    if (input.bindingRevision && input.bindingRevision !== binding.bindingRevision) {
      throw new ProviderDispatchError(
        'revision_mismatch',
        409,
        `Expected binding revision ${input.bindingRevision}, got ${binding.bindingRevision}`,
      );
    }
    if (input.projectId && binding.allowedProjects && !binding.allowedProjects.includes(input.projectId)) {
      throw new ProviderDispatchError('unauthorized', 403, `Provider ${input.providerId} is not authorized for project`);
    }

    // Validate relative path early before any routing.
    const localTargetUrl = resolveProviderTargetUrl(binding.baseURL, input.pathAndQuery);
    if (!localTargetUrl) {
      throw new ProviderDispatchError('invalid_path', 400, 'Provider request path is invalid');
    }

    // Evaluate local health (runs safe probe only if configured; otherwise returns `unknown`).
    const localObs = await evaluateLocalHealth(binding);

    // Gather remote offers filtered strictly by (opaqueServiceId, bindingRevision, credentialVersion, expiry).
    const { eligible: allRemote, excluded: initialExcluded } = filterRemoteOffers(binding);
    const excludedCandidates: ProviderExcludedCandidate[] = [...initialExcluded];
    const remoteHealthy = allRemote.filter((r) => r.entry.health === 'healthy');
    const remoteDegraded = allRemote.filter((r) => r.entry.health === 'degraded');

    // Selection order: health tier first, then locality (local > direct > relay).
    // - healthy local: local -> remoteHealthy -> remoteDegraded
    // - unknown local (no safe probe): local once -> remoteHealthy -> remoteDegraded
    // - degraded local (eligible): remoteHealthy -> local -> remoteDegraded
    // - unavailable local (or backed-off degraded): remoteHealthy -> remoteDegraded
    type CandidateStep =
      | { readonly kind: 'local' }
      | { readonly kind: 'remote_tier'; readonly offers: readonly ParsedRemoteOffer[] };

    const steps: CandidateStep[] = [];
    if (localObs.level === 'healthy' || localObs.level === 'unknown') {
      steps.push({ kind: 'local' });
      if (remoteHealthy.length > 0) steps.push({ kind: 'remote_tier', offers: remoteHealthy });
      if (remoteDegraded.length > 0) steps.push({ kind: 'remote_tier', offers: remoteDegraded });
    } else if (localObs.level === 'degraded' && localObs.eligible) {
      if (remoteHealthy.length > 0) steps.push({ kind: 'remote_tier', offers: remoteHealthy });
      steps.push({ kind: 'local' });
      if (remoteDegraded.length > 0) steps.push({ kind: 'remote_tier', offers: remoteDegraded });
    } else {
      excludedCandidates.push({
        instanceId: context.network.self.instanceId,
        reason: localObs.reason ?? 'unhealthy',
      });
      if (remoteHealthy.length > 0) steps.push({ kind: 'remote_tier', offers: remoteHealthy });
      if (remoteDegraded.length > 0) steps.push({ kind: 'remote_tier', offers: remoteDegraded });
    }

    const replayable = isReplayableBody(input.body);
    const bytesSent = bodyByteLength(input.body);
    let retransmits = 0;
    let switchTimeMs = 0;
    let usageAttemptStarted = false;

    const emitAttemptStart = (info: {
      readonly exitInstanceId: string;
      readonly exitDeviceId: string;
      readonly transport: 'local' | 'direct' | 'relay' | 'unknown';
    }) => {
      if (usageAttemptStarted) return;
      usageAttemptStarted = true;
      void usageSink?.onAttemptStart?.({
        requestId,
        attemptId,
        providerId: binding.providerId,
        bindingRevision: binding.bindingRevision,
        executorInstanceId: context.network.self.instanceId,
        exitInstanceId: info.exitInstanceId,
        executorDeviceId: context.network.self.deviceId,
        exitDeviceId: info.exitDeviceId,
        transport: info.transport,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.purpose ? { purpose: input.purpose } : {}),
        startedAt,
      });
    };

    const recordTrafficAndUsage = (info: {
      readonly targetInstanceId: string | null;
      readonly targetDeviceId?: string;
      readonly transport: 'local' | 'direct' | 'relay' | 'unknown' | 'none';
      readonly outcome: ProviderCallOutcome;
      readonly httpStatus?: number;
      readonly providerRequestId?: string;
      readonly bytesReceived: number;
      readonly firstByteMs?: number;
      readonly finishedAt?: number;
    }) => {
      const record: ProviderTrafficRecord = {
        requestId,
        callId,
        attemptId,
        providerId: binding.providerId,
        bindingRevision: binding.bindingRevision,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        sourceInstanceId: context.network.self.instanceId,
        targetInstanceId: info.targetInstanceId,
        transport: info.transport,
        excludedCandidates: [...excludedCandidates],
        switchTimeMs,
        bytesSent,
        bytesReceived: info.bytesReceived,
        retransmits,
        ...(info.firstByteMs !== undefined ? { firstByteMs: info.firstByteMs } : {}),
        ...(info.httpStatus !== undefined ? { httpStatus: info.httpStatus } : {}),
        outcome: info.outcome,
        startedAt,
        ...(info.finishedAt !== undefined ? { finishedAt: info.finishedAt } : {}),
      };
      trafficStore.upsert(record);
      if (info.finishedAt !== undefined && ((info.transport !== 'none' && info.targetInstanceId) || usageAttemptStarted)) {
        void usageSink?.onAttemptFinish?.({
          requestId,
          attemptId,
          providerId: binding.providerId,
          ...(info.providerRequestId ? { providerRequestId: info.providerRequestId } : {}),
          executorInstanceId: context.network.self.instanceId,
          exitInstanceId: info.targetInstanceId,
          executorDeviceId: context.network.self.deviceId,
          ...(info.targetDeviceId ? { exitDeviceId: info.targetDeviceId } : info.transport === 'local' ? { exitDeviceId: context.network.self.deviceId } : {}),
          transport: info.transport,
          status: info.outcome,
          ...(info.httpStatus !== undefined ? { httpStatus: info.httpStatus } : {}),
          bytesSent,
          bytesReceived: info.bytesReceived,
          ...(info.firstByteMs !== undefined ? { firstByteMs: info.firstByteMs } : {}),
          finishedAt: info.finishedAt,
        });
      }
    };

    const runLocalStep = async (): Promise<ProviderOpenResult | null> => {
      const streamAbort = new AbortController();
      const untrack = trackActiveStream(binding.providerId, streamAbort);
      const signal = input.signal ? AbortSignal.any([input.signal, streamAbort.signal]) : streamAbort.signal;

      const headers = stripForwardHeaders(new Headers(input.headers ?? {}), false);
      const auth = await binding.resolveAuth?.(signal);
      if (auth?.secret) {
        const headerName = auth.header?.trim() || 'authorization';
        const prefixStr = auth.prefix ?? 'Bearer ';
        headers.set(headerName, `${prefixStr}${auth.secret}`);
      }

      const targetInstanceId = context.network.self.instanceId;
      emitAttemptStart({
        exitInstanceId: targetInstanceId,
        exitDeviceId: context.network.self.deviceId,
        transport: 'local',
      });

      let upstream: Response;
      try {
        const hasBody = method !== 'GET' && method !== 'HEAD' && input.body != null;
        upstream = await fetchImpl(localTargetUrl, {
          method,
          headers,
          ...(hasBody ? { body: input.body, duplex: 'half' } : {}),
          redirect: 'manual',
          signal,
          timeout: false,
        } as RequestInit);
      } catch (error) {
        untrack();
        if (input.signal?.aborted || streamAbort.signal.aborted) {
          const isRevoked = streamAbort.signal.aborted && !input.signal?.aborted;
          const stage: ProviderReceiptStage = isRevoked ? 'denied' : 'cancelled';
          const receipt: ProviderReceipt = {
            requestId,
            attemptId,
            callId,
            providerId: binding.providerId,
            bindingRevision: binding.bindingRevision,
            targetInstanceId,
            transport: 'local',
            stage,
            bytesSent,
            bytesReceived: 0,
            updatedAt: now(),
          };
          rememberReceipt(callerReceipts, callerKey, receipt);
          recordTrafficAndUsage({
            targetInstanceId,
            transport: 'local',
            outcome: isRevoked ? 'denied' : 'cancelled',
            bytesReceived: 0,
            finishedAt: now(),
          });
          throw new ProviderDispatchError(
            isRevoked ? 'revoked' : 'cancelled',
            isRevoked ? 403 : 499,
            isRevoked ? 'Provider authorization revoked' : 'Provider request cancelled',
            { receipt },
          );
        }

        if (isPreDispatchConnectError(error) && replayable) {
          const key = healthCacheKey(binding, networkGeneration);
          healthCache.set(key, {
            level: 'unavailable',
            eligible: false,
            reason: 'connect_failed',
            observedAt: now(),
            expiresAt: now() + probeTtlMs,
            consecutive5xx: 0,
            bindingRevision: binding.bindingRevision,
            credentialVersion: binding.credentialVersion,
            networkGeneration,
          });
          void syncOffers();
          excludedCandidates.push({ instanceId: targetInstanceId, reason: 'connect_failed' });
          retransmits += 1;
          switchTimeMs = Math.max(0, now() - startedAt);
          return null;
        }

        const receipt: ProviderReceipt = {
          requestId,
          attemptId,
          callId,
          providerId: binding.providerId,
          bindingRevision: binding.bindingRevision,
          targetInstanceId,
          transport: 'local',
          stage: 'delivery_unknown',
          bytesSent,
          bytesReceived: 0,
          updatedAt: now(),
        };
        rememberReceipt(callerReceipts, callerKey, receipt);
        recordTrafficAndUsage({
          targetInstanceId,
          transport: 'local',
          outcome: 'delivery_unknown',
          bytesReceived: 0,
          finishedAt: now(),
        });
        throw new ProviderDispatchError(
          'delivery_unknown',
          502,
          'Provider request outcome is unknown after dispatch',
          { receipt, excludedCandidates },
        );
      }

      const providerRequestId = extractProviderRequestId(upstream.headers);
      const baseReceipt: ProviderReceipt = {
        requestId,
        attemptId,
        callId,
        providerId: binding.providerId,
        bindingRevision: binding.bindingRevision,
        targetInstanceId,
        transport: 'local',
        stage: 'dispatched',
        httpStatus: upstream.status,
        ...(providerRequestId ? { providerRequestId } : {}),
        bytesSent,
        bytesReceived: 0,
        updatedAt: now(),
      };
      rememberReceipt(callerReceipts, callerKey, baseReceipt);

      // Update local health on 2xx; real 400/422 param errors do NOT pollute health.
      if (upstream.status >= 200 && upstream.status < 300) {
        const key = healthCacheKey(binding, networkGeneration);
        healthCache.set(key, {
          level: 'healthy',
          eligible: true,
          httpStatus: upstream.status,
          observedAt: now(),
          expiresAt: now() + probeTtlMs,
          consecutive5xx: 0,
          bindingRevision: binding.bindingRevision,
          credentialVersion: binding.credentialVersion,
          networkGeneration,
        });
        void syncOffers();
      }

      let firstByteMs: number | undefined;
      const response = wrapStreamingResponse(upstream, {
        startedAt,
        onFirstByte: (ms) => {
          firstByteMs = ms;
        },
        onFinish: ({ bytesReceived, outcome }) => {
          untrack();
          const callOutcome: ProviderCallOutcome =
            outcome === 'completed'
              ? outcomeFromHttpStatus(upstream.status)
              : outcome === 'stream_interrupted'
                ? 'stream_interrupted'
                : 'cancelled';
          const stage: ProviderReceiptStage =
            outcome === 'completed'
              ? upstream.status >= 400
                ? 'http_error'
                : 'completed'
              : outcome === 'stream_interrupted'
                ? 'stream_interrupted'
                : 'cancelled';
          rememberReceipt(callerReceipts, callerKey, {
            ...baseReceipt,
            stage,
            bytesReceived,
            updatedAt: now(),
          });
          recordTrafficAndUsage({
            targetInstanceId,
            transport: 'local',
            outcome: callOutcome,
            httpStatus: upstream.status,
            providerRequestId,
            bytesReceived,
            firstByteMs,
            finishedAt: now(),
          });
        },
      });

      return {
        requestId,
        attemptId,
        callId,
        targetInstanceId,
        transport: 'local',
        bindingRevision: binding.bindingRevision,
        response,
        excludedCandidates: [...excludedCandidates],
        switchTimeMs,
      };
    };

    const runRemoteTier = async (tierOffers: readonly ParsedRemoteOffer[]): Promise<ProviderOpenResult | null> => {
      const remaining = [...tierOffers];
      const serviceId = opaqueProviderServiceId(context.network.self, binding.providerId);
      const qIndex = input.pathAndQuery.indexOf('?');
      const rawPath = qIndex >= 0 ? input.pathAndQuery.slice(0, qIndex) : input.pathAndQuery;
      const rawQuery = qIndex >= 0 ? input.pathAndQuery.slice(qIndex) : '';
      const normalizedRelPath = rawPath.startsWith('/') ? rawPath : rawPath ? `/${rawPath}` : '';

      while (remaining.length > 0) {
        const streamAbort = new AbortController();
        const untrack = trackActiveStream(binding.providerId, streamAbort);
        const signal = input.signal ? AbortSignal.any([input.signal, streamAbort.signal]) : streamAbort.signal;

        const outHeaders = stripForwardHeaders(new Headers(input.headers ?? {}), true);
        outHeaders.set(HDR_REQUEST_ID, requestId);
        outHeaders.set(HDR_ATTEMPT_ID, attemptId);
        outHeaders.set(HDR_CALL_ID, callId);
        outHeaders.set(HDR_BINDING_REV, binding.bindingRevision);
        outHeaders.set(HDR_CRED_VER, binding.credentialVersion);
        outHeaders.set(HDR_HOP, '1');
        if (input.projectId) outHeaders.set(HDR_PROJECT_ID, input.projectId);

        const hasBody = method !== 'GET' && method !== 'HEAD' && input.body != null;
        const tandemReq = new Request(
          `https://yuri-provider.invalid/v1/open/${encodeURIComponent(serviceId)}${normalizedRelPath}${rawQuery}`,
          {
            method,
            headers: outHeaders,
            ...(hasBody ? { body: input.body, duplex: 'half' } : {}),
            signal,
          } as RequestInit,
        );

        const candidateOfferList = remaining.map((r) => r.offer);
        const primaryHint = remaining[0]!;
        let observedRouteTransport: 'local' | 'direct' | 'relay' | undefined;
        emitAttemptStart({
          exitInstanceId: primaryHint.offer.instanceId,
          exitDeviceId: primaryHint.offer.deviceId,
          transport: primaryHint.transport,
        });

        let remoteRes: Response;
        try {
          remoteRes = await context.network.request(candidateOfferList, tandemReq, (routeTransport) => {
            if (routeTransport === 'local' || routeTransport === 'direct' || routeTransport === 'relay') {
              observedRouteTransport = routeTransport;
            }
          });
        } catch (error) {
          untrack();
          const errObj = error as { code?: string; instanceId?: string } | null;
          const failedCandidate =
            (errObj?.instanceId ? remaining.find((r) => r.offer.instanceId === errObj.instanceId) : undefined) ??
            primaryHint;
          const errorTransport: 'local' | 'direct' | 'relay' | 'unknown' =
            observedRouteTransport ?? failedCandidate.transport;

          if (input.signal?.aborted || streamAbort.signal.aborted) {
            const isRevoked = streamAbort.signal.aborted && !input.signal?.aborted;
            const stage: ProviderReceiptStage = isRevoked ? 'denied' : 'cancelled';
            const receipt: ProviderReceipt = {
              requestId,
              attemptId,
              callId,
              providerId: binding.providerId,
              bindingRevision: binding.bindingRevision,
              targetInstanceId: failedCandidate.offer.instanceId,
              transport: errorTransport,
              stage,
              bytesSent,
              bytesReceived: 0,
              updatedAt: now(),
            };
            rememberReceipt(callerReceipts, callerKey, receipt);
            recordTrafficAndUsage({
              targetInstanceId: failedCandidate.offer.instanceId,
              targetDeviceId: failedCandidate.offer.deviceId,
              transport: errorTransport,
              outcome: isRevoked ? 'denied' : 'cancelled',
              bytesReceived: 0,
              finishedAt: now(),
            });
            throw new ProviderDispatchError(
              isRevoked ? 'revoked' : 'cancelled',
              isRevoked ? 403 : 499,
              isRevoked ? 'Provider authorization revoked' : 'Provider request cancelled',
              { receipt },
            );
          }

          if (errObj?.code === 'denied' || errObj?.code === 'revoked') {
            const receipt: ProviderReceipt = {
              requestId,
              attemptId,
              callId,
              providerId: binding.providerId,
              bindingRevision: binding.bindingRevision,
              targetInstanceId: errObj.instanceId ?? failedCandidate.offer.instanceId,
              transport: errorTransport,
              stage: 'denied',
              bytesSent,
              bytesReceived: 0,
              updatedAt: now(),
            };
            rememberReceipt(callerReceipts, callerKey, receipt);
            recordTrafficAndUsage({
              targetInstanceId: receipt.targetInstanceId,
              targetDeviceId: failedCandidate.offer.deviceId,
              transport: errorTransport,
              outcome: 'denied',
              bytesReceived: 0,
              finishedAt: now(),
            });
            throw new ProviderDispatchError('revoked', 403, 'Remote provider access denied', { receipt });
          }

          if (errObj?.code === 'cancelled') {
            const receipt: ProviderReceipt = {
              requestId,
              attemptId,
              callId,
              providerId: binding.providerId,
              bindingRevision: binding.bindingRevision,
              targetInstanceId: errObj.instanceId ?? failedCandidate.offer.instanceId,
              transport: errorTransport,
              stage: 'cancelled',
              bytesSent,
              bytesReceived: 0,
              updatedAt: now(),
            };
            rememberReceipt(callerReceipts, callerKey, receipt);
            recordTrafficAndUsage({
              targetInstanceId: receipt.targetInstanceId,
              targetDeviceId: failedCandidate.offer.deviceId,
              transport: errorTransport,
              outcome: 'cancelled',
              bytesReceived: 0,
              finishedAt: now(),
            });
            throw new ProviderDispatchError('cancelled', 499, 'Remote provider request cancelled', { receipt });
          }

          if (errObj?.code === 'stale_offer' || errObj?.code === 'unsupported') {
            excludedCandidates.push({
              instanceId: errObj.instanceId ?? primaryHint.offer.instanceId,
              reason: errObj.code === 'stale_offer' ? 'offer_expired' : 'pre_dispatch_failed',
            });
            remaining.splice(0, remaining.length);
            continue;
          }

          if (isPreDispatchConnectError(error) && replayable) {
            const failedId = errObj?.instanceId;
            if (failedId) {
              excludedCandidates.push({ instanceId: failedId, reason: 'pre_dispatch_failed' });
              const idx = remaining.findIndex((r) => r.offer.instanceId === failedId);
              if (idx >= 0) remaining.splice(idx, 1);
              else remaining.splice(0, remaining.length);
            } else {
              for (const r of remaining) {
                excludedCandidates.push({ instanceId: r.offer.instanceId, reason: 'pre_dispatch_failed' });
              }
              remaining.splice(0, remaining.length);
            }
            retransmits += 1;
            switchTimeMs = Math.max(0, now() - startedAt);
            continue;
          }

          // Ambiguous failure after dispatch: record delivery_unknown & NEVER replay!
          const targetId = errObj?.instanceId ?? failedCandidate.offer.instanceId;
          const receipt: ProviderReceipt = {
            requestId,
            attemptId,
            callId,
            providerId: binding.providerId,
            bindingRevision: binding.bindingRevision,
            targetInstanceId: targetId,
            transport: errorTransport,
            stage: 'delivery_unknown',
            bytesSent,
            bytesReceived: 0,
            updatedAt: now(),
          };
          rememberReceipt(callerReceipts, callerKey, receipt);
          recordTrafficAndUsage({
            targetInstanceId: targetId,
            targetDeviceId: failedCandidate.offer.deviceId,
            transport: errorTransport,
            outcome: 'delivery_unknown',
            bytesReceived: 0,
            finishedAt: now(),
          });
          throw new ProviderDispatchError(
            'delivery_unknown',
            502,
            'Remote provider dispatch outcome is unknown',
            { receipt, excludedCandidates },
          );
        }

        const stageHeader = remoteRes.headers.get(HDR_STAGE);
        const reasonHeader = remoteRes.headers.get(HDR_REASON) as ProviderExclusionReason | null;
        const exitInstanceId = remoteRes.headers.get(HDR_EXIT_INSTANCE) || primaryHint.offer.instanceId;
        const matchedCandidate = remaining.find((r) => r.offer.instanceId === exitInstanceId) ?? primaryHint;
        // Authoritative transport comes from Network.request's onRoute callback; never trust peer headers or force 'direct'.
        const transport: 'local' | 'direct' | 'relay' | 'unknown' =
          observedRouteTransport ?? matchedCandidate.transport;

        if (stageHeader === 'denied') {
          untrack();
          void remoteRes.body?.cancel().catch(() => {});
          const receipt: ProviderReceipt = {
            requestId,
            attemptId,
            callId,
            providerId: binding.providerId,
            bindingRevision: binding.bindingRevision,
            targetInstanceId: exitInstanceId,
            transport,
            stage: 'denied',
            httpStatus: remoteRes.status,
            bytesSent,
            bytesReceived: 0,
            updatedAt: now(),
          };
          rememberReceipt(callerReceipts, callerKey, receipt);
          recordTrafficAndUsage({
            targetInstanceId: exitInstanceId,
            targetDeviceId: matchedCandidate.offer.deviceId,
            transport,
            outcome: 'denied',
            httpStatus: remoteRes.status,
            bytesReceived: 0,
            finishedAt: now(),
          });
          throw new ProviderDispatchError(
            reasonHeader === 'revoked' ? 'revoked' : 'unauthorized',
            403,
            'Remote provider exit rejected authorization',
            { receipt, excludedCandidates },
          );
        }

        if (stageHeader === 'pre_dispatch') {
          untrack();
          void remoteRes.body?.cancel().catch(() => {});
          excludedCandidates.push({
            instanceId: exitInstanceId,
            reason: reasonHeader ?? 'pre_dispatch_failed',
          });
          const idx = remaining.findIndex((r) => r.offer.instanceId === exitInstanceId);
          if (idx >= 0) remaining.splice(idx, 1);
          else remaining.shift();
          if (!replayable) {
            throw new ProviderDispatchError('unavailable', 503, 'Request body is not replayable after pre-dispatch failure', {
              excludedCandidates,
            });
          }
          retransmits += 1;
          switchTimeMs = Math.max(0, now() - startedAt);
          continue;
        }

        if (stageHeader === 'duplicate') {
          untrack();
          const bodyJson = (await remoteRes.json().catch(() => null)) as { receipt?: ProviderReceipt } | null;
          throw new ProviderDispatchError(
            'duplicate_attempt',
            409,
            'Remote exit rejected duplicate attempt without re-dispatching',
            { receipt: bodyJson?.receipt, excludedCandidates },
          );
        }

        const providerRequestId = extractProviderRequestId(remoteRes.headers);
        const baseReceipt: ProviderReceipt = {
          requestId,
          attemptId,
          callId,
          providerId: binding.providerId,
          bindingRevision: binding.bindingRevision,
          targetInstanceId: exitInstanceId,
          transport,
          stage: 'dispatched',
          httpStatus: remoteRes.status,
          ...(providerRequestId ? { providerRequestId } : {}),
          bytesSent,
          bytesReceived: 0,
          updatedAt: now(),
        };
        rememberReceipt(callerReceipts, callerKey, baseReceipt);

        let firstByteMs: number | undefined;
        const response = wrapStreamingResponse(remoteRes, {
          startedAt,
          onFirstByte: (ms) => {
            firstByteMs = ms;
          },
          onFinish: ({ bytesReceived, outcome }) => {
            untrack();
            const callOutcome: ProviderCallOutcome =
              outcome === 'completed'
                ? outcomeFromHttpStatus(remoteRes.status)
                : outcome === 'stream_interrupted'
                  ? 'stream_interrupted'
                  : 'cancelled';
            const stage: ProviderReceiptStage =
              outcome === 'completed'
                ? remoteRes.status >= 400
                  ? 'http_error'
                  : 'completed'
                : outcome === 'stream_interrupted'
                  ? 'stream_interrupted'
                  : 'cancelled';
            rememberReceipt(callerReceipts, callerKey, {
              ...baseReceipt,
              stage,
              bytesReceived,
              updatedAt: now(),
            });
            recordTrafficAndUsage({
              targetInstanceId: exitInstanceId,
              targetDeviceId: matchedCandidate.offer.deviceId,
              transport,
              outcome: callOutcome,
              httpStatus: remoteRes.status,
              providerRequestId,
              bytesReceived,
              firstByteMs,
              finishedAt: now(),
            });
          },
        });

        return {
          requestId,
          attemptId,
          callId,
          targetInstanceId: exitInstanceId,
          transport,
          bindingRevision: binding.bindingRevision,
          response,
          excludedCandidates: [...excludedCandidates],
          switchTimeMs,
        };
      }
      return null;
    };

    for (const step of steps) {
      const result = step.kind === 'local' ? await runLocalStep() : await runRemoteTier(step.offers);
      if (result) return result;
    }

    const unavailableReceipt: ProviderReceipt = {
      requestId,
      attemptId,
      callId,
      providerId: binding.providerId,
      bindingRevision: binding.bindingRevision,
      targetInstanceId: null,
      transport: 'none',
      stage: 'pre_dispatch_failed',
      bytesSent: 0,
      bytesReceived: 0,
      updatedAt: now(),
    };
    rememberReceipt(callerReceipts, callerKey, unavailableReceipt);
    recordTrafficAndUsage({
      targetInstanceId: null,
      transport: 'none',
      outcome: 'unavailable',
      bytesReceived: 0,
      finishedAt: now(),
    });
    throw new ProviderDispatchError(
      'unavailable',
      503,
      `No healthy or reachable candidate available for provider ${binding.providerId}`,
      { receipt: unavailableReceipt, excludedCandidates },
    );
  };

  const providerFetch = async (
    providerId: string,
    pathAndQuery: string,
    init: ProviderFetchInit = {},
  ): Promise<Response> => {
    const result = await open({
      providerId,
      pathAndQuery,
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: init.signal ?? undefined,
      requestId: init.requestId,
      attemptId: init.attemptId,
      callId: init.callId,
      projectId: init.projectId,
      sessionId: init.sessionId,
      turnId: init.turnId,
      agent: init.agent,
      model: init.model,
      purpose: init.purpose,
      bindingRevision: init.bindingRevision,
    });
    return result.response;
  };

  const resolveProviderIdByUrl = async (url: string): Promise<string | null> => {
    const target = normalizeUrlOriginAndPath(url);
    if (!target) return null;
    const bindings = await configSource.listBindings();
    let best: { providerId: string; len: number } | null = null;
    for (const binding of bindings) {
      const normalized = normalizeUrlOriginAndPath(binding.baseURL);
      if (!normalized) continue;
      if (target === normalized || target.startsWith(`${normalized}/`)) {
        if (!best || normalized.length > best.len) {
          best = { providerId: binding.providerId, len: normalized.length };
        }
      }
    }
    return best?.providerId ?? null;
  };

  const relativePathForUrl = async (providerId: string, requestUrl: string): Promise<string> => {
    const parsed = new URL(requestUrl);
    const binding = await configSource.getBinding(providerId);
    let pathname = parsed.pathname || '/';
    if (binding) {
      try {
        const basePath = new URL(binding.baseURL).pathname.replace(/\/+$/, '');
        if (basePath && basePath !== '/' && (pathname === basePath || pathname.startsWith(`${basePath}/`))) {
          pathname = pathname.slice(basePath.length) || '/';
        }
      } catch {
        // fall through with parsed pathname
      }
    }
    return `${pathname}${parsed.search}`;
  };

  const hasBinding = async (providerId: string): Promise<boolean> => {
    const binding = await configSource.getBinding(providerId);
    return binding !== null;
  };

  const receipt = async (requestId: string, attemptId: string): Promise<ProviderReceipt | null> => {
    const key = `${requestId}:${attemptId}`;
    const local = callerReceipts.get(key);
    if (!local) return null;
    // If delivery_unknown targeted a remote instance, query that original target without re-sending!
    if (
      local.stage === 'delivery_unknown' &&
      local.targetInstanceId &&
      local.targetInstanceId !== context.network.self.instanceId
    ) {
      const targetOffers = context.network
        .list(SERVICE_NAME)
        .filter((offer) => offer.instanceId === local.targetInstanceId);
      if (targetOffers.length > 0) {
        try {
          const queryUrl = `https://yuri-provider.invalid/v1/receipt?requestId=${encodeURIComponent(requestId)}&attemptId=${encodeURIComponent(attemptId)}`;
          const res = await context.network.request(targetOffers, new Request(queryUrl, { method: 'GET' }));
          if (res.ok) {
            const payload = (await res.json().catch(() => null)) as { receipt?: ProviderReceipt } | null;
            if (payload?.receipt && payload.receipt.stage !== 'not_started') {
              const updated: ProviderReceipt = {
                ...local,
                stage: payload.receipt.stage,
                httpStatus: payload.receipt.httpStatus ?? local.httpStatus,
                providerRequestId: payload.receipt.providerRequestId ?? local.providerRequestId,
                bytesReceived: payload.receipt.bytesReceived ?? local.bytesReceived,
                updatedAt: now(),
              };
              rememberReceipt(callerReceipts, key, updated);
              return updated;
            }
          }
        } catch {
          // Keep delivery_unknown when original target is still unreachable.
        }
      }
    }
    return local;
  };

  const probe = async (providerId: string, opts: { readonly force?: boolean } = {}): Promise<ProviderStatusView> => {
    const binding = await configSource.getBinding(providerId);
    if (!binding) {
      throw new ProviderDispatchError('provider_not_found', 404, `Provider ${providerId} is not configured`);
    }
    const obs = await evaluateLocalHealth(binding, opts);
    return buildStatusView(binding, obs);
  };

  const probeAll = async (opts: { readonly force?: boolean } = {}): Promise<readonly ProviderStatusView[]> => {
    const bindings = await configSource.listBindings();
    return Promise.all(bindings.map((b) => probe(b.providerId, opts)));
  };

  const status = async (providerId?: string) => {
    if (providerId) {
      const binding = await configSource.getBinding(providerId);
      if (!binding) {
        throw new ProviderDispatchError('provider_not_found', 404, `Provider ${providerId} is not configured`);
      }
      return {
        providers: [await buildStatusView(binding)],
        capabilityGaps: [...capabilityGaps],
        networkGeneration,
      };
    }
    const bindings = await configSource.listBindings();
    const views = await Promise.all(bindings.map((b) => buildStatusView(b)));
    return {
      providers: views,
      capabilityGaps: [...capabilityGaps],
      networkGeneration,
    };
  };

  const reportCapabilityGap = (gap: Omit<ProviderCapabilityGap, 'reportedAt'>) => {
    const idx = capabilityGaps.findIndex(
      (item) => item.runtimeKind === gap.runtimeKind && item.instanceId === gap.instanceId,
    );
    const entry: ProviderCapabilityGap = { ...gap, reportedAt: now() };
    if (idx >= 0) capabilityGaps[idx] = entry;
    else capabilityGaps.push(entry);
  };

  const traffic = (query?: ProviderTrafficQuery): readonly ProviderTrafficRecord[] => trafficStore.query(query);

  const disconnectProject = (projectId: string) => {
    trafficStore.disconnectProject(projectId);
  };

  /** Local UI HTTP handler mounted at `/api/yuri/swarm/provider/...`. */
  const handle = async (request: Request, _caller: Caller): Promise<Response> => {
    const url = new URL(request.url);
    const prefix = '/api/yuri/swarm/provider';
    const subPath = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) || '/' : url.pathname;

    try {
      if (request.method === 'GET' && (subPath === '/status' || subPath === '/')) {
        const providerId = url.searchParams.get('providerId')?.trim() || undefined;
        return jsonNoStore(await status(providerId));
      }

      if (request.method === 'POST' && subPath === '/probe') {
        const body = (await request.json().catch(() => ({}))) as { providerId?: string; force?: boolean };
        if (typeof body.providerId === 'string' && body.providerId.trim()) {
          return jsonNoStore({ provider: await probe(body.providerId.trim(), { force: body.force === true }) });
        }
        return jsonNoStore({ providers: await probeAll({ force: body.force === true }) });
      }

      if (request.method === 'GET' && subPath === '/traffic') {
        const limitRaw = url.searchParams.get('limit');
        const records = traffic({
          projectId: url.searchParams.get('projectId') ?? undefined,
          requestId: url.searchParams.get('requestId') ?? undefined,
          callId: url.searchParams.get('callId') ?? undefined,
          limit: limitRaw ? Number(limitRaw) : undefined,
        });
        return jsonNoStore({ records });
      }

      if (request.method === 'GET' && subPath === '/receipt') {
        const requestId = url.searchParams.get('requestId')?.trim() ?? '';
        const attemptId = url.searchParams.get('attemptId')?.trim() ?? '';
        if (!requestId || !attemptId) {
          return jsonNoStore({ error: 'validation_error', message: 'requestId and attemptId are required' }, 400);
        }
        const rec = await receipt(requestId, attemptId);
        return jsonNoStore({ receipt: rec }, rec ? 200 : 404);
      }

      if (request.method === 'POST' && subPath === '/invalidate') {
        const body = (await request.json().catch(() => ({}))) as {
          providerId?: string;
          networkGeneration?: string;
        };
        if (typeof body.networkGeneration === 'string' && body.networkGeneration.trim()) {
          await setNetworkGeneration(body.networkGeneration.trim());
        } else {
          await invalidate(typeof body.providerId === 'string' ? body.providerId.trim() || undefined : undefined);
        }
        return jsonNoStore({ ok: true, networkGeneration });
      }

      if (request.method === 'POST' && subPath === '/projects/disconnect') {
        const body = (await request.json().catch(() => ({}))) as { projectId?: string };
        const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
        if (!projectId) {
          return jsonNoStore({ error: 'validation_error', message: 'projectId is required' }, 400);
        }
        disconnectProject(projectId);
        return jsonNoStore({ ok: true, projectId });
      }

      return jsonNoStore({ error: 'not_found' }, 404);
    } catch (error) {
      if (error instanceof ProviderDispatchError) {
        return jsonNoStore(
          {
            error: error.code,
            message: error.message,
            ...(error.receipt ? { receipt: error.receipt } : {}),
            ...(error.excludedCandidates ? { excludedCandidates: error.excludedCandidates } : {}),
          },
          error.status,
        );
      }
      return jsonNoStore({ error: 'internal_error' }, 500);
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    unsubscribeConfig?.();
    if (unpublishOffers) {
      unpublishOffers();
      unpublishOffers = null;
    }
    for (const id of [...activeStreamsByProvider.keys()]) {
      abortProviderStreams(id, new ProviderDispatchError('cancelled', 499, 'Provider service closed'));
    }
    healthCache.clear();
    probeInFlight.clear();
  };

  return {
    handle,
    close,
    open,
    fetch: providerFetch,
    resolveProviderIdByUrl,
    relativePathForUrl,
    hasBinding,
    receipt,
    reportCapabilityGap,
    probe,
    probeAll,
    status,
    traffic,
    disconnectProject,
    invalidate,
    setNetworkGeneration,
    syncOffers,
  };
}
