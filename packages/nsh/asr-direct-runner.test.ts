import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getDirectAsrStatsForTest,
  invalidateDirectAsrTickets,
  prewarmDirectAsr,
  resetDirectAsrCachesForTest,
} from './asr-direct-runner';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';

const HOST_SCOPE = { hostID: 'host-1', lease: 'lease-1' };

const MOCK_DRIVER_CODE = `return { createSession() { return {}; } };`;

function createMockNativeBridge(options?: {
  directSupported?: boolean;
  driverRuntime?: string;
  audioFormats?: string[];
  hostTransport?: 'plugin-direct' | 'host';
  sessionStatus?: number;
  driverHash?: string;
  driverCode?: string;
  expireMidStreamOnce?: boolean;
  expireOnFinishOnce?: boolean;
  errorMidStreamOnce?: boolean;
  finishFailures?: number;
  replayError?: string;
}) {
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const loadedHashes = new Set<string>();
  const sessionToken = new Map<string, string>();
  let tokenVersion = 1;
  let driverHash = options?.driverHash ?? 'hash-v1';
  let driverCode = options?.driverCode ?? MOCK_DRIVER_CODE;
  let activeSessionId = '';
  let expiredMidStream = false;
  let expiredOnFinish = false;
  let erroredMidStream = false;
  let finishFailures = options?.finishFailures ?? 0;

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
      const desktopWildcard = options?.directSupported === false || options?.driverRuntime === 'unsupported';
      return {
        providers: desktopWildcard
          ? ['local', 'openai-compatible', 'volcengine', 'plugin:*']
          : ['local', 'openai-compatible', 'volcengine'],
        ...(desktopWildcard ? { pluginProviders: true } : {}),
        maximumSeconds: 60,
        maximumBytes: 1_920_000,
        streaming: true,
      };
    }
    if (name === 'voiceRecognition.start') {
      return { provider: input.provider, owner: input.owner, revision: input.revision };
    }
    if (name === 'voiceRecognition.finish') {
      return { text: 'desktop-host-result' };
    }
    if (name === 'voiceRecognition.cancel') {
      return null;
    }
    if (name === 'asrDirect.capabilities') {
      if (options?.directSupported === false) throw new Error('unsupported');
      return {
        audioFormats: options?.audioFormats ?? ['opus-20ms', 'pcm16-16k'],
        driverRuntime: options?.driverRuntime ?? 'native',
        maximumSeconds: 60,
      };
    }
    if (name === 'runtime.request' || name === 'runtime.remoteRequest') {
      const path = String(input.path ?? '');
      const method = String(input.method ?? 'GET');
      // Native RuntimeBridge expects body to be a plain JSON object (never pre-stringified)
      if (input.body !== undefined) {
        expect(typeof input.body).toBe('object');
      }
      if (path === '/api/voice/session' && method === 'POST') {
        const body = (input.body ?? {}) as Record<string, unknown>;
        if (body.forceRefresh === true) tokenVersion += 1;
        if (options?.sessionStatus && options.sessionStatus >= 400) {
          return { status: options.sessionStatus, body: { error: 'asr_direct_unsupported' } };
        }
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
    if (name === 'asrDirect.driverLoad') {
      const hash = String(input.hash ?? '');
      const compiled = !loadedHashes.has(hash);
      loadedHashes.add(hash);
      return { hash, compiled };
    }
    if (name === 'asrDirect.sessionStart') {
      const sessionId = String(input.sessionId);
      const ticket = (input.ticket ?? {}) as Record<string, unknown>;
      activeSessionId = sessionId;
      sessionToken.set(sessionId, String(ticket.token ?? ''));
      if (options?.expireMidStreamOnce && !expiredMidStream && ticket.token === 'tok-1') {
        expiredMidStream = true;
        queueMicrotask(() => {
          emit('asrDirect.error', { sessionId, message: 'ticket expired', ticketExpired: true });
        });
      }
      if (options?.errorMidStreamOnce && !erroredMidStream) {
        erroredMidStream = true;
        queueMicrotask(() => {
          emit('asrDirect.error', { sessionId, message: 'upstream socket closed', ticketExpired: false });
        });
      }
      return { sessionId };
    }
    if (name === 'asrDirect.sessionReplay') {
      if (options?.replayError) throw new Error(options.replayError);
      const sessionId = String(input.sessionId);
      const ticket = (input.ticket ?? {}) as Record<string, unknown>;
      sessionToken.set(sessionId, String(ticket.token ?? ''));
      return { sessionId };
    }
    if (name === 'asrDirect.sessionFinish') {
      const sessionId = String(input.sessionId);
      const tok = sessionToken.get(sessionId) ?? '';
      if (options?.expireOnFinishOnce && !expiredOnFinish && tok === 'tok-1') {
        expiredOnFinish = true;
        throw new Error('asr_direct_ticket_expired');
      }
      if (finishFailures > 0) {
        finishFailures -= 1;
        throw new Error('upstream final failed');
      }
      return { text: `final-${tok}` };
    }
    if (name === 'asrDirect.sessionCancel') {
      const sessionId = String(input.sessionId);
      sessionToken.delete(sessionId);
      if (activeSessionId === sessionId) activeSessionId = '';
      return null;
    }
    throw new Error(`unexpected call ${name}`);
  };

  return {
    call,
    on,
    emit,
    calls,
    getSessionId: () => activeSessionId,
    setDriverVersion(nextHash: string, nextCode = MOCK_DRIVER_CODE) {
      driverHash = nextHash;
      driverCode = nextCode;
    },
  };
}

describe('asr-direct-runner (native driver runtime)', () => {
  beforeEach(() => {
    resetDirectAsrCachesForTest();
  });

  it('requests separate plugin tickets per remote authority and reuses the same compiled driver', async () => {
    const bridge = createMockNativeBridge();
    const remote = { hubId: 'hub', hostId: 'one', instanceId: 'instance', scopeGeneration: '1' };
    for (const remoteTarget of [remote, { ...remote }, { ...remote, hostId: 'two' }]) {
      await prewarmDirectAsr({ expectedHost: { ...HOST_SCOPE, remoteTarget }, provider: 'plugin:mock-asr:demo', call: bridge.call });
    }
    expect(bridge.calls.filter(c => c.name === 'runtime.request')).toHaveLength(0);
    const requests = bridge.calls.filter(c => c.name === 'runtime.remoteRequest');
    expect(requests.map(c => c.input.expectedHost)).toEqual([HOST_SCOPE, HOST_SCOPE, HOST_SCOPE]);
    expect(requests.map(c => c.input.remoteTarget)).toEqual([remote, remote, { ...remote, hostId: 'two' }]);
    expect(getDirectAsrStatsForTest()).toMatchObject({ ticketFetchCount: 2, compileCount: 1 });
  });

  it('prewarms once, compiles driver strictly once in native runtime across 3 dictations, and avoids extra Host RTTs', async () => {
    const bridge = createMockNativeBridge();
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

    const levels: number[] = [];
    const adapter = await createSettingsVoiceRecognitionAdapter({
      expectedHost: HOST_SCOPE,
      call: bridge.call,
      on: bridge.on,
      current: () => true,
      streaming: true,
      level: (v) => levels.push(v),
    });

    for (let i = 1; i <= 3; i += 1) {
      const partials: string[] = [];
      const session = await adapter.start({
        owner: `chat:${i}`,
        revision: i,
        provider: 'plugin:mock-asr:demo',
        partial: (text) => partials.push(text),
      });
      bridge.emit('asrDirect.level', { sessionId: bridge.getSessionId(), level: 0.42 });
      bridge.emit('asrDirect.partial', { sessionId: bridge.getSessionId(), text: `partial-${i}` });
      const res = await session.finish();
      expect(res.text).toBe('final-tok-1');
      expect(partials).toEqual([`partial-${i}`]);
    }
    expect(levels).toEqual([0.42, 0.42, 0.42]);

    // Strictly 1 native driverLoad compile, 1 driver download, 1 ticket fetch across prewarm + 3 dictations
    expect(getDirectAsrStatsForTest()).toMatchObject({
      compileCount: 1,
      driverFetchCount: 1,
      ticketFetchCount: 1,
    });
    expect(bridge.calls.filter((c) => c.name === 'asrDirect.driverLoad')).toHaveLength(1);
    expect(bridge.calls.filter((c) => c.name === 'voiceRecognition.start')).toHaveLength(0);

    // When driver hash changes after invalidation, downloads & compiles the new version once
    invalidateDirectAsrTickets();
    bridge.setDriverVersion('hash-v2');
    const s4 = await adapter.start({
      owner: 'chat:4',
      revision: 4,
      provider: 'plugin:mock-asr:demo',
      partial: () => {},
    });
    expect((await s4.finish()).text).toBe('final-tok-1');
    expect(getDirectAsrStatsForTest()).toMatchObject({
      compileCount: 2,
      driverFetchCount: 2,
      ticketFetchCount: 2,
    });
    await adapter.dispose();
  });

  it('auto-refreshes ticket and replays buffered audio on mid-stream ticketExpired without recompiling', async () => {
    const bridge = createMockNativeBridge({ expireMidStreamOnce: true });
    const adapter = await createSettingsVoiceRecognitionAdapter({
      expectedHost: HOST_SCOPE,
      call: bridge.call,
      on: bridge.on,
      current: () => true,
      streaming: true,
    });

    const session = await adapter.start({
      owner: 'chat:retry-mid',
      revision: 1,
      provider: 'plugin:mock-asr:demo',
      partial: () => {},
    });
    await new Promise((r) => setTimeout(r, 20));
    const res = await session.finish();
    expect(res.text).toBe('final-tok-2');
    expect(bridge.calls.filter((c) => c.name === 'asrDirect.sessionReplay')).toHaveLength(1);
    expect(getDirectAsrStatsForTest().compileCount).toBe(1);
    expect(getDirectAsrStatsForTest().ticketFetchCount).toBe(2);
    await adapter.dispose();
  });

  it('auto-refreshes ticket and replays on finish-time asr_direct_ticket_expired', async () => {
    const bridge = createMockNativeBridge({ expireOnFinishOnce: true });
    const adapter = await createSettingsVoiceRecognitionAdapter({
      expectedHost: HOST_SCOPE,
      call: bridge.call,
      on: bridge.on,
      current: () => true,
      streaming: true,
    });

    const session = await adapter.start({
      owner: 'chat:retry-finish',
      revision: 1,
      provider: 'plugin:mock-asr:demo',
      partial: () => {},
    });
    const res = await session.finish();
    expect(res.text).toBe('final-tok-2');
    expect(bridge.calls.filter((c) => c.name === 'asrDirect.sessionReplay')).toHaveLength(1);
    expect(getDirectAsrStatsForTest().compileCount).toBe(1);
    expect(getDirectAsrStatsForTest().ticketFetchCount).toBe(2);
    await adapter.dispose();
  });

  describe('automatic replay of buffered audio', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const startSession = async (bridge: ReturnType<typeof createMockNativeBridge>, partials: string[] = []) => {
      const adapter = await createSettingsVoiceRecognitionAdapter({
        expectedHost: HOST_SCOPE,
        call: bridge.call,
        on: bridge.on,
        current: () => true,
        streaming: true,
      });
      const session = await adapter.start({
        owner: 'chat:replay',
        revision: 1,
        provider: 'plugin:mock-asr:demo',
        partial: (text) => partials.push(text),
      });
      expect(bridge.calls.find((call) => call.name === 'asrDirect.sessionStart')?.input).not.toHaveProperty('maximumSeconds');
      return { adapter, session };
    };
    const count = (bridge: ReturnType<typeof createMockNativeBridge>, name: string) =>
      bridge.calls.filter((c) => c.name === name).length;

    it('reconnects after a mid-stream upstream error and keeps the furthest partial while catching up', async () => {
      const bridge = createMockNativeBridge({ errorMidStreamOnce: true });
      const partials: string[] = [];
      const { adapter, session } = await startSession(bridge, partials);
      bridge.emit('asrDirect.partial', { sessionId: bridge.getSessionId(), text: '先说第一段，再说第二段' });
      await vi.advanceTimersByTimeAsync(300);
      expect(count(bridge, 'asrDirect.sessionReplay')).toBe(1);
      bridge.emit('asrDirect.partial', { sessionId: bridge.getSessionId(), text: '先说第一段' });
      bridge.emit('asrDirect.partial', { sessionId: bridge.getSessionId(), text: '先说第一段，再说第二段，还有第三段' });
      expect(partials).toEqual(['先说第一段，再说第二段', '先说第一段，再说第二段，还有第三段']);
      expect(await session.finish()).toEqual({ text: 'final-tok-1' });
      expect(getDirectAsrStatsForTest().ticketFetchCount).toBe(1);
      expect(count(bridge, 'asrDirect.sessionCancel')).toBe(0);
      await adapter.dispose();
    });

    it('replays and finishes again when finish-time recognition fails', async () => {
      const bridge = createMockNativeBridge({ finishFailures: 1 });
      const { adapter, session } = await startSession(bridge);
      const finished = session.finish();
      await vi.advanceTimersByTimeAsync(300);
      expect(await finished).toEqual({ text: 'final-tok-1' });
      expect(count(bridge, 'asrDirect.sessionReplay')).toBe(1);
      expect(count(bridge, 'asrDirect.sessionFinish')).toBe(2);
      expect(count(bridge, 'asrDirect.sessionCancel')).toBe(0);
      await adapter.dispose();
    });

    it('gives up after bounded replays with the original error and releases the native session', async () => {
      const bridge = createMockNativeBridge({ finishFailures: 10 });
      const { adapter, session } = await startSession(bridge);
      const failed = expect(session.finish()).rejects.toThrow('upstream final failed');
      await vi.advanceTimersByTimeAsync(2_000);
      await failed;
      expect(count(bridge, 'asrDirect.sessionReplay')).toBe(2);
      expect(count(bridge, 'asrDirect.sessionFinish')).toBe(3);
      expect(count(bridge, 'asrDirect.sessionCancel')).toBe(1);
      // The second replay re-signs the ticket in case the provider rejected a reused one.
      expect(getDirectAsrStatsForTest().ticketFetchCount).toBe(2);
      await adapter.dispose();
      expect(count(bridge, 'asrDirect.sessionCancel')).toBe(1);
    });

    it('stops replaying when an older native shell already dropped the session', async () => {
      const bridge = createMockNativeBridge({ finishFailures: 10, replayError: 'asr_direct_session_missing' });
      const { adapter, session } = await startSession(bridge);
      const failed = expect(session.finish()).rejects.toThrow('upstream final failed');
      await vi.advanceTimersByTimeAsync(2_000);
      await failed;
      expect(count(bridge, 'asrDirect.sessionReplay')).toBe(1);
      expect(count(bridge, 'asrDirect.sessionFinish')).toBe(1);
      expect(count(bridge, 'asrDirect.sessionCancel')).toBe(1);
      await adapter.dispose();
    });
  });

  it('fails explicitly without silent Host fallback when native runtime, ticket, or audio format is unavailable', async () => {
    const cases: Array<{ cfg: Parameters<typeof createMockNativeBridge>[0]; expected: string }> = [
      { cfg: { directSupported: false }, expected: 'asr_direct_native_runtime_unavailable' },
      { cfg: { driverRuntime: 'unsupported' }, expected: 'asr_direct_native_runtime_unavailable' },
      { cfg: { hostTransport: 'host' }, expected: 'asr_direct_ticket_invalid' },
      { cfg: { sessionStatus: 422 }, expected: 'asr_direct_ticket_failed:asr_direct_unsupported' },
      { cfg: { audioFormats: ['pcm16-16k'] }, expected: 'asr_direct_unsupported_audio_format:opus-20ms' },
    ];
    for (const { cfg, expected } of cases) {
      resetDirectAsrCachesForTest();
      const bridge = createMockNativeBridge(cfg);
      const adapter = await createSettingsVoiceRecognitionAdapter({
        expectedHost: HOST_SCOPE,
        call: bridge.call,
        on: bridge.on,
        current: () => true,
        streaming: true,
      });
      await expect(
        adapter.start({
          owner: 'chat:no-fallback',
          revision: 1,
          provider: 'plugin:mock-asr:demo',
          partial: () => {},
        }),
      ).rejects.toThrow(expected);
      expect(bridge.calls.filter((c) => c.name === 'voiceRecognition.start')).toHaveLength(0);
      await adapter.dispose();
    }
  });

  it('uses native direct ASR in mobile Settings test (asrDirect present) and Host route on desktop (asrDirect absent)', async () => {
    // Mobile Settings voice test: asrDirect is registered -> uses direct native runtime
    const mobileBridge = createMockNativeBridge();
    const mobileAdapter = await createSettingsVoiceRecognitionAdapter({
      expectedHost: HOST_SCOPE,
      call: mobileBridge.call,
      on: mobileBridge.on,
      current: () => true,
    });
    const mobileSession = await mobileAdapter.start({
      owner: 'settings:mobile',
      revision: 1,
      provider: 'plugin:mock-asr:demo',
      partial: () => {},
    });
    expect(await mobileSession.finish()).toEqual({ text: 'final-tok-1' });
    expect(mobileBridge.calls.filter((c) => c.name === 'asrDirect.sessionStart')).toHaveLength(1);
    expect(mobileBridge.calls.filter((c) => c.name === 'voiceRecognition.start')).toHaveLength(0);
    await mobileAdapter.dispose();

    // Desktop Settings voice test: no asrDirect registered -> uses localhost voiceRecognition
    resetDirectAsrCachesForTest();
    const desktopBridge = createMockNativeBridge({ directSupported: false });
    const desktopAdapter = await createSettingsVoiceRecognitionAdapter({
      expectedHost: HOST_SCOPE,
      call: desktopBridge.call,
      on: desktopBridge.on,
      current: () => true,
    });
    const desktopSession = await desktopAdapter.start({
      owner: 'settings:desktop',
      revision: 1,
      provider: 'plugin:mock-asr:demo',
      partial: () => {},
    });
    expect(await desktopSession.finish()).toEqual({ text: 'desktop-host-result' });
    expect(desktopBridge.calls.filter((c) => c.name === 'voiceRecognition.start')).toHaveLength(1);
    await desktopAdapter.dispose();
  });

  it('fences in-flight prewarm tickets on invalidation and clears cached tickets on 409 speech_settings_changed', async () => {
    let resolveFirstTicket!: (value: unknown) => void;
    const firstTicketPromise = new Promise((resolve) => {
      resolveFirstTicket = resolve;
    });
    let sessionCallCount = 0;
    const bridge = createMockNativeBridge();
    const wrappedCall: typeof bridge.call = async (name, input) => {
      if (name === 'runtime.request' && input.path === '/api/voice/session') {
        sessionCallCount += 1;
        if (sessionCallCount === 1) {
          return firstTicketPromise;
        }
        if (sessionCallCount === 2) {
          return {
            status: 409,
            body: JSON.stringify({ error: 'speech_settings_changed' }),
          };
        }
      }
      return bridge.call(name, input);
    };

    const prewarmPromise = prewarmDirectAsr({
      expectedHost: HOST_SCOPE,
      provider: 'plugin:mock-asr:demo',
      call: wrappedCall,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(sessionCallCount).toBe(1);

    invalidateDirectAsrTickets();

    resolveFirstTicket({
      status: 200,
      body: JSON.stringify({
        transport: 'plugin-direct',
        providerId: 'plugin:mock-asr:demo',
        driverHash: 'hash-v1',
        audioFormat: 'opus-20ms',
        expiresAt: Date.now() + 600_000,
        allowedOrigins: ['wss://asr.example.test'],
        ticket: { token: 'stale-tok' },
      }),
    });
    await prewarmPromise;
    expect(getDirectAsrStatsForTest().cachedTicketCount).toBe(0);

    const adapter = await createSettingsVoiceRecognitionAdapter({
      expectedHost: HOST_SCOPE,
      call: wrappedCall,
      on: bridge.on,
      current: () => true,
      streaming: true,
    });
    await expect(
      adapter.start({
        owner: 'chat:stale-provider',
        revision: 1,
        provider: 'plugin:mock-asr:demo',
        partial: () => {},
      }),
    ).rejects.toThrow('asr_direct_ticket_failed:speech_settings_changed');
    expect(getDirectAsrStatsForTest().cachedTicketCount).toBe(0);
    expect(sessionCallCount).toBe(2);
    await adapter.dispose();
  });
});
