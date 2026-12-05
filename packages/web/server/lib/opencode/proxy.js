import { createProxyMiddleware } from 'http-proxy-middleware';
import { isSensitiveCredentialResponse } from './credential-boundary.js';
import { preparePluginGuiRequest, projectPluginGuiResponse } from './plugin-gui-response.js';
import { registerSessionDeliveryRoute } from './session-delivery-runtime.js';
import { stripSessionMessageNativePayload } from '../session-turn-pages/native-payload.js';

import {
  applyForwardProxyResponseHeaders,
  collectForwardProxyHeaders,
  shouldForwardProxyResponseHeader,
} from '../../proxy-headers.js';
import { createRealpathCache } from '../path-realpath-cache.js';
import { createSessionDirectoryRuntime } from './session-directory-runtime.js';
import {
  createDirectoryInstanceRecovery,
  extractDirectoryFromRequest,
  isDirectoryTurnAdmissionPath,
} from './instance-recovery-runtime.js';
import {
  runtimeContractExecutionBlockedBody,
  shouldBlockRuntimeContractExecution,
} from './runtime-contract.js';
import {
  createReasoningOutboundFilter,
  createSseBlockSplitter,
  filterSseBlock,
  projectMessagesPayloadForReasoning,
  readIncludeReasoningFromUrl,
  readIncludeReasoningQuery,
  stripIncludeReasoningParam,
} from '../event-stream/reasoning-projection.js';
import {
  isSessionArchived,
  isSessionLifecycleEventType,
  projectSessionLifecyclePayload,
  projectSessionWithStoredMap,
} from '../session-metadata/session-projection.js';

/**
 * v2 protocol mounts every JSON/SSE route under `/api`
 * (`@opencode-ai/protocol` groups). Host traffic is already `/api/*`.
 * Express `app.use('/api', …)` strips that prefix from `req.url`; put it back
 * before talking to opencode2. Passing a root `/session` path to v2 returns
 * the bundled Web UI HTML (`text/html`) and the SDK throws UnsupportedContentType.
 */
export const toUpstreamOpenCodeApiPath = (requestUrl) => {
  const raw = typeof requestUrl === 'string' ? requestUrl : '';
  if (!raw || raw === '/') return '/api';
  if (raw.startsWith('/api/') || raw === '/api' || raw.startsWith('/api?')) return raw;
  return raw.startsWith('/') ? `/api${raw}` : `/api/${raw}`;
};

export const createDirectoryQueryCanonicalizer = ({ realpath, ...cacheOptions } = {}) => {
  const realpathCache = createRealpathCache({ fallbackOnError: true, realpath, ...cacheOptions });

  return async (requestUrl) => {
    if (typeof requestUrl !== 'string' || !requestUrl.includes('directory=')) {
      return requestUrl;
    }

    const url = new URL(requestUrl, 'http://localhost');
    const directory = url.searchParams.get('directory');
    if (!directory) {
      return requestUrl;
    }

    const canonicalDirectory = await realpathCache.resolve(directory);
    if (!canonicalDirectory || canonicalDirectory === directory) {
      return requestUrl;
    }

    url.searchParams.set('directory', canonicalDirectory);
    return `${url.pathname}${url.search}`;
  };
};

export const normalizeForwardedDirectoryHeaders = (headers) => {
  const rawDirectory = headers?.['x-opencode-directory'];
  if (typeof rawDirectory !== 'string') {
    return headers;
  }

  if (headers['x-opencode-directory-encoding'] !== 'uri') {
    return headers;
  }

  try {
    headers['x-opencode-directory'] = decodeURIComponent(rawDirectory);
  } catch {
    // Leave malformed values untouched; upstream will reject invalid paths.
  }
  delete headers['x-opencode-directory-encoding'];
  return headers;
};

const waitForSseDrain = (res, signal) => new Promise((resolve) => {
  if (signal?.aborted || res.writableEnded || res.destroyed) {
    resolve();
    return;
  }

  const cleanup = () => {
    res.off?.('drain', onDone);
    res.off?.('close', onDone);
    res.off?.('error', onDone);
    signal?.removeEventListener?.('abort', onDone);
  };
  const onDone = () => {
    cleanup();
    resolve();
  };

  res.once?.('drain', onDone);
  res.once?.('close', onDone);
  res.once?.('error', onDone);
  signal?.addEventListener?.('abort', onDone, { once: true });
});

export const writeSseChunkWithBackpressure = async (res, value, signal) => {
  if (!value || value.length === 0 || signal?.aborted || res.writableEnded || res.destroyed) {
    return false;
  }

  const flushed = res.write(value);
  if (flushed !== false) {
    return true;
  }

  await waitForSseDrain(res, signal);
  return !signal?.aborted && !res.writableEnded && !res.destroyed;
};

export const createSseBoundaryTracker = () => {
  const decoder = new TextDecoder();
  let tail = '';

  const normalize = (value) => value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  return {
    observe(value) {
      const text = typeof value === 'string'
        ? value
        : decoder.decode(value, { stream: true });
      if (text.length > 0) {
        tail = `${tail}${normalize(text)}`;
        if (tail.length > 4096) {
          tail = tail.slice(-4096);
        }
      }
      return this.isAtBoundary();
    },
    isAtBoundary() {
      return tail.length === 0 || tail.endsWith('\n\n');
    },
  };
};

const SESSION_LIST_ALLOWED_FIELDS = [
  'id',
  'slug',
  'projectID',
  'workspaceID',
  'directory',
  'location',
  'subpath',
  'path',
  'parentID',
  'title',
  'agent',
  'model',
  'version',
  'time',
  'cost',
  'tokens',
  'share',
  'metadata',
  'project',
];

const sanitizeSessionListItem = (session) => {
  if (!session || typeof session !== 'object' || Array.isArray(session)) {
    return session;
  }

  const sanitized = {};
  for (const key of SESSION_LIST_ALLOWED_FIELDS) {
    if (key in session) {
      sanitized[key] = session[key];
    }
  }

  const summary = session.summary;
  if (summary && typeof summary === 'object' && !Array.isArray(summary)) {
    const summaryWithoutDiffs = { ...summary };
    delete summaryWithoutDiffs.diffs;
    sanitized.summary = summaryWithoutDiffs;
  }

  const revert = session.revert;
  if (revert && typeof revert === 'object' && !Array.isArray(revert)) {
    const revertMarker = {};
    if (typeof revert.messageID === 'string') {
      revertMarker.messageID = revert.messageID;
    }
    if (typeof revert.partID === 'string') {
      revertMarker.partID = revert.partID;
    }
    if (Object.keys(revertMarker).length > 0) {
      sanitized.revert = revertMarker;
    }
  }

  return sanitized;
};

const sanitizeSessionListPayload = (payload) => {
  if (Array.isArray(payload)) {
    return payload.map((session) => sanitizeSessionListItem(session));
  }
  if (payload && typeof payload === 'object' && Array.isArray(payload.data)) {
    return { ...payload, data: payload.data.map((session) => sanitizeSessionListItem(session)) };
  }
  return payload;
};

const sessionListRecords = (payload) => {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object' && Array.isArray(payload.data)) return payload.data;
  return null;
};

export const isInteractiveSessionRequest = (method, requestUrl) => {
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return false;
  const pathname = new URL(requestUrl || '/', 'http://yuri.local').pathname;
  return /^\/api\/session\/[^/]+(?:\/(?:message|children|todo|diff))?$/.test(pathname);
};

export const resolveSessionTurnAdmissionRequest = (req) => {
  if (req?.method !== 'POST') return null;
  const requestUrl = typeof req.originalUrl === 'string' && req.originalUrl ? req.originalUrl : req.url;
  const pathname = new URL(requestUrl || '/', 'http://yuri.local').pathname;
  const match = pathname.match(/\/session\/([^/]+)\/(?:message|prompt_async|command|shell)\/?$/i);
  if (!match) return null;
  const directory = extractDirectoryFromRequest(req);
  if (!directory) return null;
  try {
    const sessionID = decodeURIComponent(match[1]).trim();
    return sessionID ? { directory, sessionID } : null;
  } catch {
    return null;
  }
};

export const registerOpenCodeProxy = (app, deps) => {
  app.use((req, res, next) => {
    if (isSensitiveCredentialResponse(req.method, req.originalUrl || req.url)) {
      return res.status(403).json({ code: 'credential_response_refused', error: 'Provider credential values are host-only.' });
    }
    return next();
  });
  const {
    fs,
    os,
    path,
    OPEN_CODE_READY_GRACE_MS,
    LONG_REQUEST_TIMEOUT_MS,
    SSE_UPSTREAM_CONNECT_TIMEOUT_MS,
    SSE_UPSTREAM_STALL_TIMEOUT_MS,
    getRuntime,
    /** Optional DI: `{ allowMissingContract: true }` for unit factories only. */
    getRuntimeContractGateOptions = null,
    getOpenCodeAuthHeaders,
    isRequestOriginAllowed = null,
    buildOpenCodeUrl,
    ensureOpenCodeApiPrefix,
    onInteractiveSessionRequest,
    onSessionTurnAdmission,
    // OpenCode 2.x has no session-metadata update route. When the Host store is
    // wired, fold its per-session metadata onto list/detail responses so
    // clients keep reading `session.metadata` where they always did.
    getStoredSessionMetadata = null,
    subscribeGlobalUiEvent = null,
    /** Sync committed snapshot; null = not ready / unknown when store is wired. */
    getStoredSessionMetadataSync = null,
    /** Await Host metadata load before SSE fan-out (resolves ok/false, does not reject). */
    ensureSessionMetadataReady = null,
    /** Best-effort Host metadata cleanup after successful upstream session delete. */
    onSessionDeleted = null,
  } = deps;

  const approvedClientOrigins = new WeakSet();
  const fetchMetadataHeaders = ['sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user'];
  // UI/tunnel authentication already ran. Validate against Yuri's origin policy
  // before terminating browser metadata at this server-to-server boundary.
  // Unknown origins keep their metadata and remain subject to upstream rejection.
  app.use('/api', async (req, _res, next) => {
    if (req.headers.origin && fetchMetadataHeaders.some(name => req.headers[name]) && isRequestOriginAllowed) {
      try {
        if (await isRequestOriginAllowed(req)) approvedClientOrigins.add(req);
      } catch {
        // Failed approval never grants provenance translation.
      }
    }
    next();
  });
  const forwardRequestHeaders = (req) => {
    const headers = normalizeForwardedDirectoryHeaders(collectForwardProxyHeaders(req.headers, getOpenCodeAuthHeaders()));
    delete headers['x-yuri-message-projection'];
    if (approvedClientOrigins.has(req)) {
      for (const name of fetchMetadataHeaders) delete headers[name];
    }
    return headers;
  };

  const storeConfigured = typeof getStoredSessionMetadata === 'function';
  if (deps.sessionDelivery) {
    registerSessionDeliveryRoute(app, { delivery: deps.sessionDelivery, buildOpenCodeUrl, getOpenCodeAuthHeaders });
  }
  const sessionDirectories = createSessionDirectoryRuntime({ getRuntimeUrl: () => buildOpenCodeUrl('/', '') });

  const waitForHostMetadataReady = async () => {
    if (!storeConfigured) return true;
    if (typeof ensureSessionMetadataReady === 'function') {
      try {
        return await ensureSessionMetadataReady() === true;
      } catch {
        return false;
      }
    }
    // Fallback: one getAll attempt.
    try {
      await getStoredSessionMetadata();
      return true;
    } catch {
      return false;
    }
  };

  /**
   * When the Host store is wired, read failures are retryable errors — never
   * silent upstream-without-overlay (that would look like authoritative empty
   * Host state). When the store is not wired, leave upstream untouched.
   * @returns {{ status: 'unconfigured' | 'ok' | 'unavailable', stored?: object, error?: string }}
   */
  const readStoredSessionMetadata = async () => {
    if (!storeConfigured) return { status: 'unconfigured' };
    try {
      const stored = await getStoredSessionMetadata();
      if (!stored || typeof stored !== 'object') {
        return { status: 'unavailable', error: 'session metadata is unavailable' };
      }
      return { status: 'ok', stored };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'session metadata is unavailable';
      console.warn('[proxy] session metadata unavailable:', message);
      return { status: 'unavailable', error: message };
    }
  };

  const readStoredSessionMetadataSync = () => {
    if (typeof getStoredSessionMetadataSync !== 'function') {
      return storeConfigured ? null : undefined;
    }
    try {
      const stored = getStoredSessionMetadataSync();
      if (stored && typeof stored === 'object') return stored;
      return null;
    } catch {
      return null;
    }
  };

  const metadataUnavailableResponse = (res, error) => {
    res.status(503).json({
      error: error || 'session metadata is unavailable',
      code: 'session_metadata_unavailable',
      retryable: true,
    });
  };

  /**
   * Yuri's stored metadata deep-merges onto upstream create-time
   * metadata, and Host archive authority projects onto `time.archived`.
   */
  const overlaySession = (session, stored) => {
    return sessionDirectories.projectSession(stored ? projectSessionWithStoredMap(session, stored) : session);
  };

  /**
   * @returns {Promise<{ ok: true, payload: unknown } | { ok: false, error: string }>}
   */
  const overlayOwnedStateOnList = async (payload) => {
    const records = sessionListRecords(payload);
    if (!records) return { ok: true, payload };
    const meta = await readStoredSessionMetadata();
    if (meta.status === 'unconfigured') return { ok: true, payload };
    if (meta.status === 'unavailable') return { ok: false, error: meta.error || 'session metadata is unavailable' };
    const overlaid = records.map((session) => overlaySession(session, meta.stored));
    // Preserve `{ data, cursor }` (and any other list envelope fields).
    return {
      ok: true,
      payload: Array.isArray(payload) ? overlaid : { ...payload, data: overlaid },
    };
  };

  const createHostSessionSseFilter = () => ({
    projectEnvelope: sessionDirectories.projectEvent,
    projectEvent: (payload) => {
      // Transcript/message hot path stays open. Only session lifecycle frames
      // require Host authority; until the store is ready they are suppressed.
      const stored = readStoredSessionMetadataSync();
      if (storeConfigured && stored == null) {
        const type = payload?.type || payload?.payload?.type;
        if (isSessionLifecycleEventType(type)) return null;
        return payload;
      }
      if (!stored) return payload;
      return sessionDirectories.projectEvent(projectSessionLifecyclePayload(payload, (sessionId) => {
        const host = stored[sessionId];
        return host && typeof host === 'object' && !Array.isArray(host) ? host : null;
      }, { hostReady: true }));
    },
  });

  const composeSseFilters = (...filters) => {
    const active = filters.filter(Boolean);
    if (active.length === 0) return null;
    if (active.length === 1) return active[0];
    return {
      projectEnvelope: (envelope) => {
        let current = envelope;
        for (const filter of active) {
          if (filter.projectEnvelope) current = filter.projectEnvelope(current);
          if (current == null) return null;
        }
        return current;
      },
      projectEvent: (payload) => {
        let current = payload;
        for (const filter of active) {
          current = filter.projectEvent(current);
          if (current == null) return null;
        }
        return current;
      },
      dispose: () => {
        for (const filter of active) filter.dispose?.();
      },
    };
  };

  if (app.get('opencodeProxyConfigured')) {
    return;
  }

  const runtime = getRuntime();
  if (runtime.openCodePort) {
    console.log(`Setting up proxy to OpenCode on port ${runtime.openCodePort}`);
  } else {
    console.log('Setting up OpenCode API gate (OpenCode not started yet)');
  }
  app.set('opencodeProxyConfigured', true);

  const isAbortError = (error) => error?.name === 'AbortError';
  const FALLBACK_PROXY_TARGET = 'http://127.0.0.1:3902';
  const canonicalizeLocalDirectoryQuery = createDirectoryQueryCanonicalizer({
    realpath: fs?.promises?.realpath?.bind(fs.promises),
    successTtlMs: 60_000,
  });
  const canonicalizeDirectoryQuery = (value) => sessionDirectories.isLocal()
    ? canonicalizeLocalDirectoryQuery(value) : value;

  const hasParsedBodyValue = (body) => {
    if (body === undefined || body === null) return false;
    if (Buffer.isBuffer(body)) return body.length > 0;
    if (typeof body === 'string') return body.length > 0;
    if (Array.isArray(body)) return body.length > 0;
    if (typeof body === 'object') return Object.keys(body).length > 0;
    return true;
  };

  const getContentType = (proxyReq, req) => {
    const value = proxyReq.getHeader?.('content-type') ?? req.headers?.['content-type'] ?? '';
    if (Array.isArray(value)) return value[0] || '';
    return String(value || '');
  };

  const serializeUrlEncodedBody = (body) => {
    if (!body || typeof body !== 'object' || Buffer.isBuffer(body)) {
      return String(body ?? '');
    }

    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const entry of value) {
          if (entry !== undefined && entry !== null) params.append(key, String(entry));
        }
        continue;
      }
      params.append(key, String(value));
    }
    return params.toString();
  };

  const serializeParsedBody = (req, proxyReq) => {
    if (req.method === 'GET' || req.method === 'HEAD') return null;
    if (req.body === undefined || req.body === null) return null;
    const originalContentLength = Number.parseInt(req.headers?.['content-length'] || '0', 10) || 0;
    if (!hasParsedBodyValue(req.body) && originalContentLength <= 0 && !req.headers?.['transfer-encoding']) return null;

    const contentType = getContentType(proxyReq, req).toLowerCase();
    if (Buffer.isBuffer(req.body)) return req.body;
    if (contentType.includes('application/json')) return Buffer.from(JSON.stringify(req.body));
    if (contentType.includes('application/x-www-form-urlencoded')) return Buffer.from(serializeUrlEncodedBody(req.body));
    if (typeof req.body === 'string') return Buffer.from(req.body);
    return null;
  };

  const replayParsedBody = (proxyReq, req) => {
    const body = serializeParsedBody(req, proxyReq);
    if (!body) return;
    proxyReq.removeHeader('transfer-encoding');
    proxyReq.removeHeader('trailer');
    proxyReq.setHeader('content-length', String(body.length));
    proxyReq.write(body);
  };

  const normalizeProxyTarget = (candidate) => {
    if (typeof candidate !== 'string') {
      return null;
    }

    const trimmed = candidate.trim();
    if (!trimmed) {
      return null;
    }

    return trimmed.replace(/\/+$/, '');
  };

  // Keep generic proxy requests on the same upstream base URL that health checks
  // and direct fetch helpers use. This avoids split-brain state where /health
  // succeeds against an external host but /api/* still proxies to 127.0.0.1.
  const resolveProxyTarget = () => {
    try {
      const resolved = normalizeProxyTarget(buildOpenCodeUrl('/', ''));
      if (resolved) {
        return resolved;
      }
    } catch {
    }

    const runtimeState = getRuntime();
    const externalBase = normalizeProxyTarget(runtimeState.openCodeBaseUrl);
    if (externalBase) {
      return externalBase;
    }

    return FALLBACK_PROXY_TARGET;
  };

  const normalizeProxyTimeout = (value) => {
    return Number.isFinite(value) && value > 0 ? value : 4 * 60 * 1000;
  };

  const PROXY_REQUEST_TIMEOUT_MS = normalizeProxyTimeout(LONG_REQUEST_TIMEOUT_MS);
  const resolveSseTimeout = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;
  const SSE_UPSTREAM_CONNECT_TIMEOUT = resolveSseTimeout(SSE_UPSTREAM_CONNECT_TIMEOUT_MS, 15_000);
  const SSE_UPSTREAM_STALL_TIMEOUT = resolveSseTimeout(SSE_UPSTREAM_STALL_TIMEOUT_MS, 20_000);
  const PROXY_TIMEOUT_MARKER = Symbol('yuriProxyTimedOut');

  const isProxyTimeoutError = (error) => {
    const code = typeof error?.code === 'string' ? error.code : '';
    const message = typeof error?.message === 'string' ? error.message.toLowerCase() : '';
    return code === 'ETIMEDOUT'
      || code === 'ESOCKETTIMEDOUT'
      || message.includes('timeout')
      || message.includes('timed out');
  };

  const sendProxyErrorResponse = (res, statusCode) => {
    if (!res || res.headersSent || res.writableEnded || typeof res.status !== 'function') {
      return false;
    }
    res.status(statusCode).json({ error: statusCode === 504 ? 'OpenCode upstream timed out' : 'OpenCode service unavailable' });
    return true;
  };

  const applyProxyResponseDeadline = (req, res, next) => {
    const timeout = setTimeout(() => {
      req[PROXY_TIMEOUT_MARKER] = true;
      if (sendProxyErrorResponse(res, 504)) {
        res.once('finish', () => req.destroy?.());
      }
    }, PROXY_REQUEST_TIMEOUT_MS);
    timeout.unref?.();

    const clear = () => clearTimeout(timeout);
    res.once('finish', clear);
    res.once('close', clear);
    next();
  };

  const forwardSseRequest = async (req, res) => {
    // Gate session-lifecycle Host authority before attaching upstream SSE so we
    // never drop the only lifecycle frame while metadata is still unknown.
    if (storeConfigured) {
      const ready = await waitForHostMetadataReady();
      if (!ready) {
        return metadataUnavailableResponse(res, 'session metadata is unavailable');
      }
    }

    const abortController = new AbortController();
    const closeUpstream = () => abortController.abort();
    let upstream = null;
    let reader = null;
    let heartbeatTimer = null;
    let connectTimer = null;
    let stallTimer = null;
    let connectTimedOut = false;
    let writeQueue = Promise.resolve(true);
    let queuedBytes = 0;
    let unsubscribeHostEvents = null;
    const sseBoundary = createSseBoundaryTracker();
    const requestUrl = typeof req.originalUrl === 'string' && req.originalUrl.length > 0
      ? req.originalUrl
      : (typeof req.url === 'string' ? req.url : '');
    // Yuri projection control — never forwarded to OpenCode.
    const includeReasoning = readIncludeReasoningQuery(req.query)
      && readIncludeReasoningFromUrl(requestUrl);
    const reasoningFilter = includeReasoning ? null : createReasoningOutboundFilter();
    const hostSessionFilter = typeof getStoredSessionMetadataSync === 'function'
      ? createHostSessionSseFilter()
      : null;
    const outboundSseFilter = composeSseFilters(reasoningFilter, hostSessionFilter);
    // Host projections and injected events require complete SSE boundaries.
    // Without either, retain byte-identical passthrough.
    const sseSplitter = outboundSseFilter || subscribeGlobalUiEvent ? createSseBlockSplitter() : null;

    req.on('close', closeUpstream);

    const clearConnectTimer = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };
    const clearStallTimer = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };
    const resetStallTimer = () => {
      clearStallTimer();
      stallTimer = setTimeout(() => abortController.abort(), SSE_UPSTREAM_STALL_TIMEOUT);
    };

    try {
      // Strip includeReasoning before building the upstream OpenCode path.
      const strippedUrl = stripIncludeReasoningParam(requestUrl);
      const eventUrl = new URL(strippedUrl, 'http://yuri.invalid');
      const upstreamPath = `/api/event${eventUrl.search}`;
      const headers = forwardRequestHeaders(req);
      headers.accept ??= 'text/event-stream';
      headers['cache-control'] ??= 'no-cache';

      connectTimer = setTimeout(() => {
        connectTimedOut = true;
        abortController.abort();
      }, SSE_UPSTREAM_CONNECT_TIMEOUT);
      try {
        upstream = await fetch(buildOpenCodeUrl(upstreamPath, ''), {
          method: 'GET',
          headers,
          signal: abortController.signal,
        });
      } finally {
        clearConnectTimer();
      }

      res.status(upstream.status);
      applyForwardProxyResponseHeaders(upstream.headers, res);

      const contentType = upstream.headers.get('content-type') || 'text/event-stream';
      const isEventStream = contentType.toLowerCase().includes('text/event-stream');

      if (!upstream.body) {
        res.end(await upstream.text().catch(() => ''));
        return;
      }

      if (!isEventStream) {
        res.end(await upstream.text());
        return;
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
      }

      // Disable TCP Nagle's algorithm so small SSE chunks are sent immediately
      // instead of being buffered up to ~200ms by the TCP stack.
      if (res.socket && typeof res.socket.setNoDelay === 'function') {
        res.socket.setNoDelay(true);
      }

      const SSE_HEARTBEAT_INTERVAL_MS = 10_000;

      const scheduleHeartbeat = () => {
        heartbeatTimer = setTimeout(async () => {
          if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
            return;
          }
          if (!sseBoundary.isAtBoundary()) {
            scheduleHeartbeat();
            return;
          }
          const canContinue = await enqueueSseWrite(':heartbeat\n\n');
          if (canContinue) {
            scheduleHeartbeat();
          }
        }, SSE_HEARTBEAT_INTERVAL_MS);
      };

      const enqueueSseWrite = (value) => {
        if (abortController.signal.aborted) return Promise.resolve(false);
        const bytes = Buffer.byteLength(value);
        if (queuedBytes + bytes > 2 * 1024 * 1024) {
          closeUpstream();
          res.destroy();
          return Promise.resolve(false);
        }
        queuedBytes += bytes;
        writeQueue = writeQueue
          .catch(() => false)
          .then((canContinue) => {
            if (!canContinue) {
              return false;
            }
            return writeSseChunkWithBackpressure(res, value, abortController.signal);
          }).finally(() => { queuedBytes -= bytes; });
        return writeQueue;
      };

      if (subscribeGlobalUiEvent) {
        unsubscribeHostEvents = subscribeGlobalUiEvent((payload, options = {}) => {
          if (options.targetFilter && !options.targetFilter(res)) return;
          const envelope = { directory: options.directory || 'global', payload };
          const block = `data: ${JSON.stringify(envelope)}\n\n`;
          const filtered = outboundSseFilter ? filterSseBlock(block, outboundSseFilter) : block;
          if (filtered) void enqueueSseWrite(filtered).catch(closeUpstream);
        });
      }
      scheduleHeartbeat();

      reader = upstream.body.getReader();
      resetStallTimer();
      while (!abortController.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value && value.length > 0) {
          resetStallTimer();
          if (!sseSplitter) {
            // No Host projection: byte-identical passthrough.
            sseBoundary.observe(value);
            const canContinue = await enqueueSseWrite(value);
            if (!canContinue) {
              break;
            }
          } else {
            // Parse SSE blocks, apply reasoning strip + Host archive authority.
            // Preserves id/event lines and GlobalEvent wrap when unchanged.
            const blocks = sseSplitter.push(value);
            let canContinue = true;
            for (const block of blocks) {
              const filtered = outboundSseFilter ? filterSseBlock(block, outboundSseFilter) : `${block}\n\n`;
              if (!filtered) {
                continue;
              }
              sseBoundary.observe(filtered);
              canContinue = await enqueueSseWrite(filtered);
              if (!canContinue) break;
            }
            if (!canContinue) {
              break;
            }
          }
        }
      }

      if (sseSplitter) {
        for (const block of sseSplitter.finish()) {
          const filtered = outboundSseFilter ? filterSseBlock(block, outboundSseFilter) : `${block}\n\n`;
          if (filtered) {
            sseBoundary.observe(filtered);
            await enqueueSseWrite(filtered);
          }
        }
      }

      unsubscribeHostEvents?.();
      unsubscribeHostEvents = null;
      await writeQueue;
      res.end();
    } catch (error) {
      if (connectTimedOut && !res.headersSent) {
        res.status(504).json({ error: 'OpenCode upstream timed out' });
        return;
      }
      if (isAbortError(error)) {
        if (res.headersSent && !res.writableEnded) {
          res.end();
        }
        return;
      }
      console.error('[proxy] OpenCode SSE proxy error:', error?.message ?? error);
      if (!res.headersSent) {
        res.status(503).json({ error: 'OpenCode service unavailable' });
      } else {
        res.end();
      }
    } finally {
      unsubscribeHostEvents?.();
      clearConnectTimer();
      clearStallTimer();
      outboundSseFilter?.dispose?.();
      if (heartbeatTimer) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = null;
      }
      req.off('close', closeUpstream);
      try {
        if (reader) {
          await reader.cancel();
          reader.releaseLock();
        } else if (upstream?.body && !upstream.body.locked) {
          await upstream.body.cancel();
        }
      } catch {
      }
    }
  };

  const fetchSessionListPayload = async (upstreamPath, { req = null, timeoutMs = null, method = 'GET' } = {}) => {
    const headers = req
      ? {
          ...forwardRequestHeaders(req),
          accept: 'application/json',
          'accept-encoding': 'identity',
        }
      : {
          Accept: 'application/json',
          ...getOpenCodeAuthHeaders(),
          'accept-encoding': 'identity',
        };
    const upstream = await sessionDirectories.fetchSessionList(buildOpenCodeUrl(upstreamPath, ''), {
      method: method || 'GET',
      headers,
      ...(typeof timeoutMs === 'number' ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    const contentType = upstream.headers.get('content-type') || 'application/json; charset=utf-8';
    const bodyText = await upstream.text();
    const isJson = contentType.toLowerCase().includes('application/json');

    if (!isJson) {
      return { upstream, contentType, bodyText, payload: null, isJson: false };
    }

    try {
      const payload = JSON.parse(bodyText);
      return { upstream, contentType, bodyText, payload, isJson: true, parseError: null };
    } catch (parseError) {
      return { upstream, contentType, bodyText, payload: null, isJson: true, parseError };
    }
  };

  const getRequestUpstreamPath = async (req) => {
    const requestUrl = typeof req.originalUrl === 'string' && req.originalUrl.length > 0
      ? req.originalUrl
      : (typeof req.url === 'string' ? req.url : '');
    return canonicalizeDirectoryQuery(toUpstreamOpenCodeApiPath(requestUrl));
  };

  const forwardSanitizedSessionListRequest = async (req, res, next, logLabel) => {
    try {
      const upstreamPath = stripIncludeReasoningParam(await getRequestUpstreamPath(req));
      const url = new URL(upstreamPath, 'http://opencode.invalid');
      const archivedOnly = url.searchParams.get('archived') === 'true';
      if (archivedOnly) {
        // OpenCode cannot filter on Yuri-owned archive metadata. Filter the projected page below.
        url.searchParams.delete('archived');
      }
      const result = await fetchSessionListPayload(archivedOnly ? url.pathname + url.search : upstreamPath, { req });

      res.status(result.upstream.status);
      applyForwardProxyResponseHeaders(result.upstream.headers, res);

      if (!result.isJson) {
        res.setHeader('content-type', result.contentType);
        res.end(result.bodyText);
        return;
      }

      if (result.parseError || !sessionListRecords(result.payload)) {
        res.setHeader('content-type', result.contentType);
        res.end(result.bodyText);
        return;
      }

      res.setHeader('content-type', result.contentType);
      const overlaid = await overlayOwnedStateOnList(sanitizeSessionListPayload(result.payload));
      if (!overlaid.ok) {
        return metadataUnavailableResponse(res, overlaid.error);
      }
      const page = overlaid.payload;
      if (!archivedOnly) return res.json(page);
      const archived = sessionListRecords(page).filter(isSessionArchived);
      return res.json(Array.isArray(page) ? archived : { ...page, data: archived });
    } catch (error) {
      if (isAbortError(error)) {
        return;
      }
      console.error(`[proxy] OpenCode ${logLabel} proxy error:`, error?.message ?? error);
      if (!res.headersSent) {
        res.status(503).json({ error: 'OpenCode service unavailable' });
        return;
      }
      next(error);
    }
  };

  /**
   * Official session.messages list (`GET /api/session/:id/message`).
   * When includeReasoning=false, strip reasoning parts from the JSON body.
   * includeReasoning is never forwarded upstream.
   */
  const forwardSessionMessagesListRequest = async (req, res, next) => {
    try {
      const includeReasoning = readIncludeReasoningQuery(req.query);
      const upstreamPath = stripIncludeReasoningParam(await getRequestUpstreamPath(req));
      const result = await fetchSessionListPayload(upstreamPath, { req });

      res.status(result.upstream.status);
      applyForwardProxyResponseHeaders(result.upstream.headers, res);

      if (!result.isJson) {
        res.setHeader('content-type', result.contentType);
        res.end(result.bodyText);
        return;
      }

      if (result.parseError || result.payload == null) {
        res.setHeader('content-type', result.contentType);
        res.end(result.bodyText);
        return;
      }

      res.setHeader('content-type', result.contentType);
      const deferToolOutput = result.upstream.ok && req.headers['x-yuri-message-projection'] === 'compact-tool-output-v1';
      res.json(projectMessagesPayloadForReasoning(stripSessionMessageNativePayload(result.payload, deferToolOutput), includeReasoning));
    } catch (error) {
      if (isAbortError(error)) {
        return;
      }
      console.error('[proxy] OpenCode session.messages proxy error:', error?.message ?? error);
      if (!res.headersSent) {
        res.status(503).json({ error: 'OpenCode service unavailable' });
        return;
      }
      next(error);
    }
  };

  // Ensure API prefix is detected before proxying
  app.use('/api', (_req, _res, next) => {
    ensureOpenCodeApiPrefix();
    next();
  });

  // Session detail reads are user-blocking. Abort/yield the Electron-owned
  // background summary sync before this request enters the OpenCode gate so a
  // project refresh can never sit ahead of the selected conversation.
  app.use('/api', (req, _res, next) => {
    if (isInteractiveSessionRequest(req.method, req.originalUrl || req.url)) {
      onInteractiveSessionRequest?.();
    }
    const turn = resolveSessionTurnAdmissionRequest(req);
    if (turn) {
      try { onSessionTurnAdmission?.(turn); } catch { /* Admission remains client-owned and must never be blocked. */ }
    }
    next();
  });

  // Readiness gate — while OpenCode is starting/restarting, HOLD the request and
  // poll readiness instead of returning 503 immediately. A bare 503 pushes the
  // client into an exponential-backoff retry loop (500ms → 1s → …) that wastes
  // seconds of cold-start time and can fail bootstrap outright. Holding the
  // request until OpenCode is ready (typically well under a second) lets the
  // first call simply succeed. We still 503 if readiness doesn't arrive within a
  // bounded window so genuinely-down servers fail fast.
  const READINESS_HOLD_POLL_MS = 75;
  const READINESS_HOLD_MAX_MS = 6000;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const isProcessWarmingUp = (runtimeState) => {
    const waitElapsed = runtimeState.openCodeNotReadySince === 0 ? 0 : Date.now() - runtimeState.openCodeNotReadySince;
    return (
      (!runtimeState.isOpenCodeReady && (runtimeState.openCodeNotReadySince === 0 || waitElapsed < OPEN_CODE_READY_GRACE_MS)) ||
      runtimeState.isRestartingOpenCode ||
      !runtimeState.openCodePort
    );
  };

  // Process warmup keeps the existing grace window. V1 migration is separate:
  // admitTranscript=false holds with no grace until the gate admits or the
  // client cancels. After grace, a still-running migration must not next()
  // an empty session list through as an authoritative success.
  const isMigrationBlockingTranscript = (runtimeState) => (
    runtimeState?.v1Migration != null && runtimeState.v1Migration.admitTranscript !== true
  );

  const shouldHoldProxiedRequest = (runtimeState) => (
    isProcessWarmingUp(runtimeState) || isMigrationBlockingTranscript(runtimeState)
  );

  app.use('/api', async (req, res, next) => {
    if (
      req.path.startsWith('/themes/custom') ||
      req.path.startsWith('/push') ||
      req.path.startsWith('/config/agents') ||
      req.path.startsWith('/config/opencode-resolution') ||
      req.path.startsWith('/config/settings') ||
      req.path.startsWith('/config/skills') ||
      req.path === '/config/reload' ||
      req.path === '/health' ||
      req.path === '/opencode/health' ||
      req.path === '/opencode/version' ||
      req.path === '/opencode/contract' ||
      req.path === '/opencode/upgrade-status' ||
      req.path === '/opencode/upgrade' ||
      req.path === '/opencode/compatibility' ||
      req.path === '/opencode/install-required'
    ) {
      return next();
    }

    // Ticket 11: limit execution when the running serve fails contract admission.
    // Diagnostics, reads, and stop-task stay available; health success alone is not full semantics.
    // Require explicit executionAllowed === true for the *current* instance (null/pending blocks).
    // Gate again after readiness hold so initial-unknown → ready-incompatible cannot slip through.
    const pathForGate = req.originalUrl || req.url || req.path;
    const gateOptions = typeof getRuntimeContractGateOptions === 'function'
      ? getRuntimeContractGateOptions()
      : {};
    const blockedByContract = () => {
      const contract = getRuntime()?.runtimeContract;
      if (shouldBlockRuntimeContractExecution(req.method, pathForGate, contract, gateOptions)) {
        return runtimeContractExecutionBlockedBody(contract);
      }
      return null;
    };

    const earlyBlock = blockedByContract();
    if (earlyBlock) {
      return res.status(409).json(earlyBlock);
    }

    if (!shouldHoldProxiedRequest(getRuntime())) {
      const lateBlock = blockedByContract();
      if (lateBlock) {
        return res.status(409).json(lateBlock);
      }
      return next();
    }

    const processDeadline = Date.now() + Math.min(OPEN_CODE_READY_GRACE_MS, READINESS_HOLD_MAX_MS);
    while (true) {
      // Client gave up (closed/aborted) — stop holding.
      if (res.writableEnded || req.aborted) return;
      const runtimeState = getRuntime();
      if (!shouldHoldProxiedRequest(runtimeState)) {
        // Re-evaluate after wait: startup may have published incompatible/pending.
        const afterHoldBlock = blockedByContract();
        if (afterHoldBlock) {
          return res.status(409).json(afterHoldBlock);
        }
        return next();
      }
      if (!isMigrationBlockingTranscript(runtimeState) && Date.now() >= processDeadline) {
        break;
      }
      await sleep(READINESS_HOLD_POLL_MS);
    }

    if (!res.headersSent) {
      res.status(503).json({
        error: 'OpenCode is restarting',
        restarting: true,
      });
    }
  });

  // Windows: session merge for cross-directory session listing
  if (process.platform === 'win32') {
    app.get('/api/session', async (req, res, next) => {
      const rawUrl = req.originalUrl || req.url || '';
      // Archived lists need the upstream cursor, which the legacy merge does not provide.
      if (rawUrl.includes('directory=') || new URL(rawUrl, 'http://opencode.invalid').searchParams.get('archived') === 'true') return next();

      const fetchWindowsSessionList = async (sessionPath) => {
        const result = await fetchSessionListPayload(sessionPath, { req, timeoutMs: 10000 });
        if (!result.upstream.ok || !Array.isArray(result.payload)) return null;
        return sanitizeSessionListPayload(result.payload);
      };

      try {
        const globalSessions = await fetchWindowsSessionList('/session').catch((error) => {
          console.log(`[SessionMerge] Global session list failed: ${error.message}`);
          return null;
        });

        const settingsPath = path.join(os.homedir(), '.config', 'yuri', 'settings.json');
        let projectDirs = [];
        try {
          const settingsRaw = fs.readFileSync(settingsPath, 'utf8');
          const settings = JSON.parse(settingsRaw);
          projectDirs = (settings.projects || [])
            .map((project) => (typeof project?.path === 'string' ? project.path.trim() : ''))
            .filter(Boolean);
        } catch {
        }

        const seen = new Set(
          (globalSessions || [])
            .map((session) => (session && typeof session.id === 'string' ? session.id : null))
            .filter((id) => typeof id === 'string')
        );
        const extraSessions = [];
        let successfulProjectReads = 0;
        for (const dir of projectDirs) {
          const candidates = Array.from(new Set([
            dir,
            dir.replace(/\\/g, '/'),
            dir.replace(/\//g, '\\'),
          ]));
          for (const candidateDir of candidates) {
            const encoded = encodeURIComponent(candidateDir);
            try {
              const dirSessions = await fetchWindowsSessionList(`/session?directory=${encoded}`);
              if (dirSessions) {
                successfulProjectReads += 1;
              }
              for (const session of dirSessions || []) {
                const id = session && typeof session.id === 'string' ? session.id : null;
                if (id && !seen.has(id)) {
                  seen.add(id);
                  extraSessions.push(session);
                }
              }
            } catch {
            }
          }
        }

        if (!globalSessions && successfulProjectReads === 0) {
          return res.status(504).json({ error: 'OpenCode session list timed out' });
        }

        const merged = [...(globalSessions || []), ...extraSessions];
        merged.sort((a, b) => {
          const aTime = a && typeof a.time_updated === 'number' ? a.time_updated : 0;
          const bTime = b && typeof b.time_updated === 'number' ? b.time_updated : 0;
          return bTime - aTime;
        });
        console.log(`[SessionMerge] ${globalSessions?.length || 0} global + ${extraSessions.length} extra = ${merged.length} total`);
        const overlaid = await overlayOwnedStateOnList(sanitizeSessionListPayload(merged));
        if (!overlaid.ok) {
          return metadataUnavailableResponse(res, overlaid.error);
        }
        return res.json(overlaid.payload);
      } catch (error) {
        console.log(`[SessionMerge] Error: ${error.message}`);
        return res.status(500).json({ error: error.message || 'Failed to merge Windows sessions' });
      }
    });
  }

  app.get('/api/session', (req, res, next) => {
    return forwardSanitizedSessionListRequest(req, res, next, 'session.list');
  });

  // One session: the same metadata overlay as the list, so a detail read agrees
  // with the list it came from. Everything else about the record is forwarded
  // untouched. Without a store, fall through to the generic proxy.
  app.get('/api/session/:sessionID', async (req, res, next) => {
    if (!storeConfigured) return next();
    // Nested routes (message, children, …) are registered separately; Express
    // still matches this pattern for bare session ids only when no further
    // segment is present — but be defensive if a child path slips through.
    if (req.path.includes('/message') || String(req.params.sessionID || '').includes('/')) {
      return next();
    }
    try {
      const upstreamPath = await getRequestUpstreamPath(req);
      const result = await fetchSessionListPayload(upstreamPath, { req });

      const record = result.isJson && !result.parseError ? result.payload : null;
      const session = record && typeof record === 'object' && !Array.isArray(record)
        ? (record.data && typeof record.data === 'object' && !Array.isArray(record.data) ? record.data : record)
        : null;
      if (!session || typeof session.id !== 'string') {
        res.status(result.upstream.status);
        applyForwardProxyResponseHeaders(result.upstream.headers, res);
        res.setHeader('content-type', result.contentType);
        res.end(result.bodyText);
        return;
      }

      const meta = await readStoredSessionMetadata();
      if (meta.status === 'unavailable') {
        return metadataUnavailableResponse(res, meta.error);
      }

      res.status(result.upstream.status);
      applyForwardProxyResponseHeaders(result.upstream.headers, res);
      res.setHeader('content-type', result.contentType);

      if (meta.status === 'unconfigured') {
        res.end(result.bodyText);
        return;
      }

      const overlaid = overlaySession(session, meta.stored);
      res.json(record.data && typeof record.data === 'object' && !Array.isArray(record.data)
        ? { ...record, data: overlaid }
        : overlaid);
    } catch (error) {
      if (isAbortError(error)) return;
      console.error('[proxy] OpenCode session.get proxy error:', error?.message ?? error);
      if (!res.headersSent) {
        res.status(503).json({ error: 'OpenCode service unavailable' });
        return;
      }
      next(error);
    }
  });

  // Successful upstream delete → idempotent Host metadata cleanup. Failures are
  // observable (logged) and compensated by session.deleted event ingest.
  app.delete('/api/session/:sessionID', async (req, res, next) => {
    if (typeof onSessionDeleted !== 'function') return next();
    const sessionID = typeof req.params?.sessionID === 'string' ? req.params.sessionID.trim() : '';
    if (!sessionID || sessionID.includes('/')) return next();
    try {
      const upstreamPath = await getRequestUpstreamPath(req);
      const result = await fetchSessionListPayload(upstreamPath, {
        req,
        method: 'DELETE',
      });
      res.status(result.upstream.status);
      applyForwardProxyResponseHeaders(result.upstream.headers, res);
      res.setHeader('content-type', result.contentType || 'application/json');
      if (result.upstream.status >= 200 && result.upstream.status < 300) {
        try {
          const cleanup = onSessionDeleted(sessionID);
          if (cleanup && typeof cleanup.catch === 'function') {
            cleanup.catch((error) => {
              console.warn('[proxy] session metadata cleanup after delete failed (retry via event):', error?.message ?? error);
            });
          }
        } catch (error) {
          console.warn('[proxy] session metadata cleanup after delete failed (retry via event):', error?.message ?? error);
        }
      }
      // Upstream failure keeps Host metadata (do not cleanup).
      res.end(result.bodyText);
    } catch (error) {
      if (isAbortError(error)) return;
      console.error('[proxy] OpenCode session.delete proxy error:', error?.message ?? error);
      if (!res.headersSent) {
        res.status(503).json({ error: 'OpenCode service unavailable' });
        return;
      }
      next(error);
    }
  });

  // Official session.messages list (not exact message — that is owned by
  // session-turn-pages and registered before this proxy).
  app.get('/api/session/:sessionID/message', (req, res, next) => {
    return forwardSessionMessagesListRequest(req, res, next);
  });
  app.get('/api/session/:sessionID/context', (req, res, next) => {
    return forwardSessionMessagesListRequest(req, res, next);
  });

  app.get('/api/global/event', forwardSseRequest);
  app.get('/api/event', forwardSseRequest);

  app.get('/api/experimental/session', (req, res, next) => {
    return forwardSanitizedSessionListRequest(req, res, next, 'experimental.session');
  });

  // Generic proxy for non-SSE OpenCode API routes.
  const apiProxy = createProxyMiddleware({
    target: resolveProxyTarget(),
    changeOrigin: true,
    // Express already stripped the `/api` mount. Restore it so v2 receives
    // `/api/agent` rather than `/agent` (which serves the Web UI HTML).
    pathRewrite: (pathValue) => toUpstreamOpenCodeApiPath(pathValue),
    timeout: PROXY_REQUEST_TIMEOUT_MS,
    proxyTimeout: PROXY_REQUEST_TIMEOUT_MS,
    // Dynamic target — port can change after restart
    router: () => resolveProxyTarget(),
    on: {
      proxyReq: (proxyReq, req) => {
        if (approvedClientOrigins.has(req)) {
          for (const name of fetchMetadataHeaders) proxyReq.removeHeader(name);
        }
        // Inject OpenCode auth headers
        const authHeaders = getOpenCodeAuthHeaders();
        if (authHeaders.Authorization) {
          proxyReq.setHeader('Authorization', authHeaders.Authorization);
        }

        if (req.headers?.['x-opencode-directory-encoding'] === 'uri') {
          const rawDirectory = req.headers['x-opencode-directory'];
          if (typeof rawDirectory === 'string') {
            try {
              proxyReq.setHeader('x-opencode-directory', decodeURIComponent(rawDirectory));
            } catch {
              proxyReq.setHeader('x-opencode-directory', rawDirectory);
            }
          }
          proxyReq.removeHeader?.('x-opencode-directory-encoding');
        }

        // Defensive: request identity encoding from upstream OpenCode.
        // This avoids compressed-body/header mismatches in multi-proxy setups.
        proxyReq.setHeader('accept-encoding', 'identity');

        replayParsedBody(proxyReq, req);
      },
      proxyRes: (proxyRes) => {
        for (const key of Object.keys(proxyRes.headers || {})) {
          if (!shouldForwardProxyResponseHeader(key)) {
            delete proxyRes.headers[key];
          }
        }
      },
      error: (err, req, res) => {
        console.error('[proxy] OpenCode proxy error:', err.message);
        if (req?.[PROXY_TIMEOUT_MARKER]) {
          return;
        }
        const statusCode = isProxyTimeoutError(err) ? 504 : 503;
        sendProxyErrorResponse(res, statusCode);
      },
    },
  });

  // Best-effort fallback for stale clients still sending symlink paths.
  // Settings and project selection normalize at source; this cached async path
  // avoids blocking the proxy hot path on every directory-scoped request.
  app.use('/api', async (req, _res, next) => {
    try {
      const rewrittenUrl = await canonicalizeDirectoryQuery(req.url);
      if (rewrittenUrl !== req.url) {
        req.url = rewrittenUrl;
      }
    } catch {
      // Pass through as-is if URL parsing or realpath resolution fails.
    }
    next();
  });

  // Recover poisoned OpenCode directory instances before turn admission.
  // A stuck instance still accepts prompt_async (204) but aborts the turn
  // immediately with MessageAbortedError before process starts; MCP probe
  // returns 503. Dispose recreates a healthy instance on the next request.
  const directoryInstanceRecovery = createDirectoryInstanceRecovery({
    buildOpenCodeUrl,
    getOpenCodeAuthHeaders,
  });
  app.use('/api', async (req, _res, next) => {
    if (req.method !== 'POST' || !isDirectoryTurnAdmissionPath(req.path || req.url || '')) {
      return next();
    }
    const directory = extractDirectoryFromRequest(req);
    if (!directory) return next();
    try {
      await directoryInstanceRecovery.ensureHealthy(directory);
    } catch {
      // Admission must still proceed; recovery is best-effort.
    }
    return next();
  });

  app.use('/api', applyProxyResponseDeadline);
  app.use('/api', async (req, res, next) => {
    if (req.method !== 'GET' || req.path !== '/plugin/gui') return next();
    const upstreamPath = toUpstreamOpenCodeApiPath(req.url);
    const gui = preparePluginGuiRequest(req.method, upstreamPath, forwardRequestHeaders(req));
    if (!gui) return next();

    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort);
    res.once('close', abort);
    try {
      const upstream = await fetch(buildOpenCodeUrl(upstreamPath, ''), {
        method: req.method, headers: gui.headers, signal: controller.signal, redirect: 'manual',
      });
      const response = await projectPluginGuiResponse(upstream, gui.revision);
      const body = Buffer.from(await response.arrayBuffer());
      if (res.writableEnded || res.destroyed) return;
      res.status(response.status);
      applyForwardProxyResponseHeaders(response.headers, res);
      res.end(body);
    } catch (error) {
      if (!controller.signal.aborted && !req[PROXY_TIMEOUT_MARKER]) {
        sendProxyErrorResponse(res, isProxyTimeoutError(error) ? 504 : 503);
      }
    } finally {
      req.off('aborted', abort);
      res.off('close', abort);
    }
  });
  const GLOBAL_FALLBACK_CATALOG_PATHS = new Set(['/agent', '/command', '/config']);
  app.use('/api', async (req, res, next) => {
    if (req.method !== 'GET' || !GLOBAL_FALLBACK_CATALOG_PATHS.has(req.path)) return next();
    const upstreamPath = toUpstreamOpenCodeApiPath(req.url);
    const parsedUrl = new URL(upstreamPath, 'http://opencode.invalid');
    const headers = forwardRequestHeaders(req);
    const hasDirectoryScope = parsedUrl.searchParams.has('location[directory]')
      || parsedUrl.searchParams.has('directory')
      || Boolean(headers['x-opencode-directory']);
    if (!hasDirectoryScope) return next();

    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort);
    res.once('close', abort);
    try {
      let response = await fetch(buildOpenCodeUrl(upstreamPath, ''), {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'manual',
      });
      let body = Buffer.from(await response.arrayBuffer());
      if (response.status === 404) {
        let isLocationNotFound = false;
        try {
          const parsed = JSON.parse(body.toString('utf8'));
          isLocationNotFound = parsed?._tag === 'LocationNotFoundError';
        } catch {
          // Non-JSON 404 keeps the original upstream response.
        }
        if (isLocationNotFound) {
          parsedUrl.searchParams.delete('location[directory]');
          parsedUrl.searchParams.delete('directory');
          const globalPath = `${parsedUrl.pathname}${parsedUrl.search}`;
          const globalHeaders = { ...headers };
          delete globalHeaders['x-opencode-directory'];
          delete globalHeaders['x-opencode-directory-encoding'];
          response = await fetch(buildOpenCodeUrl(globalPath, ''), {
            method: 'GET',
            headers: globalHeaders,
            signal: controller.signal,
            redirect: 'manual',
          });
          body = Buffer.from(await response.arrayBuffer());
        }
      }
      if (res.writableEnded || res.destroyed) return;
      res.status(response.status);
      applyForwardProxyResponseHeaders(response.headers, res);
      res.end(body);
    } catch (error) {
      if (!controller.signal.aborted && !req[PROXY_TIMEOUT_MARKER]) {
        sendProxyErrorResponse(res, isProxyTimeoutError(error) ? 504 : 503);
      }
    } finally {
      req.off('aborted', abort);
      res.off('close', abort);
    }
  });
  app.use('/api', apiProxy);
};
