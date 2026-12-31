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
  MAX_REMOTE_DESKTOP_CLIPBOARD_BYTES,
  MAX_REMOTE_DESKTOP_FRAME_BYTES,
  parseRemoteDesktopClientMessage,
  REMOTE_DESKTOP_HTTP_PATH,
  REMOTE_DESKTOP_MAX_INPUTS_PER_WINDOW,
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

  it('validates v2 protocol messages and rejects invalid payloads', () => {
    expect(MAX_REMOTE_DESKTOP_FRAME_BYTES).toBe(1024 * 1024);

    // ping with optional numeric ts
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'ping', ts: 1700000000123 }))).toEqual({
      type: 'ping',
      ts: 1700000000123,
    });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'ping', ts: 'bad' }))).toBeNull();

    // hello defaults & full options
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 2,
          codecs: ['h264', 'jpeg', 'h264'],
          viewport: { width: 1440, height: 900, scale: 2 },
          deviceKind: 'desktop',
        }),
      ),
    ).toEqual({
      type: 'hello',
      protocolVersion: 2,
      codecs: ['h264', 'jpeg'],
      viewport: { width: 1440, height: 900, scale: 2 },
      deviceKind: 'desktop',
      virtualDisplay: true,
    });
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 2,
          codecs: ['hevc', 'h264', 'jpeg'],
          viewport: { width: 393, height: 852, scale: 3 },
          deviceKind: 'phone',
          clientPlatform: 'ios',
          cursorMode: 'local',
          quality: 'high',
          virtualDisplay: false,
        }),
      ),
    ).toEqual({
      type: 'hello',
      protocolVersion: 2,
      codecs: ['hevc', 'h264', 'jpeg'],
      viewport: { width: 393, height: 852, scale: 3 },
      deviceKind: 'phone',
      clientPlatform: 'ios',
      cursorMode: 'local',
      quality: 'high',
      virtualDisplay: false,
    });
    // invalid hello cases
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 1,
          codecs: ['h264'],
          viewport: { width: 1280, height: 720, scale: 1 },
          deviceKind: 'desktop',
        }),
      ),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 2,
          codecs: [],
          viewport: { width: 1280, height: 720, scale: 1 },
          deviceKind: 'desktop',
        }),
      ),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 2,
          codecs: ['vp9'],
          viewport: { width: 1280, height: 720, scale: 1 },
          deviceKind: 'desktop',
        }),
      ),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 2,
          codecs: ['h264'],
          viewport: { width: 199, height: 720, scale: 1 },
          deviceKind: 'desktop',
        }),
      ),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 2,
          codecs: ['h264'],
          viewport: { width: 1280, height: 720, scale: 5 },
          deviceKind: 'desktop',
        }),
      ),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 2,
          codecs: ['h264'],
          viewport: { width: 1280, height: 720, scale: 1 },
          deviceKind: 'tv',
        }),
      ),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 2,
          codecs: ['h264'],
          viewport: { width: 1280, height: 720, scale: 1 },
          deviceKind: 'desktop',
          clientPlatform: 'linux',
        }),
      ),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 2,
          codecs: ['h264'],
          viewport: { width: 1280, height: 720, scale: 1 },
          deviceKind: 'desktop',
          virtualDisplay: 'yes',
        }),
      ),
    ).toBeNull();

    // resize, cursorMode, quality, keyframe
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'resize', width: 2560, height: 1440, scale: 2, deviceKind: 'tablet' })),
    ).toEqual({ type: 'resize', width: 2560, height: 1440, scale: 2, deviceKind: 'tablet' });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'resize', width: 7681, height: 1080, scale: 1 }))).toBeNull();
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'resize', width: 1920, height: 4321, scale: 1 }))).toBeNull();
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'resize', width: 1920, height: 1080, scale: 0.5 }))).toBeNull();

    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'cursorMode', mode: 'local' }))).toEqual({
      type: 'cursorMode',
      mode: 'local',
    });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'cursorMode', mode: 'hidden' }))).toBeNull();

    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'quality', preset: 'saver' }))).toEqual({
      type: 'quality',
      preset: 'saver',
    });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'quality', preset: 'ultra' }))).toBeNull();

    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'keyframe' }))).toEqual({ type: 'keyframe' });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'keyframe', congested: true }))).toEqual({
      type: 'keyframe',
      congested: true,
    });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'keyframe', congested: 'yes' }))).toBeNull();
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'videoAck', seq: 42 }))).toEqual({
      type: 'videoAck',
      seq: 42,
    });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'videoAck', seq: 0 }))).toBeNull();
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'videoAck', seq: '42' }))).toBeNull();

    // extended pointer & scroll
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({ type: 'pointer', action: 'click', x: 0.4, y: 0.6, button: 1, buttons: 4, modifiers: 9 }),
      ),
    ).toEqual({ type: 'pointer', action: 'click', x: 0.4, y: 0.6, button: 1, buttons: 4, modifiers: 9 });
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'pointer', action: 'down', x: 0.5, y: 0.5, button: 3 })),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'pointer', action: 'down', x: 0.5, y: 0.5, buttons: 32 })),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'pointer', action: 'down', x: 0.5, y: 0.5, modifiers: -1 })),
    ).toBeNull();

    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'scroll', dx: 120, dy: -240, x: 0.5, y: 0.25, modifiers: 2 })),
    ).toEqual({ type: 'scroll', dx: 120, dy: -240, x: 0.5, y: 0.25, modifiers: 2 });
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'scroll', dx: 0, dy: 10, x: 1.5, y: 0.5 })),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'scroll', dx: 0, dy: 10, modifiers: 32 })),
    ).toBeNull();

    // keyEvent with W3C KeyboardEvent.code allowlist
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({ type: 'keyEvent', action: 'down', code: 'KeyC', modifiers: 8, repeat: false }),
      ),
    ).toEqual({ type: 'keyEvent', action: 'down', code: 'KeyC', modifiers: 8, repeat: false });
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'keyEvent', action: 'up', code: 'F12' })),
    ).toEqual({ type: 'keyEvent', action: 'up', code: 'F12' });
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'keyEvent', action: 'down', code: 'NumpadDecimal', modifiers: 31 })),
    ).toEqual({ type: 'keyEvent', action: 'down', code: 'NumpadDecimal', modifiers: 31 });
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'keyEvent', action: 'press', code: 'KeyA' })),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'keyEvent', action: 'down', code: 'F13' })),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'keyEvent', action: 'down', code: 'KeyA', modifiers: 32 })),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'keyEvent', action: 'down', code: 'KeyA', repeat: 'yes' })),
    ).toBeNull();

    // clipboard set & get
    const part = { type: 'clipboard', action: 'chunk', id: 7, offset: 0, total: 80000, png: true, paste: 8, data: 'A'.repeat(65536) };
    const copy = { type: 'keyEvent', action: 'down', code: 'KeyC', modifiers: 8, copyId: 7 };
    for (const msg of [part, copy, { type: 'clipboard', action: 'get', id: 7 }]) {
      expect(parseRemoteDesktopClientMessage(JSON.stringify(msg))).toEqual(msg);
    }
    for (const delta of [{ total: 8388609 }, { png: false }, { offset: 1 }, { data: 'bad' }, { paste: 4 }]) {
      expect(parseRemoteDesktopClientMessage(JSON.stringify({ ...part, ...delta }))).toBeNull();
    }
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'clipboard', action: 'set', text: 'hello 世界' })),
    ).toEqual({ type: 'clipboard', action: 'set', text: 'hello 世界' });
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'clipboard', action: 'set', text: '' })),
    ).toEqual({ type: 'clipboard', action: 'set', text: '' });
    expect(
      parseRemoteDesktopClientMessage(JSON.stringify({ type: 'clipboard', action: 'get' })),
    ).toEqual({ type: 'clipboard', action: 'get' });
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'clipboard', action: 'set' }))).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({ type: 'clipboard', action: 'set', text: 'a'.repeat(MAX_REMOTE_DESKTOP_CLIPBOARD_BYTES + 1) }),
      ),
    ).toBeNull();
    expect(
      parseRemoteDesktopClientMessage(
        JSON.stringify({ type: 'clipboard', action: 'set', text: '你'.repeat(21_846) }),
      ),
    ).toBeNull();
    expect(parseRemoteDesktopClientMessage(JSON.stringify({ type: 'clipboard', action: 'clear' }))).toBeNull();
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

  it('includes v2 metadata on GET /api/remote-desktop when adapter exposes it', async () => {
    const router = new GatewayRouter();
    const adapter: RemoteDesktopAdapter = {
      supported: true,
      enabled: true,
      platform: 'macos',
      protocolVersion: 2,
      codecs: ['h264', 'jpeg'],
      virtualDisplay: true,
      start: vi.fn(),
    };
    const svc = createRemoteDesktopService({ config: { remoteDesktopAdapter: adapter } });
    svc.register(router);

    const res = await Effect.runPromise(router.handle(new Request(`http://127.0.0.1${REMOTE_DESKTOP_HTTP_PATH}`)));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      supported: true,
      enabled: true,
      platform: 'macos',
      protocolVersion: 2,
      codecs: ['h264', 'jpeg'],
      virtualDisplay: true,
    });
  });

  it('forwards v2 messages, echoes ping ts, rate-limits keyEvent, and streams 1 MiB YR video frames', async () => {
    const router = new GatewayRouter();
    let startOpts: RemoteDesktopStartOptions | null = null;
    const handled: unknown[] = [];

    const adapter: RemoteDesktopAdapter = {
      supported: true,
      enabled: true,
      platform: 'macos',
      protocolVersion: 2,
      codecs: ['h264', 'jpeg'],
      virtualDisplay: true,
      start: vi.fn(async (opts) => {
        startOpts = opts;
        return {
          handle: (msg: unknown) => {
            handled.push(msg);
          },
          close: vi.fn(),
        };
      }),
    };
    const svc = createRemoteDesktopService({ config: { remoteDesktopAdapter: adapter } });
    svc.register(router);

    const handler = router.matchWs(REMOTE_DESKTOP_WS_PATH)!.handler;
    const client = createMockWs();
    handler.open?.(client.ws, makeCtx({ authenticated: true, method: 'pairing', clientId: 'cli_v2' }));
    await Promise.resolve();
    await Promise.resolve();

    // ping with ts echoes ts directly
    handler.message?.(client.ws, JSON.stringify({ type: 'ping', ts: 4242 }));
    expect(JSON.parse(String(client.sent[0]))).toEqual({ type: 'pong', ts: 4242 });

    // v2 control & input messages forward cleanly
    handler.message?.(
      client.ws,
      JSON.stringify({
        type: 'hello',
        protocolVersion: 2,
        codecs: ['h264', 'jpeg'],
        viewport: { width: 1440, height: 900, scale: 2 },
        deviceKind: 'desktop',
        clientPlatform: 'macos',
        cursorMode: 'local',
        quality: 'auto',
      }),
    );
    handler.message?.(client.ws, JSON.stringify({ type: 'resize', width: 1920, height: 1080, scale: 2 }));
    handler.message?.(client.ws, JSON.stringify({ type: 'cursorMode', mode: 'host' }));
    handler.message?.(client.ws, JSON.stringify({ type: 'quality', preset: 'high' }));
    handler.message?.(client.ws, JSON.stringify({ type: 'keyframe' }));
    handler.message?.(client.ws, JSON.stringify({ type: 'clipboard', action: 'set', text: 'copied' }));
    handler.message?.(client.ws, JSON.stringify({ type: 'clipboard', action: 'get' }));
    handler.message?.(
      client.ws,
      JSON.stringify({ type: 'keyEvent', action: 'down', code: 'KeyV', modifiers: 8, repeat: false }),
    );
    await new Promise((r) => setTimeout(r, 15));

    expect(handled).toEqual([
      {
        type: 'hello',
        protocolVersion: 2,
        codecs: ['h264', 'jpeg'],
        viewport: { width: 1440, height: 900, scale: 2 },
        deviceKind: 'desktop',
        clientPlatform: 'macos',
        cursorMode: 'local',
        quality: 'auto',
        virtualDisplay: true,
      },
      { type: 'resize', width: 1920, height: 1080, scale: 2 },
      { type: 'cursorMode', mode: 'host' },
      { type: 'quality', preset: 'high' },
      { type: 'keyframe' },
      { type: 'clipboard', action: 'set', text: 'copied' },
      { type: 'clipboard', action: 'get' },
      { type: 'keyEvent', action: 'down', code: 'KeyV', modifiers: 8, repeat: false },
    ]);

    // keyEvent participates in input rate limiting, while control messages still pass
    handled.length = 0;
    for (let i = 0; i < REMOTE_DESKTOP_MAX_INPUTS_PER_WINDOW + 10; i += 1) {
      handler.message?.(client.ws, JSON.stringify({ type: 'keyEvent', action: 'down', code: 'KeyA' }));
    }
    handler.message?.(client.ws, JSON.stringify({ type: 'keyframe' }));
    await new Promise((r) => setTimeout(r, 15));
    // 1 keyEvent was already sent in the same window above
    const keyEventsForwarded = handled.filter((m) => (m as { type?: string }).type === 'keyEvent').length;
    expect(keyEventsForwarded).toBe(REMOTE_DESKTOP_MAX_INPUTS_PER_WINDOW - 1);
    expect(handled[handled.length - 1]).toEqual({ type: 'keyframe' });

    // 1 MiB "YR" H.264 video frame succeeds, 1 MiB + 1 byte is rejected
    const yrFrame = new Uint8Array(1024 * 1024);
    yrFrame[0] = 0x59; // 'Y'
    yrFrame[1] = 0x52; // 'R'
    yrFrame[2] = 0x01; // version
    yrFrame[3] = 0x01; // h264
    yrFrame[4] = 0x07; // keyframe | sps/pps | virtualDisplay
    expect(startOpts!.send(yrFrame)).toBe(true);
    const forwardedFrame = client.sent[1] as Uint8Array;
    expect(forwardedFrame).toBeInstanceOf(Uint8Array);
    expect(forwardedFrame.byteLength).toBe(1024 * 1024);
    expect(forwardedFrame[0]).toBe(0x59);
    expect(forwardedFrame[1]).toBe(0x52);
    expect(startOpts!.send(new Uint8Array(1024 * 1024 + 1))).toBe(false);

    let buffered = 512 * 1024;
    Object.assign(client.ws, { getBufferedAmount: () => buffered });
    const delta = yrFrame.slice(0, 32);
    delta[4] = 4;
    const before = handled.length;
    for (let i = 0; i < 60; i++) expect(startOpts!.send(delta)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(handled).toHaveLength(before);
    buffered = 0;
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(handled.slice(before)).toEqual([{ type: 'keyframe', congested: true }]);
    expect(startOpts!.send(delta)).toBe(false);
    expect(startOpts!.send(yrFrame)).toBe(true);
    expect(startOpts!.send(delta)).toBe(true);

    svc.stopAll();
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
    const chunk = { type: 'clipboard', action: 'chunk', id: 1, total: 49152, offset: 0, png: true, data: 'A'.repeat(65536), paste: 0 };

    const adapter: RemoteDesktopAdapter = {
      supported: true,
      enabled: true,
      async start(opts) {
        opts.send({ type: 'ready', width: 1440, height: 900, zoomQuality: true });
        opts.send({ type: 'rtc-failed' });
        return {
          handle(msg: unknown) {
            receivedInputs.push(msg);
            if ((msg as { type?: string })?.type === 'clipboard') opts.send(chunk);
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
      opencodeUrl: 'http://127.0.0.1:1',
      remoteDesktopAdapter: adapter,
    });

    try {
      const port = server.getPort()!;
      const baseUrl = `http://127.0.0.1:${port}`;
      const paired = await server.auth.clients.createClient({
        label: 'Android Test',
        clientKind: 'mobile',
        authMethod: 'password',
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
              ws.send(JSON.stringify(chunk));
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
        chunk,
        { type: 'fallback' },
        { type: 'ack' },
        { type: 'pointer', action: 'click', x: 0.5, y: 0.5 },
      ]);
      expect(events).toContainEqual({ type: 'transport', transport: 'tunnel' });
      expect(events).toContainEqual(chunk);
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

  it('exposes in-process getCapability and openSession sharing occupancy, anti-sticky release, clipboard gating, and transport rebind', async () => {
    const router = new GatewayRouter();
    let startOpts: RemoteDesktopStartOptions | null = null;
    const handled: unknown[] = [];
    const sessionClose = vi.fn();

    const adapter: RemoteDesktopAdapter = {
      supported: true,
      enabled: true,
      platform: 'macos',
      protocolVersion: 2,
      codecs: ['h264', 'jpeg'],
      virtualDisplay: true,
      start: vi.fn(async (opts) => {
        startOpts = opts;
        opts.send({ type: 'ready', width: 1440, height: 900, clipboardChunks: true, virtualDisplay: true });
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

    // 1) Live capability matches adapter
    expect(svc.getCapability()).toEqual({
      supported: true,
      enabled: true,
      platform: 'macos',
      protocolVersion: 2,
      codecs: ['h264', 'jpeg'],
      virtualDisplay: true,
    });

    // 2) Open in-process session with clipboard initially denied
    let clipboardAllowed = false;
    const sent1: Array<string | Uint8Array> = [];
    const closed1: Array<{ code?: number; reason?: string }> = [];
    const onClosed = vi.fn();
    const abort = new AbortController();

    const opened = svc.openSession(
      {
        send(data) {
          sent1.push(data);
          return true;
        },
        close(code, reason) {
          closed1.push({ code, reason });
        },
      },
      {
        ownerKey: 'swarm:dev-1:inst-1',
        signal: abort.signal,
        allowClipboard: () => clipboardAllowed,
        onClosed,
      },
    );
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error('expected ok');
    const handle = opened.session;

    await Promise.resolve();
    await Promise.resolve();
    expect(svc.hasActiveSession()).toBe(true);

    // Ready payload strips clipboardChunks when clipboard is not authorized
    expect(JSON.parse(String(sent1[0]))).toEqual({
      type: 'ready',
      width: 1440,
      height: 900,
      clipboardChunks: false,
      virtualDisplay: true,
    });

    // 3) Single-session occupancy is shared with legacy WebSocket and second openSession
    const wsHandler = router.matchWs(REMOTE_DESKTOP_WS_PATH)!.handler;
    const competingWs = createMockWs();
    wsHandler.open?.(competingWs.ws, makeCtx({ authenticated: true, method: 'pairing', clientId: 'cli_ws' }));
    expect(JSON.parse(String(competingWs.sent[0]))).toEqual({ type: 'error', code: 'occupied' });
    expect(competingWs.closed?.code).toBe(1008);

    const competingInProcess = svc.openSession({ send: () => true, close: () => {} });
    expect(competingInProcess).toEqual({ ok: false, code: 'occupied' });

    // 4) Clipboard denied in core: inbound clipboard rejected without closing session, copyId stripped, outbound clipboard suppressed
    expect(handle.handleMessage({ type: 'clipboard', action: 'set', text: 'secret' })).toEqual({
      ok: false,
      code: 'clipboard_denied',
    });
    expect(handle.closed).toBe(false);
    expect(handle.handleMessage({ type: 'keyEvent', action: 'down', code: 'KeyC', modifiers: 8, copyId: 99 })).toEqual({
      ok: true,
    });
    expect(startOpts!.send({ type: 'clipboard', text: 'host-secret' })).toBe(false);
    await new Promise((r) => setTimeout(r, 15));
    expect(handled).toEqual([{ type: 'keyEvent', action: 'down', code: 'KeyC', modifiers: 8 }]);
    expect(sent1).toHaveLength(1);

    // Dynamically enabling clipboard permits inbound & outbound clipboard immediately
    clipboardAllowed = true;
    expect(handle.handleMessage({ type: 'clipboard', action: 'set', text: 'allowed' })).toEqual({ ok: true });
    expect(startOpts!.send({ type: 'clipboard', text: 'host-allowed' })).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(handled).toContainEqual({ type: 'clipboard', action: 'set', text: 'allowed' });
    expect(JSON.parse(String(sent1[1]))).toEqual({ type: 'clipboard', text: 'host-allowed' });

    // 5) Detach transport on path switch releases held KeyC immediately without closing adapter session
    handle.detachTransport();
    await new Promise((r) => setTimeout(r, 15));
    expect(handled).toContainEqual({ type: 'release' });
    expect(sessionClose).toHaveBeenCalledTimes(0);
    expect(svc.hasActiveSession()).toBe(true);

    // 6) Rebind transport delivers frames on the new sink and requests a fresh keyframe
    const sent2: Array<string | Uint8Array> = [];
    expect(
      handle.rebindTransport(
        {
          send(data) {
            sent2.push(data);
            return true;
          },
          close: () => {},
        },
        { requestKeyframe: true },
      ),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(handled[handled.length - 1]).toEqual({ type: 'keyframe' });

    const keyframe = new Uint8Array(32);
    keyframe[0] = 0x59;
    keyframe[1] = 0x52;
    keyframe[2] = 0x01;
    keyframe[3] = 0x01;
    keyframe[4] = 0x01;
    expect(startOpts!.send(keyframe)).toBe(true);
    expect(sent2[0]).toBeInstanceOf(Uint8Array);
    expect(adapter.start).toHaveBeenCalledTimes(1);

    // 7) Aborting signal immediately releases any held key and tears down native session
    expect(handle.handleMessage({ type: 'keyEvent', action: 'down', code: 'ShiftLeft', modifiers: 1 })).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 15));
    const releasesBeforeAbort = handled.filter((m) => (m as { type?: string }).type === 'release').length;
    abort.abort();
    expect(handle.closed).toBe(true);
    expect(svc.hasActiveSession()).toBe(false);
    expect(sessionClose).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(handled.filter((m) => (m as { type?: string }).type === 'release').length).toBe(releasesBeforeAbort + 1);
  });
});
