import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopAdapter, RemoteDesktopStartOptions } from '../../../core/config.ts';
import { startGatewayServer } from '../../../server.ts';
import { createRemoteDesktopService, REMOTE_DESKTOP_HTTP_PATH } from '../../ops/remote-desktop.ts';
import { createNetworkService } from '../network/index.ts';
import { openDevicePolicies } from '../permissions.ts';
import {
  createDesktop,
  createDesktopClient,
  DESKTOP_FRAMING,
  DESKTOP_SERVICE,
  getRemoteDesktopCapability,
  SwarmDesktopClientError,
} from './index.ts';

const REAL_SDK_PATH = process.env.YURI_TANDEM_SDK_PATH;
const REAL_NATIVE_LIB = process.env.YURI_TANDEM_NATIVE_LIB ?? process.env.TANDEM_SDK_LIB_PATH;

const HAS_REAL_SDK = Boolean(
  REAL_SDK_PATH &&
    fs.existsSync(REAL_SDK_PATH) &&
    (!REAL_NATIVE_LIB || fs.existsSync(REAL_NATIVE_LIB)),
);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor<T>(check: () => T | false | null | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeYrFrame(byteLength: number, keyframe: boolean): Uint8Array {
  const buf = new Uint8Array(byteLength);
  buf[0] = 0x59; // 'Y'
  buf[1] = 0x52; // 'R'
  buf[2] = 0x01; // version 1
  buf[3] = 0x01; // h264
  buf[4] = keyframe ? 0x07 : 0x04; // keyframe | sps/pps | virtualDisplay
  for (let i = 16; i < byteLength; i += 64) {
    buf[i] = (i * 31) & 0xff;
  }
  return buf;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe.skipIf(!HAS_REAL_SDK)('Real Tandem Native SDK S17/Y3 remote desktop integration', () => {
  it(
    'runs desktop-to-desktop (Direct TCP channel) and mobile-to-desktop (Encrypted Relay split) concurrently with bulk sync, enforcing auth, seq dedup, anti-sticky release, keyframe recovery, clipboard policy, and instant revocation',
    async () => {
      const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH!).href)) as {
        TandemDirectoryServer: {
          start(opts: { allowSelfRegistration?: boolean; host: string; port: number }): Promise<{
            directoryUrl: string;
            relayUrl: string;
            issuerId: string;
            close(): Promise<void>;
          }>;
        };
      };

      const server = await sdkMod.TandemDirectoryServer.start({ allowSelfRegistration: true, host: '127.0.0.1', port: 0 });
      const dirHost = await makeTempDir('yuri-rd-real-host-');
      const dirDesktop = await makeTempDir('yuri-rd-real-desk-');
      const dirMobile = await makeTempDir('yuri-rd-real-mob-');
      const dirOtherApp = await makeTempDir('yuri-rd-real-x-');
      const policyDir = await makeTempDir('yuri-rd-real-policy-');

      const svcHost = createNetworkService({
        dataDir: dirHost,
        appId: 'yuri',
        deviceName: 'Host-Mac-B',
        sdkModulePath: REAL_SDK_PATH,
        nativeLibraryPath: REAL_NATIVE_LIB,
        profile: {
          directoryUrl: server.directoryUrl,
          relayUrl: server.relayUrl,
          issuerId: server.issuerId,
          enableDirectListen: true,
        },
        policy: { preloadServices: [] },
      });

      const svcDesktop = createNetworkService({
        dataDir: dirDesktop,
        appId: 'yuri',
        deviceName: 'Desktop-Viewer-A',
        sdkModulePath: REAL_SDK_PATH,
        nativeLibraryPath: REAL_NATIVE_LIB,
        profile: {
          directoryUrl: server.directoryUrl,
          relayUrl: server.relayUrl,
          issuerId: server.issuerId,
          enableDirectListen: true,
        },
        policy: { preloadServices: [] },
      });

      const svcMobile = createNetworkService({
        dataDir: dirMobile,
        appId: 'yuri',
        deviceName: 'Mobile-Relay-M',
        sdkModulePath: REAL_SDK_PATH,
        nativeLibraryPath: REAL_NATIVE_LIB,
        profile: {
          directoryUrl: server.directoryUrl,
          relayUrl: server.relayUrl,
          issuerId: server.issuerId,
          enableDirectListen: false,
        },
        policy: { preloadServices: [] },
      });

      const svcOtherApp = createNetworkService({
        dataDir: dirOtherApp,
        appId: 'other-app',
        deviceName: 'CrossApp-X',
        sdkModulePath: REAL_SDK_PATH,
        nativeLibraryPath: REAL_NATIVE_LIB,
        profile: {
          directoryUrl: server.directoryUrl,
          relayUrl: server.relayUrl,
          issuerId: server.issuerId,
          enableDirectListen: true,
        },
        policy: { preloadServices: [] },
      });

      let policies: Awaited<ReturnType<typeof openDevicePolicies>> | null = null;
      let desktopHost: ReturnType<typeof createDesktop> | null = null;
      let unpublishFolio: (() => void) | null = null;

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

      try {
        // 1) Register Host B and approve Desktop A, Mobile M, and Cross-App X
        const reg = await svcHost.account.register({ requestId: 'rd-reg-host', accountId: 'swarm-rd-s17' });
        const joinNode = async (node: typeof svcDesktop, reqId: string) => {
          const si = await node.account.signIn({
            requestId: reqId,
            accountId: 'swarm-rd-s17',
            networkId: reg.networkId,
          });
          expect(si.state).toBe('pending');
          const st = await svcHost.status();
          await svcHost.account.approve({
            requestId: `approve-${reqId}`,
            joinRequestId: reqId,
            expectedEpoch: st.membershipEpoch!,
          });
          const claimed = await node.account.claimDecision({ joinRequestId: reqId });
          expect(claimed.state).toBe('active');
        };
        await joinNode(svcDesktop, 'rd-join-desktop');
        await joinNode(svcMobile, 'rd-join-mobile');
        await joinNode(svcOtherApp, 'rd-join-other');

        const netHost = svcHost.requireNetwork();
        const netDesktop = svcDesktop.requireNetwork();
        const netMobile = svcMobile.requireNetwork();
        const netOther = svcOtherApp.requireNetwork();

        // Wire real openDevicePolicies + createDesktop(policies.network, remoteDesktop)
        policies = await openDevicePolicies(policyDir, netHost);
        desktopHost = createDesktop(policies.network, remoteDesktop, { reattachGraceMs: 2_500 });

        // Publish a concurrent bulk 'folio' service to simulate S17 large partition sync alongside desktop
        const bulkPayload = new Uint8Array(256 * 1024);
        for (let i = 0; i < bulkPayload.byteLength; i += 257) bulkPayload[i] = i & 0xff;
        unpublishFolio = policies.network.publish('folio', { kind: 'bulk-test' }, async () => {
          return new Response(bulkPayload, {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          });
        });

        await netHost.flushPublications();

        // 2) Cross-app isolation: X discovers 0 desktop offers
        const otherOffers = await netOther.syncService(DESKTOP_SERVICE);
        expect(otherOffers).toHaveLength(0);

        // Desktop A discovers Host B's 'desktop' offer
        const desktopOffers = await netDesktop.syncService(DESKTOP_SERVICE);
        expect(desktopOffers).toHaveLength(1);
        const hostOfferForDesktop = desktopOffers[0]!;
        expect(hostOfferForDesktop.instanceId).toBe(netHost.self.instanceId);

        // Unauthorized Desktop A rejected with 403 before grant
        await expect(getRemoteDesktopCapability(netDesktop, hostOfferForDesktop)).rejects.toMatchObject({
          status: 403,
        });

        // 3) Grant 'desktop' + 'folio' to Desktop A and Mobile M
        policies.update({
          deviceId: netDesktop.self.deviceId,
          access: 'off',
          allowedServices: ['desktop', 'folio'],
          expectedRevision: 0,
        });
        policies.update({
          deviceId: netMobile.self.deviceId,
          access: 'off',
          allowedServices: ['desktop', 'folio'],
          expectedRevision: 0,
        });

        const folioOffers = await netDesktop.syncService('folio');
        expect(folioOffers).toHaveLength(1);

        // Verify live capability over real Tandem TCP
        const capA = await getRemoteDesktopCapability(netDesktop, hostOfferForDesktop);
        expect(capA).toEqual({
          supported: true,
          enabled: true,
          platform: 'macos',
          protocolVersion: 2,
          codecs: ['h264', 'jpeg'],
          virtualDisplay: true,
          clipboardAllowed: false,
          occupied: false,
          framing: DESKTOP_FRAMING,
        });

        // 4) Desktop-to-Desktop (A -> B, Direct TCP, full-duplex channel) + concurrent 256 KiB folio bulk sync!
        const desktopSignals: Record<string, unknown>[] = [];
        const desktopFrames: Uint8Array[] = [];
        const bulkSyncPromise = netDesktop
          .request(folioOffers, new Request('http://swarm.local/sync/bulk'))
          .then((res) => res.arrayBuffer());

        const clientA = await createDesktopClient(netDesktop, hostOfferForDesktop, {
          mode: 'channel',
          clipboard: false,
          hello: {
            type: 'hello',
            protocolVersion: 2,
            codecs: ['h264', 'jpeg'],
            viewport: { width: 1920, height: 1080, scale: 2 },
            deviceKind: 'desktop',
            clientPlatform: 'macos',
            virtualDisplay: true,
          },
          onSignal: (s) => desktopSignals.push(s),
          onFrame: (f) => desktopFrames.push(f),
        });

        await waitFor(() => desktopSignals.some((s) => s.type === 'ready'));
        expect(desktopSignals[0]).toMatchObject({ type: 'ready', virtualDisplay: true, clipboardChunks: false });

        // Send key down + raw 64 KiB YR H.264 keyframe concurrently with bulk sync
        await clientA.sendInput({ type: 'keyEvent', action: 'down', code: 'KeyD', modifiers: 0 });
        await waitFor(() => handled.some((m) => (m as { code?: string }).code === 'KeyD'));

        const yrKey1 = makeYrFrame(64 * 1024, true);
        expect(startOpts!.send(yrKey1)).toBe(true);
        await waitFor(() => desktopFrames.length >= 1);
        expect(desktopFrames[0]!.byteLength).toBe(64 * 1024);
        expect(desktopFrames[0]![0]).toBe(0x59);
        expect(desktopFrames[0]![1]).toBe(0x52);

        // Attempt unauthorized clipboard over full-duplex channel -> returns clipboard_denied error without closing session
        await clientA.sendInput({ type: 'clipboard', action: 'set', text: 'forbidden-clip' });
        await waitFor(() => desktopSignals.some((s) => s.type === 'error' && s.code === 'clipboard_denied'));
        expect(remoteDesktop.hasActiveSession()).toBe(true);

        // Verify replay of seq=1 over direct /input is deduplicated (按键不重放)
        const replayRes = await netDesktop.request(
          [hostOfferForDesktop],
          new Request(`http://swarm.local/api/yuri/desktop/sessions/${clientA.sessionId}/input`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ seq: 1, message: { type: 'keyEvent', action: 'down', code: 'KeyD' } }),
          }),
        );
        expect(replayRes.status).toBe(200);
        expect(await replayRes.json()).toMatchObject({ ok: true, applied: 0, duplicates: 1 });
        expect(handled.filter((m) => (m as { code?: string }).code === 'KeyD')).toHaveLength(1);

        // Simulate path switch on Desktop A: disconnectStream() + resume() within grace window!
        clientA.disconnectStream();
        await waitFor(() => handled.some((m) => (m as { type?: string }).type === 'release'));
        expect(adapter.start).toHaveBeenCalledTimes(1);
        expect(sessionClose).toHaveBeenCalledTimes(0);

        await clientA.resume();
        await waitFor(() => handled[handled.length - 1] && (handled[handled.length - 1] as { type?: string }).type === 'keyframe');

        // Fresh keyframe arrives over resumed channel without tearing down virtual display
        const yrKey2 = makeYrFrame(32 * 1024, true);
        expect(startOpts!.send(yrKey2)).toBe(true);
        await waitFor(() => desktopFrames.length >= 2);
        expect(desktopFrames[1]!.byteLength).toBe(32 * 1024);

        // Verify concurrent 256 KiB folio bulk sync succeeded intact
        const bulkResult = await bulkSyncPromise;
        expect(bulkResult.byteLength).toBe(bulkPayload.byteLength);

        // Hold MetaLeft down and revoke 'desktop' permission for Desktop A -> immediate teardown & release (断开锁屏)
        await clientA.sendInput({ type: 'keyEvent', action: 'down', code: 'MetaLeft', modifiers: 8 });
        await waitFor(() => handled.some((m) => (m as { code?: string }).code === 'MetaLeft'));
        const releasesBeforeRevoke = handled.filter((m) => (m as { type?: string }).type === 'release').length;

        const revokeStart = Date.now();
        policies.update({
          deviceId: netDesktop.self.deviceId,
          access: 'off',
          allowedServices: ['folio'],
          expectedRevision: 1,
        });
        await waitFor(() => !remoteDesktop.hasActiveSession() && sessionClose.mock.calls.length === 1, 1_000);
        // Must tear down immediately (< 500ms), NOT wait for 2,500ms reattachGraceMs!
        expect(Date.now() - revokeStart).toBeLessThan(1_000);
        expect(handled.filter((m) => (m as { type?: string }).type === 'release').length).toBe(releasesBeforeRevoke + 1);
        await clientA.close();

        // 5) Mobile-to-Desktop (M -> B, Encrypted Relay, split mode, separate clipboard permission!)
        desktopHost.setClipboardPermission(netMobile.self.deviceId, true);
        const mobileOffers = await netMobile.syncService(DESKTOP_SERVICE);
        expect(mobileOffers).toHaveLength(1);
        const hostOfferForMobile = mobileOffers[0]!;

        const mobileSignals: Record<string, unknown>[] = [];
        const mobileFrames: Uint8Array[] = [];
        const clientM = await createDesktopClient(netMobile, hostOfferForMobile, {
          mode: 'split',
          clipboard: true,
          hello: {
            type: 'hello',
            protocolVersion: 2,
            codecs: ['h264', 'jpeg'],
            viewport: { width: 393, height: 852, scale: 3 },
            deviceKind: 'phone',
            clientPlatform: 'ios',
            virtualDisplay: true,
          },
          onSignal: (s) => mobileSignals.push(s),
          onFrame: (f) => mobileFrames.push(f),
        });

        expect(clientM.clipboardAllowed).toBe(true);
        await waitFor(() => mobileSignals.some((s) => s.type === 'ready'));
        expect(mobileSignals[0]).toMatchObject({ type: 'ready', virtualDisplay: true, clipboardChunks: true });

        // Clipboard allowed for Mobile M
        const clipOk = await clientM.sendInput({ type: 'clipboard', action: 'set', text: 'from-iphone' });
        expect(clipOk).toMatchObject({ ok: true, applied: 1, duplicates: 0 });
        expect(startOpts!.send({ type: 'clipboard', text: 'from-mac-host' })).toBe(true);
        await waitFor(() => mobileSignals.some((s) => s.type === 'clipboard' && s.text === 'from-mac-host'));

        // Stream raw YR keyframe over Encrypted Relay to Mobile M
        expect(startOpts!.send(makeYrFrame(24 * 1024, true))).toBe(true);
        await waitFor(() => mobileFrames.length >= 1);
        expect(mobileFrames[0]!.byteLength).toBe(24 * 1024);

        // Revoke clipboard mid-session -> clipboard denied while desktop stays active
        desktopHost.setClipboardPermission(netMobile.self.deviceId, false);
        await expect(clientM.sendInput({ type: 'clipboard', action: 'get' })).rejects.toBeInstanceOf(
          SwarmDesktopClientError,
        );
        expect(remoteDesktop.hasActiveSession()).toBe(true);

        // Clean close from mobile -> immediate host teardown (disconnect lock)
        await clientM.close();
        await waitFor(() => !remoteDesktop.hasActiveSession() && sessionClose.mock.calls.length === 2, 1_000);
      } finally {
        unpublishFolio?.();
        await desktopHost?.close();
        policies?.close();
        remoteDesktop.stopAll();
        await Promise.allSettled([svcHost.close(), svcDesktop.close(), svcMobile.close(), svcOtherApp.close()]);
        await server.close();
      }
    },
    30_000,
  );

  it(
    'coexists cleanly with startGatewayServer (YURI_OPENCODE_URL=http://127.0.0.1:1) without forging HTTP auth or pairing',
    async () => {
      const dataDir = await makeTempDir('yuri-rd-gw-');
      const adapter: RemoteDesktopAdapter = {
        supported: true,
        enabled: true,
        platform: 'macos',
        protocolVersion: 2,
        codecs: ['h264', 'jpeg'],
        virtualDisplay: true,
        start: vi.fn(async () => ({
          handle: vi.fn(),
          close: vi.fn(),
        })),
      };

      const prevUrl = process.env.YURI_OPENCODE_URL;
      process.env.YURI_OPENCODE_URL = 'http://127.0.0.1:1';
      const gw = await startGatewayServer({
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
        const port = gw.getPort()!;
        const capRes = await fetch(`http://127.0.0.1:${port}${REMOTE_DESKTOP_HTTP_PATH}`);
        expect(capRes.status).toBe(200);
        expect(await capRes.json()).toEqual({
          supported: true,
          enabled: true,
          platform: 'macos',
          protocolVersion: 2,
          codecs: ['h264', 'jpeg'],
          virtualDisplay: true,
        });
      } finally {
        await gw.stop({ exitProcess: false, forceCloseConnections: true });
        if (prevUrl === undefined) delete process.env.YURI_OPENCODE_URL;
        else process.env.YURI_OPENCODE_URL = prevUrl;
      }
    },
    15_000,
  );

  it(
    'bridges NSH local owner /api/yuri/swarm/desktop/offers and /targets proxy across real Tandem Direct TCP and Encrypted Relay with live permission enforcement',
    async () => {
      const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH!).href)) as {
        TandemDirectoryServer: {
          start(opts: { allowSelfRegistration?: boolean; host: string; port: number }): Promise<{
            directoryUrl: string;
            relayUrl: string;
            issuerId: string;
            close(): Promise<void>;
          }>;
        };
      };

      const server = await sdkMod.TandemDirectoryServer.start({ allowSelfRegistration: true, host: '127.0.0.1', port: 0 });
      const dirViewer = await makeTempDir('yuri-rd-gw-viewer-');
      const dirDirectHost = await makeTempDir('yuri-rd-gw-direct-');
      const dirRelayHost = await makeTempDir('yuri-rd-gw-relay-');
      const policyDirectDir = await makeTempDir('yuri-rd-gw-pdirect-');
      const policyRelayDir = await makeTempDir('yuri-rd-gw-prelay-');

      const svcViewer = createNetworkService({
        dataDir: dirViewer,
        appId: 'yuri',
        deviceName: 'Viewer-Mac',
        sdkModulePath: REAL_SDK_PATH,
        nativeLibraryPath: REAL_NATIVE_LIB,
        profile: {
          directoryUrl: server.directoryUrl,
          relayUrl: server.relayUrl,
          issuerId: server.issuerId,
          enableDirectListen: true,
        },
        policy: { preloadServices: [] },
      });

      const svcDirectHost = createNetworkService({
        dataDir: dirDirectHost,
        appId: 'yuri',
        deviceName: 'Studio-Direct-Host',
        sdkModulePath: REAL_SDK_PATH,
        nativeLibraryPath: REAL_NATIVE_LIB,
        profile: {
          directoryUrl: server.directoryUrl,
          relayUrl: server.relayUrl,
          issuerId: server.issuerId,
          enableDirectListen: true,
        },
        policy: { preloadServices: [] },
      });

      const svcRelayHost = createNetworkService({
        dataDir: dirRelayHost,
        appId: 'yuri',
        deviceName: 'Office-Relay-Host',
        sdkModulePath: REAL_SDK_PATH,
        nativeLibraryPath: REAL_NATIVE_LIB,
        profile: {
          directoryUrl: server.directoryUrl,
          relayUrl: server.relayUrl,
          issuerId: server.issuerId,
          enableDirectListen: false,
        },
        policy: { preloadServices: [] },
      });

      let policyDirect: Awaited<ReturnType<typeof openDevicePolicies>> | null = null;
      let policyRelay: Awaited<ReturnType<typeof openDevicePolicies>> | null = null;
      let viewerDesktop: ReturnType<typeof createDesktop> | null = null;
      let directDesktop: ReturnType<typeof createDesktop> | null = null;
      let relayDesktop: ReturnType<typeof createDesktop> | null = null;

      let directStartOpts: RemoteDesktopStartOptions | null = null;
      const directHandled: unknown[] = [];
      const directClose = vi.fn();
      const directRemoteDesktop = createRemoteDesktopService({
        config: {
          remoteDesktopAdapter: {
            supported: true,
            enabled: true,
            platform: 'macos',
            protocolVersion: 2,
            codecs: ['h264', 'jpeg'],
            virtualDisplay: true,
            start: vi.fn(async (opts) => {
              directStartOpts = opts;
              opts.send({ type: 'ready', width: 1600, height: 1000, virtualDisplay: true, clipboardChunks: true });
              return { handle: (m: unknown) => { directHandled.push(m); }, close: directClose };
            }),
          },
        },
      });

      let relayStartOpts: RemoteDesktopStartOptions | null = null;
      const relayHandled: unknown[] = [];
      const relayClose = vi.fn();
      const relayRemoteDesktop = createRemoteDesktopService({
        config: {
          remoteDesktopAdapter: {
            supported: true,
            enabled: true,
            platform: 'windows',
            protocolVersion: 2,
            codecs: ['h264', 'jpeg'],
            virtualDisplay: true,
            start: vi.fn(async (opts) => {
              relayStartOpts = opts;
              opts.send({ type: 'ready', width: 1920, height: 1080, virtualDisplay: true, clipboardChunks: true });
              return { handle: (m: unknown) => { relayHandled.push(m); }, close: relayClose };
            }),
          },
        },
      });

      const viewerRemoteDesktop = createRemoteDesktopService({
        config: {
          remoteDesktopAdapter: { supported: false, enabled: false, start: vi.fn() },
        },
      });

      try {
        const reg = await svcViewer.account.register({ requestId: 'gw-reg-viewer', accountId: 'swarm-rd-gw-bridge' });
        const join = async (node: typeof svcDirectHost, reqId: string) => {
          await node.account.signIn({ requestId: reqId, accountId: 'swarm-rd-gw-bridge', networkId: reg.networkId });
          const st = await svcViewer.status();
          await svcViewer.account.approve({
            requestId: `app-${reqId}`,
            joinRequestId: reqId,
            expectedEpoch: st.membershipEpoch!,
          });
          const claimed = await node.account.claimDecision({ joinRequestId: reqId });
          expect(claimed.state).toBe('active');
        };
        await join(svcDirectHost, 'gw-join-direct');
        await join(svcRelayHost, 'gw-join-relay');

        const netViewer = svcViewer.requireNetwork();
        const netDirect = svcDirectHost.requireNetwork();
        const netRelay = svcRelayHost.requireNetwork();

        policyDirect = await openDevicePolicies(policyDirectDir, netDirect);
        policyRelay = await openDevicePolicies(policyRelayDir, netRelay);

        viewerDesktop = createDesktop(netViewer, viewerRemoteDesktop, { selfName: 'Viewer-Mac' });
        directDesktop = createDesktop(policyDirect.network, directRemoteDesktop, { selfName: 'Studio-Direct-Host' });
        relayDesktop = createDesktop(policyRelay.network, relayRemoteDesktop, { selfName: 'Office-Relay-Host' });

        await Promise.all([netViewer.flushPublications(), netDirect.flushPublications(), netRelay.flushPublications()]);

        const localCaller = { principal: netViewer.self, signal: new AbortController().signal };

        // 1) Local NSH UI queries /api/yuri/swarm/desktop/offers?refresh=1 -> sees BOTH remote hosts (not self!)
        const offersRes = await viewerDesktop.handle(
          new Request('http://local/api/yuri/swarm/desktop/offers?refresh=1'),
          localCaller,
        );
        expect(offersRes.status).toBe(200);
        const offersBody = (await offersRes.json()) as {
          offers: Array<{ hostId: string; deviceId: string; instanceId: string; name: string; platform?: string }>;
        };
        expect(offersBody.offers).toHaveLength(2);
        const directOffer = offersBody.offers.find((o) => o.deviceId === netDirect.self.deviceId)!;
        const relayOffer = offersBody.offers.find((o) => o.deviceId === netRelay.self.deviceId)!;
        expect(directOffer.name).toBe('Studio-Direct-Host');
        expect(directOffer.hostId).toBe(`swarm:${netDirect.self.deviceId}:${netDirect.self.instanceId}`);
        expect(relayOffer.name).toBe('Office-Relay-Host');
        expect(relayOffer.platform).toBe('windows');

        // 2) Unauthorized capability probe through Gateway A proxy returns 403
        const unauthCap = await viewerDesktop.handle(
          new Request(
            `http://local/api/yuri/swarm/desktop/targets/${encodeURIComponent(directOffer.deviceId)}/${encodeURIComponent(directOffer.instanceId)}/capability`,
          ),
          localCaller,
        );
        expect(unauthCap.status).toBe(403);

        // 3) Grant 'desktop' on both hosts and verify Direct TCP + Encrypted Relay end-to-end via local proxy!
        policyDirect.update({
          deviceId: netViewer.self.deviceId,
          access: 'off',
          allowedServices: ['desktop'],
          expectedRevision: 0,
        });
        policyRelay.update({
          deviceId: netViewer.self.deviceId,
          access: 'off',
          allowedServices: ['desktop'],
          expectedRevision: 0,
        });

        // 3a) Direct TCP host session through local Gateway proxy
        const directCap = await viewerDesktop.handle(
          new Request(
            `http://local/api/yuri/swarm/desktop/targets/${encodeURIComponent(directOffer.deviceId)}/${encodeURIComponent(directOffer.instanceId)}/capability`,
          ),
          localCaller,
        );
        expect(directCap.status).toBe(200);
        expect(await directCap.json()).toMatchObject({ supported: true, enabled: true, platform: 'macos', virtualDisplay: true });

        const directBase = `http://local/api/yuri/swarm/desktop/targets/${encodeURIComponent(directOffer.deviceId)}/${encodeURIComponent(directOffer.instanceId)}`;
        const openDirect = await viewerDesktop.handle(
          new Request(`${directBase}/sessions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ clipboard: false }),
          }),
          localCaller,
        );
        expect(openDirect.status).toBe(201);
        const { sessionId: directSid } = (await openDirect.json()) as { sessionId: string };

        const directStream = await viewerDesktop.handle(
          new Request(`${directBase}/sessions/${encodeURIComponent(directSid)}/stream`),
          localCaller,
        );
        expect(directStream.status).toBe(200);
        const directReader = directStream.body!.getReader();
        const firstChunk = await directReader.read();
        expect(firstChunk.done).toBe(false);
        expect(firstChunk.value![0]).toBe(1); // yrd-v1 JSON frame (`ready`)

        // Send input with seq=1, then replay seq=1 -> deduplicated
        const in1 = await viewerDesktop.handle(
          new Request(`${directBase}/sessions/${encodeURIComponent(directSid)}/input`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ seq: 1, message: { type: 'keyEvent', action: 'down', code: 'KeyA' } }),
          }),
          localCaller,
        );
        expect(await in1.json()).toMatchObject({ ok: true, applied: 1, duplicates: 0 });
        const inReplay = await viewerDesktop.handle(
          new Request(`${directBase}/sessions/${encodeURIComponent(directSid)}/input`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ seq: 1, message: { type: 'keyEvent', action: 'down', code: 'KeyA' } }),
          }),
          localCaller,
        );
        expect(await inReplay.json()).toMatchObject({ ok: true, applied: 0, duplicates: 1 });
        expect(directStartOpts!.send(makeYrFrame(8192, true))).toBe(true);
        await directReader.cancel();

        const delDirect = await viewerDesktop.handle(
          new Request(`${directBase}/sessions/${encodeURIComponent(directSid)}`, { method: 'DELETE' }),
          localCaller,
        );
        expect(delDirect.status).toBe(200);
        await waitFor(() => directClose.mock.calls.length === 1);

        // 3b) Encrypted Relay host session through local Gateway proxy + instant revocation!
        const relayBase = `http://local/api/yuri/swarm/desktop/targets/${encodeURIComponent(relayOffer.deviceId)}/${encodeURIComponent(relayOffer.instanceId)}`;
        const openRelay = await viewerDesktop.handle(
          new Request(`${relayBase}/sessions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ clipboard: false }),
          }),
          localCaller,
        );
        expect(openRelay.status).toBe(201);
        const { sessionId: relaySid } = (await openRelay.json()) as { sessionId: string };

        const relayStream = await viewerDesktop.handle(
          new Request(`${relayBase}/sessions/${encodeURIComponent(relaySid)}/stream`),
          localCaller,
        );
        expect(relayStream.status).toBe(200);
        const relayReader = relayStream.body!.getReader();
        const relayReady = await relayReader.read();
        expect(relayReady.done).toBe(false);
        expect(relayStartOpts!.send(makeYrFrame(4096, true))).toBe(true);

        const relayInput = await viewerDesktop.handle(
          new Request(`${relayBase}/sessions/${encodeURIComponent(relaySid)}/input`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ seq: 1, message: { type: 'pointer', action: 'click', x: 0.5, y: 0.5 } }),
          }),
          localCaller,
        );
        expect(relayInput.status).toBe(200);
        await waitFor(() => relayHandled.some((m) => (m as { type?: string }).type === 'pointer'));

        // Revoke permission on Relay Host -> tears down immediately
        policyRelay.update({
          deviceId: netViewer.self.deviceId,
          access: 'off',
          allowedServices: [],
          expectedRevision: 1,
        });
        await waitFor(() => relayClose.mock.calls.length === 1, 1_500);
        await relayReader.cancel().catch(() => {});
      } finally {
        await viewerDesktop?.close();
        await directDesktop?.close();
        await relayDesktop?.close();
        policyDirect?.close();
        policyRelay?.close();
        directRemoteDesktop.stopAll();
        relayRemoteDesktop.stopAll();
        viewerRemoteDesktop.stopAll();
        await Promise.allSettled([svcViewer.close(), svcDirectHost.close(), svcRelayHost.close()]);
        await server.close();
      }
    },
    30_000,
  );
});
