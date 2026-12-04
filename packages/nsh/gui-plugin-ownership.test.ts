import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it.skipIf(process.platform !== 'darwin')('exact native tickets and pending stream retirement preserve the newer same-scope owner', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const temporary = mkdtempSync(path.join(process.env.OPENCODE_TMP_DIR || tmpdir(), 'gui-plugin-ownership-'));
  try {
    const source = path.join(temporary, 'Fixture.swift'), binary = path.join(temporary, 'fixture');
    writeFileSync(source, `import Foundation
@main struct Fixture {
 @MainActor static func main() async throws {
  let scope = RuntimeHostScope(hostID:"synthetic-host", lease:UUID())
  let resource = ResourceWebPreviewTransport(readFile:{ _,_ in ResourceWebPreviewResponse(status:200,mime:"text/html",data:Data()) },isCurrent:{true})
  let capture: (RuntimeHostScope) throws -> GuiPluginPreviewCapture = { expected in
   precondition(expected == scope)
   return GuiPluginPreviewCapture(expectedHost:scope,isCurrent:{$0 == scope},resource:resource,
    readAsset:{_,_ in ResourceWebPreviewResponse(status:200,mime:"text/html",data:Data())},
    labels:GuiPluginPreviewLabels(loading:"synthetic",failed:"synthetic",back:"synthetic",close:"synthetic",retry:"synthetic"))
  }
  func intent(_ owner:String) -> [String:Any] { ["owner":owner,"expectedHost":scope.publicValue,"sessionId":"s","directory":"/work","path":"a.report"] }
  func close(_ owner:String) -> [String:Any] { ["owner":owner,"expectedHost":scope.publicValue] }
  let ownership = GuiPluginPreviewOwnership()
  func page(_ owner: String) -> [String:Any] { ["owner":owner,"expectedHost":scope.publicValue,"kind":"page","key":"[\\"plugin\\",\\"page\\"]"] }
  func catalog(_ owner: String, inventoryOnly: Bool) -> [String:Any] { ["owner":owner,"expectedHost":scope.publicValue,"kind":"catalog","inventoryOnly":inventoryOnly] }
  var networkEvents: [String] = []
  let networkCapture: (RuntimeHostScope) throws -> GuiPluginPreviewCapture = { expected in
   var captured = try capture(expected)
   captured.acquireNetwork = {
    let number = networkEvents.filter { $0.hasPrefix("acquire") }.count + 1
    networkEvents.append("acquire-\\(number)")
    return GuiNetworkLease(port:1080) { networkEvents.append("release-\\(number)") }
   }
   return captured
  }
  let inventory = try ownership.begin(catalog("inventory", inventoryOnly:true),capture:networkCapture)
  let unused = try await ownership.acquireNetwork(for:inventory,current:{true})
  precondition(unused == nil && networkEvents.isEmpty)
  precondition(ownership.startClosing(inventory)); precondition(ownership.retire(inventory))
  let a = try ownership.begin(catalog("A", inventoryOnly:false),capture:networkCapture)
  let aLease = try await ownership.acquireNetwork(for:a,current:{true})
  precondition(aLease?.port == 1080 && networkEvents == ["acquire-1"])
  precondition(ownership.startClosing(a))
  do { _ = try ownership.begin(page("B"),capture:networkCapture); fatalError("B opened before A retirement") } catch GuiPluginPreviewFailure.busy {}
  precondition(aLease?.port == 1080)
  precondition(ownership.retire(a))
  precondition(aLease?.port == nil)
  let b = try ownership.begin(page("B"),capture:networkCapture)
  let bLease = try await ownership.acquireNetwork(for:b,current:{true})
  let lateA = try ownership.closing(close("A"),capture:capture); precondition(lateA == nil)
  precondition(!ownership.startClosing(a)); precondition(!ownership.retire(a)); precondition(ownership.matches(b))
  precondition(bLease?.port == 1080 && networkEvents == ["acquire-1", "release-1", "acquire-2"])
  let before = try ownership.closing(close("before"),capture:capture); precondition(before == nil)
  precondition(ownership.matches(b)); precondition(ownership.startClosing(b)); precondition(ownership.retire(b))
  precondition(networkEvents.last == "release-2")
  do { _ = try ownership.begin(page("before"),capture:capture); fatalError("close-before-present re-admitted") } catch GuiPluginPreviewFailure.stale {}
  let opening = try ownership.begin(intent("opening"),capture:capture)
  let exact = try ownership.closing(close("opening"),capture:capture)
  precondition(exact === opening); precondition(ownership.startClosing(opening)); precondition(ownership.retire(opening))
  let newer = try ownership.begin(intent("newer"),capture:capture)
  precondition(!ownership.matches(opening)); precondition(!ownership.startClosing(opening)); precondition(!ownership.retire(opening)); precondition(ownership.matches(newer))
  precondition(ownership.startClosing(newer)); precondition(ownership.retire(newer))

  var acquisition: CheckedContinuation<GuiNetworkLease, Error>?
  var acquiring: CheckedContinuation<Void, Never>?
  let delayed = try ownership.begin(page("delayed"),capture:{ expected in
   var captured = try capture(expected)
   captured.acquireNetwork = {
    try await withCheckedThrowingContinuation { acquisition = $0; acquiring?.resume(); acquiring = nil }
   }
   return captured
  })
  let delay = Task { @MainActor in
   do { _ = try await ownership.acquireNetwork(for:delayed,current:{true}); fatalError("accepted retired acquisition") }
   catch is CancellationError {} catch { fatalError("unexpected acquisition error") }
  }
  await withCheckedContinuation { acquiring = $0 }
  precondition(ownership.startClosing(delayed)); precondition(ownership.retire(delayed))
  let c = try ownership.begin(page("C"),capture:networkCapture)
  let cLease = try await ownership.acquireNetwork(for:c,current:{true})
  let lateLease = GuiNetworkLease(port:1080) { networkEvents.append("release-late") }
  acquisition?.resume(returning:lateLease)
  await delay.value
  precondition(lateLease.port == nil && cLease?.port == 1080 && ownership.matches(c))
  // A network lease whose port dropped to nil is released and replaced on retry.
  cLease?.update(nil)
  precondition(cLease?.port == nil)
  ownership.releaseStaleNetwork(for:c)
  let retriedLease = try await ownership.acquireNetwork(for:c,current:{true})
  precondition(retriedLease?.port == 1080 && retriedLease !== cLease)
  precondition(ownership.startClosing(c)); precondition(ownership.retire(c))
  precondition(networkEvents.suffix(5) == ["acquire-3", "release-late", "release-3", "acquire-4", "release-4"])

  var document = "old", requestTask = UUID(), oldStops = 0, newStops = 0
  let oldTask = requestTask
  var blocked: CheckedContinuation<Data?, Error>?
  var entered: CheckedContinuation<Void, Never>?
  let old = try GuiPluginPreviewStreamLease(GuiPluginPreviewByteStream(status:200,mime:"text/plain",read:{_ in
   try await withCheckedThrowingContinuation { blocked = $0; entered?.resume(); entered = nil }
  },cancel:{oldStops += 1}),check:{})
  var registry = ["1":old]
  let pending = Task { @MainActor in
   do { _ = try await old.next() } catch {
    old.retire(from:&registry,requestID:"1",document:"old",currentDocument:document,task:oldTask,currentTask:requestTask)
   }
  }
  await withCheckedContinuation { entered = $0 }
  old.stop(); registry.removeAll(); document = "new"; requestTask = UUID()
  let new = try GuiPluginPreviewStreamLease(GuiPluginPreviewByteStream(status:200,mime:"text/plain",read:{_ in Data("new".utf8)},cancel:{newStops += 1}),check:{})
  registry["1"] = new
  blocked?.resume(throwing:GuiPluginPreviewFailure.response)
  await pending.value
  precondition(registry["1"] === new && oldStops == 1 && newStops == 0)
  let bytes = try await new.next(); precondition(bytes == Data("new".utf8))
  new.stop()
  print("Exact GUI ownership regression passed")
 }
}`);
    const compiled = spawnSync('xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library', ...['RuntimeHostScope.swift', 'ResourceWebPreviewBridge.swift', 'GuiPluginPreviewBridge.swift', 'GuiNetworkWire.swift', 'GuiNetworkGateway.swift', 'GuiNetworkLease.swift', 'GuiPluginDeviceBridge.swift', 'GuiPluginResourceResolver.swift'].map(file => path.join(root, 'ios', file)), source, '-o', binary], { encoding: 'utf8', timeout: 60_000 });
    expect(compiled.status, compiled.stdout + compiled.stderr).toBe(0);
    const result = spawnSync(binary, [], { encoding: 'utf8', timeout: 10_000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('Exact GUI ownership regression passed');
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}, 75_000);
