import { createHash } from 'node:crypto';
import type { Identity } from '../contracts.ts';
import type {
  LocalHealthObservation,
  ProviderBinding,
  ProviderExclusionReason,
} from './types.ts';

/**
 * Deterministic opaque logical service ID shared by authorized nodes in the same
 * `(issuerId, accountId, networkId, appId)` space without exposing plaintext URL,
 * secretRef, credentials, or provider name in Tandem directory offers.
 */
export function opaqueProviderServiceId(self: Identity, providerId: string): string {
  return createHash('sha256')
    .update(`${self.issuerId}\0${self.accountId}\0${self.networkId}\0${self.appId}\0yuri.provider.v1\0${providerId}`)
    .digest('hex')
    .slice(0, 24);
}

/** Joins `baseURL` with a caller relative path/query while rejecting scheme/authority injection or traversal. */
export function resolveProviderTargetUrl(baseURL: string, pathAndQuery: string): URL | null {
  let base: URL;
  try {
    base = new URL(baseURL);
  } catch {
    return null;
  }
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') || base.username || base.password) {
    return null;
  }
  const raw = pathAndQuery.trim();
  if (!raw) return base;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith('//')) {
    return null;
  }
  const qIndex = raw.indexOf('?');
  const rawPath = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
  const rawQuery = qIndex >= 0 ? raw.slice(qIndex) : '';
  if (rawPath.includes('\\')) return null;

  const baseSegments = base.pathname.split('/').filter(Boolean);
  const relSegments = rawPath.split('/').filter(Boolean);
  for (const segment of relSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === '..' || decoded === '.' || decoded.includes('/') || decoded.includes('\\')) {
      return null;
    }
  }

  const combined = new URL(base.origin);
  const joined = [...baseSegments, ...relSegments].join('/');
  combined.pathname = joined ? `/${joined}` : '/';
  combined.search = rawQuery;
  return combined;
}

export function parseRetryAfterMs(header: string | null, now: number, fallbackMs: number): number {
  if (!header) return fallbackMs;
  const trimmed = header.trim();
  if (!trimmed) return fallbackMs;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.max(0, Math.round(seconds * 1000)), 10 * 60_000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - now), 10 * 60_000);
  }
  return fallbackMs;
}

export function validateRedirectTarget(
  baseURL: string,
  location: string | null,
  allowedRedirectOrigins?: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly reason: ProviderExclusionReason } {
  if (!location) return { ok: false, reason: 'redirect_unapproved' };
  let base: URL;
  let target: URL;
  try {
    base = new URL(baseURL);
    target = new URL(location, base);
  } catch {
    return { ok: false, reason: 'redirect_unapproved' };
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return { ok: false, reason: 'redirect_unapproved' };
  }
  if (target.origin === base.origin) return { ok: true };
  if (allowedRedirectOrigins?.some((origin) => {
    try {
      return new URL(origin).origin === target.origin;
    } catch {
      return false;
    }
  })) {
    return { ok: true };
  }
  return { ok: false, reason: 'redirect_unapproved' };
}

export function healthCacheKey(
  binding: Pick<ProviderBinding, 'providerId' | 'bindingRevision' | 'credentialVersion'>,
  networkGeneration: string,
): string {
  return `${binding.providerId}\0${binding.bindingRevision}\0${binding.credentialVersion}\0${networkGeneration}`;
}

export interface ProbeExecutionOptions {
  readonly binding: ProviderBinding;
  readonly networkGeneration: string;
  readonly fetchImpl: typeof fetch;
  readonly now: () => number;
  readonly probeTtlMs: number;
  readonly probeTimeoutMs: number;
  readonly degradedBackoffThreshold: number;
  readonly degradedBackoffMs: number;
  readonly rateLimitDefaultBackoffMs: number;
  readonly previous?: LocalHealthObservation;
}

export async function runLocalProviderProbe(opts: ProbeExecutionOptions): Promise<LocalHealthObservation> {
  const { binding, networkGeneration, fetchImpl, now } = opts;
  const started = now();

  if (binding.authorized === false) {
    return {
      level: 'unavailable',
      eligible: false,
      reason: 'unauthorized',
      observedAt: started,
      expiresAt: started + opts.probeTtlMs,
      consecutive5xx: 0,
      bindingRevision: binding.bindingRevision,
      credentialVersion: binding.credentialVersion,
      networkGeneration,
    };
  }

  // Without an agreed side-effect-free probe, stay `unknown`: never fabricate probes to `/` or `/v1/models`.
  if (!binding.probe) {
    return {
      level: 'unknown',
      eligible: false,
      observedAt: started,
      expiresAt: started + opts.probeTtlMs,
      consecutive5xx: 0,
      bindingRevision: binding.bindingRevision,
      credentialVersion: binding.credentialVersion,
      networkGeneration,
    };
  }

  const target = resolveProviderTargetUrl(binding.baseURL, binding.probe.path);
  if (!target) {
    return {
      level: 'unavailable',
      eligible: false,
      reason: 'connect_failed',
      observedAt: started,
      expiresAt: started + opts.probeTtlMs,
      consecutive5xx: 0,
      bindingRevision: binding.bindingRevision,
      credentialVersion: binding.credentialVersion,
      networkGeneration,
    };
  }

  const method = binding.probe.method === 'HEAD' ? 'HEAD' : 'GET';
  const headers = new Headers(binding.probe.headers ?? {});
  const auth = await binding.resolveAuth?.();
  if (auth?.secret) {
    const headerName = auth.header?.trim() || 'authorization';
    const prefix = auth.prefix ?? 'Bearer ';
    headers.set(headerName, `${prefix}${auth.secret}`);
  }

  const timeoutMs = binding.probe.timeoutMs ?? opts.probeTimeoutMs;
  let response: Response;
  try {
    response = await fetchImpl(target, {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const isTimeout =
      (error as { name?: string })?.name === 'TimeoutError' ||
      (error as { name?: string })?.name === 'AbortError';
    const at = now();
    return {
      level: 'unavailable',
      eligible: false,
      reason: isTimeout ? 'probe_timeout' : 'connect_failed',
      observedAt: at,
      expiresAt: at + opts.probeTtlMs,
      consecutive5xx: 0,
      bindingRevision: binding.bindingRevision,
      credentialVersion: binding.credentialVersion,
      networkGeneration,
    };
  } finally {
    // nothing to release here
  }

  // Drain/cancel body to release socket promptly without retaining payload.
  void response.body?.cancel().catch(() => {});
  const at = now();
  const status = response.status;

  // Verify declared service identity header when configured.
  if (binding.probe.expectedServiceId) {
    const headerName = binding.probe.serviceIdHeader ?? 'x-provider-service-id';
    const actual = response.headers.get(headerName)?.trim();
    if (actual !== binding.probe.expectedServiceId) {
      return {
        level: 'unavailable',
        eligible: false,
        reason: 'identity_mismatch',
        httpStatus: status,
        observedAt: at,
        expiresAt: at + opts.probeTtlMs,
        consecutive5xx: 0,
        bindingRevision: binding.bindingRevision,
        credentialVersion: binding.credentialVersion,
        networkGeneration,
      };
    }
  }

  if (status >= 200 && status < 300) {
    return {
      level: 'healthy',
      eligible: true,
      httpStatus: status,
      observedAt: at,
      expiresAt: at + opts.probeTtlMs,
      consecutive5xx: 0,
      bindingRevision: binding.bindingRevision,
      credentialVersion: binding.credentialVersion,
      networkGeneration,
    };
  }

  if (status >= 300 && status < 400) {
    const check = validateRedirectTarget(
      binding.baseURL,
      response.headers.get('location'),
      binding.allowedRedirectOrigins,
    );
    if (!check.ok) {
      return {
        level: 'unavailable',
        eligible: false,
        reason: check.reason,
        httpStatus: status,
        observedAt: at,
        expiresAt: at + opts.probeTtlMs,
        consecutive5xx: 0,
        bindingRevision: binding.bindingRevision,
        credentialVersion: binding.credentialVersion,
        networkGeneration,
      };
    }
    return {
      level: 'degraded',
      eligible: true,
      httpStatus: status,
      observedAt: at,
      expiresAt: at + opts.probeTtlMs,
      consecutive5xx: 0,
      bindingRevision: binding.bindingRevision,
      credentialVersion: binding.credentialVersion,
      networkGeneration,
    };
  }

  if (status >= 500 && status < 600) {
    const consecutive5xx = (opts.previous?.consecutive5xx ?? 0) + 1;
    const inBackoff = consecutive5xx >= opts.degradedBackoffThreshold;
    const backoffDelay = Math.min(
      opts.degradedBackoffMs * 2 ** Math.max(0, consecutive5xx - opts.degradedBackoffThreshold),
      60_000,
    );
    return {
      level: 'degraded',
      eligible: !inBackoff,
      ...(inBackoff ? { reason: 'backoff' as const, retryAfter: at + backoffDelay } : {}),
      httpStatus: status,
      observedAt: at,
      expiresAt: at + (inBackoff ? backoffDelay : opts.probeTtlMs),
      consecutive5xx,
      bindingRevision: binding.bindingRevision,
      credentialVersion: binding.credentialVersion,
      networkGeneration,
    };
  }

  if (status === 401 || status === 403) {
    return {
      level: 'unavailable',
      eligible: false,
      reason: 'auth_rejected',
      httpStatus: status,
      observedAt: at,
      expiresAt: at + opts.probeTtlMs,
      consecutive5xx: 0,
      bindingRevision: binding.bindingRevision,
      credentialVersion: binding.credentialVersion,
      networkGeneration,
    };
  }

  if (status === 429) {
    const delayMs = parseRetryAfterMs(response.headers.get('retry-after'), at, opts.rateLimitDefaultBackoffMs);
    const retryAfter = at + delayMs;
    return {
      level: 'unavailable',
      eligible: false,
      reason: 'rate_limited',
      httpStatus: status,
      observedAt: at,
      expiresAt: retryAfter,
      retryAfter,
      consecutive5xx: 0,
      bindingRevision: binding.bindingRevision,
      credentialVersion: binding.credentialVersion,
      networkGeneration,
    };
  }

  return {
    level: 'unavailable',
    eligible: false,
    reason: status === 404 ? 'probe_not_found' : 'probe_4xx',
    httpStatus: status,
    observedAt: at,
    expiresAt: at + opts.probeTtlMs,
    consecutive5xx: 0,
    bindingRevision: binding.bindingRevision,
    credentialVersion: binding.credentialVersion,
    networkGeneration,
  };
}
