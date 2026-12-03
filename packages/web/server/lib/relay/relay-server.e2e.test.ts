import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import * as fsPromises from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { gzipSync, gunzipSync } from 'node:zlib';

import { createRelayTunnelClient } from '../../../../ui/src/lib/relay/tunnel-client.ts';
import { startRelayHost } from './host-client.js';
import { exportPublicKeyJwk, generateEcdhKeyPair, importEcdhPrivateKey } from './e2ee.js';
import { createRequestSecurityRuntime } from '../security/request-security.js';
import { createUiAuth } from '../ui-auth/ui-auth.js';
import { registerOpenCodeProxy } from '../opencode/proxy.js';
import { createGlobalUiEventBroadcaster } from '../event-stream/runtime.js';
import { opencodeClient } from '../../../../ui/src/lib/opencode/client.ts';
import { configureRuntimeUrlResolver, getRuntimeUrlResolver, setRuntimeUrlResolver } from '../../../../ui/src/lib/runtime-url.ts';
import { setRuntimeBearerToken } from '../../../../ui/src/lib/runtime-auth.ts';
import { adoptRelayTunnel, deactivateRelayTunnel } from '../../../../ui/src/lib/relay/runtime-tunnel.ts';
import { acquireRuntimeImage } from '../../../../ui/src/lib/runtime-image-cache.ts';
import { materializeImageBlob } from '../../../../ui/src/components/chat/imageSave.ts';
import { NATIVE_RELAY_ASSET_BRIDGE_KEY } from '../../../../ui/src/lib/relay/native-asset-bridge.ts';
import { readRelayImageDisplayBlob, resetRelayImageStreamForTests } from '../../../../ui/src/lib/relay/relay-image-stream.ts';
import { registerFsRoutes } from '../fs/routes.js';
import { runtimeFetch } from '../../../../ui/src/lib/runtime-fetch.ts';
import { registerTtsRoutes } from '../tts/routes.js';
import { createDictationRuntime } from '../dictation/runtime.js';
import { VolcengineTranscriptionSession } from '../dictation/volcengine-session.js';
import { openRuntimeWebSocket } from '../../../../ui/src/lib/relay/runtime-socket.ts';
import { refreshRuntimeUrlAuthToken } from '../../../../ui/src/lib/runtime-auth.ts';
import { requestSpeechSession } from '../../../../ui/src/lib/voice/direct-session.ts';
import { createGuiClient } from '../../../../ui/src/lib/opencode/gui.ts';
import { createWebFilesAPI } from '../../../src/api/files.ts';
import { createEventPipeline } from '../../../../ui/src/sync/event-pipeline.ts';
import { uploadAssistantAttachment } from '../../../../ui/src/lib/assistant-attachment-upload.ts';
import { registerAssistantRoutes } from '../assistants/routes.js';
import { registerAntigravityRoutes } from '../antigravity/routes.js';
import { createAntigravityRuntime } from '../antigravity/runtime.js';
import { registerCommonRequestMiddleware } from '../opencode/core-routes.js';

// Web's source aliases are not exported Node package subpaths. Forward them to
// the real implementations so this Node E2E exercises the same transport singleton.
vi.mock('@yuriai/ui/lib/runtime-fetch', () => import('../../../../ui/src/lib/runtime-fetch.ts'));
vi.mock('@yuriai/ui/lib/runtime-file-resource', () => import('../../../../ui/src/lib/runtime-file-resource.ts'));
vi.mock('@yuriai/ui/lib/runtime-file-download', () => import('../../../../ui/src/lib/runtime-file-download.ts'));
vi.mock('@yuriai/ui/lib/opencode/client', () => import('../../../../ui/src/lib/opencode/client.ts'));

const timeoutMs = 10_000;
const previewPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');
const initializationSnapshot = { sessions: Array.from({ length: 4000 }, (_, id) => ({
  id: `session-${id}`, title: `Session ${id}`, directory: '/repo/project', time: { created: 1000, updated: 2000 },
})) };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const eventually = async (predicate: () => boolean | Promise<boolean>, message: string, timeout = timeoutMs) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await wait(25);
  }
  throw new Error(message);
};

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close((error) => error ? reject(error) : resolve((address as net.AddressInfo).port));
  });
});

const exited = (child: ChildProcess) => {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return once(child, 'exit').then(([code]) => code as number | null);
};

const readStartup = async (child: ChildProcess, stderr: { text: string }) => {
  const stdout = child.stdout;
  if (!stdout) throw new Error(`relay stdout is not available; stderr: ${stderr.text}`);
  let text = '';
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const startupTimeout = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`relay did not report startup within ${timeoutMs}ms; stderr: ${stderr.text}`)), timeoutMs);
    });
    const reading = (async () => {
      for await (const chunk of stdout) {
        text += Buffer.from(chunk).toString('utf8');
        const newline = text.indexOf('\n');
        if (newline !== -1) return JSON.parse(text.slice(0, newline)) as { status: string; url: string };
      }
      throw new Error(`relay closed stdout before startup; stderr: ${stderr.text}`);
    })();
    return await Promise.race([
      reading,
      exited(child).then((code) => Promise.reject(new Error(`relay exited before startup with code ${code}; stderr: ${stderr.text}`))),
      startupTimeout,
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
};

const startCompiledRelay = async (binary: string, port: number) => {
  const process = spawn(binary, ['--host', '127.0.0.1', '--port', String(port), '--json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderr = { text: '' };
  process.stderr?.on('data', (chunk: Buffer | string) => {
    stderr.text += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  });
  try {
    const startup = await readStartup(process, stderr);
    expect(startup.status).toBe('ok');
    return { process, url: startup.url };
  } catch (error) {
    if (process.exitCode === null) process.kill('SIGKILL');
    await exited(process);
    throw error;
  }
};

const stopRelay = async (relay?: { process: ChildProcess }) => {
  if (!relay || relay.process.exitCode !== null) return;
  relay.process.kill('SIGTERM');
  const exitCode = await Promise.race([
    exited(relay.process),
    wait(2_000).then(() => undefined),
  ]);
  if (exitCode === undefined) {
    relay.process.kill('SIGKILL');
    await exited(relay.process);
    throw new Error('relay did not exit after SIGTERM');
  }
  expect(exitCode).toBe(0);
};

const buildIdentity = async () => {
  const enc = await generateEcdhKeyPair();
  const encPrivJwk = await globalThis.crypto.subtle.exportKey('jwk', enc.privateKey);
  const { privateKey: signPriv, publicKey: signPub } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const signPubJwk = signPub.export({ format: 'jwk' }) as JsonWebKey;
  const canonical = JSON.stringify({ crv: signPubJwk.crv, kty: signPubJwk.kty, x: signPubJwk.x, y: signPubJwk.y });
  const serverId = crypto.createHash('sha256').update(canonical).digest('base64url');
  return {
    serverId,
    hostEncPubJwk: await exportPublicKeyJwk(enc.publicKey),
    hostEncPrivateKey: await importEcdhPrivateKey(encPrivJwk),
    signRelayAuth: (role: string, connectionId?: string | null) => {
      const ts = Date.now();
      const sig = crypto.sign('SHA256', Buffer.from(`${ts}.${serverId}.${role}.${connectionId ?? ''}`), { key: signPriv, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      return { ts, sig, pk: Buffer.from(canonical, 'utf8').toString('base64url') };
    },
  };
};

const addResponseAdapter = (res: http.ServerResponse) => Object.assign(res, {
  status(code: number) { res.statusCode = code; return res; },
  json(payload: unknown) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(payload)); return res; },
});

const readBody = async (req: http.IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
};

const startOrigin = async (options: { recoveryEvents?: boolean; antigravity?: boolean } = {}) => {
  const mediaDirectory = await fsPromises.realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-video-')));
  const videoPath = path.join(mediaDirectory, 'clip.mp4');
  await fsPromises.writeFile(videoPath, Buffer.from('0123456789'));
  const previewPath = path.join(mediaDirectory, '中文 预览.preview');
  const previewContent = '远端 初始内容';
  await fsPromises.writeFile(previewPath, previewContent);
  // Generated plugin assets are not required for a clean checkout's relay tests.
  // Set YURI_RELAY_GUI_BUNDLE to validate an external plugin's built CJS through this same chain.
  const guiCode = process.env.YURI_RELAY_GUI_BUNDLE
    ? await fsPromises.readFile(process.env.YURI_RELAY_GUI_BUNDLE, 'utf8')
    : `module.exports.default={setup(){}};/*${'large plugin bundle 中文\n'.repeat(110_000)}*/`;
  const guiBundle = { code: guiCode, revision: crypto.createHash('sha256').update(guiCode).digest('hex'), options: {} };
  const pluginInventory = [{ id: 'preview-fixture', source: { type: 'package', target: 'preview-fixture', version: '0.1.0' }, features: { gui: true }, state: { status: 'active' } }];
  const guiRequests: string[] = [];
  const rawFiles = express();
  registerFsRoutes({ get: (route: string, handler: express.RequestHandler) => { if (['/api/fs/raw', '/api/fs/stat', '/api/fs/read'].includes(route)) rawFiles.get(route, handler); }, post() {}, put() {} }, {
    fsPromises, os, path, spawn, crypto: globalThis.crypto, normalizeDirectoryPath: (value: string) => value,
    resolveProjectDirectory: async () => ({ directory: mediaDirectory }), buildAugmentedPath: () => '',
    resolveGitBinaryForSpawn: () => 'git', yuriUserConfigRoot: mediaDirectory,
  });
  const bearerRequests: string[] = [];
  const observedOrigins: string[] = [];
  const sockets = new Set<net.Socket>();
  const pairedClient = { id: 'device-1', authMethod: 'pairing', pairingId: 'fixture-pairing', usesRelay: true };
  const sshClient = { id: 'ssh-client', authMethod: 'password', clientKind: 'desktop-local', usesRelay: false };
  const clientAuthController = {
    listClients: async () => [pairedClient, sshClient],
    authenticateBearerToken: async (token: string) => token === 'client-token'
      ? { ok: true, clientId: 'device-1', sessionToken: 'client:device-1', client: pairedClient }
      : token === 'ssh-token' ? { ok: true, clientId: sshClient.id, client: sshClient } : { ok: false },
  };
  const uiAuth = createUiAuth({ requireClientAuth: true, clientAuthController });
  const requestSecurity = createRequestSecurityRuntime({ readSettingsFromDiskMigrated: async () => ({}) });
  const wss = new WebSocketServer({ noServer: true });
  const proxy = express();
  const assistants = express();
  registerCommonRequestMiddleware(assistants, { express });
  const assistantRuntime = registerAssistantRoutes(assistants, {
    dbPath: path.join(mediaDirectory, 'assistants.sqlite'),
    yuriDataDir: mediaDirectory,
    buildOpenCodeUrl: () => 'http://127.0.0.1:1',
    getOpenCodeAuthHeaders: () => ({}),
    getAllowedRoots: () => [mediaDirectory],
  });
  const attachmentAssistant = assistantRuntime.service.createAssistant({ name: 'Relay upload', providerID: 'fixture', modelID: 'fixture' });
  const speech = express();
  speech.use(express.json());
  registerTtsRoutes(speech, { sayTTSCapability: null });
  const broadcast = createGlobalUiEventBroadcaster({ sseClients: new Set(), wsClients: new Set(), writeSseEvent() {} });
  const antigravity = express();
  const fixture = fileURLToPath(new URL('../antigravity/fixtures/agy.mjs', import.meta.url));
  const antigravityRuntime = options.antigravity ? createAntigravityRuntime({
    dbPath: path.join(mediaDirectory, 'antigravity.sqlite'),
    authorizeDirectory: async (directory: string) => directory === mediaDirectory ? directory : null,
    resolveBinary: () => fixture,
    spawnAgent: (_binary: string, args: string[], options: Parameters<typeof spawn>[2]) => spawn(process.execPath, [fixture, ...args], options),
    shellConfig: {
      candidates: () => [process.platform === 'win32' ? process.env.ComSpec : '/bin/sh'],
      environment: () => process.env,
    },
    onSessionChanged: (properties: object) => broadcast({ type: 'yuri:antigravity-session-changed', properties }),
  }) : null;
  if (antigravityRuntime) {
    registerCommonRequestMiddleware(antigravity, { express });
    registerAntigravityRoutes(antigravity, antigravityRuntime);
  }
  let hostSubscriptions = 0;
  let recoveryRevision = 0;
  registerOpenCodeProxy(proxy, {
    fs: { promises: { realpath: async (value: string) => value } }, os: {}, path: {},
    getRuntime: () => ({ isOpenCodeReady: true, openCodePort: 4096 }),
    getOpenCodeAuthHeaders: () => ({}), ensureOpenCodeApiPrefix() {},
    buildOpenCodeUrl: () => `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/fixture-event`,
    subscribeGlobalUiEvent: (emit: (payload: unknown, options: unknown) => void) => {
      hostSubscriptions += 1;
      const remove = broadcast.subscribe(emit);
      let removed = false;
      return () => { if (!removed) { removed = true; hostSubscriptions -= 1; remove(); } };
    },
  });
  const server = http.createServer((req, rawRes) => {
    void (async () => {
      const res = addResponseAdapter(rawRes);
      const pathname = new URL(req.url ?? '/', 'http://origin').pathname;
      if (pathname === '/health' && req.method === 'GET') {
        res.json({ status: 'ok' });
        return;
      }
      if (pathname === '/fixture-event') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (options.recoveryEvents) {
          const emit = () => res.write(`data: ${JSON.stringify({ type: 'session.status', properties: {
            sessionID: `ses_recovery_${recoveryRevision}`, status: { type: 'idle' },
          } })}\n\n`);
          emit();
          const timer = setInterval(emit, 30);
          res.on('close', () => clearInterval(timer));
          return;
        }
        res.write('data: {"type":"session.execution.started","data":{"sessionID":"ses_relay"}}\n\n');
        await wait(70);
        broadcast({ type: 'session.updated', properties: { info: { id: 'ses_relay', title: 'Relay title', time: { created: 1, updated: 2 } } } }, { directory: '/repo' });
        broadcast({ type: 'yuri:session-metadata', properties: { sessionID: 'ses_relay', metadata: { yuri: { titleRefresh: { isGenerating: false } } } } }, { directory: '/repo' });
        await wait(70);
        res.end();
        return;
      }
      if (pathname === '/api/event') {
        await uiAuth.requireAuth(req, res, () => proxy(req, rawRes));
        return;
      }
      if (pathname === '/api/tts/speak' || pathname === '/api/voice/session' || pathname === '/api/voice/volcengine' || pathname === '/api/voice/settings') {
        await uiAuth.requireAuth(req, res, () => speech(req, rawRes));
        return;
      }
      if (pathname === '/auth/url-token' && req.method === 'POST') {
        await uiAuth.handleUrlAuthToken(req, res);
        return;
      }
      if (pathname === '/api/e2e/http' && req.method === 'POST') {
        await uiAuth.requireAuth(req, res, async () => {
          bearerRequests.push(String(req.headers.authorization ?? ''));
          res.json({ body: await readBody(req), hasRelayConnection: Boolean(req.headers['x-yuri-relay-connection']) });
        });
        return;
      }
      if (pathname.startsWith('/api/yuri/assistants/')) {
        await uiAuth.requireAuth(req, res, () => assistants(req, rawRes));
        return;
      }
      if (antigravityRuntime && pathname.startsWith('/api/yuri/antigravity/')) {
        await uiAuth.requireAuth(req, res, () => antigravity(req, rawRes));
        return;
      }
      if (pathname === '/api/e2e/initialization' && req.method === 'GET') {
        await uiAuth.requireAuth(req, res, () => res.json(initializationSnapshot));
        return;
      }
      if (pathname === '/api/agent' && req.method === 'GET') {
        await uiAuth.requireAuth(req, res, () => {
          const directory = new URL(req.url ?? '/', 'http://origin').searchParams.get('location[directory]');
          if (directory !== '/remote/worktrees/project/feature' || !req.headers['x-yuri-relay-connection']) {
            res.status(404).json({ _tag: 'LocationNotFoundError', location: { directory }, message: `Location not found: ${directory}` });
            return;
          }
          res.json({ location: { directory }, data: [{ id: 'build', name: 'Remote Build', mode: 'primary' }] });
        });
        return;
      }
      if ((pathname === '/api/plugin' || pathname === '/api/plugin/gui') && req.method === 'GET') {
        await uiAuth.requireAuth(req, res, () => {
          const url = new URL(req.url ?? '/', 'http://origin');
          if (!req.headers['x-yuri-relay-connection'] || url.searchParams.has('location[directory]')
            || (pathname.endsWith('/gui') && url.searchParams.get('id') !== 'preview-fixture')) {
            res.status(400).end(); return;
          }
          guiRequests.push(pathname);
          res.json({ data: pathname.endsWith('/gui') ? guiBundle : pluginInventory });
        });
        return;
      }
      if (pathname === '/api/fs/stat' || pathname === '/api/fs/read') {
        await uiAuth.requireAuth(req, res, () => rawFiles(req, rawRes));
        return;
      }
      if (pathname === '/api/fs/raw' && req.method === 'GET') {
        await uiAuth.requireAuth(req, res, () => {
          const filePath = new URL(req.url ?? '/', 'http://origin').searchParams.get('path');
          if (filePath === videoPath || filePath === previewPath) { rawFiles(req, rawRes); return; }
          if (filePath !== '/remote/icons-zoom.png' || !req.headers['x-yuri-relay-connection']) {
            res.status(404).end(); return;
          }
          res.writeHead(200, { 'content-type': 'image/png' });
          res.end(previewPng);
        });
        return;
      }
      if (pathname === '/api/e2e/sse' && req.method === 'GET') {
        await uiAuth.requireAuth(req, res, async () => {
          bearerRequests.push(String(req.headers.authorization ?? ''));
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
          res.write('data: one\n\n'); await wait(70);
          res.write('data: two\n\n'); await wait(70);
          res.end('data: three\n\n');
        });
        return;
      }
      res.status(404).end();
    })().catch(() => {
      if (rawRes.headersSent) rawRes.destroy();
      else rawRes.writeHead(500).end();
    });
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  const dictation = createDictationRuntime({ app: speech, server, express, uiAuthController: uiAuth,
    isRequestOriginAllowed: requestSecurity.isRequestOriginAllowed,
    rejectWebSocketUpgrade: requestSecurity.rejectWebSocketUpgrade,
  });
  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      const pathname = new URL(req.url ?? '/', 'http://origin').pathname;
      if (pathname === '/api/dictation/ws') return;
      if (!['/api/terminal/ws', '/api/remote-desktop/ws'].includes(pathname) || !await requestSecurity.isRequestOriginAllowed(req)) {
        requestSecurity.rejectWebSocketUpgrade(socket, 403, 'Forbidden');
        return;
      }
      const auth = await uiAuth.resolveAuthContext(req, null);
      if (!auth) {
        requestSecurity.rejectWebSocketUpgrade(socket, 401, 'Unauthorized');
        return;
      }
      observedOrigins.push(String(req.headers.origin ?? ''));
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data, binary) => ws.send(data, { binary }));
      });
    })().catch(() => {
      requestSecurity.rejectWebSocketUpgrade(socket, 500, 'Upgrade failed');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    authorizeRequest: uiAuth.authorizeRelayRequest,
    port, mediaDirectory, videoPath, previewPath, previewContent, guiBundle, pluginInventory, guiRequests, bearerRequests, observedOrigins, attachmentAssistant, getHostSubscriptions: () => hostSubscriptions,
    advanceRecoveryRevision: () => { recoveryRevision += 1; return `ses_recovery_${recoveryRevision}`; },
    stop: async () => {
      await antigravityRuntime?.stop();
      assistantRuntime.close();
      dictation.stop();
      for (const client of wss.clients) client.terminate();
      for (const socket of sockets) socket.destroy();
      await Promise.race([new Promise<void>((resolve) => wss.close(() => resolve())), wait(1_000)]);
      await Promise.race([new Promise<void>((resolve) => server.close(() => resolve())), wait(1_000)]);
      uiAuth.dispose();
      await rm(mediaDirectory, { recursive: true, force: true });
    },
  };
};

const waitSocketOpen = (socket: ReturnType<ReturnType<typeof createRelayTunnelClient>['openWebSocket']>) => new Promise<void>((resolve, reject) => {
  socket.onopen = () => resolve();
  socket.onerror = () => reject(new Error('tunneled websocket error'));
  socket.onclose = (event) => reject(new Error(`tunneled websocket closed: ${event.code}`));
});

async function verifyStreamingAsrOverRelay() {
  const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(upstream, 'listening');
  const receivedAudio: Buffer[] = [];
  let finals = 0;
  let closed = 0;
  const reply = (text: string, final = false) => {
    const payload = gzipSync(Buffer.from(JSON.stringify({ result: { text } })));
    const fields = Buffer.alloc(8);
    fields.writeInt32BE(final ? -1 : 1);
    fields.writeUInt32BE(payload.length, 4);
    return Buffer.concat([Buffer.from([0x11, final ? 0x93 : 0x91, 0x11, 0]), fields, payload]);
  };
  upstream.on('connection', (socket, request) => {
    expect(request.headers['x-api-key']).toBe('fixture-asr-key');
    socket.on('close', () => { closed += 1; });
    socket.on('message', (data) => {
      const frame = Buffer.from(data as Buffer);
      if (frame[1] >> 4 === 1) { socket.send(reply('')); return; }
      const final = Boolean(frame[1] & 2);
      if (final) finals += 1;
      else receivedAudio.push(gunzipSync(frame.subarray(8)));
      socket.send(reply(final ? '你好世界。' : '你好', final));
    });
  });
  const connect = VolcengineTranscriptionSession.prototype.connect;
  const redirect = vi.spyOn(VolcengineTranscriptionSession.prototype, 'connect').mockImplementation(function () {
    this.createSocket = (_url: string, options: object) => new WebSocket(`ws://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`, options);
    return connect.call(this);
  });
  let socket: ReturnType<typeof openRuntimeWebSocket> | undefined;
  try {
    const saved = await runtimeFetch('/api/voice/volcengine', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'fixture-asr-key', sttProvider: 'volcengine', asrResourceId: 'volc.seedasr.sauc.duration' }),
    });
    expect(saved.status).toBe(200);
    await refreshRuntimeUrlAuthToken();
    socket = openRuntimeWebSocket(getRuntimeUrlResolver().websocket('/api/dictation/ws'));
    const messages: Array<{ type: string; dictationId?: string; text?: string }> = [];
    socket.onmessage = (event) => { messages.push(JSON.parse(String(event.data))); };
    await waitSocketOpen(socket);
    await eventually(() => messages.some((message) => message.type === 'ready'), 'ASR Relay handshake did not reach ready');
    const send = (message: object) => socket!.send(JSON.stringify(message));
    for (const id of ['finish', 'cancel']) {
      send({ type: 'start', dictationId: id, format: 'audio/pcm;rate=16000;bits=16' });
      await eventually(() => messages.some((message) => message.type === 'ack' && message.dictationId === id), 'ASR start was not acknowledged');
      const pcm = Buffer.alloc(6400); // One 200 ms PCM16 chunk.
      for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(4096, i);
      send({ type: 'chunk', dictationId: id, seq: 0, audio: pcm.toString('base64') });
      await eventually(() => messages.some((message) => message.type === 'partial' && message.dictationId === id && message.text === '你好'), 'No live ASR caption before finish over Relay');
      expect(receivedAudio.at(-1)).toEqual(pcm);
      expect(messages.some((message) => message.type === 'final' && message.dictationId === id)).toBe(false);
      const previouslyClosed = closed;
      send(id === 'finish' ? { type: 'finish', dictationId: id, finalSeq: 0 } : { type: 'cancel', dictationId: id });
      if (id === 'finish') {
        await eventually(() => messages.some((message) => message.type === 'final' && message.text === '你好世界。'), 'Final ASR transcript did not cross Relay');
      }
      await eventually(() => closed > previouslyClosed, 'ASR upstream socket was not cleaned up');
    }
    expect(finals).toBe(1);
    expect(messages.some((message) => message.type === 'final' && message.dictationId === 'cancel')).toBe(false);
  } finally {
    socket?.close();
    redirect.mockRestore();
    for (const connection of upstream.clients) connection.terminate();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
}

describe('private relay compiled-process boundary', () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => { try { await cleanup?.(); } finally { cleanup = undefined; vi.unstubAllEnvs(); } });

  it.each([
    { clientBatch: true, hostBatch: true },
    { clientBatch: true, hostBatch: false },
    { clientBatch: false, hostBatch: true },
  ])('does not batch-delay remote desktop through real auth and Relay ($clientBatch/$hostBatch)', { timeout: 30_000 }, async ({ clientBatch, hostBatch }) => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'yuri-relay-desktop-latency-'));
    const binary = path.join(temp, 'yuri-relay');
    let relay: Awaited<ReturnType<typeof startCompiledRelay>> | undefined;
    let origin: Awaited<ReturnType<typeof startOrigin>> | undefined;
    let host: ReturnType<typeof startRelayHost> | undefined;
    let client: ReturnType<typeof createRelayTunnelClient> | undefined;
    cleanup = async () => {
      client?.close();
      host?.stop();
      await Promise.all([origin?.stop(), stopRelay(relay)]);
      await rm(temp, { recursive: true, force: true });
    };
    const entrypoint = fileURLToPath(new URL('../../../../relay-server/bin/yuri-relay.js', import.meta.url));
    const compile = spawn('bun', ['build', '--compile', entrypoint, '--outfile', binary], { stdio: 'ignore' });
    expect((await once(compile, 'exit'))[0]).toBe(0);
    relay = await startCompiledRelay(binary, await freePort());
    origin = await startOrigin();
    const identity = await buildIdentity();
    host = startRelayHost({ authorizeRequest: origin.authorizeRequest, relayUrl: relay.url, identity, getLocalPort: () => origin!.port,
      batch: hostBatch, batchWindowMs: 2_000, onStatus() {}, logger: { warn() {}, info() {} } });
    client = createRelayTunnelClient({ relayUrl: relay.url, serverId: identity.serverId, hostEncPubJwk: identity.hostEncPubJwk,
      batch: clientBatch, batchWindowMs: 2_000, pingIntervalMs: 60_000 });
    await eventually(() => host!.getStatus().state === 'connected' && client!.getStatus().state === 'connected', 'tunnel did not connect');
    const unauthorized = client.openWebSocket('/api/remote-desktop/ws');
    await expect(waitSocketOpen(unauthorized)).rejects.toThrow();
    const tokenResponse = await client.fetch('/auth/url-token', { method: 'POST', headers: { authorization: 'Bearer client-token' } });
    expect(tokenResponse.status).toBe(200);
    const { token } = await tokenResponse.json() as { token: string };
    const socket = client.openWebSocket(`/api/remote-desktop/ws?yuri_url_token=${encodeURIComponent(token)}`);
    await waitSocketOpen(socket);
    const messages: Array<string | ArrayBuffer> = [];
    socket.onmessage = ({ data }) => { messages.push(data); };
    const start = performance.now();
    for (let i = 0; i < 50; i += 1) socket.send(`input:${i}`);
    const frame = new Uint8Array(1024 * 1024).fill(7);
    socket.send(frame);
    frame.fill(0);
    await eventually(() => messages.length === 51, 'remote desktop data waited for the batch window', 1_000);
    const elapsedMs = performance.now() - start;
    expect(messages.slice(0, 50)).toEqual(Array.from({ length: 50 }, (_, i) => `input:${i}`));
    expect(new Uint8Array(messages[50] as ArrayBuffer)).toEqual(new Uint8Array(1024 * 1024).fill(7));
    console.info('Relay remote desktop scheduling', { clientBatch, hostBatch, messages: messages.length, elapsedMs });
    expect(origin.observedOrigins).toEqual([`http://127.0.0.1:${origin.port}`]);
    socket.close();
  });

  it.skipIf(!process.env.YURI_RELAY_WORKER_TEST_URL)('carries real encrypted Host/Client HTTP, SSE and authenticated WebSockets across Workers', { timeout: 30_000 }, async () => {
    const relayUrl = process.env.YURI_RELAY_WORKER_TEST_URL;
    if (!relayUrl) throw new Error('Worker test endpoint required');
    const temp = await mkdtemp(path.join(os.tmpdir(), 'yuri-worker-e2e-'));
    vi.stubEnv('YURI_DATA_DIR', temp);
    let origin: Awaited<ReturnType<typeof startOrigin>> | undefined;
    let host: ReturnType<typeof startRelayHost> | undefined;
    let client: ReturnType<typeof createRelayTunnelClient> | undefined;
    cleanup = async () => {
      client?.close(); host?.stop(); await origin?.stop();
      await rm(temp, { recursive: true, force: true });
    };
    origin = await startOrigin();
    const identity = await buildIdentity();
    host = startRelayHost({ authorizeRequest: origin.authorizeRequest, relayUrl, identity, getLocalPort: () => origin!.port,
      batchWindowMs: 5, onStatus() {}, logger: { warn() {}, info() {} } });
    client = createRelayTunnelClient({ relayUrl, serverId: identity.serverId, hostEncPubJwk: identity.hostEncPubJwk,
      batchWindowMs: 5, helloRetryMs: 50 });
    await eventually(() => host!.getStatus().state === 'connected' && client!.getStatus().state === 'connected', 'Worker E2EE tunnel did not connect');

    expect((await client.fetch('/api/event')).status).toBe(403);
    const headers = { authorization: 'Bearer client-token' };
    const httpResponse = await client.fetch('/api/e2e/http', { method: 'POST', headers, body: 'worker-stream-body' });
    expect(await httpResponse.json()).toEqual({ body: 'worker-stream-body', hasRelayConnection: true });
    const snapshot = await client.fetch('/api/e2e/initialization', { headers });
    expect(await snapshot.json()).toEqual(initializationSnapshot);
    const sse = await client.fetch('/api/e2e/sse', { headers });
    const reader = sse.body!.getReader(); const chunks: Uint8Array[] = [];
    while (true) { const item = await reader.read(); if (item.done) break; chunks.push(item.value); }
    expect(chunks.length).toBeGreaterThan(1);
    expect(Buffer.concat(chunks).toString()).toBe('data: one\n\ndata: two\n\ndata: three\n\n');

    const denied = client.openWebSocket('/api/remote-desktop/ws');
    await expect(waitSocketOpen(denied)).rejects.toThrow();
    const tokenResponse = await client.fetch('/auth/url-token', { method: 'POST', headers });
    const { token } = await tokenResponse.json() as { token: string };
    const socket = client.openWebSocket(`/api/remote-desktop/ws?yuri_url_token=${encodeURIComponent(token)}`);
    await waitSocketOpen(socket);
    const messages: Array<string | ArrayBuffer> = [];
    socket.onmessage = ({ data }) => { messages.push(data); };
    for (let index = 0; index < 50; index += 1) socket.send(`input:${index}`);
    const image = new Uint8Array(1024 * 1024).fill(7);
    socket.send(image); image.fill(0);
    await eventually(() => messages.length === 51, 'Worker dropped or reordered encrypted remote desktop frames');
    expect(messages.slice(0, 50)).toEqual(Array.from({ length: 50 }, (_, index) => `input:${index}`));
    expect(new Uint8Array(messages[50] as ArrayBuffer)).toEqual(new Uint8Array(1024 * 1024).fill(7));
    expect(origin.observedOrigins).toEqual([`http://127.0.0.1:${origin.port}`]);
    socket.close();
  });

  it('recovers HTTP and the retained SDK event pipeline after phone, Host, and combined disconnects', { timeout: 60_000 }, async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'yuri-relay-recovery-'));
    const binary = path.join(temp, 'yuri-relay');
    let relay: Awaited<ReturnType<typeof startCompiledRelay>> | undefined;
    let origin: Awaited<ReturnType<typeof startOrigin>> | undefined = undefined;
    let host: ReturnType<typeof startRelayHost> | undefined;
    let client: ReturnType<typeof createRelayTunnelClient> | undefined = undefined;
    let pipeline: ReturnType<typeof createEventPipeline> | undefined = undefined;
    let phoneWire: WebSocket | undefined;
    let capacityBlocker: WebSocket | undefined = undefined;
    let discardWireMessages = false;
    const previousResolver = getRuntimeUrlResolver();
    const runtimeWindow = Object.assign(new EventTarget(), { location: new URL('https://relay-runtime.example') });
    const runtimeDocument = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('window', runtimeWindow);
    vi.stubGlobal('document', runtimeDocument);
    cleanup = async () => {
      pipeline?.cleanup();
      deactivateRelayTunnel();
      client?.close();
      capacityBlocker?.terminate();
      host?.stop();
      setRuntimeBearerToken(null);
      setRuntimeUrlResolver(previousResolver);
      vi.unstubAllGlobals();
      await Promise.all([origin?.stop(), stopRelay(relay)]);
      await rm(temp, { recursive: true, force: true });
    };
    const entrypoint = fileURLToPath(new URL('../../../../relay-server/bin/yuri-relay.js', import.meta.url));
    const compile = spawn('bun', ['build', '--compile', entrypoint, '--outfile', binary], { stdio: 'ignore' });
    expect((await once(compile, 'exit'))[0]).toBe(0);
    const port = await freePort();
    vi.stubEnv('YURI_RELAY_SERVER_MAX_CLIENTS_PER_HOST', '1');
    relay = await startCompiledRelay(binary, port);
    origin = await startOrigin({ recoveryEvents: true });
    const identity = await buildIdentity();
    const startHost = () => startRelayHost({ authorizeRequest: origin!.authorizeRequest, relayUrl: relay!.url, identity, getLocalPort: () => origin!.port,
      onStatus() {}, logger: { warn() {}, info() {} }, reconnectBaseDelayMs: 30, reconnectMaxDelayMs: 100 });
    host = startHost();
    await eventually(() => host!.getStatus().state === 'connected', 'Host did not register');
    capacityBlocker = new WebSocket(`${relay.url}?v=1&role=client&serverId=${identity.serverId}`);
    await once(capacityBlocker, 'open');
    client = createRelayTunnelClient({ relayUrl: relay.url, serverId: identity.serverId, hostEncPubJwk: identity.hostEncPubJwk,
      helloRetryMs: 20, helloTimeoutMs: 500, pingIntervalMs: 100, pingTimeoutMs: 50,
      reconnectBaseDelayMs: 20, reconnectMaxDelayMs: 100, batchWindowMs: 0,
      createWireSocket: (url) => {
        const socket = new WebSocket(url);
        phoneWire = socket;
        const wire = {
          get readyState() { return socket.readyState; },
          send: (data: string | ArrayBuffer | Uint8Array) => socket.send(data),
          close: (code?: number, reason?: string) => socket.close(code, reason),
          onopen: null as (() => void) | null,
          onmessage: null as ((event: { data: unknown }) => void) | null,
          onclose: null as ((event: { code: number; reason: string }) => void) | null,
          onerror: null as (() => void) | null,
        };
        socket.on('open', () => wire.onopen?.());
        socket.on('message', (data, binary) => {
          if (!discardWireMessages) wire.onmessage?.({ data: binary ? new Uint8Array(data as Buffer) : data.toString() });
        });
        socket.on('close', (code, reason) => wire.onclose?.({ code, reason: reason.toString() }));
        socket.on('error', () => wire.onerror?.());
        return wire;
      },
    });
    await eventually(() => client!.getStatus().lastError === 'relay connection limit reached', 'real Relay did not reject the capacity-limited client');
    capacityBlocker.terminate();
    configureRuntimeUrlResolver({ apiBaseUrl: 'https://relay-runtime.example' });
    setRuntimeBearerToken('client-token');
    adoptRelayTunnel({ relayUrl: relay.url, serverId: identity.serverId, hostEncPubJwk: identity.hostEncPubJwk }, client);
    opencodeClient.reconnectToRuntimeBaseUrl();
    const observed = new Set<string>();
    let compensations = 0;
    pipeline = createEventPipeline({ sdk: opencodeClient.getSdkClient(), transport: 'sse', heartbeatTimeoutMs: 300,
      reconnectDelayMs: 20, onCompensation: () => { compensations += 1; },
      onEvent: (_directory, payload) => {
        if (payload.type === 'session.status') observed.add(payload.properties.sessionID);
      },
    });
    await eventually(() => observed.has('ses_recovery_0'), 'initial session event was not received');
    for (const scenario of ['phone', 'host', 'phone-then-host', 'host-then-phone', 'relay-restart', 'lock-screen', 'silent-return-path'] as const) {
      const before = compensations;
      const expected = origin.advanceRecoveryRevision();
      if (scenario === 'phone' || scenario === 'phone-then-host') phoneWire!.terminate();
      if (scenario === 'host' || scenario === 'phone-then-host' || scenario === 'host-then-phone') {
        host.stop();
        if (scenario === 'host-then-phone') phoneWire!.terminate();
        await wait(60);
        host = startHost();
      }
      if (scenario === 'relay-restart') {
        const old = relay;
        relay = undefined;
        await stopRelay(old);
        relay = await startCompiledRelay(binary, port);
      }
      if (scenario === 'lock-screen') {
        runtimeDocument.visibilityState = 'hidden';
        runtimeDocument.dispatchEvent(new Event('visibilitychange'));
        discardWireMessages = true;
        phoneWire!.terminate();
        await wait(100);
        discardWireMessages = false;
        runtimeDocument.visibilityState = 'visible';
        runtimeDocument.dispatchEvent(new Event('visibilitychange'));
        runtimeWindow.dispatchEvent(new Event('yuri:system-resume'));
      }
      if (scenario === 'silent-return-path') {
        const staleWire = phoneWire;
        discardWireMessages = true;
        const traffic = setInterval(() => {
          void client!.fetch('/api/e2e/http', { method: 'POST', headers: { authorization: 'Bearer client-token' }, body: 'still-sending' })
            .catch(() => undefined);
        }, 10);
        try {
          await eventually(() => phoneWire !== staleWire, 'outbound traffic concealed the dead return path');
        } finally {
          clearInterval(traffic);
          discardWireMessages = false;
        }
      }
      await eventually(() => client!.getStatus().state === 'connected' && compensations > before,
        `${scenario}: tunnel or SDK event subscription did not reconnect`);
      const response = await client.fetch('/api/e2e/http', { method: 'POST', headers: { authorization: 'Bearer client-token' }, body: scenario });
      expect(await response.json()).toEqual({ body: scenario, hasRelayConnection: true });
      await eventually(() => observed.has(expected) && compensations > before, `${scenario}: HTTP recovered but session events or compensation remained stuck`);
      expect(origin.getHostSubscriptions()).toBe(1);
    }
  });

  it('carries authenticated HTTP, SSE, URL-token WebSocket, restart recovery, and cleanup across compiled Relay', { timeout: 60_000 }, async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'yuri-relay-e2e-'));
    vi.stubEnv('YURI_DATA_DIR', path.join(temp, 'host-data'));
    const binary = path.join(temp, 'yuri-relay');
    let relay: Awaited<ReturnType<typeof startCompiledRelay>> | undefined;
    let origin: Awaited<ReturnType<typeof startOrigin>> | undefined = undefined;
    let host: ReturnType<typeof startRelayHost> | undefined = undefined;
    let client: ReturnType<typeof createRelayTunnelClient> | undefined = undefined;
    cleanup = async () => {
      const results = await Promise.allSettled([Promise.resolve(client?.close()), Promise.resolve(host?.stop()), origin?.stop(), stopRelay(relay)]);
      await rm(temp, { recursive: true, force: true });
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    };
    const relayEntrypoint = fileURLToPath(new URL('../../../../relay-server/bin/yuri-relay.js', import.meta.url));
    const compile = spawn('bun', ['build', '--compile', relayEntrypoint, '--outfile', binary], { stdio: ['ignore', 'pipe', 'pipe'] });
    let compileStderr = '';
    compile.stderr?.on('data', (chunk: Buffer | string) => {
      compileStderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    const [compileExitCode] = await once(compile, 'exit');
    if (compileExitCode !== 0) throw new Error(`relay compilation failed with code ${compileExitCode}: ${compileStderr}`);
    const port = await freePort();
    relay = await startCompiledRelay(binary, port);
    origin = await startOrigin({ antigravity: true });
    const identity = await buildIdentity();
    host = startRelayHost({ authorizeRequest: origin.authorizeRequest, relayUrl: relay.url, identity, getLocalPort: () => origin.port, onStatus: () => {}, logger: { warn: () => {}, info: () => {} } });
    let receivedBytes = 0;
    client = createRelayTunnelClient({
      relayUrl: relay.url, serverId: identity.serverId, hostEncPubJwk: identity.hostEncPubJwk,
      helloRetryMs: 50, helloTimeoutMs: 2_000, pingIntervalMs: 500, pingTimeoutMs: 250,
      reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 250, batchWindowMs: 5,
      createWireSocket: (url) => {
        const socket = new globalThis.WebSocket(url);
        socket.binaryType = 'arraybuffer';
        const wire = {
          get readyState() { return socket.readyState; },
          send: (data: string | ArrayBuffer | Uint8Array) => socket.send(data as string | ArrayBuffer),
          close: (code?: number, reason?: string) => socket.close(code, reason),
          onopen: null as (() => void) | null,
          onmessage: null as ((event: { data: unknown }) => void) | null,
          onclose: null as ((event: { code: number; reason: string }) => void) | null,
          onerror: null as (() => void) | null,
        };
        socket.onopen = () => wire.onopen?.();
        socket.onmessage = (event) => {
          receivedBytes += typeof event.data === 'string' ? Buffer.byteLength(event.data) : event.data.byteLength;
          wire.onmessage?.({ data: event.data });
        };
        socket.onclose = (event) => wire.onclose?.({ code: event.code, reason: event.reason });
        socket.onerror = () => wire.onerror?.();
        return wire;
      },
    });

    await eventually(() => host!.getStatus().state === 'connected' && client!.getStatus().state === 'connected', 'host and TypeScript client did not connect');
    // 0.2.31 mobile checks health without a bearer before redeeming its pairing.
    const health = await client.fetch('/health');
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });
    expect(health.headers.get('set-cookie')).toBeNull();
    for (const route of ['/auth/session', '/api/e2e/initialization']) {
      expect((await client.fetch(route)).status).toBe(403);
    }
    const directSsh = await fetch(`http://127.0.0.1:${origin.port}/auth/url-token`, {
      method: 'POST', headers: { authorization: 'Bearer ssh-token' },
    });
    expect(directSsh.status).toBe(200);
    const sshUrlToken = (await directSsh.json()).token;
    for (const route of ['/auth/session', '/api/e2e/initialization', '/api/e2e/sse']) {
      expect((await client.fetch(route, { headers: { authorization: 'Bearer ssh-token' } })).status).toBe(403);
    }
    const unpairedSocket = client.openWebSocket(`/api/terminal/ws?yuri_url_token=${encodeURIComponent(sshUrlToken)}`);
    await expect(waitSocketOpen(unpairedSocket)).rejects.toThrow();
    expect(origin.observedOrigins).toEqual([]);
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('stream-')); controller.enqueue(new TextEncoder().encode('body')); controller.close(); },
    });
    const httpResponse = await client.fetch('/api/e2e/http', { method: 'POST', headers: { authorization: 'Bearer client-token' }, body, duplex: 'half' } as RequestInit);
    expect(httpResponse.status).toBe(200);
    expect(await httpResponse.json()).toEqual({ body: 'stream-body', hasRelayConnection: true });

    const sessionRoute = '/api/yuri/antigravity/sessions';
    const relayJson = { authorization: 'Bearer client-token', 'content-type': 'application/json' };
    const createdSession = await client.fetch(sessionRoute, {
      method: 'POST', headers: relayJson, body: JSON.stringify({ directory: origin.mediaDirectory }),
    });
    const creation = await createdSession.json() as { session: { id: string } };
    expect(createdSession.status, JSON.stringify(creation)).toBe(201);
    const { session } = creation;
    const shellRoute = `${sessionRoute}/${session.id}/shell`;
    const command = process.platform === 'win32' ? 'echo relay-shell' : 'printf relay-shell';
    const shellBody = JSON.stringify({ messageId: 'relay-shell', command });
    const deniedShell = await client.fetch(shellRoute, { method: 'POST', headers: { 'content-type': 'application/json' }, body: shellBody });
    expect(deniedShell.status).toBe(403);
    const acceptedShell = await client.fetch(shellRoute, { method: 'POST', headers: relayJson, body: shellBody });
    expect(acceptedShell.status).toBe(202);
    await eventually(async () => {
      const response = await client!.fetch(`${sessionRoute}/${session.id}`, { headers: relayJson });
      const snapshot = await response.json();
      if (snapshot.phase !== 'idle') return false;
      expect(snapshot.turns).toMatchObject([{ mode: 'shell', status: 'completed', blocks: [{ exitCode: 0, text: expect.stringContaining('relay-shell') }] }]);
      return true;
    }, 'authenticated Relay did not return the saved shell result');

    const beforeSnapshot = receivedBytes;
    const compressed = await client.fetch('/api/e2e/initialization', { headers: { authorization: 'Bearer client-token' } });
    expect(compressed.status).toBe(200);
    expect(await compressed.json()).toEqual(initializationSnapshot);
    expect(receivedBytes - beforeSnapshot).toBeLessThan(Buffer.byteLength(JSON.stringify(initializationSnapshot)) / 4);

    const sseResponse = await client.fetch('/api/e2e/sse', { headers: { authorization: 'Bearer client-token' } });
    const reader = sseResponse.body!.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
    expect(chunks.length).toBeGreaterThan(1);
    expect(new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))))).toBe('data: one\n\ndata: two\n\ndata: three\n\n');

    const denied = await client.fetch('/api/event');
    expect(denied.status).toBe(403);
    const hostEvents = await client.fetch('/api/event', { headers: { authorization: 'Bearer client-token' } });
    expect(hostEvents.status).toBe(200);
    const frames = (await hostEvents.text()).trim().split('\n\n').map((block) => JSON.parse(block.slice(6)));
    expect(frames.map((frame) => (frame.payload ?? frame).type)).toEqual(['session.execution.started', 'session.updated', 'yuri:session-metadata']);
    expect(frames[1]).toMatchObject({ directory: '/repo', payload: { properties: { info: { title: 'Relay title' } } } });
    await eventually(() => origin!.getHostSubscriptions() === 0, 'closed Relay SSE leaked Host subscriber');

    const tokenResponse = await client.fetch('/auth/url-token', { method: 'POST', headers: { authorization: 'Bearer client-token' } });
    const { token } = await tokenResponse.json() as { token: string };
    expect(token.startsWith('yuri_url_')).toBe(true);
    const socket = client.openWebSocket(`/api/terminal/ws?yuri_url_token=${encodeURIComponent(token)}`);
    await waitSocketOpen(socket);
    const messages: Array<string | ArrayBuffer> = [];
    const received = new Promise<void>((resolve) => {
      socket.onmessage = (event) => { messages.push(event.data); if (messages.length === 2) resolve(); };
    });
    socket.send('hello');
    socket.send(new Uint8Array([1, 2, 3]));
    await received;
    expect(messages[0]).toBe('hello');
    expect([...new Uint8Array(messages[1] as ArrayBuffer)]).toEqual([1, 2, 3]);
    socket.close();
    await eventually(() => origin.observedOrigins.length === 1, 'origin did not observe websocket upgrade');
    expect(origin.observedOrigins[0]).toBe(`http://127.0.0.1:${origin.port}`);
    expect(origin.bearerRequests).toEqual(['Bearer client-token', 'Bearer client-token']);

    const stoppedRelay = relay;
    relay = undefined;
    await stopRelay(stoppedRelay);
    relay = await startCompiledRelay(binary, port);
    await eventually(() => host!.getStatus().state === 'connected' && client!.getStatus().state === 'connected', 'host and client did not reconnect after Relay restart');
    const recovered = await client.fetch('/api/e2e/http', { method: 'POST', headers: { authorization: 'Bearer client-token' }, body: 'recovered' });
    expect(await recovered.json()).toEqual({ body: 'recovered', hasRelayConnection: true });
    const previousResolver = getRuntimeUrlResolver();
    try {
      configureRuntimeUrlResolver({ apiBaseUrl: 'http://127.0.0.1:1' });
      opencodeClient.reconnectToRuntimeBaseUrl();
      const sdk = opencodeClient.getSdkClient();
      configureRuntimeUrlResolver({ apiBaseUrl: 'https://relay-runtime.example' });
      setRuntimeBearerToken('client-token');
      adoptRelayTunnel({ relayUrl: relay.url, serverId: identity.serverId, hostEncPubJwk: identity.hostEncPubJwk }, client);
      vi.stubGlobal('window', { location: new URL('https://relay-runtime.example'), addEventListener() {}, removeEventListener() {} });
      try {
        const assistantID = origin.attachmentAssistant.id;
        const uploadPath = `/api/yuri/assistants/${assistantID}/contact/attachments`;
        for (const headers of [{}, { authorization: 'Bearer invalid-token' }]) {
          expect((await client.fetch(`${uploadPath}/denied`, { method: 'PUT', headers, body: previewPng })).status).toBe(403);
        }
        const attachmentParts: Awaited<ReturnType<typeof uploadAssistantAttachment>>[] = [];
        for (const [index, file] of [
          new File([previewPng], '截图.png', { type: 'image/png' }),
          new File([JSON.stringify({ text: '附件原始字节', padding: 'x'.repeat(128 * 1024) })], '附件.json', { type: 'application/json' }),
        ].entries()) {
          const uploadID = `relay-upload-${index}`;
          const descriptor = await uploadAssistantAttachment(assistantID, file, uploadID);
          attachmentParts.push(descriptor);
          expect(descriptor).toMatchObject({
            type: 'file', filename: file.name, mime: file.type, size: file.size,
            sha256: crypto.createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex'),
          });
          expect(await uploadAssistantAttachment(assistantID, file, uploadID)).toEqual(descriptor);
          const download = await runtimeFetch(`${uploadPath}/${descriptor.attachmentID}`);
          expect(download.status).toBe(200);
          expect(Buffer.from(await download.arrayBuffer())).toEqual(Buffer.from(await file.arrayBuffer()));
          expect((await client.fetch(`${uploadPath}/${descriptor.attachmentID}`)).status).toBe(403);
        }
        const admission = await runtimeFetch(`/api/yuri/assistants/${assistantID}/messages`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messageID: 'relay-attachment-message', parts: [{ type: 'text', text: 'Check these attachments' }, ...attachmentParts] }),
        });
        expect(admission.status, await admission.text()).toBe(202);
        const contactPage = await runtimeFetch(`/api/yuri/assistants/${assistantID}/contact/messages?messageID=relay-attachment-message`);
        expect(contactPage.status).toBe(200);
        const contactJson = await contactPage.text();
        for (const part of attachmentParts) expect(contactJson).toContain(part.attachmentID);
        const gui = createGuiClient(new AbortController().signal);
        const files = createWebFilesAPI({ getDirectory: () => path.dirname(origin.previewPath) });
        expect(Buffer.byteLength(origin.guiBundle.code)).toBeGreaterThan(2_270_000);
        for (const route of ['/api/plugin', '/api/plugin/gui?id=preview-fixture', `/api/fs/stat?path=${encodeURIComponent(origin.previewPath)}`, `/api/fs/raw?path=${encodeURIComponent(origin.previewPath)}`]) {
          expect((await client.fetch(route)).status).toBe(403);
          expect((await client.fetch(route, { headers: { authorization: 'Bearer invalid-token' } })).status).toBe(403);
        }
        expect((await gui.plugin.list()).data).toEqual(origin.pluginInventory);
        expect((await gui.plugin.gui({ id: 'preview-fixture' })).data).toEqual(origin.guiBundle);
        const initialStat = await files.statFile(origin.previewPath, { fingerprint: true });
        expect(initialStat).toMatchObject({ isFile: true, size: Buffer.byteLength(origin.previewContent) });
        expect(await files.readFile(origin.previewPath)).toMatchObject({ content: origin.previewContent, exists: true });
        expect(await files.readFile(origin.previewPath, { optional: true })).toMatchObject({ content: origin.previewContent, exists: true });
        const updated = '远端 更新后的内容 ✓';
        await fsPromises.writeFile(origin.previewPath, updated);
        const updatedStat = await files.statFile(origin.previewPath, { fingerprint: true });
        expect(updatedStat.size).toBe(Buffer.byteLength(updated));
        expect(updatedStat.sha256).not.toBe(initialStat.sha256);
        expect(await files.readFile(origin.previewPath)).toMatchObject({ content: updated });
        const beforeRestart = relay;
        relay = undefined;
        await stopRelay(beforeRestart);
        await eventually(() => client!.getStatus().state !== 'connected', 'client did not observe Relay shutdown');
        relay = await startCompiledRelay(binary, port);
        await eventually(() => host!.getStatus().state === 'connected' && client!.getStatus().state === 'connected', 'GUI tunnel did not reconnect');
        // Retain the actual SDK client across reconnection, rather than replacing it.
        expect((await gui.plugin.list()).data).toEqual(origin.pluginInventory);
        expect((await gui.plugin.gui({ id: 'preview-fixture' })).data).toEqual(origin.guiBundle);
        expect(await files.readFile(origin.previewPath)).toMatchObject({ content: updated });
        expect(origin.guiRequests).toEqual(['/api/plugin', '/api/plugin/gui', '/api/plugin', '/api/plugin/gui']);
      } finally {
        vi.unstubAllGlobals();
      }
      await verifyStreamingAsrOverRelay();
      // Only the external synthesizer is mocked: runtime routing, auth, Host route,
      // encrypted tunnel and compiled Relay process all remain real.
      const realFetch = globalThis.fetch;
      let upstreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
      let upstreamSignal: AbortSignal | undefined;
      const speechFetch = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        if (String(input) === 'https://openspeech.bytedance.com/api/v1/sts/token') {
          expect(new Headers(init?.headers).get('X-Api-Key')).toBe('fixture-speech-key');
          const claims = Buffer.from(JSON.stringify({ aud: ['fixture-app'], exp: Math.floor(Date.now() / 1000) + 300 })).toString('base64url');
          return Promise.resolve(Response.json({ jwt_token: `header.${claims}.signature` }));
        }
        if (String(input) !== 'https://openspeech.bytedance.com/api/v3/tts/unidirectional') return realFetch(input, init);
        upstreamSignal = init?.signal ?? undefined;
        const signal = upstreamSignal;
        return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            upstreamController = controller;
            controller.enqueue(new TextEncoder().encode('{"code":0,"data":"AABAQA=="}\n'));
            signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
          },
        })));
      });
      try {
        const deniedSpeech = await client.fetch('/api/tts/speak', { method: 'POST' });
        expect(deniedSpeech.status).toBe(403);
        expect((await client.fetch('/api/voice/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"kind":"tts"}' })).status).toBe(403);
        expect((await client.fetch('/api/voice/volcengine')).status).toBe(403);
        expect((await client.fetch('/api/voice/volcengine', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(403);
        const saved = await realFetch(`http://127.0.0.1:${origin.port}/api/voice/settings`, {
          method: 'PUT', headers: { authorization: 'Bearer client-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: 'fixture-speech-key', voice: 'zh_female_vv_uranus_bigtts', showMessageTTSButtons: true, voiceProvider: 'volcengine', dictationEnabled: true, sttProvider: 'volcengine' }),
        });
        expect(saved.status).toBe(200);
        const mobileSettings = await (await runtimeFetch('/api/voice/settings')).json();
        expect(mobileSettings).toMatchObject({ showMessageTTSButtons: true, voiceProvider: 'volcengine', dictationEnabled: true, sttProvider: 'volcengine' });
        expect(mobileSettings.configured).toBe(true);
        expect(JSON.stringify(mobileSettings)).not.toContain('fixture-speech-key');
        for (const kind of ['asr', 'tts'] as const) {
          const ticket = await requestSpeechSession(kind, new AbortController().signal);
          expect(ticket).toMatchObject({ transport: 'volcengine-direct', appId: 'fixture-app' });
          expect(JSON.stringify(ticket)).not.toContain('fixture-speech-key');
        }
        for (const outcome of ['done', 'error', 'cancel'] as const) {
          upstreamSignal = undefined;
          upstreamController = undefined;
          const abort = new AbortController();
          try {
            const speechResponse = await runtimeFetch('/api/tts/speak', {
              method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' }, signal: abort.signal,
              body: JSON.stringify({ text: 'Relay speech test' }),
            });
            expect(speechResponse.status).toBe(200);
            expect(speechResponse.headers.get('content-type')).toContain('application/x-ndjson');
            const audioReader = speechResponse.body!.getReader();
            const first = await audioReader.read();
            expect(new TextDecoder().decode(first.value)).toBe('{"type":"audio","data":"AABAQA=="}\n');
            // Upstream has not sent success or EOF, yet PCM is already at the client.
            expect(upstreamSignal?.aborted).toBe(false);
            if (outcome === 'cancel') {
              abort.abort();
              await eventually(() => upstreamSignal?.aborted === true, 'TTS cancellation did not cross Relay to upstream');
              await expect(audioReader.read()).rejects.toThrow();
            } else {
              upstreamController!.enqueue(new TextEncoder().encode(outcome === 'done' ? '{"code":20000000}\n' : '{"code":45000001}\n'));
              upstreamController!.close();
              let tail = '';
              while (true) {
                const part = await audioReader.read();
                if (part.done) break;
                tail += new TextDecoder().decode(part.value);
              }
              expect(JSON.parse(tail)).toMatchObject({ type: outcome });
            }
            audioReader.releaseLock();
          } finally {
            abort.abort();
          }
        }
      } finally {
        speechFetch.mockRestore();
      }
      const agents = await sdk.agent.list({ location: { directory: '/remote/worktrees/project/feature' } });
      expect(agents.data[0].name).toBe('Remote Build');
      const received: Uint8Array[] = [];
      let ended = false;
      let released = false;
      Object.assign(globalThis, { [NATIVE_RELAY_ASSET_BRIDGE_KEY]: {
        openAsset: async ({ assetId }: { assetId: string }) => ({ assetId, url: `yuri-asset://v/${assetId}` }),
        writeChunk: async (_id: string, bytes: Uint8Array) => { received.push(bytes.slice()); },
        endAsset: async () => { ended = true; },
        abortAsset: async () => {},
        releaseAsset: async () => { released = true; },
      } });
      const deniedImage = await client.fetch('/api/fs/raw?path=%2Fremote%2Ficons-zoom.png');
      expect(deniedImage.status).toBe(403);
      for (const intent of ['inline', 'preview'] as const) {
        received.length = 0;
        ended = false;
        released = false;
        const image = await acquireRuntimeImage('/remote/icons-zoom.png', new AbortController().signal, intent);
        expect(image.url).toMatch(/^yuri-asset:\/\/v\//);
        await eventually(() => ended, 'relay image did not finish writing to native bridge');
        expect(Buffer.concat(received)).toEqual(previewPng);
        const savedImage = await readRelayImageDisplayBlob(image.url);
        expect(Buffer.from(await savedImage!.arrayBuffer())).toEqual(previewPng);
        image.release();
        await eventually(() => released, 'native image lease was not released');
      }
      for (const [range, expectedRange, bytes] of [['bytes=0-1', 'bytes 0-1/10', '01'], ['bytes=7-', 'bytes 7-9/10', '789']]) {
        const response = await runtimeFetch('/api/fs/raw', { query: { path: origin.videoPath }, headers: { Range: range } });
        expect(response.status).toBe(206);
        expect(response.headers.get('content-range')).toBe(expectedRange);
        expect(response.headers.get('accept-ranges')).toBe('bytes');
        expect(response.headers.get('content-type')).toBe('video/mp4');
        expect(await response.text()).toBe(bytes);
      }
      const downloadProgress: Array<number | null> = [];
      const savedVideo = await materializeImageBlob({ kind: 'video', sourceUrl: `file://${origin.videoPath}` }, undefined, percent => downloadProgress.push(percent));
      expect(await savedVideo.blob.text()).toBe('0123456789');
      expect(downloadProgress[0]).toBe(0);
      expect(downloadProgress).toContain(99);
      expect(downloadProgress.at(-1)).toBe(100);
      expect(downloadProgress).not.toContain(null);
    } finally {
      resetRelayImageStreamForTests();
      Reflect.deleteProperty(globalThis, NATIVE_RELAY_ASSET_BRIDGE_KEY);
      deactivateRelayTunnel();
      setRuntimeBearerToken(null);
      setRuntimeUrlResolver(previousResolver);
    }
  });
});
