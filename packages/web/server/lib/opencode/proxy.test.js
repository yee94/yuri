import express from 'express';
import request from 'supertest';
import { createGlobalUiEventBroadcaster } from '../event-stream/runtime.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { createRequestSecurityRuntime } from '../security/request-security.js';
import { createUiAuth } from '../ui-auth/ui-auth.js';

import {
  createDirectoryQueryCanonicalizer,
  isInteractiveSessionRequest,
  normalizeForwardedDirectoryHeaders,
  registerOpenCodeProxy,
  resolveSessionTurnAdmissionRequest,
  toUpstreamOpenCodeApiPath,
} from './proxy.js';

describe('toUpstreamOpenCodeApiPath', () => {
  it('keeps v2 /api paths and restores the prefix Express strips at the /api mount', () => {
    expect(toUpstreamOpenCodeApiPath('/api/agent')).toBe('/api/agent');
    expect(toUpstreamOpenCodeApiPath('/api/session?directory=/repo')).toBe('/api/session?directory=/repo');
    expect(toUpstreamOpenCodeApiPath('/api')).toBe('/api');
    expect(toUpstreamOpenCodeApiPath('/agent')).toBe('/api/agent');
    expect(toUpstreamOpenCodeApiPath('/session/ses_1/message')).toBe('/api/session/ses_1/message');
    expect(toUpstreamOpenCodeApiPath('/')).toBe('/api');
    expect(toUpstreamOpenCodeApiPath('')).toBe('/api');
  });
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const readyRuntime = () => ({
  isOpenCodeReady: true,
  openCodeNotReadySince: 0,
  isRestartingOpenCode: false,
  openCodePort: 4096,
  openCodeBaseUrl: 'http://127.0.0.1:4096',
});

const mountProxy = (options = {}) => {
  const app = express();
  const { beforeProxy, ...proxyOptions } = options;
  beforeProxy?.(app);
  // Fresh app each time — registerOpenCodeProxy guards on app setting.
  registerOpenCodeProxy(app, {
    fs: { promises: { realpath: async (v) => v } },
    os: {},
    path: {},
    OPEN_CODE_READY_GRACE_MS: 1000,
    LONG_REQUEST_TIMEOUT_MS: 60_000,
    SSE_UPSTREAM_CONNECT_TIMEOUT_MS: 5_000,
    SSE_UPSTREAM_STALL_TIMEOUT_MS: 5_000,
    getRuntime: readyRuntime,
    getOpenCodeAuthHeaders: () => ({}),
    buildOpenCodeUrl: (path) => `http://127.0.0.1:4096${path}`,
    ensureOpenCodeApiPrefix: () => {},
    ...proxyOptions,
  });
  return app;
};

it.each([{ title: '远程会话' }, {}])('forwards a parsed streamed session creation body %j to OpenCode', async body => {
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ path: req.url, body: JSON.parse(bytes), length: Number(req.headers['content-length']) }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const port = upstream.address().port;
  const base = `http://127.0.0.1:${port}`;
  const app = mountProxy({
    beforeProxy: app => app.use(express.json()),
    getRuntime: () => ({ ...readyRuntime(), openCodeBaseUrl: base, openCodePort: port, runtimeContract: { executionAllowed: true } }),
    buildOpenCodeUrl: path => `${base}${path}`,
  });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  try {
    const encoded = JSON.stringify(body);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, duplex: 'half',
      body: Readable.from([encoded.slice(0, 1), encoded.slice(1)]),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ path: '/api/session', body, length: Buffer.byteLength(encoded) });
  } finally {
    await Promise.all([server, upstream].map(listener => new Promise(resolve => listener.close(resolve))));
  }
});

describe('missing-directory catalog fallback', () => {
  const withUpstream = async (handler, run) => {
    const seen = [];
    const upstream = createServer((req, res) => {
      seen.push({ url: req.url, directory: req.headers['x-opencode-directory'] });
      handler(req, res);
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const port = upstream.address().port;
    const base = `http://127.0.0.1:${port}`;
    const app = mountProxy({
      getRuntime: () => ({ ...readyRuntime(), openCodeBaseUrl: base, openCodePort: port }),
      buildOpenCodeUrl: path => `${base}${path}`,
    });
    try {
      await run(app, seen);
    } finally {
      await new Promise(resolve => upstream.close(resolve));
    }
  };

  it('retries GET /api/agent globally when OpenCode reports LocationNotFoundError', async () => {
    await withUpstream((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url.includes('location%5Bdirectory%5D') || req.url.includes('location[directory]')) {
        res.statusCode = 404;
        res.end(JSON.stringify({ _tag: 'LocationNotFoundError', message: 'Location not found' }));
        return;
      }
      res.end(JSON.stringify({ data: [{ id: 'build', name: 'Build' }] }));
    }, async (app, seen) => {
      const response = await request(app)
        .get('/api/agent?location%5Bdirectory%5D=%2Fdeleted%2Fworktree')
        .expect(200);
      expect(response.body.data[0].id).toBe('build');
      expect(seen).toHaveLength(2);
      expect(seen[1].url).toBe('/api/agent');
    });
  });

  it('keeps non-location 404 responses and does not retry', async () => {
    await withUpstream((_req, res) => {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ _tag: 'NotFoundError' }));
    }, async (app, seen) => {
      await request(app).get('/api/command?location%5Bdirectory%5D=%2Frepo').expect(404);
      expect(seen).toHaveLength(1);
    });
  });
});

describe('approved client provenance at the upstream boundary', () => {
  it.each(['/api/session/ses_1/message', '/api/agent', '/api/event', '/api/plugin/gui?id=fixture'])(
    'accepts approved native clients without relaxing auth or unknown-origin rejection on %s', async (route) => {
      const seen = [];
      const originalMetadata = [];
      const upstream = createServer((req, res) => {
        seen.push({ origin: req.headers.origin, site: req.headers['sec-fetch-site'],
          dest: req.headers['sec-fetch-dest'], user: req.headers['sec-fetch-user'], auth: req.headers.authorization });
        if (req.headers.origin && req.headers['sec-fetch-site'] === 'cross-site') {
          res.writeHead(403, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Cross-site requests to the API are not allowed' }));
        }
        if (req.headers.authorization !== 'Basic upstream-fixture') {
          res.writeHead(401);
          return res.end();
        }
        res.writeHead(200, { 'content-type': route === '/api/event' ? 'text/event-stream' : 'application/json' });
        res.end(route === '/api/event' ? 'data: {"type":"server.connected"}\n\n' : '[]');
      });
      await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${upstream.address().port}`;
      const security = createRequestSecurityRuntime({ readSettingsFromDiskMigrated: async () => ({}) });
      const auth = createUiAuth({
        requireClientAuth: true,
        clientAuthController: { authenticateBearerToken: async token => token === 'fixture-client'
          ? { ok: true, clientId: 'fixture-client' } : null },
      });
      const app = mountProxy({
        beforeProxy: app => app.use('/api', auth.requireAuth, (req, res, next) => {
          const names = ['origin', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user'];
          const snapshot = () => Object.fromEntries(names.map(name => [name, req.headers[name]]));
          const before = snapshot();
          res.on('finish', () => originalMetadata.push({ before, after: snapshot() }));
          next();
        }),
        isRequestOriginAllowed: security.isRequestOriginAllowed,
        getRuntime: () => ({ ...readyRuntime(), openCodeBaseUrl: base, openCodePort: upstream.address().port }),
        buildOpenCodeUrl: path => `${base}${path}`,
        getOpenCodeAuthHeaders: () => ({ Authorization: 'Basic upstream-fixture' }),
      });
      try {
        for (const origin of ['capacitor://localhost', 'https://localhost', 'yuri-ui://app']) {
          const response = await request(app).get(route).set({ origin, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', 'sec-fetch-user': '?1', authorization: 'Bearer fixture-client' });
          expect(response.status).toBe(200);
          expect(seen.at(-1)).toEqual({ origin, site: undefined, dest: undefined, user: undefined, auth: 'Basic upstream-fixture' });
          expect(originalMetadata.at(-1).after).toEqual(originalMetadata.at(-1).before);
          expect(originalMetadata.at(-1).after['sec-fetch-site']).toBe('cross-site');
        }
        const denied = await request(app).get(route).set({ origin: 'https://untrusted.invalid', 'sec-fetch-site': 'cross-site', authorization: 'Bearer fixture-client' });
        expect(denied.status).toBe(403);
        expect(seen.at(-1).site).toBe('cross-site');
        await request(app).get(route).set({ host: 'yuri.example', origin: 'http://yuri.example', 'sec-fetch-site': 'same-origin', authorization: 'Bearer fixture-client' }).expect(200);
        await request(app).get(route).set({ host: 'yuri.example', origin: 'http://yuri.example.attacker.invalid', 'sec-fetch-site': 'cross-site', authorization: 'Bearer fixture-client' }).expect(403);
        const before = seen.length;
        await request(app).get(route).set({ origin: 'capacitor://localhost', 'sec-fetch-site': 'cross-site', authorization: 'Bearer invalid-fixture' }).expect(401);
        expect(seen).toHaveLength(before);
        const unavailablePolicy = mountProxy({
          isRequestOriginAllowed: async () => { throw Error('policy unavailable'); },
          getRuntime: () => ({ ...readyRuntime(), openCodeBaseUrl: base, openCodePort: upstream.address().port }),
          buildOpenCodeUrl: path => `${base}${path}`,
          getOpenCodeAuthHeaders: () => ({ Authorization: 'Basic upstream-fixture' }),
        });
        await request(unavailablePolicy).get(route).set({ origin: 'capacitor://localhost', 'sec-fetch-site': 'cross-site' }).expect(403);
        expect(seen.at(-1).site).toBe('cross-site');
        const missingPolicy = mountProxy({
          getRuntime: () => ({ ...readyRuntime(), openCodeBaseUrl: base, openCodePort: upstream.address().port }),
          buildOpenCodeUrl: path => `${base}${path}`,
          getOpenCodeAuthHeaders: () => ({ Authorization: 'Basic upstream-fixture' }),
        });
        await request(missingPolicy).get(route).set({ origin: 'capacitor://localhost', 'sec-fetch-site': 'cross-site' }).expect(403);
        expect(seen.at(-1).site).toBe('cross-site');
      } finally {
        auth.dispose();
        upstream.closeAllConnections();
        await new Promise(resolve => upstream.close(resolve));
      }
    },
  );
});

describe('credential response boundary', () => {
  it.each(['/api/credential', '/api/credential/', '/api/%63redential?directory=/repo'])('refuses raw credential list %s before upstream', async (path) => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;
    const response = await request(mountProxy()).get(path).expect(403);
    expect(response.body.code).toBe('credential_response_refused');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('refuses credential create replies which echo values', async () => {
    await request(mountProxy()).post('/api/credential').send({}).expect(403);
  });
});

const sseBody = (blocks) => {
  const encoder = new TextEncoder();
  const text = blocks.join('');
  let sent = false;
  return {
    getReader() {
      return {
        async read() {
          if (sent) return { done: true, value: undefined };
          sent = true;
          return { done: false, value: encoder.encode(text) };
        },
        async cancel() {},
        releaseLock() {},
      };
    },
    async cancel() {},
  };
};

describe('Host events on proxied SSE', () => {
  it.each(['/api/event', '/api/global/event'])('delivers Host updates between complete upstream frames on %s and unsubscribes', async (route) => {
    const broadcast = createGlobalUiEventBroadcaster({ sseClients: new Set(), wsClients: new Set(), writeSseEvent() {} });
    const unsubscribe = vi.fn();
    const subscribeGlobalUiEvent = (emit) => {
      const remove = broadcast.subscribe(emit);
      return () => { remove(); unsubscribe(); };
    };
    const upstream = { type: 'session.execution.started', data: { sessionID: 's' } };
    const title = { type: 'session.updated', properties: { info: { id: 's', title: 'Updated', time: { created: 1, updated: 2 } } } };
    const metadata = { type: 'yuri:session-metadata', properties: { sessionID: 's', metadata: { yuri: { titleRefresh: { isGenerating: false } } } } };
    const text = `data: ${JSON.stringify(upstream)}\n\n`;
    let step = 0;
    globalThis.fetch = vi.fn(async () => ({ status: 200, headers: new Headers({ 'content-type': 'text/event-stream' }), body: { getReader: () => ({
      read: async () => {
        step += 1;
        if (step === 1) return { done: false, value: new TextEncoder().encode(text.slice(0, 18)) };
        if (step === 2) {
          broadcast(title, { directory: '/repo' });
          broadcast(metadata, { directory: '/repo' });
          return { done: false, value: new TextEncoder().encode(text.slice(18)) };
        }
        return { done: true };
      }, cancel: async () => {}, releaseLock() {},
    }) } }));
    const response = await request(mountProxy({ subscribeGlobalUiEvent })).get(route).expect(200);
    expect(new URL(globalThis.fetch.mock.calls[0][0]).pathname).toBe('/api/event');
    const events = response.text.trim().split('\n\n').map((block) => JSON.parse(block.slice(6)));
    expect(events).toEqual([{ directory: '/repo', payload: title }, { directory: '/repo', payload: metadata }, upstream]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('createDirectoryQueryCanonicalizer', () => {
  it('canonicalizes directory query params and preserves other params', async () => {
    const canonicalize = createDirectoryQueryCanonicalizer({
      realpath: async (value) => value === '/link/project' ? '/real/project' : value,
    });

    await expect(canonicalize('/session?foo=1&directory=/link/project&bar=2'))
      .resolves.toBe('/session?foo=1&directory=%2Freal%2Fproject&bar=2');
  });

  it('caches directory realpath lookups', async () => {
    let calls = 0;
    const canonicalize = createDirectoryQueryCanonicalizer({
      realpath: async () => {
        calls += 1;
        return '/real/project';
      },
    });

    await expect(canonicalize('/session?directory=/link/project')).resolves.toBe('/session?directory=%2Freal%2Fproject');
    await expect(canonicalize('/session?directory=/link/project')).resolves.toBe('/session?directory=%2Freal%2Fproject');
    expect(calls).toBe(1);
  });

  it('deduplicates concurrent directory realpath lookups', async () => {
    let calls = 0;
    let release = () => undefined;
    const pending = new Promise((resolve) => {
      release = () => resolve('/real/project');
    });
    const canonicalize = createDirectoryQueryCanonicalizer({
      realpath: async () => {
        calls += 1;
        return pending;
      },
    });

    const first = canonicalize('/session?directory=/link/project');
    const second = canonicalize('/session?directory=/link/project');
    await Promise.resolve();

    expect(calls).toBe(1);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([
      '/session?directory=%2Freal%2Fproject',
      '/session?directory=%2Freal%2Fproject',
    ]);
  });

  it('falls back to the original URL when realpath fails', async () => {
    const canonicalize = createDirectoryQueryCanonicalizer({
      realpath: async () => {
        throw new Error('missing');
      },
    });

    await expect(canonicalize('/session?foo=1&directory=/missing/project'))
      .resolves.toBe('/session?foo=1&directory=/missing/project');
  });

  it('leaves URLs without directory params unchanged', async () => {
    const canonicalize = createDirectoryQueryCanonicalizer({
      realpath: async () => '/real/project',
    });

    await expect(canonicalize('/session?foo=1')).resolves.toBe('/session?foo=1');
  });
});

describe('normalizeForwardedDirectoryHeaders', () => {
  it('decodes marked directory headers before forwarding to OpenCode', () => {
    const headers = normalizeForwardedDirectoryHeaders({
      'x-opencode-directory': encodeURIComponent('/Users/example/project'),
      'x-opencode-directory-encoding': 'uri',
    });

    expect(headers).toEqual({
      'x-opencode-directory': '/Users/example/project',
    });
  });

  it('preserves unmarked percent sequences from direct clients', () => {
    const headers = normalizeForwardedDirectoryHeaders({
      'x-opencode-directory': '/Users/example/project%20literal',
    });

    expect(headers).toEqual({
      'x-opencode-directory': '/Users/example/project%20literal',
    });
  });
});

describe('isInteractiveSessionRequest', () => {
  it('prioritizes selected-session detail and message reads', () => {
    expect(isInteractiveSessionRequest('GET', '/api/session/ses_1')).toBe(true);
    expect(isInteractiveSessionRequest('GET', '/api/session/ses_1/message?limit=30')).toBe(true);
    expect(isInteractiveSessionRequest('GET', '/api/session/ses_1/children')).toBe(true);
  });

  it('prioritizes session mutations but not background session lists', () => {
    expect(isInteractiveSessionRequest('GET', '/api/session?roots=true&limit=20')).toBe(false);
    expect(isInteractiveSessionRequest('POST', '/api/session/ses_1/message')).toBe(true);
  });
});

describe('resolveSessionTurnAdmissionRequest', () => {
  it('recognizes direct client turn endpoints with a directory scope', () => {
    expect(resolveSessionTurnAdmissionRequest({ method: 'POST', originalUrl: '/api/session/ses_1/message?directory=%2Frepo', query: { directory: '/repo' } })).toEqual({ directory: '/repo', sessionID: 'ses_1' });
    expect(resolveSessionTurnAdmissionRequest({ method: 'POST', url: '/session/ses%2F2/prompt_async', headers: { 'x-opencode-directory': '%2Frepo', 'x-opencode-directory-encoding': 'uri' } })).toEqual({ directory: '/repo', sessionID: 'ses/2' });
  });

  it('ignores reads, unrelated routes, and unscoped admissions', () => {
    expect(resolveSessionTurnAdmissionRequest({ method: 'GET', url: '/api/session/ses_1/message', query: { directory: '/repo' } })).toBeNull();
    expect(resolveSessionTurnAdmissionRequest({ method: 'POST', url: '/api/session', query: { directory: '/repo' } })).toBeNull();
    expect(resolveSessionTurnAdmissionRequest({ method: 'POST', url: '/api/session/ses_1/message' })).toBeNull();
  });
});

describe('registerOpenCodeProxy runtime contract gate (ticket 11)', () => {
  it('blocks execution paths when runtime contract denies execution', async () => {
    const app = express();
    registerOpenCodeProxy(app, {
      fs: { promises: { realpath: async (v) => v } },
      os: {},
      path: {},
      OPEN_CODE_READY_GRACE_MS: 12_000,
      LONG_REQUEST_TIMEOUT_MS: 60_000,
      getRuntime: () => ({
        openCodePort: 4096,
        isOpenCodeReady: true,
        openCodeNotReadySince: 0,
        isRestartingOpenCode: false,
        runtimeContract: {
          executionAllowed: false,
          phase: 'incompatible',
          reasons: ['below-min-verified'],
          serveVersion: '2.0.5',
          minVerifiedVersion: '2.0.12',
        },
      }),
      getOpenCodeAuthHeaders: () => ({}),
      buildOpenCodeUrl: (pathname) => `http://opencode.test${pathname}`,
      ensureOpenCodeApiPrefix: () => {},
      getUiNotificationClients: () => [],
    });

    const response = await request(app)
      .post('/api/session/ses_1/prompt')
      .send({ parts: [] })
      .expect(409);

    expect(response.body.errorCode).toBe('RUNTIME_CONTRACT_EXECUTION_BLOCKED');
    expect(response.body.phase).toBe('incompatible');
  });

  it('keeps interrupt available when execution is limited', async () => {
    const upstreamUrls = [];
    globalThis.fetch = vi.fn(async (url) => {
      upstreamUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({}),
        text: async () => '{}',
        body: null,
      };
    });

    const app = express();
    registerOpenCodeProxy(app, {
      fs: { promises: { realpath: async (v) => v } },
      os: {},
      path: {},
      OPEN_CODE_READY_GRACE_MS: 12_000,
      LONG_REQUEST_TIMEOUT_MS: 60_000,
      getRuntime: () => ({
        openCodePort: 4096,
        isOpenCodeReady: true,
        openCodeNotReadySince: 0,
        isRestartingOpenCode: false,
        runtimeContract: {
          executionAllowed: false,
          phase: 'ready-unverified',
          reasons: ['unverified-newer'],
          serveVersion: '2.1.0',
          minVerifiedVersion: '2.0.12',
        },
      }),
      getOpenCodeAuthHeaders: () => ({}),
      buildOpenCodeUrl: (pathname) => `http://opencode.test${pathname}`,
      ensureOpenCodeApiPrefix: () => {},
      getUiNotificationClients: () => [],
    });

    // Gate must not 409 interrupt; proxy may still forward or fail transport — not contract block.
    const response = await request(app)
      .post('/api/session/ses_1/interrupt')
      .send({});
    expect(response.status).not.toBe(409);
    expect(response.body?.errorCode).not.toBe('RUNTIME_CONTRACT_EXECUTION_BLOCKED');
  });

  it('blocks writes when runtimeContract is null (production default, no bypass)', async () => {
    const app = express();
    registerOpenCodeProxy(app, {
      fs: { promises: { realpath: async (v) => v } },
      os: {},
      path: {},
      OPEN_CODE_READY_GRACE_MS: 12_000,
      LONG_REQUEST_TIMEOUT_MS: 60_000,
      getRuntime: () => ({
        openCodePort: 4096,
        isOpenCodeReady: true,
        openCodeNotReadySince: 0,
        isRestartingOpenCode: false,
        runtimeContract: null,
      }),
      getOpenCodeAuthHeaders: () => ({}),
      buildOpenCodeUrl: (pathname) => `http://opencode.test${pathname}`,
      ensureOpenCodeApiPrefix: () => {},
      getUiNotificationClients: () => [],
    });

    const response = await request(app)
      .post('/api/session/ses_1/prompt')
      .send({ parts: [] })
      .expect(409);
    expect(response.body.errorCode).toBe('RUNTIME_CONTRACT_EXECUTION_BLOCKED');
  });

  it('re-gates after readiness hold when stale permit becomes incompatible', async () => {
    // Race: early gate sees executionAllowed true (old instance), hold waits for
    // restart, then new instance publishes incompatible — must 409, not forward.
    const notReadySince = Date.now();
    let tick = 0;
    const app = express();
    registerOpenCodeProxy(app, {
      fs: { promises: { realpath: async (v) => v } },
      os: {},
      path: {},
      OPEN_CODE_READY_GRACE_MS: 12_000,
      LONG_REQUEST_TIMEOUT_MS: 60_000,
      getRuntime: () => {
        tick += 1;
        if (tick <= 2) {
          return {
            openCodePort: 4096,
            isOpenCodeReady: false,
            openCodeNotReadySince: notReadySince,
            isRestartingOpenCode: true,
            runtimeContract: {
              executionAllowed: true,
              phase: 'ready',
              serveVersion: '2.0.12',
            },
          };
        }
        return {
          openCodePort: 4096,
          isOpenCodeReady: true,
          openCodeNotReadySince: 0,
          isRestartingOpenCode: false,
          runtimeContract: {
            executionAllowed: false,
            phase: 'incompatible',
            reasons: ['below-min-verified'],
            serveVersion: '2.0.5',
            minVerifiedVersion: '2.0.12',
          },
        };
      },
      getOpenCodeAuthHeaders: () => ({}),
      buildOpenCodeUrl: (pathname) => `http://opencode.test${pathname}`,
      ensureOpenCodeApiPrefix: () => {},
      getUiNotificationClients: () => [],
    });

    const response = await request(app)
      .post('/api/session/ses_1/prompt')
      .send({ parts: [] })
      .expect(409);
    expect(response.body.errorCode).toBe('RUNTIME_CONTRACT_EXECUTION_BLOCKED');
    expect(response.body.phase).toBe('incompatible');
  });
});

describe('registerOpenCodeProxy reasoning projection routes', () => {
  it('defers large settled tool bodies for an opted-in history list and preserves text, attachments and cursors', async () => {
    const before = 'opaque-token';
    const output = 'synthetic result '.repeat(4096);
    const tool = { id: 't', type: 'tool', name: 'read', state: { status: 'completed', input: { path: 'sample.txt' }, output } };
    const pending = { ...tool, id: 'p', state: { ...tool.state, status: 'running' } };
    const file = { type: 'file', mime: 'image/png', url: 'data:image/png;base64,AAAA' };
    const text = { type: 'text', text: 'keep' };
    const runningMessage = { id: 'active', type: 'assistant', content: [tool] };
    const payload = { data: [{ id: 'm', type: 'assistant', time: { completed: 1500 }, content: [tool, pending, file, text] }, runningMessage], cursor: { next: before } };
    const upstream = vi.fn(async () => Response.json(payload));
    globalThis.fetch = upstream;
    const app = mountProxy();
    const url = '/api/session/ses_1/message?limit=20&order=desc&directory=%2Frepo';
    expect((await request(app).get(url)).body).toEqual(payload);
    const projected = await request(app).get(url).set('X-Yuri-Message-Projection', 'compact-tool-output-v1');
    expect(projected.status).toBe(200);
    expect(projected.body).toEqual({ ...payload, data: [{ ...payload.data[0], content: [
      { ...tool, slim: true, state: { status: 'completed', input: tool.state.input } }, pending, file, text,
    ] }, runningMessage] });
    expect(upstream.mock.calls.at(-1)?.[1]?.headers).not.toHaveProperty('x-yuri-message-projection');
  });
  it.each(['message', 'context'])('strips native replay fields from %s without hiding reasoning', async (surface) => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: 'm', type: 'assistant', native: { replay: 'opaque' }, content: [
        { type: 'reasoning', text: 'keep', native: { reasoningEncryptedContent: 'encrypted' } },
        { type: 'tool', native: { itemId: 'upstream' }, input: { native: 'business' } },
      ] }], cursor: { next: 'older' },
    }), { headers: { 'content-type': 'application/json' } }));
    const res = await request(mountProxy()).get(`/api/session/ses_1/${surface}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [{ id: 'm', type: 'assistant', content: [
      { type: 'reasoning', text: 'keep' }, { type: 'tool', input: { native: 'business' } },
    ] }], cursor: { next: 'older' } });
  });
  it('strips includeReasoning from SSE upstream and drops reasoning events when false', async () => {
    const upstreamUrls = [];
    globalThis.fetch = vi.fn(async (url) => {
      upstreamUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: sseBody([
          'id: 1\ndata: {"type":"message.part.updated","properties":{"part":{"id":"t","messageID":"m","type":"text","text":"hi"}}}\n\n',
          'id: 2\ndata: {"type":"session.next.reasoning.delta.1","properties":{"delta":"secret"}}\n\n',
          'id: 3\ndata: {"type":"message.part.delta","properties":{"messageID":"m","partID":"t","field":"text","delta":"!"}}\n\n',
        ]),
      };
    });

    const app = mountProxy();
    const res = await request(app)
      .get('/api/event?directory=%2Ftmp&includeReasoning=false')
      .buffer(true)
      .parse((response, callback) => {
        const chunks = [];
        response.on('data', (c) => chunks.push(Buffer.from(c)));
        response.on('end', () => callback(null, Buffer.concat(chunks).toString('utf8')));
      });

    expect(res.status).toBe(200);
    expect(upstreamUrls).toHaveLength(1);
    expect(upstreamUrls[0]).not.toContain('includeReasoning');
    expect(upstreamUrls[0]).toContain('directory=');
    expect(res.body).toContain('"type":"message.part.updated"');
    expect(res.body).toContain('"type":"message.part.delta"');
    expect(res.body).not.toContain('reasoning');
    expect(res.body).not.toContain('secret');
  });

  it('byte-passthrough SSE when includeReasoning is omitted', async () => {
    const raw =
      'id: 1\ndata: {"type":"session.next.reasoning.delta","properties":{"delta":"keep"}}\n\n';
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: sseBody([raw]),
    }));

    const app = mountProxy();
    const res = await request(app)
      .get('/api/global/event')
      .buffer(true)
      .parse((response, callback) => {
        const chunks = [];
        response.on('data', (c) => chunks.push(Buffer.from(c)));
        response.on('end', () => callback(null, Buffer.concat(chunks).toString('utf8')));
      });

    expect(res.status).toBe(200);
    expect(res.body).toContain('session.next.reasoning.delta');
    expect(res.body).toContain('keep');
  });

  it('filters session.messages list JSON and strips includeReasoning upstream', async () => {
    const upstreamUrls = [];
    globalThis.fetch = vi.fn(async (url) => {
      upstreamUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        async text() {
          return JSON.stringify([
            {
              info: { id: 'msg_1', tokens: { reasoning: 12 } },
              parts: [
                { id: 'r', type: 'reasoning', text: 'hidden' },
                { id: 't', type: 'text', text: 'visible' },
              ],
            },
          ]);
        },
      };
    });

    const app = mountProxy();
    const res = await request(app)
      .get('/api/session/ses_1/message?limit=30&includeReasoning=false&directory=%2Frepo');

    expect(res.status).toBe(200);
    expect(upstreamUrls[0]).not.toContain('includeReasoning');
    expect(upstreamUrls[0]).toContain('/session/ses_1/message');
    expect(res.body[0].parts).toEqual([{ id: 't', type: 'text', text: 'visible' }]);
    expect(res.body[0].info.tokens.reasoning).toBe(12);
    expect(JSON.stringify(res.body)).not.toContain('hidden');
  });

  it.each(['message', 'context'])('filters native v2 %s before outbound transport', async (surface) => {
    const upstreamUrls = [];
    globalThis.fetch = vi.fn(async (url) => {
      upstreamUrls.push(String(url));
      return new Response(JSON.stringify({ data: [{ id: 'm', type: 'assistant', content: [
        { type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'visible' },
      ] }], cursor: { next: 'older' } }), { headers: { 'content-type': 'application/json' } });
    });
    const res = await request(mountProxy()).get(`/api/session/ses_1/${surface}?includeReasoning=false`);
    expect(res.status).toBe(200);
    expect(res.body.data[0].content).toEqual([{ type: 'text', text: 'visible' }]);
    expect(res.body.cursor.next).toBe('older');
    expect(upstreamUrls[0]).not.toContain('includeReasoning');
  });

  it('keeps reasoning parts on session.messages list when includeReasoning is omitted', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      async text() {
        return JSON.stringify([
          {
            info: { id: 'msg_1' },
            parts: [{ id: 'r', type: 'reasoning', text: 'keep-me' }],
          },
        ]);
      },
    }));

    const app = mountProxy();
    const res = await request(app).get('/api/session/ses_1/message');
    expect(res.status).toBe(200);
    expect(res.body[0].parts[0].type).toBe('reasoning');
    expect(res.body[0].parts[0].text).toBe('keep-me');
  });
});

describe('registerOpenCodeProxy session metadata overlay', () => {
  const mountProxyWithMetadata = (getStoredSessionMetadata) => {
    const app = express();
    registerOpenCodeProxy(app, {
      fs: { promises: { realpath: async (v) => v } },
      os: {},
      path: {},
      OPEN_CODE_READY_GRACE_MS: 1000,
      LONG_REQUEST_TIMEOUT_MS: 60_000,
      SSE_UPSTREAM_CONNECT_TIMEOUT_MS: 5_000,
      SSE_UPSTREAM_STALL_TIMEOUT_MS: 5_000,
      getRuntime: readyRuntime,
      getOpenCodeAuthHeaders: () => ({}),
      buildOpenCodeUrl: (path) => `http://127.0.0.1:4096${path}`,
      ensureOpenCodeApiPrefix: () => {},
      getStoredSessionMetadata,
    });
    return app;
  };

  it('merges side-store gaps onto the OpenCode record without letting the side row win conflicts', async () => {
    globalThis.fetch = vi.fn(async (url) => {
      const path = String(url).split('?')[0];
      if (path.endsWith('/api/session') || path.endsWith('/session')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify([
            {
              id: 'ses_1',
              title: 'Alpha',
              metadata: { fromOpenCode: true, shared: 'theirs' },
            },
            { id: 'ses_2', title: 'Beta' },
          ]),
        };
      }
      if (path.includes('/session/ses_1')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            id: 'ses_1',
            title: 'Alpha',
            metadata: { fromOpenCode: true, shared: 'theirs' },
          }),
        };
      }
      return {
        ok: false,
        status: 404,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ error: 'not found' }),
      };
    });

    const app = mountProxyWithMetadata(async () => ({
      ses_1: { yuri: { goal: { status: 'active' } }, shared: 'ours' },
    }));

    const list = await request(app).get('/api/session');
    expect(list.status).toBe(200);
    expect(list.body[0]).toMatchObject({
      id: 'ses_1',
      metadata: {
        fromOpenCode: true,
        shared: 'theirs',
        yuri: { goal: { status: 'active' } },
      },
    });
    expect(list.body[1].metadata).toBeUndefined();

    const detail = await request(app).get('/api/session/ses_1');
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      id: 'ses_1',
      metadata: {
        fromOpenCode: true,
        shared: 'theirs',
        yuri: { goal: { status: 'active' } },
      },
    });
  });

  it('returns retryable 503 when the configured store throws (never silent upstream)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify([
        { id: 'ses_1', title: 'Alpha', metadata: { fromOpenCode: true } },
      ]),
    }));

    const app = mountProxyWithMetadata(async () => {
      throw new Error('store down');
    });

    const list = await request(app).get('/api/session');
    expect(list.status).toBe(503);
    expect(list.body).toMatchObject({
      retryable: true,
      code: 'session_metadata_unavailable',
    });
  });

  it('projects Host archive onto time.archived and preserves list cursor envelopes', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({
        data: [
          {
            id: 'ses_1',
            title: 'Alpha',
            time: { created: 1, updated: 2, archived: 50 },
          },
        ],
        cursor: 'next-page',
      }),
    }));

    const app = mountProxyWithMetadata(async () => ({
      ses_1: { yuri: { archive: { archivedAt: 99 } } },
    }));

    const list = await request(app).get('/api/session');
    expect(list.status).toBe(200);
    expect(list.body.cursor).toBe('next-page');
    expect(list.body.data[0].time.archived).toBe(99);
    expect(list.body.data[0].metadata.yuri.archive.archivedAt).toBe(99);
  });

  it.each([
    { platform: 'darwin', directory: '/repo' },
    { platform: 'win32', directory: null },
  ])('filters archived pages after Host projection and preserves cursors on $platform', async ({ platform, directory }) => {
    const upstream = vi.fn(async (url) => {
      const query = new URL(url).searchParams;
      expect(query.has('archived')).toBe(false);
      expect(query.get('directory')).toBe(directory);
      expect(query.get('limit')).toBe('2');
      const cursor = query.get('cursor');
      return {
        ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify(cursor ? {
          data: [{ id: 'host-archived', time: { updated: 3 } }, { id: 'legacy-archived', time: { updated: 2, archived: 7 } }], cursor: {},
        } : {
          data: [{ id: 'active', time: { updated: 5 } }, { id: 'host-restored', time: { updated: 4, archived: 8 } }], cursor: { next: 'page-2' },
        }),
      };
    });
    globalThis.fetch = upstream;
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    let app;
    try {
      Object.defineProperty(process, 'platform', { ...platformDescriptor, value: platform });
      app = mountProxyWithMetadata(async () => ({
        'host-archived': { yuri: { archive: { archivedAt: 9 } } },
        'host-restored': { yuri: { archive: { archivedAt: 0 } } },
      }));
    } finally {
      Object.defineProperty(process, 'platform', platformDescriptor);
    }
    const path = `/api/session?limit=2&archived=true${directory ? `&directory=${encodeURIComponent(directory)}` : ''}`;
    const first = await request(app).get(path).expect(200);
    expect(first.body).toEqual({ data: [], cursor: { next: 'page-2' } });
    const second = await request(app).get(`${path}&cursor=${first.body.cursor.next}`).expect(200);
    expect(second.body.data.map(session => [session.id, session.time.archived])).toEqual([['host-archived', 9], ['legacy-archived', 7]]);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('explicit Host archivedAt 0 clears upstream historical time.archived', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify([
        { id: 'ses_1', time: { created: 1, updated: 2, archived: 50 } },
      ]),
    }));

    const app = mountProxyWithMetadata(async () => ({
      ses_1: { yuri: { archive: { archivedAt: 0 } } },
    }));

    const list = await request(app).get('/api/session');
    expect(list.body[0].time.archived).toBeUndefined();
  });
});
