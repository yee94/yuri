import Foundation
import CryptoKit
import CoreFoundation

enum GuiPluginPreviewFailure: String, Error { case invalid, stale, unavailable, unsupported, response, busy, limit }

struct GuiPluginPreviewIntent {
    enum Kind: Equatable { case file, catalog(inventoryOnly: Bool), page(key: String) }

    let owner: String
    let expectedHost: RuntimeHostScope
    let kind: Kind
    let sessionID: String?
    let directory: String?
    let path: String?
    let context: GuiPluginNativeContext?
    let remote: [String: Any]?
    /// Resource sheet owner that embeds this file preview; never sent to the plugin document.
    let inlineOwner: String?
    private let explicitKind: Bool

    var isCatalog: Bool { if case .catalog = kind { return true }; return false }
    var isPage: Bool { if case .page = kind { return true }; return false }
    var inventoryOnly: Bool { kind == .catalog(inventoryOnly: true) }
    var closedResult: [String: Bool] { isPage ? ["closed": true] : ["closed": true, "matched": true] }

    init(_ input: Any?) throws {
        let identity = try Self.identity(input)
        guard let args = input as? [String: Any] else { throw GuiPluginPreviewFailure.invalid }
        let fields = Set(args.keys).subtracting(["expectedHost", "owner", "context", "kind", "directory", "remote"])
        explicitKind = args["kind"] != nil
        switch args["kind"] ?? "file" {
        case let name as String where name == "file":
            guard fields.isSubset(of: ["path", "sessionId", "inlineOwner"]), let path = args["path"] as? String, Self.valid(path) else { throw GuiPluginPreviewFailure.invalid }
            kind = .file
            self.path = path
            if let raw = args["inlineOwner"] {
                guard let owner = raw as? String, owner.range(of: "^[a-zA-Z0-9_-]{1,128}$", options: .regularExpression) != nil else { throw GuiPluginPreviewFailure.invalid }
                inlineOwner = owner
            } else { inlineOwner = nil }
            if let raw = args["sessionId"] {
                guard let session = raw as? String, !session.isEmpty, session.utf16.count <= 1024,
                      !session.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else { throw GuiPluginPreviewFailure.invalid }
                sessionID = session
            } else { sessionID = nil }
        case let name as String where name == "catalog":
            guard fields == ["inventoryOnly"], let value = args["inventoryOnly"] as? NSNumber,
                  CFGetTypeID(value) == CFBooleanGetTypeID() else { throw GuiPluginPreviewFailure.invalid }
            kind = .catalog(inventoryOnly: value.boolValue)
            path = nil; sessionID = nil; inlineOwner = nil
        case let name as String where name == "page":
            guard fields == ["key"], let key = args["key"] as? String else { throw GuiPluginPreviewFailure.invalid }
            _ = try GuiPluginAppCatalog.pluginID(for: key)
            kind = .page(key: key)
            path = nil; sessionID = nil; inlineOwner = nil
        default: throw GuiPluginPreviewFailure.invalid
        }
        if let raw = args["directory"] {
            guard let directory = raw as? String, Self.valid(directory) else { throw GuiPluginPreviewFailure.invalid }
            self.directory = directory
        } else {
            guard kind != .file else { throw GuiPluginPreviewFailure.invalid }
            directory = nil
        }
        self.expectedHost = identity.0; self.owner = identity.1
        remote = args["remote"] as? [String: Any]
        if args.keys.contains("remote"), remote == nil || kind != .file { throw GuiPluginPreviewFailure.invalid }
        context = try args.keys.contains("context") ? GuiPluginNativeContext(args["context"], expectedHost: identity.0) : nil
    }
    private static func valid(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 8192 && !value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 })
        && (value.range(of: "^[a-z][a-z0-9+.-]*:", options: [.regularExpression, .caseInsensitive]) == nil
            || value.lowercased().hasPrefix("file:") || value.range(of: "^[a-z]:[/\\\\]", options: [.regularExpression, .caseInsensitive]) != nil)
    }
    static func identity(_ input: Any?) throws -> (RuntimeHostScope, String) {
        guard let args = input as? [String: Any], let owner = args["owner"] as? String, !owner.isEmpty, owner.utf8.count <= 128,
              owner.range(of: "^[a-zA-Z0-9_-]+$", options: .regularExpression) != nil else { throw GuiPluginPreviewFailure.invalid }
        return (try RuntimeHostScope(args["expectedHost"]), owner)
    }
    var json: [String: Any] {
        var value: [String: Any] = ["expectedHost": expectedHost.publicValue, "owner": owner]
        if let directory { value["directory"] = directory }
        switch kind {
        case .file:
            if explicitKind { value["kind"] = "file" }
            value["path"] = path
            value["sessionId"] = sessionID
        case .catalog(let inventoryOnly): value["kind"] = "catalog"; value["inventoryOnly"] = inventoryOnly
        case .page(let key): value["kind"] = "page"; value["key"] = key
        }
        return value
    }
}

struct GuiPluginAppCatalog {
    let json: [String: Any]

    init(_ args: [String: Any], intent: GuiPluginPreviewIntent) throws {
        let keysSet = Set(args.keys).subtracting(["providerIcons"])
        guard intent.isCatalog,
              keysSet == ["name", "expectedHost", "apps", "enabledPluginCount"]
                || keysSet == ["name", "expectedHost", "apps", "enabledPluginCount", "fileExtensions"],
              args["name"] as? String == "catalog",
              try RuntimeHostScope(args["expectedHost"]) == intent.expectedHost,
              let apps = args["apps"] as? [[String: Any]], !intent.inventoryOnly || apps.isEmpty,
              let count = args["enabledPluginCount"] as? NSNumber, CFGetTypeID(count) != CFBooleanGetTypeID(),
              let enabled = Int(exactly: count.doubleValue), (0...9_007_199_254_740_991).contains(enabled) else { throw GuiPluginPreviewFailure.invalid }
        var keys = Set<Data>(), plugins = Set<Data>()
        let required: Set<String> = ["key", "pluginId", "title"]
        for app in apps {
            let fields = Set(app.keys)
            guard fields == required || fields == required.union(["icon"]),
                  let key = app["key"] as? String, let plugin = app["pluginId"] as? String,
                  try Self.pluginID(for: key).utf8.elementsEqual(plugin.utf8), keys.insert(Data(key.utf8)).inserted,
                  app["title"] is String, app["icon"] == nil || app["icon"] is String else { throw GuiPluginPreviewFailure.invalid }
            plugins.insert(Data(plugin.utf8))
        }
        guard plugins.count <= enabled else { throw GuiPluginPreviewFailure.invalid }
        var result: [String: Any] = ["apps": apps, "enabledPluginCount": enabled]
        if let raw = args["providerIcons"] {
            guard !intent.inventoryOnly, enabled > 0, let icons = raw as? [[String: String]], icons.count <= 64,
                  try JSONSerialization.data(withJSONObject: icons).count <= 384 * 1024 else { throw GuiPluginPreviewFailure.invalid }
            result["providerIcons"] = icons
        }
        if let rawExtensions = args["fileExtensions"] {
            guard let extensions = rawExtensions as? [String], extensions.count <= 512,
                  !intent.inventoryOnly || extensions.isEmpty,
                  extensions.isEmpty || enabled > 0 else { throw GuiPluginPreviewFailure.invalid }
            var seen = Set<String>()
            for ext in extensions {
                guard ext.utf16.count <= 128,
                      ext.range(of: "^[a-z0-9][a-z0-9_+-]{0,63}(\\.[a-z0-9][a-z0-9_+-]{0,63})*$", options: .regularExpression) != nil,
                      seen.insert(ext).inserted else { throw GuiPluginPreviewFailure.invalid }
            }
            result["fileExtensions"] = extensions
        }
        json = result
    }

    static func pluginID(for key: String) throws -> String {
        guard key.utf16.count <= 8192, let pair = try? JSONSerialization.jsonObject(with: Data(key.utf8)) as? [String], pair.count == 2,
              !pair[0].isEmpty, pair[0].utf16.count <= 1024,
              !pair[0].unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
              pair[1].utf16.count <= 128, !pair[1].trimmingCharacters(in: jsWhitespace).isEmpty,
              let canonical = try? JSONSerialization.data(withJSONObject: pair, options: [.withoutEscapingSlashes]),
              canonical.elementsEqual(key.utf8) else { throw GuiPluginPreviewFailure.invalid }
        return pair[0]
    }

    private static let jsWhitespace = CharacterSet(charactersIn: "\u{9}\u{A}\u{B}\u{C}\u{D}\u{20}\u{A0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}")
}

/// The native file surface remains usable until the real registry has a panel.
/// This gate also owns cancellation before a WK document can report readiness.
@MainActor final class GuiPluginPreviewMatch {
    private var result: Result<Bool, Error>?
    private var pending: CheckedContinuation<Bool, Error>?
    func wait() async throws -> Bool {
        try Task.checkCancellation()
        if let result { return try result.get() }
        guard pending == nil else { throw GuiPluginPreviewFailure.busy }
        return try await withCheckedThrowingContinuation { pending = $0 }
    }
    func finish(_ result: Result<Bool, Error>) {
        guard self.result == nil else { return }; self.result = result
        let pending = self.pending; self.pending = nil; pending?.resume(with: result)
    }
}

/// Exact presentation tickets, including opening and native dismissal. Kept in
/// Foundation so the production admission/late-cleanup gates have offline tests.
@MainActor final class GuiPluginPreviewOwnership {
    final class Ticket {
        let intent: GuiPluginPreviewIntent
        let captured: GuiPluginPreviewCapture
        var closing = false
        var closed: [CheckedContinuation<Void, Never>] = []
        fileprivate(set) var network: GuiNetworkLease?
        init(_ intent: GuiPluginPreviewIntent, _ captured: GuiPluginPreviewCapture) { self.intent = intent; self.captured = captured }
    }
    private(set) var active: Ticket?
    private var closedOwners: [String: Set<String>] = [:]
    private var overflowScopes = Set<String>()
    private func key(_ scope: RuntimeHostScope) -> String { scope.hostID + ":" + scope.lease.uuidString }
    private func keepCurrentProof(_ scope: RuntimeHostScope) {
        // Only reached after native admission. An expired receipt cannot re-admit;
        // retain the active old ticket too, so its late cleanup cannot evict this scope.
        var keep = Set([key(scope)])
        if let ticket = active { keep.insert(key(ticket.intent.expectedHost)) }
        closedOwners = closedOwners.filter { keep.contains($0.key) }
        overflowScopes.formIntersection(keep)
    }
    private func remember(_ scope: RuntimeHostScope, _ owner: String) {
        let scopeKey = key(scope)
        if closedOwners[scopeKey]?.contains(owner) == true { return }
        guard (closedOwners[scopeKey]?.count ?? 0) < 4096 else { overflowScopes.insert(scopeKey); return }
        closedOwners[scopeKey, default: []].insert(owner)
    }
    func begin(_ input: Any?, capture: (RuntimeHostScope) throws -> GuiPluginPreviewCapture, requireContext: Bool = false) throws -> Ticket {
        let intent = try GuiPluginPreviewIntent(input)
        if requireContext && intent.context == nil { throw GuiPluginPreviewFailure.unavailable }
        guard active == nil else { throw GuiPluginPreviewFailure.busy }
        var captured = try capture(intent.expectedHost)
        guard captured.expectedHost == intent.expectedHost, captured.isCurrent(intent.expectedHost), captured.resource.isCurrent() else { throw GuiPluginPreviewFailure.stale }
        if let context = intent.context { captured = try captured.applying(context) }
        keepCurrentProof(intent.expectedHost)
        if overflowScopes.contains(key(intent.expectedHost)) || closedOwners[key(intent.expectedHost)]?.contains(intent.owner) == true { throw GuiPluginPreviewFailure.stale }
        if Task.isCancelled { remember(intent.expectedHost, intent.owner); throw CancellationError() }
        let ticket = Ticket(intent, captured); active = ticket; return ticket
    }
    func matches(_ ticket: Ticket) -> Bool { active === ticket && !ticket.closing }
    func releaseStaleNetwork(for ticket: Ticket) {
        guard matches(ticket), let network = ticket.network, network.port == nil else { return }
        network.release()
        ticket.network = nil
    }
    func acquireNetwork(for ticket: Ticket, current: () -> Bool) async throws -> GuiNetworkLease? {
        guard matches(ticket), current(), !Task.isCancelled else { throw CancellationError() }
        if let network = ticket.network { return network }
        guard !ticket.intent.inventoryOnly, let acquire = ticket.captured.acquireNetwork else { return nil }
        let network = try? await acquire()
        guard matches(ticket), current(), !Task.isCancelled else { network?.release(); throw CancellationError() }
        ticket.network = network
        return network
    }
    func startClosing(_ ticket: Ticket) -> Bool {
        guard matches(ticket) else { return false }
        remember(ticket.intent.expectedHost, ticket.intent.owner); ticket.closing = true; return true
    }
    @discardableResult func retire(_ ticket: Ticket) -> Bool {
        guard active === ticket else { return false }
        ticket.network?.release(); ticket.network = nil
        active = nil; let pending = ticket.closed; ticket.closed.removeAll(); pending.forEach { $0.resume() }; return true
    }
    func waitClosed(_ ticket: Ticket) async {
        guard active === ticket else { return }
        await withCheckedContinuation { ticket.closed.append($0) }
    }
    func closing(_ input: Any?, capture: (RuntimeHostScope) throws -> GuiPluginPreviewCapture) throws -> Ticket? {
        let (scope, owner) = try GuiPluginPreviewIntent.identity(input)
        guard let args = input as? [String: Any], Set(args.keys) == ["expectedHost", "owner"] else { throw GuiPluginPreviewFailure.invalid }
        if let ticket = active, ticket.intent.expectedHost == scope, ticket.intent.owner == owner { return ticket }
        let captured = try capture(scope)
        guard captured.expectedHost == scope, captured.isCurrent(scope), captured.resource.isCurrent() else { throw GuiPluginPreviewFailure.stale }
        keepCurrentProof(scope)
        remember(scope, owner); return nil
    }
}

/// The application supplies only its separately built, trusted content adapter.
/// This is not a plugin HTML endpoint: /api/plugin/gui remains official CJS+options.
/// resource privately owns current Host auth/authorized Relay; no second network owner.
@MainActor struct GuiPluginPreviewCapture {
    let expectedHost: RuntimeHostScope
    /// Checks the exact native admission lease, not just selected connection ID.
    let isCurrent: (_ expectedHost: RuntimeHostScope) -> Bool
    let resource: ResourceWebPreviewTransport
    let readAsset: (_ path: String, _ limit: Int) async throws -> ResourceWebPreviewResponse
    var labels: GuiPluginPreviewLabels? = nil
    var bootstrap: GuiPluginPreviewBootstrap? = nil
    var storage: GuiPluginPreviewStorage? = nil
    var bundleCache: GuiPluginBundleCodeCache? = nil
    var responseCache: GuiPluginResponseCache? = nil
    /// Current resource.readFile only allows fs/stat and fs/serve. The Runtime
    /// owner must explicitly capture the same authorized Host for GUI GET/RPC.
    /// Missing wiring fails unsupported; never bypass its existing allowlist.
    var readGui: ((_ expectedHost: RuntimeHostScope, _ request: GuiPluginPreviewRequest, _ limit: Int) async throws -> GuiPluginPreviewResponse)? = nil
    /// Optional lossless pull lane. At most 64 KiB per read, no aggregate 32 MiB
    /// ceiling or token URL. The Runtime owner still owns auth and Relay bytes.
    var openGui: ((_ expectedHost: RuntimeHostScope, _ request: GuiPluginPreviewRequest) async throws -> GuiPluginPreviewByteStream)? = nil
    /// Optional native-only identity predicate from the same captured Runtime.
    /// It authorizes only the captured Host origin, never arbitrary external URLs.
    var isHostResourceURL: ((URL) -> Bool)? = nil
    var acquireNetwork: (() async throws -> GuiNetworkLease)? = nil
    func applying(_ context: GuiPluginNativeContext) throws -> Self {
        guard isCurrent(expectedHost), resource.isCurrent(), context.runtimeKey == GuiPluginNativeContext.runtimeKey(hostID: expectedHost.hostID),
              context.preferenceKey == GuiPluginNativeContext.preferenceKey(runtimeKey: context.runtimeKey) else { throw GuiPluginPreviewFailure.stale }
        guard let storage, storage.matches(runtimeKey: context.runtimeKey, preferenceKey: context.preferenceKey) else { throw GuiPluginPreviewFailure.unavailable }
        var next = self; next.labels = context.labels; next.bootstrap = context.bootstrap; return next
    }
}

struct GuiPluginPreviewResponse {
    let status: Int
    let mime: String
    let data: Data
    var headers: [String: String] = [:]
}

/// Native persistent code-only bundle cache keyed by (hostID, pluginID).
/// Options are never persisted; every reuse still validates X-Yuri-Gui-Revision with the Host.
@MainActor final class GuiPluginBundleCodeCache {
    struct Entry { let token: String; let code: String }
    private let directory: URL
    private let runtimeKey: String
    private var memory: [String: Entry] = [:]
    private let maxEntries = 32
    private let maxCodeBytes = 16 * 1024 * 1024

    init(directory: URL, hostID: String) throws {
        guard directory.isFileURL, !hostID.isEmpty else { throw GuiPluginPreviewFailure.invalid }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        self.directory = directory
        self.runtimeKey = GuiPluginNativeContext.runtimeKey(hostID: hostID)
    }

    private func fileURL(for pluginID: String) -> URL {
        let digest = SHA256.hash(data: Data((runtimeKey + "\0" + pluginID).utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(digest + ".json")
    }

    private static func validToken(_ value: String) -> Bool {
        value.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil
    }

    func read(pluginID: String) -> Entry? {
        guard !pluginID.isEmpty, pluginID.utf16.count <= 1024 else { return nil }
        if let hit = memory[pluginID] { return hit }
        let file = fileURL(for: pluginID)
        guard FileManager.default.fileExists(atPath: file.path),
              let data = try? Data(contentsOf: file), data.count <= maxCodeBytes + 4096,
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              Set(root.keys) == ["token", "code"],
              let token = root["token"] as? String, Self.validToken(token),
              let code = root["code"] as? String, !code.isEmpty else { return nil }
        let entry = Entry(token: token, code: code)
        if memory.count >= maxEntries, let first = memory.keys.first { memory.removeValue(forKey: first) }
        memory[pluginID] = entry
        return entry
    }

    func write(pluginID: String, token: String, code: String) {
        guard !pluginID.isEmpty, pluginID.utf16.count <= 1024, Self.validToken(token),
              !code.isEmpty, code.utf8.count <= maxCodeBytes else { return }
        let entry = Entry(token: token, code: code)
        if memory.count >= maxEntries, memory[pluginID] == nil, let first = memory.keys.first { memory.removeValue(forKey: first) }
        memory[pluginID] = entry
        guard let bytes = try? JSONSerialization.data(withJSONObject: ["token": token, "code": code], options: [.sortedKeys]) else { return }
        let file = fileURL(for: pluginID)
        #if os(iOS)
        try? bytes.write(to: file, options: [.atomic, .completeFileProtection])
        #else
        try? bytes.write(to: file, options: [.atomic])
        #endif
    }

    /// Reads an authoritative /api/plugin/gui request with transparent X-Yuri-Gui-Revision reuse.
    /// Returns a buffered response on cache hit/write, or nil when the request is not a valid GUI bundle GET.
    static func pluginID(from request: GuiPluginPreviewRequest) -> String? {
        guard request.method == "GET",
              let parts = URLComponents(string: request.route),
              parts.percentEncodedPath == "/api/plugin/gui" else { return nil }
        let ids = (parts.queryItems ?? []).filter { $0.name == "id" }.compactMap(\.value).filter { !$0.isEmpty }
        return ids.count == 1 ? ids[0] : nil
    }

    static func withRevisionHeader(_ request: GuiPluginPreviewRequest, token: String?) -> GuiPluginPreviewRequest {
        var headers = request.headers
        headers.removeValue(forKey: "x-yuri-gui-revision")
        if let token, validToken(token) { headers["x-yuri-gui-revision"] = token }
        return GuiPluginPreviewRequest(method: request.method, route: request.route, headers: headers, body: request.body)
    }

    static func materialize(pluginID: String, cached: Entry?, response: GuiPluginPreviewResponse, cache: GuiPluginBundleCodeCache) -> GuiPluginPreviewResponse? {
        guard response.status == 200 else { return response }
        let codeHeader = response.headers["x-yuri-gui-code"]
        let token = response.headers["x-yuri-gui-revision"]
        guard let parsed = try? JSONSerialization.jsonObject(with: response.data) as? [String: Any] else {
            return codeHeader == "cached" ? nil : response
        }
        let isEnvelope = parsed["location"] is [String: Any] && parsed["data"] is [String: Any]
        guard var bundle = (isEnvelope ? parsed["data"] : parsed) as? [String: Any],
              let code = bundle["code"] as? String,
              bundle["revision"] is String,
              bundle["options"] is [String: Any] else {
            return codeHeader == "cached" ? nil : response
        }
        if codeHeader == "cached" {
            guard let cached, let token, token == cached.token, code.isEmpty else { return nil }
            bundle["code"] = cached.code
            let rebuilt: Any
            if isEnvelope {
                var envelope = parsed
                envelope["data"] = bundle
                rebuilt = envelope
            } else {
                rebuilt = bundle
            }
            guard let data = try? JSONSerialization.data(withJSONObject: rebuilt) else { return nil }
            var headers = response.headers
            headers["x-yuri-gui-code"] = "full"
            return GuiPluginPreviewResponse(status: 200, mime: response.mime.isEmpty ? "application/json; charset=utf-8" : response.mime, data: data, headers: headers)
        }
        if let token, validToken(token), !code.isEmpty {
            cache.write(pluginID: pluginID, token: token, code: code)
        }
        return response
    }
}

/// Stale-while-revalidate answers for the two GUI bootstrap reads, so any entry that opens the
/// same plugin set loads locally. The inventory projection (only id/features.gui/state.status)
/// persists per Host; full `/api/plugin/gui` responses carry plugin options and stay in memory for
/// this app run only. Every served hit is revalidated with the Host in the background.
@MainActor final class GuiPluginResponseCache {
    enum Key: Hashable { case inventory(directory: String), bundle(directory: String, pluginID: String) }
    private let directory: URL
    private var responses: [Key: GuiPluginPreviewResponse] = [:]
    private var validatedAt: [Key: Date] = [:]
    private var validatedEpoch: [Key: Int] = [:]
    private var refreshEpoch: Int = 0
    private let revalidateAfter: TimeInterval = 30
    private let maxInventoryBytes = 1024 * 1024

    init(directory: URL) throws {
        guard directory.isFileURL else { throw GuiPluginPreviewFailure.invalid }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        self.directory = directory
    }

    static func key(for request: GuiPluginPreviewRequest) -> Key? {
        guard request.method == "GET", request.body == nil, request.headers["x-opencode-workspace"] == nil else { return nil }
        let scope = request.headers["x-opencode-directory"] ?? ""
        if request.route == "/api/plugin" { return .inventory(directory: scope) }
        if let pluginID = GuiPluginBundleCodeCache.pluginID(from: request) { return .bundle(directory: scope, pluginID: pluginID) }
        return nil
    }

    private func fileURL(for scope: String) -> URL {
        let digest = SHA256.hash(data: Data(("inventory\0" + scope).utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(digest + ".json")
    }

    func cached(_ key: Key) -> GuiPluginPreviewResponse? {
        if let hit = responses[key] { return hit }
        guard case .inventory(let scope) = key, let data = try? Data(contentsOf: fileURL(for: scope)), data.count <= maxInventoryBytes,
              let projected = Self.inventoryProjection(data), projected == data else { return nil }
        let response = Self.inventoryResponse(projected)
        responses[key] = response
        return response
    }

    /// Only revalidate a served hit once per window, so repeated opens never fan out to the Relay.
    func shouldRevalidate(_ key: Key, now: Date = Date()) -> Bool {
        guard let last = validatedAt[key] else { return true }
        return now.timeIntervalSince(last) > revalidateAfter
    }

    /// Ephemeral catalog WebViews and empty-inventory file checks tear down before background
    /// revalidation finishes; refresh those synchronously when the revalidation window is open.
    func shouldRevalidateSynchronously(_ key: Key, hit: GuiPluginPreviewResponse, isCatalog: Bool, now: Date = Date()) -> Bool {
        if refreshEpoch > 0 && (validatedEpoch[key] ?? 0) < refreshEpoch { return true }
        guard shouldRevalidate(key, now: now) else { return false }
        if isCatalog { return true }
        if case .inventory = key { return Self.activeGuiCount(hit.data) == 0 }
        return false
    }

    /// Forces the next read of every cached entry to revalidate synchronously while keeping persisted code intact.
    func invalidateFreshness() {
        refreshEpoch += 1
        validatedAt.removeAll()
    }

    /// Stores the authoritative response and reports whether a served value changed.
    @discardableResult func store(_ key: Key, _ response: GuiPluginPreviewResponse, now: Date = Date()) -> Bool {
        let previous = responses[key]
        validatedAt[key] = now
        validatedEpoch[key] = refreshEpoch
        guard response.status == 200 else {
            responses.removeValue(forKey: key)
            if case .inventory(let scope) = key { try? FileManager.default.removeItem(at: fileURL(for: scope)) }
            return previous != nil
        }
        let next: GuiPluginPreviewResponse
        if case .inventory(let scope) = key {
            guard let projected = Self.inventoryProjection(response.data), projected.count <= maxInventoryBytes else {
                responses.removeValue(forKey: key); return previous != nil
            }
            next = Self.inventoryResponse(projected)
            #if os(iOS)
            try? projected.write(to: fileURL(for: scope), options: [.atomic, .completeFileProtection])
            #else
            try? projected.write(to: fileURL(for: scope), options: [.atomic])
            #endif
        } else {
            next = response
        }
        responses[key] = next
        guard let previous else { return false }
        return previous.data != next.data || previous.headers != next.headers
    }

    func clear() { responses.removeAll(); validatedAt.removeAll(); validatedEpoch.removeAll() }

    private static func inventoryResponse(_ data: Data) -> GuiPluginPreviewResponse {
        GuiPluginPreviewResponse(status: 200, mime: "application/json; charset=utf-8", data: data)
    }

    /// Keeps exactly the fields `readGuiPluginInventory` consumes; anything else never reaches disk.
    static func inventoryProjection(_ data: Data) -> Data? {
        guard let parsed = try? JSONSerialization.jsonObject(with: data) else { return nil }
        let list = parsed as? [Any] ?? ((parsed as? [String: Any])?["data"] as? [Any])
        guard let list else { return nil }
        var items: [[String: Any]] = []
        for entry in list {
            guard let item = entry as? [String: Any], let id = item["id"] as? String, !id.isEmpty,
                  let features = item["features"] as? [String: Any], let state = item["state"] as? [String: Any],
                  let status = state["status"] as? String else { return nil }
            items.append(["id": id, "features": ["gui": features["gui"] as? Bool == true], "state": ["status": status]])
        }
        return try? JSONSerialization.data(withJSONObject: items, options: [.sortedKeys])
    }

    /// Enabled GUI plugins in an inventory response (raw array or `{data}` envelope).
    static func activeGuiCount(_ data: Data) -> Int? {
        guard let parsed = try? JSONSerialization.jsonObject(with: data) else { return nil }
        guard let list = parsed as? [[String: Any]] ?? ((parsed as? [String: Any])?["data"] as? [[String: Any]]) else { return nil }
        return list.filter { item in
            guard let features = item["features"] as? [String: Any], features["gui"] as? Bool == true,
                  let state = item["state"] as? [String: Any], state["status"] as? String == "active" else { return false }
            return true
        }.count
    }
}

/// Serializes background SWR revalidations onto at most one in-flight Host read at a time and
/// yields to foreground plugin requests so cache refreshes never starve the 8-lane RuntimeBridge
/// GUI budget or fan out parallel Relay handshakes.
@MainActor final class GuiPluginRevalidationQueue {
    private struct Item {
        let key: GuiPluginResponseCache.Key
        let request: GuiPluginPreviewRequest
        let generation: UUID
    }
    private var pending: [Item] = []
    private var active: (token: UUID, item: Item, task: Task<Void, Never>)?
    private var yielding: Task<Void, Never>?
    private var pendingChanged = false
    private let canStart: () -> Bool
    private let run: (GuiPluginResponseCache.Key, GuiPluginPreviewRequest, UUID) async -> Bool
    private let onChanged: (UUID) -> Void

    init(
        canStart: @escaping () -> Bool,
        run: @escaping (GuiPluginResponseCache.Key, GuiPluginPreviewRequest, UUID) async -> Bool,
        onChanged: @escaping (UUID) -> Void
    ) {
        self.canStart = canStart
        self.run = run
        self.onChanged = onChanged
    }

    var inFlightCount: Int { (active != nil || yielding != nil) ? 1 : 0 }
    var queuedCount: Int { pending.count }

    func enqueue(key: GuiPluginResponseCache.Key, request: GuiPluginPreviewRequest, generation: UUID) {
        if active?.item.key == key && active?.item.generation == generation { return }
        if pending.contains(where: { $0.key == key && $0.generation == generation }) { return }
        pending.append(Item(key: key, request: request, generation: generation))
        pump()
    }

    /// Preempts an active background revalidation and waits for it to release its RuntimeBridge
    /// slot before foreground requests take the remaining budget.
    func yieldAndWait() async {
        if let current = active {
            active = nil
            current.task.cancel()
            if !pending.contains(where: { $0.key == current.item.key && $0.generation == current.item.generation }) {
                pending.insert(current.item, at: 0)
            }
            yielding = current.task
            await current.task.value
            if yielding == current.task { yielding = nil }
        } else if let draining = yielding {
            await draining.value
        }
    }

    func pump() {
        guard active == nil, yielding == nil, !pending.isEmpty, canStart() else { return }
        let item = pending.removeFirst()
        let token = UUID()
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            let changed = await self.run(item.key, item.request, item.generation)
            guard !Task.isCancelled, self.active?.token == token else { return }
            self.active = nil
            if changed { self.pendingChanged = true }
            if self.pending.isEmpty {
                if self.pendingChanged {
                    self.pendingChanged = false
                    self.onChanged(item.generation)
                }
            } else if self.canStart() {
                self.pump()
            } else if self.pendingChanged {
                self.pendingChanged = false
                self.onChanged(item.generation)
            }
        }
        active = (token, item, task)
    }

    func cancelAll() {
        pending.removeAll()
        pendingChanged = false
        active?.task.cancel()
        active = nil
        yielding?.cancel()
    }
}

/// Host-lease scoped inventory cache: avoids spinning up an offscreen WKWebView on every ordinary
/// file preview when the current Host has zero enabled GUI plugins, and avoids re-fetching /api/plugin
/// repeatedly during the same Host lease while still refreshing when plugins change.
@MainActor final class GuiPluginHostHintCache {
    private struct Snapshot {
        let hostID: String
        let lease: UUID
        let enabledGuiPluginCount: Int
        let recordedAt: Date
    }
    private var snapshot: Snapshot?
    private let ttl: TimeInterval = 30

    func hasConfirmedZeroEnabledPlugins(for scope: RuntimeHostScope, now: Date = Date()) -> Bool {
        guard let snapshot, snapshot.hostID == scope.hostID, snapshot.lease == scope.lease,
              now.timeIntervalSince(snapshot.recordedAt) <= ttl else { return false }
        return snapshot.enabledGuiPluginCount == 0
    }

    func record(scope: RuntimeHostScope, enabledGuiPluginCount: Int, now: Date = Date()) {
        snapshot = Snapshot(hostID: scope.hostID, lease: scope.lease, enabledGuiPluginCount: max(0, enabledGuiPluginCount), recordedAt: now)
    }

    func invalidate() { snapshot = nil }
}

/// App-owned paths enter here once. JS can only select its already admitted Host
/// and present data; it cannot choose an asset root or persistent store path.
@MainActor final class GuiPluginPreviewResources {
    private let assets: GuiPluginPreviewAssets
    private let storageDirectory: URL
    private var selectedStorage: (String, GuiPluginPreviewStorage)?
    private var selectedBundleCache: (String, GuiPluginBundleCodeCache)?
    private var responseCaches: [String: GuiPluginResponseCache] = [:]
    init(stagedDirectory: URL, storageDirectory: URL) throws {
        guard storageDirectory.isFileURL else { throw GuiPluginPreviewFailure.invalid }
        assets = try GuiPluginPreviewAssets(stagedDirectory: stagedDirectory)
        self.storageDirectory = storageDirectory
    }
    func capture(expectedHost: RuntimeHostScope, isCurrent: @escaping (RuntimeHostScope) -> Bool, resource: ResourceWebPreviewTransport,
                 readGui: ((RuntimeHostScope, GuiPluginPreviewRequest, Int) async throws -> GuiPluginPreviewResponse)?,
                 openGui: ((RuntimeHostScope, GuiPluginPreviewRequest) async throws -> GuiPluginPreviewByteStream)?, partition: String? = nil) throws -> GuiPluginPreviewCapture {
        guard isCurrent(expectedHost), resource.isCurrent() else { throw GuiPluginPreviewFailure.stale }
        let key = partition.map { expectedHost.hostID + ":" + $0 } ?? expectedHost.hostID
        let root = partition.map { storageDirectory.appendingPathComponent($0, isDirectory: true) } ?? storageDirectory
        let storage: GuiPluginPreviewStorage
        if let (host, existing) = selectedStorage, host == key { storage = existing }
        else {
            storage = try GuiPluginPreviewStorage(directory: root, connectionID: expectedHost.hostID)
            selectedStorage = (key, storage)
        }
        let bundleCache: GuiPluginBundleCodeCache
        if let (host, existing) = selectedBundleCache, host == key { bundleCache = existing }
        else {
            bundleCache = try GuiPluginBundleCodeCache(directory: root.appendingPathComponent("bundle-cache", isDirectory: true), hostID: expectedHost.hostID)
            selectedBundleCache = (key, bundleCache)
        }
        let responseCache: GuiPluginResponseCache
        if let existing = responseCaches[key] { responseCache = existing }
        else {
            let hostDigest = SHA256.hash(data: Data(GuiPluginNativeContext.runtimeKey(hostID: expectedHost.hostID).utf8)).map { String(format: "%02x", $0) }.joined()
            responseCache = try GuiPluginResponseCache(directory: root.appendingPathComponent("response-cache", isDirectory: true).appendingPathComponent(hostDigest, isDirectory: true))
            if responseCaches.count >= 8 { responseCaches.removeAll() }
            responseCaches[key] = responseCache
        }
        let assets = self.assets
        var captured = GuiPluginPreviewCapture(expectedHost: expectedHost, isCurrent: isCurrent, resource: resource, readAsset: { path, limit in try assets.read(path, limit: limit) })
        captured.storage = storage; captured.bundleCache = bundleCache; captured.responseCache = responseCache; captured.readGui = readGui; captured.openGui = openGui
        return captured
    }
}

enum GuiPluginPreviewResponseHeaders {
    static func checked(_ values: [String: String]) throws -> [String: String] {
        var result: [String: String] = [:]
        for (key, value) in values {
            let name = key.lowercased()
            guard ["x-yuri-file-exists", "x-yuri-gui-revision", "x-yuri-gui-code"].contains(name), result[name] == nil,
                  value.utf8.count <= 1024, !value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
                  name != "x-yuri-file-exists" || ["true", "false"].contains(value),
                  name != "x-yuri-gui-revision" || value.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
                  name != "x-yuri-gui-code" || ["cached", "full"].contains(value) else { throw GuiPluginPreviewFailure.response }
            result[name] = value
        }
        return result
    }
}

@MainActor struct GuiPluginPreviewByteStream {
    let status: Int
    let mime: String
    let read: (_ limit: Int) async throws -> Data?
    let cancel: () -> Void
    var headers: [String: String] = [:]
}

@MainActor final class GuiPluginPreviewStreamLease {
    let status: Int
    let mime: String
    let headers: [String: String]
    private let stream: GuiPluginPreviewByteStream
    private let check: () throws -> Void
    private var closed = false, reading = false
    init(_ stream: GuiPluginPreviewByteStream, check: @escaping () throws -> Void) throws {
        try check()
        guard (200...599).contains(stream.status), !(300..<400).contains(stream.status), !stream.mime.contains("\r"), !stream.mime.contains("\n") else { throw GuiPluginPreviewFailure.response }
        headers = try GuiPluginPreviewResponseHeaders.checked(stream.headers)
        self.stream = stream; self.check = check; status = stream.status; mime = stream.mime
    }
    func next() async throws -> Data? {
        try check(); guard !closed, !reading else { throw GuiPluginPreviewFailure.stale }
        reading = true; defer { reading = false }
        do {
            let bytes = try await stream.read(65536)
            try Task.checkCancellation(); try check(); guard !closed else { throw GuiPluginPreviewFailure.stale }
            if let bytes { guard !bytes.isEmpty, bytes.count <= 65536 else { throw GuiPluginPreviewFailure.limit } }
            else { stop() }
            return bytes
        } catch { stop(); throw error }
    }
    func stop() { if closed { return }; closed = true; stream.cancel() }
    /// Retry can reuse request IDs. Always stop this captured instance; remove
    /// only when this document and read task still own its registry slot.
    func retire(from registry: inout [String: GuiPluginPreviewStreamLease], requestID: String, document: String, currentDocument: String, task: UUID, currentTask: UUID?) {
        stop()
        guard document == currentDocument, currentTask == task, registry[requestID] === self else { return }
        registry.removeValue(forKey: requestID)
    }
}

struct GuiPluginPreviewBootstrap {
    let runtimeKey: String
    let locale: String
    let mode: String
    let themeCSS: String
    /// Exact existing guiPreferencesKey(runtimeKey), supplied by the application.
    let preferenceKey: String
    var json: [String: Any] { ["runtimeKey": runtimeKey, "locale": locale, "mode": mode, "themeCSS": themeCSS, "preferenceKey": preferenceKey, "network": ["ready": false]] }
}

/// Data from the operation owner, independently checked against native admission.
/// Never evaluate it as JavaScript or interpolate it into HTML/script/style tags.
struct GuiPluginNativeContext {
    let runtimeKey: String
    let preferenceKey: String
    let locale: String
    let mode: String
    let themeCSS: String
    let labels: GuiPluginPreviewLabels
    static func runtimeKey(hostID: String) -> String { "nsh:" + hostID }
    static func preferenceKey(runtimeKey: String) -> String {
        let identity = Data(runtimeKey.utf8).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        return "yuri.inst." + identity + ".gui-plugins.disabled"
    }
    init(_ input: Any?, expectedHost: RuntimeHostScope) throws {
        guard let args = input as? [String: Any], Set(args.keys) == ["runtimeKey", "preferenceKey", "locale", "mode", "themeCSS", "labels"],
              let runtimeKey = args["runtimeKey"] as? String, runtimeKey == Self.runtimeKey(hostID: expectedHost.hostID), runtimeKey.utf8.count <= 2048,
              let preferenceKey = args["preferenceKey"] as? String, preferenceKey == Self.preferenceKey(runtimeKey: runtimeKey),
              let locale = args["locale"] as? String, ["en", "zh-CN", "zh-TW", "ja", "ko", "fr", "es", "pl", "pt-BR", "uk"].contains(locale),
              let mode = args["mode"] as? String, ["light", "dark"].contains(mode),
              let css = args["themeCSS"] as? String, !css.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, css.utf8.count <= 512 * 1024,
              !css.contains("\0"), css.range(of: "</(?:script|style)\\b", options: [.regularExpression, .caseInsensitive]) == nil,
              let rawLabels = args["labels"] as? [String: String], Set(rawLabels.keys) == ["loading", "failed", "back", "close", "retry", "source", "preview"],
              rawLabels.values.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf8.count <= 2048 && !$0.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) }) else { throw GuiPluginPreviewFailure.invalid }
        self.runtimeKey = runtimeKey; self.preferenceKey = preferenceKey; self.locale = locale; self.mode = mode; themeCSS = css
        labels = GuiPluginPreviewLabels(loading: rawLabels["loading"]!, failed: rawLabels["failed"]!, back: rawLabels["back"]!, close: rawLabels["close"]!, retry: rawLabels["retry"]!, source: rawLabels["source"]!, preview: rawLabels["preview"]!)
    }
    var bootstrap: GuiPluginPreviewBootstrap { GuiPluginPreviewBootstrap(runtimeKey: runtimeKey, locale: locale, mode: mode, themeCSS: themeCSS, preferenceKey: preferenceKey) }
}

/// Native persistent backend for the official synchronous GUI storage API.
/// Only this Host's plugin state/preferences live here; bootstrap/options do not.
@MainActor final class GuiPluginPreviewStorage {
    private let file: URL
    private let preferenceKey: String
    private let runtimeKey: String
    private var values: [String: String]
    convenience init(directory: URL, connectionID: String) throws {
        let runtimeKey = GuiPluginNativeContext.runtimeKey(hostID: connectionID)
        try self.init(directory: directory, runtimeKey: runtimeKey, preferenceKey: GuiPluginNativeContext.preferenceKey(runtimeKey: runtimeKey))
    }
    func matches(runtimeKey: String, preferenceKey: String) -> Bool { self.runtimeKey == runtimeKey && self.preferenceKey == preferenceKey }
    init(directory: URL, runtimeKey: String, preferenceKey: String) throws {
        guard directory.isFileURL, !runtimeKey.isEmpty, !preferenceKey.isEmpty else { throw GuiPluginPreviewFailure.invalid }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let name = Data(runtimeKey.utf8).base64EncodedString().replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "+", with: "-")
        file = directory.appendingPathComponent(name + ".json")
        self.preferenceKey = preferenceKey
        self.runtimeKey = runtimeKey
        if FileManager.default.fileExists(atPath: file.path) {
            guard let stored = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: String] else { throw GuiPluginPreviewFailure.response }
            values = stored
        } else { values = [:] }
    }
    func transact(_ input: Any?) throws -> Any {
        guard let args = input as? [String: Any], let method = args["method"] as? String else { throw GuiPluginPreviewFailure.invalid }
        if method == "keys" { return values.keys.sorted() }
        if method == "clear" { try commit([:]); return true }
        guard let key = args["key"] as? String else { throw GuiPluginPreviewFailure.invalid }
        if key != preferenceKey {
            guard key.hasPrefix("yuri.gui-plugin."), let data = String(key.dropFirst("yuri.gui-plugin.".count)).data(using: .utf8),
                  let identity = try JSONSerialization.jsonObject(with: data) as? [Any], identity.first as? String == runtimeKey else { throw GuiPluginPreviewFailure.invalid }
        }
        if method == "get" { return values[key].map { $0 as Any } ?? NSNull() }
        var next = values
        if method == "set", let value = args["value"] as? String { next[key] = value }
        else if method == "remove" { next.removeValue(forKey: key) }
        else { throw GuiPluginPreviewFailure.invalid }
        try commit(next); return true
    }
    private func commit(_ next: [String: String]) throws {
        let bytes = try JSONSerialization.data(withJSONObject: next, options: [.sortedKeys])
        #if os(iOS)
        try bytes.write(to: file, options: [.atomic, .completeFileProtection])
        #else
        try bytes.write(to: file, options: [.atomic])
        #endif
        values = next
    }
}

/// Resolved by the owning NSH i18n caller, not a second native translation table.
struct GuiPluginPreviewLabels {
    let loading: String
    let failed: String
    let back: String
    let close: String
    let retry: String
    var source: String? = nil
    var preview: String? = nil
}

/// Immutable, bounded snapshot of explicitly staged application assets. No scan,
/// plugin download, inferred entrypoint or fallback HTML. The build owner passes
/// the actual separate browser composition manifest from its trusted bundle.
struct GuiPluginPreviewAssets {
    private let entries: [String: ResourceWebPreviewResponse]
    init(stagedDirectory: URL) throws {
        let file = stagedDirectory.appendingPathComponent("manifest.json")
        let handle = try FileHandle(forReadingFrom: file)
        let data: Data
        do { data = try handle.read(upToCount: 131073) ?? Data(); try handle.close() }
        catch { try? handle.close(); throw error }
        guard data.count <= 131072, let root = try JSONSerialization.jsonObject(with: data) as? [String: Any], root["version"] as? Int == 1,
              root["entry"] as? String == GuiPluginPreviewScope.entry, let assets = root["assets"] as? [String: [String: Any]] else { throw GuiPluginPreviewFailure.invalid }
        var types: [String: String] = [:]
        for (path, value) in assets { guard let mime = value["mime"] as? String else { throw GuiPluginPreviewFailure.invalid }; types[path] = mime }
        try self.init(directory: stagedDirectory, manifest: types)
        for (path, value) in assets {
            guard let response = entries[path], let count = value["bytes"] as? Int, count == response.data.count,
                  let digest = value["sha256"] as? String,
                  digest == SHA256.hash(data: response.data).map({ String(format: "%02x", $0) }).joined() else { throw GuiPluginPreviewFailure.response }
        }
    }
    init(directory: URL, manifest: [String: String]) throws {
        guard directory.isFileURL, manifest[GuiPluginPreviewScope.entry]?.split(separator: ";").first == "text/html",
              !manifest.isEmpty, manifest.count <= 256 else { throw GuiPluginPreviewFailure.invalid }
        let root = directory.resolvingSymlinksInPath().standardizedFileURL
        var entries: [String: ResourceWebPreviewResponse] = [:], total = 0
        for (path, mime) in manifest {
            guard let url = URL(string: GuiPluginPreviewScope.scheme + "://bundle" + path),
                  try GuiPluginPreviewScope.asset(url, owner: "bundle") == path,
                  !mime.isEmpty, !mime.contains("\r"), !mime.contains("\n") else { throw GuiPluginPreviewFailure.invalid }
            let file = root.appendingPathComponent(String(path.dropFirst())).resolvingSymlinksInPath().standardizedFileURL
            guard file.path.hasPrefix(root.path + "/") else { throw GuiPluginPreviewFailure.invalid }
            let handle = try FileHandle(forReadingFrom: file)
            let data: Data
            do { data = try handle.read(upToCount: GuiPluginPreviewScope.limit + 1) ?? Data(); try handle.close() }
            catch { try? handle.close(); throw error }
            guard data.count <= GuiPluginPreviewScope.limit, data.count <= ResourceWebPreviewScope.totalLimit - total else { throw GuiPluginPreviewFailure.limit }
            total += data.count
            entries[path] = ResourceWebPreviewResponse(status: 200, mime: mime, data: data)
        }
        self.entries = entries
    }
    func read(_ path: String, limit: Int) throws -> ResourceWebPreviewResponse {
        guard limit > 0, limit <= GuiPluginPreviewScope.limit, let response = entries[path] else { throw GuiPluginPreviewFailure.unavailable }
        guard response.data.count <= limit else { throw GuiPluginPreviewFailure.limit }
        return response
    }
}

struct GuiPluginPreviewScope {
    static let scheme = "yuri-plugin"
    static let entry = "/index.html"
    static let limit = ResourceWebPreviewScope.responseLimit
    static let replyLimit = 32 * 1024 * 1024
    // The existing host evaluates official CJS. CSP permits that operation only
    // inside this isolated, ephemeral content document; it grants no native main.
    static let policy = "default-src 'none'; script-src 'self' blob: 'unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' blob:; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    // Resource documents execute scripts in an opaque sandbox origin. Omitting
    // allow-same-origin is essential: main-frame message checks alone cannot
    // stop a same-origin child from invoking the parent's eval/Function.
    // The scheme remains readable for scripts/fonts/simple GETs; native still
    // admits every individual URL against the captured owner and workspace.
    static let resourcePolicy = "default-src 'none'; sandbox allow-scripts allow-modals allow-downloads; script-src yuri-plugin: blob: 'unsafe-eval' 'unsafe-inline'; style-src yuri-plugin: 'unsafe-inline'; img-src yuri-plugin: data: blob:; font-src yuri-plugin: data:; connect-src yuri-plugin:; frame-src yuri-plugin: blob:; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    static func responseHeaders(_ response: ResourceWebPreviewResponse, applicationDocument: Bool, networkReady: Bool = false) -> [String: String] {
        var localPolicy = applicationDocument ? policy : resourcePolicy
        if networkReady {
            let networkDirectives: Set<String> = ["script-src", "style-src", "img-src", "font-src", "frame-src"]
            localPolicy = localPolicy.split(separator: ";").map { clause in
                let name = clause.split(separator: " ").first.map(String.init)
                if name == "connect-src" { return String(clause) + " http: https: ws: wss:" }
                if let name, networkDirectives.contains(name) { return String(clause) + " http: https:" }
                return String(clause)
            }.joined(separator: ";") + "; media-src http: https:"
        }
        var headers = ["Content-Type": response.mime, "Content-Security-Policy": localPolicy + (response.contentSecurityPolicy.map { ", " + $0 } ?? ""), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff"]
        if !applicationDocument {
            // Opaque resource frames may read their scoped assets without
            // credentials. The privileged application entry never opts in.
            headers["Access-Control-Allow-Origin"] = "*"
            headers["Cross-Origin-Resource-Policy"] = "cross-origin"
        }
        return headers
    }
    static func asset(_ url: URL, owner: String) throws -> String {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false), parts.scheme == scheme, parts.host == owner,
              parts.user == nil, parts.password == nil, parts.port == nil, parts.query == nil, parts.fragment == nil,
              let path = parts.percentEncodedPath.removingPercentEncoding, ResourceWebPreviewScope.canonicalFile(path),
              !path.contains("%"), path == entry || path.hasPrefix("/assets/") else { throw GuiPluginPreviewFailure.invalid }
        return path
    }
    /// Exact bootstrap GETs and the installed official SDK's POST RPC route.
    /// Other SDK requests still fail explicitly rather than gaining a general proxy.
    static func request(_ input: Any?) throws -> String {
        try GuiPluginPreviewRequest(input).route
    }
}

struct GuiPluginPreviewRequest {
    let method: String
    let route: String
    let headers: [String: String]
    let body: Data?
    init(method: String, route: String, headers: [String: String], body: Data?) {
        self.method = method; self.route = route; self.headers = headers; self.body = body
    }
    init(_ input: Any?) throws {
        guard let args = input as? [String: Any], Set(args.keys).isSubset(of: ["method", "route", "headers", "body"]), let method = args["method"] as? String,
              let route = args["route"] as? String, route.utf8.count <= 16384, route.hasPrefix("/api/"), !route.hasPrefix("//"),
              !route.contains("\\"), !route.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
              let url = URLComponents(string: route), url.scheme == nil, url.host == nil, url.fragment == nil,
              let decoded = url.percentEncodedPath.removingPercentEncoding,
              !decoded.contains("\\"), !decoded.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else { throw GuiPluginPreviewFailure.invalid }
        let read = method == "GET" && ["/api/plugin", "/api/plugin/gui", "/api/fs/stat", "/api/fs/read", "/api/fs/list", "/api/fs/find"].contains(url.percentEncodedPath)
        let rpc = method == "POST" && url.percentEncodedPath.range(of: "^/api/rpc/[^/]+/[^/]+$", options: .regularExpression) != nil
        guard read || rpc, !url.percentEncodedPath.split(separator: "/").contains(where: { [".", ".."].contains(String($0).removingPercentEncoding ?? "..") }) else { throw GuiPluginPreviewFailure.unsupported }
        let forbidden: Set<String> = ["authorization", "token", "access_token", "api_key", "apikey", "oc_client_token", "yuri_client_token", "yuri_url_token", "yuri_preview_token"]
        guard !(url.queryItems ?? []).contains(where: { forbidden.contains($0.name.lowercased()) || ($0.value ?? "").unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) }) else { throw GuiPluginPreviewFailure.invalid }
        let rawHeaders = args["headers"] ?? [String: String]()
        guard let headers = rawHeaders as? [String: String] else { throw GuiPluginPreviewFailure.invalid }
        let allowed: Set<String> = ["accept", "content-type", "x-opencode-directory", "x-opencode-workspace", "x-yuri-gui-revision"]
        var normalized: [String: String] = [:]
        for (key, value) in headers {
            let name = key.lowercased()
            guard allowed.contains(name), normalized[name] == nil, !value.contains("\r"), !value.contains("\n"), !value.contains("\0") else { throw GuiPluginPreviewFailure.invalid }
            normalized[name] = value
        }
        if let value = args["body"] {
            guard !read, let text = value as? String, text.utf8.count <= GuiPluginPreviewScope.replyLimit else { throw GuiPluginPreviewFailure.invalid }
            body = Data(text.utf8)
        } else { body = nil }
        self.method = method; self.route = route; self.headers = normalized
    }
}

/// Foundation lifecycle is also exercised without WebKit, UIKit or an engine.
@MainActor final class GuiPluginPreviewLease {
    private let transport: ResourceWebPreviewTransport
    let expectedHost: RuntimeHostScope
    private let isCurrent: (RuntimeHostScope) -> Bool
    private let readGui: ((RuntimeHostScope, GuiPluginPreviewRequest, Int) async throws -> GuiPluginPreviewResponse)?
    private(set) var closed = false
    init(_ transport: ResourceWebPreviewTransport, expectedHost: RuntimeHostScope, isCurrent: @escaping (RuntimeHostScope) -> Bool, readGui: ((RuntimeHostScope, GuiPluginPreviewRequest, Int) async throws -> GuiPluginPreviewResponse)? = nil) { self.transport = transport; self.expectedHost = expectedHost; self.isCurrent = isCurrent; self.readGui = readGui }
    func check() throws {
        try Task.checkCancellation()
        guard !closed, isCurrent(expectedHost), transport.isCurrent() else { throw GuiPluginPreviewFailure.stale }
    }
    func read(_ input: Any?) async throws -> GuiPluginPreviewResponse {
        try check()
        return try await read(GuiPluginPreviewRequest(input))
    }
    func read(_ request: GuiPluginPreviewRequest) async throws -> GuiPluginPreviewResponse {
        try check()
        var result: GuiPluginPreviewResponse
        if request.method == "GET", URLComponents(string: request.route)?.path == "/api/fs/stat", request.headers.isEmpty {
            let response = try await transport.readFile(request.route, GuiPluginPreviewScope.limit)
            result = GuiPluginPreviewResponse(status: response.status, mime: response.mime, data: response.data)
        } else {
            guard let readGui else { throw GuiPluginPreviewFailure.unsupported }
            result = try await readGui(expectedHost, request, GuiPluginPreviewScope.replyLimit)
        }
        try check()
        guard (200...599).contains(result.status), !(300..<400).contains(result.status), result.data.count <= GuiPluginPreviewScope.replyLimit,
              !result.mime.contains("\r"), !result.mime.contains("\n") else { throw GuiPluginPreviewFailure.response }
        result.headers = try GuiPluginPreviewResponseHeaders.checked(result.headers)
        return result
    }
    func close() { closed = true }
}

#if canImport(UIKit) && canImport(WebKit)
import UIKit
import WebKit
import Network

@MainActor final class GuiPluginPreviewBridge: NSObject, UIAdaptivePresentationControllerDelegate {
    private weak var controller: UIViewController?
    private let capture: (RuntimeHostScope, [String: Any]?, String?) throws -> GuiPluginPreviewCapture
    private let ownership = GuiPluginPreviewOwnership()
    private let hostHints = GuiPluginHostHintCache()
    private var cachedBlockRules: WKContentRuleList?
    private var cachedProxyRules: WKContentRuleList?
    private var sharedDataStore: WKWebsiteDataStore?
    private var sharedDataStoreScope: (hostID: String, lease: UUID)?
    private var surface: GuiPluginPreviewSurface?
    private weak var navigation: UINavigationController?
    private var presenting = false
    private var afterPresentation: (() -> Void)?
    private var operation: Task<Void, Never>?
    private var deadline: Task<Void, Never>?
    private var completion: CheckedContinuation<Any?, Error>?
    /// A matched resource-sheet file preview, embedded by the `yuri.gui.previewContent` component instead of a modal.
    private var inline: (id: String, owner: String, attached: Bool)?
    var sendEvent: ((String, [String: Any]) -> Bool)?
    init(controller: UIViewController, capture: @escaping (RuntimeHostScope, [String: Any]?, String?) throws -> GuiPluginPreviewCapture) {
        self.controller = controller; self.capture = capture
    }
    private func resolveBlockRules() async throws -> WKContentRuleList {
        if let cachedBlockRules { return cachedBlockRules }
        guard let rules = try await WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "yuri-plugin-no-network", encodedContentRuleList: ResourceWebPreviewScope.networkRules) else { throw GuiPluginPreviewFailure.response }
        cachedBlockRules = rules
        return rules
    }
    private func resolveProxyRules() async -> WKContentRuleList? {
        if let cachedProxyRules { return cachedProxyRules }
        let compiled = await GuiPluginPreviewSurface.compileProxyRules()
        cachedProxyRules = compiled
        return compiled
    }
    func present(_ input: Any?) async throws -> Any? {
        guard UIApplication.shared.applicationState == .active else { throw GuiPluginPreviewFailure.stale }
        let intent = try GuiPluginPreviewIntent(input)
        let ticket = try ownership.begin(input, capture: { try capture($0, intent.remote, intent.directory) }, requireContext: true)
        return try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { continuation in
                completion = continuation
                operation = Task {
                    do { try await prepareAndPresent(ticket) }
                    catch { terminate(ticket, result: .failure(error), animated: false) }
                }
                if ticket.intent.isCatalog {
                    deadline = Task { [weak self] in
                        do { try await Task.sleep(nanoseconds: 30_000_000_000) } catch { return }
                        self?.terminate(ticket, result: .failure(GuiPluginPreviewFailure.response), animated: false)
                    }
                }
            }
        }, onCancel: {
            Task { @MainActor [weak self] in self?.terminate(ticket, result: .failure(CancellationError()), animated: false) }
        })
    }
    private func prepareAndPresent(_ ticket: GuiPluginPreviewOwnership.Ticket) async throws {
        try Task.checkCancellation()
        let intent = ticket.intent, captured = ticket.captured
        guard ownership.matches(ticket), surface == nil, let controller, canPresent(intent, from: controller) else { throw GuiPluginPreviewFailure.busy }
        guard captured.readGui != nil || captured.openGui != nil else { throw GuiPluginPreviewFailure.unsupported }
        guard captured.bootstrap != nil, captured.storage != nil, let labels = captured.labels, labels.source != nil, labels.preview != nil else { throw GuiPluginPreviewFailure.unavailable }
        let lease = GuiPluginPreviewLease(captured.resource, expectedHost: intent.expectedHost, isCurrent: captured.isCurrent, readGui: captured.readGui)
        let current = { [weak self] in self?.ownership.matches(ticket) == true && captured.isCurrent(intent.expectedHost) && captured.resource.isCurrent() && UIApplication.shared.applicationState == .active }
        try lease.check()
        if intent.kind == .file, intent.remote == nil, hostHints.hasConfirmedZeroEnabledPlugins(for: intent.expectedHost) {
            terminate(ticket, result: .success(["closed": true, "matched": false]), animated: false)
            return
        }
        // A chosen app page opens its sheet at once; the plugin document replaces the placeholder when ready.
        if intent.isPage {
            let placeholder = GuiPluginPreviewPlaceholder(loading: labels.loading, close: labels.close)
            placeholder.onClose = { [weak self] in self?.terminate(ticket, result: .success(intent.closedResult), animated: true) }
            try await presentNavigation(WidePreviewNavigationController(rootViewController: placeholder), from: controller, current: current)
        }
        // Never generate an empty/static placeholder if the real browser entry is missing.
        let entry = try await captured.readAsset(GuiPluginPreviewScope.entry, GuiPluginPreviewScope.limit)
        try Task.checkCancellation(); guard current() else { throw GuiPluginPreviewFailure.stale }
        try ResourceWebPreviewScope.validate(entry, document: true)
        let rules = try await resolveBlockRules()
        try Task.checkCancellation(); guard current(), canPresent(intent, from: controller) else { throw GuiPluginPreviewFailure.stale }
        var proxiedRules: WKContentRuleList?
        if #available(iOS 17.0, *), !intent.inventoryOnly, captured.acquireNetwork != nil {
            proxiedRules = await resolveProxyRules()
        }
        let network = proxiedRules == nil ? nil : try await ownership.acquireNetwork(for: ticket, current: current)
        try Task.checkCancellation(); guard current(), canPresent(intent, from: controller) else { throw GuiPluginPreviewFailure.stale }
        if intent.isCatalog, !intent.inventoryOnly, network?.port == nil { throw GuiPluginPreviewFailure.unavailable }
        let dataStore = intent.inventoryOnly || intent.remote != nil ? WKWebsiteDataStore.nonPersistent() : resolveDataStore(for: intent.expectedHost)
        let surface = GuiPluginPreviewSurface(intent: intent, capture: captured, labels: labels, lease: lease, entry: entry, rules: rules, proxiedRules: proxiedRules, network: network, dataStore: dataStore, current: current)
        if intent.remote == nil { surface.onInventoryCount = { [weak self] count in self?.hostHints.record(scope: intent.expectedHost, enabledGuiPluginCount: count) } }
        self.surface = surface
        surface.onClose = { [weak self] in self?.terminate(ticket, result: .success(intent.closedResult), animated: true) }
        if intent.isPage, captured.acquireNetwork != nil {
            surface.retryNetwork = { [weak self] in
                guard let self else { throw CancellationError() }
                self.ownership.releaseStaleNetwork(for: ticket)
                return try await self.ownership.acquireNetwork(for: ticket, current: current)
            }
        }
        if intent.isPage, let nav = navigation {
            nav.setViewControllers([surface], animated: false)
            _ = try await surface.prepare()
            try Task.checkCancellation(); guard current() else { throw GuiPluginPreviewFailure.stale }
            return
        }
        let matched = try await surface.prepare(frame: controller.view.bounds)
        try Task.checkCancellation(); guard current(), canPresent(intent, from: controller) else { throw GuiPluginPreviewFailure.stale }
        if intent.isCatalog {
            guard let catalog = surface.catalog else { throw GuiPluginPreviewFailure.response }
            if let count = catalog.json["enabledPluginCount"] as? Int { hostHints.record(scope: intent.expectedHost, enabledGuiPluginCount: count) }
            terminate(ticket, result: .success(catalog.json), animated: false)
            return
        }
        if !matched, !intent.isPage {
            terminate(ticket, result: .success(["closed": true, "matched": false]), animated: false)
            return
        }
        if let inlineOwner = intent.inlineOwner {
            try mountInline(ticket, owner: inlineOwner)
            return
        }
        try await presentNavigation(WidePreviewNavigationController(rootViewController: surface), from: controller, current: current)
    }
    private func presentNavigation(_ nav: UINavigationController, from controller: UIViewController, current: () -> Bool) async throws {
        guard let host = await awaitPresenter(from: controller, current: current), !Task.isCancelled, current() else { throw GuiPluginPreviewFailure.stale }
        if let wideNav = nav as? WidePreviewNavigationController {
            wideNav.configurePresentation(for: host)
        }
        navigation = nav; presenting = true
        host.present(nav, animated: true) { [self] in
            presenting = false
            let dismiss = afterPresentation; afterPresentation = nil
            dismiss?()
        }
        if nav.presentingViewController == nil && !nav.isBeingPresented {
            presenting = false
            afterPresentation = nil
            navigation = nil
            throw GuiPluginPreviewFailure.busy
        }
        nav.presentationController?.delegate = self
    }
    /// Asks the resource sheet owner to mount this ticket in place; the sheet keeps its own presentation.
    private func mountInline(_ ticket: GuiPluginPreviewOwnership.Ticket, owner: String) throws {
        let id = UUID().uuidString
        inline = (id, owner, false)
        guard sendEvent?("plugins.preview.sheet", ["ticket": id, "open": true, "inlineOwner": owner]) == true else {
            inline = nil; throw GuiPluginPreviewFailure.unavailable
        }
        deadline = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
            guard let self, self.inline?.id == id, self.inline?.attached == false else { return }
            self.terminate(ticket, result: .failure(GuiPluginPreviewFailure.unavailable), animated: false)
        }
    }
    /// Called by the embedding component whenever its ticket or window changes.
    func attachInline(_ ticketID: String?, in container: UIView) {
        guard let mount = inline, mount.id == ticketID, container.window != nil, let surface, let ticket = ownership.active, ownership.matches(ticket) else { return }
        if mount.attached { return }
        var responder: UIResponder? = container
        while let next = responder, !(next is UIViewController) { responder = next.next }
        guard let parent = responder as? UIViewController else { return }
        parent.addChild(surface)
        surface.view.frame = container.bounds
        surface.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.addSubview(surface.view)
        surface.didMove(toParent: parent)
        inline?.attached = true
        deadline?.cancel(); deadline = nil
    }
    private func presenter(from root: UIViewController) -> UIViewController? {
        guard root.viewIfLoaded?.window != nil else { return nil }
        var current = root
        while let presented = current.presentedViewController {
            if presented.isBeingDismissed { return nil }
            current = presented
        }
        return current.viewIfLoaded?.window != nil && !current.isBeingPresented && !current.isBeingDismissed ? current : nil
    }
    private func canPresent(_ intent: GuiPluginPreviewIntent, from controller: UIViewController) -> Bool {
        if intent.isCatalog { return true }
        if intent.isPage, let navigation { return !navigation.isBeingDismissed }
        guard controller.viewIfLoaded?.window != nil else { return false }
        var current = controller
        while let presented = current.presentedViewController {
            if presented.isBeingDismissed { return false }
            current = presented
        }
        return current.viewIfLoaded?.window != nil && !current.isBeingDismissed
    }
    private func awaitPresenter(from root: UIViewController, current: () -> Bool) async -> UIViewController? {
        while current() {
            if let host = presenter(from: root) { return host }
            guard root.viewIfLoaded?.window != nil else { return nil }
            var top = root
            while let presented = top.presentedViewController {
                if presented.isBeingDismissed { return nil }
                top = presented
            }
            guard top.isBeingPresented, let transition = top.transitionCoordinator else { return nil }
            let completed = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                var pending: CheckedContinuation<Bool, Never>? = continuation
                func finish(_ completed: Bool) {
                    guard let continuation = pending else { return }
                    pending = nil
                    continuation.resume(returning: completed)
                }
                // UIKit may still invoke completion even when animate(alongsideTransition:) returns false.
                let accepted = transition.animate(alongsideTransition: nil) { context in
                    finish(!context.isCancelled)
                }
                if !accepted { finish(false) }
            }
            if !completed { return nil }
        }
        return nil
    }
    private func resolveDataStore(for scope: RuntimeHostScope) -> WKWebsiteDataStore {
        if let existing = sharedDataStore, let bound = sharedDataStoreScope,
           bound.hostID == scope.hostID, bound.lease == scope.lease {
            return existing
        }
        let created = WKWebsiteDataStore.nonPersistent()
        sharedDataStore = created
        sharedDataStoreScope = (scope.hostID, scope.lease)
        return created
    }
    func invalidate() {
        hostHints.invalidate()
        sharedDataStore = nil
        sharedDataStoreScope = nil
        if let ticket = ownership.active { terminate(ticket, result: .failure(GuiPluginPreviewFailure.stale), animated: false) }
    }
    func close(_ input: Any?) async throws {
        if let ticket = try ownership.closing(input, capture: { try capture($0, nil, nil) }) {
            let result: Result<Any?, Error> = ticket.intent.isPage && navigation != nil
                ? .success(ticket.intent.closedResult) : .failure(CancellationError())
            terminate(ticket, result: result, animated: false)
            await ownership.waitClosed(ticket)
        }
    }
    func refresh(_ input: Any?) throws {
        guard let args = input as? [String: Any], Set(args.keys) == ["expectedHost"] else { throw GuiPluginPreviewFailure.invalid }
        let expectedHost = try RuntimeHostScope(args["expectedHost"])
        let captured = try capture(expectedHost, nil, nil)
        guard captured.expectedHost == expectedHost, captured.isCurrent(expectedHost), captured.resource.isCurrent() else {
            throw GuiPluginPreviewFailure.stale
        }
        hostHints.invalidate()
        captured.responseCache?.invalidateFreshness()
        if let active = ownership.active, active.intent.expectedHost == expectedHost, !active.intent.isCatalog {
            surface?.refreshLive()
        }
    }
    private func terminate(_ ticket: GuiPluginPreviewOwnership.Ticket, result: Result<Any?, Error>, animated: Bool) {
        guard ownership.startClosing(ticket) else { return }
        deadline?.cancel(); deadline = nil
        let work = operation; operation = nil
        let pending = completion; completion = nil
        let old = surface; surface = nil
        let nav = navigation; navigation = nil
        if let mount = inline {
            inline = nil
            if let old, old.parent != nil { old.willMove(toParent: nil); old.view.removeFromSuperview(); old.removeFromParent() }
            _ = sendEvent?("plugins.preview.sheet", ["ticket": mount.id, "open": false, "inlineOwner": mount.owner])
        }
        old?.stop(); nav?.presentationController?.delegate = nil; work?.cancel()
        let settled = { [self] in if ownership.retire(ticket) { pending?.resume(with: result) } }
        let dismiss = {
            guard let nav else { settled(); return }
            if nav.isBeingDismissed, let transition = nav.transitionCoordinator {
                var dismissed = false
                let finishDismiss = {
                    guard !dismissed else { return }
                    dismissed = true
                    if nav.presentingViewController != nil { nav.dismiss(animated: animated, completion: settled) }
                    else { settled() }
                }
                let accepted = transition.animate(alongsideTransition: nil, completion: { context in
                    guard !dismissed else { return }
                    dismissed = true
                    if context.isCancelled { nav.dismiss(animated: animated, completion: settled) }
                    else { settled() }
                })
                if accepted { return }
                finishDismiss()
                return
            }
            if nav.presentingViewController != nil { nav.dismiss(animated: animated, completion: settled) }
            else { settled() }
        }
        if presenting { afterPresentation = dismiss }
        else { dismiss() }
    }
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard let ticket = ownership.active, presentationController.presentedViewController === navigation else { return }
        terminate(ticket, result: .success(ticket.intent.closedResult), animated: false)
    }
}

/// Large app-grid artwork plus one caption, matching the JS `gui-apps-loading` banner.
@MainActor private final class GuiPluginPreviewLoadingView: UIView {
    private final class Artwork: UIView {
        override init(frame: CGRect) { super.init(frame: frame); isOpaque = false }
        required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }
        override func draw(_ rect: CGRect) {
            let scale = bounds.width / 96
            for (index, origin) in [CGPoint(x: 14, y: 14), CGPoint(x: 52, y: 14), CGPoint(x: 14, y: 52), CGPoint(x: 52, y: 52)].enumerated() {
                let tile = CGRect(x: origin.x * scale, y: origin.y * scale, width: 30 * scale, height: 30 * scale)
                if index == 3 {
                    UIColor.secondaryLabel.withAlphaComponent(0.35).setFill()
                    UIBezierPath(roundedRect: tile, cornerRadius: 9 * scale).fill()
                } else {
                    let path = UIBezierPath(roundedRect: tile.insetBy(dx: 0.75 * scale, dy: 0.75 * scale), cornerRadius: 8.25 * scale)
                    UIColor.tertiarySystemFill.setFill(); path.fill()
                    path.lineWidth = 1.5 * scale
                    UIColor.secondaryLabel.withAlphaComponent(0.7).setStroke(); path.stroke()
                }
            }
        }
    }
    private let artwork = Artwork()
    init(caption: String) {
        super.init(frame: .zero)
        backgroundColor = .systemBackground
        isAccessibilityElement = true; accessibilityLabel = caption; accessibilityTraits = .updatesFrequently
        let label = UILabel()
        label.text = caption; label.textColor = .secondaryLabel; label.textAlignment = .center; label.numberOfLines = 2
        label.font = .preferredFont(forTextStyle: .subheadline); label.adjustsFontForContentSizeCategory = true
        let stack = UIStackView(arrangedSubviews: [artwork, label])
        stack.axis = .vertical; stack.alignment = .center; stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false; addSubview(stack)
        NSLayoutConstraint.activate([
            artwork.widthAnchor.constraint(equalToConstant: 96), artwork.heightAnchor.constraint(equalToConstant: 96),
            stack.centerXAnchor.constraint(equalTo: centerXAnchor), stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor, constant: 24),
        ])
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }
    override func didMoveToWindow() { super.didMoveToWindow(); restartPulse() }
    override var isHidden: Bool { didSet { if isHidden != oldValue { restartPulse() } } }
    private func restartPulse() {
        artwork.layer.removeAllAnimations(); artwork.alpha = 1
        guard window != nil, !isHidden, !UIAccessibility.isReduceMotionEnabled else { return }
        UIView.animate(withDuration: 0.9, delay: 0, options: [.autoreverse, .repeat, .curveEaseInOut, .allowUserInteraction]) { self.artwork.alpha = 0.45 }
    }
}

/// Presented immediately for a chosen app page until its plugin document exists.
@MainActor private final class GuiPluginPreviewPlaceholder: UIViewController {
    private let loading: String, close: String
    var onClose: (() -> Void)?
    init(loading: String, close: String) { self.loading = loading; self.close = close; super.init(nibName: nil, bundle: nil) }
    required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }
    override func loadView() {
        view = GuiPluginPreviewLoadingView(caption: loading)
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in self?.onClose?() })
        navigationItem.rightBarButtonItem?.accessibilityLabel = close
    }
}

@MainActor private final class GuiPluginPreviewChannel: NSObject, WKURLSchemeHandler, WKScriptMessageHandlerWithReply {
    weak var surface: GuiPluginPreviewSurface?
    init(_ surface: GuiPluginPreviewSurface) { self.surface = surface }
    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) { surface?.start(urlSchemeTask) }
    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) { surface?.cancel(urlSchemeTask) }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        guard let surface else { replyHandler(nil, GuiPluginPreviewFailure.stale.rawValue); return }
        surface.receive(message, reply: replyHandler)
    }
}

@MainActor private final class GuiPluginPreviewSurface: UIViewController, WKNavigationDelegate, WKUIDelegate {
    private let match = GuiPluginPreviewMatch()
    private let labels: GuiPluginPreviewLabels
    private let intent: GuiPluginPreviewIntent, captured: GuiPluginPreviewCapture, lease: GuiPluginPreviewLease
    private let initial: ResourceWebPreviewResponse, rules: WKContentRuleList, dataStore: WKWebsiteDataStore, current: () -> Bool
    private var proxiedRules: WKContentRuleList?, network: GuiNetworkLease?
    private var networkReady = false
    private var documentAdmittedNetwork = false
    private var restoreProxy: (() -> Void)?
    private var retryTask: Task<Void, Never>?
    private var owner: String
    private var documentGeneration = UUID()
    private var web: WKWebView?
    private var sheetHandoff: SheetWebViewHandoff?
    private weak var entryNavigation: WKNavigation?
    private var tasks: [UUID: Task<Void, Never>] = [:]
    private var revalidationQueue: GuiPluginRevalidationQueue?
    private var requestsByID: [String: UUID] = [:]
    private var streams: [String: GuiPluginPreviewStreamLease] = [:]
    private var activeGuiSlots: Int { Set(requestsByID.keys).union(streams.keys).count }
    private var schemes: [ObjectIdentifier: UUID] = [:]
    private var stopped = false
    private var bytes = 0, requests = 0
    private lazy var loadingView = GuiPluginPreviewLoadingView(caption: labels.loading)
    private let failureLabel = UILabel()
    private var retryButton: UIBarButtonItem?
    private var device: GuiPluginDeviceBridge?
    private var resourceResolver: GuiPluginResourceResolver?
    private func deviceBridge() -> GuiPluginDeviceBridge {
        if let device { return device }
        let generation = documentGeneration
        let bridge = GuiPluginDeviceBridge(controller: self, current: { [weak self] in
            guard let self else { return false }; return !self.stopped && self.current() && self.documentGeneration == generation
        }, progress: { [weak self] event in
            guard let self, !self.stopped, self.current(), self.documentGeneration == generation else { return }
            self.web?.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('yuri.gui.device.progress',{detail:event}))", arguments: ["event": event], in: nil, in: .page, completionHandler: nil)
        })
        bridge.preview = web
        device = bridge; return bridge
    }
    var onClose: (() -> Void)?
    var onInventoryCount: ((Int) -> Void)?
    var retryNetwork: (() async throws -> GuiNetworkLease?)?
    private(set) var catalog: GuiPluginAppCatalog?
    init(intent: GuiPluginPreviewIntent, capture: GuiPluginPreviewCapture, labels: GuiPluginPreviewLabels, lease: GuiPluginPreviewLease, entry: ResourceWebPreviewResponse, rules: WKContentRuleList, proxiedRules: WKContentRuleList?, network: GuiNetworkLease?, dataStore: WKWebsiteDataStore, current: @escaping () -> Bool) {
        self.labels = labels
        self.intent = intent; self.captured = capture; self.lease = lease; self.initial = entry; self.rules = rules; self.dataStore = dataStore; self.current = current
        self.proxiedRules = proxiedRules; self.network = network
        self.owner = Self.documentOwner(for: intent.expectedHost)
        super.init(nibName: nil, bundle: nil)
    }
    private static func documentOwner(for scope: RuntimeHostScope) -> String {
        let digest = SHA256.hash(data: Data((scope.hostID + ":" + scope.lease.uuidString).utf8)).prefix(16)
        return digest.map { String(format: "%02x", $0) }.joined()
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }
    override func loadView() {
        let configuration = WKWebViewConfiguration(), channel = GuiPluginPreviewChannel(self)
        configuration.websiteDataStore = dataStore
        configuration.setURLSchemeHandler(channel, forURLScheme: GuiPluginPreviewScope.scheme)
        configuration.userContentController.add(rules)
        if let network, let proxiedRules, #available(iOS 17.0, *) { installProxy(network, rules: proxiedRules, in: configuration) }
        configuration.userContentController.addScriptMessageHandler(channel, contentWorld: .page, name: "guiPluginPreview")
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.allowsAirPlayForMediaPlayback = false
        let web = WKWebView(frame: .zero, configuration: configuration); self.web = web
        edgesForExtendedLayout = [.bottom]
        web.scrollView.contentInsetAdjustmentBehavior = .never
        let headerHeight: CGFloat = !intent.isCatalog && !intent.isPage ? 56 : 0
        sheetHandoff = SheetWebViewHandoff(webView: web, headerHeight: headerHeight)
        web.navigationDelegate = self; web.uiDelegate = self
        if intent.isPage {
            // A sheet can leave a top safe-area inset even below the navigation bar.
            let page = UIView()
            page.backgroundColor = .systemBackground
            web.translatesAutoresizingMaskIntoConstraints = false
            page.addSubview(web)
            NSLayoutConstraint.activate([
                web.topAnchor.constraint(equalTo: page.safeAreaLayoutGuide.topAnchor),
                web.leadingAnchor.constraint(equalTo: page.leadingAnchor),
                web.trailingAnchor.constraint(equalTo: page.trailingAnchor),
                web.bottomAnchor.constraint(equalTo: page.bottomAnchor),
            ])
            view = page
        } else {
            view = web
        }
        navigationItem.leftBarButtonItem = UIBarButtonItem(image: UIImage(systemName: "chevron.backward"), style: .plain, target: self, action: #selector(back))
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in self?.onClose?() })
        retryButton = UIBarButtonItem(systemItem: .refresh, primaryAction: UIAction { [weak self] _ in self?.retry() })
        navigationItem.leftBarButtonItem?.accessibilityLabel = labels.back
        navigationItem.rightBarButtonItem?.accessibilityLabel = labels.close
        retryButton?.accessibilityLabel = labels.retry
        failureLabel.text = labels.failed; failureLabel.numberOfLines = 2
        failureLabel.font = .preferredFont(forTextStyle: .caption1); failureLabel.adjustsFontForContentSizeCategory = true
        loadingView.translatesAutoresizingMaskIntoConstraints = false; view.addSubview(loadingView)
        NSLayoutConstraint.activate([
            loadingView.leadingAnchor.constraint(equalTo: view.leadingAnchor), loadingView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            loadingView.topAnchor.constraint(equalTo: view.topAnchor), loadingView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        reloadDocument()
    }
    static func compileProxyRules() async -> WKContentRuleList? {
        try? await WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "yuri-plugin-proxied-network", encodedContentRuleList: """
        [{"trigger":{"url-filter":"^ftp:"},"action":{"type":"block"}},
         {"trigger":{"url-filter":"^file:"},"action":{"type":"block"}}]
        """)
    }
    @available(iOS 17.0, *)
    private func installProxy(_ network: GuiNetworkLease, rules: WKContentRuleList, in configuration: WKWebViewConfiguration) {
        let store = configuration.websiteDataStore, content = configuration.userContentController
        let previous = store.proxyConfigurations
        restoreProxy = { store.proxyConfigurations = previous }
        content.add(rules)
        network.onPortChanged = { [weak self, weak content] port in
            guard let self, let content else { return }
            self.configureNetwork(port, store: store, content: content)
        }
        configureNetwork(network.port, store: store, content: content)
    }
    @available(iOS 17.0, *)
    private func configureNetwork(_ port: UInt16?, store: WKWebsiteDataStore, content: WKUserContentController) {
        guard !stopped, current(), let port, let endpoint = NWEndpoint.Port(rawValue: port) else {
            if networkReady { content.add(rules) }
            networkReady = false
            if !stopped, current(), documentAdmittedNetwork {
                if intent.isCatalog || intent.isPage { failed() }
            }
            return
        }
        var proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: .ipv4(.loopback), port: endpoint))
        proxy.allowFailover = false
        store.proxyConfigurations = [proxy]
        content.remove(rules)
        networkReady = true
    }
    @objc private func back() {
        if let web, let previous = web.backForwardList.backItem,
           (try? GuiPluginPreviewScope.asset(previous.url, owner: owner)) == GuiPluginPreviewScope.entry { web.goBack() }
        else { onClose?() }
    }
    private func retry() {
        guard !stopped, current() else { onClose?(); return }
        guard #available(iOS 17.0, *), network?.port == nil, let retryNetwork else { reloadDocument(); return }
        guard retryTask == nil else { return }
        retryButton?.isEnabled = false
        retryTask = Task { [weak self] in
            guard let self else { return }
            defer { retryTask = nil; retryButton?.isEnabled = true }
            if proxiedRules == nil { proxiedRules = await Self.compileProxyRules() }
            guard !stopped, current(), !Task.isCancelled else { return }
            if let proxiedRules, let acquired = try? await retryNetwork(), !stopped, current(), let web {
                network?.onPortChanged = nil
                restoreProxy?(); restoreProxy = nil
                network = acquired
                installProxy(acquired, rules: proxiedRules, in: web.configuration)
            }
            guard !stopped, current() else { return }
            reloadDocument()
        }
    }
    private func reloadDocument() {
        entryNavigation = nil
        cancelAll(); bytes = 0; requests = 0; documentGeneration = UUID(); owner = Self.documentOwner(for: intent.expectedHost); documentAdmittedNetwork = false
        navigationItem.titleView = nil; loadingView.isHidden = false; navigationItem.rightBarButtonItems = [navigationItem.rightBarButtonItem].compactMap { $0 }
        if let url = URL(string: GuiPluginPreviewScope.scheme + "://" + owner + GuiPluginPreviewScope.entry) { entryNavigation = web?.load(URLRequest(url: url)) }
    }
    private func failed() {
        if intent.isPage { match.finish(.success(false)) }
        else { match.finish(.failure(GuiPluginPreviewFailure.response)) }
        loadingView.isHidden = true; navigationItem.titleView = failureLabel
        // Native system controls supply localized labels; raw plugin errors never cross to UIKit.
        if let close = navigationItem.rightBarButtonItems?.first, let retryButton { navigationItem.rightBarButtonItems = [close, retryButton] }
    }
    private func cancelAll() { resourceResolver?.stop(); resourceResolver = nil; device?.stop(); device = nil; tasks.values.forEach { $0.cancel() }; tasks.removeAll(); revalidationQueue?.cancelAll(); schemes.removeAll(); requestsByID.removeAll(); streams.values.forEach { $0.stop() }; streams.removeAll(); web?.stopLoading() }
    func stop() {
        guard !stopped else { return }; stopped = true; lease.close(); cancelAll()
        if networkReady { web?.configuration.userContentController.add(rules) }
        networkReady = false
        retryTask?.cancel(); retryTask = nil
        network?.onPortChanged = nil
        match.finish(.failure(CancellationError()))
        sheetHandoff?.detach(); sheetHandoff = nil
        web?.configuration.userContentController.removeScriptMessageHandler(forName: "guiPluginPreview", contentWorld: .page)
        web?.navigationDelegate = nil; web?.uiDelegate = nil; web?.removeFromSuperview(); web = nil
        if isViewLoaded { view = UIView(frame: .zero) }
        restoreProxy?(); restoreProxy = nil
    }
    func checkAdmission(_ expectedHost: RuntimeHostScope) throws {
        guard !stopped, current(), lease.expectedHost == expectedHost else { throw GuiPluginPreviewFailure.stale }
        try lease.check()
    }
    func prepare(frame: CGRect? = nil) async throws -> Bool {
        try Task.checkCancellation(); loadViewIfNeeded()
        if let frame { view.frame = frame }
        return try await match.wait()
    }
    func start(_ scheme: WKURLSchemeTask) {
        guard !stopped, current(), tasks.count < 8, requests < 256, scheme.request.httpMethod == "GET", let url = scheme.request.url else { scheme.didFailWithError(GuiPluginPreviewFailure.invalid); return }
        let path = try? GuiPluginPreviewScope.asset(url, owner: owner)
        guard path != nil || (!intent.inventoryOnly && intent.directory != nil && (url.path.hasPrefix("/__gui/") || url.path.hasPrefix("/api/preview/proxy/"))) else { scheme.didFailWithError(GuiPluginPreviewFailure.invalid); return }
        let key = ObjectIdentifier(scheme), id = UUID(), generation = documentGeneration, currentOwner = owner
        schemes[key] = id; requests += 1
        tasks[id] = Task { [weak self] in
            guard let self else { return }
            do {
                let response: ResourceWebPreviewResponse
                if let path { response = path == GuiPluginPreviewScope.entry ? initial : try await captured.readAsset(path, GuiPluginPreviewScope.limit) }
                else {
                    guard let directory = intent.directory else { throw GuiPluginPreviewFailure.invalid }
                    if resourceResolver == nil { resourceResolver = try GuiPluginResourceResolver(directory: directory, transport: captured.resource, isHostResourceURL: captured.isHostResourceURL) }
                    response = try await resourceResolver!.read(url, owner: currentOwner)
                }
                try Task.checkCancellation(); try lease.check()
                guard !stopped, current(), documentGeneration == generation, schemes[key] == id else { throw GuiPluginPreviewFailure.stale }
                try ResourceWebPreviewScope.validate(response, document: path == GuiPluginPreviewScope.entry)
                guard response.data.count <= ResourceWebPreviewScope.totalLimit - bytes else { throw GuiPluginPreviewFailure.limit }
                bytes += response.data.count
                let isEntry = path == GuiPluginPreviewScope.entry
                if isEntry { documentAdmittedNetwork = networkReady }
                var headers = GuiPluginPreviewScope.responseHeaders(response, applicationDocument: isEntry, networkReady: networkReady && documentAdmittedNetwork)
        if let path, !isEntry, path.hasPrefix("/assets/") { headers["Cache-Control"] = "private, max-age=31536000, immutable" }
                guard let head = HTTPURLResponse(url: url, statusCode: response.status, httpVersion: "HTTP/1.1", headerFields: headers) else { throw GuiPluginPreviewFailure.response }
                scheme.didReceive(head); scheme.didReceive(response.data); scheme.didFinish()
            } catch { if schemes[key] == id, !stopped { scheme.didFailWithError(error); if path != nil { failed() } } }
            if schemes[key] == id { schemes.removeValue(forKey: key) }; tasks.removeValue(forKey: id)
        }
    }
    func cancel(_ scheme: WKURLSchemeTask) { if let id = schemes.removeValue(forKey: ObjectIdentifier(scheme)) { tasks.removeValue(forKey: id)?.cancel() } }
    /// One buffered Host read through the captured lane (readGui, or the pull stream drained here).
    private func readBuffered(_ request: GuiPluginPreviewRequest, generation: UUID) async throws -> GuiPluginPreviewResponse {
        if captured.readGui != nil { return try await lease.read(request) }
        guard let open = captured.openGui else { throw GuiPluginPreviewFailure.unsupported }
        try lease.check()
        let raw = try await open(lease.expectedHost, request)
        let stream = try GuiPluginPreviewStreamLease(raw, check: { [weak self] in
            guard let self, !self.stopped, self.current(), self.documentGeneration == generation else { throw GuiPluginPreviewFailure.stale }
            try self.lease.check()
        })
        defer { stream.stop() }
        var data = Data()
        while let chunk = try await stream.next() {
            guard chunk.count <= GuiPluginPreviewScope.replyLimit - data.count else { throw GuiPluginPreviewFailure.limit }
            data.append(chunk)
        }
        return GuiPluginPreviewResponse(status: stream.status, mime: stream.mime, data: data, headers: stream.headers)
    }
    /// Authoritative inventory or bundle read; bundles reuse persisted code via X-Yuri-Gui-Revision.
    private func fetchCacheable(_ request: GuiPluginPreviewRequest, generation: UUID) async throws -> GuiPluginPreviewResponse {
        guard let bundleCache = captured.bundleCache, let pluginID = GuiPluginBundleCodeCache.pluginID(from: request) else {
            return try await readBuffered(request, generation: generation)
        }
        let cached = bundleCache.read(pluginID: pluginID)
        let first = try await readBuffered(GuiPluginBundleCodeCache.withRevisionHeader(request, token: cached?.token), generation: generation)
        try Task.checkCancellation(); guard !stopped, current(), documentGeneration == generation else { throw GuiPluginPreviewFailure.stale }
        if let materialized = GuiPluginBundleCodeCache.materialize(pluginID: pluginID, cached: cached, response: first, cache: bundleCache) { return materialized }
        let fallback = try await readBuffered(GuiPluginBundleCodeCache.withRevisionHeader(request, token: nil), generation: generation)
        try Task.checkCancellation(); guard !stopped, current(), documentGeneration == generation else { throw GuiPluginPreviewFailure.stale }
        return GuiPluginBundleCodeCache.materialize(pluginID: pluginID, cached: nil, response: fallback, cache: bundleCache) ?? fallback
    }
    /// Triggers an in-place live plugin refresh for an active non-catalog surface.
    func refreshLive() {
        guard !stopped, !intent.isCatalog, current() else { return }
        revalidationQueue?.cancelAll()
        web?.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('yuri.gui.refresh'))", arguments: [:], in: nil, in: .page, completionHandler: nil)
    }
    private func revalidator() -> GuiPluginRevalidationQueue {
        if let revalidationQueue { return revalidationQueue }
        let queue = GuiPluginRevalidationQueue(
            canStart: { [weak self] in
                guard let self else { return false }
                return !self.stopped && self.current() && self.activeGuiSlots < 7
            },
            run: { [weak self] key, request, generation in
                guard let self else { return false }
                guard let fresh = try? await self.fetchCacheable(request, generation: generation), !Task.isCancelled,
                      !self.stopped, self.current(), self.documentGeneration == generation, let cache = self.captured.responseCache else { return false }
                return cache.store(key, fresh)
            },
            onChanged: { [weak self] generation in
                guard let self, !self.stopped, self.current(), self.documentGeneration == generation else { return }
                self.web?.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('yuri.gui.refresh'))", arguments: [:], in: nil, in: .page, completionHandler: nil)
            }
        )
        revalidationQueue = queue
        return queue
    }
    /// Background check after a cache hit; a changed answer refreshes the live document in place.
    private func revalidate(_ request: GuiPluginPreviewRequest, key: GuiPluginResponseCache.Key, generation: UUID) {
        revalidator().enqueue(key: key, request: request, generation: generation)
    }
    private func yieldRevalidationIfNeeded(generation: UUID) async throws {
        guard activeGuiSlots + (revalidationQueue?.inFlightCount ?? 0) >= 8 else { return }
        await revalidationQueue?.yieldAndWait()
        try Task.checkCancellation()
        guard !stopped, current(), documentGeneration == generation else { throw GuiPluginPreviewFailure.stale }
    }
    func receive(_ message: WKScriptMessage, reply: @escaping (Any?, String?) -> Void) {
        guard !stopped, current(), message.frameInfo.isMainFrame, message.webView === web,
              let url = message.frameInfo.request.url, (try? GuiPluginPreviewScope.asset(url, owner: owner)) == GuiPluginPreviewScope.entry,
              let args = message.body as? [String: Any], let name = args["name"] as? String else { reply(nil, GuiPluginPreviewFailure.stale.rawValue); return }
        if name == "intent" {
            guard Set(args.keys) == ["name"] else { reply(nil, GuiPluginPreviewFailure.invalid.rawValue); return }
            reply(intent.json, nil); return
        }
        if name == "bootstrap" {
            guard Set(args.keys) == ["name"] else { reply(nil, GuiPluginPreviewFailure.invalid.rawValue); return }
            guard let bootstrap = captured.bootstrap, captured.storage != nil, !bootstrap.runtimeKey.isEmpty,
                  ["light", "dark"].contains(bootstrap.mode), !bootstrap.locale.isEmpty, !bootstrap.themeCSS.isEmpty,
                  let source = labels.source, let preview = labels.preview else { reply(nil, GuiPluginPreviewFailure.unavailable.rawValue); return }
            var value = bootstrap.json
            value["network"] = ["ready": documentAdmittedNetwork && networkReady && network?.port != nil]
            value["intent"] = intent.json
            var documentLabels = ["loading": labels.loading, "failed": labels.failed, "retry": labels.retry, "source": source, "preview": preview]
            // An embedded file preview has no native bar: the document header carries title, actions and close in one row.
            if intent.inlineOwner != nil { documentLabels["close"] = labels.close }
            value["labels"] = documentLabels
            reply(value, nil); return
        }
        guard let expectedHost = try? RuntimeHostScope(args["expectedHost"]), expectedHost == lease.expectedHost else { reply(nil, GuiPluginPreviewFailure.stale.rawValue); return }
        if name == "catalog" {
            guard catalog == nil, (intent.inventoryOnly || (documentAdmittedNetwork && networkReady)),
                  let result = try? GuiPluginAppCatalog(args, intent: intent) else {
                reply(nil, GuiPluginPreviewFailure.invalid.rawValue)
                if intent.isCatalog { failed() }
                return
            }
            catalog = result
            reply(true, nil)
            match.finish(.success(true))
            return
        }
        if name == "device" {
            guard !intent.inventoryOnly, Set(args.keys) == ["name", "expectedHost", "method", "input"], let method = args["method"] as? String,
                  let input = args["input"] as? [String: Any], tasks.count < 8 else { reply(nil, GuiPluginPreviewFailure.invalid.rawValue); return }
            let id = UUID(), generation = documentGeneration, device = deviceBridge()
            tasks[id] = Task { [weak self] in
                guard let self else { reply(nil, GuiPluginPreviewFailure.stale.rawValue); return }
                defer { tasks.removeValue(forKey: id) }
                do {
                    try checkAdmission(expectedHost)
                    let value = try await device.request(method, input: input)
                    guard documentGeneration == generation else { throw GuiPluginDeviceFailure.aborted }
                    reply(GuiPluginDeviceBridge.reply(.success(value)), nil)
                } catch { reply(GuiPluginDeviceBridge.reply(.failure(error)), nil) }
            }
            return
        }
        if name == "cancel" {
            guard Set(args.keys) == ["name", "expectedHost", "id"], let requestID = args["id"] as? String else { reply(nil, GuiPluginPreviewFailure.invalid.rawValue); return }
            if let taskID = requestsByID.removeValue(forKey: requestID) { tasks[taskID]?.cancel() }
            streams.removeValue(forKey: requestID)?.stop()
            revalidationQueue?.pump()
            reply(true, nil); return
        }
        if name == "chunk" {
            guard Set(args.keys) == ["name", "expectedHost", "id"], let requestID = args["id"] as? String, let stream = streams[requestID], tasks.count < 16, requestsByID[requestID] == nil else { reply(nil, GuiPluginPreviewFailure.stale.rawValue); return }
            let taskID = UUID(), generation = documentGeneration.uuidString
            requestsByID[requestID] = taskID
            tasks[taskID] = Task { [weak self] in
                guard let self else { reply(nil, GuiPluginPreviewFailure.stale.rawValue); return }
                defer { tasks.removeValue(forKey: taskID); if requestsByID[requestID] == taskID { requestsByID.removeValue(forKey: requestID) }; revalidationQueue?.pump() }
                do {
                    let data = try await stream.next()
                    try Task.checkCancellation(); guard !stopped, current(), documentGeneration.uuidString == generation else { throw GuiPluginPreviewFailure.stale }
                    if data == nil { stream.retire(from: &streams, requestID: requestID, document: generation, currentDocument: documentGeneration.uuidString, task: taskID, currentTask: requestsByID[requestID]) }
                    reply(["done": data == nil, "base64": data?.base64EncodedString() ?? ""], nil)
                } catch { stream.retire(from: &streams, requestID: requestID, document: generation, currentDocument: documentGeneration.uuidString, task: taskID, currentTask: requestsByID[requestID]); reply(nil, GuiPluginPreviewFailure.response.rawValue) }
            }
            return
        }
        if name == "state" {
            guard Set(args.keys) == ["name", "expectedHost", "phase"], let phase = args["phase"] as? String,
                  ["loading", "mounted", "source", "unmatched", "error", "closed"].contains(phase) else { reply(nil, GuiPluginPreviewFailure.invalid.rawValue); return }
            if intent.isCatalog {
                guard phase == "error" else { reply(nil, GuiPluginPreviewFailure.invalid.rawValue); return }
                reply(true, nil); failed(); return
            }
            if intent.isPage, phase == "mounted", !documentAdmittedNetwork || !networkReady {
                reply(true, nil); failed(); return
            }
            if phase == "mounted" { match.finish(.success(true)) }
            if phase == "unmatched" { match.finish(.success(false)) }
            if phase == "closed" {
                match.finish(.failure(CancellationError()))
                onClose?()
            }
            if phase == "loading" { loadingView.isHidden = false }
            else { loadingView.isHidden = true; navigationItem.titleView = nil }
            if phase == "error" || phase == "unmatched" { failed() }
            reply(true, nil); return
        }
        guard name == "request", Set(args.keys) == ["name", "expectedHost", "id", "input"], activeGuiSlots < 8, tasks.count < 16, let requestID = args["id"] as? String, requestID.utf8.count <= 64,
              requestID.range(of: "^[0-9]+$", options: .regularExpression) != nil, requestsByID[requestID] == nil, streams[requestID] == nil else { reply(nil, GuiPluginPreviewFailure.unsupported.rawValue); return }
        let id = UUID(), generation = documentGeneration
        requestsByID[requestID] = id
        tasks[id] = Task { [weak self] in
            guard let self else { reply(nil, GuiPluginPreviewFailure.stale.rawValue); return }
            defer { tasks.removeValue(forKey: id); if requestsByID[requestID] == id { requestsByID.removeValue(forKey: requestID) }; revalidationQueue?.pump() }
            do {
                let request = try GuiPluginPreviewRequest(args["input"])
                if intent.inventoryOnly {
                    guard request.method == "GET", request.route == "/api/plugin", request.headers["x-opencode-directory"] == nil,
                          request.headers["x-opencode-workspace"] == nil else { throw GuiPluginPreviewFailure.unsupported }
                }
                if let responseCache = captured.responseCache, let cacheKey = GuiPluginResponseCache.key(for: request) {
                    let response: GuiPluginPreviewResponse
                    if let hit = responseCache.cached(cacheKey),
                       !responseCache.shouldRevalidateSynchronously(cacheKey, hit: hit, isCatalog: intent.isCatalog) {
                        response = hit
                        if responseCache.shouldRevalidate(cacheKey) { revalidate(request, key: cacheKey, generation: generation) }
                    } else {
                        try await yieldRevalidationIfNeeded(generation: generation)
                        let fresh = try await fetchCacheable(request, generation: generation)
                        try Task.checkCancellation(); guard !stopped, current(), documentGeneration == generation else { throw GuiPluginPreviewFailure.stale }
                        responseCache.store(cacheKey, fresh)
                        response = responseCache.cached(cacheKey) ?? fresh
                    }
                    if case .inventory = cacheKey, intent.kind == .file, let count = GuiPluginResponseCache.activeGuiCount(response.data) { onInventoryCount?(count) }
                    reply(["status": response.status, "mime": response.mime, "headers": response.headers, "base64": response.data.base64EncodedString()], nil)
                    return
                }
                if captured.bundleCache != nil, GuiPluginBundleCodeCache.pluginID(from: request) != nil {
                    try await yieldRevalidationIfNeeded(generation: generation)
                    let resolved = try await fetchCacheable(request, generation: generation)
                    reply(["status": resolved.status, "mime": resolved.mime, "headers": resolved.headers, "base64": resolved.data.base64EncodedString()], nil)
                    return
                }
                if let open = captured.openGui {
                    try await yieldRevalidationIfNeeded(generation: generation)
                    if intent.kind == .file, request.method == "GET", request.route == "/api/plugin" {
                        let result = try await lease.read(request)
                        try Task.checkCancellation(); guard !stopped, current(), documentGeneration == generation else { throw GuiPluginPreviewFailure.stale }
                        if let count = GuiPluginResponseCache.activeGuiCount(result.data) { onInventoryCount?(count) }
                        reply(["status": result.status, "mime": result.mime, "headers": result.headers, "base64": result.data.base64EncodedString()], nil)
                        return
                    }
                    try lease.check()
                    let raw = try await open(lease.expectedHost, request)
                    do {
                        try Task.checkCancellation(); try lease.check()
                        guard !stopped, current(), documentGeneration == generation else { throw GuiPluginPreviewFailure.stale }
                        let stream = try GuiPluginPreviewStreamLease(raw, check: { [weak self] in
                            guard let self, !self.stopped, self.current(), self.documentGeneration == generation else { throw GuiPluginPreviewFailure.stale }
                            try self.lease.check()
                        })
                        streams[requestID] = stream
                        reply(["status": stream.status, "mime": stream.mime, "headers": stream.headers, "stream": true], nil)
                    } catch { raw.cancel(); throw error }
                    return
                }
                try await yieldRevalidationIfNeeded(generation: generation)
                let result = try await lease.read(request)
                try Task.checkCancellation(); guard !stopped, current(), documentGeneration == generation else { throw GuiPluginPreviewFailure.stale }
                if request.method == "GET", request.route == "/api/plugin",
                   let parsed = try? JSONSerialization.jsonObject(with: result.data) as? [[String: Any]] {
                    let count = parsed.filter { item in
                        guard let features = item["features"] as? [String: Any], features["gui"] as? Bool == true,
                              let state = item["state"] as? [String: Any], state["status"] as? String == "active" else { return false }
                        return true
                    }.count
                    onInventoryCount?(count)
                }
                // Bytes/options only in this main-frame reply, never in a URL, script literal or snapshot.
                reply(["status": result.status, "mime": result.mime, "headers": result.headers, "base64": result.data.base64EncodedString()], nil)
            } catch { reply(nil, GuiPluginPreviewFailure.response.rawValue) }
        }
    }
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let allowed = !stopped && current() && navigationAction.request.url.map { url in
            if navigationAction.targetFrame?.isMainFrame == true { return navigationAction.request.httpMethod == "GET" && (try? GuiPluginPreviewScope.asset(url, owner: owner)) == GuiPluginPreviewScope.entry }
            if documentAdmittedNetwork, networkReady, navigationAction.targetFrame != nil, ["http", "https"].contains(url.scheme?.lowercased() ?? "") { return true }
            guard navigationAction.request.httpMethod == "GET" else { return false }
            return ["about:blank", "about:srcdoc"].contains(url.absoluteString) || url.scheme == "blob" || !intent.inventoryOnly && intent.directory != nil && url.scheme == GuiPluginPreviewScope.scheme && url.host == owner && (url.path.hasPrefix("/__gui/") || url.path.hasPrefix("/api/preview/proxy/"))
        } == true
        decisionHandler(allowed ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { if !stopped, webView === web, let navigation, navigation === entryNavigation { failed() } }
    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        guard ["yuri.gui.storage.v1", "yuri.gui.device.v1"].contains(prompt), !stopped, current(), webView === web, frame.isMainFrame,
               let url = frame.request.url, (try? GuiPluginPreviewScope.asset(url, owner: owner)) == GuiPluginPreviewScope.entry,
               let text = defaultText, let data = text.data(using: .utf8) else { completionHandler(nil); return }
        do {
            let request = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            guard let request else { throw GuiPluginPreviewFailure.invalid }
            let expected = try RuntimeHostScope(request["expectedHost"])
            try checkAdmission(expected)
            if prompt == "yuri.gui.device.v1" {
                let result: Result<Any, Error>
                do {
                    guard !intent.inventoryOnly, Set(request.keys) == ["expectedHost", "method", "input"], let method = request["method"] as? String, let input = request["input"] as? [String: Any] else { throw GuiPluginDeviceFailure.invalid }
                    result = .success(try deviceBridge().synchronous(method, input: input))
                } catch { result = .failure(error) }
                let response = try JSONSerialization.data(withJSONObject: GuiPluginDeviceBridge.reply(result))
                completionHandler(String(data: response, encoding: .utf8)); return
            }
            guard let storage = captured.storage else { throw GuiPluginPreviewFailure.unavailable }
            guard Set(request.keys) == ["expectedHost", "operation"] else { throw GuiPluginPreviewFailure.invalid }
            if intent.inventoryOnly {
                guard let operation = request["operation"] as? [String: String], Set(operation.keys) == ["method", "key"],
                      operation["method"] == "get", operation["key"] == captured.bootstrap?.preferenceKey else { throw GuiPluginPreviewFailure.unsupported }
            }
            let result = try storage.transact(request["operation"])
            try checkAdmission(expected)
            let reply = try JSONSerialization.data(withJSONObject: ["ok": true, "value": result], options: [.fragmentsAllowed])
            completionHandler(String(data: reply, encoding: .utf8))
        } catch { completionHandler("{\"ok\":false}") }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { if !stopped, webView === web, let navigation, navigation === entryNavigation { failed() } }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { if !stopped, webView === web { failed() } }
}

#if canImport(NativeShell)
import NativeShell
extension GuiPluginPreviewBridge {
    func install(on app: NshAppView) {
        sendEvent = { [weak app] name, payload in
            guard let app else { return false }
            app.send(name, payload); return true
        }
        app.handle("plugins.preview.present") { [weak self] input async throws -> Any? in
            guard let self else { throw GuiPluginPreviewFailure.unavailable }; return try await self.present(input)
        }
        app.handle("plugins.preview.close") { [weak self] input async throws -> Any? in
            guard let self else { throw GuiPluginPreviewFailure.unavailable }; try await self.close(input); return true
        }
        app.handle("plugins.preview.refresh") { [weak self] input async throws -> Any? in
            guard let self else { throw GuiPluginPreviewFailure.unavailable }; try self.refresh(input); return true
        }
    }
}
#endif
#endif
