#!/usr/bin/env bun
// Real native iOS Swarm bridge E2E verification (Y1/Y3/S15/S16/T1-T6/TN09/TN10)
// Compiles TandemCrypto.swift + SwarmStreamTransport.swift + SwarmNetworkBridge.swift with xcrun swiftc
// and verifies real TandemDirectoryServer login, approval, sealedGrant unsealing, service discovery,
// and encrypted service-v1 (TDL1/TDP2 XChaCha20-Poly1305) Direct TCP + Tandem TCP relay + SSE requests
// against a live Gateway-framed Tandem publisher backed by libtandem_sdk.dylib.
import { spawn } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTandemHostSdk } from './tandem-host-test-sdk.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hostSdk = await resolveTandemHostSdk();
const nativeLibPath = hostSdk.nativeLibPath;
const temporary = await mkdtemp(path.join(os.tmpdir(), 'yuri-nsh-swarm-ios-real-'));

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`${command} failed (${code})`))));
  });
}

// 0. Static VPN/TUN prohibition check (S15 / TN09)
const forbiddenPatterns = [
  /\bNetworkExtension\b/,
  /\bNEPacketTunnelProvider\b/,
  /\bNEVPNManager\b/,
  /\bNETunnelProviderManager\b/,
  /\btd_tun_/,
  /\bVpnService\b/,
];

for (const rel of ['ios/TandemCrypto.swift', 'ios/SwarmStreamTransport.swift', 'ios/SwarmNetworkBridge.swift', 'ios/main.swift']) {
  const full = path.join(root, rel);
  const source = await readFile(full, 'utf8');
  for (const pattern of forbiddenPatterns) {
    if (pattern.test(source)) {
      throw new Error(`Forbidden VPN/TUN symbol matched ${pattern} in ${rel}`);
    }
  }
}

// 1. Start REAL TandemDirectoryServer (official libtandem_sdk.dylib) + REAL Gateway-framed publisher node A
const serverModulePath = String(process.env.YURI_TANDEM_SERVER_MODULE ?? '').trim() || hostSdk.serverModulePath;
const networkModulePath = String(process.env.YURI_TANDEM_NETWORK_MODULE ?? '').trim() || hostSdk.networkModulePath;
const { TandemDirectoryServer } = await import(serverModulePath);
const { Tandem } = await import(networkModulePath);
const { handleServerHttpOverStream } = await import(path.join(root, '../gateway/src/domains/swarm/network/framing.ts'));

const authority = await TandemDirectoryServer.start({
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
    enableDirectListen: true,
  },
  memKeyStore(),
  { allowLocal: true, allowLan: true, allowRelay: true },
);

const accountId = `ios-real-${Date.now()}`;
const registered = await hostA.account.register({
  requestId: `reg-${Date.now()}`,
  accountId,
  displayName: 'Mac Studio A',
});

let encryptedRequestsHandled = 0;
let lastCallerDeviceId = '';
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
    encryptedRequestsHandled += 1;
    lastCallerDeviceId = caller.principal.deviceId;
    await handleServerHttpOverStream(stream, caller.principal, async req => {
      const url = new URL(req.url, 'http://swarm.local');
      if (url.pathname === '/page' && req.method === 'POST') {
        const body = await req.json().catch(() => ({}));
        return Response.json({
          requestId: 'gw-req-ios-1',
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
        }, { headers: { 'x-swarm-serving': 'gateway-host-a', 'x-swarm-path': stream.route.path } });
      }
      if (url.pathname === '/watch') {
        const enc = new TextEncoder();
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode('event: changed\ndata: {"scope":"catalog/main","seq":1,"text":"iOS 加密流 🚀"}\n\n'));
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

let currentEpoch = registered.membership.membershipEpoch;
// Helper HTTP control endpoint ONLY to drive hostA approve / revoke from the Swift test binary
const controlServer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const body = await req.json().catch(() => ({}));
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

// Unused port for deterministic connection-refused test
const closedProbe = createTcpServer();
await new Promise(resolve => closedProbe.listen(0, '127.0.0.1', resolve));
const refusedPort = closedProbe.address().port;
await new Promise(resolve => closedProbe.close(resolve));

try {
  await writeFile(path.join(temporary, 'NativeShell.swift'), `
import Foundation
@MainActor public final class NshAppView {
    public init() {}
    public var handlers: [String: (Any?) async throws -> Any?] = [:]
    public var events: [(String, [String: Any])] = []
    public func handle(_ name: String, _ handler: @escaping @MainActor (Any?) async throws -> Any?) { handlers[name] = handler }
    public func send(_ name: String, _ data: Any? = nil) { events.append((name, data as? [String: Any] ?? [:])) }
}
`);
  await run('xcrun', [
    'swiftc', '-swift-version', '5', '-emit-library', '-emit-module',
    '-module-name', 'NativeShell',
    path.join(temporary, 'NativeShell.swift'),
    '-o', path.join(temporary, 'libNativeShell.dylib'),
  ]);

  await writeFile(path.join(temporary, 'CheckSwarm.swift'), `
import Foundation
import NativeShell

@main struct CheckSwarm {
    static func fail(_ msg: String) -> Never {
        fputs("FAIL: \\(msg)\\n", stderr)
        exit(1)
    }

    static func postControlJson(_ url: String, _ body: [String: Any]) async throws -> [String: Any] {
        var req = URLRequest(url: URL(string: url)!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200,
              let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            fail("Control POST failed: \\(url)")
        }
        return parsed
    }

    static func postControl(_ url: String, _ body: [String: Any]) async throws {
        _ = try await postControlJson(url, body)
    }

    static func expectThrows(_ label: String, contains expectedCode: String, forbidSecret: String? = nil, _ work: () async throws -> Any?) async {
        do {
            _ = try await work()
            fail("Expected failure for \\(label)")
        } catch {
            let desc = error.localizedDescription
            if !desc.contains(expectedCode) {
                fail("Expected \\(expectedCode) for \\(label), got: \\(desc)")
            }
            if let secret = forbidSecret, !secret.isEmpty, desc.contains(secret) {
                fail("Secret leaked into error message for \\(label)")
            }
        }
    }

    static func isLowerHex64(_ value: String) -> Bool {
        guard value.count == 64 else { return false }
        return value.unicodeScalars.allSatisfy { ($0.value >= 48 && $0.value <= 57) || ($0.value >= 97 && $0.value <= 102) }
    }

    static func verifyDeepLinkInbox(_ issuerId: String) {
        let ticket = String(repeating: "a", count: 64)
        let validLogin = "yuri://login?issuer=\\(issuerId)&ticket=\\(ticket)"
        let reversedLogin = "yuri://login?ticket=\\(ticket)&issuer=\\(issuerId)"

        // Cold launch: buffers in memory until BOTH visible and deepLink.ready
        var cold = DeepLinkInbox()
        guard cold.receive(validLogin), cold.pendingLinkIsLogin else { fail("Cold valid login link must be accepted") }
        guard cold.takeReady() == nil else { fail("Must not deliver before visible + ready") }
        cold.setVisible(true)
        guard cold.takeReady() == nil else { fail("Must not deliver before deepLink.ready") }
        cold.markReady()
        guard cold.takeReady() == validLogin else { fail("Cold login link must be delivered verbatim") }
        guard cold.takeReady() == nil, cold.pendingLink == nil else { fail("Delivered login link must never replay") }

        // Hot launch: already visible + ready -> immediate one-shot delivery
        guard cold.receive(reversedLogin) else { fail("Hot reversed login link must be accepted") }
        guard cold.takeReady() == reversedLogin else { fail("Hot login link must be delivered verbatim") }
        guard cold.takeReady() == nil else { fail("Hot login link must not replay") }

        // Shutdown/reload clears undelivered login link
        var reloadBox = DeepLinkInbox()
        guard reloadBox.receive(validLogin) else { fail("Expected pending login") }
        reloadBox.clearLogin()
        reloadBox.setVisible(true)
        reloadBox.markReady()
        guard reloadBox.takeReady() == nil else { fail("Cleared login link must not replay after reload/shutdown") }

        // Reject legacy connect, wrong scheme, duplicate/extra params, wrong path, plaintext URL
        let rejectedLinks = [
            "yuri://connect?v=2&p=abc",
            "otherapp://connect?v=2&p=abc",
            "otherapp://login?issuer=\\(issuerId)&ticket=\\(ticket)",
            "yuri://login?issuer=\\(issuerId)&ticket=\\(ticket)&directory=https://evil.example",
            "yuri://login?issuer=\\(issuerId)&issuer=\\(issuerId)&ticket=\\(ticket)",
            "yuri://login/extra?issuer=\\(issuerId)&ticket=\\(ticket)",
            "yuri://login?issuer=\\(issuerId.uppercased())&ticket=\\(ticket)",
            "yuri://login?issuer=\\(issuerId)&ticket=short",
            "https://evil.example/login?issuer=\\(issuerId)&ticket=\\(ticket)",
        ]
        for bad in rejectedLinks {
            if DeepLinkInbox.isAccepted(bad) {
                fail("DeepLinkInbox must reject invalid/legacy link")
            }
        }
        // Normal navigation links remain accepted
        guard DeepLinkInbox.isAccepted("yuri://session/sess-1?directory=%2Ftmp"),
              DeepLinkInbox.isAccepted("yuri://settings?section=swarm") else {
            fail("DeepLinkInbox must preserve normal navigation deep links")
        }
    }

    @MainActor static func main() async throws {
        let directoryUrl = CommandLine.arguments[1]
        let expectedIssuerId = CommandLine.arguments[2]
        let accountId = CommandLine.arguments[3]
        let networkId = CommandLine.arguments[4]
        let controlBase = CommandLine.arguments[5]
        let refusedPort = CommandLine.arguments[6]

        try TandemCrypto.verifyNativeSdk()
        verifyDeepLinkInbox(expectedIssuerId)

        let app = NshAppView()
        let bridge = SwarmNetworkBridge(app: app)
        bridge.setForeground(true)

        // Ensure clean state by signing out if any prior keychain state exists
        _ = try? await app.handlers["swarm.account.signOut"]?(["confirmRecoveryOrTransfer": true])

        // 0. Security: default refuses unverified directory (missing issuerId or mismatched issuerId)
        var rejectedMissingIssuer = false
        do {
            _ = try await app.handlers["swarm.configure"]?([
                "directoryUrl": directoryUrl,
                "displayName": "iOS Unverified",
            ])
        } catch {
            rejectedMissingIssuer = error.localizedDescription.contains("denied")
        }
        guard rejectedMissingIssuer else {
            fail("Must reject unverified directory without pinned issuerId")
        }

        var rejectedMismatchedIssuer = false
        do {
            _ = try await app.handlers["swarm.configure"]?([
                "directoryUrl": directoryUrl,
                "issuerId": String(repeating: "0", count: 64),
                "displayName": "iOS Wrong Issuer",
            ])
        } catch {
            rejectedMismatchedIssuer = error.localizedDescription.contains("denied")
        }
        guard rejectedMismatchedIssuer else {
            fail("Must reject directory with mismatched pinned issuerId")
        }

        // 0b. Built-in profile auto-configures without user entering URL/issuer/relay, and supports real register -> signOut -> recover
        let builtInApp = NshAppView()
        let builtInBridge = SwarmNetworkBridge(
            app: builtInApp,
            persistToKeychain: false,
            builtInProfile: SwarmNetworkBridge.BuiltInProfile(
                directoryUrl: directoryUrl,
                issuerId: expectedIssuerId,
                relayUrl: SwarmStreamTransport.deriveRelayUrl(from: directoryUrl)
            )
        )
        builtInBridge.setForeground(true)
        let builtInStatus = try await builtInApp.handlers["swarm.status"]?(nil) as? [String: Any]
        guard (builtInStatus?["available"] as? Bool) == true,
              (builtInStatus?["hasBuiltInProfile"] as? Bool) == true,
              (builtInStatus?["usingBuiltInProfile"] as? Bool) == true,
              (builtInStatus?["connected"] as? Bool) == false else {
            fail("Built-in profile should auto-configure signed_out status: \\(String(describing: builtInStatus))")
        }
        let regOut = try await builtInApp.handlers["swarm.account.register"]?([
            "accountId": "ios-recover-test",
            "displayName": "iOS BuiltIn Register",
        ]) as? [String: Any]
        guard (regOut?["state"] as? String) == "active",
              let recNetId = regOut?["networkId"] as? String, !recNetId.isEmpty,
              let recKey = regOut?["accountRecoveryKey"] as? String, !recKey.isEmpty else {
            fail("Built-in profile register failed: \\(String(describing: regOut))")
        }
        _ = try await builtInApp.handlers["swarm.account.signOut"]?(["confirmRecoveryOrTransfer": true])
        let recOut = try await builtInApp.handlers["swarm.account.recover"]?([
            "accountId": "ios-recover-test",
            "networkId": recNetId,
            "accountRecoveryKey": recKey,
            "expectedEpoch": 1,
            "displayName": "iOS Recovered Device",
        ]) as? [String: Any]
        guard (recOut?["state"] as? String) == "active" else {
            fail("Real account recover failed: \\(String(describing: recOut))")
        }
        let recStatus = try await builtInApp.handlers["swarm.status"]?(nil) as? [String: Any]
        guard (recStatus?["connected"] as? Bool) == true else {
            fail("Expected connected=true after real recover: \\(String(describing: recStatus))")
        }

        // 0c. Login ticket security & full lifecycle on iOS (createLoginTicket + redeemLoginTicket)
        let hostTicketRes = try await postControlJson("\\(controlBase)/create-ticket", [:])
        guard let hostTicket = hostTicketRes["ticket"] as? String, isLowerHex64(hostTicket) else {
            fail("Control server did not issue valid 64-hex ticket")
        }

        // Signed-out device cannot create login tickets; non-empty body rejected
        let ticketJoinApp = NshAppView()
        let ticketJoinBridge = SwarmNetworkBridge(
            app: ticketJoinApp,
            persistToKeychain: false,
            builtInProfile: SwarmNetworkBridge.BuiltInProfile(
                directoryUrl: directoryUrl,
                issuerId: expectedIssuerId,
                relayUrl: SwarmStreamTransport.deriveRelayUrl(from: directoryUrl)
            )
        )
        ticketJoinBridge.setForeground(true)
        guard ticketJoinBridge.persistedWriteCountForTesting == 0 else {
            fail("Unlogged-in bridge must not persist to Keychain")
        }
        await expectThrows("signed-out createLoginTicket", contains: "not_signed_in") {
            try await ticketJoinApp.handlers["swarm.account.createLoginTicket"]?([:])
        }
        await expectThrows("non-empty createLoginTicket", contains: "invalid_argument") {
            try await builtInApp.handlers["swarm.account.createLoginTicket"]?(["issuerId": expectedIssuerId])
        }

        // Pre-flight rejections MUST happen before submitting the ticket (ticket remains unconsumed!)
        await expectThrows("invalid ticket format", contains: "invalid_ticket", forbidSecret: "NOT_HEX_SECRET_12345") {
            try await ticketJoinApp.handlers["swarm.account.redeemLoginTicket"]?([
                "ticket": "NOT_HEX_SECRET_12345",
                "issuerId": expectedIssuerId,
            ])
        }
        let wrongIssuer = String(repeating: "f", count: 64)
        await expectThrows("mismatched issuerId", contains: "issuer_mismatch", forbidSecret: hostTicket) {
            try await ticketJoinApp.handlers["swarm.account.redeemLoginTicket"]?([
                "ticket": hostTicket,
                "issuerId": wrongIssuer,
            ])
        }
        for forbidden: [String: Any] in [
            ["ticket": hostTicket, "issuerId": expectedIssuerId, "accountId": "victim"],
            ["ticket": hostTicket, "issuerId": expectedIssuerId, "networkId": "net-victim"],
            ["ticket": hostTicket, "issuerId": expectedIssuerId, "directoryUrl": "https://evil.example"],
            ["ticket": hostTicket, "issuerId": expectedIssuerId, "relayUrl": "wss://evil.example"],
            ["ticket": hostTicket, "issuerId": expectedIssuerId, "useBuiltIn": true],
        ] {
            await expectThrows("forbidden override key", contains: "invalid_argument", forbidSecret: hostTicket) {
                try await ticketJoinApp.handlers["swarm.account.redeemLoginTicket"]?(forbidden)
            }
        }
        // Already signed-in device MUST refuse implicit account switch before consuming ticket
        await expectThrows("already signed in refuse switch", contains: "already_signed_in", forbidSecret: hostTicket) {
            try await builtInApp.handlers["swarm.account.redeemLoginTicket"]?([
                "ticket": hostTicket,
                "issuerId": expectedIssuerId,
            ])
        }
        let stillBuiltIn = try await builtInApp.handlers["swarm.status"]?(nil) as? [String: Any]
        guard (stillBuiltIn?["connected"] as? Bool) == true,
              ((stillBuiltIn?["self"] as? [String: Any])?["accountId"] as? String) == "ios-recover-test" else {
            fail("Failed redeemLoginTicket mutated active account")
        }

        // Now unlogged-in iOS device redeems the UNCONSUMED hostTicket -> pending only, zero resources, zero persistence!
        let redeemed = try await ticketJoinApp.handlers["swarm.account.redeemLoginTicket"]?([
            "ticket": hostTicket,
            "issuerId": expectedIssuerId,
            "displayName": "iOS Ticket Joiner",
        ]) as? [String: Any]
        guard (redeemed?["state"] as? String) == "pending",
              (redeemed?["accountId"] as? String) == accountId,
              (redeemed?["networkId"] as? String) == networkId,
              let ticketJoinReq = redeemed?["joinRequest"] as? [String: Any],
              let ticketJoinReqId = ticketJoinReq["requestId"] as? String,
              let ticketJoinDeviceId = redeemed?["deviceId"] as? String, !ticketJoinDeviceId.isEmpty else {
            fail("Unexpected redeemLoginTicket response")
        }
        guard ticketJoinBridge.persistedWriteCountForTesting == 0,
              ticketJoinBridge.lastPersistedBytesForTesting == nil else {
            fail("Pending ticket login must not persist to Keychain/disk")
        }
        let pendingTicketStatus = try await ticketJoinApp.handlers["swarm.status"]?(nil) as? [String: Any]
        guard (pendingTicketStatus?["connected"] as? Bool) == false,
              (pendingTicketStatus?["accountState"] as? String) == "pending" else {
            fail("Pending ticket joiner must not be connected before approval")
        }
        await expectThrows("pending watch blocked", contains: "unavailable") {
            try await ticketJoinApp.handlers["swarm.watch"]?(["service": "catalog", "major": 1])
        }
        await expectThrows("pending createLoginTicket blocked", contains: "not_signed_in") {
            try await ticketJoinApp.handlers["swarm.account.createLoginTicket"]?([:])
        }

        // Single-use replay check on another unlogged-in iOS device
        let replayApp = NshAppView()
        let replayBridge = SwarmNetworkBridge(
            app: replayApp,
            persistToKeychain: false,
            builtInProfile: SwarmNetworkBridge.BuiltInProfile(
                directoryUrl: directoryUrl,
                issuerId: expectedIssuerId,
                relayUrl: SwarmStreamTransport.deriveRelayUrl(from: directoryUrl)
            )
        )
        replayBridge.setForeground(true)
        await expectThrows("replayed ticket rejected", contains: "denied", forbidSecret: hostTicket) {
            try await replayApp.handlers["swarm.account.redeemLoginTicket"]?([
                "ticket": hostTicket,
                "issuerId": expectedIssuerId,
            ])
        }

        // Host A approves ticket joiner -> claimDecision activates and persists WITHOUT storing ticket
        try await postControl("\\(controlBase)/approve", ["joinRequestId": ticketJoinReqId])
        let ticketClaimed = try await ticketJoinApp.handlers["swarm.account.claimDecision"]?([:]) as? [String: Any]
        guard (ticketClaimed?["state"] as? String) == "active" else {
            fail("Expected active after approving ticket join request")
        }
        guard ticketJoinBridge.persistedWriteCountForTesting >= 1,
              let persistedData = ticketJoinBridge.lastPersistedBytesForTesting,
              let persistedText = String(data: persistedData, encoding: .utf8),
              !persistedText.contains(hostTicket) else {
            fail("Active session must persist without storing raw login ticket")
        }

        // Active iOS device creates two distinct 64-hex tickets
        let iosTicket1Res = try await ticketJoinApp.handlers["swarm.account.createLoginTicket"]?([:]) as? [String: Any]
        let iosTicket2Res = try await ticketJoinApp.handlers["swarm.account.createLoginTicket"]?([:]) as? [String: Any]
        guard let iosTicket1 = iosTicket1Res?["ticket"] as? String, isLowerHex64(iosTicket1),
              let iosTicket2 = iosTicket2Res?["ticket"] as? String, isLowerHex64(iosTicket2),
              iosTicket1 != iosTicket2,
              (iosTicket1Res?["issuerId"] as? String) == expectedIssuerId,
              let exp1 = iosTicket1Res?["expiresAt"] as? Int64, exp1 > Int64(Date().timeIntervalSince1970 * 1000) else {
            fail("Active iOS createLoginTicket returned invalid ticket metadata")
        }

        // Reject path: replayApp redeems iosTicket1 -> Host rejects -> claimDecision returns rejected & zero persistence
        let rejRedeem = try await replayApp.handlers["swarm.account.redeemLoginTicket"]?([
            "ticket": iosTicket1,
            "issuerId": expectedIssuerId,
            "displayName": "iOS Rejected Joiner",
        ]) as? [String: Any]
        guard (rejRedeem?["state"] as? String) == "pending",
              let rejReqId = (rejRedeem?["joinRequest"] as? [String: Any])?["requestId"] as? String else {
            fail("Expected pending state for reject test")
        }
        try await postControl("\\(controlBase)/reject", ["joinRequestId": rejReqId])
        let rejClaim = try await replayApp.handlers["swarm.account.claimDecision"]?([:]) as? [String: Any]
        guard (rejClaim?["state"] as? String) == "rejected",
              replayBridge.persistedWriteCountForTesting == 0,
              replayBridge.lastPersistedBytesForTesting == nil else {
            fail("Rejected joiner must stay unpersisted and rejected")
        }

        // Epoch change (from /reject above) invalidated iosTicket2!
        await expectThrows("epoch-invalidated ticket rejected", contains: "denied", forbidSecret: iosTicket2) {
            try await replayApp.handlers["swarm.account.redeemLoginTicket"]?([
                "ticket": iosTicket2,
                "issuerId": expectedIssuerId,
            ])
        }

        // Issuer revocation invalidates newly issued ticket
        let beforeRevokeTicketRes = try await ticketJoinApp.handlers["swarm.account.createLoginTicket"]?([:]) as? [String: Any]
        guard let beforeRevokeTicket = beforeRevokeTicketRes?["ticket"] as? String, isLowerHex64(beforeRevokeTicket) else {
            fail("Expected ticket before revoke")
        }
        try await postControl("\\(controlBase)/revoke", ["targetDeviceId": ticketJoinDeviceId])
        await expectThrows("revoked-issuer ticket rejected", contains: "denied", forbidSecret: beforeRevokeTicket) {
            try await replayApp.handlers["swarm.account.redeemLoginTicket"]?([
                "ticket": beforeRevokeTicket,
                "issuerId": expectedIssuerId,
            ])
        }

        // Issuer signOut invalidates ticket AND clears persisted session
        let beforeSignOutRes = try await builtInApp.handlers["swarm.account.createLoginTicket"]?([:]) as? [String: Any]
        guard let beforeSignOutTicket = beforeSignOutRes?["ticket"] as? String, isLowerHex64(beforeSignOutTicket) else {
            fail("Expected ticket before signOut")
        }
        let clearsBefore = builtInBridge.persistedClearCountForTesting
        _ = try await builtInApp.handlers["swarm.account.signOut"]?(["confirmRecoveryOrTransfer": true])
        guard builtInBridge.persistedClearCountForTesting > clearsBefore,
              builtInBridge.lastPersistedBytesForTesting == nil else {
            fail("signOut must clear persisted session")
        }
        await expectThrows("signed-out issuer ticket rejected", contains: "denied", forbidSecret: beforeSignOutTicket) {
            try await replayApp.handlers["swarm.account.redeemLoginTicket"]?([
                "ticket": beforeSignOutTicket,
                "issuerId": expectedIssuerId,
            ])
        }

        replayBridge.shutdown()
        ticketJoinBridge.shutdown()
        builtInBridge.shutdown()

        // 1. Configure custom self-hosted directory with pinned issuerId (verified against /v1/issuer)
        let cfgStatus = try await app.handlers["swarm.configure"]?([
            "directoryUrl": directoryUrl,
            "issuerId": expectedIssuerId,
            "displayName": "iOS Real Device",
        ]) as? [String: Any]
        guard (cfgStatus?["available"] as? Bool) == true,
              (cfgStatus?["connected"] as? Bool) == false,
              (cfgStatus?["usingBuiltInProfile"] as? Bool) == false,
              (cfgStatus?["issuerId"] as? String) == expectedIssuerId else {
            fail("Unexpected configure status: \\(String(describing: cfgStatus))")
        }

        // 2. Real signIn -> pending approval
        let signInRes = try await app.handlers["swarm.account.signIn"]?([
            "accountId": accountId,
            "networkId": networkId,
            "displayName": "iOS Real Device",
        ]) as? [String: Any]
        guard (signInRes?["state"] as? String) == "pending",
              let joinReq = signInRes?["joinRequest"] as? [String: Any],
              let joinRequestId = joinReq["requestId"] as? String,
              let mobileDeviceId = signInRes?["deviceId"] as? String else {
            fail("Expected pending signIn with joinRequest: \\(String(describing: signInRes))")
        }

        // 3. Host A approves mobile join request
        try await postControl("\\(controlBase)/approve", ["joinRequestId": joinRequestId])

        // 4. Mobile claims decision & unseals REAL sealedGrant via crypto_box_seal_open
        let claimRes = try await app.handlers["swarm.account.claimDecision"]?([
            "joinRequestId": joinRequestId,
        ]) as? [String: Any]
        guard (claimRes?["state"] as? String) == "active" else {
            fail("Expected active claimDecision: \\(String(describing: claimRes))")
        }

        let activeStatus = try await app.handlers["swarm.status"]?(nil) as? [String: Any]
        guard (activeStatus?["connected"] as? Bool) == true,
              (activeStatus?["vpnFree"] as? Bool) == true else {
            fail("Expected connected=true after claimDecision: \\(String(describing: activeStatus))")
        }

        // 5. Real service discovery via /v1/directory/op snapshot
        let watchRes = try await app.handlers["swarm.watch"]?(["service": "catalog", "major": 1]) as? [String: Any]
        guard let routes = watchRes?["routes"] as? [[String: Any]], !routes.isEmpty else {
            fail("Expected discovered catalog routes from TandemDirectoryServer: \\(String(describing: watchRes))")
        }
        guard let localRoute = routes.first(where: { ($0["path"] as? String) == "local" }),
              let relayRoute = routes.first(where: { ($0["path"] as? String) == "relay" }),
              let offer = localRoute["offer"] as? [String: Any],
              let offerId = offer["id"] as? String,
              let targetInst = offer["instanceId"] as? String,
              let targetDev = offer["deviceId"] as? String else {
            fail("Missing local or relay route in discovered offers: \\(routes)")
        }

        // 6. Real encrypted service-v1 request over Direct TCP (local)
        let directRes = try await app.handlers["swarm.request"]?([
            "service": "catalog",
            "instanceId": targetInst,
            "deviceId": targetDev,
            "offerId": offerId,
            "path": "local",
            "endpoint": localRoute["endpoint"] as? String ?? "",
            "method": "POST",
            "requestPath": "/page",
            "body": ["collection": "sessions"],
        ]) as? [String: Any]
        guard (directRes?["status"] as? Int) == 200,
              let directBody = directRes?["body"] as? [String: Any],
              (directBody["requestId"] as? String) == "gw-req-ios-1" else {
            fail("Encrypted Direct TCP request failed: \\(String(describing: directRes))")
        }

        // 7. Real encrypted service-v1 request over Tandem TCP relay (with LAN disabled!)
        bridge.updateNetworkPolicyForTesting(online: true, transportType: "cellular", lanAllowed: false, externalVpnActive: true)
        let probe = String(repeating: "a跨帧", count: 75000)
        let relayRes = try await app.handlers["swarm.request"]?([
            "service": "catalog",
            "instanceId": targetInst,
            "deviceId": targetDev,
            "offerId": offerId,
            "path": "relay",
            "endpoint": "https://untrusted.invalid",
            "method": "POST",
            "requestPath": "/page",
            "body": ["collection": "sessions", "probe": probe],
        ]) as? [String: Any]
        guard (relayRes?["status"] as? Int) == 200,
              let relayBody = relayRes?["body"] as? [String: Any],
              (relayBody["requestId"] as? String) == "gw-req-ios-1",
              (relayBody["echo"] as? String) == probe else {
            fail("Encrypted Tandem TCP relay fragmented response mismatch")
        }

        // 8. Real encrypted SSE stream (/watch) over Tandem TCP relay + background suspend cleanup
        _ = try await app.handlers["swarm.stream.open"]?([
            "streamId": "ios-sse-real-1",
            "service": "catalog",
            "instanceId": targetInst,
            "deviceId": targetDev,
            "offerId": offerId,
            "path": "relay",
            "endpoint": relayRoute["endpoint"] as? String ?? "",
            "requestPath": "/watch",
        ])
        for _ in 0..<40 {
            if app.events.contains(where: { $0.0 == "swarm.stream.event" && ($0.1["type"] as? String) == "changed" }) { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        guard app.events.contains(where: {
            $0.0 == "swarm.stream.event" &&
            ($0.1["type"] as? String) == "changed" &&
            (($0.1["data"] as? [String: Any])?["text"] as? String) == "iOS 加密流 🚀"
        }) else {
            fail("Missing encrypted SSE UTF-8 event: \\(app.events)")
        }

        bridge.setForeground(false)
        guard app.events.contains(where: { $0.0 == "swarm.stream.closed" && ($0.1["reason"] as? String) == "suspended" }) else {
            fail("Expected suspended close on background")
        }
        bridge.setForeground(true)

        // 9. Refused TCP endpoint -> transportFailedBeforeDispatch
        do {
            _ = try await app.handlers["swarm.request"]?([
                "service": "catalog",
                "instanceId": targetInst,
                "deviceId": targetDev,
                "offerId": "probe-refused-offer",
                "path": "local",
                "endpoint": "127.0.0.1:\\(refusedPort)",
                "method": "POST",
                "requestPath": "/page",
            ])
            fail("Expected refused port to throw")
        } catch {
            guard error.localizedDescription.contains("transportFailedBeforeDispatch") else {
                fail("Expected transportFailedBeforeDispatch, got: \\(error)")
            }
        }

        // 10. Forbidden header & path traversal rejected locally
        do {
            _ = try await app.handlers["swarm.request"]?([
                "service": "catalog",
                "instanceId": targetInst,
                "deviceId": targetDev,
                "offerId": offerId,
                "path": "relay",
                "endpoint": relayRoute["endpoint"] as? String ?? "",
                "method": "POST",
                "requestPath": "/../etc/passwd",
            ])
            fail("Expected path traversal to throw")
        } catch {
            guard error.localizedDescription.contains("denied") else { fail("Expected denied, got: \\(error)") }
        }

        let sample = try await app.handlers["swarm.observe"]?(["sample": true]) as? [String: Any]
        guard (sample?["sent"] as? Int ?? 0) > 0, (sample?["received"] as? Int ?? 0) > 0 else {
            fail("Expected bidirectional service bytes after direct, relay and SSE")
        }
        // 11. Real revocation: Host A revokes mobile device -> target rejects open with revoked!
        try await postControl("\\(controlBase)/revoke", ["targetDeviceId": mobileDeviceId])
        try await Task.sleep(nanoseconds: 150_000_000)
        do {
            _ = try await app.handlers["swarm.request"]?([
                "service": "catalog",
                "instanceId": targetInst,
                "deviceId": targetDev,
                "offerId": offerId,
                "path": "local",
                "endpoint": localRoute["endpoint"] as? String ?? "",
                "method": "POST",
                "requestPath": "/page",
            ])
            fail("Expected revoked device to be rejected")
        } catch {
            guard error.localizedDescription.contains("revoked") else {
                fail("Expected revoked error, got: \\(error)")
            }
        }

        bridge.shutdown()
        print("OK: iOS real Tandem E2E verified (login, approval, sealedGrant unseal, discovery, encrypted TCP + Tandem TCP relay + SSE, revocation, zero-VPN)")
    }
}
`);

  await run('xcrun', [
    'swiftc', '-swift-version', '5', '-parse-as-library', '-O',
    '-I', temporary, '-I', hostSdk.cHeadersDir,
    '-L', temporary, '-lNativeShell',
    '-L', hostSdk.nativeLibDir, '-ltandem_sdk',
    '-Xlinker', '-rpath', '-Xlinker', temporary,
    '-Xlinker', '-rpath', '-Xlinker', hostSdk.nativeLibDir,
    path.join(root, 'ios/DeepLinkInbox.swift'),
    path.join(root, 'ios/TandemCrypto.swift'),
    path.join(root, 'ios/SwarmStreamTransport.swift'),
    path.join(root, 'ios/SwarmNetworkBridge.swift'),
    path.join(temporary, 'CheckSwarm.swift'),
    '-o', path.join(temporary, 'check-swarm-ios'),
  ]);

  await run(path.join(temporary, 'check-swarm-ios'), [
    authority.directoryUrl,
    authority.issuerId,
    accountId,
    registered.networkId,
    `http://127.0.0.1:${controlServer.port}`,
    String(refusedPort),
  ]);

  if (encryptedRequestsHandled < 3 || !lastCallerDeviceId) {
    throw new Error(`Expected >=3 real encrypted Tandem streams handled on Host A, got ${encryptedRequestsHandled}`);
  }
  console.log(`iOS native Swarm bridge E2E verified: ${encryptedRequestsHandled} real encrypted Tandem streams handled by Host A (caller=${lastCallerDeviceId.slice(0, 12)}…)`);
} finally {
  controlServer.stop(true);
  await lease.withdraw().catch(() => {});
  await hostA.close().catch(() => {});
  await authority.close().catch(() => {});
  await rm(temporary, { recursive: true, force: true });
}
