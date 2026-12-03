import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ClientAuthAPI, PairingSessionCreateResult, RemoteClientRecord } from '@/lib/api/types';
import { parsePairingConnectionPayload } from '@/lib/connectionPayload';
import { usePairingQrSession, type UsePairingQrSessionResult } from './usePairingQrSession';

const fixture = vi.hoisted(() => ({
  clientAuth: undefined as Partial<ClientAuthAPI> | undefined,
  generation: 1,
  transport: 'direct:url:http://127.0.0.1:3000',
  runtimeKey: 'local',
  listeners: new Set<() => void>(),
  qrToDataURL: vi.fn<(text: string, options?: unknown) => Promise<string>>(),
  relayPref: null as string | null,
}));

vi.mock('@/hooks/useRuntimeAPIs', () => ({
  useRuntimeAPIs: () => ({ clientAuth: fixture.clientAuth }),
}));

vi.mock('@/lib/runtime-switch', () => ({
  getRuntimeGeneration: () => fixture.generation,
  getRuntimeTransportIdentity: () => fixture.transport,
  getRuntimeKey: () => fixture.runtimeKey,
  subscribeRuntimeEndpointChanged: (listener: () => void) => {
    fixture.listeners.add(listener);
    return () => { fixture.listeners.delete(listener); };
  },
}));

vi.mock('@/lib/pairingRelayPreference', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/pairingRelayPreference')>();
  return {
    ...actual,
    readPairingRelayUrlPreference: () => fixture.relayPref,
  };
});

vi.mock('qrcode', () => ({
  default: {
    toDataURL: (text: string, options?: unknown) => fixture.qrToDataURL(text, options),
  },
}));

const FUTURE_EXPIRY = new Date(Date.now() + 60 * 60_000).toISOString();
const SAMPLE_PUB_JWK: JsonWebKey = {
  kty: 'EC',
  crv: 'P-256',
  x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  y: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
};

const makeSessionResult = (overrides?: Partial<PairingSessionCreateResult['pairing']>, withRelay = true): PairingSessionCreateResult => ({
  pairing: {
    id: 'pair-1',
    secret: 'one-time-secret-value',
    fingerprint: 'AB:CD:EF:12',
    expiresAt: FUTURE_EXPIRY,
    ...overrides,
  },
  server: {
    label: 'Studio Mac',
    candidates: [
      { type: 'lan', url: 'http://192.168.1.20:3000', priority: 1 },
      ...(withRelay
        ? [{
            type: 'relay',
            relayUrl: 'wss://relay.example.test/ws',
            serverId: 'srv-1',
            hostEncPubJwk: SAMPLE_PUB_JWK,
            priority: 2,
          }]
        : []),
    ],
  },
});

let root: Root;
let container: HTMLDivElement;
let latest!: UsePairingQrSessionResult;

function Harness({ active }: { active: boolean }) {
  latest = usePairingQrSession({ active });
  return null;
}

const render = async (active: boolean) => {
  await act(async () => {
    root.render(React.createElement(Harness, { active }));
  });
};

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  fixture.clientAuth = undefined;
  fixture.generation = 1;
  fixture.transport = 'direct:url:http://127.0.0.1:3000';
  fixture.runtimeKey = 'local';
  fixture.listeners.clear();
  fixture.relayPref = null;
  fixture.qrToDataURL.mockReset().mockResolvedValue('data:image/png;base64,MOCK_QR');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('usePairingQrSession', () => {
  test('reports unsupported when clientAuth pairing APIs are absent', async () => {
    fixture.clientAuth = undefined;
    await render(true);
    expect(latest.supported).toBe(false);
    expect(latest.loading).toBe(false);
    expect(latest.qrDataUrl).toBeNull();
    expect(latest.pairingCode).toBeNull();
    expect(latest.error).toBeNull();

    fixture.clientAuth = { listClients: vi.fn() };
    await render(true);
    expect(latest.supported).toBe(false);
  });

  test('generates Pairing v2 QR with relay by default and regenerates without relay when toggled', async () => {
    fixture.relayPref = 'wss://custom.relay.test/ws';
    const getPairingTransports = vi.fn().mockResolvedValue({
      serverName: 'Studio Mac',
      local: 'http://127.0.0.1:3000',
      lan: 'http://192.168.1.20:3000',
      relayAvailable: true,
      relayUrl: 'wss://relay.example.test/ws',
      relayUrlLocked: false,
    });
    const createPairingSession = vi.fn()
      .mockResolvedValueOnce(makeSessionResult({ id: 'pair-relay', fingerprint: '11:22:33:44' }, true))
      .mockResolvedValueOnce(makeSessionResult({ id: 'pair-lan', fingerprint: '55:66:77:88' }, false));

    fixture.clientAuth = {
      getPairingTransports,
      createPairingSession,
      listClients: vi.fn().mockResolvedValue([]),
    };

    await render(true);
    await flushMicrotasks();

    expect(latest.supported).toBe(true);
    expect(latest.loading).toBe(false);
    expect(latest.error).toBeNull();
    expect(latest.relayAvailable).toBe(true);
    expect(latest.includeRelay).toBe(true);
    expect(latest.qrDataUrl).toBe('data:image/png;base64,MOCK_QR');
    expect(latest.fingerprint).toBe('11:22:33:44');
    expect(latest.pairingCode).toMatch(/^yuri:\/\/connect\?/);

    const parsed = parsePairingConnectionPayload(latest.pairingCode!);
    expect(parsed?.pairingId).toBe('pair-relay');
    expect(parsed?.candidates.some((c) => c.type === 'relay')).toBe(true);

    expect(createPairingSession).toHaveBeenNthCalledWith(1, {
      label: 'Studio Mac',
      allowedClientKinds: ['mobile', 'desktop'],
      serverUrl: 'http://192.168.1.20:3000',
      includeRelay: true,
      includeDirect: true,
      relayUrl: 'wss://custom.relay.test/ws',
    });

    // Toggle relay off -> regenerates without relay candidate
    await act(async () => {
      latest.setIncludeRelay(false);
    });
    await flushMicrotasks();

    expect(latest.includeRelay).toBe(false);
    expect(latest.fingerprint).toBe('55:66:77:88');
    expect(createPairingSession).toHaveBeenNthCalledWith(2, {
      label: 'Studio Mac',
      allowedClientKinds: ['mobile', 'desktop'],
      serverUrl: 'http://192.168.1.20:3000',
      includeRelay: false,
      includeDirect: true,
    });
  });

  test('never requests relay when host reports relayAvailable=false', async () => {
    const createPairingSession = vi.fn().mockResolvedValue(makeSessionResult({ id: 'pair-direct' }, false));
    fixture.clientAuth = {
      getPairingTransports: vi.fn().mockResolvedValue({
        serverName: 'Dev Box',
        local: 'http://127.0.0.1:3000',
        lan: null,
        relayAvailable: false,
      }),
      createPairingSession,
      listClients: vi.fn().mockResolvedValue([]),
    };

    await render(true);
    await flushMicrotasks();

    expect(latest.relayAvailable).toBe(false);
    expect(latest.includeRelay).toBe(false);
    expect(createPairingSession).toHaveBeenCalledWith({
      label: 'Dev Box',
      allowedClientKinds: ['mobile', 'desktop'],
      serverUrl: 'http://127.0.0.1:3000',
      includeRelay: false,
      includeDirect: true,
    });
  });

  test('surfaces error state on failure and recovers on refresh', async () => {
    const getPairingTransports = vi.fn()
      .mockRejectedValueOnce(new Error('host unreachable'))
      .mockResolvedValueOnce({
        serverName: 'Studio Mac',
        local: 'http://127.0.0.1:3000',
        lan: 'http://192.168.1.20:3000',
        relayAvailable: false,
      });
    const createPairingSession = vi.fn().mockResolvedValue(makeSessionResult({ id: 'pair-retry' }, false));
    fixture.clientAuth = {
      getPairingTransports,
      createPairingSession,
      listClients: vi.fn().mockResolvedValue([]),
    };

    await render(true);
    await flushMicrotasks();

    expect(latest.loading).toBe(false);
    expect(latest.error).toBe('host unreachable');
    expect(latest.qrDataUrl).toBeNull();

    await act(async () => {
      latest.refresh();
    });
    await flushMicrotasks();

    expect(latest.error).toBeNull();
    expect(latest.qrDataUrl).toBe('data:image/png;base64,MOCK_QR');
  });

  test('polls listClients and detects redemption into pairedDeviceName, then stops polling', async () => {
    const listClients = vi.fn<() => Promise<RemoteClientRecord[]>>()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('transient poll failure'))
      .mockResolvedValueOnce([
        {
          id: 'client-1',
          label: 'Mobile App',
          deviceName: 'iPhone 16 Pro',
          createdAt: new Date().toISOString(),
          lastUsedAt: null,
          revokedAt: null,
          pairingId: 'pair-redeem',
        },
      ]);

    fixture.clientAuth = {
      getPairingTransports: vi.fn().mockResolvedValue({
        serverName: 'Studio Mac',
        local: 'http://127.0.0.1:3000',
        lan: 'http://192.168.1.20:3000',
        relayAvailable: true,
        relayUrl: 'wss://relay.example.test/ws',
      }),
      createPairingSession: vi.fn().mockResolvedValue(makeSessionResult({ id: 'pair-redeem' }, true)),
      listClients,
    };

    await render(true);
    await flushMicrotasks();
    expect(latest.pairedDeviceName).toBeNull();

    // First poll: empty
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    expect(listClients).toHaveBeenCalledTimes(1);
    expect(latest.pairedDeviceName).toBeNull();

    // Second poll: transient error does not clobber QR or set error
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    expect(listClients).toHaveBeenCalledTimes(2);
    expect(latest.error).toBeNull();
    expect(latest.qrDataUrl).toBe('data:image/png;base64,MOCK_QR');

    // Third poll: redeemed client detected
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    expect(listClients).toHaveBeenCalledTimes(3);
    expect(latest.pairedDeviceName).toBe('iPhone 16 Pro');

    // Polling stops once paired
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(listClients).toHaveBeenCalledTimes(3);
  });

  test('a retired poll cannot unlock an in-progress poll for a refreshed code', async () => {
    let resolveOld!: (clients: RemoteClientRecord[]) => void;
    let resolveNew!: (clients: RemoteClientRecord[]) => void;
    const listClients = vi.fn<() => Promise<RemoteClientRecord[]>>()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNew = resolve; }));
    fixture.clientAuth = {
      getPairingTransports: vi.fn().mockResolvedValue({ lan: 'http://example.test:3000', relayAvailable: false }),
      createPairingSession: vi.fn()
        .mockResolvedValueOnce(makeSessionResult({ id: 'old-pair' }, false))
        .mockResolvedValueOnce(makeSessionResult({ id: 'new-pair' }, false)),
      listClients,
    };

    await render(true);
    await flushMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    await act(async () => latest.refresh());
    await flushMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    expect(listClients).toHaveBeenCalledTimes(2);
    await act(async () => resolveOld([]));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    expect(listClients).toHaveBeenCalledTimes(2);
    await act(async () => resolveNew([]));
  });

  test('cancels in-flight work on active=false and discards stale responses after runtime switch', async () => {
    let resolveTransports!: (value: { serverName: string; local: string; lan: string; relayAvailable: boolean }) => void;
    const getPairingTransports = vi.fn().mockImplementation(
      () => new Promise((resolve) => { resolveTransports = resolve; }),
    );
    const createPairingSession = vi.fn().mockResolvedValue(makeSessionResult({ id: 'pair-stale' }, false));

    fixture.clientAuth = {
      getPairingTransports,
      createPairingSession,
      listClients: vi.fn().mockResolvedValue([]),
    };

    await render(true);
    expect(latest.loading).toBe(true);

    // Switch runtime while request is in flight
    fixture.generation += 1;
    fixture.transport = 'direct:url:http://127.0.0.1:4000';
    await act(async () => {
      resolveTransports({
        serverName: 'Old Mac',
        local: 'http://127.0.0.1:3000',
        lan: 'http://192.168.1.20:3000',
        relayAvailable: false,
      });
      await Promise.resolve();
    });
    expect(createPairingSession).not.toHaveBeenCalled();

    // Turning active false clears state cleanly
    await render(false);
    expect(latest.loading).toBe(false);
    expect(latest.qrDataUrl).toBeNull();
    expect(latest.pairingCode).toBeNull();
    expect(latest.pairedDeviceName).toBeNull();
  });
});
