#!/usr/bin/env bun
// Real native Android Swarm bridge E2E verification (Y1/Y3/S15/S16/T1-T6/TN09/TN10)
// Compiles TandemCrypto.java + SwarmStreamTransport.java + SwarmNetworkBridge.java with javac --release 17
// and verifies real TandemDirectoryServer login, approval, sealedGrant unsealing, service discovery,
// and encrypted service-v1 (TDL1/TDP2 XChaCha20-Poly1305) Direct TCP + Tandem TCP relay + SSE requests
// against a live Gateway-framed Tandem publisher backed by libtandem_sdk.dylib.
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTandemBridgeSdks } from './tandem-host-test-sdk.mjs';
import { hops, joinRelays, transitDirectory } from './swarm-transit-fixture.mjs';
import { resolveTandemNativeSdk } from './tandem-native-sdk.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { client: hostSdk, peer } = await resolveTandemBridgeSdks();
const androidSdkRoot = await resolveTandemNativeSdk('android');
const nativeLibPath = peer.nativeLibPath;
const temporary = await mkdtemp(path.join(os.tmpdir(), 'yuri-nsh-swarm-android-real-'));

function run(command, args, cwd = root) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`${command} failed (${code})`))));
  });
}

// 0. Static VPN/TUN prohibition check
const forbiddenPatterns = [
  /\bVpnService\b/,
  /\bBIND_VPN_SERVICE\b/,
  /\btd_tun_/,
  /\bNEPacketTunnelProvider\b/,
  /\b(?:bindProcessToNetwork|setProcessDefaultNetwork|requestNetwork|setGlobalProxy|setPrivateDnsMode)\s*\(/,
];
for (const rel of [
  'android/src/com/yee94/yuri/nsh/TandemCrypto.java',
  'android/src/com/yee94/yuri/nsh/SwarmStreamTransport.java',
  'android/src/com/yee94/yuri/nsh/SwarmNetworkBridge.java',
  'android/src/com/yee94/yuri/nsh/RemoteDesktopBridge.java',
  'android/src/com/yee94/yuri/nsh/NativeHandlers.java',
  'android/AndroidManifest.xml',
]) {
  const source = await readFile(path.join(root, rel), 'utf8');
  for (const pattern of forbiddenPatterns) {
    if (pattern.test(source)) {
      throw new Error(`Forbidden VPN/TUN symbol matched ${pattern} in ${rel}`);
    }
  }
}

const serverModulePath = String(process.env.YURI_TANDEM_SERVER_MODULE ?? '').trim() || peer.serverModulePath;
const networkModulePath = String(process.env.YURI_TANDEM_NETWORK_MODULE ?? '').trim() || peer.networkModulePath;
const { TandemDirectoryServer } = await import(serverModulePath);
const { Tandem } = await import(networkModulePath);
const { handleServerHttpOverStream } = await import(path.join(root, '../gateway/src/domains/swarm/network/framing.ts'));

let authorityClockReads = 0;
const authority = await TandemDirectoryServer.start({
  ...transitDirectory,
  now: () => { authorityClockReads++; return Date.now(); },
  host: '127.0.0.1',
  port: 0,
  dataDir: path.join(temporary, 'authority'),
  nativeLibPath,
  allowSelfRegistration: true,
});

const memKeyStore = () => {
  const map = new Map();
  return {
    get: k => map.get(k) ?? null,
    set: (k, v) => { map.set(k, v); },
    delete: k => { map.delete(k); },
  };
};

const hostA = await Tandem.open(
  'yuri',
  {
    directoryUrl: authority.directoryUrl,
    relayUrl: authority.relayUrl,
    issuerId: authority.issuerId,
    instanceId: 'gateway-host-a',
    displayName: 'Mac Studio A',
    nativeLibPath,
    directListenHost: '127.0.0.1',
    enableDirectListen: !hops,
  },
  memKeyStore(),
  { allowLocal: true, allowLan: true },
);

const accountId = `android-real-${Date.now()}`;
const registered = await hostA.account.register({
  requestId: `reg-${Date.now()}`,
  accountId,
  displayName: 'Mac Studio A',
});

const receivedPaths = [];
const lease = await hostA.publish(
  'catalog',
  1,
  {
    deviceName: 'Mac Studio A',
    protocolVersion: 1,
    scopes: ['catalog/main'],
    coverage: { 'catalog/main': { 'gateway-host-a': 12 } },
  },
  async (stream, caller) => {
    if (!caller.principal.deviceId) throw new Error('Missing authenticated caller');
    receivedPaths.push(hops ? `${stream.route.path}/${stream.route.relayCount}` : stream.route.path);
    await handleServerHttpOverStream(stream, caller.principal, async req => {
      const url = new URL(req.url, 'http://swarm.local');
      if (url.pathname === '/page' && req.method === 'POST') {
        const body = await req.json().catch(() => ({}));
        return Response.json({
          requestId: 'gw-req-android-1',
          echo: body.probe,
          servingInstance: {
            deviceId: hostA.self.deviceId,
            gatewayId: 'gateway-host-a',
            runtimeId: 'default',
          },
          revision: 'rev-real-1',
          coverage: { 'catalog/main': { 'gateway-host-a': 12 } },
          complete: true,
          missingScopes: [],
          data: {
            items: [
              { sid: 'sess-real-1', title: 'Encrypted Tandem Session', collection: body.collection ?? 'sessions', sourceDeviceName: 'Mac Studio A' },
            ],
          },
        });
      }
      if (url.pathname === '/watch') {
        const enc = new TextEncoder();
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode('event: changed\ndata: {"scope":"catalog/main","seq":1,"text":"Android 加密流 🚀"}\n\n'));
            setTimeout(() => {
              try {
                controller.enqueue(enc.encode('event: changed\ndata: {"scope":"catalog/main","seq":2,"text":"second"}\n\n'));
              } catch {}
            }, 60);
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    });
  },
);

const relays = await joinRelays(Tandem, hostA, authority, memKeyStore, nativeLibPath, registered.membership.membershipEpoch);
let currentEpoch = relays.epoch;
const controlServer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const body = await req.json().catch(() => ({}));
    if (url.pathname === '/activity') return Response.json({ authorityClockReads });
    if (url.pathname === '/create-ticket') {
      const out = authority.handleOp({
        op: 'create_login_ticket',
        accountId,
        networkId: registered.networkId,
        appId: 'yuri',
        deviceId: hostA.self.deviceId,
        instanceId: hostA.self.instanceId,
        appGrant: registered.appInstanceGrant,
      });
      if (!out.ok) return Response.json(out, { status: 403 });
      return Response.json({ ok: true, ticket: out.ticket, expiresAt: out.expiresAt, issuerId: authority.issuerId });
    }
    if (url.pathname === '/approve') {
      const out = authority.handleOp({
        op: 'approve',
        requestId: `app-${Date.now()}`,
        accountId,
        networkId: registered.networkId,
        appId: 'yuri',
        deviceId: hostA.self.deviceId,
        instanceId: hostA.self.instanceId,
        appGrant: registered.appInstanceGrant,
        joinRequestId: String(body.joinRequestId),
        expectedEpoch: currentEpoch,
      });
      if (!out.ok) return Response.json(out, { status: 403 });
      currentEpoch = Number(out.latest_epoch ?? currentEpoch);
      return Response.json({ ok: true, decision: out.decision });
    }
    if (url.pathname === '/reject') {
      const out = authority.handleOp({
        op: 'reject',
        requestId: `rej-${Date.now()}`,
        accountId,
        networkId: registered.networkId,
        appId: 'yuri',
        deviceId: hostA.self.deviceId,
        instanceId: hostA.self.instanceId,
        appGrant: registered.appInstanceGrant,
        joinRequestId: String(body.joinRequestId),
        expectedEpoch: currentEpoch,
      });
      if (!out.ok) return Response.json(out, { status: 403 });
      currentEpoch = Number(out.latest_epoch ?? currentEpoch);
      return Response.json({ ok: true, decision: out.decision });
    }
    if (url.pathname === '/revoke') {
      const out = authority.handleOp({
        op: 'revoke',
        requestId: `rev-${Date.now()}`,
        accountId,
        networkId: registered.networkId,
        appId: 'yuri',
        deviceId: hostA.self.deviceId,
        instanceId: hostA.self.instanceId,
        appGrant: registered.appInstanceGrant,
        targetDeviceId: String(body.targetDeviceId),
        expectedEpoch: currentEpoch,
      });
      if (!out.ok) return Response.json(out, { status: 403 });
      currentEpoch = Number(out.membership_epoch ?? currentEpoch);
      return Response.json({ ok: true, out });
    }
    return new Response('not found', { status: 404 });
  },
});

const closedProbe = createTcpServer();
await new Promise(resolve => closedProbe.listen(0, '127.0.0.1', resolve));
const refusedPort = closedProbe.address().port;
await new Promise(resolve => closedProbe.close(resolve));

try {
  const androidDir = path.join(root, 'android');
  const outClasses = path.join(temporary, 'classes');
  const jniDir = path.join(temporary, 'jni-libs');
  await run('mkdir', ['-p', outClasses, jniDir]);

  // Compile official tandem_jni.c + thin yuri_tandem_jni.c against official libtandem_sdk.dylib for JVM JNI test
  let javaHome = process.env.JAVA_HOME;
  if (!javaHome) {
    const out = spawnSync('/usr/libexec/java_home', [], { encoding: 'utf8' });
    if (out.status === 0 && out.stdout.trim()) javaHome = out.stdout.trim();
  }
  if (!javaHome) throw new Error('JAVA_HOME is required to build host JNI bindings for JVM verification');
  const jniInclude = path.join(javaHome, 'include');
  const jniPlatformInclude = path.join(jniInclude, process.platform === 'darwin' ? 'darwin' : 'linux');
  const hostLibExt = process.platform === 'darwin' ? 'dylib' : 'so';
  const stagedHostSdkLib = path.join(jniDir, `libtandem_sdk.${hostLibExt}`);
  await cp(hostSdk.nativeLibPath, stagedHostSdkLib);

  const sharedFlags = process.platform === 'darwin'
    ? ['-dynamiclib', '-Wl,-rpath,@loader_path']
    : ['-shared', '-fPIC', '-Wl,-rpath,$ORIGIN'];

  await run('cc', [
    ...sharedFlags, '-O2',
    `-I${jniInclude}`, `-I${jniPlatformInclude}`, `-I${hostSdk.cHeadersDir}`,
    path.join(androidSdkRoot, 'bindings/android/jni/tandem_jni.c'),
    `-L${jniDir}`, '-ltandem_sdk',
    '-o', path.join(jniDir, `libtandem_jni.${hostLibExt}`),
  ], androidDir);

  await run('cc', [
    ...sharedFlags, '-O2',
    `-I${jniInclude}`, `-I${jniPlatformInclude}`, `-I${hostSdk.cHeadersDir}`,
    path.join(androidDir, 'jni/yuri_tandem_jni.c'),
    `-L${jniDir}`, '-ltandem_sdk',
    '-o', path.join(jniDir, `libyuri_tandem_jni.${hostLibExt}`),
  ], androidDir);

  await run('javac', [
    '--release', '17', '-d', outClasses,
    'tests/swarm/stubs/com/longbridge/nsh/NshHostReply.java',
    'tests/swarm/stubs/com/longbridge/nsh/NshView.java',
    'src/dev/yee94/tandem/TandemNative.java',
    path.resolve(process.env.YURI_TANDEM_BINDINGS_DIR || path.join(androidSdkRoot, 'bindings'), 'android/java/dev/yee94/tandem/TandemTransit.java'),
    'src/com/yee94/yuri/nsh/RuntimeBridgeFailure.java',
    'src/com/yee94/yuri/nsh/RuntimeBridgeJson.java',
    'src/com/yee94/yuri/nsh/RuntimeHostUri.java',
    'src/com/yee94/yuri/nsh/RuntimeBridgeWebSocket.java',
    'src/com/yee94/yuri/nsh/DeepLinkInbox.java',
    'src/com/yee94/yuri/nsh/TandemCrypto.java',
    'src/com/yee94/yuri/nsh/SwarmStreamTransport.java',
    'src/com/yee94/yuri/nsh/SwarmNetworkBridge.java',
    'tests/swarm/SwarmNativeBridgeTest.java',
  ], androidDir);

  await run('java', [
    `-Djava.library.path=${jniDir}`,
    '-cp', outClasses,
    'com.yee94.yuri.nsh.SwarmNativeBridgeTest',
    androidDir,
    authority.directoryUrl,
    authority.issuerId,
    accountId,
    registered.networkId,
    `http://127.0.0.1:${controlServer.port}`,
    String(refusedPort),
    hostA.getDirectEndpoints?.().find(ep => ep.path === 'local')?.address ?? '',
    String(hops),
  ], androidDir);

  relays.verify(receivedPaths);
  if (!hops && receivedPaths.join(',') !== 'local,relay,relay,relay') {
    throw new Error(`YR12 unexpected streams on Host A: ${receivedPaths.join(',')}`);
  }
  console.log(`YR12 Android authenticated paths on Host A: ${receivedPaths.join(',')}`);
} finally {
  controlServer.stop(true);
  await relays.close();
  await lease.withdraw().catch(() => {});
  await hostA.close().catch(() => {});
  await authority.close().catch(() => {});
  await rm(temporary, { recursive: true, force: true });
}
