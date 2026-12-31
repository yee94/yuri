import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopAdapter, RemoteDesktopStartOptions } from '../../../core/config.ts';
import { GatewayRouter, type GatewayWebSocket, type RouteContext } from '../../../core/router.ts';
import {
  createRemoteDesktopService,
  MAX_REMOTE_DESKTOP_FRAME_BYTES,
  REMOTE_DESKTOP_WS_PATH,
} from '../../ops/remote-desktop.ts';
import type { Caller, Handler, Identity, Network, Offer } from '../contracts.ts';
import { openDevicePolicies } from '../permissions.ts';
import {
  createDesktop,
  createDesktopClient,
  createDesktopFrameDecoder,
  DESKTOP_FRAMING,
  DESKTOP_SERVICE,
  encodeDesktopFrame,
} from './index.ts';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createInMemoryNetwork(self: Identity) {
  const published = new Map<string, { metadata: Record<string, unknown>; handler: Handler }>();
  const network: Network = {
    self,
    list(service: string): readonly Offer[] {
      const entry = published.get(service);
      if (!entry) return [];
      return [
        {
          id: `offer:${self.instanceId}:${service}`,
          service,
          instanceId: self.instanceId,
          deviceId: self.deviceId,
          revision: 'rev-1',
          expiresAt: Date.now() + 60_000,
          metadata: entry.metadata,
        },
      ];
    },
    publish(service, metadata, handler) {
      published.set(service, { metadata, handler });
      return () => {
        if (published.get(service)?.handler === handler) {
          published.delete(service);
        }
      };
    },
    async request(eligible, request) {
      const target = eligible[0];
      if (!target) throw new Error('unavailable');
      const entry = published.get(target.service);
      if (!entry) throw new Error('unavailable');
      return entry.handler(request, { principal: self, signal: request.signal });
    },
  };

  function invoke(
    service: string,
    request: Request,
    principal: Identity,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Response> {
    const entry = published.get(service);
    if (!entry) throw new Error(`service ${service} not published`);
    const caller: Caller = { principal, signal };
    return entry.handler(request, caller);
  }

  return { network, published, invoke };
}

function makeMockWs(): { ws: GatewayWebSocket; sent: Array<string | Uint8Array>; closed: () => { code?: number; reason?: string } | null } {
  const sent: Array<string | Uint8Array> = [];
  let closedState: { code?: number; reason?: string } | null = null;
  const ws: GatewayWebSocket = {
    id: `ws_${Math.random().toString(36).slice(2)}`,
    path: REMOTE_DESKTOP_WS_PATH,
    data: {},
    send(data) {
      if (closedState) return false;
      sent.push(data);
      return true;
    },
    close(code, reason) {
      if (closedState) return;
      closedState = { code, reason };
    },
  };
  return { ws, sent, closed: () => closedState };
}

function makeWsCtx(auth?: RouteContext['auth']): RouteContext {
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

describe('swarm/desktop framing codec (yrd-v1)', () => {
  it('round-trips JSON signals and binary frames across arbitrary chunk splits and rejects invalid frames', () => {
    const jsonFrame = encodeDesktopFrame('json', JSON.stringify({ type: 'ready', virtualDisplay: true }));
    const yrBytes = new Uint8Array(4096);
    yrBytes[0] = 0x59;
    yrBytes[1] = 0x52;
    yrBytes[2] = 0x01;
    yrBytes[3] = 0x01;
    yrBytes[4] = 0x05;
    const binFrame = encodeDesktopFrame('binary', yrBytes);

    const combined = new Uint8Array(jsonFrame.byteLength + binFrame.byteLength);
    combined.set(jsonFrame, 0);
    combined.set(binFrame, jsonFrame.byteLength);

    const decoder = createDesktopFrameDecoder();
    const out: Array<{ kind: 'json' | 'binary'; payload: Uint8Array }> = [];
    // Feed 3 bytes at a time to exercise partial header & payload reassembly
    for (let i = 0; i < combined.byteLength; i += 3) {
      out.push(...decoder.push(combined.subarray(i, Math.min(i + 3, combined.byteLength))));
    }

    expect(out).toHaveLength(2);
    expect(out[0]!.kind).toBe('json');
    expect(JSON.parse(new TextDecoder().decode(out[0]!.payload))).toEqual({ type: 'ready', virtualDisplay: true });
    expect(out[1]!.kind).toBe('binary');
    expect(out[1]!.payload.byteLength).toBe(4096);
    expect(out[1]!.payload[0]).toBe(0x59);
    expect(out[1]!.payload[1]).toBe(0x52);

    // Reject oversized binary frame
    expect(() => encodeDesktopFrame('binary', new Uint8Array(MAX_REMOTE_DESKTOP_FRAME_BYTES + 1))).toThrow();

    // Reject unknown frame kind on decode
    const badDecoder = createDesktopFrameDecoder();
    const badFrame = new Uint8Array([0x99, 0, 0, 0, 1, 0x41]);
    expect(() => badDecoder.push(badFrame)).toThrow();
  });
});

describe('swarm/desktop host service (createDesktop)', () => {
  const hostIdentity: Identity = {
    issuerId: 'issuer-1',
    accountId: 'acct-1',
    networkId: 'net-1',
    appId: 'yuri',
    deviceId: 'host-mac',
    instanceId: 'inst-host',
  };
  const phoneIdentity: Identity = {
    ...hostIdentity,
    deviceId: 'phone-ios',
    instanceId: 'inst-phone',
  };
  const laptopIdentity: Identity = {
    ...hostIdentity,
    deviceId: 'laptop-win',
    instanceId: 'inst-laptop',
  };

  it('publishes desktop service, enforces Tandem auth & device policies without forged HTTP identity, and tears down on close', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-desktop-'));
    tempDirs.push(root);

    let supported = true;
    let enabled = false;
    let startOpts: RemoteDesktopStartOptions | null = null;
    const sessionClose = vi.fn();
    const adapter: RemoteDesktopAdapter = {
      get supported() {
        return supported;
      },
      get enabled() {
        return enabled;
      },
      platform: 'macos',
      protocolVersion: 2,
      codecs: ['h264', 'jpeg'],
      virtualDisplay: true,
      start: vi.fn(async (opts) => {
        startOpts = opts;
        opts.send({ type: 'ready', width: 1440, height: 900, virtualDisplay: true, clipboardChunks: true });
        return {
          handle: vi.fn(),
          close: sessionClose,
        };
      }),
    };

    const remoteDesktop = createRemoteDesktopService({ config: { remoteDesktopAdapter: adapter } });
    const router = new GatewayRouter();
    remoteDesktop.register(router);

    const { network, published, invoke } = createInMemoryNetwork(hostIdentity);
    const policies = await openDevicePolicies(root, network);
    const desktop = createDesktop(policies.network, remoteDesktop);

    try {
      expect(published.has(DESKTOP_SERVICE)).toBe(true);

      // 1) Unauthorized peer rejected by openDevicePolicies before reaching handler
      const unauthCap = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/desktop/capability', {
          headers: { 'x-tandem-principal': JSON.stringify(hostIdentity), authorization: 'Bearer fake' },
        }),
        phoneIdentity,
      );
      expect(unauthCap.status).toBe(403);

      // 2) Cross-tenant / cross-app caller rejected
      const crossApp = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/desktop/capability'),
        { ...phoneIdentity, appId: 'other-app' },
      );
      expect(crossApp.status).toBe(403);

      // 3) Grant 'desktop' to phone and laptop
      policies.update({ deviceId: phoneIdentity.deviceId, access: 'off', allowedServices: ['desktop'], expectedRevision: 0 });
      policies.update({ deviceId: laptopIdentity.deviceId, access: 'off', allowedServices: ['desktop'], expectedRevision: 0 });

      // Capability reflects live enabled=false
      const capDisabled = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/desktop/capability'),
        phoneIdentity,
      );
      expect(capDisabled.status).toBe(200);
      expect(capDisabled.headers.get('cache-control')).toContain('no-store');
      expect(await capDisabled.json()).toEqual({
        supported: true,
        enabled: false,
        platform: 'macos',
        protocolVersion: 2,
        codecs: ['h264', 'jpeg'],
        virtualDisplay: true,
        clipboardAllowed: false,
        occupied: false,
        framing: DESKTOP_FRAMING,
      });

      // Opening session while disabled returns 403 disabled
      const openDisabled = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/desktop/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        phoneIdentity,
      );
      expect(openDisabled.status).toBe(403);
      expect(await openDisabled.json()).toMatchObject({ code: 'disabled' });

      // Unsupported returns 501
      supported = false;
      const openUnsupported = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/desktop/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        phoneIdentity,
      );
      expect(openUnsupported.status).toBe(501);
      expect(await openUnsupported.json()).toMatchObject({ code: 'unsupported' });

      // Enable remote desktop
      supported = true;
      enabled = true;

      // Reject forged identity fields in body
      const forged = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/desktop/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceId: 'spoofed', principal: hostIdentity }),
        }),
        phoneIdentity,
      );
      expect(forged.status).toBe(400);

      // Reject self-instance control
      const selfOpen = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/desktop/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        hostIdentity,
      );
      expect(selfOpen.status).toBe(403);
      expect(await selfOpen.json()).toMatchObject({ code: 'self_control_denied' });

      // 4) Authorized phone opens session -> 201 and shares occupancy with legacy WS & other Swarm peers
      const openOk = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/desktop/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        phoneIdentity,
      );
      expect(openOk.status).toBe(201);
      const created = (await openOk.json()) as { sessionId: string; clipboardAllowed: boolean; framing: string };
      expect(typeof created.sessionId).toBe('string');
      expect(created.clipboardAllowed).toBe(false);
      expect(created.framing).toBe(DESKTOP_FRAMING);
      expect(remoteDesktop.hasActiveSession()).toBe(true);

      // Second Swarm peer gets 409 occupied
      const secondPeer = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/desktop/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        laptopIdentity,
      );
      expect(secondPeer.status).toBe(409);
      expect(await secondPeer.json()).toMatchObject({ code: 'occupied' });

      // Non-owning peer cannot touch phone's sessionId
      const hijack = await invoke(
        DESKTOP_SERVICE,
        new Request(`http://swarm.local/api/yuri/desktop/sessions/${encodeURIComponent(created.sessionId)}/input`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ seq: 1, message: { type: 'ping' } }),
        }),
        laptopIdentity,
      );
      expect(hijack.status).toBe(403);

      // Legacy WS on same RemoteDesktopService also sees occupied
      const ws = makeMockWs();
      router.matchWs(REMOTE_DESKTOP_WS_PATH)!.handler.open?.(
        ws.ws,
        makeWsCtx({ authenticated: true, method: 'pairing', clientId: 'legacy-1' }),
      );
      expect(JSON.parse(String(ws.sent[0]))).toEqual({ type: 'error', code: 'occupied' });

      // 5) desktop.close() unpublishes 'desktop' and closes the active native session
      await desktop.close();
      expect(published.has(DESKTOP_SERVICE)).toBe(false);
      expect(remoteDesktop.hasActiveSession()).toBe(false);
      expect(sessionClose).toHaveBeenCalledTimes(1);
      void startOpts;
    } finally {
      await desktop.close();
      policies.close();
      remoteDesktop.stopAll();
    }
  });

  it('prevents key replay via monotonic seq, enforces separate clipboard auth + mid-session revocation, and isolates local UI routes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-desktop-s17-'));
    tempDirs.push(root);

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
        opts.send({ type: 'ready', width: 1920, height: 1080, virtualDisplay: true, clipboardChunks: true });
        return {
          handle: (msg: unknown) => {
            handled.push(msg);
          },
          close: sessionClose,
        };
      }),
    };

    const remoteDesktop = createRemoteDesktopService({ config: { remoteDesktopAdapter: adapter } });
    const { network, invoke } = createInMemoryNetwork(hostIdentity);
    const policies = await openDevicePolicies(root, network);
    policies.update({ deviceId: phoneIdentity.deviceId, access: 'off', allowedServices: ['desktop'], expectedRevision: 0 });
    const desktop = createDesktop(policies.network, remoteDesktop, { reattachGraceMs: 2_000 });

    try {
      // Remote peer cannot call local owner permissions route via Tandem 'desktop' service
      const remotePermAttempt = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/swarm/desktop/permissions', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceId: phoneIdentity.deviceId, clipboard: true }),
        }),
        phoneIdentity,
      );
      expect(remotePermAttempt.status).toBe(404);
      expect(desktop.getClipboardPermission(phoneIdentity.deviceId)).toBe(false);

      // Local owner grants clipboard via desktop.handle
      const grantRes = await desktop.handle(
        new Request('http://local/api/yuri/swarm/desktop/permissions', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceId: phoneIdentity.deviceId, clipboard: true }),
        }),
        { principal: hostIdentity, signal: new AbortController().signal },
      );
      expect(grantRes.status).toBe(200);
      expect(desktop.getClipboardPermission(phoneIdentity.deviceId)).toBe(true);

      // Open session requesting clipboard
      const openRes = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/desktop/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clipboard: true }),
        }),
        phoneIdentity,
      );
      expect(openRes.status).toBe(201);
      const { sessionId, clipboardAllowed } = (await openRes.json()) as { sessionId: string; clipboardAllowed: boolean };
      expect(clipboardAllowed).toBe(true);

      // Send ordered input batch, then replay seq 1 & 2 with a new seq 3
      const input1 = await invoke(
        DESKTOP_SERVICE,
        new Request(`http://swarm.local/api/yuri/desktop/sessions/${sessionId}/input`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            inputs: [
              { seq: 1, message: { type: 'keyEvent', action: 'down', code: 'KeyA' } },
              { seq: 2, message: { type: 'keyEvent', action: 'up', code: 'KeyA' } },
            ],
          }),
        }),
        phoneIdentity,
      );
      expect(input1.status).toBe(200);
      expect(await input1.json()).toMatchObject({ ok: true, applied: 2, duplicates: 0, lastSeq: 2 });

      const replay = await invoke(
        DESKTOP_SERVICE,
        new Request(`http://swarm.local/api/yuri/desktop/sessions/${sessionId}/input`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            inputs: [
              { seq: 1, message: { type: 'keyEvent', action: 'down', code: 'KeyA' } },
              { seq: 2, message: { type: 'keyEvent', action: 'up', code: 'KeyA' } },
              { seq: 3, message: { type: 'clipboard', action: 'set', text: 'copied-text' } },
            ],
          }),
        }),
        phoneIdentity,
      );
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ ok: true, applied: 1, duplicates: 2, lastSeq: 3 });

      await new Promise((r) => setTimeout(r, 15));
      expect(handled).toEqual([
        { type: 'keyEvent', action: 'down', code: 'KeyA' },
        { type: 'keyEvent', action: 'up', code: 'KeyA' },
        { type: 'clipboard', action: 'set', text: 'copied-text' },
      ]);

      // Mid-session clipboard revocation blocks clipboard immediately without killing desktop session
      desktop.setClipboardPermission(phoneIdentity.deviceId, false);
      const deniedClip = await invoke(
        DESKTOP_SERVICE,
        new Request(`http://swarm.local/api/yuri/desktop/sessions/${sessionId}/input`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ seq: 4, message: { type: 'clipboard', action: 'get' } }),
        }),
        phoneIdentity,
      );
      expect(deniedClip.status).toBe(403);
      expect(await deniedClip.json()).toMatchObject({ code: 'clipboard_denied' });
      expect(remoteDesktop.hasActiveSession()).toBe(true);
      expect(startOpts!.send({ type: 'clipboard', text: 'must-not-leak' })).toBe(false);

      // Explicit DELETE immediately closes session (disconnect lock)
      const del = await invoke(
        DESKTOP_SERVICE,
        new Request(`http://swarm.local/api/yuri/desktop/sessions/${sessionId}`, { method: 'DELETE' }),
        phoneIdentity,
      );
      expect(del.status).toBe(200);
      expect(sessionClose).toHaveBeenCalledTimes(1);
      expect(remoteDesktop.hasActiveSession()).toBe(false);
    } finally {
      await desktop.close();
      policies.close();
      remoteDesktop.stopAll();
    }
  });

  it('supports split & full-duplex desktop client, path-switch resume with anti-sticky release + keyframe recovery, congestion control, and instant revocation', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-desktop-client-'));
    tempDirs.push(root);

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
        opts.send({ type: 'ready', width: 1440, height: 900, virtualDisplay: true, clipboardChunks: true });
        return {
          handle: (msg: unknown) => {
            handled.push(msg);
          },
          close: sessionClose,
        };
      }),
    };

    const remoteDesktop = createRemoteDesktopService({ config: { remoteDesktopAdapter: adapter } });
    const { network: hostNet, invoke } = createInMemoryNetwork(hostIdentity);
    const policies = await openDevicePolicies(root, hostNet);
    policies.update({ deviceId: phoneIdentity.deviceId, access: 'off', allowedServices: ['desktop'], expectedRevision: 0 });
    const desktop = createDesktop(policies.network, remoteDesktop, { reattachGraceMs: 120 });

    // Viewer network pointing at host's published 'desktop' handler as phoneIdentity
    const hostOffer: Offer = {
      id: 'offer-host-desktop',
      service: DESKTOP_SERVICE,
      instanceId: hostIdentity.instanceId,
      deviceId: hostIdentity.deviceId,
      revision: 'rev-1',
      expiresAt: Date.now() + 60_000,
      metadata: { protocol: 2, virtualDisplay: true },
    };
    const viewerNetwork: Network = {
      self: phoneIdentity,
      list: (service) => (service === DESKTOP_SERVICE ? [hostOffer] : []),
      publish: () => () => {},
      request: (eligible, request) => {
        expect(eligible).toEqual([hostOffer]);
        return invoke(DESKTOP_SERVICE, request, phoneIdentity, request.signal);
      },
    };

    try {
      // 1) Connect in split mode (stream + input)
      const signals: Record<string, unknown>[] = [];
      const frames: Uint8Array[] = [];
      const client = await createDesktopClient(viewerNetwork, hostOffer, {
        mode: 'split',
        hello: {
          type: 'hello',
          protocolVersion: 2,
          codecs: ['h264', 'jpeg'],
          viewport: { width: 1440, height: 900, scale: 2 },
          deviceKind: 'phone',
          clientPlatform: 'ios',
          virtualDisplay: true,
        },
        onSignal: (s) => signals.push(s),
        onFrame: (f) => frames.push(f),
      });

      // Wait for initial buffered `ready` signal to arrive over stream
      await new Promise((r) => setTimeout(r, 25));
      expect(signals[0]).toMatchObject({ type: 'ready', virtualDisplay: true, clipboardChunks: false });

      // Hold ShiftLeft down, then simulate path switch by resuming stream
      await client.sendInput({ type: 'keyEvent', action: 'down', code: 'ShiftLeft', modifiers: 1 });
      await new Promise((r) => setTimeout(r, 15));
      expect(handled).toContainEqual({ type: 'keyEvent', action: 'down', code: 'ShiftLeft', modifiers: 1 });

      // Simulate transient stream drop + path switch resume within grace window
      await client.resume();
      await new Promise((r) => setTimeout(r, 25));

      // Virtual display session was NEVER restarted; held key released and fresh keyframe requested!
      expect(adapter.start).toHaveBeenCalledTimes(1);
      expect(sessionClose).toHaveBeenCalledTimes(0);
      expect(handled).toContainEqual({ type: 'release' });
      expect(handled[handled.length - 1]).toEqual({ type: 'keyframe' });

      // Emit a fresh H.264 YR keyframe and verify client receives exact binary bytes
      const yrKeyframe = new Uint8Array(64);
      yrKeyframe[0] = 0x59;
      yrKeyframe[1] = 0x52;
      yrKeyframe[2] = 0x01;
      yrKeyframe[3] = 0x01;
      yrKeyframe[4] = 0x05; // keyframe | virtualDisplay
      expect(startOpts!.send(yrKeyframe)).toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(frames.length).toBeGreaterThanOrEqual(1);
      expect(frames[0]!.byteLength).toBe(64);
      expect(frames[0]![0]).toBe(0x59);

      // 2) Revoking 'desktop' permission in openDevicePolicies IMMEDIATELY terminates session (0ms, no grace wait!)
      await client.sendInput({ type: 'keyEvent', action: 'down', code: 'KeyZ' });
      await new Promise((r) => setTimeout(r, 15));
      const releasesBefore = handled.filter((m) => (m as { type?: string }).type === 'release').length;

      policies.update({ deviceId: phoneIdentity.deviceId, access: 'off', allowedServices: [], expectedRevision: 1 });
      expect(remoteDesktop.hasActiveSession()).toBe(false);
      expect(sessionClose).toHaveBeenCalledTimes(1);
      expect(handled.filter((m) => (m as { type?: string }).type === 'release').length).toBe(releasesBefore + 1);
      await client.close();

      // 3) Re-grant and test full-duplex channel + grace-window expiry disconnect lock!
      policies.update({ deviceId: phoneIdentity.deviceId, access: 'off', allowedServices: ['desktop'], expectedRevision: 2 });
      const duplexSignals: Record<string, unknown>[] = [];
      const duplexFrames: Uint8Array[] = [];
      const duplexClient = await createDesktopClient(viewerNetwork, hostOffer, {
        mode: 'channel',
        onSignal: (s) => duplexSignals.push(s),
        onFrame: (f) => duplexFrames.push(f),
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(duplexSignals[0]).toMatchObject({ type: 'ready', virtualDisplay: true });

      await duplexClient.sendInput({ type: 'pointer', action: 'click', x: 0.5, y: 0.5 });
      await new Promise((r) => setTimeout(r, 25));
      expect(handled).toContainEqual({ type: 'pointer', action: 'click', x: 0.5, y: 0.5 });

      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      expect(startOpts!.send(jpeg)).toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(duplexFrames).toHaveLength(1);
      expect(Array.from(duplexFrames[0]!)).toEqual([0xff, 0xd8, 0xff, 0xd9]);

      // Drop stream WITHOUT calling DELETE and wait past reattachGraceMs (120ms) -> auto teardown (lock screen)
      duplexClient.disconnectStream();
      await new Promise((r) => setTimeout(r, 220));
      expect(remoteDesktop.hasActiveSession()).toBe(false);
      expect(sessionClose).toHaveBeenCalledTimes(2);
      await duplexClient.close();
    } finally {
      await desktop.close();
      policies.close();
      remoteDesktop.stopAll();
    }
  });

  it('sheds dependent YR delta frames under >256 KiB stream backpressure and recovers via keyframe after drain', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-desktop-congestion-'));
    tempDirs.push(root);

    let startOpts: RemoteDesktopStartOptions | null = null;
    const handled: unknown[] = [];
    const adapter: RemoteDesktopAdapter = {
      supported: true,
      enabled: true,
      platform: 'macos',
      protocolVersion: 2,
      codecs: ['h264'],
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

    const remoteDesktop = createRemoteDesktopService({ config: { remoteDesktopAdapter: adapter } });
    const { network, invoke } = createInMemoryNetwork(hostIdentity);
    const policies = await openDevicePolicies(root, network);
    policies.update({ deviceId: phoneIdentity.deviceId, access: 'off', allowedServices: ['desktop'], expectedRevision: 0 });
    const desktop = createDesktop(policies.network, remoteDesktop, { reattachGraceMs: 500 });

    try {
      const openRes = await invoke(
        DESKTOP_SERVICE,
        new Request('http://swarm.local/api/yuri/desktop/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        phoneIdentity,
      );
      const { sessionId } = (await openRes.json()) as { sessionId: string };

      const streamRes = await invoke(
        DESKTOP_SERVICE,
        new Request(`http://swarm.local/api/yuri/desktop/sessions/${sessionId}/stream`, { method: 'GET' }),
        phoneIdentity,
      );
      expect(streamRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 10));

      // Do NOT read from streamRes.body yet -> simulate consumer/network congestion > 256 KiB
      const makeYr = (size: number, keyframe: boolean) => {
        const buf = new Uint8Array(size);
        buf[0] = 0x59; // 'Y'
        buf[1] = 0x52; // 'R'
        buf[2] = 0x01; // v1
        buf[3] = 0x01; // h264
        buf[4] = keyframe ? 0x05 : 0x04;
        return buf;
      };

      const bigKey = makeYr(80 * 1024, true);
      const delta = makeYr(64 * 1024, false);
      // Fill the stream highWaterMark (4 chunks) + pending backlog past 256 KiB
      for (let i = 0; i < 10; i += 1) {
        startOpts!.send(i === 0 ? bigKey : delta);
      }
      // Once backlog exceeds 256 KiB, subsequent dependent delta frames are dropped
      expect(startOpts!.send(delta)).toBe(false);

      // Now drain the stream -> backlog drops to 0 -> video flow requests congested keyframe
      const reader = streamRes.body!.getReader();
      const drainLoop = (async () => {
        for (let i = 0; i < 12; i += 1) {
          const r = await Promise.race([
            reader.read(),
            new Promise<{ done: true; value: undefined }>((resolve) =>
              setTimeout(() => resolve({ done: true, value: undefined }), 40),
            ),
          ]);
          if (r.done) break;
        }
      })();
      await drainLoop;
      await new Promise((r) => setTimeout(r, 80));

      expect(handled).toContainEqual({ type: 'keyframe', congested: true });
      // Delta stays dropped until a fresh IDR keyframe arrives
      expect(startOpts!.send(delta)).toBe(false);
      expect(startOpts!.send(makeYr(1024, true))).toBe(true);
      expect(startOpts!.send(makeYr(1024, false))).toBe(true);

      await reader.cancel();
    } finally {
      await desktop.close();
      policies.close();
      remoteDesktop.stopAll();
    }
  });

  it('pins target host on resume and tears down fail-closed if host disables remote desktop mid-session', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-desktop-pin-'));
    tempDirs.push(root);

    let enabled = true;
    const sessionClose = vi.fn();
    const adapter: RemoteDesktopAdapter = {
      supported: true,
      get enabled() {
        return enabled;
      },
      platform: 'macos',
      protocolVersion: 2,
      codecs: ['h264'],
      virtualDisplay: true,
      start: vi.fn(async () => ({
        handle: vi.fn(),
        close: sessionClose,
      })),
    };

    const remoteDesktop = createRemoteDesktopService({ config: { remoteDesktopAdapter: adapter } });
    const { network: hostNet, invoke } = createInMemoryNetwork(hostIdentity);
    const policies = await openDevicePolicies(root, hostNet);
    policies.update({ deviceId: phoneIdentity.deviceId, access: 'off', allowedServices: ['desktop'], expectedRevision: 0 });
    const desktop = createDesktop(policies.network, remoteDesktop, { reattachGraceMs: 500 });

    const hostOffer: Offer = {
      id: 'offer-host',
      service: DESKTOP_SERVICE,
      instanceId: hostIdentity.instanceId,
      deviceId: hostIdentity.deviceId,
      revision: 'rev-1',
      expiresAt: Date.now() + 60_000,
      metadata: { protocol: 2 },
    };
    const otherHostOffer: Offer = {
      ...hostOffer,
      id: 'offer-other-host',
      deviceId: 'other-mac',
      instanceId: 'inst-other-mac',
    };
    const viewerNetwork: Network = {
      self: phoneIdentity,
      list: () => [hostOffer, otherHostOffer],
      publish: () => () => {},
      request: (_eligible, request) => invoke(DESKTOP_SERVICE, request, phoneIdentity, request.signal),
    };

    try {
      const client = await createDesktopClient(viewerNetwork, hostOffer, { mode: 'split' });
      // Cannot resume onto a different device/instance (Y3 pinned target)
      await expect(client.resume(otherHostOffer)).rejects.toMatchObject({ code: 'target_mismatch', status: 409 });

      // Host disables remote desktop -> next input fails closed with 403 disabled and tears down session
      enabled = false;
      await expect(client.sendInput({ type: 'ping' })).rejects.toMatchObject({ code: 'disabled', status: 403 });
      expect(remoteDesktop.hasActiveSession()).toBe(false);
      expect(sessionClose).toHaveBeenCalledTimes(1);
      await client.close();
    } finally {
      await desktop.close();
      policies.close();
      remoteDesktop.stopAll();
    }
  });
});
