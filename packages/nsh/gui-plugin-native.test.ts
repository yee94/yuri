import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));
function run(args: string[]) {
  const result = spawnSync('xcrun', args, { encoding: 'utf8', timeout: 60_000 });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result.stdout.trim();
}

it.skipIf(process.platform !== 'darwin')('Foundation lease rejects stale/closed/unsafe reads without a network or NSH engine', () => {
  const temporary = mkdtempSync(path.join(process.env.OPENCODE_TMP_DIR || tmpdir(), 'gui-plugin-foundation-'));
  try {
    const built = spawnSync('node', [path.join(root, 'scripts/build-gui-plugin-preview.mjs')], { encoding: 'utf8', timeout: 60_000 });
    expect(built.status, built.stdout + built.stderr).toBe(0);
    const source = path.join(temporary, 'Fixture.swift'), executable = path.join(temporary, 'fixture');
    writeFileSync(source, `import Foundation
@main struct Fixture {
 @MainActor static func main() async throws {
  let root = URL(fileURLWithPath:CommandLine.arguments[1], isDirectory:true)
  let production = try GuiPluginPreviewAssets(stagedDirectory:URL(fileURLWithPath:CommandLine.arguments[2], isDirectory:true))
  let productionEntry = try production.read("/index.html", limit:65536)
  precondition(String(data:productionEntry.data, encoding:.utf8)!.contains("startGuiPluginPreview"))
  let productionJS = try production.read("/assets/entry.js", limit:GuiPluginPreviewScope.limit)
  precondition(productionJS.data.count > 100000)
  let preferences = "yuri.inst.synthetic.gui-plugins.disabled"
  let nativeStore = try GuiPluginPreviewStorage(directory:root.appendingPathComponent("storage"), runtimeKey:"synthetic-host", preferenceKey:preferences)
  _ = try nativeStore.transact(["method":"set", "key":preferences, "value":"[\\"disabled\\"]"])
  let reloadedStore = try GuiPluginPreviewStorage(directory:root.appendingPathComponent("storage"), runtimeKey:"synthetic-host", preferenceKey:preferences)
  let persisted = try reloadedStore.transact(["method":"get", "key":preferences]) as? String
  precondition(persisted == "[\\"disabled\\"]")
  do { _ = try nativeStore.transact(["method":"set", "key":"yuri.gui-plugin.[\\"other-host\\",\\"plugin\\",\\"global\\",\\"count\\"]", "value":"{}"]); fatalError("cross Host store") } catch {}
  let assets = try GuiPluginPreviewAssets(directory:root, manifest:["/index.html":"text/html; charset=utf-8", "/assets/entry.js":"text/javascript"])
  let entry = try assets.read("/index.html", limit:1024)
  precondition(String(data:entry.data, encoding:.utf8)!.contains("synthetic-local-entry"))
  do { _ = try assets.read("/assets/missing.js", limit:1024); fatalError("invented missing asset") } catch {}
  do { _ = try GuiPluginPreviewAssets(directory:root, manifest:["/index.html":"text/html", "/assets/escape.js":"text/javascript"]); fatalError("allowed asset symlink escape") } catch {}
  let scope = RuntimeHostScope(hostID:"synthetic-host", lease:UUID())
  var count = 0, cancelled = 0
  let large = GuiPluginPreviewByteStream(status:200, mime:"application/json", read: { limit in
   precondition(limit == 65536)
   if count == 529 { return nil }
   count += 1; return Data(repeating:120, count:65536)
  }, cancel:{cancelled += 1})
  let stream = try GuiPluginPreviewStreamLease(large, check:{})
  var total = 0
  while let bytes = try await stream.next() { total += bytes.count; precondition(bytes.first == 120 && bytes.last == 120) }
  precondition(total == 529 * 65536 && total > 32 * 1024 * 1024 && cancelled == 1)
  stream.stop(); precondition(cancelled == 1)
  let rpc = try GuiPluginPreviewRequest(["method":"POST", "route":"/api/rpc/contract/read?location=opaque%20value", "headers":["content-type":"application/json", "x-opencode-directory":"/work"], "body":"{\\"input\\":{\\"exact\\":true}}"])
  precondition(rpc.method == "POST" && rpc.headers["x-opencode-directory"] == "/work")
  precondition(rpc.body == Data("{\\"input\\":{\\"exact\\":true}}".utf8))
  let intent = try GuiPluginPreviewIntent(["sessionId":"s", "directory":"/work", "path":"reports/a.report.json", "expectedHost":scope.publicValue, "owner":"owner-A"])
  let standalone = try GuiPluginPreviewIntent(["directory":"/work", "path":"reports/a.report.json", "expectedHost":scope.publicValue, "owner":"standalone"])
  precondition(standalone.sessionID == nil && standalone.json["sessionId"] == nil)
  let noMatch = GuiPluginPreviewMatch(); noMatch.finish(.success(false))
  let unmatched = try await noMatch.wait(); precondition(!unmatched)
  let cancelledMatch = GuiPluginPreviewMatch()
  cancelledMatch.finish(.failure(CancellationError()))
  do { _ = try await cancelledMatch.wait(); fatalError("cancelled preparation adopted late match") } catch is CancellationError {}
  cancelledMatch.finish(.success(true))
  do { _ = try await cancelledMatch.wait(); fatalError("late match replaced cancellation") } catch is CancellationError {}
  precondition(intent.path == "reports/a.report.json")
  func scoped(_ fields: [String: Any]) -> [String: Any] {
   fields.merging(["expectedHost":scope.publicValue, "owner":"apps-owner"], uniquingKeysWith:{a,_ in a})
  }
  let pageKey = ${JSON.stringify(JSON.stringify(['@scope/app/é', 'page\t\u001a😀']))}
  let page = try GuiPluginPreviewIntent(scoped(["kind":"page", "key":pageKey]))
  precondition(page.kind == .page(key:pageKey) && page.directory == nil && page.sessionID == nil)
  precondition(Set(page.json.keys) == ["kind", "key", "expectedHost", "owner"] && page.closedResult == ["closed":true])
  let file = try GuiPluginPreviewIntent(scoped(["kind":"file", "directory":"/work", "path":"file.html"]))
  precondition(file.kind == .file && file.json["kind"] as? String == "file" && intent.json["kind"] == nil)
  let inventory = try GuiPluginPreviewIntent(scoped(["kind":"catalog", "inventoryOnly":true]))
  precondition(inventory.inventoryOnly && inventory.directory == nil && inventory.json["inventoryOnly"] as? Bool == true)
  let full = try GuiPluginPreviewIntent(scoped(["kind":"catalog", "inventoryOnly":false, "directory":"/work"]))
  precondition(full.isCatalog && !full.inventoryOnly && full.json["directory"] as? String == "/work")
  let malformedIntents: [[String: Any]] = [
   ["kind":"catalog", "inventoryOnly":1], ["kind":"catalog"], ["kind":"catalog", "inventoryOnly":false, "key":pageKey],
   ["kind":"page", "key":pageKey, "path":"a"], ["kind":"page", "key":pageKey, "sessionId":"s"],
   ["kind":"page", "key":pageKey, "directory":NSNull()], ["kind":"page", "key":pageKey, "extra":true],
   ["kind":"page", "key":"[ \\"p\\", \\"q\\" ]"], ["kind":"page", "key":"[\\"p\\",\\" \\\\t\\"]"],
   ["kind":"page", "key":"[\\"p\\",\\"\\\\u0071\\"]"], ["kind":"page", "key":"[\\"\\",\\"q\\"]"],
   ["kind":NSNull(), "directory":"/work", "path":"a"], ["kind":true, "directory":"/work", "path":"a"],
   ["kind":"file", "directory":"/work", "path":"a", "key":pageKey], ["kind":"page", "key":pageKey, "context":NSNull()],
  ]
  for invalid in malformedIntents {
   do { _ = try GuiPluginPreviewIntent(scoped(invalid)); fatalError("accepted invalid Apps intent") } catch GuiPluginPreviewFailure.invalid {}
  }
  let app: [String: Any] = ["key":pageKey, "pluginId":"@scope/app/é", "title":"Page", "icon":"icon"]
  func catalog(_ apps: [[String: Any]], _ count: Any) -> [String: Any] {
   ["name":"catalog", "expectedHost":scope.publicValue, "apps":apps, "enabledPluginCount":count]
  }
  let result = try GuiPluginAppCatalog(catalog([app], 2), intent:full)
  precondition(result.json["enabledPluginCount"] as? Int == 2 && Set(result.json.keys) == ["apps", "enabledPluginCount"])
  let withExts = try GuiPluginAppCatalog(catalog([app], 2).merging(["fileExtensions":["eficy", "report.json"]]) { _,b in b }, intent:full)
  precondition((withExts.json["fileExtensions"] as? [String]) == ["eficy", "report.json"] && Set(withExts.json.keys) == ["apps", "enabledPluginCount", "fileExtensions"])
  let icons = [["providerID":"custom", "dark":"night", "light":"day"]]
  let withIcons = try GuiPluginAppCatalog(catalog([app], 1).merging(["providerIcons":icons]) { _,b in b }, intent:full)
  precondition((withIcons.json["providerIcons"] as? [[String:String]]) == icons)
  _ = try GuiPluginAppCatalog(catalog([], 9007199254740991 as Int64), intent:inventory)
  let malformedCatalogs = [catalog([app, app], 2), catalog([app], 0), catalog([], true), catalog([], 0.5),
   catalog([], -1), catalog([], 9007199254740992 as Int64), catalog([app.merging(["extra":true]) { a,_ in a }], 1),
   catalog([app.merging(["icon":NSNull()]) { _,b in b }], 1), catalog([app.merging(["pluginId":"@scope/app/e\\u{301}"]) { _,b in b }], 1),
   catalog([app.filter { $0.key != "title" }], 1), catalog([], 0).merging(["extra":true]) { a,_ in a },
   catalog([], 0).merging(["fileExtensions":["eficy"]]) { _,b in b },
   catalog([], 1).merging(["fileExtensions":["eficy", "eficy"]]) { _,b in b },
   catalog([], 1).merging(["fileExtensions":[".eficy"]]) { _,b in b },
   catalog([], 1).merging(["fileExtensions":["../eficy"]]) { _,b in b },
   catalog([], 0).merging(["expectedHost":RuntimeHostScope(hostID:scope.hostID, lease:UUID()).publicValue]) { _,b in b }]
  for invalid in malformedCatalogs {
   do { _ = try GuiPluginAppCatalog(invalid, intent:full); fatalError("accepted invalid catalog") } catch GuiPluginPreviewFailure.invalid {}
  }
  do { _ = try GuiPluginAppCatalog(catalog([], 1).merging(["fileExtensions":["eficy"]]) { _,b in b }, intent:inventory); fatalError("inventory returned fileExtensions") } catch GuiPluginPreviewFailure.invalid {}
  do { _ = try GuiPluginAppCatalog(catalog([app], 1), intent:inventory); fatalError("inventory returned apps") } catch GuiPluginPreviewFailure.invalid {}
  do { _ = try GuiPluginAppCatalog(catalog([], 0), intent:page); fatalError("page accepted catalog") } catch GuiPluginPreviewFailure.invalid {}
  for input in [["sessionId":"s", "directory":"/work", "path":"https://outside.invalid"], ["sessionId":"", "directory":"/work", "path":"a.report"]] {
    var scoped: [String:Any] = input; scoped["expectedHost"] = scope.publicValue; scoped["owner"] = "owner-A"
   do { _ = try GuiPluginPreviewIntent(scoped); fatalError("accepted invalid intent") } catch {}
  }
  let asset = try GuiPluginPreviewScope.asset(URL(string:"yuri-plugin://owner/assets/entry.js")!, owner:"owner")
  precondition(asset == "/assets/entry.js")
  for value in ["yuri-plugin://other/index.html", "yuri-plugin://owner/api/plugin/gui", "yuri-plugin://owner/assets/%252e.js", "yuri-plugin://owner/index.html?token=x"] {
   do { _ = try GuiPluginPreviewScope.asset(URL(string:value)!, owner:"owner"); fatalError("accepted invalid asset") } catch {}
  }
  for value in ["/api/config/settings", "/api/plugin/gui?apiKey=x", "/api/plugin/gui?%74oken=x", "/api/plugin/gui#x", "/api/%70lugin/gui", "https://outside.invalid/api/plugin"] {
   do { _ = try GuiPluginPreviewScope.request(["method":"GET", "route":value]); fatalError("accepted invalid request") } catch {}
  }
  var current = true, reads = 0
  let transport = ResourceWebPreviewTransport(readFile: { route, limit in
   reads += 1
   precondition(route == "/api/plugin/gui?id=synthetic")
   return ResourceWebPreviewResponse(status:200, mime:"application/json", data:Data("{}".utf8))
  }, isCurrent: { current })
  var activeScope = scope
  let admissionCurrent = { (expected: RuntimeHostScope) in current && expected == activeScope }
  let absent = GuiPluginPreviewLease(transport, expectedHost:scope, isCurrent:admissionCurrent)
  do { _ = try await absent.read(["method":"GET", "route":"/api/plugin"]); fatalError("pretended resource transport supports GUI") } catch GuiPluginPreviewFailure.unsupported {} 
  precondition(reads == 0)
  let lease = GuiPluginPreviewLease(transport, expectedHost:scope, isCurrent:admissionCurrent, readGui: { expectedHost, request, limit in
    precondition(expectedHost == scope); let value = try await transport.readFile(request.route, limit)
    return GuiPluginPreviewResponse(status:value.status, mime:value.mime, data:value.data)
  })
  _ = try await lease.read(["method":"GET", "route":"/api/plugin/gui?id=synthetic"])
  precondition(reads == 1)
  current = false
  do { _ = try await lease.read(["method":"GET", "route":"/api/plugin/gui?id=synthetic"]); fatalError("stale read") } catch {}
  current = true; activeScope = RuntimeHostScope(hostID:scope.hostID, lease:UUID())
  do { _ = try await lease.read(["method":"GET", "route":"/api/plugin/gui?id=synthetic"]); fatalError("accepted renewed same-Host lease") } catch {}
  activeScope = scope; lease.close(); lease.close()
  do { _ = try await lease.read(["method":"GET", "route":"/api/plugin/gui?id=synthetic"]); fatalError("closed read") } catch {}
  precondition(reads == 1)
  var responseHeaders = ["X-Yuri-File-Exists":"true"]
  let optional = GuiPluginPreviewLease(transport, expectedHost:scope, isCurrent:admissionCurrent, readGui: { _,_,_ in
   GuiPluginPreviewResponse(status:200,mime:"text/plain",data:Data(),headers:responseHeaders)
  })
  let empty = try await optional.read(["method":"GET","route":"/api/fs/read?path=empty&optional=true"])
  precondition(empty.data.isEmpty && empty.headers["x-yuri-file-exists"] == "true")
  responseHeaders = ["x-yuri-file-exists":"false"]
  let missing = try await optional.read(["method":"GET","route":"/api/fs/read?path=missing&optional=true"])
  precondition(missing.data.isEmpty && missing.headers["x-yuri-file-exists"] == "false")
  let metadata = try GuiPluginPreviewStreamLease(GuiPluginPreviewByteStream(status:200,mime:"text/plain",read:{_ in nil},cancel:{},headers:responseHeaders),check:{})
  precondition(metadata.headers["x-yuri-file-exists"] == "false"); metadata.stop()
  responseHeaders["set-cookie"] = "synthetic-forbidden"
  do { _ = try await optional.read(["method":"GET","route":"/api/fs/read?path=extra&optional=true"]); fatalError("extra response header accepted") } catch {}
  do { _ = try GuiPluginPreviewStreamLease(GuiPluginPreviewByteStream(status:200,mime:"text/plain",read:{_ in nil},cancel:{},headers:responseHeaders),check:{}); fatalError("extra stream header accepted") } catch {}
  let delayedTransport = ResourceWebPreviewTransport(readFile: { _, _ in
   current = false
   return ResourceWebPreviewResponse(status:200, mime:"application/json", data:Data("{}".utf8))
  }, isCurrent: { current })
  let delayed = GuiPluginPreviewLease(delayedTransport, expectedHost:scope, isCurrent:admissionCurrent, readGui: { expectedHost, request, limit in
    precondition(expectedHost == scope); let value = try await delayedTransport.readFile(request.route, limit)
    return GuiPluginPreviewResponse(status:value.status, mime:value.mime, data:value.data)
  })
  do { _ = try await delayed.read(["method":"GET", "route":"/api/plugin"]); fatalError("adopted stale response") } catch {}
  let cacheDir = root.appendingPathComponent("bundle-cache")
  let token = String(repeating:"a", count:64)
  let otherToken = String(repeating:"b", count:64)
  let bundleCache = try GuiPluginBundleCodeCache(directory:cacheDir, hostID:scope.hostID)
  let bundleReq = try GuiPluginPreviewRequest(["method":"GET", "route":"/api/plugin/gui?id=%40eficy%2Fopencode2-plugin"])
  precondition(GuiPluginBundleCodeCache.pluginID(from:bundleReq) == "@eficy/opencode2-plugin")
  let fullPayload = try JSONSerialization.data(withJSONObject:["code":"module.exports = { setup() {} };", "revision":token, "options":["secret":"live-only"]])
  let fullResp = GuiPluginPreviewResponse(status:200, mime:"application/json", data:fullPayload, headers:["x-yuri-gui-revision":token, "x-yuri-gui-code":"full"])
  let stored = GuiPluginBundleCodeCache.materialize(pluginID:"@eficy/opencode2-plugin", cached:nil, response:fullResp, cache:bundleCache)
  precondition(stored != nil && bundleCache.read(pluginID:"@eficy/opencode2-plugin")?.token == token)
  let reloadedCache = try GuiPluginBundleCodeCache(directory:cacheDir, hostID:scope.hostID)
  let reloadedEntry = reloadedCache.read(pluginID:"@eficy/opencode2-plugin")
  precondition(reloadedEntry?.token == token && reloadedEntry?.code == "module.exports = { setup() {} };")
  let otherHostCache = try GuiPluginBundleCodeCache(directory:cacheDir, hostID:"other-host")
  precondition(otherHostCache.read(pluginID:"@eficy/opencode2-plugin") == nil)
  let cacheFiles = try FileManager.default.contentsOfDirectory(at:cacheDir, includingPropertiesForKeys:nil)
  for file in cacheFiles {
   let rawText = try String(contentsOf:file, encoding:.utf8)
   precondition(!rawText.contains("live-only"), "options must never be persisted")
  }
  let withRev = GuiPluginBundleCodeCache.withRevisionHeader(bundleReq, token:token)
  precondition(withRev.headers["x-yuri-gui-revision"] == token)
  let cachedPayload = try JSONSerialization.data(withJSONObject:["code":"", "revision":token, "options":["secret":"fresh-options"]])
  let cachedResp = GuiPluginPreviewResponse(status:200, mime:"application/json", data:cachedPayload, headers:["x-yuri-gui-revision":token, "x-yuri-gui-code":"cached"])
  let materialized = GuiPluginBundleCodeCache.materialize(pluginID:"@eficy/opencode2-plugin", cached:reloadedEntry, response:cachedResp, cache:reloadedCache)
  precondition(materialized != nil && materialized!.headers["x-yuri-gui-code"] == "full")
  let materializedObj = try JSONSerialization.jsonObject(with:materialized!.data) as? [String:Any]
  precondition(materializedObj?["code"] as? String == "module.exports = { setup() {} };")
  precondition((materializedObj?["options"] as? [String:Any])?["secret"] as? String == "fresh-options")
  let mismatchedResp = GuiPluginPreviewResponse(status:200, mime:"application/json", data:cachedPayload, headers:["x-yuri-gui-revision":otherToken, "x-yuri-gui-code":"cached"])
  precondition(GuiPluginBundleCodeCache.materialize(pluginID:"@eficy/opencode2-plugin", cached:reloadedEntry, response:mismatchedResp, cache:reloadedCache) == nil)
  let hints = GuiPluginHostHintCache()
  let now = Date()
  precondition(!hints.hasConfirmedZeroEnabledPlugins(for:scope, now:now))
  hints.record(scope:scope, enabledGuiPluginCount:0, now:now)
  precondition(hints.hasConfirmedZeroEnabledPlugins(for:scope, now:now.addingTimeInterval(10)))
  precondition(!hints.hasConfirmedZeroEnabledPlugins(for:scope, now:now.addingTimeInterval(31)))
  precondition(!hints.hasConfirmedZeroEnabledPlugins(for:RuntimeHostScope(hostID:scope.hostID, lease:UUID()), now:now))
  hints.record(scope:scope, enabledGuiPluginCount:1, now:now)
  precondition(!hints.hasConfirmedZeroEnabledPlugins(for:scope, now:now))
  hints.record(scope:scope, enabledGuiPluginCount:0, now:now)
  hints.invalidate()
  precondition(!hints.hasConfirmedZeroEnabledPlugins(for:scope, now:now))
  let respCacheDir = root.appendingPathComponent("response-cache")
  let invReq = try GuiPluginPreviewRequest(["method":"GET", "route":"/api/plugin"])
  let invKey = GuiPluginResponseCache.key(for:invReq)!
  let writerCache = try GuiPluginResponseCache(directory:respCacheDir)
  writerCache.store(invKey, GuiPluginPreviewResponse(status:200, mime:"application/json", data:Data("[]".utf8)), now:now)
  let coldEmptyCache = try GuiPluginResponseCache(directory:respCacheDir)
  let emptyHit = coldEmptyCache.cached(invKey)!
  precondition(GuiPluginResponseCache.activeGuiCount(emptyHit.data) == 0)
  precondition(coldEmptyCache.shouldRevalidateSynchronously(invKey, hit:emptyHit, isCatalog:true, now:now))
  precondition(coldEmptyCache.shouldRevalidateSynchronously(invKey, hit:emptyHit, isCatalog:false, now:now))
  let activePayload = Data("[{\\"id\\":\\"@yuriai/runmark\\",\\"features\\":{\\"gui\\":true},\\"state\\":{\\"status\\":\\"active\\"}}]".utf8)
  coldEmptyCache.store(invKey, GuiPluginPreviewResponse(status:200, mime:"application/json", data:activePayload), now:now)
  let freshHit = coldEmptyCache.cached(invKey)!
  precondition(GuiPluginResponseCache.activeGuiCount(freshHit.data) == 1)
  precondition(!coldEmptyCache.shouldRevalidateSynchronously(invKey, hit:freshHit, isCatalog:true, now:now.addingTimeInterval(10)))
  precondition(coldEmptyCache.shouldRevalidateSynchronously(invKey, hit:freshHit, isCatalog:true, now:now.addingTimeInterval(31)))
  let coldActiveCache = try GuiPluginResponseCache(directory:respCacheDir)
  let diskActiveHit = coldActiveCache.cached(invKey)!
  precondition(GuiPluginResponseCache.activeGuiCount(diskActiveHit.data) == 1)
  precondition(coldActiveCache.shouldRevalidateSynchronously(invKey, hit:diskActiveHit, isCatalog:true, now:now))
  precondition(!coldActiveCache.shouldRevalidateSynchronously(invKey, hit:diskActiveHit, isCatalog:false, now:now))

  // Serial background SWR revalidation: at most 1 in-flight Host read across 6 stale hits,
  // coalesced onChanged, and yieldAndWait() preemption when foreground needs all 8 lanes.
  var fgSlots = 0, activeRevals = 0, peakRevals = 0, startedOrder: [String] = [], changedCalls = 0
  var firstStarted: CheckedContinuation<Void, Never>?
  var releaseFirst: CheckedContinuation<Void, Never>?
  var allFinished: CheckedContinuation<Void, Never>?
  var completedKeys = Set<String>()
  let docGen = UUID()
  let revalQueue = GuiPluginRevalidationQueue(
   canStart: { fgSlots < 7 },
   run: { key, req, _ in
    activeRevals += 1
    peakRevals = max(peakRevals, activeRevals)
    defer { activeRevals -= 1 }
    startedOrder.append(req.route)
    if req.route == "/api/plugin" && startedOrder.filter({ $0 == "/api/plugin" }).count == 1 {
     await withTaskCancellationHandler(operation: {
      await withCheckedContinuation { cont in
       releaseFirst = cont
       firstStarted?.resume(); firstStarted = nil
      }
     }, onCancel: {
      Task { @MainActor in releaseFirst?.resume(); releaseFirst = nil }
     })
     if Task.isCancelled { return false }
    }
    completedKeys.insert(req.route)
    if completedKeys.count == 6 { allFinished?.resume(); allFinished = nil }
    return req.route == "/api/plugin" || req.route.hasSuffix("asr")
   },
   onChanged: { gen in
    precondition(gen == docGen)
    changedCalls += 1
   }
  )
  let staleRoutes = ["/api/plugin", "/api/plugin/gui?id=wecom", "/api/plugin/gui?id=runmark", "/api/plugin/gui?id=eficy", "/api/plugin/gui?id=taptable", "/api/plugin/gui?id=asr"]
  for route in staleRoutes {
   let req = try GuiPluginPreviewRequest(["method":"GET", "route":route])
   let key = GuiPluginResponseCache.key(for:req)!
   revalQueue.enqueue(key:key, request:req, generation:docGen)
   revalQueue.enqueue(key:key, request:req, generation:docGen)
  }
  await withCheckedContinuation { firstStarted = $0 }
  precondition(activeRevals == 1 && peakRevals == 1 && revalQueue.inFlightCount == 1 && revalQueue.queuedCount == 5)
  // Foreground surges to 8 slots: yieldAndWait() preempts the active background revalidation and re-queues it.
  fgSlots = 8
  await revalQueue.yieldAndWait()
  precondition(activeRevals == 0 && revalQueue.inFlightCount == 0 && revalQueue.queuedCount == 6)
  // Foreground drains: queued revalidations resume serially (max concurrency 1) and coalesce onChanged.
  fgSlots = 0
  revalQueue.pump()
  await withCheckedContinuation { allFinished = $0 }
  await Task.yield()
  precondition(peakRevals == 1 && completedKeys.count == 6 && revalQueue.inFlightCount == 0 && revalQueue.queuedCount == 0 && changedCalls == 1)
  print("GUI Foundation lifecycle passed")
 }
}`);
    const fs = path.join(temporary, 'assets');
    // Synthetic local bundle bytes only; no WebKit or plugin executes here.
    mkdirSync(path.join(fs, 'assets'), { recursive: true });
    writeFileSync(path.join(fs, 'index.html'), '<script src="/assets/entry.js"></script><!-- synthetic-local-entry -->');
    writeFileSync(path.join(fs, 'assets/entry.js'), '/* synthetic trusted asset; not executed */');
    writeFileSync(path.join(temporary, 'outside.js'), '/* outside asset root */');
    symlinkSync(path.join(temporary, 'outside.js'), path.join(fs, 'assets/escape.js'));
    run(['swiftc', '-swift-version', '5', '-parse-as-library', ...['RuntimeHostScope.swift', 'ResourceWebPreviewBridge.swift', 'GuiPluginPreviewBridge.swift', 'GuiNetworkWire.swift', 'GuiNetworkGateway.swift', 'GuiNetworkLease.swift', 'GuiPluginDeviceBridge.swift', 'GuiPluginResourceResolver.swift'].map(file => path.join(root, 'ios', file)), source, '-o', executable]);
    const result = spawnSync(executable, [fs, path.join(root, '.nsh/gui-plugin-preview')], { encoding: 'utf8', timeout: 10_000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('GUI Foundation lifecycle passed');
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}, 75_000);

it.skipIf(process.platform !== 'darwin')('typechecks isolated WKWebView and registration using the real Apple SDK, without running UIKit', () => {
  const temporary = mkdtempSync(path.join(process.env.OPENCODE_TMP_DIR || tmpdir(), 'gui-plugin-sdk-'));
  try {
    const sdk = run(['--sdk', 'iphonesimulator', '--show-sdk-path']);
    const stub = path.join(temporary, 'NativeShell.swift');
    writeFileSync(stub, '@MainActor public final class NshAppView { public func handle(_ name: String, _ body: @escaping @MainActor (Any?) async throws -> Any?) {}; public func send(_ name: String, _ data: Any? = nil) {} }');
    const flags = ['-swift-version', '5', '-sdk', sdk, '-target', 'arm64-apple-ios26.0-simulator'];
    run(['swiftc', ...flags, '-emit-module', '-module-name', 'NativeShell', stub, '-emit-module-path', path.join(temporary, 'NativeShell.swiftmodule')]);
    run(['swiftc', ...flags, '-I', temporary, '-parse-as-library', '-typecheck', ...['RuntimeHostScope.swift', 'ResourceWebPreviewBridge.swift', 'ResourceWebPreviewView.swift', 'GuiPluginPreviewBridge.swift', 'GuiNetworkWire.swift', 'GuiNetworkGateway.swift', 'GuiNetworkLease.swift', 'GuiPluginDeviceBridge.swift', 'GuiPluginResourceResolver.swift'].map(file => path.join(root, 'ios', file)), path.join(root, 'ios/YuriViewExportRenderer.swift')]);
    const source = readFileSync(path.join(root, 'ios/GuiPluginPreviewBridge.swift'), 'utf8');
    expect(source).not.toMatch(/URLSession|RelayTunnel\s*\(|evaluateJavaScript\(|localStorage|Authorization|websiteDataStore\s*=\s*\.default\(\)|WKWebsiteDataStore\.default\(\)/);
    expect(source).toContain('WKWebsiteDataStore.nonPersistent()');
    expect(source).toContain('configuration.websiteDataStore = dataStore');
    expect(source).toContain('message.frameInfo.isMainFrame');
    expect(source).toContain('encodedContentRuleList: ResourceWebPreviewScope.networkRules');
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}, 130_000);
