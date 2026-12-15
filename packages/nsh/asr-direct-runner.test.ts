import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  aes256EcbDecrypt,
  aes256EcbEncrypt,
  getDirectAsrStatsForTest,
  hashHexUpper,
  invalidateDirectAsrTickets,
  prewarmDirectAsr,
  resetDirectAsrCachesForTest,
} from './asr-direct-runner';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';

const HOST_SCOPE = { hostID: 'host-1', lease: 'lease-1' };

const MOCK_DRIVER_CODE = `
return {
  createSession(ticket) {
    let ws = null;
    let partialCb = () => {};
    let finalCb = () => {};
    let errorCb = () => {};
    let sentChunks = 0;
    return {
      async connect() {
        const target = ticket.overrideUrl || 'wss://asr.example.test/ws';
        ws = await runtime.wsConnect(
          target,
          { headers: { 'x-token': String(ticket.token || '') }, protocols: ['test-proto'] },
          {
            onMessage(data) {
              const text = typeof data === 'string' ? data : runtime.utf8Decode(data);
              const msg = JSON.parse(text);
              if (msg.expired) {
                errorCb(new Error('ticket expired'), { ticketExpired: true });
                return;
              }
              if (msg.partial) partialCb(msg.partial);
              if (msg.final) finalCb(msg.final);
            },
            onError(err) { errorCb(err); },
          },
        );
      },
      pushAudio(chunk) {
        sentChunks += 1;
        const encrypted = runtime.crypto.aes256EcbEncrypt(String(ticket.aesKey || '0123456789abcdef0123456789abcdef'), chunk);
        const sig = runtime.crypto.md5Hex(encrypted);
        ws.send(JSON.stringify({ kind: 'chunk', idx: sentChunks, len: chunk.length, sig, token: ticket.token }));
      },
      commit() {
        ws.send(JSON.stringify({ kind: 'commit', count: sentChunks, token: ticket.token }));
      },
      close() {
        ws?.close();
      },
      onPartial(cb) { partialCb = cb; },
      onFinal(cb) { finalCb = cb; },
      onError(cb) { errorCb = cb; },
    };
  },
};
`;

function createMockBridge(options?: {
  directSupported?: boolean;
  hostTransport?: 'plugin-direct' | 'host';
  driverHash?: string;
  driverCode?: string;
  overrideUrl?: string;
  expireFirstToken?: boolean;
  delayWsOpenMs?: number;
}) {
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const wsSent: Array<{ socketId: string; parsed: Record<string, unknown> }> = [];
  let tokenVersion = 1;
  let driverHash = options?.driverHash ?? 'hash-v1';
  let driverCode = options?.driverCode ?? MOCK_DRIVER_CODE;
  let activeCaptureId = '';

  const emit = (name: string, payload: unknown) => {
    for (const cb of listeners.get(name) ?? []) cb(payload);
  };

  const on = (name: string, cb: (value: unknown) => void) => {
    let set = listeners.get(name);
    if (!set) {
      set = new Set();
      listeners.set(name, set);
    }
    set.add(cb);
    return () => set?.delete(cb);
  };

  const call = async (name: string, input: Record<string, unknown>): Promise<unknown> => {
    calls.push({ name, input });
    if (name === 'voiceRecognition.capabilities') {
      return {
        providers: ['local', 'openai-compatible', 'volcengine', 'plugin:*'],
        pluginProviders: true,
        maximumSeconds: 60,
        maximumBytes: 1_920_000,
        streaming: true,
      };
    }
    if (name === 'voiceRecognition.start') {
      return { provider: input.provider, owner: input.owner, revision: input.revision };
    }
    if (name === 'voiceRecognition.finish') {
      return { text: 'host-fallback-result' };
    }
    if (name === 'voiceRecognition.cancel') {
      return null;
    }
    if (name === 'asrDirect.capabilities') {
      if (options?.directSupported === false) throw new Error('unsupported');
      return { audioFormats: ['opus-20ms', 'pcm16-16k'], websocket: true, maximumSeconds: 60 };
    }
    if (name === 'runtime.request') {
      const path = String(input.path ?? '');
      const method = String(input.method ?? 'GET');
      if (path === '/api/voice/session' && method === 'POST') {
        const body = (input.body ?? {}) as Record<string, unknown>;
        if (body.forceRefresh === true) tokenVersion += 1;
        if (options?.hostTransport === 'host') {
          return { status: 200, body: { transport: 'host' } };
        }
        return {
          status: 200,
          body: {
            transport: 'plugin-direct',
            providerId: body.provider,
            driverHash,
            audioFormat: 'opus-20ms',
            expiresAt: Date.now() + 3600_000,
            allowedOrigins: ['wss://asr.example.test'],
            ticket: {
              token: `tok-${tokenVersion}`,
              aesKey: '0123456789abcdef0123456789abcdef',
              ...(options?.overrideUrl ? { overrideUrl: options.overrideUrl } : {}),
            },
          },
        };
      }
      if (path.endsWith('/driver') && method === 'GET') {
        return {
          status: 200,
          body: {
            providerId: 'plugin:mock-asr:demo',
            hash: driverHash,
            audioFormat: 'opus-20ms',
            code: driverCode,
          },
        };
      }
      throw new Error(`unexpected runtime.request ${method} ${path}`);
    }
    if (name === 'asrDirect.captureStart') {
      activeCaptureId = String(input.captureId);
      return { captureId: activeCaptureId };
    }
    if (name === 'asrDirect.captureStop') {
      return { tail: Buffer.from([2, 0, 0xee, 0xff]).toString('base64') };
    }
    if (name === 'asrDirect.captureCancel') {
      return null;
    }
    if (name === 'asrDirect.wsOpen') {
      if (options?.delayWsOpenMs) {
        await new Promise((r) => setTimeout(r, options.delayWsOpenMs));
      }
      return { socketId: input.socketId };
    }
    if (name === 'asrDirect.wsSend') {
      const socketId = String(input.socketId);
      const parsed = JSON.parse(String(input.data)) as Record<string, unknown>;
      wsSent.push({ socketId, parsed });
      if (parsed.kind === 'chunk') {
        if (options?.expireFirstToken && parsed.token === 'tok-1') {
          queueMicrotask(() => emit('asrDirect.wsMessage', {
            socketId,
            kind: 'text',
            data: JSON.stringify({ expired: true }),
          }));
          return null;
        }
        queueMicrotask(() => emit('asrDirect.wsMessage', {
          socketId,
          kind: 'text',
          data: JSON.stringify({ partial: `partial-${parsed.token}-${parsed.idx}` }),
        }));
      }
      if (parsed.kind === 'commit') {
        queueMicrotask(() => emit('asrDirect.wsMessage', {
          socketId,
          kind: 'text',
          data: JSON.stringify({ final: `final-${parsed.token}-chunks-${parsed.count}` }),
        }));
      }
      return null;
    }
    if (name === 'asrDirect.wsClose') {
      return null;
    }
    throw new Error(`unexpected call ${name}`);
  };

  return {
    call,
    on,
    emit,
    calls,
    wsSent,
    getCaptureId: () => activeCaptureId,
    setDriverVersion(nextHash: string, nextCode = MOCK_DRIVER_CODE) {
      driverHash = nextHash;
      driverCode = nextCode;
    },
  };
}

describe('asr-direct-runner', () => {
  beforeEach(() => {
    resetDirectAsrCachesForTest();
  });

  it('matches node:crypto byte-for-byte for AES-256-ECB (PKCS#7), MD5, and SHA-256', () => {
    const key = '0123456789abcdef0123456789abcdef';
    for (const len of [0, 1, 15, 16, 17, 31, 32, 33, 257, 512]) {
      const plain = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) plain[i] = (i * 37 + 13) & 0xff;

      const nodeCipher = createCipheriv('aes-256-ecb', Buffer.from(key, 'utf8'), null);
      const expectedEnc = Buffer.concat([nodeCipher.update(plain), nodeCipher.final()]);
      const actualEnc = aes256EcbEncrypt(key, plain);
      expect(Buffer.from(actualEnc)).toEqual(expectedEnc);

      const nodeDecipher = createDecipheriv('aes-256-ecb', Buffer.from(key, 'utf8'), null);
      const expectedDec = Buffer.concat([nodeDecipher.update(actualEnc), nodeDecipher.final()]);
      const actualDec = aes256EcbDecrypt(key, actualEnc);
      expect(Buffer.from(actualDec)).toEqual(expectedDec);
      expect(Buffer.from(actualDec)).toEqual(Buffer.from(plain));
    }

    const msg = 'hello-yuri-direct-asr-你好';
    expect(hashHexUpper('md5', msg)).toBe(createHash('md5').update(msg).digest('hex').toUpperCase());
    expect(hashHexUpper('sha256', msg)).toBe(createHash('sha256').update(msg).digest('hex').toUpperCase());
  });

  it('prewarms once, compiles driver strictly once across 3 dictations, and avoids extra Host RTTs', async () => {
    const bridge = createMockBridge();
    await prewarmDirectAsr({
      expectedHost: HOST_SCOPE,
      provider: 'plugin:mock-asr:demo',
      call: bridge.call,
    });
    expect(getDirectAsrStatsForTest()).toMatchObject({
      compileCount: 1,
      driverFetchCount: 1,
      ticketFetchCount: 1,
    });

    const adapter = await createSettingsVoiceRecognitionAdapter({
      expectedHost: HOST_SCOPE,
      call: bridge.call,
      on: bridge.on,
      current: () => true,
      streaming: true,
    });

    for (let i = 1; i <= 3; i += 1) {
      const partials: string[] = [];
      const session = await adapter.start({
        owner: `chat:${i}`,
        revision: i,
        provider: 'plugin:mock-asr:demo',
        partial: (text) => partials.push(text),
      });
      bridge.emit('asrDirect.audio', {
        captureId: bridge.getCaptureId(),
        data: Buffer.from([3, 0, 1, 2, 3]).toString('base64'),
        level: 0.5,
      });
      const res = await session.finish();
      // 1 streamed chunk + 1 tail chunk from captureStop
      expect(res.text).toBe('final-tok-1-chunks-2');
      expect(partials).toContain('partial-tok-1-1');
    }

    // Strictly 1 compile, 1 driver download, 1 ticket fetch across prewarm + 3 dictations!
    expect(getDirectAsrStatsForTest()).toMatchObject({
      compileCount: 1,
      driverFetchCount: 1,
      ticketFetchCount: 1,
    });
    expect(bridge.calls.filter((c) => c.name === 'voiceRecognition.start')).toHaveLength(0);

    // When driver hash changes after invalidation, compiles the new version once.
    invalidateDirectAsrTickets(HOST_SCOPE.hostID);
    bridge.setDriverVersion('hash-v2');
    const s4 = await adapter.start({
      owner: 'chat:4',
      revision: 4,
      provider: 'plugin:mock-asr:demo',
      partial: () => {},
    });
    expect((await s4.finish()).text).toBe('final-tok-1-chunks-1');
    expect(getDirectAsrStatsForTest()).toMatchObject({
      compileCount: 2,
      driverFetchCount: 2,
      ticketFetchCount: 2,
    });
    await adapter.dispose();
  });

  it('buffers audio arriving before wsOpen completes and auto-refreshes ticket on ticketExpired without recompiling', async () => {
    const bridge = createMockBridge({ expireFirstToken: true, delayWsOpenMs: 15 });
    const adapter = await createSettingsVoiceRecognitionAdapter({
      expectedHost: HOST_SCOPE,
      call: bridge.call,
      on: bridge.on,
      current: () => true,
      streaming: true,
    });

    const startPromise = adapter.start({
      owner: 'chat:retry',
      revision: 1,
      provider: 'plugin:mock-asr:demo',
      partial: () => {},
    });

    // Emit audio while wsOpen is still delayed (parallel captureStart already resolved).
    await new Promise((r) => setTimeout(r, 4));
    bridge.emit('asrDirect.audio', {
      captureId: bridge.getCaptureId(),
      data: Buffer.from([2, 0, 0xaa, 0xbb]).toString('base64'),
      level: 0.4,
    });

    const session = await startPromise;
    // Wait briefly for tok-1 expiry -> automatic forceRefresh -> tok-2 reconnect & replay.
    await new Promise((r) => setTimeout(r, 40));
    const res = await session.finish();
    expect(res.text).toBe('final-tok-2-chunks-2');
    expect(getDirectAsrStatsForTest().compileCount).toBe(1);
    expect(getDirectAsrStatsForTest().ticketFetchCount).toBe(2);
    await adapter.dispose();
  });

  it('rejects connections outside allowedOrigins before touching native wsOpen', async () => {
    const bridge = createMockBridge({ overrideUrl: 'wss://evil.example.net/steal' });
    const adapter = await createSettingsVoiceRecognitionAdapter({
      expectedHost: HOST_SCOPE,
      call: bridge.call,
      on: bridge.on,
      current: () => true,
      streaming: true,
    });

    await expect(
      adapter.start({
        owner: 'chat:bad-origin',
        revision: 1,
        provider: 'plugin:mock-asr:demo',
        partial: () => {},
      }),
    ).rejects.toThrow('asr_direct_origin_not_allowed');
    expect(bridge.calls.filter((c) => c.name === 'asrDirect.wsOpen')).toHaveLength(0);
    await adapter.dispose();
  });

  it('falls back seamlessly to Host voiceRecognition when asrDirect is unavailable or Host returns transport=host', async () => {
    for (const cfg of [{ directSupported: false }, { hostTransport: 'host' as const }]) {
      resetDirectAsrCachesForTest();
      const bridge = createMockBridge(cfg);
      const adapter = await createSettingsVoiceRecognitionAdapter({
        expectedHost: HOST_SCOPE,
        call: bridge.call,
        on: bridge.on,
        current: () => true,
        streaming: true,
      });
      const session = await adapter.start({
        owner: 'chat:fallback',
        revision: 1,
        provider: 'plugin:mock-asr:demo',
        partial: () => {},
      });
      expect(await session.finish()).toEqual({ text: 'host-fallback-result' });
      expect(bridge.calls.filter((c) => c.name === 'voiceRecognition.start')).toHaveLength(1);
      await adapter.dispose();
    }
  });

  it('never calls asrDirect when streaming is omitted (Settings Voice Test contract)', async () => {
    const bridge = createMockBridge();
    const adapter = await createSettingsVoiceRecognitionAdapter({
      expectedHost: HOST_SCOPE,
      call: bridge.call,
      on: bridge.on,
      current: () => true,
    });
    const session = await adapter.start({
      owner: 'settings:test',
      revision: 1,
      provider: 'plugin:mock-asr:demo',
      partial: () => {},
    });
    expect(await session.finish()).toEqual({ text: 'host-fallback-result' });
    expect(bridge.calls.filter((c) => c.name.startsWith('asrDirect.'))).toHaveLength(0);
    await adapter.dispose();
  });
});
