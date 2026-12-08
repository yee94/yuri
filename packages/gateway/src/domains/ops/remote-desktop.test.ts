import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopAdapter, RemoteDesktopStartOptions } from '../../core/config.ts';
import { GatewayRouter, type GatewayWebSocket, type RouteContext } from '../../core/router.ts';
import { startGatewayServer } from '../../server.ts';
import {
  createRemoteDesktopService,
  isAuthorizedRemoteDesktopAuth,
  MAX_REMOTE_DESKTOP_FRAME_BYTES,
  parseRemoteDesktopClientMessage,
  REMOTE_DESKTOP_HTTP_PATH,
  REMOTE_DESKTOP_WS_PATH,
} from './remote-desktop.ts';

function createMockWs() {
  const sent: Array<string | Uint8Array> = [];
  let closed: { code?: number; reason?: string } | null = null;
  const ws: GatewayWebSocket = {
    id: `ws_test_${Math.random().toString(36).slice(2)}`,
    path: REMOTE_DESKTOP_WS_PATH,
    data: {},
    send(data) {
      if (closed) return false;
      sent.push(data);
      return true;
    },
    close(code, reason) {
      if (closed) return;
      closed = { code, reason };
    },
  };
  return {
    ws,
    sent,
    get closed() {
      return closed;
    },
  };
}

function makeCtx(auth?: RouteContext['auth']): RouteContext {
  const url = new URL(`http://127.0.0.1:3456${REMOTE_DESKTOP_WS_PATH}`);
  return {
    request: new Request(url.toString()),
    url,
    params: {},
    query: url.searchParams,
    headers: new Headers(),
    auth,
  };
}

describe('remote desktop protocol parser & auth policy', () => {
  it('validates and normalizes canonical client messages', () => {
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'ping' }))).toEqual({ type: 'ping' });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'fallback' }))).toEqual({ type: 'fallback' });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'ack' }))).toEqual({ type: 'ack' });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'view', zoomed: true }))).toEqual({
      type: 'view',
      zoomed: true,
    });
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'pointer', action: 'click', x: 0.25, y: 0.75, extra: 1 })),
    ).toEqual({ type: 'pointer', action: 'click', x: 0.25, y: 0.75 });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'scroll', dx: 5000, dy: -5000 }))).toEqual({
      type: 'scroll',
      dx: 1000,
      dy: -1000,
    });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'key', key: 'ArrowUp' }))).toEqual({
      type: 'key',
      key: 'ArrowUp',
    });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'text', text: '你好' }))).toEqual({
      type: 'text',
      text: '你好',
    });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'release' }))).toEqual({ type: 'release' });

    // Reject out-of-range, disallowed keys, oversized text, and unknown types
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'pointer', action: 'click', x: 1.1, y: 0.5 }))).toBeNull();
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'pointer', action: 'middle', x: 0.5, y: 0.5 }))).toBeNull();
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'key', key: 'F12' }))).toBeNull();
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'text', text: '' }))).toBeNull();
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'text', text: 'a'.repeat(1025) }))).toBeNull();
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'exec', cmd: 'ls' }))).toBeNull();
    expect(parseRemoteDesktopClientMessage('{invalid')).toBeNull();
  });

  it('rejects loopback/none bypasses and requires paired client or password owner', () => {
    expect(isAuthorizedRemoteDesktopAuth(undefined)).toBe(false);
    expect(isAuthorizedRemoteDesktopAuth({ authenticated: true, method: 'none' })).toBe(false);
    expect(isAuthorizedRemoteDesktopAuth({ authenticated: true, method: 'loopback' })).toBe(false);
    expect(isAuthorizedRemoteDesktopAuth({ authenticated: true, method: 'url-token', sessionToken: 'local' })).toBe(false);

    expect(isAuthorizedRemoteDesktopAuth({ authenticated: true, method: 'pairing', clientId: 'cli_1' })).toBe(true);
    expect(isAuthorizedRemoteDesktopAuth({ authenticated: true, method: 'bearer', clientId: 'cli_2' })).toBe(true);
    expect(isAuthorizedRemoteDesktopAuth({ authenticated: true, method: 'cookie' })).toBe(true);
    expect(isAuthorizedRemoteDesktopAuth({ authenticated: true, method: 'url-token', clientId: 'cli_1' })).toBe(true);
    expect(isAuthorizedRemoteDesktopAuth({ authenticated: true, method: 'url-token', sessionToken: 'jwt_real' })).toBe(true);
  });
});

describe('createRemoteDesktopService', () => {
  it('serves GET /api/remote-desktop status accurately', async () => {
    const router = new GatewayRouter();
    let enabled = false;
    const adapter: RemoteDesktopAdapter = {
      supported: true,
      get enabled() {
        return enabled;
      },
      start: vi.fn(),
    };
    const svc = createRemoteDesktopService({ config: { remoteDesktopAdapter: adapter } });
    svc.register(router);

    const res1 = await Effect.runPromise(router.handle(new Request(`http://127.0.0.1${REMOTE_DESKTOP_HTTP_PATH}`)));
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ supported: true, enabled: false });

    enabled = true;
    const res2 = await Effect.runPromise(router.handle(new Request(`http://127.0.0.1${REMOTE_DESKTOP_HTTP_PATH}`)));
    expect(await res2.json()).toEqual({ supported: true, enabled: true });
  });

  it('enforces auth, enabled state, single-session occupancy, streaming frames, ping/pong, and client revocation', async () => {
    const router = new GatewayRouter();
    let startOpts: RemoteDesktopStartOptions | null = null;
    const handled: unknown[] = [];
    const sessionClose = vi.fn();

    const adapter: RemoteDesktopAdapter = {
      supported: true,
      enabled: true,
      start: vi.fn(async (opts) => {
        startOpts = opts;
        opts.send({ type: 'ready', width: 1440, height: 900, zoomQuality: true });
        return {
          handle: (msg: unknown) => {
            handled.push(msg);
          },
          close: sessionClose,
        };
      }),
    };
    const svc = createRemoteDesktopService({ config: { remoteDesktopAdapter: adapter } });
    svc.register(router);

    const matched = router.matchWs(REMOTE_DESKTOP_WS_PATH);
    expect(matched).not.toBeNull();
    const handler = matched!.handler;

    // 1) Reject unauthenticated loopback
    const unauth = createMockWs();
    handler.open?.(unauth.ws, makeCtx({ authenticated: true, method: 'loopback' }));
    expect(JSON.parse(String(unauth.sent[0]))).toEqual({ type: 'error', code: 'authentication_required' });
    expect(unauth.closed?.code).toBe(4001);

    // 2) Connect authorized paired client
    const primary = createMockWs();
    handler.open?.(primary.ws, makeCtx({ authenticated: true, method: 'url-token', clientId: 'cli_phone' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(svc.hasActiveSession()).toBe(true);
    expect(JSON.parse(String(primary.sent[0]))).toEqual({
      type: 'ready',
      width: 1440,
      height: 900,
      zoomQuality: true,
    });

    // 3) Reject second concurrent client with occupied
    const second = createMockWs();
    handler.open?.(second.ws, makeCtx({ authenticated: true, method: 'pairing', clientId: 'cli_other' }));
    expect(JSON.parse(String(second.sent[0]))).toEqual({ type: 'error', code: 'occupied' });
    expect(second.closed?.code).toBe(1008);

    // 4) Ping -> Pong handled directly by Gateway without forwarding to adapter
    handler.message?.(primary.ws, JSON.stringify({ type: 'ping' }));
    expect(JSON.parse(String(primary.sent[1]))).toEqual({ type: 'pong' });

    // 5) Fallback, view, pointer, ack forwarded cleanly
    handler.message?.(primary.ws, JSON.stringify({ type: 'fallback' }));
    handler.message?.(primary.ws, JSON.stringify({ type: 'view', zoomed: true }));
    handler.message?.(primary.ws, JSON.stringify({ type: 'pointer', action: 'click', x: 0.5, y: 0.5 }));
    await new Promise((r) => setTimeout(r, 10));
    expect(handled).toEqual([
      { type: 'fallback' },
      { type: 'view', zoomed: true },
      { type: 'pointer', action: 'click', x: 0.5, y: 0.5 },
    ]);

    // 6) Binary frame <= 512 KiB succeeds, oversized frame rejected
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    expect(startOpts!.send(jpeg)).toBe(true);
    expect(primary.sent[2]).toBeInstanceOf(Uint8Array);
    expect(startOpts!.send(new Uint8Array(MAX_REMOTE_DESKTOP_FRAME_BYTES + 1))).toBe(false);

    // 7) Revoking the connected client immediately tears down the session
    svc.disconnectClient('cli_phone');
    expect(sessionClose).toHaveBeenCalledTimes(1);
    expect(svc.hasActiveSession()).toBe(false);
    expect(primary.closed?.code).toBe(4001);
  });

  it('streams binary JPEG frames and enforces pairing auth + revocation end-to-end over a real WebSocket', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-rd-e2e-'));
    const receivedInputs: unknown[] = [];
    const sessionClosed = vi.fn();
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

    const adapter: RemoteDesktopAdapter = {
      supported: true,
      enabled: true,
      async start(opts) {
        opts.send({ type: 'ready', width: 1440, height: 900, zoomQuality: true });
        opts.send({ type: 'rtc-failed' });
        return {
          handle(msg: unknown) {
            receivedInputs.push(msg);
            if ((msg as { type?: string })?.type === 'fallback') {
              opts.send({ type: 'transport', transport: 'tunnel' });
              opts.send(fakeJpeg);
            }
          },
          close: sessionClosed,
        };
      },
    };

    const server = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      runtime: 'test',
      apiOnly: true,
      attachSignals: false,
      exitOnShutdown: false,
      opencodeMode: 'shared-service',
      remoteDesktopAdapter: adapter,
    });

    try {
      const port = server.getPort()!;
      const baseUrl = `http://127.0.0.1:${port}`;
      const paired = await server.auth.clients.createClient({
        label: 'Android Test',
        clientKind: 'mobile',
        authMethod: 'pairing',
      });

      // 1) Capability probe returns supported + enabled
      const capRes = await fetch(`${baseUrl}${REMOTE_DESKTOP_HTTP_PATH}`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      expect(capRes.status).toBe(200);
      expect(await capRes.json()).toEqual({ supported: true, enabled: true });

      // 2) Mint scoped URL token and open real WebSocket
      const tokenRes = await fetch(`${baseUrl}/auth/url-token`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      expect(tokenRes.status).toBe(200);
      const { token: urlToken } = (await tokenRes.json()) as { token: string };

      const ws = new WebSocket(`ws://127.0.0.1:${port}${REMOTE_DESKTOP_WS_PATH}?yuri_url_token=${encodeURIComponent(urlToken)}`);
      ws.binaryType = 'arraybuffer';

      const events: Array<Record<string, unknown> | Uint8Array> = [];
      let closeEvent: { code: number; reason: string } | null = null;
      const gotBinary = new Promise<Uint8Array>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for JPEG frame')), 5000);
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') {
            const parsed = JSON.parse(ev.data) as Record<string, unknown>;
            events.push(parsed);
            if (parsed.type === 'ready') {
              ws.send(JSON.stringify({ type: 'view', zoomed: false }));
              ws.send(JSON.stringify({ type: 'fallback' }));
            }
          } else {
            const bytes = new Uint8Array(ev.data as ArrayBuffer);
            events.push(bytes);
            clearTimeout(timer);
            resolve(bytes);
          }
        });
        ws.addEventListener('error', () => {
          clearTimeout(timer);
          reject(new Error('ws error'));
        });
      });

      const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.addEventListener('close', (ev) => {
          closeEvent = { code: ev.code, reason: ev.reason };
          resolve(closeEvent);
        });
      });

      const frame = await gotBinary;
      expect(Array.from(frame)).toEqual(Array.from(fakeJpeg));

      ws.send(JSON.stringify({ type: 'ack' }));
      ws.send(JSON.stringify({ type: 'pointer', action: 'click', x: 0.5, y: 0.5 }));
      ws.send(JSON.stringify({ type: 'ping' }));
      await new Promise((r) => setTimeout(r, 40));

      expect(receivedInputs).toEqual([
        { type: 'view', zoomed: false },
        { type: 'fallback' },
        { type: 'ack' },
        { type: 'pointer', action: 'click', x: 0.5, y: 0.5 },
      ]);
      expect(events).toContainEqual({ type: 'transport', transport: 'tunnel' });
      expect(events).toContainEqual({ type: 'pong' });

      // 3) Revoking the paired client via HTTP API immediately tears down the live remote desktop WS
      const revokeRes = await fetch(`${baseUrl}/api/client-auth/clients/${encodeURIComponent(paired.client.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      expect(revokeRes.status).toBe(200);
      await closedPromise;
      expect(sessionClosed).toHaveBeenCalledTimes(1);
    } finally {
      await server.stop({ exitProcess: false, forceCloseConnections: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
      void crypto;
    }
  });
});
