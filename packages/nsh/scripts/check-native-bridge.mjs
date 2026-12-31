#!/usr/bin/env bun
// Run the production Swift bridge against a local fixture, without a simulator or Keychain writes.
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeys, handshake, encodeTunnelFrame, decodeTunnelFrame } from '../tests/relay-fixture.mjs';

if (typeof Bun === 'undefined') throw new Error('Run with bun: the native Relay fixture uses Bun.serve WebSockets without installing dependencies');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = await mkdtemp(path.join(os.tmpdir(), 'yuri-nsh-bridge-'));
const credential = `yuri_client_${randomUUID()}`;
let passwordIssued = false;
let directAttachments = 0;
let remoteAttachments = 0;
let redemptions = 0;
let networkRequests = 0;
let relayUpgrades = 0;
let trustedOriginReads = 0;
const sockets = new Set();
const blackhole = createTcpServer(socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
await new Promise(resolve => blackhole.listen(0, '127.0.0.1', resolve));
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  function json(value, status = 200) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); }
  if (url.pathname === '/fixture-audit') return json({ requests: networkRequests, relayUpgrades });
  networkRequests += 1;
  if (url.pathname === '/health') return json({ serverId: 'native_fixture' });
  if (url.pathname === '/api/client-auth/pairing/redeem') { redemptions += 1; return json({ clientToken: credential, server: { label: 'Relay fixture' } }); }
  if (url.pathname === '/auth/session') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const args = JSON.parse(body);
    passwordIssued ||= args.password === 'fixture-password' && args.issueClientToken === true && args.trustDevice === true && args.clientKind === 'mobile';
    if (args.password === 'slow-fixture') return setTimeout(() => json({ clientToken: credential }), 300);
    return json({ clientToken: credential });
  }
  const directAttachment = url.pathname.startsWith('/api/fs/prompt-attachments/');
  const remoteAttachment = url.pathname.startsWith('/api/hosts/fixture-host/api/fs/prompt-attachments/');
  if (directAttachment || remoteAttachment) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const digest = createHash('sha256').update(body).digest('hex');
    const verified = req.method === 'PUT' && url.searchParams.get('storage') === 'temporary'
      && req.headers.authorization === `Bearer ${credential}` && req.headers['x-yuri-sha256'] === digest
      && Number(req.headers['x-yuri-content-length']) === body.length && req.headers['x-yuri-mime'] === 'text/plain'
      && decodeURIComponent(req.headers['x-yuri-filename']) === '附件 #.txt'
      && req.headers['x-yuri-target-instance'] === (remoteAttachment ? 'fixture-instance' : undefined)
      && req.headers['x-yuri-target-scope-generation'] === (remoteAttachment ? 'fixture-scope' : undefined);
    if (!verified) return json({ error: 'invalid_attachment_wire' }, 409);
    if (remoteAttachment) remoteAttachments++;
    else directAttachments++;
    return json({ success: true, path: '/fixture/附件 #.txt', sha256: digest, size: body.length, mime: 'text/plain' });
  }
  if (url.pathname === '/api/config/settings') {
    if (url.searchParams.has('slow')) return setTimeout(() => json({ stale: true }), 300);
    const authorized = req.headers.authorization === `Bearer ${credential}`;
    return json({ authorized }, authorized ? 200 : 401);
  }
  if (url.pathname === '/api/hosts') {
    if (req.headers.authorization !== `Bearer ${credential}`) return json({ error: 'unauthorized' }, 401);
    return json({ supported: true, hubId: 'fixture-hub', hosts: [
      { id: 'fixture-host', instanceId: 'fixture-instance', scopeGeneration: 'fixture-scope', generation: 'fixture-wire' },
      { id: 'legacy-host', instanceId: 'fixture-instance', generation: 'legacy-wire' },
    ] });
  }
  if (url.pathname === '/api/hosts/legacy-host/summaries') return json({ legacy: req.headers['x-yuri-target-instance'] === 'fixture-instance'
    && req.headers['x-yuri-target-scope-generation'] === undefined });
  if (url.pathname === '/api/hosts/fixture-host/api/session/side/generate') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const verified = req.method === 'POST' && !url.search && req.headers.authorization === `Bearer ${credential}`
      && req.headers['x-yuri-target-instance'] === 'fixture-instance' && req.headers['x-yuri-target-scope-generation'] === 'fixture-scope'
      && JSON.parse(Buffer.concat(chunks).toString()).prompt === 'Question';
    return verified ? json({ data: { text: 'Remote answer' } }) : json({ error: 'invalid_side_request' }, 409);
  }
  if (url.pathname === '/api/hosts/fixture-host/api/session') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const verified = req.method === 'POST' && url.searchParams.get('directory') === '/remote'
      && req.headers.authorization === `Bearer ${credential}`
      && req.headers['x-yuri-target-instance'] === 'fixture-instance'
      && req.headers['x-yuri-target-scope-generation'] === 'fixture-scope'
      && body.title === 'remote';
    return json({ verified }, verified ? 200 : 409);
  }
  if (url.pathname === '/api/hosts/fixture-host/api/projects/fixture-project/icon' || url.pathname === '/api/hosts/fixture-host/api/plugin/gui') {
    if (req.headers.authorization !== `Bearer ${credential}` || req.headers['x-yuri-target-instance'] !== 'fixture-instance'
      || req.headers['x-yuri-target-scope-generation'] !== 'fixture-scope') return json({}, 403);
    res.setHeader('X-Yuri-Target-Scope-Generation', 'fixture-scope');
    if (url.pathname.endsWith('/icon')) {
      if (url.searchParams.get('v') !== '123') return json({}, 400);
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      return res.end('<svg><title>remote icon</title></svg>');
    }
    if (req.headers['x-opencode-directory'] !== '/fixture' || url.searchParams.get('id') !== 'fixture-plugin') return json({}, 400);
    return json({ bundle: { code: 'remote GUI fixture' } });
  }
  if (url.pathname === '/api/global/event') {
    if (req.headers.authorization !== `Bearer ${credential}`) return json({ error: 'unauthorized' }, 401);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"fixture":"remote-stream"}\n\n');
    return;
  }
  if (url.pathname === '/api/client-auth/connection/candidates') {
    if (req.headers.authorization !== `Bearer ${credential}`) return json({}, 401);
    switch (++trustedOriginReads) {
      case 1: return json({ serverId: 'native_fixture', trustedHttpsOrigin: 'https://trusted.example.invalid:8443' });
      case 2: return json({ serverId: 'other_fixture', trustedHttpsOrigin: 'https://trusted.example.invalid' });
      case 3: return json({ serverId: 'native_fixture', trustedHttpsOrigin: 'http://trusted.example.invalid' });
      case 4: return json({ serverId: 'native_fixture', trustedHttpsOrigin: 'https://trusted.example.invalid/path' });
      case 5: return json({ serverId: 'native_fixture', candidates: [{ type: 'lan', url: 'http://127.0.0.1:1' }] });
      case 6: return json({}, 403);
      case 8: return json({ serverId: 'native_fixture', candidates: [{ type: 'lan', url: 'http://127.0.0.1:1' }] });
      case 9: return json({ serverId: 'native_fixture', trustedHttpsOrigin: 'https://offline.example.invalid:8443' });
      case 10: return json({ serverId: 'native_fixture', trustedHttpsOrigin: 'https://forbidden.example.invalid:8443' });
      case 11: return json({ serverId: 'native_fixture', trustedHttpsOrigin: 'https://mismatch.example.invalid:8443' });
      case 12: return json({ serverId: 'native_fixture', trustedHttpsOrigin: 'https://redirect.example.invalid:8443' });
      case 13: return json({ serverId: 'native_fixture', trustedHttpsOrigin: 'https://certificate.example.invalid:8443' });
      case 14: return json({}, 403);
      case 15: return json({ serverId: 'native_fixture', trustedHttpsOrigin: 'https://slow.example.invalid:8443' });
      default: return json({ serverId: 'native_fixture', trustedHttpsOrigin: 'https://trusted.example.invalid:8443' });
    }
  }
  if (url.pathname === '/api/fs/read') {
    if (url.searchParams.has('html')) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>SPA fallback</html>'); }
    if (url.searchParams.has('oversized')) { res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': String(32 * 1024 * 1024 + 1) }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('native fixture 文本');
  }
  const readImagePath = '/private/var/folders/fixture/read screenshot.png';
  if (url.pathname === '/api/fs/stat' && url.searchParams.get('path') === readImagePath) {
    if (req.headers.authorization !== `Bearer ${credential}`) return json({ error: 'unauthorized' }, 401);
    return json({ isFile: true, isBinary: true, size: 68, mimeType: 'image/png' });
  }
  const remoteMedia = url.pathname === '/api/hosts/fixture-host/api/fs/raw' || url.pathname === '/api/hosts/fixture-host/api/fs/stat';
  if (remoteMedia) {
    const path = url.searchParams.get('path');
    if (req.headers.authorization !== `Bearer ${credential}` || req.headers['x-yuri-target-instance'] !== 'fixture-instance'
        || req.headers['x-yuri-target-scope-generation'] !== 'fixture-scope' || url.searchParams.get('directory') !== '/fixture'
        || !['/fixture/录音 + clip.mp3', '/fixture/report.html'].includes(path)) return json({ error: 'invalid_media_target' }, 409);
    res.setHeader('X-Yuri-Target-Scope-Generation', 'fixture-scope');
    if (path === '/fixture/report.html') {
      const document = '<p>remote-only preview</p>';
      if (url.pathname.endsWith('/stat')) return json({ isFile: true, size: Buffer.byteLength(document), mimeType: 'text/html' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(document);
    }
    if (url.pathname.endsWith('/stat')) return json({ isFile: true, isBinary: true, size: 31457280, mimeType: 'audio/mpeg' });
  }
  if (url.pathname === '/api/fs/raw' || remoteMedia) {
    if (req.headers.authorization !== `Bearer ${credential}` || req.headers.accept !== '*/*') return json({ error: 'unauthorized' }, 401);
    const range = req.headers.range;
    if (url.searchParams.get('path') !== '/fixture/录音 + clip.mp3' || range !== 'bytes=1048576-2097151') return json({ error: 'invalid_media_range' }, 400);
    const body = Buffer.alloc(1024 * 1024, 73);
    res.writeHead(206, { 'Content-Type': 'audio/mpeg', 'Content-Length': body.length, 'Content-Range': 'bytes 1048576-2097151/31457280', ETag: '"audio-fixture"' });
    return res.end(body);
  }
  if (url.pathname.startsWith('/api/fs/serve/')) {
    if (req.headers.authorization !== `Bearer ${credential}`) return json({ error: 'unauthorized' }, 401);
    if (decodeURIComponent(url.pathname.slice('/api/fs/serve'.length)) === readImagePath) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZxkAAAAASUVORK5CYII=', 'base64'));
    }
    if (url.pathname.endsWith('/redirect')) { res.writeHead(302, { Location: '/api/config/settings' }); return res.end(); }
    if (url.pathname.endsWith('/declared-large')) { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '4096' }); return res.end(); }
    if (url.pathname.endsWith('/chunked-large')) { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); res.write(Buffer.alloc(600)); return res.end(Buffer.alloc(600)); }
    if (url.pathname.endsWith('/slow')) return setTimeout(() => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('stale resource'); }, 300);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('neutral resource 文本');
  }
  if (url.pathname === '/api/projects/synthetic%20project/icon' && url.search === '?v=123') {
    if (req.method !== 'GET' || req.headers.authorization !== `Bearer ${credential}` || req.headers.accept !== 'image/*') {
      return json({ error: 'unauthorized' }, 401);
    }
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
    return res.end('<svg xmlns="http://www.w3.org/2000/svg"/>');
  }
  if (url.pathname === '/api/plain') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('not JSON'); }
  if (url.pathname === '/api/hosts/fixture%3Aoffline/projects/remote-fixture' && req.method === 'DELETE') {
    return json({ removed: true });
  }
  if (url.pathname === '/api/redirect') { res.writeHead(302, { Location: '/api/config/settings' }); return res.end(); }
  if (url.pathname === '/api/event') {
    const old = url.searchParams.get('directory') === '/old';
    return setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      res.write(`:${' '.repeat(4096)}\n\ndata: ${JSON.stringify({ type: 'fixture', value: old ? 'old' : 'new' })}\n\n`);
      if (url.searchParams.get('directory') === '/unicode') {
        const text = Buffer.from('data: {"type":"fixture","value":"原生 Relay 😀"}\r\n\r\n');
        for (let index = 0; index < text.length; index++) setTimeout(() => { if (!res.destroyed) res.write(text.subarray(index, index + 1)); }, index * 2);
      }
    }, old ? 200 : 0);
  }
  json({ error: 'unexpected fixture path' }, 404);
});
server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const keys = await generateKeys();
const wire = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(req, instance) {
    if (instance.upgrade(req, { data: { handshake: handshake(keys), incoming: Promise.resolve(), outgoing: Promise.resolve(), streams: new Map() } })) {
      relayUpgrades += 1;
      return;
    }
    return new Response('Expected WebSocket', { status: 400 });
  },
  websocket: {
    message(socket, message) {
      const state = socket.data;
      const send = (type, streamID, payload = new Uint8Array()) => {
        state.outgoing = state.outgoing.then(async () => socket.send(await state.channel.encryptor.encrypt(encodeTunnelFrame(type, streamID, payload))));
        return state.outgoing;
      };
      state.incoming = state.incoming.then(async () => {
        if (typeof message === 'string') {
          const result = await state.handshake.handleText(message);
          if (result.type !== 'established' || result.batch !== false) throw new Error('Unexpected native handshake');
          state.channel = result; socket.send(result.replyText); return;
        }
        const frame = decodeTunnelFrame(await state.channel.decryptor.decrypt(message));
        const { frameType: type, streamId: id, payload } = frame;
        if (type === 11) return send(12, id);
        if (type === 5) { state.streams.get(id)?.controller.abort(); state.streams.delete(id); return; }
        if (type === 1) { state.streams.set(id, { head: JSON.parse(new TextDecoder().decode(payload)), body: [], controller: new AbortController() }); return; }
        const stream = state.streams.get(id);
        if (!stream) return;
        if (type === 2) { stream.body.push(Buffer.from(payload)); return; }
        if (type !== 4) throw new Error('Unexpected mux frame');
        void (async () => {
          const { head, controller } = stream;
          const response = await fetch(`http://127.0.0.1:${server.address().port}${head.path}${head.query ? '?' + head.query : ''}`, { method: head.method, headers: head.headers, body: ['GET', 'HEAD'].includes(head.method) ? undefined : Buffer.concat(stream.body), signal: controller.signal, redirect: 'manual' });
          await send(3, id, new TextEncoder().encode(JSON.stringify({ status: response.status, headers: Object.fromEntries(response.headers) })));
          if (response.body) {
            for await (const chunk of response.body) {
              for (let offset = 0; offset < chunk.length; offset += 65526) await send(2, id, chunk.subarray(offset, offset + 65526));
            }
          }
          await send(4, id); state.streams.delete(id);
        })().catch(() => { if (!stream.controller.signal.aborted) socket.close(1011); });
      }).catch(() => socket.close(1011));
    },
    close(socket) { for (const stream of socket.data.streams.values()) stream.controller.abort(); },
  },
});
const relayPayload = { v: 2, pairingId: 'native_fixture_pair', secret: 'fixture-one-time-secret', candidates: [
  { type: 'lan', url: `http://127.0.0.1:${blackhole.address().port}`, priority: 1 },
  { type: 'relay', relayUrl: `ws://127.0.0.1:${wire.port}`, serverId: 'native_fixture', hostEncPubJwk: keys.publicJwk, priority: 30 },
] };
const relayLink = `yuri://connect?v=2&p=${Buffer.from(JSON.stringify(relayPayload)).toString('base64url')}`;
function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${command} failed (${code})`)));
  });
}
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
  await run('xcrun', ['swiftc', '-swift-version', '5', '-emit-library', '-emit-module', '-module-name', 'NativeShell', path.join(temporary, 'NativeShell.swift'), '-o', path.join(temporary, 'libNativeShell.dylib')]);
  // The production value type is shared. Only persistence is replaced: this test never writes Keychain.
  const store = await readFile(path.join(root, 'ios/ConnectionStore.swift'), 'utf8');
  const desktop = await readFile(path.join(root, 'ios/RemoteDesktopBridge.swift'), 'utf8');
  const desktopContract = desktop.slice(desktop.indexOf('enum RemoteDesktopWireMessage'), desktop.indexOf('/// A deadline'));
  // Keep every production store method, including editor/version/replacement logic;
  // substitute ONLY the Keychain initializer and persistence sink with memory.
  function substitute(source, start, end, replacement) {
    const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
    if (from < 0 || to < from) throw new Error('Production ConnectionStore fixture boundary changed');
    return source.slice(0, from) + replacement + source.slice(to);
  }
  let fixtureStore = store.replace('import Security\n', '');
  fixtureStore = substitute(fixtureStore, '    init() throws {', '    var selected:', `    var saved = 0
    var failNextWrite = false
    private(set) var persisted = Data()
    init() throws { state = State() }
`);
  fixtureStore = substitute(fixtureStore, '    private func persist(_ data: Data) throws {', '    func save(', `    private func persist(_ data: Data) throws {
        if failNextWrite { failNextWrite = false; throw ConnectionEditorFailure.storage }
        persisted = data
    }
`);
  const saveStart = fixtureStore.indexOf('    func save('), saveEnd = fixtureStore.indexOf('    func editor(', saveStart);
  if (saveStart < 0 || saveEnd < saveStart) throw new Error('Production save/editor fixture boundary changed');
  const saveBody = fixtureStore.slice(saveStart, saveEnd);
  if (saveBody.split('try commit(next)').length !== 2) throw new Error('Production save commit boundary changed');
  fixtureStore = fixtureStore.slice(0, saveStart) + saveBody.replace('try commit(next)', 'try commit(next); saved += 1') + fixtureStore.slice(saveEnd);
  if (/\b(?:SecItem\w*|kSec\w*)\b|import Security/.test(fixtureStore)) throw new Error('Synthetic fixture must contain no Keychain operations');
  await writeFile(path.join(temporary, 'StoreFixture.swift'), fixtureStore + '\n' + desktopContract);
  await writeFile(path.join(temporary, 'Check.swift'), `
import Foundation
import NativeShell
final class ProbeProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var started = false
    private static var stopped = false
    static var slowStarted: Bool { lock.withLock { started } }
    static var slowStopped: Bool { lock.withLock { stopped } }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let url = request.url, url.scheme == "https", url.port == 8443, url.path == "/health",
              url.host?.hasSuffix(".example.invalid") == true, url.query == nil, request.httpMethod == "GET",
              request.httpBody == nil, request.value(forHTTPHeaderField: "Authorization") == nil,
              request.value(forHTTPHeaderField: "Cookie") == nil else {
            fatalError("Probe did not use an anonymous request on the exact HTTPS candidate")
        }
        let status: Int
        let headers: [String: String]
        let body: String
        switch url.host {
        case "slow.example.invalid":
            Self.lock.withLock { Self.started = true }; return
        case "offline.example.invalid":
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet)); return
        case "certificate.example.invalid":
            client?.urlProtocol(self, didFailWithError: URLError(.serverCertificateUntrusted)); return
        case "forbidden.example.invalid":
            status = 403; headers = ["Content-Type": "text/html"]; body = "<html>Forbidden</html>"
        case "redirect.example.invalid":
            status = 302; headers = ["Location": "https://unadvertised.example.invalid:8443/health"]; body = ""
        case "mismatch.example.invalid", "trusted.example.invalid":
            let serverID = url.host == "trusted.example.invalid" ? "native_fixture" : "other_fixture"
            status = 200; headers = ["Content-Type": "application/json"]
            body = #"{"status":"ok","serverId":"\\#(serverID)"}"#
        default:
            fatalError("Probe contacted an origin other than the advertised candidate")
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {
        if request.url?.host == "slow.example.invalid" { Self.lock.withLock { Self.stopped = true } }
    }
}
@main struct Check {
    @MainActor static func main() async throws {
        let app = NshAppView(), store = try ConnectionStore()
        let bridge = RuntimeBridge(app: app, store: store, httpsProbeProtocol: ProbeProtocol.self)
        bridge.setForeground(true)
        let origin = CommandLine.arguments[1]
        func call(_ name: String, _ args: [String: Any]) async throws -> Any? { try await app.handlers[name]!(args) }
        func require(_ value: Bool, _ label: String) throws { if !value { throw NativeFailure.message(label) } }
        func eventually(_ label: String, _ predicate: () -> Bool) async throws {
            let deadline = Date().addingTimeInterval(5)
            while !predicate() && Date() < deadline { try await Task.sleep(nanoseconds: 20_000_000) }
            try require(predicate(), label)
        }
        func rejected(_ name: String, _ args: [String: Any]) async throws {
            do { _ = try await call(name, args) } catch { return }
            throw NativeFailure.message("Expected rejection: \\(args["path"] ?? name)")
        }
        _ = try await call("connection.connect", ["url": origin, "password": "fixture-password"])
        try require(store.saved == 1, "validated connection was not saved")
        let savedID = store.selected!.id
        func networkCount() async throws -> Int {
            let (data, response) = try await URLSession.shared.data(from: URL(string: origin + "/fixture-audit")!)
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  let body = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let count = body["requests"] as? Int else { throw NativeFailure.message("Invalid synthetic network audit") }
            return count
        }
        func editorRejected(_ code: ConnectionEditorFailure, _ method: String, _ args: [String: Any]) async throws {
            do { _ = try await call(method, args) }
            catch let failure as ConnectionEditorFailure { try require(failure == code, "Incorrect editor failure code"); return }
            throw NativeFailure.message("Expected editor rejection")
        }
        var editorInvalidations = 0
        bridge.onInvalidate = { _ in editorInvalidations += 1 }
        let original = store.selected!, oldVersion = try store.editor(savedID)["version"] as! String
        let stillCurrent = try bridge.resourceTransport()
        let beforeMetadataNetwork = try await networkCount()
        _ = try await call("connection.rename", ["id": savedID, "version": oldVersion, "label": "Renamed offline"])
        let renamed = store.selected!, renamedVersion = try store.editor(savedID)["version"] as! String
        try require(renamed.label == "Renamed offline" && renamed.id == original.id && renamed.url == original.url && renamed.token == original.token && renamed.relay == original.relay && renamed.lastUsedAt == original.lastUsedAt, "Rename changed authorization, candidate, identity or recency")
        let afterRenameNetwork = try await networkCount()
        try require(afterRenameNetwork == beforeMetadataNetwork && editorInvalidations == 0 && stillCurrent.isCurrent(), "Rename made a network request or invalidated the runtime")
        _ = try await call("connection.edit", ["id": savedID, "version": renamedVersion, "label": "Edited offline", "url": origin])
        let editedVersion = try store.editor(savedID)["version"] as! String
        let edited = store.selected!, durableBeforeFailures = store.persisted
        let editorPublic = try store.editor(savedID)
        try require(editorPublic["token"] == nil && editorPublic["relay"] == nil, "Editor exposed credentials or trust anchors")
        try await editorRejected(.pairingRequired, "connection.edit", ["id": savedID, "version": editedVersion, "label": "Must not save", "url": "https://new-origin.example.invalid"])
        try await editorRejected(.stale, "connection.rename", ["id": savedID, "version": oldVersion, "label": "Stale name"])
        try await editorRejected(.stale, "connection.edit", ["id": savedID, "version": renamedVersion, "label": "Stale candidate", "url": origin])
        try await editorRejected(.stale, "connection.connect", ["id": savedID, "version": oldVersion, "label": "Stale authorization", "url": origin, "password": "fixture-password"])
        try await editorRejected(.pairingRequired, "connection.connect", ["id": savedID, "version": editedVersion, "label": "Unauthorized origin", "url": "https://new-origin.example.invalid"])
        let afterRejectNetwork = try await networkCount()
        try require(afterRejectNetwork == beforeMetadataNetwork && editorInvalidations == 0 && store.persisted == durableBeforeFailures && stillCurrent.isCurrent(), "Local edit/rejection contacted a server, invalidated the runtime or changed storage")
        store.failNextWrite = true
        try await editorRejected(.storage, "connection.connect", ["id": savedID, "version": editedVersion, "label": "Failed reauthorization", "url": origin, "password": "fixture-password"])
        let afterFailedReauthNetwork = try await networkCount()
        try require(afterFailedReauthNetwork == afterRejectNetwork + 2, "Reauthorization did not use independent sign-in and access validation exactly once")
        try require(store.persisted == durableBeforeFailures && store.selected?.id == savedID && store.selected?.label == edited.label && store.selected?.token == edited.token && store.selected?.url == edited.url && store.selected?.editorVersion == edited.editorVersion && editorInvalidations == 0 && stillCurrent.isCurrent(), "Failed replacement changed the old durable/in-memory credentials or live runtime")
        let replacement = try await call("connection.connect", ["id": savedID, "version": editedVersion, "label": "Reauthorized", "url": origin, "password": "fixture-password"]) as? [String: Any]
        try require(store.selected?.id == savedID && store.selected?.label == "Reauthorized" && store.selected?.lastUsedAt == original.lastUsedAt && store.selected?.editorVersion != edited.editorVersion && replacement?["runtimeInvalidated"] as? Bool == true && editorInvalidations == 1 && !stillCurrent.isCurrent(), "Successful replacement failed stable identity, selection, revision or single invalidation")
        let durableReplacement = try JSONDecoder().decode(ConnectionEditorRecords.self, from: store.persisted)
        try require(durableReplacement.selected == savedID && durableReplacement.connections.count == 1, "Replacement lost selected ID or changed record count")
        let snapshot = try JSONSerialization.data(withJSONObject: store.snapshot)
        try require(!String(decoding: snapshot, as: UTF8.self).contains("yuri_client"), "snapshot exposed credential")
        let legacy = try JSONDecoder().decode(SavedConnection.self, from: JSONEncoder().encode(store.selected!))
        try require(legacy.relay == nil, "legacy direct connection did not decode")
        let authorized = try await call("runtime.request", ["path": "/api/config/settings"]) as? [String: Any]
        try require((authorized?["body"] as? [String: Any])?["authorized"] as? Bool == true, "missing bearer")
        func verifyRemote(_ label: String) async throws {
            let lease = try RuntimeHostScope(bridge.snapshot["runtimeScope"])
            let scope = lease.publicValue
            let target = ["hubId": "fixture-hub", "hostId": "fixture-host", "instanceId": "fixture-instance", "scopeGeneration": "fixture-scope"]
            let args: [String: Any] = ["expectedHost": scope, "remoteTarget": target, "path": "/api/session?directory=%2Fremote", "method": "POST", "body": ["title": "remote"]]
            let response = try await call("runtime.remoteRequest", args) as? [String: Any]
            try require(response?["status"] as? Int == 200 && (response?["body"] as? [String: Bool])?["verified"] == true, "Remote wire mismatch: \\(label)")
            let side = try await call("runtime.remoteRequest", args.merging(["path": "/api/session/side/generate", "body": ["prompt": "Question"]]) { _, new in new }) as? [String: Any]
            try require((side?["body"] as? [String: [String: String]])?["data"]?["text"] == "Remote answer", "Remote BTW mismatch: \\(label)")
            let upload = try await bridge.uploadStagedAttachment(lease, target, Data("remote attachment".utf8), "附件 #.txt", "text/plain")
            try require((upload["uri"] as? String)?.removingPercentEncoding == "file:///fixture/附件 #.txt", "Remote upload did not return its Host URI")
            for field in ["hubId", "instanceId", "scopeGeneration"] {
                var changed = target
                changed[field] = "old"
                try await rejected("runtime.remoteRequest", args.merging(["remoteTarget": changed]) { _, new in new })
            }
            var legacy = target
            legacy.removeValue(forKey: "scopeGeneration")
            try await rejected("runtime.remoteRequest", args.merging(["remoteTarget": legacy]) { _, new in new })
            legacy["hostId"] = "legacy-host"
            let legacyResponse = try await call("runtime.remoteRequest", ["expectedHost": scope, "remoteTarget": legacy, "path": "/summaries"]) as? [String: Any]
            try require((legacyResponse?["body"] as? [String: Bool])?["legacy"] == true, "Legacy scope compatibility failed")
            try await rejected("runtime.remoteRequest", args.merging(["headers": ["Authorization": "override"]]) { _, new in new })
            for path in ["/api/hosts/fixture-host/api/session", "/api/%2e%2e/projects", "/api/%61uth/session", "//fixture.invalid/api/session"] {
                try await rejected("runtime.remoteRequest", args.merging(["path": path]) { _, new in new })
            }
            try await rejected("runtime.request", ["path": "/api/hosts/fixture-host/api/session", "expectedHost": scope])
            let reference: [String: Any] = ["path": "/api/hosts/fixture%3Aoffline/projects/remote-fixture", "expectedHost": scope, "method": "DELETE"]
            let closed = try await call("runtime.request", reference) as? [String: Any]
            try require((closed?["body"] as? [String: Bool])?["removed"] == true, "Hub project removal failed: \\(label)")
            try await rejected("runtime.request", reference.merging(["method": "PATCH"]) { _, new in new })
            try await rejected("runtime.request", reference.merging(["path": "/api/hosts/fixture%3Aoffline/projects/remote-fixture/api/session"]) { _, new in new })
            let key = "remote-global:" + label
            _ = try await call("runtime.stream", ["path": "/api/global/event", "key": key, "expectedHost": scope])
            try await eventually("Remote stream did not emit: \\(label)") {
                app.events.contains { $0.1["key"] as? String == key && ($0.1["data"] as? String)?.contains("remote-stream") == true }
            }
            _ = try await call("runtime.stop", ["key": key, "expectedHost": scope])
        }
        try await verifyRemote("direct")
        let file = try await call("runtime.request", ["path": "/api/fs/read?path=fixture"]) as? [String: Any]
        try require(file?["body"] as? String == "native fixture 文本", "file response was not text")
        let uploadScope = try RuntimeHostScope(bridge.snapshot["runtimeScope"])
        let attachment = try await bridge.uploadStagedAttachment(uploadScope, nil, Data("attachment fixture".utf8), "附件 #.txt", "text/plain")
        try require((attachment["uri"] as? String)?.removingPercentEncoding == "file:///fixture/附件 #.txt", "invalid Host file URI")
        func verifyResources(_ label: String) async throws {
            let transport = try bridge.resourceTransport()
            let range = try bridge.resourceMediaTransport(expectedHost: RuntimeHostScope(bridge.snapshot["runtimeScope"]))
            let media = try await range("/fixture/录音 + clip.mp3", 1_048_576, 2_097_151)
            try require(media.status == 206 && media.mime == "audio/mpeg" && media.range == "bytes 1048576-2097151/31457280"
                && media.etag == "\\\"audio-fixture\\\"" && media.data == Data(repeating: 73, count: 1_048_576), "media range failed: \\(label)")
            let target = ["hubId": "fixture-hub", "hostId": "fixture-host", "instanceId": "fixture-instance", "scopeGeneration": "fixture-scope"]
            let (remote, remoteRange) = try await bridge.remoteResourceMediaTransport(expectedHost: RuntimeHostScope(bridge.snapshot["runtimeScope"]), input: target, directory: "/fixture")
            let stat = try await remote.read("/api/fs/stat?path=%2Ffixture%2F%E5%BD%95%E9%9F%B3%20%2B%20clip.mp3", 64 * 1024)
            let remoteMedia = try await remoteRange("/fixture/录音 + clip.mp3", 1_048_576, 2_097_151)
            try require(stat.status == 200 && remoteMedia.status == 206 && remoteMedia.data == media.data && remoteMedia.etag == media.etag, "remote media range failed: \\(label)")
            let htmlRoute = try ResourceWebPreviewScope.remoteFileRoute("/api/fs/serve/fixture/report.html", directory: "/fixture")
            let html = try await remote.read(htmlRoute, 1024)
            try require(html.status == 200 && html.mime.hasPrefix("text/html") && String(decoding: html.data, as: UTF8.self) == "<p>remote-only preview</p>", "remote HTML bytes failed: \\(label)")
            let receipt = try RuntimeHostScope(bridge.snapshot["runtimeScope"])
            let remoteIcon = try await bridge.readRemoteProjectIcon(expectedHost: receipt, input: target, path: "/api/projects/fixture-project/icon?v=123", limit: 1024)
            try require(remoteIcon.0 == 200 && remoteIcon.1 == "image/svg+xml" && String(decoding: remoteIcon.2, as: UTF8.self).contains("remote icon"), "remote icon failed: \\(label)")
            let gui = try bridge.guiPluginPreviewCapture(expectedHost: receipt, remote: target, directory: "/fixture")
            let bundle = try await gui.readGui(receipt, GuiPluginPreviewRequest(["method": "GET", "route": "/api/plugin/gui?id=fixture-plugin"]), 1024)
            try require(bundle.status == 200 && String(decoding: bundle.data, as: UTF8.self).contains("remote GUI fixture"), "remote GUI bundle failed: \\(label)")
            let value = try await transport.read("/api/fs/serve/fixture/neutral.txt", 1024)
            try require(value.status == 200 && String(decoding: value.data, as: UTF8.self) == "neutral resource 文本", "resource bearer/body failed: \\(label)")
            let imageStat = try await transport.read("/api/fs/stat?path=%2Fprivate%2Fvar%2Ffolders%2Ffixture%2Fread%20screenshot.png", 1024)
            let image = try await transport.read("/api/fs/serve/private/var/folders/fixture/read%20screenshot.png", 1024)
            let imageMetadata = try JSONSerialization.jsonObject(with: imageStat.data) as? [String: Any]
            try require(imageStat.status == 200 && imageMetadata?["size"] as? Int == image.data.count && image.status == 200
                && image.mime == "image/png" && image.data.starts(with: [137, 80, 78, 71]), "outside-project read image failed: \\(label)")
            let redirect = try await transport.read("/api/fs/serve/fixture/redirect", 1024)
            try require(redirect.status == 302, "resource followed redirect: \\(label)")
            let icon = try await transport.read("/api/projects/synthetic%20project/icon?v=123", 1024)
            try require(icon.status == 200 && icon.mime.hasPrefix("image/svg+xml") && String(decoding: icon.data, as: UTF8.self).hasPrefix("<svg"), "project icon bearer/body failed: \\(label)")
            for endpoint in ["/api/fs/serve/fixture/declared-large", "/api/fs/serve/fixture/chunked-large", "/api/config/settings", "/api/fs/serve/%2e%2e/auth/session", "/api/projects/p/icon", "/api/projects/a%2Fb/icon?v=1", "/api/projects/p/icon?v=1&url=https://fixture.invalid"] {
                do { _ = try await transport.read(endpoint, 1024) } catch { continue }
                throw NativeFailure.message("resource failed to enforce path/byte bound: \\(label)")
            }
        }
        try await verifyResources("direct")
        let capturedResource = try bridge.resourceTransport()
        let staleResource = Task { try await capturedResource.read("/api/fs/serve/fixture/slow", 1024) }
        try await Task.sleep(nanoseconds: 30_000_000)
        var invalidations = 0
        bridge.onInvalidate = { _ in invalidations += 1 }
        _ = try await call("connection.select", ["id": savedID])
        do { _ = try await staleResource.value; throw NativeFailure.message("Stale resource was accepted") } catch is CancellationError {} catch { try require(!capturedResource.isCurrent(), "Resource scope remained current") }
        try require(!capturedResource.isCurrent() && invalidations == 1, "Resource invalidation hook failed")
        for endpoint in ["/api/plain", "/api/redirect", "/api/fs/read?html", "/api/fs/read?oversized", "/api/client-auth/clients", "/api/auth/reset", "/api/%63lient-auth/clients", "/api/../auth/session", "/api/%2e%2e/auth/session", "/api/%252e%252e/auth/session", "//example.invalid/api/config/settings"] {
            try await rejected("runtime.request", ["path": endpoint])
        }
        let stale = Task { try await call("runtime.request", ["path": "/api/config/settings?slow"]) }
        try await Task.sleep(nanoseconds: 30_000_000)
        _ = try await call("connection.select", ["id": savedID])
        do { _ = try await stale.value; throw NativeFailure.message("Stale request was accepted") } catch is CancellationError {}
        do { _ = try await bridge.uploadStagedAttachment(uploadScope, nil, Data("stale".utf8), "stale.txt", "text/plain"); throw NativeFailure.message("Stale upload was accepted") } catch RuntimeHostScopeFailure.stale {}
        let pendingConnect = Task { try await call("connection.connect", ["url": origin, "password": "slow-fixture"]) }
        try await Task.sleep(nanoseconds: 30_000_000)
        _ = try await call("connection.select", ["id": savedID])
        do { _ = try await pendingConnect.value; throw NativeFailure.message("Stale connect was accepted") } catch is CancellationError {}
        try require(store.saved == 1, "stale connect changed persistence")
        let directStreamScope = try RuntimeHostScope(bridge.snapshot["runtimeScope"])
        _ = try await call("runtime.stream", ["path": "/api/event?directory=%2Fold", "key": "chat", "mode": "sse", "ownerID": "old", "expectedHost": directStreamScope.publicValue])
        try await Task.sleep(nanoseconds: 30_000_000)
        _ = try await call("runtime.stream", ["path": "/api/event?directory=%2Fnew", "key": "chat", "mode": "sse", "ownerID": "new", "expectedHost": directStreamScope.publicValue])
        try await eventually("replacement stream did not emit", { app.events.contains { ($0.1["data"] as? String)?.contains("new") == true } })
        try require(!app.events.contains { ($0.1["data"] as? String)?.contains("old") == true }, "replaced stream emitted stale data")
        try require(app.events.contains { ($0.1["data"] as? String)?.contains("new") == true }, "replacement stream did not emit: \\(app.events)")
        func relayUpgradeCount() async throws -> Int {
            let (data, response) = try await URLSession.shared.data(from: URL(string: origin + "/fixture-audit")!)
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  let body = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let count = body["relayUpgrades"] as? Int else { throw NativeFailure.message("Invalid synthetic relay audit") }
            return count
        }
        bridge.stop()
        try await rejected("connection.connect", ["pairingLink": CommandLine.arguments[2]])
        try require(store.saved == 1, "rejected legacy pairing mutated saved connections")
        try require(try await relayUpgradeCount() == 0, "rejected legacy pairing dialed Relay")
        let relayConfig = try JSONSerialization.jsonObject(with: Data(CommandLine.arguments[3].utf8)) as! [String: Any]
        let savedRelay = RelayConfiguration(
            relayUrl: relayConfig["relayUrl"] as! String,
            serverId: relayConfig["serverId"] as! String,
            hostEncPubJwk: relayConfig["hostEncPubJwk"] as! [String: String]
        )
        try store.save(url: URL(string: "https://relay.invalid")!, token: CommandLine.arguments[4], label: "Relay fixture", relay: savedRelay)
        let relayID = store.selected!.id
        _ = try await call("connection.select", ["id": relayID])
        let preservedRecords = try JSONDecoder().decode(ConnectionEditorRecords.self, from: store.persisted)
        try require(preservedRecords.connections.count == 2 && preservedRecords.connections.contains { $0.id == savedID } && preservedRecords.selected == relayID, "Saved Relay connection discarded the saved direct connection")
        try require(store.selected?.relay?.serverId == "native_fixture", "relay metadata not persisted")
        try require(store.selected?.publicValue["transport"] as? String == "relay", "relay metadata missing transport")
        let persistedRelay = try JSONDecoder().decode(SavedConnection.self, from: JSONEncoder().encode(store.selected!))
        try require(persistedRelay.relay == store.selected?.relay, "relay trust anchor did not round-trip")
        let relayFile = try await call("runtime.request", ["path": "/api/fs/read?path=fixture"]) as? [String: Any]
        try require(relayFile?["body"] as? String == "native fixture 文本", "relay file text failed")
        try require(try await relayUpgradeCount() == 1, "Saved Relay tunnel was not reused for subsequent runtime requests")
        try await verifyRemote("relay")
        let relayUploadScope = try RuntimeHostScope(bridge.snapshot["runtimeScope"])
        _ = try await bridge.uploadStagedAttachment(relayUploadScope, nil, Data("relay attachment".utf8), "附件 #.txt", "text/plain")
        try await verifyResources("relay")
        app.events.removeAll()
        let relayStreamScope = try RuntimeHostScope(bridge.snapshot["runtimeScope"])
        func discover(_ scope: RuntimeHostScope) async throws -> Any? {
            try await call("connection.trustedHTTPSOrigin", ["expectedHost": scope.publicValue])
        }
        let trusted = try await discover(relayStreamScope)
        try require(trusted as? String == "https://trusted.example.invalid:8443", "trusted origin missing")
        for expected in ["host_mismatch", "invalid_url", "invalid_url"] {
            do { _ = try await discover(relayStreamScope); throw NativeFailure.message("invalid origin accepted") }
            catch let error as NativeFailure { try require(error.localizedDescription == expected, "wrong origin rejection") }
        }
        let legacyOrigin = try await discover(relayStreamScope)
        try require(legacyOrigin is NSNull, "legacy LAN candidate must not become trusted")
        do { _ = try await discover(relayStreamScope); throw NativeFailure.message("expired authorization accepted") }
        catch let error as NativeFailure { try require(error.localizedDescription == "auth_required", "authorization failure hidden") }
        func probe(_ scope: RuntimeHostScope) async throws -> Any? {
            try await call("connection.probeTrustedHTTPS", ["expectedHost": scope.publicValue])
        }
        let beforeProbe = store.persisted
        let reachable = try await probe(relayStreamScope)
        try require(reachable as? String == "reachable", "verified Host was not reachable")
        let noCandidate = try await probe(relayStreamScope)
        try require(noCandidate is NSNull, "legacy candidate was probed")
        let unreachable = try await probe(relayStreamScope)
        try require(unreachable as? String == "unreachable", "network failure was not identified")
        for expected in ["auth_required", "host_mismatch", "host_unavailable", "host_unavailable", "auth_required"] {
            do { _ = try await probe(relayStreamScope); throw NativeFailure.message("invalid probe accepted") }
            catch let error as NativeFailure { try require(error.localizedDescription == expected, "wrong probe rejection") }
        }
        try require(store.persisted == beforeProbe, "HTTPS probe wrote credentials or switched the saved transport")
        _ = try await call("runtime.stream", ["path": "/api/event?directory=%2Funicode", "key": "chat", "mode": "sse", "ownerID": "unicode", "expectedHost": relayStreamScope.publicValue])
        try await eventually("relay chunked UTF-8 SSE did not emit", { app.events.contains { ($0.1["data"] as? String)?.contains("原生 Relay 😀") == true } })
        try require(app.events.contains { ($0.1["data"] as? String)?.contains("原生 Relay 😀") == true }, "relay chunked UTF-8 SSE failed")
        let pendingProbe = Task { try await probe(relayStreamScope) }
        try await eventually("HTTPS probe did not reach URLSession", { ProbeProtocol.slowStarted })
        _ = try await call("connection.select", ["id": relayID])
        do { _ = try await pendingProbe.value; throw NativeFailure.message("probe from a retired lease completed") }
        catch is CancellationError {}
        try await eventually("retiring the lease did not cancel the HTTPS probe", { ProbeProtocol.slowStopped })
        do { _ = try await discover(relayStreamScope); throw NativeFailure.message("retired origin lease accepted") }
        catch RuntimeHostScopeFailure.stale {}
        do { _ = try await probe(relayStreamScope); throw NativeFailure.message("retired probe lease accepted") }
        catch RuntimeHostScopeFailure.stale {}
        let currentOrigin = try await discover(RuntimeHostScope(bridge.snapshot["runtimeScope"]))
        try require(currentOrigin as? String == "https://trusted.example.invalid:8443", "origin not read after reconnect")
        let reconnected = try await call("runtime.request", ["path": "/api/config/settings"]) as? [String: Any]
        try require((reconnected?["body"] as? [String: Any])?["authorized"] as? Bool == true, "relay reconnect failed")
        bridge.stop()
        print("Native bridge passed: direct and saved Relay auth, remote targets and scope generations, stale scopes, attachments, SSE, authorized media ranges, resource limits and redirects; legacy pairing rejected, trusted HTTPS discovery and anonymous reachability")
    }
}
`);
  await run('xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library', '-I', temporary, '-L', temporary, '-lNativeShell', '-Xlinker', '-rpath', '-Xlinker', temporary, path.join(root, 'ios/PasskeyPolicy.swift'), path.join(root, 'ios/RuntimeHostScope.swift'), path.join(root, 'ios/AttachmentUploadPolicy.swift'), path.join(root, 'ios/AttachmentReceiptJournal.swift'), path.join(root, 'ios/VoiceRecognitionCore.swift'), path.join(root, 'ios/VoiceRecognitionRuntime.swift'), path.join(root, 'ios/VolcengineTTS.swift'), path.join(root, 'ios/RuntimeBridge.swift'), path.join(root, 'ios/SessionMessageStream.swift'), path.join(root, 'ios/SessionMessageStreamDirect.swift'), path.join(root, 'ios/connection-editor.swift'), path.join(root, 'ios/ResourceWebPreviewBridge.swift'), path.join(root, 'ios/GuiPluginPreviewBridge.swift'), path.join(root, 'ios/GuiPluginDeviceBridge.swift'), path.join(root, 'ios/GuiPluginResourceResolver.swift'), path.join(root, 'ios/GuiPluginRuntime.swift'), path.join(root, 'ios/GuiNetworkWire.swift'), path.join(root, 'ios/GuiNetworkGateway.swift'), path.join(root, 'ios/GuiNetworkLease.swift'), path.join(root, 'ios/RelayTunnel.swift'), path.join(root, 'ios/TerminalBridge.swift'), path.join(root, 'ios/TerminalTransport.swift'), path.join(temporary, 'StoreFixture.swift'), path.join(temporary, 'Check.swift'), '-o', path.join(temporary, 'check')]);
  const savedRelayJson = JSON.stringify({ relayUrl: `ws://127.0.0.1:${wire.port}`, serverId: 'native_fixture', hostEncPubJwk: keys.publicJwk });
  await run(path.join(temporary, 'check'), [`http://127.0.0.1:${server.address().port}`, relayLink, savedRelayJson, credential]);
  if (!passwordIssued) throw new Error('Password endpoint did not receive required client-token issuance fields');
  if (directAttachments !== 2 || remoteAttachments !== 2) throw new Error('Attachment upload did not satisfy direct/Relay target and integrity contracts');
  if (redemptions !== 0) throw new Error(`Legacy pairing redeem must never be called; observed ${redemptions}`);
} finally {
  wire.stop(true);
  for (const socket of sockets) socket.destroy();
  blackhole.close();
  server.close();
  await rm(temporary, { recursive: true, force: true });
}
