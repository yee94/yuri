import { realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { GatewayWebSocket, RouteContext, WsHandler } from '../../core/router.ts';
import { canonicalize, isWithin } from '../workspace/fs-service.ts';
import type { GuiNetworkService } from '../realtime/gui-network.ts';
import type { SessionUpstreamService } from '../sessions/shared.ts';
import type { UpstreamSocket, UpstreamSocketEvents } from '../realtime/upstream-ws.ts';
import type { Handler, Identity, Network } from './contracts.ts';
import { createDesktopFrameDecoder, encodeDesktopFrame } from './desktop/protocol.ts';
import { bindResponse } from './stream.ts';
import { requiredAccess } from './permissions.ts';

const channelPath = '/preview/channel';
const terminalChannel = '/api/terminal/ws';
const filePath = /^\/api\/fs\/(stat|raw|read|list|find)$/;
const gitPath = /^\/api\/git\/(status|diff|file-diff)$/;
const mutationPath = /^\/api\/fs\/(write|rename|mkdir|delete)$/;
const shellPath = /^\/api\/shell(?:\/([\w-]+)(\/output)?)?$/;
function shellRoute(route: string, method: string) {
  const match = shellPath.exec(route);
  return !!match && (method === 'GET' || (method === 'DELETE' && !!match[1] && !match[2]));
}
function voiceRoute(route: string, method: string) {
  return method === 'GET' && (route === '/api/voice/settings' || /^\/api\/voice\/asr-plugins\/[\w.-]+\/driver$/.test(route)) ||
    method === 'POST' && ['/api/voice/session', '/api/stt/transcribe', '/api/tts/speak', '/api/tts/say/speak', '/api/dictation/tts/speak'].includes(route);
}
function projectPath(directory: string, requested: string) {
  const virtual = /^\/?(wsref_[\da-f]{16})(?:\/|$)/.exec(requested);
  if (virtual && virtual[1] !== `wsref_${createHash('sha256').update(directory).digest('hex').slice(0, 16)}`) return null;
  const absolute = path.resolve(directory, virtual ? requested.slice(virtual[0].length) : requested);
  return isWithin(directory, absolute) ? absolute : null;
}
function terminalRoute(pathname: string, method: string) {
  const prefix = '/api/terminal/';
  if (!pathname.startsWith(prefix)) return false;
  const action = pathname.slice(prefix.length);
  if (method === 'POST') return action === 'create' || /^[\w-]{16}\/(input|resize)$/.test(action);
  return method === 'DELETE' ? /^[\w-]{16}$/.test(action) : method === 'GET' && /^[\w-]{16}\/stream$/.test(action);
}
const readKeys = ['path','optional','fingerprint','download','respectGitignore','query','limit','cursor','type','mode','since','staged','context'];
const maxQueue = 4 * 1024 * 1024;
const denied = (status = 403) => Response.json({ code: 'preview_unavailable' }, { status });

// A relay can still have queued bytes when its writer closes. Keep the upload half
// open until the reader has consumed the declared byte count. Credit bounds large reads.
const windowBytes = 192 * 1024;
function sendFile(response: Response, receipts: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const size = Number(response.headers.get('content-length'));
  if (!response.ok || !response.body || !size) return response;
  const reader = receipts.getReader();
  let sent = 0, acknowledged = 0;
  const wait = async () => {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    const cancel = () => { void reader.cancel().catch(() => {}); };
    timeout.addEventListener('abort', cancel, { once: true });
    try {
      timeout.throwIfAborted();
      const { value, done } = await reader.read();
      if (done || value.length !== 1 || value[0] !== 1) throw new Error('preview_interrupted');
      acknowledged += windowBytes;
    } finally { timeout.removeEventListener('abort', cancel); }
  };
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      for (let offset = 0; offset < chunk.length;) {
        if (sent - acknowledged >= windowBytes) await wait();
        const slice = chunk.subarray(offset, offset + windowBytes - (sent - acknowledged));
        controller.enqueue(slice);
        sent += slice.length;
        offset += slice.length;
      }
    },
    async flush() {
      if (sent !== size) throw new Error('preview_size_changed');
      if (sent > acknowledged) await wait();
      reader.releaseLock();
    },
  }), { signal });
  return new Response(stream, { status: response.status, headers: response.headers });
}

export function previewLocation(self: Identity, scope: string) {
  const account = [self.issuerId, self.accountId, self.networkId].map(encodeURIComponent).join(':');
  const match = /^swarm:[^@#]+@([\w.-]+)#(.+)$/.exec(scope);
  return match && match[2] === encodeURIComponent(account) ? match[1]! : null;
}

// The two directions share a single authenticated Tandem stream. Keep GUI Network's
// native flow control and preserve text vs binary boundaries across chunk splits.
function pipeFrames(input: ReadableStream<Uint8Array>, send: (data: string | Uint8Array) => void, close: () => void) {
  const reader = input.getReader();
  const decoder = createDesktopFrameDecoder();
  const text = new TextDecoder();
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        for (const frame of decoder.push(chunk.value)) send(frame.kind === 'json' ? text.decode(frame.payload) : frame.payload);
      }
    } catch { /* A closed or invalid stream retires both directions. */ }
    finally { close(); }
  })();
  return () => { void reader.cancel().catch(() => {}); };
}

function frameQueue(onClose: () => void) {
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; }, cancel: onClose },
    { highWaterMark: maxQueue, size: chunk => chunk.byteLength });
  return { body, send(data: string | Uint8Array) {
    try {
      const frame = encodeDesktopFrame(typeof data === 'string' ? 'json' : 'binary', data);
      if ((controller.desiredSize ?? 0) < frame.length) return onClose();
      controller.enqueue(frame);
    } catch { onClose(); }
  }, close() { try { controller.close(); } catch { /* already cancelled */ } } };
}

export interface PreviewBindings {
  shell?: SessionUpstreamService;
  terminal?: WsHandler;
  retireTerminals?: () => void;
  checkFile: (file: string) => Promise<void>;
  authorizeSocket: (ctx: RouteContext) => Promise<boolean>;
  channel: GuiNetworkService['channel'];
  read: (request: Request) => Promise<Response>;
  attach: (preview?: SwarmPreview) => void;
}

export function createSwarmPreview(network: Network, lifetime: AbortSignal, bindings: PreviewBindings,
  root: (locationId: string, principal: Identity, full: boolean) => string | undefined | Promise<string | undefined>) {
  const receive: Handler = async (request, caller) => {
    const url = new URL(request.url);
    const location = previewLocation(network.self, request.headers.get('x-yuri-target-scope-generation') ?? '');
    if (!location || request.headers.get('x-yuri-target-instance') !== network.self.instanceId) return denied();
    const directory = await root(location, caller.principal, requiredAccess('workspace', request) === 'full');
    if (!directory || !path.isAbsolute(directory)) return denied();
    const signal = AbortSignal.any([caller.signal, lifetime]);
    if (signal.aborted) return denied();
    const terminalOwner = () => Buffer.from(JSON.stringify([caller.principal.deviceId, caller.principal.instanceId, location])).toString('base64url');
    if ((url.pathname === channelPath || url.pathname === terminalChannel) && request.method === 'POST' && request.body) {
      const terminal = url.pathname === terminalChannel ? bindings.terminal : undefined;
      if (url.pathname === terminalChannel && !terminal) return denied(503);
      const { channel } = bindings;
      let closed = false;
      function close() {
        if (closed) return;
        closed = true;
        signal.removeEventListener('abort', close);
        cancel();
        output.close();
        if (terminal) void terminal.close?.(socket, 1000, 'closed');
        else channel.close(socket);
      }
      const output = frameQueue(close);
      const socket: GatewayWebSocket = { id: crypto.randomUUID(), path: url.pathname,
        data: terminal ? { terminalOwner: terminalOwner() } : { swarmPreview: true }, send: output.send, close };
      const cancel = pipeFrames(request.body, data => {
        if (terminal) void terminal.message?.(socket, data);
        else channel.message(socket, data);
      }, close);
      signal.addEventListener('abort', close, { once: true });
      if (terminal) await terminal.open?.(socket, { request, url, headers: request.headers, params: {}, query: url.searchParams });
      else channel.open(socket);
      return new Response(output.body, { headers: { 'content-type': 'application/octet-stream' } });
    }
    if (shellRoute(url.pathname, request.method)) {
      const up = bindings.shell;
      if (!up) return denied(503);
      const endpoint = new URL('/api/shell', up.apiBaseUrl() ?? 'http://opencode.internal');
      endpoint.searchParams.set('location[directory]', directory);
      const inventory = await up.fetch(endpoint, { signal });
      if (!inventory.ok) return denied(inventory.status);
      const payload = await inventory.json() as { data?: Array<{ id: string }> };
      if (!Array.isArray(payload.data)) return denied(502);
      const id = shellPath.exec(url.pathname)?.[1];
      if (!id) return Response.json({ data: payload.data });
      if (!payload.data.some(item => item.id === id)) return denied(404);
      endpoint.pathname = url.pathname;
      for (const key of ['cursor','limit']) if (url.searchParams.has(key)) endpoint.searchParams.set(key, url.searchParams.get(key)!);
      return up.fetch(endpoint, { signal, method: request.method });
    }
    if (voiceRoute(url.pathname, request.method)) {
      if (url.pathname === '/api/stt/transcribe') {
        const mime = request.headers.get('content-type') ?? '';
        if (!mime.startsWith('audio/')) return denied(400);
        const audio = await request.arrayBuffer();
        if (audio.byteLength > 20 * 1024 * 1024) return denied(413);
        return bindings.read(new Request('http://local/api/stt/transcribe', { method: 'POST', signal,
          body: audio, headers: { 'content-type': mime } }));
      }
      const body = request.method === 'POST' ? await request.text() : undefined;
      if (body && Buffer.byteLength(body) > 64 * 1024) return denied(413);
      return bindings.read(new Request(`http://local${url.pathname}`, { method: request.method, signal, body,
        headers: { 'content-type': 'application/json' } }));
    }
    if (mutationPath.test(url.pathname) && request.method === 'POST') {
      const input = await request.json().catch(() => null) as Record<string, unknown> | null;
      if (!input) return denied(400);
      const base = await realpath(directory);
      const rename = url.pathname.endsWith('/rename');
      const keepLeaf = rename || url.pathname.endsWith('/delete');
      const body: Record<string, unknown> = {};
      for (const key of rename ? ['oldPath','newPath'] : ['path']) {
        const name = input[key];
        if (typeof name !== 'string' || !name || name.includes('\0')) return denied(400);
        const file = projectPath(directory, name);
        if (!file || file === path.resolve(directory)) return denied();
        const resolved = keepLeaf ? path.join(await canonicalize(path.dirname(file)), path.basename(file)) : await canonicalize(file);
        if (resolved === base || !isWithin(base, resolved)) return denied();
        body[key] = resolved;
      }
      if (url.pathname.endsWith('/write')) body.content = input.content;
      signal.throwIfAborted();
      const response = await bindings.read(new Request(`http://local${url.pathname}`, { method: 'POST', signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
      if (!response.ok) return denied(response.status);
      await response.body?.cancel();
      return Response.json({ success: true, path: rename ? input.newPath : input.path });
    }
    if (terminalRoute(url.pathname, request.method)) {
      if (!bindings.terminal) return denied(503);
      const headers = new Headers({ 'x-yuri-terminal-owner': terminalOwner() });
      let body: string | undefined;
      if (request.method === 'POST') {
        const raw = await request.text();
        if (Buffer.byteLength(raw) > 1024 * 1024) return denied(413);
        const json = request.headers.get('content-type')?.startsWith('application/json');
        headers.set('content-type', json ? 'application/json' : 'text/plain');
        if (url.pathname.endsWith('/create')) {
          const input = json ? JSON.parse(raw || '{}') : {};
          body = JSON.stringify({ cwd: directory, cols: input?.cols, rows: input?.rows });
          headers.set('content-type', 'application/json');
        } else body = raw;
      }
      signal.throwIfAborted();
      return bindings.read(new Request(`http://local${url.pathname}`, { method: request.method, headers, signal, body }));
    }
    if (gitPath.test(url.pathname) && request.method === 'GET') {
      const query = new URLSearchParams({ directory });
      for (const key of ['mode','since','staged','context']) if (url.searchParams.has(key)) query.set(key, url.searchParams.get(key)!);
      const base = await realpath(directory);
      if (url.pathname !== '/api/git/status') {
        const name = url.searchParams.get('path');
        if (!name || name.includes('\0') || name.startsWith(':') || /[*?\[]/.test(name)) return denied();
        const requested = projectPath(directory, name);
        if (!requested) return denied();
        const file = await canonicalize(requested);
        if (!isWithin(base, file) || file === base) return denied();
        await bindings.checkFile(file);
        query.set('path', file);
      } else await bindings.checkFile(base);
      return bindings.read(new Request(`http://local${url.pathname}?${query}`, { signal }));
    }
    const streaming = url.pathname === '/api/fs/raw' && request.method === 'POST' && !!request.body;
    if (!filePath.test(url.pathname) || (!streaming && !['GET', 'HEAD'].includes(request.method))) return denied();
    const requested = url.searchParams.get('path') ?? (url.pathname === '/api/fs/find' ? '.' : null);
    if (!requested || requested.includes('\0')) return denied(400);
    const local = projectPath(directory, requested);
    if (!local) return denied(/^\/?wsref_/.test(requested) ? 409 : 403);
    const file = await realpath(local).catch(() => null);
    if (!file) return denied(404);
    const rel = path.relative(await realpath(directory), file);
    if (path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) return denied();
    const query = new URLSearchParams({ path: file, directory });
    for (const key of ['optional', 'fingerprint', 'download','respectGitignore']) if (url.searchParams.get(key) === 'true') query.set(key, 'true');
    if (url.pathname === '/api/fs/find') {
      query.set('directory', file);
      for (const key of ['query','limit','type']) if (url.searchParams.has(key)) query.set(key, url.searchParams.get(key)!);
    }
    const headers = new Headers();
    const range = request.headers.get('range');
    if (range) headers.set('range', range);
    const response = await bindings.read(new Request(`http://local${url.pathname}?${query}`, { headers, method: streaming ? 'GET' : request.method, signal }));
    if (response.ok && request.method === 'GET' && ['/api/fs/list','/api/fs/find','/api/fs/stat'].includes(url.pathname)) {
      const data = await response.json() as { path?: string; root?: string; entries?: { name: string; path: string }[]; files?: { relativePath: string; path: string }[] };
      const prefix = requested.replace(/\/$/, '');
      if (data.path) data.path = requested;
      if (data.root) data.root = requested;
      for (const entry of data.entries ?? []) entry.path = `${prefix}/${entry.name}`;
      for (const entry of data.files ?? []) entry.path = `${prefix}/${entry.relativePath}`;
      return Response.json(data);
    }
    return streaming ? sendFile(response, request.body!, signal) : response;
  };

  function target(ctx: RouteContext) {
    const scope = ctx.headers.get('x-yuri-target-scope-generation') ?? '';
    const instance = ctx.headers.get('x-yuri-target-instance');
    if (!instance || lifetime.aborted || !previewLocation(network.self, scope)) return;
    const offer = network.list('workspace').find(o => o.deviceId === ctx.params.hostId && o.instanceId === instance &&
      (o.expiresAt <= 0 || o.expiresAt > Date.now()));
    if (offer) return { offer, headers: { 'x-yuri-target-instance': instance, 'x-yuri-target-scope-generation': scope } };
  }
  async function read(ctx: RouteContext, route: string) {
    const terminal = terminalRoute(route, ctx.request.method);
    const mutation = mutationPath.test(route) && ctx.request.method === 'POST';
    const voice = voiceRoute(route, ctx.request.method);
    if (!terminal && !mutation && !voice && !shellRoute(route, ctx.request.method) &&
        (!(filePath.test(route) || gitPath.test(route)) || !['GET', 'HEAD'].includes(ctx.request.method))) return denied();
    const peer = target(ctx);
    if (!peer) return denied(409);
    const headers = new Headers(peer.headers);
    const range = ctx.headers.get('range');
    if (range) headers.set('range', range);
    const query = new URLSearchParams();
    for (const key of readKeys) if (ctx.query.has(key)) query.set(key, ctx.query.get(key)!);
    if (route === '/api/fs/find') query.set('path', ctx.query.get('location[directory]') || ctx.query.get('directory') || query.get('path') || '.');
    const stop = new AbortController();
    const signal = AbortSignal.any([lifetime, ctx.request.signal, stop.signal]);
    let receipts: ReadableStreamDefaultController<Uint8Array> | undefined;
    const init: RequestInit & { duplex?: 'half' } = { method: ctx.request.method, headers, signal };
    if ((terminal || mutation || voice) && ctx.request.method === 'POST') {
      headers.set('content-type', ctx.headers.get('content-type') ?? 'text/plain');
      const audio = route === '/api/stt/transcribe';
      init.body = audio ? await ctx.request.arrayBuffer() : await ctx.request.text();
      if (Buffer.byteLength(init.body) > (mutation ? 100 : audio ? 20 : 1) * 1024 * 1024) return denied(413);
    }
    if (route === '/api/fs/raw' && init.method === 'GET') {
      init.method = 'POST';
      init.duplex = 'half';
      init.body = new ReadableStream<Uint8Array>({ start(c) { receipts = c; } });
    }
    const finish = () => { try { receipts?.close(); } catch { /* cancelled */ } receipts = undefined; };
    signal.addEventListener('abort', finish, { once: true });
    const res = await network.request([peer.offer], new Request(`http://swarm.local${route}?${query}`, init)).catch(error => { finish(); throw error; });
    const safe = new Headers(peer.headers);
    for (const key of ['content-type','content-length','content-range','accept-ranges','etag','content-disposition','x-yuri-file-exists']) {
      const value = res.headers.get(key);
      if (value) safe.set(key, value);
    }
    safe.set('cache-control','private, no-store');
    safe.set('content-security-policy', "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
    safe.set('x-content-type-options','nosniff');
    const size = Number(res.headers.get('content-length'));
    if (!receipts || !res.ok || !res.body || !size) {
      finish();
      return bindResponse(new Response(res.body, { status: res.status, headers: safe }), signal);
    }
    const reader = res.body.getReader();
    let received = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            if (received !== size) throw new Error('preview_truncated');
            controller.close();
            return;
          }
          received += value.length;
          if (received > size) throw new Error('preview_size_changed');
          controller.enqueue(value);
          if (received === size || received % windowBytes === 0) receipts?.enqueue(Uint8Array.of(1));
          if (received === size) finish();
        } catch (error) { stop.abort(); controller.error(error); }
      },
      cancel() { stop.abort(); return reader.cancel(); },
    });
    return new Response(body, { status: res.status, headers: safe });
  }
  function dial(ctx: RouteContext, events: UpstreamSocketEvents): UpstreamSocket {
    const peer = target(ctx);
    if (!peer) throw new Error('stale_host');
    const stop = new AbortController();
    let cancel: (() => void) | undefined;
    function close() {
      if (stop.signal.aborted) return;
      lifetime.removeEventListener('abort', close);
      stop.abort();
      cancel?.();
      output.close();
      events.close(1000, 'closed');
    }
    const output = frameQueue(close);
    lifetime.addEventListener('abort', close, { once: true });
    const init: RequestInit & { duplex: 'half' } = { method: 'POST', headers: peer.headers, body: output.body, duplex: 'half', signal: stop.signal };
    const route = ctx.url.pathname.endsWith(terminalChannel) ? terminalChannel : channelPath;
    void network.request([peer.offer], new Request(`http://swarm.local${route}`, init)).then(res => {
      if (!res.ok || !res.body || stop.signal.aborted) { void res.body?.cancel().catch(() => {}); close(); return; }
      cancel = pipeFrames(res.body, events.message, close);
      events.open('');
    }).catch(close);
    return { send: output.send, isOpen: () => !!cancel && !stop.signal.aborted, close };
  }
  return { receive, read, dial, authorizeSocket: bindings.authorizeSocket, available: (ctx: RouteContext) => !!target(ctx) };
}

export type SwarmPreview = ReturnType<typeof createSwarmPreview>;
