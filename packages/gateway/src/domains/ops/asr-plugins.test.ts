import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { GatewayRouter, type GatewayWebSocket } from '../../core/router.ts';
import { createVoiceService } from './voice.ts';
import {
  DICTATION_BINARY_MAGIC_0,
  DICTATION_BINARY_MAGIC_1,
  DICTATION_CODEC_OPUS,
  DICTATION_CODEC_PCM16,
  pcm16ToWav,
} from './dictation-ws.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function dispatch(
  router: GatewayRouter,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  urlPath: string,
  init: { body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers = new Headers(init.headers);
  let reqBody: BodyInit | undefined;
  if (init.body !== undefined) {
    if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) {
      reqBody = new Uint8Array(init.body);
    } else if (typeof init.body === 'string') {
      reqBody = init.body;
    } else {
      headers.set('content-type', 'application/json');
      reqBody = JSON.stringify(init.body);
    }
  }
  const request = new Request(`http://127.0.0.1${urlPath}`, { method, headers, body: reqBody });
  const response = await Effect.runPromise(router.handle(request));
  const json = await response.json().catch(() => null);
  return { status: response.status, json, headers: response.headers };
}

function writeSampleDiskPlugin(rootDir: string) {
  const pkgDir = path.join(rootDir, 'demo-asr-plugin');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify(
      {
        name: 'demo-asr-plugin',
        version: '0.1.0',
        type: 'module',
        exports: {
          './yuri-asr': './yuri-asr.mjs',
        },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(pkgDir, 'yuri-asr.mjs'),
    `
import { EventEmitter } from 'node:events';

export const pluginId = 'demo-asr-plugin';

export const providers = [
  {
    id: 'cloud-stream',
    name: 'Demo Cloud ASR',
    description: 'Cross-platform streaming ASR plugin',
    streaming: true,
    configSchema: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true },
      { key: 'mode', label: 'Mode', type: 'select', defaultValue: 'fast', options: [
        { value: 'fast', label: 'Fast' },
        { value: 'accurate', label: 'Accurate' },
      ] },
    ],
    createStreamingSession(config, ctx) {
      const ee = new EventEmitter();
      let totalBytes = 0;
      return {
        async connect() {
          ctx.storage.set('lastMode', config.mode || 'fast');
        },
        appendPcm16(chunk) {
          totalBytes += chunk.length;
          ee.emit('partial', { text: 'partial:' + totalBytes });
        },
        commit() {
          ee.emit('final', { text: 'final:' + config.mode + ':' + totalBytes + ':' + Boolean(config.apiKey) });
        },
        clear() {
          totalBytes = 0;
        },
        close() {
          ee.emit('close');
        },
        on(event, fn) {
          ee.on(event, fn);
        },
        removeAllListeners() {
          ee.removeAllListeners();
        },
      };
    },
  },
  {
    id: 'desktop-only',
    name: 'Desktop Host Local ASR',
    platforms: ['darwin', 'win32'],
    streaming: false,
    async transcribe(input) {
      return { transcript: 'desktop-clip:' + input.audio.length };
    },
  },
];
`,
  );
  return pkgDir;
}

describe('Gateway ASR plugin host', () => {
  it('discovers plugins from opencode.jsonc, redacts secrets, handles yuri.asr RPC, and streams dictation WS', async () => {
    const tmp = makeTempDir('yuri-asr-plugin-test-');
    const dataDir = path.join(tmp, 'data');
    const configDir = path.join(tmp, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    const pluginDir = writeSampleDiskPlugin(tmp);
    const configPath = path.join(configDir, 'opencode.jsonc');
    fs.writeFileSync(configPath, JSON.stringify({ plugins: [pluginDir] }, null, 2));

    const onChanged = vi.fn();
    const router = new GatewayRouter();
    const voice = createVoiceService({
      dataDir,
      desktop: true,
      env: {},
      fetchImpl: fetch,
      platform: 'darwin',
      configLocations: () => ({
        configDir,
        customPath: null,
      }),
      onSpeechSettingsChanged: onChanged,
    });
    voice.register(router);

    // 1. Discovery via GET /api/voice/settings and POST /api/rpc/yuri.asr/list
    const settingsRes = await dispatch(router, 'GET', '/api/voice/settings');
    expect(settingsRes.status).toBe(200);
    const pluginList = settingsRes.json.sttProviders.filter((p: { source: string }) => p.source === 'plugin');
    expect(pluginList.map((p: { id: string }) => p.id)).toEqual([
      'plugin:demo-asr-plugin:cloud-stream',
      'plugin:demo-asr-plugin:desktop-only',
    ]);
    const cloud = pluginList[0];
    expect(cloud.available).toBe(true);
    expect(cloud.configured).toBe(false); // apiKey required

    // 2. Rejects placeholder secret values
    const badSave = await dispatch(router, 'POST', '/api/rpc/yuri.asr/saveConfig', {
      body: { providerId: cloud.id, config: { apiKey: '********' } },
    });
    expect(badSave.status).toBe(400);

    // 3. Save config + activate via GUI-compatible RPC /api/rpc/yuri.asr/saveConfig
    const saved = await dispatch(router, 'POST', '/api/rpc/yuri.asr/saveConfig', {
      body: {
        input: {
          providerId: cloud.id,
          config: { apiKey: 'secret-token-123', mode: 'accurate' },
          activate: true,
        },
      },
    });
    expect(saved.status).toBe(200);
    expect(saved.json.output.activeProvider).toBe(cloud.id);
    expect(saved.json.output.dictationEnabled).toBe(true);
    expect(saved.json.output.provider.configured).toBe(true);
    expect(saved.json.output.config.apiKey).toBeUndefined();
    expect(saved.json.output.config.apiKeyConfigured).toBe(true);
    expect(saved.json.output.config.mode).toBe('accurate');
    expect(onChanged).toHaveBeenCalled();

    // 4. Streaming dictation over WS /api/dictation/ws
    const wsMatch = router.matchWs('/api/dictation/ws');
    expect(wsMatch).not.toBeNull();
    const wsHandler = wsMatch!.handler;
    const sent: Array<Record<string, unknown>> = [];
    const fakeWs: GatewayWebSocket = {
      id: 'ws-1',
      path: '/api/dictation/ws',
      data: {},
      send(data) {
        sent.push(JSON.parse(String(data)));
      },
      close() {},
    };
    await wsHandler.open?.(fakeWs, {} as never);
    expect(sent[0]?.type).toBe('ready');

    const waitFor = async (predicate: () => boolean) => {
      for (let i = 0; i < 50; i += 1) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    await wsHandler.message?.(
      fakeWs,
      JSON.stringify({ type: 'start', dictationId: 'd1', format: 'audio/pcm;rate=16000;bits=16;channels=1' }),
    );
    await waitFor(() => sent.some((m) => m.type === 'ack' && m.ackSeq === -1));

    const pcm = Buffer.alloc(3200);
    for (let i = 0; i < 1600; i += 1) pcm.writeInt16LE(1200, i * 2);
    await wsHandler.message?.(
      fakeWs,
      JSON.stringify({ type: 'chunk', dictationId: 'd1', seq: 0, audio: pcm.toString('base64') }),
    );
    await wsHandler.message?.(
      fakeWs,
      JSON.stringify({ type: 'finish', dictationId: 'd1', finalSeq: 0 }),
    );
    await waitFor(() => sent.some((m) => m.type === 'final'));

    expect(sent.some((m) => m.type === 'partial' && m.text === 'partial:3200')).toBe(true);
    expect(sent.some((m) => m.type === 'final' && m.text === 'final:accurate:3200:true')).toBe(true);

    // 5. Whole-clip POST /api/stt/transcribe works even for streaming-only plugin
    const wav = pcm16ToWav(pcm, 16000);
    const clipRes = await dispatch(router, 'POST', '/api/stt/transcribe', {
      headers: { 'content-type': 'audio/wav' },
      body: wav,
    });
    expect(clipRes.status).toBe(200);
    expect(clipRes.json.transcript).toBe('final:accurate:3200:true');
  });

  it('marks desktop-only ASR plugins unavailable on Linux hosts while keeping cross-platform plugins active', async () => {
    const tmp = makeTempDir('yuri-asr-linux-test-');
    const dataDir = path.join(tmp, 'data');
    const pluginDir = writeSampleDiskPlugin(tmp);

    const router = new GatewayRouter();
    const voice = createVoiceService({
      dataDir,
      desktop: false,
      env: { YURI_ASR_PLUGINS: pluginDir },
      fetchImpl: fetch,
      platform: 'linux',
      configLocations: () => ({
        configDir: tmp,
        customPath: null,
      }),
    });
    voice.register(router);

    const listRes = await dispatch(router, 'POST', '/api/rpc/yuri.asr/list', { body: { input: {} } });
    expect(listRes.status).toBe(200);
    const desktopOnly = listRes.json.output.providers.find(
      (p: { id: string }) => p.id === 'plugin:demo-asr-plugin:desktop-only',
    );
    const cloud = listRes.json.output.providers.find(
      (p: { id: string }) => p.id === 'plugin:demo-asr-plugin:cloud-stream',
    );
    expect(cloud.available).toBe(true);
    expect(desktopOnly.available).toBe(false);
    expect(desktopOnly.reason).toBe('platform_unsupported:linux');

    // Status endpoint reports unavailable for desktop-only provider on Linux
    const statusRes = await dispatch(
      router,
      'GET',
      `/api/dictation/status?provider=${encodeURIComponent(desktopOnly.id)}`,
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.json.available).toBe(false);
    expect(statusRes.json.reasonCode).toBe('platform_unsupported:linux');
  });

  it('supports binary PCM16 and binary Opus zero-transcode passthrough over local dictation WS', async () => {
    const tmp = makeTempDir('yuri-asr-binary-test-');
    const dataDir = path.join(tmp, 'data');

    const pcm = Buffer.alloc(6400); // 200ms @ 16kHz mono
    for (let i = 0; i < 3200; i += 1) {
      pcm.writeInt16LE(Math.round(Math.sin(i * 0.12) * 14000), i * 2);
    }

    let receivedOpusBytes = 0;
    let receivedPcmBytes = 0;
    const router = new GatewayRouter();
    const voice = createVoiceService({
      dataDir,
      desktop: true,
      env: {},
      fetchImpl: fetch,
      platform: 'darwin',
      configLocations: () => ({ configDir: tmp, customPath: null }),
      initialAsrPlugins: [
        {
          pluginId: 'opus-test',
          definition: {
            id: 'fast',
            name: 'Opus Fast',
            streaming: true,
            acceptsOpusFrames: true,
            createStreamingSession() {
              const listeners = new Map<string, Array<(payload: unknown) => void>>();
              const emit = (ev: string, payload: unknown) => {
                for (const fn of listeners.get(ev) ?? []) fn(payload);
              };
              return {
                async connect() {},
                appendPcm16(chunk) {
                  receivedPcmBytes += chunk.length;
                },
                appendOpusFrames(framed) {
                  receivedOpusBytes += framed.length;
                },
                commit() {
                  emit('final', { text: `pcm:${receivedPcmBytes},opus:${receivedOpusBytes}` });
                },
                clear() {},
                close() {},
                on(ev, fn) {
                  const list = listeners.get(ev) ?? [];
                  list.push(fn as (payload: unknown) => void);
                  listeners.set(ev, list);
                },
                removeAllListeners() {
                  listeners.clear();
                },
              };
            },
          },
        },
      ],
    });
    voice.register(router);

    await dispatch(router, 'POST', '/api/rpc/yuri.asr/activate', {
      body: { input: { providerId: 'plugin:opus-test:fast', dictationEnabled: true } },
    });

    const wsHandler = router.matchWs('/api/dictation/ws')!.handler;
    const sent: Array<Record<string, unknown>> = [];
    const fakeWs: GatewayWebSocket = {
      id: 'ws-bin',
      path: '/api/dictation/ws',
      data: {},
      send(data) {
        sent.push(JSON.parse(String(data)));
      },
      close() {},
    };

    await wsHandler.open?.(fakeWs, {} as never);
    expect(sent[0]).toEqual({
      type: 'ready',
      binaryChunks: true,
      codecs: ['opus', 'pcm'],
    });

    const waitFor = async (predicate: () => boolean) => {
      for (let i = 0; i < 50; i += 1) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    await wsHandler.message?.(
      fakeWs,
      JSON.stringify({ type: 'start', dictationId: 'b1', format: 'audio/pcm;rate=16000;bits=16;channels=1' }),
    );
    await waitFor(() => sent.some((m) => m.type === 'ack' && m.ackSeq === -1));

    // Chunk 0: binary PCM16
    const hdr0 = Buffer.alloc(8);
    hdr0[0] = DICTATION_BINARY_MAGIC_0;
    hdr0[1] = DICTATION_BINARY_MAGIC_1;
    hdr0[2] = DICTATION_CODEC_PCM16;
    hdr0[3] = 0;
    hdr0.writeUInt32BE(0, 4);
    await wsHandler.message?.(fakeWs, Buffer.concat([hdr0, pcm]));

    // Chunk 1: binary Opus passthrough ([u16_le(len) + packet])
    const opusPayload = Buffer.from([5, 0, 1, 2, 3, 4, 5]);
    const hdr1 = Buffer.alloc(8);
    hdr1[0] = DICTATION_BINARY_MAGIC_0;
    hdr1[1] = DICTATION_BINARY_MAGIC_1;
    hdr1[2] = DICTATION_CODEC_OPUS;
    hdr1[3] = 0;
    hdr1.writeUInt32BE(1, 4);
    await wsHandler.message?.(fakeWs, Buffer.concat([hdr1, opusPayload]));

    await wsHandler.message?.(
      fakeWs,
      JSON.stringify({ type: 'finish', dictationId: 'b1', finalSeq: 1 }),
    );
    await waitFor(() => sent.some((m) => m.type === 'final'));

    expect(sent.some((m) => m.type === 'final' && m.text === 'pcm:6400,opus:7')).toBe(true);
  });

  it('propagates unavailable IME reason and sanitized installUrl in /api/voice/settings sttProviders', async () => {
    const dataDir = makeTempDir('yuri-asr-install-url-');
    const router = new GatewayRouter();
    const voice = createVoiceService({
      dataDir,
      desktop: true,
      env: {},
      fetchImpl: fetch,
      platform: 'darwin',
      configLocations: () => ({ configDir: dataDir, globalPath: path.join(dataDir, 'missing.jsonc'), customPath: null, projectPath: null }),
      initialAsrPlugins: [
        {
          pluginId: 'ime-asr',
          definition: {
            id: 'wetype',
            name: '微信输入法',
            installUrl: 'https://z.weixin.qq.com/',
            checkAvailability: () => ({
              available: false,
              reason: '当前宿主电脑未安装微信输入法，请先安装后重试',
              installUrl: 'https://z.weixin.qq.com/',
            }),
            async transcribe() {
              return { transcript: '' };
            },
          },
        },
      ],
    });
    voice.register(router);

    const res = await dispatch(router, 'GET', '/api/voice/settings');
    expect(res.status).toBe(200);
    const providers = (res.json as { sttProviders: Array<Record<string, unknown>> }).sttProviders;
    const wetype = providers.find((p) => p.id === 'plugin:ime-asr:wetype');
    expect(wetype).toMatchObject({
      id: 'plugin:ime-asr:wetype',
      name: '微信输入法',
      available: false,
      reason: '当前宿主电脑未安装微信输入法，请先安装后重试',
      installUrl: 'https://z.weixin.qq.com/',
    });
  });

  it('issues validated plugin-direct tickets, serves cacheable client drivers, and rejects private origins', async () => {
    const dataDir = makeTempDir('yuri-asr-direct-');
    let issueCalls = 0;
    let lastForceRefresh = false;
    const router = new GatewayRouter();
    const voice = createVoiceService({
      dataDir,
      desktop: true,
      env: {},
      fetchImpl: (async () => new Response('')) as typeof fetch,
      platform: 'darwin',
      configLocations: () => ({ configDir: dataDir, globalPath: path.join(dataDir, 'missing.jsonc'), customPath: null, projectPath: null }),
      initialAsrPlugins: [
        {
          pluginId: 'direct-asr',
          definition: {
            id: 'stream',
            name: 'Direct Stream ASR',
            acceptsOpusFrames: true,
            async transcribe() {
              return { transcript: 'fallback' };
            },
            getClientDriver() {
              return {
                audioFormat: 'opus-20ms',
                code: 'return { createSession(ticket, rt) { return { connect: async () => {}, pushAudio() {}, commit() {}, close() {}, onPartial() {}, onFinal() {}, onError() {} }; } };',
              };
            },
            issueDirectTicket(_config, ctx) {
              issueCalls += 1;
              lastForceRefresh = Boolean(ctx.forceRefresh);
              return {
                ticket: { token: `tok-${issueCalls}`, endpoint: 'wss://asr.example.com/ws' },
                expiresAt: Date.now() + 600_000,
                allowedOrigins: ['wss://asr.example.com'],
              };
            },
          },
        },
        {
          pluginId: 'bad-origin-asr',
          definition: {
            id: 'unsafe',
            name: 'Unsafe Direct ASR',
            async transcribe() {
              return { transcript: 'fallback' };
            },
            getClientDriver() {
              return {
                audioFormat: 'pcm16-16k',
                code: 'return { createSession() { return {}; } };',
              };
            },
            issueDirectTicket() {
              return {
                ticket: { token: 'x' },
                expiresAt: Date.now() + 600_000,
                allowedOrigins: ['wss://127.0.0.1:8443'],
              };
            },
          },
        },
      ],
    });
    voice.register(router);

    // Select direct plugin
    const put = await dispatch(router, 'PUT', '/api/voice/settings', {
      body: {
        sttProvider: 'plugin:direct-asr:stream',
        dictationEnabled: true,
      },
    });
    expect(put.status).toBe(200);
    const providers = (put.json as { sttProviders: Array<Record<string, unknown>> }).sttProviders;
    expect(providers.find((p) => p.id === 'plugin:direct-asr:stream')?.directClient).toBe(true);

    // Issue direct ticket via POST /api/voice/session
    const sess = await dispatch(router, 'POST', '/api/voice/session', {
      body: {
        kind: 'asr',
        provider: 'plugin:direct-asr:stream',
      },
    });
    expect(sess.status).toBe(200);
    const sessBody = sess.json as Record<string, unknown>;
    expect(sessBody.transport).toBe('plugin-direct');
    expect(sessBody.providerId).toBe('plugin:direct-asr:stream');
    expect(sessBody.audioFormat).toBe('opus-20ms');
    expect(sessBody.allowedOrigins).toEqual(['wss://asr.example.com']);
    expect(typeof sessBody.driverHash).toBe('string');
    expect(sessBody.ticket).toEqual({ token: 'tok-1', endpoint: 'wss://asr.example.com/ws' });
    expect(lastForceRefresh).toBe(false);

    // forceRefresh passes through to plugin
    const refreshed = await dispatch(router, 'POST', '/api/voice/session', {
      body: {
        kind: 'asr',
        provider: 'plugin:direct-asr:stream',
        forceRefresh: true,
      },
    });
    expect(refreshed.status).toBe(200);
    expect((refreshed.json as { ticket: { token: string } }).ticket.token).toBe('tok-2');
    expect(lastForceRefresh).toBe(true);

    // Provider mismatch returns explicit 409 error (no silent fallback to host transport)
    const mismatch = await dispatch(router, 'POST', '/api/voice/session', {
      body: {
        kind: 'asr',
        provider: 'plugin:other:id',
      },
    });
    expect(mismatch.status).toBe(409);

    // Fetch client driver & verify ETag 304
    const driverPath = `/api/voice/asr-plugins/${encodeURIComponent('plugin:direct-asr:stream')}/driver`;
    const drv = await dispatch(router, 'GET', driverPath);
    expect(drv.status).toBe(200);
    const drvBody = drv.json as { hash: string; audioFormat: string; code: string };
    expect(drvBody.hash).toBe(sessBody.driverHash);
    expect(drvBody.audioFormat).toBe('opus-20ms');
    expect(drvBody.code).toContain('createSession');

    const res304 = await dispatch(router, 'GET', driverPath, {
      headers: { 'if-none-match': `"${drvBody.hash}"` },
    });
    expect(res304.status).toBe(304);

    // Private/loopback allowedOrigins are rejected explicitly with 422 (no silent fallback)
    await dispatch(router, 'PUT', '/api/voice/settings', {
      body: {
        sttProvider: 'plugin:bad-origin-asr:unsafe',
      },
    });
    const unsafeSess = await dispatch(router, 'POST', '/api/voice/session', {
      body: { kind: 'asr' },
    });
    expect(unsafeSess.status).toBe(422);
  });

  it('discovers npm plugins from OpenCode V2 cache layout (~/.cache/opencode/npm/<pkg>@<ver>/<ts>/node_modules/<pkg>)', async () => {
    const tmp = makeTempDir('yuri-asr-opencode-npm-cache-');
    const dataDir = path.join(tmp, 'data');
    const configDir = path.join(tmp, 'config');
    const cacheHome = path.join(tmp, 'xdg-cache');
    fs.mkdirSync(configDir, { recursive: true });

    const writeCachedPlugin = (installDir: string, pkgName: string, versionLabel: string) => {
      const pkgDir = path.join(installDir, 'node_modules', ...pkgName.split('/'));
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, 'package.json'),
        JSON.stringify(
          {
            name: pkgName,
            version: '0.1.0',
            type: 'module',
            exports: { './yuri-asr': './yuri-asr.mjs' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(
        path.join(pkgDir, 'yuri-asr.mjs'),
        `export const pluginId = ${JSON.stringify(pkgName)};
export const providers = [{
  id: 'asr',
  name: ${JSON.stringify(`${pkgName}:${versionLabel}`)},
  platforms: ['darwin', 'win32', 'linux'],
  async transcribe() { return { transcript: ${JSON.stringify(versionLabel)} }; },
}];`,
      );
    };

    // Unscoped package with older & newer timestamp directories: must pick the newest timestamp
    writeCachedPlugin(
      path.join(cacheHome, 'opencode', 'npm', 'demo-free-asr@latest', '1700000000001'),
      'demo-free-asr',
      'old',
    );
    writeCachedPlugin(
      path.join(cacheHome, 'opencode', 'npm', 'demo-free-asr@latest', '1797496840460'),
      'demo-free-asr',
      'newest',
    );
    // Scoped package pinned to exact version
    writeCachedPlugin(
      path.join(cacheHome, 'opencode', 'npm', '@acme', 'voice-plugin@1.2.3', '1797496840999'),
      '@acme/voice-plugin',
      'scoped-1.2.3',
    );

    fs.writeFileSync(
      path.join(configDir, 'opencode.jsonc'),
      JSON.stringify({ plugins: ['demo-free-asr', '@acme/voice-plugin@1.2.3'] }, null, 2),
    );

    const router = new GatewayRouter();
    const voice = createVoiceService({
      dataDir,
      desktop: false,
      env: { XDG_CACHE_HOME: cacheHome },
      fetchImpl: fetch,
      platform: 'linux',
      configLocations: () => ({ configDir, customPath: null }),
    });
    voice.register(router);

    const res = await dispatch(router, 'GET', '/api/voice/asr-plugins');
    expect(res.status).toBe(200);
    const providers = (res.json as { providers: Array<{ id: string; name: string; available: boolean }> }).providers;
    expect(providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'plugin:demo-free-asr:asr',
          name: 'demo-free-asr:newest',
          available: true,
        }),
        expect.objectContaining({
          id: 'plugin:acme-voice-plugin:asr',
          name: '@acme/voice-plugin:scoped-1.2.3',
          available: true,
        }),
      ]),
    );
  });
});
