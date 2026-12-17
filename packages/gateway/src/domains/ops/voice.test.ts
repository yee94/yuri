import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { GatewayRouter } from '../../core/router.ts';
import { createVoiceService } from './voice.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function dispatch(
  router: GatewayRouter,
  method: 'GET' | 'POST' | 'PUT',
  urlPath: string,
  body?: unknown,
) {
  const headers = new Headers();
  let reqBody: BodyInit | undefined;
  if (body !== undefined) {
    headers.set('content-type', 'application/json');
    reqBody = JSON.stringify(body);
  }
  const request = new Request(`http://127.0.0.1${urlPath}`, { method, headers, body: reqBody });
  const response = await Effect.runPromise(router.handle(request));
  const json = await response.json().catch(() => null);
  return { status: response.status, json, headers: response.headers };
}

function makeFakeJwt(aud: string, expOffsetSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + expOffsetSeconds;
  const payload = Buffer.from(JSON.stringify({ aud: [aud], exp })).toString('base64url');
  return `${header}.${payload}.sig`;
}

describe('voice direct-stream TTS tickets and settings migration', () => {
  it('defaults voiceProvider to volcengine and normalizes legacy persisted providers on read', async () => {
    const dataDir = makeTempDir('yuri-voice-legacy-');
    fs.mkdirSync(path.join(dataDir, 'speech'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'speech', 'settings.json'),
      JSON.stringify({
        voiceProvider: 'browser',
        apiKey: 'test-volc-key',
        voice: 'zh_female_vv_uranus_bigtts',
        resourceId: 'seed-tts-2.0',
        speechRate: 1.5,
        showMessageTTSButtons: true,
      }),
    );

    const router = new GatewayRouter();
    const service = createVoiceService({
      dataDir,
      desktop: true,
      env: {},
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    service.register(router);

    const res = await dispatch(router, 'GET', '/api/voice/settings');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      voiceProvider: 'volcengine',
      configured: true,
      speechRate: 1.5,
      showMessageTTSButtons: true,
      ttsProviders: [
        { id: 'volcengine', name: 'Volcengine', streaming: true, available: true, configured: true },
      ],
    });
  });

  it('mints direct-stream TTS ticket with baseline speed=1 and persisted playbackRate', async () => {
    const dataDir = makeTempDir('yuri-voice-ticket-');
    const jwt = makeFakeJwt('app_12345', 300);
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ jwt_token: jwt }), { status: 200 }));
    const router = new GatewayRouter();
    const service = createVoiceService({
      dataDir,
      desktop: true,
      env: {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    service.register(router);

    await dispatch(router, 'PUT', '/api/voice/settings', {
      apiKey: 'secret-volc-key',
      speechRate: 1.25,
      voice: 'zh_female_vv_uranus_bigtts',
      resourceId: 'seed-tts-2.0',
    });

    const ticketRes = await dispatch(router, 'POST', '/api/voice/session', { kind: 'tts' });
    expect(ticketRes.status).toBe(200);
    expect(ticketRes.json).toMatchObject({
      transport: 'volcengine-direct',
      provider: 'volcengine',
      endpoint: 'wss://openspeech.bytedance.com/api/v3/tts/bidirection',
      token: jwt,
      appId: 'app_12345',
      resourceId: 'seed-tts-2.0',
      voice: 'zh_female_vv_uranus_bigtts',
      speed: 1,
      playbackRate: 1.25,
      pitch: 1,
      volume: 1,
      audioFormat: { codec: 'pcm16le', sampleRate: 24000, channels: 1 },
    });
    expect(typeof (ticketRes.json as { expiresAt: number }).expiresAt).toBe('number');
  });

  it('rejects TTS ticket request with 400 when Volcengine API key is not configured', async () => {
    const dataDir = makeTempDir('yuri-voice-unconfigured-');
    const router = new GatewayRouter();
    const service = createVoiceService({
      dataDir,
      desktop: true,
      env: {},
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    service.register(router);

    const res = await dispatch(router, 'POST', '/api/voice/session', { kind: 'tts' });
    expect(res.status).toBe(400);
  });
});
