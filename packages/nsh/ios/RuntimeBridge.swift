import Foundation
import CryptoKit
import Network
import NativeShell

/// Pure in-memory tests can replace only Host JSON I/O. Admission, request/auth
/// construction, connection persistence and lifecycle fences remain production code.
@MainActor struct RuntimeHostIO {
    let json: (URLRequest, SavedConnection) async throws -> (Int, Any)
    var managementJSON: ((URLRequest, SavedConnection) async throws -> (Int, [String: String], [String: Any]))? = nil
}

struct SpeechResourceResponse {
    let status: Int
    let mime: String
    let data: Data
    let pitch: String?
    let volume: String?
    var subtitles: [[String: Any]] = []
}
struct SpeechStreamSession {
    let pitch: Double
    let volume: Double
    let run: @MainActor (_ onAudio: @escaping (Data) async throws -> Void, _ onSubtitle: @escaping ([String: Any]) -> Void) async throws -> Void
}
enum SpeechTicketFailure: Error {
    case notConfigured
    case authDenied
    case legacyHost
    case transient
}
struct SpeechDirectTicket {
    let provider: String
    let url: URL
    let resource: String
    let voice: String
    let speed: Double
    let playbackRate: Double
    let pitch: Double
    let volume: Double
    let expiresAt: Double
}
struct SpeechBinarySocket {
    let receive: @MainActor () async throws -> Data
    let send: @MainActor (Data) async throws -> Void
    let close: @MainActor () -> Void
}
@MainActor struct ResourceTransport {
    nonisolated static let binaryLimit = 25 * 1024 * 1024
    let read: (_ route: String, _ limit: Int) async throws -> (status: Int, mime: String, data: Data)
    let isCurrent: () -> Bool
    var connectionID: String? = nil
    var authorizationID: String? = nil
    var speech: ((_ route: String, _ text: String?) async throws -> SpeechResourceResponse)? = nil
    var synthesizeVolcengine: ((_ text: String) async throws -> SpeechResourceResponse?)? = nil
    var streamVolcengine: ((_ text: String) async throws -> SpeechStreamSession?)? = nil
    var isMediaCurrent: (() -> Bool)? = nil
    var fetchTtsTicket: (() async throws -> SpeechDirectTicket)? = nil
    var openTtsSocket: ((_ url: URL) async throws -> SpeechBinarySocket)? = nil
}

@MainActor struct NativeIOSPushTransport {
    let hostID: String
    let authorizationID: String
    let current: () -> Bool
    let request: (String, String, [String: Any]) async throws -> (Int, [String: Any])

    var binding: String {
        SHA256.hash(data: Data("yuri.nsh.push\0\(hostID)\0\(authorizationID)".utf8))
            .map { String(format: "%02x", $0) }.joined()
    }
}

private actor ResourceBytesBuffer {
    private let limit: Int
    private var bytes = Data()
    init(limit: Int) { self.limit = limit }
    func receive(_ chunk: Data) throws {
        guard chunk.count <= limit - bytes.count else { throw NativeFailure.message("文件超过原生预览大小限制") }
        bytes.append(chunk)
    }
    func value() -> Data { bytes }
}

/// Authentication lives at the native boundary. Redirects never forward a client credential.
final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

@MainActor final class RuntimeBridge {
    /// Synthetic I/O only; production admission/auth/registry stay on this owner.
    struct SessionStreamIO {
        let open: (URLRequest, RelayTunnel?, String?) async throws -> SessionStreamSocket
        let sse: (URLRequest, RelayTunnel?, @escaping () -> Void, @escaping (Data) throws -> Void) async throws -> Void
        var mint: ((URLRequest, RelayTunnel) async throws -> (Int, [String: String], Any))? = nil
    }
    var sessionStreamIO: SessionStreamIO?
    let store: ConnectionStore
    private weak var app: NshAppView?
    private let session: URLSession
    private lazy var generationSession: URLSession = {
        let configuration = session.configuration
        configuration.timeoutIntervalForRequest = .infinity
        configuration.timeoutIntervalForResource = .infinity
        return URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
    }()
    private let httpsProbeSession: URLSession
    private var streams: [String: Task<Void, Never>] = [:]
    private var streamTokens: [String: UUID] = [:]
    private var streamScopes: [String: RuntimeHostScope] = [:]
    private var chatStreamOwner: String?
    private let pathMonitor = NWPathMonitor()
    private let pathMonitorQueue = DispatchQueue(label: "yuri.nsh.runtime.network-monitor")
    private var lastNetworkSignature: String?
    private var retryWakeups: [UUID: () -> Void] = [:]
    private var generation = 0
    private var connectionAttempt = 0
    private var tunnels: [String: RelayTunnel] = [:]
    /// Network signature when shared tunnels were parked for background; a different network on return closes them.
    private var parkedNetworkSignature: String??
    private var resourceTasks: [UUID: Task<(status: Int, mime: String, data: Data), Error>] = [:]
    private var guiResources: [UUID: () -> Void] = [:]
    /// Paired GUI reader lanes whose stream ended cleanly, reusable only on the same Relay and native generation.
    private var idleGuiLanes: [(scope: String, generation: Int, tunnel: RelayTunnel, parkedAt: TimeInterval)] = []
    private var guiLaneReaper: Task<Void, Never>?
    private static let guiLaneIdleLimit = 4
    private static let guiLaneIdleSeconds: TimeInterval = 20
    private let guiNetworkLeases = GuiNetworkLeases()
    private let remoteGuiNetworkLeases = GuiNetworkLeases()
    private var remoteGuiNetworkTarget: RemoteTarget?
    private var speechTasks: [UUID: Task<SpeechResourceResponse, Error>] = [:]
    private var voiceSettingsFlight: (id: UUID, task: Task<SpeechResourceResponse, Error>)?
    private static let remoteCatalogCacheTTL: TimeInterval = 10
    private var remoteCatalogCache: (generation: Int, hostID: String, at: TimeInterval, body: Any)?
    private var remoteCatalogFlight: (generation: Int, hostID: String, id: UUID, task: Task<(Int, Any), Error>)?
    private var mediaSessionGeneration = 0
    private var mediaSpeechResources: [UUID: () -> Void] = [:]
    var onVoiceSettingsChanged: (() -> Void)?
    private var desktopSockets: [UUID: () -> Void] = [:]
    private var desktopRequests: [UUID: Task<(Int, Any), Error>] = [:]
    private var recognitionResources: [UUID: () -> Void] = [:]
    private let recognitionIO: VoiceRecognitionRuntimeIO?
    private let hostIO: RuntimeHostIO?
    private let terminalIO: TerminalRuntimeIO?
    private var terminalResources: [UUID: () -> Void] = [:]
    private let hostAuthority = RuntimeHostAuthority()
    private var runtimeRequests: [UUID: Task<(Int, Any), Error>] = [:]
    private var passkeySessions: [String: PasskeyManagementSession] = [:]
    var onInvalidate: ((_ preserveAppearance: Bool) -> Void)?
    /// Native-only exact old authorization cleanup. Never fired for ordinary
    /// invalidation, rename/select, background, or an uncommitted store write.
    var onAuthorizationRetired: ((String, String) async throws -> Void)?
    var onPushSelectionRetired: (() async -> Void)?
    private var failedAuthorizationRetirements = Set<AuthorizationRetirement>()
    private var retiringAuthorizations = Set<AuthorizationRetirement>()
    var authorizationRetirementStatus: [String: Any] {
        let pending = store.pendingAuthorizationRetirements
        return ["pending": pending.count, "failed": pending.filter { onAuthorizationRetired == nil || failedAuthorizationRetirements.contains($0) }.count]
    }

    init(app: NshAppView, store: ConnectionStore, voiceRecognitionIO: VoiceRecognitionRuntimeIO? = nil, hostIO: RuntimeHostIO? = nil,
         terminalIO: TerminalRuntimeIO? = nil, httpsProbeProtocol: AnyClass? = nil) {
        self.app = app; self.store = store; recognitionIO = voiceRecognitionIO; self.hostIO = hostIO
        self.terminalIO = terminalIO
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 20
        session = URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
        let probeConfiguration = URLSessionConfiguration.ephemeral
        probeConfiguration.httpCookieStorage = nil
        probeConfiguration.httpShouldSetCookies = false
        probeConfiguration.urlCredentialStorage = nil
        probeConfiguration.urlCache = nil
        probeConfiguration.timeoutIntervalForRequest = 4
        probeConfiguration.timeoutIntervalForResource = 4
        if let httpsProbeProtocol { probeConfiguration.protocolClasses = [httpsProbeProtocol] }
        httpsProbeSession = URLSession(configuration: probeConfiguration, delegate: NoRedirect(), delegateQueue: nil)
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let interfaces = path.availableInterfaces.map { "\($0.type):\($0.name)" }.sorted().joined(separator: ",")
            let signature = "\(path.status):\(interfaces)"
            let satisfied = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self else { return }
                let previous = self.lastNetworkSignature
                self.lastNetworkSignature = signature
                if satisfied, let previous, previous != signature {
                    self.wakeRetryWaiters()
                }
            }
        }
        pathMonitor.start(queue: pathMonitorQueue)
        app.handle("connection.list") { [weak self] _ async throws -> Any? in
            self?.warmupSelectedRelay()
            return self?.snapshot
        }
        app.handle("connection.editor") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            return try self.store.editor(self.string(input, "id"))
        }
        app.handle("connection.rename") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            try self.requireForeground()
            try self.store.edit(ConnectionEditorInput(input, rename: true))
            return self.snapshot
        }
        app.handle("connection.edit") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            try self.requireForeground()
            try self.store.edit(ConnectionEditorInput(input))
            return self.snapshot
        }
        app.handle("connection.select") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            try self.requireForeground()
            let id = try self.string(input, "id")
            if id != self.store.selected?.id { try await self.retirePushSelection() }
            try self.store.select(id); self.stop(); self.warmupSelectedRelay(); return self.snapshot
        }
        app.handle("connection.disconnect") { [weak self] _ async throws -> Any? in
            guard let self else { return nil }
            try self.requireForeground()
            try await self.retirePushSelection()
            try self.store.unselect(); self.stop(); return self.snapshot
        }
        app.handle("connection.remove") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            try self.requireForeground()
            let id = try self.string(input, "id")
            let current = self.store.selected?.id == id
            if current { try await self.retirePushSelection() }
            try self.store.remove(id)
            if current { self.stop() }
            await self.retryAuthorizationRetirements()
            return self.snapshot
        }
        app.handle("connection.connect") { [weak self] input async throws -> Any? in
            guard let self else { return nil }; return try await self.connect(input)
        }
        app.handle("connection.trustedHTTPSOrigin") { [weak self] input async throws -> Any? in
            guard let self, let body = input as? [String: Any], Set(body.keys) == ["expectedHost"] else {
                throw RuntimeHostScopeFailure.invalid
            }
            let expected = try RuntimeHostScope(body["expectedHost"])
            return try await self.trustedHTTPSOrigin(admission: self.admit(expected, required: true)) as Any? ?? NSNull()
        }
        app.handle("connection.probeTrustedHTTPS") { [weak self] input async throws -> Any? in
            guard let self, let body = input as? [String: Any], Set(body.keys) == ["expectedHost"] else {
                throw RuntimeHostScopeFailure.invalid
            }
            let expected = try RuntimeHostScope(body["expectedHost"])
            return try await self.probeTrustedHTTPS(admission: self.admit(expected, required: true)) as Any? ?? NSNull()
        }
        app.handle("runtime.request") { [weak self] input async throws -> Any? in
            guard let self else { return nil }; return try await self.request(input)
        }
        app.handle("runtime.remoteRequest") { [weak self] input async throws -> Any? in
            guard let self else { return nil }; return try await self.request(input, remote: true)
        }
        app.handle("runtime.stream") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            guard let body = input as? [String: Any] else { throw RuntimeHostScopeFailure.invalid }
            let chat = body["key"] as? String == "chat"
            guard Set(body.keys) == (chat ? ["path", "key", "expectedHost", "mode", "ownerID"] : ["path", "key", "expectedHost"]) else { throw RuntimeHostScopeFailure.invalid }
            let path = try self.string(body, "path"), key = try self.string(body, "key")
            let expected = try RuntimeHostScope(body["expectedHost"])
            let admission = try self.admit(expected, required: true)
            if chat {
                guard let rawMode = body["mode"] as? String, let mode = SessionStreamMode(rawValue: rawMode),
                      let ownerID = body["ownerID"] as? String, Self.validStreamOwner(ownerID) else { throw RuntimeHostScopeFailure.invalid }
                try self.sessionStream(path: path, mode: mode, ownerID: ownerID, admission: admission); return true
            }
            try self.stream(path: path, key: key, admission: admission); return true
        }
        app.handle("runtime.stop") { [weak self] input async throws -> Any? in
            guard let self, let body = input as? [String: Any],
                  let key = body["key"] as? String, ["global", "chat"].contains(key) || Self.isRemoteStreamKey(key) else { throw RuntimeHostScopeFailure.invalid }
            guard Set(body.keys) == (key == "chat" ? ["key", "expectedHost", "ownerID"] : ["key", "expectedHost"]) else { throw RuntimeHostScopeFailure.invalid }
            let expected = try RuntimeHostScope(body["expectedHost"])
            if key == "chat" {
                guard let ownerID = body["ownerID"] as? String, Self.validStreamOwner(ownerID) else { throw RuntimeHostScopeFailure.invalid }
                guard self.chatStreamOwner == ownerID else { return true }
            }
            // Cleanup never adopts current authority. An old scope can only
            // release the exact old stream, never a new Host/lease's same key.
            if self.streamScopes[key] == expected {
                self.streamScopes.removeValue(forKey: key); self.streamTokens.removeValue(forKey: key)
                self.streams.removeValue(forKey: key)?.cancel()
                if key == "chat" { self.chatStreamOwner = nil }
            }
            return true
        }
    }
    var snapshot: [String: Any] {
        var value = store.snapshot
        value["runtimeScope"] = hostAuthority.scope(hostID: store.selected?.id)?.publicValue ?? NSNull()
        value["authorizationCleanup"] = authorizationRetirementStatus
        return value
    }
    /// Native lifecycle only. Default admission is closed, including queued JS
    /// calls before main has supplied the app's actual foreground state.
    var isForeground: Bool { hostAuthority.isForeground }
    func setForeground(_ active: Bool) {
        guard hostAuthority.setForeground(active, hostID: store.selected?.id) else { return }
        // Shared Relay channels outlive a short background: each proves itself with one ping on next use.
        retireResources(preserveAppearance: true, keepTunnels: true)
        let kept = Array(tunnels.values)
        if !active {
            parkedNetworkSignature = .some(lastNetworkSignature)
            Task { for tunnel in kept { await tunnel.suspend() } }
            return
        }
        let parked = parkedNetworkSignature; parkedNetworkSignature = nil
        if let parked, parked != lastNetworkSignature {
            tunnels.removeAll()
            Task { for tunnel in kept { await tunnel.close() } }
        } else {
            Task { for tunnel in kept { await tunnel.resume() } }
        }
        warmupSelectedRelay()
    }
    func stop() {
        hostAuthority.rotate(hostID: store.selected?.id)
        retireResources()
    }
    deinit {
        pathMonitor.cancel()
    }
    private func wakeRetryWaiters() {
        let waiters = Array(retryWakeups.values)
        retryWakeups.removeAll()
        waiters.forEach { $0() }
    }
    /// Waits for reconnect backoff, returning early when network connectivity recovers.
    /// Still propagates Task cancellation so retired streams stop promptly.
    private func sleepUntilRetry(seconds: TimeInterval) async throws {
        guard seconds > 0 else { try Task.checkCancellation(); return }
        let id = UUID()
        let sleepTask = Task {
            try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
        }
        retryWakeups[id] = { sleepTask.cancel() }
        defer { retryWakeups.removeValue(forKey: id) }
        await withTaskCancellationHandler(operation: {
            _ = try? await sleepTask.value
        }, onCancel: {
            sleepTask.cancel()
        })
        try Task.checkCancellation()
    }
    private func retireResources(preserveAppearance: Bool = false, keepTunnels: Bool = false) {
        wakeRetryWaiters()
        guiNetworkLeases.revoke()
        remoteGuiNetworkLeases.revoke()
        remoteGuiNetworkTarget = nil
        let management = passkeySessions; passkeySessions.removeAll(); management.values.forEach { $0.retire() }
        let gui = guiResources; guiResources.removeAll(); gui.values.forEach { $0() }
        retireGuiLanes()
        generation += 1; connectionAttempt += 1; streams.values.forEach { $0.cancel() }; streams.removeAll(); streamTokens.removeAll()
        streamScopes.removeAll()
        chatStreamOwner = nil
        runtimeRequests.values.forEach { $0.cancel() }; runtimeRequests.removeAll()
        resourceTasks.values.forEach { $0.cancel() }; resourceTasks.removeAll()
        speechTasks.values.forEach { $0.cancel() }; speechTasks.removeAll()
        voiceSettingsFlight = nil
        remoteCatalogCache = nil
        remoteCatalogFlight?.task.cancel()
        remoteCatalogFlight = nil
        desktopRequests.values.forEach { $0.cancel() }; desktopRequests.removeAll()
        let previousDesktop = Array(desktopSockets.values); desktopSockets.removeAll()
        previousDesktop.forEach { $0() }
        let previousRecognition = Array(recognitionResources.values); recognitionResources.removeAll()
        previousRecognition.forEach { $0() }
        let previousTerminal = Array(terminalResources.values); terminalResources.removeAll()
        previousTerminal.forEach { $0() }
        if !preserveAppearance {
            mediaSessionGeneration += 1
            let previousMediaSpeech = Array(mediaSpeechResources.values); mediaSpeechResources.removeAll()
            previousMediaSpeech.forEach { $0() }
        }
        onInvalidate?(preserveAppearance)
        guard !keepTunnels else { return }
        parkedNetworkSignature = nil
        let previous = Array(tunnels.values); tunnels.removeAll()
        Task { for tunnel in previous { await tunnel.close() } }
    }
    private func requireForeground() throws { guard hostAuthority.isForeground else { throw RuntimeHostScopeFailure.background } }
    private func retirePushSelection() async throws {
        let captured = generation
        await onPushSelectionRetired?()
        guard generation == captured else { throw CancellationError() }
        try requireForeground()
    }
    /// Retries cleanup only, never repeats removal/reauthorization or revives its
    /// committed authority. Pending native receipts survive all runtime switches.
    func retryAuthorizationRetirements() async {
        let pending = store.pendingAuthorizationRetirements
        failedAuthorizationRetirements.formIntersection(Set(pending))
        for value in pending { await retireAuthorization(value) }
    }
    private func retireAuthorization(_ value: AuthorizationRetirement) async {
        guard store.pendingAuthorizationRetirements.contains(value), retiringAuthorizations.insert(value).inserted else { return }
        defer { retiringAuthorizations.remove(value) }
        if let cleanup = onAuthorizationRetired {
            do {
                try Task.checkCancellation()
                try await cleanup(value.connectionID, value.authorizationID)
                try Task.checkCancellation()
                try store.acknowledgeAuthorizationRetirement(connectionID: value.connectionID, authorizationID: value.authorizationID)
                failedAuthorizationRetirements.remove(value)
            } catch {
                if store.pendingAuthorizationRetirements.contains(value) { failedAuthorizationRetirements.insert(value) }
                else { failedAuthorizationRetirements.remove(value) }
            }
        } else { failedAuthorizationRetirements.insert(value) }
        // Counts are safe for UI/diagnostics. Never expose identifiers or callback
        // error text; absence/failure remains explicit and requires native retry.
        app?.send("runtime.authorizationRetirement", authorizationRetirementStatus)
    }
    private struct HostAdmission {
        let connection: SavedConnection
        let generation: Int
        let expectedHost: RuntimeHostScope
    }
    /// Synchronous MainActor transaction: no await between validating the caller's
    /// lease and copying the exact connection/credential/generation used for I/O.
    private func admit(_ expected: RuntimeHostScope?, required: Bool) throws -> HostAdmission {
        let accepted = try hostAuthority.admit(expected, hostID: store.selected?.id, required: required)
        guard let connection = store.selected else { throw RuntimeHostScopeFailure.unavailable }
        return HostAdmission(connection: connection, generation: generation, expectedHost: accepted)
    }
    private func checkHost(_ connection: SavedConnection, generation scope: Int, expected: RuntimeHostScope? = nil) throws {
        try Task.checkCancellation()
        guard hostAuthority.isForeground, scope == generation, let selected = store.selected,
              selected.id == connection.id, selected.url == connection.url, selected.token == connection.token, selected.relay == connection.relay, selected.authorizationID == connection.authorizationID else { throw CancellationError() }
        if let expected, !hostAuthority.matches(expected, hostID: selected.id) { throw CancellationError() }
    }
    private func warmupSelectedRelay() {
        guard hostIO == nil, hostAuthority.isForeground, let relay = store.selected?.relay else { return }
        if let transport = try? tunnel(for: relay) {
            Task { await transport.warmup() }
        }
    }
    private func takeGuiLane(_ relay: RelayConfiguration, generation lane: Int) throws -> RelayTunnel {
        if let index = idleGuiLanes.lastIndex(where: { $0.scope == relay.scope && $0.generation == lane }) {
            return idleGuiLanes.remove(at: index).tunnel
        }
        return try RelayTunnel(relayUrl: relay.relayUrl, serverId: relay.serverId, hostEncPubJwk: relay.hostEncPubJwk)
    }
    private func parkGuiLane(_ tunnel: RelayTunnel, scope: String, generation lane: Int) {
        guard lane == generation, hostAuthority.isForeground, idleGuiLanes.count < Self.guiLaneIdleLimit else {
            Task { await tunnel.close() }
            return
        }
        idleGuiLanes.append((scope, lane, tunnel, ProcessInfo.processInfo.systemUptime))
        guard guiLaneReaper == nil else { return }
        guiLaneReaper = Task { [weak self] in
            while true {
                do { try await Task.sleep(nanoseconds: UInt64(Self.guiLaneIdleSeconds * 1_000_000_000)) } catch { return }
                guard let self else { return }
                let cutoff = ProcessInfo.processInfo.systemUptime - Self.guiLaneIdleSeconds
                let expired = self.idleGuiLanes.filter { $0.parkedAt <= cutoff }
                self.idleGuiLanes.removeAll { $0.parkedAt <= cutoff }
                Task { for lane in expired { await lane.tunnel.close() } }
                if self.idleGuiLanes.isEmpty { self.guiLaneReaper = nil; return }
            }
        }
    }
    private func retireGuiLanes() {
        guiLaneReaper?.cancel(); guiLaneReaper = nil
        let lanes = idleGuiLanes; idleGuiLanes.removeAll()
        Task { for lane in lanes { await lane.tunnel.close() } }
    }
    private func tunnel(for relay: RelayConfiguration) throws -> RelayTunnel {
        if let value = tunnels[relay.scope] { return value }
        let value = try RelayTunnel(relayUrl: relay.relayUrl, serverId: relay.serverId, hostEncPubJwk: relay.hostEncPubJwk)
        tunnels[relay.scope] = value
        return value
    }
    private func string(_ input: Any?, _ key: String) throws -> String {
        guard let result = (input as? [String: Any])?[key] as? String, !result.isEmpty else { throw NativeFailure.message("缺少参数：\(key)") }
        return result
    }
    static func origin(_ value: String) throws -> URL {
        guard let url = URL(string: value.trimmingCharacters(in: .whitespacesAndNewlines)), ["http", "https"].contains(url.scheme), url.host != nil, url.user == nil, url.password == nil, url.query == nil, url.fragment == nil, url.path.isEmpty || url.path == "/" else { throw NativeFailure.message("invalid_url") }
        return url
    }
    private func makeRequest(_ path: String, connection: SavedConnection, method: String = "GET", body: Any? = nil, authentication: Bool = false) throws -> URLRequest {
        guard let parts = URLComponents(string: path), parts.scheme == nil, parts.host == nil, parts.fragment == nil,
              let decoded = parts.percentEncodedPath.removingPercentEncoding,
              !decoded.contains("\\"), !decoded.contains("%"), !decoded.contains("//"),
              !decoded.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }),
              (decoded.hasPrefix("/api/") || decoded == "/health" || (authentication && decoded == "/auth/session")),
              authentication || (!decoded.hasPrefix("/api/client-auth") && decoded != "/api/auth" && !decoded.hasPrefix("/api/auth/")),
              let url = URL(string: path, relativeTo: connection.url)?.absoluteURL,
              url.scheme == connection.url.scheme, url.host == connection.url.host, url.port == connection.url.port else { throw NativeFailure.message("无效的 Host API 路径") }
        var request = URLRequest(url: url)
        request.httpMethod = method
        if method == "POST", decoded == "/api/quota/magpie/refresh" {
            request.timeoutInterval = 40
        } else if method == "POST", decoded.range(of: #"^(?:/api/hosts/[^/]+)?/api/session/[^/]+/generate$"#, options: .regularExpression) != nil {
            request.timeoutInterval = .infinity
        }
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if method == "GET", decoded.range(of: #"^/api/session/[^/]+/message$"#, options: .regularExpression) != nil {
            request.setValue("compact-tool-output-v1", forHTTPHeaderField: "X-Yuri-Message-Projection")
        }
        guard connection.token.utf8.count <= 8192, connection.token.utf8.allSatisfy({ $0 > 32 && $0 < 127 }) else { throw NativeFailure.message("无效的设备访问凭据") }
        if !connection.token.isEmpty { request.setValue("Bearer \(connection.token)", forHTTPHeaderField: "Authorization") }
        if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body); request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        return request
    }
    private func responseKind(path: String?, status: Int, contentType: String?) throws -> Bool {
        let type = contentType?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased()
        let plainText = path == "/api/fs/read" && type == "text/plain"
        guard type == "application/json" || plainText || status == 204 || status == 205 else { throw NativeFailure.message("Host 返回了非预期数据，请检查地址与服务版本") }
        return plainText
    }
    private func decoded(_ data: Data, status: Int, plainText: Bool) throws -> (Int, Any) {
        if plainText {
            guard let value = String(data: data, encoding: .utf8) else { throw NativeFailure.message("文件不是有效的 UTF-8 文本") }
            return (status, value)
        }
        if data.isEmpty { return (status, NSNull()) }
        return (status, try JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed))
    }
    private func json(_ request: URLRequest, connection: SavedConnection, candidateTunnel: RelayTunnel? = nil) async throws -> (Int, Any) {
        if let hostIO { return try await hostIO.json(request, connection) }
        let waitsForGeneration = request.timeoutInterval == .infinity
        if let relay = connection.relay {
            let transport = try candidateTunnel ?? tunnel(for: relay)
            let response = try await transport.request(path: route(request), method: request.httpMethod ?? "GET", headers: request.allHTTPHeaderFields ?? [:], body: request.httpBody, timeout: waitsForGeneration ? nil : request.timeoutInterval)
            let contentType = response.headers.first { $0.key.lowercased() == "content-type" }?.value
            let text = try responseKind(path: request.url?.path, status: response.status, contentType: contentType)
            return try decoded(response.body, status: response.status, plainText: text)
        }
        let (bytes, response) = try await (waitsForGeneration ? generationSession : session).bytes(for: request)
        defer { bytes.task.cancel() }
        guard let response = response as? HTTPURLResponse else { throw NativeFailure.message("无效的 Host 响应") }
        let plainText = try responseKind(path: request.url?.path, status: response.statusCode, contentType: response.value(forHTTPHeaderField: "Content-Type"))
        let limit = 32 * 1024 * 1024
        guard response.expectedContentLength <= limit else { throw NativeFailure.message("Host 响应超过 32 MiB 限制") }
        var data = Data()
        for try await byte in bytes {
            guard data.count < limit else { throw NativeFailure.message("Host 响应超过 32 MiB 限制") }
            data.append(byte)
        }
        return try decoded(data, status: response.statusCode, plainText: plainText)
    }
    private func route(_ request: URLRequest) -> String {
        let parts = URLComponents(url: request.url!, resolvingAgainstBaseURL: true)!
        return parts.percentEncodedPath + (parts.percentEncodedQuery.map { "?" + $0 } ?? "")
    }
    /// Discover through the selected paired E2EE tunnel, never through a candidate itself.
    private func trustedHTTPSOrigin(admission: HostAdmission) async throws -> String? {
        let connection = admission.connection
        guard let relay = connection.relay, !connection.token.isEmpty else { return nil }
        var request = try makeRequest("/api/client-auth/connection/candidates", connection: connection, authentication: true)
        request.timeoutInterval = 8
        let (status, body) = try await scopedJSON(request, connection: connection, scope: admission.generation,
                                                 expectedHost: admission.expectedHost)
        if status == 401 || status == 403 { throw NativeFailure.message("auth_required") }
        if status == 404 { return nil } // Old Hosts may not implement candidate refresh.
        guard status == 200, let fields = body as? [String: Any] else { throw NativeFailure.message("host_unavailable") }
        guard let value = fields["trustedHttpsOrigin"] else { return nil }
        guard fields["serverId"] as? String == relay.serverId else { throw NativeFailure.message("host_mismatch") }
        guard let origin = value as? String, origin.utf8.count <= 1024,
              let parts = URLComponents(string: origin), parts.scheme == "https",
              let host = parts.percentEncodedHost, host.contains("."), !host.hasSuffix(".localhost"),
              host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy({
                  $0.range(of: #"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"#, options: .regularExpression) != nil
              }),
              host.range(of: #"^[0-9.]+$"#, options: .regularExpression) == nil,
              parts.port.map({ (1...65535).contains($0) && $0 != 443 }) ?? true,
              origin == "https://\(host)\(parts.port.map { ":\($0)" } ?? "")" else {
            throw NativeFailure.message("invalid_url")
        }
        return origin
    }
    /// Reachability alone grants no authentication or runtime authority.
    private func probeTrustedHTTPS(admission: HostAdmission) async throws -> String? {
        guard let relay = admission.connection.relay,
              let origin = try await trustedHTTPSOrigin(admission: admission),
              let url = URL(string: origin + "/health") else { return nil }
        do {
            let (status, body) = try await scopedHostJSON(admission.connection, scope: admission.generation,
                                                         expectedHost: admission.expectedHost) {
                // No SavedConnection-based request construction: this request must
                // never carry the Relay bearer, even to the advertised origin.
                var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4)
                request.setValue("application/json", forHTTPHeaderField: "Accept")
                let (bytes, rawResponse) = try await self.httpsProbeSession.bytes(for: request)
                defer { bytes.task.cancel() }
                guard let response = rawResponse as? HTTPURLResponse, response.url == url else {
                    throw NativeFailure.message("host_unavailable")
                }
                guard response.statusCode == 200 else { return (response.statusCode, NSNull()) }
                let limit = 8 * 1024
                _ = try self.responseKind(path: url.path, status: response.statusCode,
                                          contentType: response.value(forHTTPHeaderField: "Content-Type"))
                guard response.expectedContentLength <= limit else { throw NativeFailure.message("host_unavailable") }
                var data = Data()
                for try await byte in bytes {
                    guard data.count < limit else { throw NativeFailure.message("host_unavailable") }
                    data.append(byte)
                }
                guard let health = try? JSONSerialization.jsonObject(with: data) else {
                    throw NativeFailure.message("host_unavailable")
                }
                return (response.statusCode, health)
            }
            if status == 401 || status == 403 { throw NativeFailure.message("auth_required") }
            guard status == 200, let health = body as? [String: Any], health["status"] as? String == "ok" else {
                throw NativeFailure.message("host_unavailable")
            }
            guard health["serverId"] as? String == relay.serverId else { throw NativeFailure.message("host_mismatch") }
            return "reachable"
        } catch let error as URLError {
            switch error.code {
            case .timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost, .dnsLookupFailed, .notConnectedToInternet:
                return "unreachable"
            default: throw NativeFailure.message("host_unavailable")
            }
        }
    }
    private func scopedJSON(_ request: URLRequest, connection: SavedConnection, scope: Int, expectedHost: RuntimeHostScope? = nil) async throws -> (Int, Any) {
        try await scopedHostJSON(connection, scope: scope, expectedHost: expectedHost) {
            try await self.json(request, connection: connection)
        }
    }
    private func scopedHostJSON(_ connection: SavedConnection, scope: Int, expectedHost: RuntimeHostScope?,
                                operation: @escaping @MainActor () async throws -> (Int, Any)) async throws -> (Int, Any) {
        try checkHost(connection, generation: scope, expected: expectedHost)
        let ticket = UUID()
        let work = Task {
            // The child can be scheduled after a foreground/Host transition.
            // Reject again before crossing into URLSession or the Relay actor.
            try self.checkHost(connection, generation: scope, expected: expectedHost)
            return try await operation()
        }
        runtimeRequests[ticket] = work
        defer { runtimeRequests.removeValue(forKey: ticket) }
        do {
            let result = try await withTaskCancellationHandler(operation: { try await work.value }, onCancel: { work.cancel() })
            try checkHost(connection, generation: scope, expected: expectedHost)
            return result
        } catch {
            try checkHost(connection, generation: scope, expected: expectedHost)
            throw error
        }
    }
    private func invalidateRemoteCatalogCache() {
        remoteCatalogCache = nil
        remoteCatalogFlight = nil
    }

    private func fetchRemoteCatalog(connection: SavedConnection, scope: Int, expectedHost: RuntimeHostScope?, forceRefresh: Bool = false) async throws -> (Int, Any) {
        let now = ProcessInfo.processInfo.systemUptime
        if !forceRefresh, let cached = remoteCatalogCache,
           cached.generation == scope, cached.hostID == connection.id,
           now - cached.at < Self.remoteCatalogCacheTTL {
            return (200, cached.body)
        }
        if !forceRefresh, let flight = remoteCatalogFlight,
           flight.generation == scope, flight.hostID == connection.id {
            let result = try await flight.task.value
            try checkHost(connection, generation: scope, expected: expectedHost)
            return result
        }
        let id = UUID()
        let request = try makeRequest("/api/hosts", connection: connection)
        let task = Task { () async throws -> (Int, Any) in
            try await self.scopedJSON(request, connection: connection, scope: scope, expectedHost: expectedHost)
        }
        remoteCatalogFlight = (scope, connection.id, id, task)
        defer {
            if remoteCatalogFlight?.id == id { remoteCatalogFlight = nil }
        }
        let result = try await task.value
        try checkHost(connection, generation: scope, expected: expectedHost)
        if result.0 == 200 {
            remoteCatalogCache = (scope, connection.id, ProcessInfo.processInfo.systemUptime, result.1)
        } else {
            remoteCatalogCache = nil
        }
        return result
    }

    private func confirmRemoteTarget(_ target: RemoteTarget, connection: SavedConnection, scope: Int, expectedHost: RuntimeHostScope?) async throws -> (status: Int, body: Any)? {
        let now = ProcessInfo.processInfo.systemUptime
        if let cached = remoteCatalogCache,
           cached.generation == scope, cached.hostID == connection.id,
           now - cached.at < Self.remoteCatalogCacheTTL {
            if (try? target.confirm(cached.body)) != nil {
                return nil
            }
            // Mismatch against cached catalog: re-verify once against fresh /api/hosts before rejecting.
            let (status, fresh) = try await fetchRemoteCatalog(connection: connection, scope: scope, expectedHost: expectedHost, forceRefresh: true)
            if status != 200 { return (status, fresh) }
            try target.confirm(fresh)
            return nil
        }
        let (status, catalog) = try await fetchRemoteCatalog(connection: connection, scope: scope, expectedHost: expectedHost, forceRefresh: false)
        if status != 200 { return (status, catalog) }
        try target.confirm(catalog)
        return nil
    }

    private func request(_ input: Any?, remote: Bool = false) async throws -> Any {
        let path = try string(input, "path")
        let args = input as? [String: Any] ?? [:]
        guard args["method"] == nil || args["method"] is String else { throw NativeFailure.message("不支持的请求方式") }
        let method = args["method"] as? String ?? "GET"
        guard ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(method) else { throw NativeFailure.message("不支持的请求方式") }
        let expected = try args["expectedHost"].map { try RuntimeHostScope($0) }
        let admission = try admit(expected, required: remote || method != "GET")
        let connection = admission.connection
        if remote {
            guard Set(args.keys).subtracting(["path", "method", "body", "expectedHost", "remoteTarget"]).isEmpty else {
                throw NativeFailure.message("invalid_remote_request")
            }
            let target = try RemoteTarget(args["remoteTarget"])
            let wire = try remoteWire(target, path: path, method: method, connection: connection, body: args["body"])
            if let failed = try await confirmRemoteTarget(target, connection: connection, scope: admission.generation, expectedHost: admission.expectedHost) {
                return ["status": failed.status, "body": failed.body]
            }
            let (result, value) = try await scopedJSON(wire, connection: connection, scope: admission.generation, expectedHost: admission.expectedHost)
            if result == 401 || result == 403 || result == 409 {
                invalidateRemoteCatalogCache()
            }
            return ["status": result, "body": value]
        }
        if let route = URLComponents(string: path)?.path.lowercased(), route.hasPrefix("/api/hosts/"),
           !(method == "GET" && route == "/api/hosts/projects"),
           !(method == "POST" && route.range(of: #"^/api/hosts/[^/]+/connect$"#, options: .regularExpression) != nil),
           !(method == "DELETE" && args["body"] == nil && path.range(of: #"^/api/hosts/(?:[A-Za-z0-9_.:-]|%3[Aa])+/projects/[A-Za-z0-9._~-]+\z"#, options: .regularExpression) != nil) {
            throw NativeFailure.message("remote_target_required")
        }
        if PasskeyWire.management(path, method) {
            guard args["body"] == nil || args["body"] is [String: Any] else { throw PasskeyFailure.invalid }
            let transport = try passkeyTransport(expectedHost: admission.expectedHost)
            let (status, body) = try await transport.request(path, method, args["body"] as? [String: Any])
            return ["status": status, "body": body]
        }
        if path == "/api/voice/settings", method == "GET", args["body"] == nil {
            let (status, value) = try await scopedHostJSON(connection, scope: admission.generation, expectedHost: admission.expectedHost) {
                let response = try await self.readVoiceSettings(connection)
                let plainText = try self.responseKind(path: path, status: response.status, contentType: response.mime)
                return try self.decoded(response.data, status: response.status, plainText: plainText)
            }
            return ["status": status, "body": value]
        }
        let writesVoiceSettings = method == "PUT" && ["/api/voice/settings", "/api/voice/volcengine"].contains(path)
        let rateOnlyVoiceSettingsWrite: Bool = {
            guard writesVoiceSettings, path == "/api/voice/settings", let body = args["body"] as? [String: Any] else { return false }
            return Set(body.keys) == ["speechRate"]
        }()
        if writesVoiceSettings { voiceSettingsFlight = nil }
        defer { if writesVoiceSettings { voiceSettingsFlight = nil } }
        let (status, value) = try await scopedJSON(makeRequest(path, connection: connection, method: method, body: args["body"]), connection: connection, scope: admission.generation, expectedHost: admission.expectedHost)
        if method == "GET", path == "/api/hosts", status == 200 {
            remoteCatalogCache = (admission.generation, connection.id, ProcessInfo.processInfo.systemUptime, value)
        } else if method != "GET", path.hasPrefix("/api/hosts/") {
            invalidateRemoteCatalogCache()
        }
        if writesVoiceSettings, !rateOnlyVoiceSettingsWrite, (200..<300).contains(status) {
            onVoiceSettingsChanged?()
        }
        return ["status": status, "body": value]
    }

    private func readVoiceSettings(_ connection: SavedConnection, target: RemoteTarget? = nil) async throws -> SpeechResourceResponse {
        if target == nil, let flight = voiceSettingsFlight { return try await flight.task.value }
        let id = UUID(), scope = generation
        let task = Task {
            try Task.checkCancellation()
            try self.checkHost(connection, generation: scope, expected: nil)
            let request = try self.voiceRequest(target, "/api/voice/settings", connection: connection)
            let limit = 65536
            if self.hostIO != nil {
                let (status, body) = try await self.json(request, connection: connection)
                let data = try JSONSerialization.data(withJSONObject: body, options: .fragmentsAllowed)
                guard data.count <= limit else { throw NativeFailure.message("voice_settings_response_too_large") }
                return SpeechResourceResponse(status: status, mime: "application/json", data: data, pitch: nil, volume: nil)
            }
            if let relay = connection.relay {
                let buffer = ResourceBytesBuffer(limit: limit)
                let response = try await self.tunnel(for: relay).stream(path: self.route(request), headers: request.allHTTPHeaderFields ?? [:], timeout: 60,
                    onResponse: { _, headers in
                        if let raw = headers.first(where: { $0.key.lowercased() == "content-length" })?.value, let count = Int(raw), count > limit { throw NativeFailure.message("voice_settings_response_too_large") }
                    }, onData: { data in try await buffer.receive(data) })
                let mime = response.headers.first(where: { $0.key.lowercased() == "content-type" })?.value ?? ""
                return SpeechResourceResponse(status: response.status, mime: mime, data: await buffer.value(), pitch: nil, volume: nil)
            }
            let (response, data) = try await Self.boundedBytes(request, session: self.session, limit: limit)
            return SpeechResourceResponse(status: response.statusCode, mime: response.value(forHTTPHeaderField: "Content-Type") ?? "", data: data, pitch: nil, volume: nil)
        }
        if target == nil { voiceSettingsFlight = (id, task) }
        speechTasks[id] = task
        defer {
            speechTasks.removeValue(forKey: id)
            if voiceSettingsFlight?.id == id { voiceSettingsFlight = nil }
        }
        return try await task.value
    }

    private func remoteWire(_ target: RemoteTarget, path: String, method: String, connection: SavedConnection, body: Any? = nil) throws -> URLRequest {
        guard !connection.token.isEmpty else { throw NativeFailure.message("remote_authorization_required") }
        var wire = try makeRequest(target.route(path, method: method), connection: connection, method: method, body: body)
        wire.setValue(target.instanceId, forHTTPHeaderField: "x-yuri-target-instance")
        if let scopeGeneration = target.scopeGeneration { wire.setValue(scopeGeneration, forHTTPHeaderField: "x-yuri-target-scope-generation") }
        return wire
    }

    private struct RemoteTarget: Equatable {
        let hubId: String
        let hostId: String
        let instanceId: String
        let scopeGeneration: String?

        init(_ input: Any?) throws {
            guard let fields = input as? [String: Any], Set(fields.keys).subtracting(["hubId", "hostId", "instanceId", "scopeGeneration"]).isEmpty,
                  let hubId = fields["hubId"] as? String, let hostId = fields["hostId"] as? String,
                  let instanceId = fields["instanceId"] as? String,
                  hubId.range(of: #"^[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) != nil,
                  hostId.range(of: #"^[A-Za-z0-9_.:-]{1,512}\z"#, options: .regularExpression) != nil,
                  hostId != ".", hostId != "..", !instanceId.isEmpty, instanceId.utf8.count <= 512,
                  instanceId == instanceId.trimmingCharacters(in: .whitespaces),
                  instanceId.utf8.allSatisfy({ (32...126).contains($0) }) else {
                throw NativeFailure.message("invalid_remote_target")
            }
            self.hubId = hubId
            self.hostId = hostId
            self.instanceId = instanceId
            if let generation = fields["scopeGeneration"] {
                guard let value = generation as? String, value.range(of: #"^[\x21-\x7e]{1,512}\z"#, options: .regularExpression) != nil else {
                    throw NativeFailure.message("invalid_remote_target")
                }
                scopeGeneration = value
            } else { scopeGeneration = nil }
        }

        func confirm(_ input: Any) throws {
            guard let catalog = input as? [String: Any], catalog["supported"] as? Bool == true,
                  catalog["hubId"] as? String == hubId else { throw NativeFailure.message("remote_hub_mismatch") }
            guard let hosts = catalog["hosts"] as? [[String: Any]],
                  let host = hosts.first(where: { $0["id"] as? String == hostId }), host["instanceId"] as? String == instanceId else {
                throw NativeFailure.message("remote_instance_mismatch")
            }
            guard host["available"] as? Bool != false,
                  (host["scopeGeneration"] as? String) == scopeGeneration else { throw NativeFailure.message("stale_host") }
        }

        func route(_ value: String, method: String) throws -> String {
            let parts = URLComponents(string: value)
            let path = parts?.path ?? ""
            let endpoint = path.lowercased()
            let proxy = value.hasPrefix("/api/")
                && endpoint.range(of: #"^/api/(?:hosts|client-auth|auth)(?:/|$)"#, options: .regularExpression) == nil
            let control = (method == "GET" && path == "/summaries")
                || (["GET", "PUT"].contains(method) && path == "/model-favorites")
                || (method == "POST" && ["/projects", "/subscriptions"].contains(path))
                || (["PATCH", "DELETE"].contains(method) && path.range(of: #"^/projects/[^/]+\z"#, options: .regularExpression) != nil)
                || (method == "DELETE" && path.range(of: #"^/subscriptions/[^/]+\z"#, options: .regularExpression) != nil)
            guard !value.contains("\\"), !value.contains("\r"), !value.contains("\n"),
                  value.hasPrefix("/"), !value.hasPrefix("//"), parts?.fragment == nil,
                  proxy || (control && parts?.percentEncodedQuery == nil) else { throw NativeFailure.message("invalid_remote_path") }
            return "/api/hosts/\(hostId)\(value)"
        }
    }
    /// Native management has a separate full UI-session cookie owner. Never
    /// promote a client bearer, use Relay, or alter Host scope classification.
    func passkeyTransport(expectedHost: RuntimeHostScope) throws -> PasskeyTransport {
        let admission = try admit(expectedHost, required: true), connection = admission.connection
        guard connection.relay == nil else { throw PasskeyFailure.locked }
        let key = connection.id + "\n" + (connection.authorizationID ?? "legacy")
        let current = { [weak self] in
            guard let self else { return false }
            return (try? self.checkHost(connection, generation: admission.generation, expected: expectedHost)) != nil
        }
        let owner: PasskeyManagementSession
        if let existing = passkeySessions[key] { owner = existing }
        else {
            owner = PasskeyManagementSession(origin: connection.url, current: current) { [weak self] request in
                guard let self, current() else { throw CancellationError() }
                // The test seam sees the constructed request, including absence of
                // paired-client Authorization. Production reads bounded JSON only.
                if let io = self.hostIO {
                    if let management = io.managementJSON { return try await management(request, connection) }
                    let (status, body) = try await io.json(request, connection)
                    guard let body = body as? [String: Any] else { throw PasskeyFailure.response }
                    return (status, [:], body)
                }
                let (response, data) = try await Self.boundedBytes(request, session: self.session, limit: 1024 * 1024)
                guard current(), response.value(forHTTPHeaderField: "Content-Type")?.split(separator: ";").first?.lowercased() == "application/json",
                      let body = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw PasskeyFailure.response }
                var headers: [String: String] = [:]
                for (key, value) in response.allHeaderFields { if let key = key as? String { headers[key] = String(describing: value) } }
                return (response.statusCode, headers, body)
            }
            passkeySessions[key] = owner
        }
        var cleaned = false
        return PasskeyTransport(origin: connection.url, isCurrent: current, request: owner.request, bind: owner.bind, complete: owner.complete, cancel: owner.cancel, reset: { [weak self] in
            guard let self else { throw CancellationError() }
            if !cleaned {
                guard owner.resetAcknowledged else { throw PasskeyFailure.reset }
                // Before the first committed cleanup the captured lease must still be
                // valid; retries never remove a newly authorized connection.
                guard current() else { throw CancellationError() }
                try self.store.remove(connection.id)
                cleaned = true; owner.retire(); self.passkeySessions.removeValue(forKey: key)
                self.stop()
            }
            if let authorization = connection.authorizationID {
                let retirement = try AuthorizationRetirement(connectionID: connection.id, authorizationID: authorization)
                await self.retireAuthorization(retirement)
            }
            guard !self.store.pendingAuthorizationRetirements.contains(where: { $0.connectionID == connection.id && $0.authorizationID == connection.authorizationID }) else { throw PasskeyFailure.cleanup }
        }, onRetire: owner.observeRetirement)
    }
    /// Captured native admission, never the latest lease at dispatch time. All
    /// terminal HTTP/WS/SSE use this exact connection and its authorized Relay.
    func terminalTransport(expectedHost: RuntimeHostScope) throws -> TerminalTransport {
        let admission = try admit(expectedHost, required: true)
        let connection = admission.connection
        guard connection.relay == nil || !connection.token.isEmpty else { throw TerminalFailure.unavailable }
        let current = { [weak self] in
            guard let self else { return false }
            return (try? self.checkHost(connection, generation: admission.generation, expected: admission.expectedHost)) != nil
        }
        return TerminalTransport(expectedHost: admission.expectedHost, isCurrent: current, request: { [weak self] operation in
            guard let self, current() else { throw CancellationError() }
            try Self.validateTerminalRequest(operation)
            var request = try self.makeRequest(operation.path, connection: connection, method: operation.method, body: operation.body)
            request.timeoutInterval = 15
            if let text = operation.text { request.httpBody = Data(text.utf8); request.setValue("text/plain", forHTTPHeaderField: "Content-Type") }
            let response = try await self.terminalHTTP(request, connection: connection, current: current, limit: TerminalTransportWire.responseLimit)
            return (response.status, try TerminalTransportWire.json(response))
        }, open: { [weak self] in
            guard let self, current() else { throw CancellationError() }
            let ticket = UUID(), lease = TerminalSocketLease(current: current, released: { [weak self] in self?.terminalResources.removeValue(forKey: ticket) })
            self.terminalResources[ticket] = { lease.close() }
            return try await lease.open { [self] in
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                var request = try self.makeRequest("/api/terminal/ws", connection: connection); request.timeoutInterval = 15
                if let relay = connection.relay {
                    var mint = try self.makeRequest("/api/terminal/ws", connection: connection, method: "POST")
                    mint.url = URL(string: "/auth/url-token", relativeTo: connection.url)!.absoluteURL; mint.timeoutInterval = 10
                    let response = try await self.terminalHTTP(mint, connection: connection, current: current, limit: TerminalTransportWire.responseLimit)
                    let token = try TerminalTransportWire.token(response, credential: connection.token)
                    try Task.checkCancellation(); guard current() else { throw CancellationError() }
                    if let io = self.terminalIO { return try await io.socket(request, relay, token) }
                    let socket = try await self.tunnel(for: relay).openWebSocket(path: "/api/terminal/ws", urlToken: token, timeout: 15)
                    return TerminalSocket(receive: {
                        switch try await socket.receive() {
                        case .text(let text): return .text(text)
                        case .binary(let data): return .binary(data)
                        case .closed(let code): return .closed(code)
                        }
                    }, send: { value in
                        switch value {
                        case .text(let text): try await socket.send(text)
                        case .binary(let data): try await socket.sendBinary(data)
                        case .closed: throw TerminalFailure.invalid
                        }
                    }, close: { Task { await socket.close() } })
                }
                request.setValue(connection.url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")), forHTTPHeaderField: "Origin")
                var parts = URLComponents(url: request.url!, resolvingAgainstBaseURL: true)!
                parts.scheme = connection.url.scheme == "https" ? "wss" : "ws"; request.url = parts.url
                if let io = self.terminalIO { return try await io.socket(request, nil, nil) }
                let socket = TerminalDirectConnection(request: request)
                try await socket.open()
                return TerminalSocket(receive: { try await socket.receive() }, send: { try await socket.send($0) }, close: { socket.close() })
            }
        }, stream: { [weak self] id in
            guard let self, current(), TerminalProtocol.identifier(id) else { throw TerminalFailure.invalid }
            return try await self.terminalSSE(id: id, connection: connection, current: current)
        }, optionalFile: { [weak self] directory, file in
            guard let self, current(), TerminalProtocol.directory(directory),
                  ["package.json", "bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock", "package-lock.json", "index.html"].contains(file) else { throw TerminalFailure.invalid }
            var parts = URLComponents(); parts.path = "/api/fs/read"
            parts.queryItems = [URLQueryItem(name: "path", value: (directory == "/" ? "" : directory) + "/" + file), URLQueryItem(name: "directory", value: directory), URLQueryItem(name: "optional", value: "true")]
            var request = try self.makeRequest(parts.string!, connection: connection); request.timeoutInterval = 15
            request.setValue("text/plain", forHTTPHeaderField: "Accept")
            let response = try await self.terminalHTTP(request, connection: connection, current: current, limit: TerminalTransportWire.messageLimit)
            guard response.status == 200, response.header("content-type")?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased() == "text/plain",
                  let text = String(data: response.data, encoding: .utf8) else { throw TerminalFailure.response }
            if response.header("x-yuri-file-exists") == "false" { return nil }
            return text
        }, freePort: { [weak self] in
            guard let self, current() else { throw CancellationError() }
            var request = try self.makeRequest("/api/system/free-port", connection: connection); request.timeoutInterval = 15
            let response = try await self.terminalHTTP(request, connection: connection, current: current, limit: TerminalTransportWire.responseLimit)
            let body = try TerminalTransportWire.json(response)
            guard response.status == 200, let port = TerminalProtocol.integer(body["port"]), (1...65535).contains(port) else { throw TerminalFailure.response }
            return port
        }, supportsWebSocket: true)
    }
    private static func validateTerminalRequest(_ operation: TerminalRequest) throws {
        switch operation {
        case .create(let directory, let cols, let rows):
            guard TerminalProtocol.directory(directory), directory.utf8.count <= 8192 else { throw TerminalFailure.invalid }
            _ = try TerminalProtocol.size(["cols": cols, "rows": rows])
        case .resize(let id, let cols, let rows):
            guard TerminalProtocol.identifier(id) else { throw TerminalFailure.invalid }; _ = try TerminalProtocol.size(["cols": cols, "rows": rows])
        case .close(let id), .forceKill(let id): guard TerminalProtocol.identifier(id) else { throw TerminalFailure.invalid }
        case .input(let id, let text): guard TerminalProtocol.identifier(id), !text.isEmpty, text.utf8.count <= TerminalTransportWire.inputLimit else { throw TerminalFailure.invalid }
        case .probeURL(let url): guard TerminalProtocol.loopback(url) else { throw TerminalFailure.invalid }
        }
    }
    private func terminalHTTP(_ input: URLRequest, connection: SavedConnection, current: @escaping () -> Bool, limit: Int) async throws -> TerminalHTTPResponse {
        try Task.checkCancellation(); guard current() else { throw CancellationError() }
        let ticket = UUID(), pending = TerminalPending<TerminalHTTPResponse>()
        terminalResources[ticket] = { pending.cancel() }; defer { terminalResources.removeValue(forKey: ticket) }
        do {
            let result = try await pending.run(seconds: input.timeoutInterval) { [self] in
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                let result: TerminalHTTPResponse
                if let io = self.terminalIO { result = try await io.http(input, connection.relay, limit) }
                else if let relay = connection.relay {
                    let bytes = ResourceBytesBuffer(limit: limit)
                    let response = try await self.tunnel(for: relay).stream(path: self.route(input), method: input.httpMethod ?? "GET", headers: input.allHTTPHeaderFields ?? [:], body: input.httpBody, timeout: input.timeoutInterval,
                        onResponse: { status, headers in
                            guard !(300..<400).contains(status) else { throw TerminalFailure.response }
                            if let raw = headers.first(where: { $0.key.lowercased() == "content-length" })?.value, let length = Int(raw), length > limit { throw TerminalFailure.overflow }
                        }, onData: { try await bytes.receive($0) })
                    result = TerminalHTTPResponse(status: response.status, headers: response.headers, data: await bytes.value())
                } else {
                    let (response, bytes) = try await Self.boundedBytes(input, session: self.session, limit: limit)
                    var headers: [String: String] = [:]; for (key, value) in response.allHeaderFields { if let key = key as? String { headers[key] = String(describing: value) } }
                    result = TerminalHTTPResponse(status: response.statusCode, headers: headers, data: bytes)
                }
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                try TerminalTransportWire.head(result, limit: limit); return result
            }
            try Task.checkCancellation(); guard current() else { throw CancellationError() }; return result
        } catch { throw TerminalTransportWire.failure(error) }
    }
    private func terminalSSE(id: String, connection: SavedConnection, current: @escaping () -> Bool) async throws -> TerminalEventStream {
        var request = try makeRequest("/api/terminal/\(id)/stream", connection: connection)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept"); request.timeoutInterval = 60
        let ticket = UUID(), inbox = TerminalStreamInbox(), opening = TerminalPending<Void>()
        var producer: Task<Void, Never>?, ended = false
        let close: () -> Void = { [weak self] in
            guard !ended else { return }; ended = true; producer?.cancel(); opening.cancel(); inbox.fail(CancellationError()); self?.terminalResources.removeValue(forKey: ticket)
        }
        terminalResources[ticket] = close
        let parser = TerminalSSEParser(heartbeat: { try inbox.push(.binary(Data())) }) { text in
            guard current(), !ended else { throw CancellationError() }
            guard let data = text.data(using: .utf8), let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  ["connected", "data", "exit"].contains(object["type"] as? String ?? "") else { throw TerminalFailure.protocolViolation }
            try inbox.push(.text(text))
        }
        func head(_ status: Int, _ mime: String?) throws {
            guard current(), !ended else { throw CancellationError() }
            if status == 404 { throw TerminalFailure.sessionNotFound }
            guard status == 200, mime?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased() == "text/event-stream" else { throw TerminalFailure.response }
            try inbox.didOpen()
        }
        producer = Task { [self] in
            do {
                try Task.checkCancellation(); guard current(), !ended else { throw CancellationError() }
                if let relay = connection.relay {
                    _ = try await self.tunnel(for: relay).stream(path: self.route(request), headers: request.allHTTPHeaderFields ?? [:], timeout: 7 * 24 * 3600,
                        onResponse: { status, headers in try await MainActor.run { try head(status, headers.first(where: { $0.key.lowercased() == "content-type" })?.value) } },
                        onData: { bytes in try await MainActor.run { guard current(), !ended else { throw CancellationError() }; try parser.consume(bytes) } })
                } else {
                    let (bytes, response) = try await self.session.bytes(for: request); defer { bytes.task.cancel() }
                    guard let response = response as? HTTPURLResponse else { throw TerminalFailure.response }
                    try head(response.statusCode, response.value(forHTTPHeaderField: "Content-Type"))
                    for try await byte in bytes { try Task.checkCancellation(); guard current(), !ended else { throw CancellationError() }; try parser.consume(byte) }
                }
                // An SSE EOF is a lost stream, never authoritative empty success.
                inbox.end(TerminalFailure.connectionFailed)
            } catch { inbox.fail(error) }
        }
        do {
            try await opening.run(seconds: 15) { try await inbox.waitOpen() }
            try Task.checkCancellation(); guard current(), !ended else { throw CancellationError() }
            return TerminalEventStream(receive: {
                do {
                    try Task.checkCancellation(); guard current(), !ended else { throw CancellationError() }
                    while true {
                        let pending = TerminalPending<TerminalWireMessage>()
                        let value = try await pending.run(seconds: 65) { try await inbox.receive() }
                        try Task.checkCancellation(); guard current(), !ended else { throw CancellationError() }
                        if case .binary = value { continue }
                        guard case .text(let text) = value, let data = text.data(using: .utf8), let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw TerminalFailure.protocolViolation }
                        return object
                    }
                } catch { close(); throw TerminalTransportWire.failure(error) }
            }, close: close)
        } catch { close(); throw TerminalTransportWire.failure(error) }
    }
    private func voiceRequest(_ target: RemoteTarget?, _ path: String, connection: SavedConnection, method: String = "GET", body: Any? = nil) throws -> URLRequest {
        if let target { return try remoteWire(target, path: path, method: method, connection: connection, body: body) }
        return try makeRequest(path, connection: connection, method: method, body: body)
    }

    func voiceRecognitionTransport(expectedHost: RuntimeHostScope, remote: Any? = nil) throws -> VoiceRecognitionTransport {
        let target = try remote.map(RemoteTarget.init)
        let admission = try admit(expectedHost, required: true)
        let connection = admission.connection, scope = admission.generation
        guard connection.relay == nil || !connection.token.isEmpty else { throw VoiceRecognitionFailure.unavailable }
        let current = { [weak self] in
            guard let self, let selected = self.store.selected else { return false }
            return self.hostAuthority.matches(admission.expectedHost, hostID: selected.id) && self.generation == scope && selected.id == connection.id && selected.url == connection.url && selected.token == connection.token && selected.relay == connection.relay && selected.authorizationID == connection.authorizationID
        }
        return VoiceRecognitionTransport(settings: { [weak self] in
            guard let self, current() else { throw CancellationError() }
            let request = try self.voiceRequest(target, "/api/voice/settings", connection: connection)
            return try await self.recognitionHTTP(request, connection: connection, current: current, limit: VoiceRecognitionWire.settingsLimit)
        }, transcribe: { [weak self] bytes in
            guard let self, current() else { throw CancellationError() }
            guard !bytes.isEmpty, bytes.count <= VoiceRecognitionWire.fileLimit else { throw VoiceRecognitionFailure.limit }
            var request = try self.voiceRequest(target, "/api/stt/transcribe", connection: connection, method: "POST")
            request.setValue("audio/wav", forHTTPHeaderField: "Content-Type"); request.httpBody = bytes
            return try await self.recognitionHTTP(request, connection: connection, current: current, limit: VoiceRecognitionWire.responseLimit)
        }, open: { [weak self] in
            guard let self, current() else { throw CancellationError() }
            let ticket = UUID()
            guard target == nil else { throw VoiceRecognitionFailure.unavailable }
            let lease = VoiceRecognitionSocketLease(current: current, released: { [weak self] in self?.recognitionResources.removeValue(forKey: ticket) })
            self.recognitionResources[ticket] = { lease.close() }
            return try await lease.open { [self] in
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                var request = try self.makeRequest("/api/dictation/ws", connection: connection)
                request.timeoutInterval = 20
                let token: String?
                if connection.relay != nil {
                    // Mint only over this captured authorized tunnel. No bearer in
                    // URL auth, and never fall back to a direct Host/provider dial.
                    var mint = try self.makeRequest("/api/voice/settings", connection: connection, method: "POST")
                    mint.url = URL(string: "/auth/url-token", relativeTo: connection.url)!.absoluteURL
                    mint.timeoutInterval = 10
                    let response = try await self.recognitionHTTP(mint, connection: connection, current: current, limit: VoiceRecognitionWire.settingsLimit)
                    token = try VoiceRecognitionWire.scopedToken(response, credential: connection.token)
                } else {
                    token = nil
                    request.setValue(connection.url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")), forHTTPHeaderField: "Origin")
                    var parts = URLComponents(url: request.url!, resolvingAgainstBaseURL: true)!
                    parts.scheme = connection.url.scheme == "https" ? "wss" : "ws"; request.url = parts.url
                }
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                if let io = self.recognitionIO { return try await io.socket(request, connection.relay, token) }
                if let relay = connection.relay {
                    let socket = try await self.tunnel(for: relay).openWebSocket(path: "/api/dictation/ws", urlToken: token!, timeout: 20)
                    return VoiceRecognitionSocket(receive: { try Self.recognitionMessage(try await socket.receive()) }, send: socket.send, close: { Task { await socket.close() } })
                }
                let socket = DesktopDirectConnection(request: request, incomingLimit: VoiceRecognitionWire.messageLimit, outgoingLimit: VoiceRecognitionWire.sendLimit)
                try await socket.open()
                return VoiceRecognitionSocket(receive: { try Self.recognitionMessage(try await socket.receive()) }, send: { try await socket.send($0) }, close: { socket.close() })
            }
        }, isCurrent: current, openVolcengine: { [weak self] in
            guard let self, current() else { throw CancellationError() }
            guard let body = try await self.speechTicket(kind: "asr", target: target, connection: connection, current: current) else { return nil }
            let ticket = try VolcengineASRTicket(body)
            return (ticket, try await self.openVolcengineSocket(ticket.speech.url, current: current))
        })
    }
    private func speechTicket(kind: String, target: RemoteTarget?, connection: SavedConnection, current: @escaping () -> Bool) async throws -> [String: Any]? {
        var request = try voiceRequest(target, VolcengineSpeechTicket.path, connection: connection, method: "POST", body: ["kind": kind])
        request.timeoutInterval = 20
        return try VolcengineSpeechTicket.body(await recognitionHTTP(request, connection: connection, current: current, limit: VoiceRecognitionWire.settingsLimit, speechTicket: true))
    }
    private func openVolcengineSocket(_ url: URL, current: @escaping () -> Bool) async throws -> VolcengineSpeechSocket {
        try Task.checkCancellation(); guard current() else { throw CancellationError() }
        let id = UUID(), pending = VoiceRecognitionPending<VolcengineSpeechSocket>()
        var opened: VolcengineSpeechSocket?
        recognitionResources[id] = { pending.cancel() }
        do {
            let socket = try await pending.run(seconds: 20) {
                let socket = try await self.connectVolcengineSocket(URLRequest(url: url))
                guard current(), !Task.isCancelled else { socket.close(); throw CancellationError() }
                opened = socket
                return socket
            }
            guard current(), !Task.isCancelled else { throw CancellationError() }
            let close: () -> Void = { [weak self] in
                self?.recognitionResources.removeValue(forKey: id)
                socket.close()
            }
            recognitionResources[id] = close
            return VolcengineSpeechSocket(receive: socket.receive, send: socket.send, close: close)
        } catch {
            opened?.close()
            recognitionResources.removeValue(forKey: id)
            throw error
        }
    }
    private func mediaSpeechTicket(target: RemoteTarget?, connection: SavedConnection, current: @escaping () -> Bool) async throws -> SpeechDirectTicket {
        var request = try voiceRequest(target, VolcengineSpeechTicket.path, connection: connection, method: "POST", body: ["kind": "tts"])
        request.timeoutInterval = 20
        let response: VoiceRecognitionResponse
        do {
            response = try await mediaSpeechHTTP(request, connection: connection, current: current, limit: VoiceRecognitionWire.settingsLimit)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw SpeechTicketFailure.transient
        }
        if response.status == 400 { throw SpeechTicketFailure.notConfigured }
        if response.status == 401 || response.status == 403 { throw SpeechTicketFailure.authDenied }
        if response.status == 404 { throw SpeechTicketFailure.legacyHost }
        guard (200..<300).contains(response.status) else { throw SpeechTicketFailure.transient }
        if response.mime.lowercased().contains("text/html") { throw SpeechTicketFailure.legacyHost }
        guard response.data.count <= 65536,
              response.mime.lowercased().hasPrefix("application/json"),
              let body = try? JSONSerialization.jsonObject(with: response.data) as? [String: Any] else {
            throw SpeechTicketFailure.transient
        }
        if body["transport"] as? String == "host" { throw SpeechTicketFailure.legacyHost }
        do {
            let ticket = try VolcengineTTSTicket(body)
            return SpeechDirectTicket(
                provider: ticket.provider,
                url: ticket.speech.url,
                resource: ticket.speech.resource,
                voice: ticket.voice,
                speed: ticket.speed,
                playbackRate: ticket.playbackRate,
                pitch: ticket.pitch,
                volume: ticket.volume,
                expiresAt: ticket.expiresAt
            )
        } catch {
            throw SpeechTicketFailure.transient
        }
    }
    private func openMediaVolcengineSocket(_ url: URL, current: @escaping () -> Bool) async throws -> SpeechBinarySocket {
        try Task.checkCancellation(); guard current() else { throw CancellationError() }
        let id = UUID(), pending = VoiceRecognitionPending<VolcengineSpeechSocket>()
        var opened: VolcengineSpeechSocket?
        mediaSpeechResources[id] = { pending.cancel() }
        do {
            let socket = try await pending.run(seconds: 20) {
                let socket = try await self.connectVolcengineSocket(URLRequest(url: url))
                guard current(), !Task.isCancelled else { socket.close(); throw CancellationError() }
                opened = socket
                return socket
            }
            guard current(), !Task.isCancelled else { throw CancellationError() }
            let close: @MainActor () -> Void = { [weak self] in
                self?.mediaSpeechResources.removeValue(forKey: id)
                socket.close()
            }
            mediaSpeechResources[id] = close
            return SpeechBinarySocket(receive: socket.receive, send: socket.send, close: close)
        } catch {
            opened?.close()
            mediaSpeechResources.removeValue(forKey: id)
            throw error
        }
    }
    private func mediaSpeechHTTP(_ input: URLRequest, connection: SavedConnection, current: @escaping () -> Bool, limit: Int) async throws -> VoiceRecognitionResponse {
        try Task.checkCancellation(); guard current() else { throw CancellationError() }
        let ticket = UUID(), pending = VoiceRecognitionPending<VoiceRecognitionResponse>()
        mediaSpeechResources[ticket] = { pending.cancel() }
        defer { mediaSpeechResources.removeValue(forKey: ticket) }
        let request = input
        do {
            let result = try await pending.run(seconds: request.timeoutInterval) { [self] in
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                let value: VoiceRecognitionResponse
                if let io = self.recognitionIO { value = try await io.http(request, connection.relay, limit) }
                else if let relay = connection.relay {
                    let buffer = ResourceBytesBuffer(limit: limit)
                    let response = try await self.tunnel(for: relay).stream(path: self.route(request), method: request.httpMethod ?? "GET", headers: request.allHTTPHeaderFields ?? [:], body: request.httpBody, timeout: request.timeoutInterval,
                        onResponse: { _, _ in }, onData: { try await buffer.receive($0) })
                    value = VoiceRecognitionResponse(status: response.status, mime: response.headers.first(where: { $0.key.lowercased() == "content-type" })?.value ?? "", data: await buffer.value())
                } else {
                    let (response, bytes) = try await Self.boundedBytes(request, session: self.session, limit: limit)
                    value = VoiceRecognitionResponse(status: response.statusCode, mime: response.value(forHTTPHeaderField: "Content-Type") ?? "", data: bytes)
                }
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                return value
            }
            try Task.checkCancellation(); guard current() else { throw CancellationError() }; return result
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw SpeechTicketFailure.transient
        }
    }
    private func connectVolcengineSocket(_ request: URLRequest) async throws -> VolcengineSpeechSocket {
        if let open = recognitionIO?.providerSocket { return try await open(request) }
        let socket = DesktopDirectConnection(request: request, incomingLimit: VolcengineASRWire.maximumFrame, outgoingLimit: VoiceRecognitionWire.sendLimit, pullMessages: true)
        try await socket.open()
        return VolcengineSpeechSocket(receive: {
            try await socket.receiveBinary()
        }, send: { try await socket.send(.data($0)) }, close: { socket.close() })
    }
    private static func recognitionMessage(_ value: NativeSocketInbox.Message) throws -> VoiceRecognitionMessage {
        switch value { case .text(let text): return .text(text); case .closed: return .closed; case .binary: throw VoiceRecognitionFailure.transport }
    }
    private func recognitionHTTP(_ input: URLRequest, connection: SavedConnection, current: @escaping () -> Bool, limit: Int, speechTicket: Bool = false) async throws -> VoiceRecognitionResponse {
        try Task.checkCancellation(); guard current() else { throw CancellationError() }
        let ticket = UUID(), pending = VoiceRecognitionPending<VoiceRecognitionResponse>()
        recognitionResources[ticket] = { pending.cancel() }
        defer { recognitionResources.removeValue(forKey: ticket) }
        var request = input
        if request.url?.path != "/auth/url-token" && !speechTicket { request.timeoutInterval = 90 }
        do {
            let result = try await pending.run(seconds: request.timeoutInterval) { [self] in
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                let value: VoiceRecognitionResponse
                if let io = self.recognitionIO { value = try await io.http(request, connection.relay, limit) }
                else if let relay = connection.relay {
                    let buffer = ResourceBytesBuffer(limit: limit)
                    let response = try await self.tunnel(for: relay).stream(path: self.route(request), method: request.httpMethod ?? "GET", headers: request.allHTTPHeaderFields ?? [:], body: request.httpBody, timeout: request.timeoutInterval,
                        onResponse: { status, headers in
                            let mime = headers.first(where: { $0.key.lowercased() == "content-type" })?.value ?? ""
                            let lengthHeader = headers.first(where: { $0.key.lowercased() == "content-length" })?.value
                            let length = lengthHeader.flatMap(Int.init) ?? -1
                            if !speechTicket { try VoiceRecognitionWire.head(status: status, mime: mime, length: length, limit: limit) }
                        }, onData: { try await buffer.receive($0) })
                    value = VoiceRecognitionResponse(status: response.status, mime: response.headers.first(where: { $0.key.lowercased() == "content-type" })?.value ?? "", data: await buffer.value())
                } else {
                    let (response, bytes) = try await Self.boundedBytes(request, session: self.session, limit: limit)
                    value = VoiceRecognitionResponse(status: response.statusCode, mime: response.value(forHTTPHeaderField: "Content-Type") ?? "", data: bytes)
                }
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                return speechTicket ? value : try VoiceRecognitionWire.response(value, limit: limit)
            }
            try Task.checkCancellation(); guard current() else { throw CancellationError() }; return result
        } catch { throw VoiceRecognitionWire.failure(error) }
    }
    func remoteDesktopTransport() throws -> RemoteDesktopTransport {
        try requireForeground()
        guard let connection = store.selected else { throw RemoteDesktopBridgeFailure(code: "authentication_required") }
        let scope = generation
        let current = { [weak self] in self?.hostAuthority.isForeground == true && self?.generation == scope && self?.store.selected?.id == connection.id }
        return RemoteDesktopTransport(capability: { [weak self] in
            guard let self, current() else { throw CancellationError() }
            var request = try self.makeRequest("/api/remote-desktop", connection: connection)
            request.timeoutInterval = 10
            let (status, body) = try await self.desktopJSON(request, connection: connection, scope: scope)
            guard let object = body as? [String: Any] else { throw RemoteDesktopBridgeFailure(code: "connection_failed") }
            return (status, object)
        }, open: { [weak self] in
            guard let self, current() else { throw CancellationError() }
            let ticket = UUID()
            do {
                let receive: () async throws -> NativeSocketInbox.Message
                let send: (String) async throws -> Void
                let close: () -> Void
                if let relay = connection.relay {
                    // Native direct upgrades carry headers; the Host's Relay dialer
                    // intentionally does not, so mint scoped auth over THIS tunnel.
                    var request = URLRequest(url: URL(string: "/auth/url-token", relativeTo: connection.url)!.absoluteURL)
                    request.httpMethod = "POST"; request.timeoutInterval = 10
                    let authenticated = try self.makeRequest("/api/remote-desktop", connection: connection)
                    request.allHTTPHeaderFields = authenticated.allHTTPHeaderFields
                    let (status, body) = try await self.desktopJSON(request, connection: connection, scope: scope)
                    guard status == 200 else { throw RemoteDesktopBridgeFailure(code: status == 401 || status == 403 ? "authentication_required" : "connection_failed") }
                    guard let object = body as? [String: Any], let token = object["token"] as? String,
                          let expiry = object["expiresAt"] as? NSNumber, CFGetTypeID(expiry) != CFBooleanGetTypeID(),
                          expiry.doubleValue.isFinite, expiry.doubleValue > Date().timeIntervalSince1970 * 1000,
                          token != connection.token else { throw RemoteDesktopBridgeFailure(code: "connection_failed") }
                    guard current() else { throw CancellationError() }
                    let socket = try await self.tunnel(for: relay).openWebSocket(path: "/api/remote-desktop/ws", urlToken: token)
                    receive = socket.receive; send = socket.send
                    close = { Task { await socket.close() } }
                } else {
                    var request = try self.makeRequest("/api/remote-desktop/ws", connection: connection)
                    request.setValue(connection.url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")), forHTTPHeaderField: "Origin")
                    var components = URLComponents(url: request.url!, resolvingAgainstBaseURL: true)!
                    components.scheme = connection.url.scheme == "https" ? "wss" : "ws"
                    request.url = components.url; request.timeoutInterval = 20
                    let socket = DesktopDirectConnection(request: request, incomingLimit: 1024 * 1024, inbox: NativeSocketInbox.remoteDesktop())
                    // Register before suspension, so a Host switch cancels upgrade.
                    self.desktopSockets[ticket] = { socket.close() }
                    try await socket.open()
                    receive = { try await socket.receive() }; send = { try await socket.send($0) }
                    close = { socket.close() }
                }
                guard current(), !Task.isCancelled else { close(); throw CancellationError() }
                var released = false
                let release = { [weak self] in
                    guard !released else { return }; released = true
                    self?.desktopSockets.removeValue(forKey: ticket); close()
                }
                self.desktopSockets[ticket] = release
                return RemoteDesktopSocket(receive: {
                    guard current(), !released else { release(); throw CancellationError() }
                    do {
                        let value = try await receive()
                        guard current(), !released, !Task.isCancelled else { release(); throw CancellationError() }
                        switch value {
                        case .text(let text): return .text(text)
                        case .binary(let data): return .binary(data)
                        case .closed(let code):
                            release()
                            if code == 4001 { throw RemoteDesktopBridgeFailure(code: "authentication_required") }
                            return .closed(code)
                        }
                    } catch { release(); throw Self.desktopError(error) }
                }, send: { text in
                    guard current(), !released else { release(); throw CancellationError() }
                    do { try await send(text); guard current(), !released else { throw CancellationError() } }
                    catch { release(); throw Self.desktopError(error) }
                }, close: release)
            } catch {
                self.desktopSockets.removeValue(forKey: ticket)?()
                throw Self.desktopError(error)
            }
        }, isCurrent: current)
    }
    private func desktopJSON(_ request: URLRequest, connection: SavedConnection, scope: Int) async throws -> (Int, Any) {
        let ticket = UUID()
        let work = Task { try await self.scopedJSON(request, connection: connection, scope: scope) }
        desktopRequests[ticket] = work
        defer { desktopRequests.removeValue(forKey: ticket) }
        do {
            let value = try await withTaskCancellationHandler(operation: { try await work.value }, onCancel: { work.cancel() })
            try Task.checkCancellation(); return value
        } catch {
            try Task.checkCancellation(); throw Self.desktopError(error)
        }
    }
    fileprivate static func desktopFailure(status: Int) -> RemoteDesktopBridgeFailure {
        switch status {
        case 401: return RemoteDesktopBridgeFailure(code: "authentication_required")
        case 403: return RemoteDesktopBridgeFailure(code: "disabled")
        case 501: return RemoteDesktopBridgeFailure(code: "unsupported")
        case 409: return RemoteDesktopBridgeFailure(code: "occupied")
        default: return RemoteDesktopBridgeFailure(code: "connection_failed")
        }
    }
    fileprivate static func desktopError(_ error: Error) -> Error {
        if error is CancellationError || error is RemoteDesktopBridgeFailure { return error }
        if let failure = error as? RelayTunnel.Failure {
            switch failure {
            case .authentication: return RemoteDesktopBridgeFailure(code: "authentication_required")
            case .webSocketRejected(let status): return desktopFailure(status: status)
            case .webSocketClosed(let code) where code == 4001: return RemoteDesktopBridgeFailure(code: "authentication_required")
            default: break
            }
        }
        // URLSession and Host error descriptions may contain URLs. Never expose them.
        return RemoteDesktopBridgeFailure(code: "connection_failed")
    }
    /// Synchronous admission captures the same receipt for GUI and resource I/O.
    /// UI bootstrap and presentation ownership remain with the caller.
    func guiPluginPreviewCapture(expectedHost: RuntimeHostScope, remote input: [String: Any]? = nil, directory: String? = nil) throws -> GuiPluginRuntimeCapture {
        let admission = try admit(expectedHost, required: true)
        let target = try input.map(RemoteTarget.init)
        if target != nil && (target?.scopeGeneration == nil || directory == nil) { throw GuiPluginPreviewFailure.invalid }
        let current = { [weak self] in
            guard let self else { return false }
            return (try? self.checkHost(admission.connection, generation: admission.generation, expected: admission.expectedHost)) != nil
        }
        let capturedScheme = admission.connection.url.scheme?.lowercased()
        let capturedHost = admission.connection.url.host?.lowercased()
        let capturedPort = admission.connection.url.port ?? (capturedScheme == "https" ? 443 : 80)
        let isHostResourceURL: (URL) -> Bool = { url in
            guard target == nil, current(), url.user == nil, url.password == nil,
                  let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
                  let host = url.host?.lowercased(), scheme == capturedScheme, host == capturedHost else { return false }
            return (url.port ?? (scheme == "https" ? 443 : 80)) == capturedPort
        }
        let open: (RuntimeHostScope, GuiPluginPreviewRequest) async throws -> GuiPluginPreviewByteStream = { [weak self] expected, request in
            guard let self, expected == admission.expectedHost else { throw CancellationError() }
            if let target {
                if try await self.confirmRemoteTarget(target, connection: admission.connection, scope: admission.generation, expectedHost: expected) != nil {
                    throw GuiPluginPreviewFailure.stale
                }
            }
            return try await self.openGuiPlugin(request, admission: admission, target: target, directory: directory)
        }
        let readGui: (RuntimeHostScope, GuiPluginPreviewRequest, Int) async throws -> GuiPluginPreviewResponse = { expected, request, limit in
            guard limit > 0, limit <= GuiPluginPreviewScope.replyLimit else { throw GuiPluginPreviewFailure.limit }
            let stream = try await open(expected, request)
            defer { stream.cancel() }
            let buffer = GuiPluginRuntimeBuffer(limit)
            while let chunk = try await stream.read(65536) { try await buffer.append(chunk) }
            let data = await buffer.value()
            guard current() else { throw CancellationError() }
            return GuiPluginPreviewResponse(status: stream.status, mime: stream.mime, data: data, headers: stream.headers)
        }
        var resource = try target == nil ? resourceWebPreviewTransport(expectedHost: admission.expectedHost)
            : ResourceWebPreviewTransport(readFile: { route, limit in
                let request = try GuiPluginPreviewRequest(["route": route, "method": "GET"])
                let response = try await readGui(expectedHost, request, limit)
                return ResourceWebPreviewResponse(status: response.status, mime: response.mime, data: response.data)
            }, isCurrent: current)
        if let input {
            resource.prepareLoopback = { [weak self] value in
                guard let self, current() else { throw CancellationError() }
                let transport = try await self.remoteResourceWebPreviewTransport(expectedHost: expectedHost, input: input)
                guard let prepare = transport.prepareLoopback else { throw ResourceWebPreviewFailure.unsupported }
                return try await prepare(value)
            }
        }
        return GuiPluginRuntimeCapture(expectedHost: admission.expectedHost, resource: resource, isCurrent: current, readGui: readGui, openGui: open, isHostResourceURL: isHostResourceURL)
    }
    func acquireGuiNetwork(expectedHost: RuntimeHostScope, remote input: [String: Any]? = nil) async throws -> GuiNetworkLease {
        try await acquireGuiNetwork(expectedHost: expectedHost, remote: input, previewLeases: nil)
    }

    func acquireLoopbackWebSocketNetwork(expectedHost: RuntimeHostScope, remote input: [String: Any], url: URL) async throws -> ResourceWebPreviewNetworkLease {
        guard let alias = GuiNetworkWire.LoopbackWebSocketAlias(url: url) else { throw ResourceWebPreviewFailure.invalid }
        let leases = GuiNetworkLeases(webSocketAlias: alias)
        let id = UUID()
        guiResources[id] = { leases.revoke() }
        do {
            let lease = try await acquireGuiNetwork(expectedHost: expectedHost, remote: input, previewLeases: leases)
            guard let port = lease.port, guiResources[id] != nil else { throw CancellationError() }
            let adapted = ResourceWebPreviewNetworkLease(port: port) { [weak self] in
                leases.revoke()
                self?.guiResources.removeValue(forKey: id)
            }
            lease.onPortChanged = { [weak adapted] port in adapted?.update(port) }
            return adapted
        } catch {
            guiResources.removeValue(forKey: id)?()
            throw error
        }
    }

    private func acquireGuiNetwork(expectedHost: RuntimeHostScope, remote input: [String: Any]?, previewLeases: GuiNetworkLeases?) async throws -> GuiNetworkLease {
        let admission = try admit(expectedHost, required: true)
        let connection = admission.connection
        let target = try input.map(RemoteTarget.init)
        let dedicatedPreview = previewLeases != nil
        let leases: GuiNetworkLeases
        let path: String
        let remoteScope: [String: String]?
        if let target {
            guard let generation = target.scopeGeneration, !connection.token.isEmpty else { throw GuiPluginPreviewFailure.invalid }
            if try await confirmRemoteTarget(target, connection: connection, scope: admission.generation, expectedHost: expectedHost) != nil {
                throw GuiPluginPreviewFailure.stale
            }
            try checkHost(connection, generation: admission.generation, expected: expectedHost)
            if let previewLeases { leases = previewLeases }
            else {
                if remoteGuiNetworkTarget != target { remoteGuiNetworkLeases.revoke(); remoteGuiNetworkTarget = target }
                leases = remoteGuiNetworkLeases
            }
            path = try target.route(GuiNetworkWire.path, method: "GET")
            remoteScope = ["x-yuri-target-instance": target.instanceId, "x-yuri-target-scope-generation": generation]
        } else {
            leases = guiNetworkLeases
            path = GuiNetworkWire.path
            remoteScope = nil
        }
        let current = { [weak self] in
            guard let self, target == nil || dedicatedPreview || self.remoteGuiNetworkTarget == target else { return false }
            return (try? self.checkHost(connection, generation: admission.generation, expected: admission.expectedHost)) != nil
        }
        let relayURL = connection.relay.flatMap { URL(string: $0.relayUrl) }
        let direct = target == nil ? Set([connection.relay == nil ? connection.url : nil, relayURL].compactMap { $0 }.compactMap(GuiNetworkWire.Target.init)) : []
        return try await leases.acquire(direct: direct, current: current, open: { @MainActor [weak self] in
            try Task.checkCancellation()
            guard let self, current() else { throw CancellationError() }
            if let relay = connection.relay {
                let tunnel = try RelayTunnel(relayUrl: relay.relayUrl, serverId: relay.serverId, hostEncPubJwk: relay.hostEncPubJwk)
                do {
                    var mint = try self.makeRequest(path, connection: connection, method: "POST")
                    mint.url = URL(string: "/auth/url-token", relativeTo: connection.url)?.absoluteURL
                    let buffer = ResourceBytesBuffer(limit: TerminalTransportWire.responseLimit)
                    let response = try await tunnel.stream(path: "/auth/url-token", method: "POST", headers: mint.allHTTPHeaderFields ?? [:], timeout: 10,
                        onData: { try await buffer.receive($0) })
                    let token = try TerminalTransportWire.token(TerminalHTTPResponse(status: response.status, headers: response.headers, data: await buffer.value()), credential: connection.token)
                    try Task.checkCancellation()
                    guard current() else { throw CancellationError() }
                    let socket = try await tunnel.openWebSocket(path: path, urlToken: token, timeout: 10, remoteScope: remoteScope)
                    try Task.checkCancellation()
                    guard current() else { throw CancellationError() }
                    return GuiNetworkWire.Socket(receive: {
                        switch try await socket.receive() {
                        case .text(let value): return .text(value)
                        case .binary(let value): return .binary(value)
                        case .closed: throw URLError(.networkConnectionLost)
                        }
                    }, send: { frame in
                        switch frame {
                        case .text(let value): try await socket.send(value)
                        case .binary(let value): try await socket.sendBinary(value)
                        }
                    }, close: { Task { await tunnel.close() } })
                } catch {
                    await tunnel.close()
                    throw error
                }
            }
            var request = try self.makeRequest(path, connection: connection)
            for (name, value) in remoteScope ?? [:] { request.setValue(value, forHTTPHeaderField: name) }
            guard let url = request.url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw URLError(.badURL) }
            parts.scheme = connection.url.scheme == "https" ? "wss" : "ws"
            request.url = parts.url
            request.timeoutInterval = 20
            request.setValue(connection.url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")), forHTTPHeaderField: "Origin")
            return GuiNetworkWire.directSocket(request)
        })
    }
    private func openGuiPlugin(_ input: GuiPluginPreviewRequest, admission: HostAdmission, target: RemoteTarget?, directory: String?) async throws -> GuiPluginPreviewByteStream {
        let check = { [self] in try checkHost(admission.connection, generation: admission.generation, expected: admission.expectedHost) }
        try check()
        // Match the native GUI surface's existing eight-request/reader budget;
        // independent paired lanes must not turn into unbounded connections.
        guard guiResources.count < 8 else { throw GuiPluginPreviewFailure.busy }
        var routePath = input.route
        if target != nil, var route = URLComponents(string: input.route), route.path.hasPrefix("/api/fs/"), let directory {
            route.queryItems = (route.queryItems ?? []).filter { $0.name != "directory" } + [URLQueryItem(name: "directory", value: directory)]
            route.percentEncodedQuery = route.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            guard let scoped = route.string else { throw GuiPluginPreviewFailure.invalid }
            routePath = scoped
        }
        var request = try target.map { try remoteWire($0, path: routePath, method: input.method, connection: admission.connection) }
            ?? makeRequest(routePath, connection: admission.connection, method: input.method)
        request.httpBody = input.body
        for (name, value) in input.headers { request.setValue(value, forHTTPHeaderField: name) }
        if target != nil { request.setValue(directory, forHTTPHeaderField: "x-opencode-directory") }
        @Sendable func checkTarget(_ headers: [String: String]) throws {
            if let expected = target?.scopeGeneration, headers.first(where: { $0.key.lowercased() == "x-yuri-target-scope-generation" })?.value != expected { throw GuiPluginPreviewFailure.stale }
        }
        let id = UUID()
        var stopped = false, reading = false, sourceCancelled = false
        let head: GuiPluginRuntimeHead
        let read: (Int) async throws -> Data?
        let cancel: () -> Void
        if let relay = admission.connection.relay {
            // GUI pull can intentionally stall onData. Give each reader its own
            // native-managed, identically paired lane so it never holds the
            // shared realtime tunnel's only receive loop (including pong).
            // A lane is owned by exactly one reader; whichever of clean end or cancel runs first releases it.
            @MainActor final class GuiLane { var tunnel: RelayTunnel?; init(_ tunnel: RelayTunnel) { self.tunnel = tunnel } }
            let tunnel = try takeGuiLane(relay, generation: admission.generation), lane = GuiLane(tunnel)
            let laneScope = relay.scope, laneGeneration = admission.generation
            let body = GuiPluginRelayBody()
            let path = route(request), headers = request.allHTTPHeaderFields ?? [:]
            let method = input.method, payload = input.body
            let producer = Task { [weak self] in
                do {
                    try check()
                    _ = try await tunnel.stream(path: path, method: method, headers: headers, body: payload, timeout: 300,
                        onResponse: { status, headers in try checkTarget(headers); try await body.response(status, headers) },
                        onData: { data in try await body.receive(data) })
                    // StreamEnd arrived, so the lane carries no in-flight work; park it before
                    // finishing the body, whose final read triggers the reader's cancel.
                    if let owned = lane.tunnel {
                        lane.tunnel = nil
                        if let self { self.parkGuiLane(owned, scope: laneScope, generation: laneGeneration) } else { await owned.close() }
                    }
                    await body.finish()
                } catch {
                    if Task.isCancelled { await body.cancel() }
                    else { await body.finish(error) }
                }
                if let owned = lane.tunnel { lane.tunnel = nil; await owned.close() }
            }
            cancel = {
                guard !sourceCancelled else { return }; sourceCancelled = true
                producer.cancel()
                let owned = lane.tunnel; lane.tunnel = nil
                Task { await body.cancel(); await owned?.close() }
            }
            guiResources[id] = { stopped = true; cancel() }
            do {
                head = try await withTaskCancellationHandler(operation: { try await body.waitHead() }, onCancel: { producer.cancel(); Task { await body.cancel() } })
            } catch { guiResources.removeValue(forKey: id)?(); throw error }
            read = { limit in
                try await withTaskCancellationHandler(operation: { try await body.read(limit) }, onCancel: { producer.cancel(); Task { await body.cancel() } })
            }
        } else {
            let opening = Task { try check(); return try await session.bytes(for: request) }
            guiResources[id] = { stopped = true; opening.cancel() }
            do {
                let (bytes, response) = try await withTaskCancellationHandler(operation: { try await opening.value }, onCancel: { opening.cancel() })
                let body = GuiPluginDirectBody(bytes.makeAsyncIterator())
                cancel = {
                    guard !sourceCancelled else { return }; sourceCancelled = true
                    bytes.task.cancel(); Task { await body.cancel() }
                }
                guiResources[id] = { stopped = true; cancel() }
                guard let response = response as? HTTPURLResponse else { cancel(); throw GuiPluginPreviewFailure.response }
                var headers: [String: String] = [:]
                for (key, value) in response.allHeaderFields { if let key = key as? String { headers[key] = String(describing: value) } }
                do { try checkTarget(headers); head = try GuiPluginRuntimeHead(status: response.statusCode, headers: headers) } catch { cancel(); throw error }
                read = { limit in
                    try await withTaskCancellationHandler(operation: { try await body.read(limit) }, onCancel: { bytes.task.cancel(); Task { await body.cancel() } })
                }
            } catch { guiResources.removeValue(forKey: id)?(); throw error }
        }
        let close = { [weak self] in stopped = true; self?.guiResources.removeValue(forKey: id); cancel() }
        do { try check() } catch { close(); throw error }
        return GuiPluginPreviewByteStream(status: head.status, mime: head.mime, read: { limit in
            do {
                guard !stopped, !reading else { throw CancellationError() }
                reading = true; defer { reading = false }
                try check()
                let bytes = try await read(limit)
                try check()
                guard !stopped else { throw CancellationError() }
                if bytes == nil { close() }
                return bytes
            } catch { close(); throw error }
        }, cancel: close, headers: head.headers)
    }

    func remoteResourceWebPreviewTransport(expectedHost: RuntimeHostScope, input: [String: Any]) async throws -> ResourceWebPreviewTransport {
        let admission = try admit(expectedHost, required: true), connection = admission.connection
        let target = try RemoteTarget(input)
        guard target.scopeGeneration != nil else { throw RuntimeHostScopeFailure.invalid }
        if try await confirmRemoteTarget(target, connection: connection, scope: admission.generation, expectedHost: expectedHost) != nil {
            throw RuntimeHostScopeFailure.invalid
        }
        return try resourceWebPreviewTransport(expectedHost: expectedHost, target: target)
    }
    func resourceWebPreviewTransport(expectedHost: RuntimeHostScope? = nil) throws -> ResourceWebPreviewTransport {
        try resourceWebPreviewTransport(expectedHost: expectedHost, target: nil)
    }
    private func resourceWebPreviewTransport(expectedHost: RuntimeHostScope?, target: RemoteTarget?) throws -> ResourceWebPreviewTransport {
        let admission = try admit(expectedHost, required: expectedHost != nil)
        let connection = admission.connection, scope = admission.generation
        guard !connection.token.isEmpty else { throw ResourceWebPreviewFailure.unavailable }
        let resource = try resourceTransport(expectedHost: expectedHost)
        let current = { [weak self] in
            guard let self else { return false }
            return (try? self.checkHost(connection, generation: scope, expected: admission.expectedHost)) != nil
        }
        return ResourceWebPreviewTransport.authorized(readFile: { path, limit in
            guard target == nil else { throw ResourceWebPreviewFailure.invalid }
            let response = try await resource.read(path, limit)
            return ResourceWebPreviewResponse(status: response.status, mime: response.mime, data: response.data)
        }, isCurrent: current, send: { [weak self] path, method, body, headers, limit in
            guard let self, current() else { throw CancellationError() }
            guard limit > 0, limit <= ResourceWebPreviewScope.responseLimit,
                  (method == "POST" && path == "/api/preview/targets") || (method == "GET" && path.hasPrefix("/api/preview/proxy/")),
                  headers["X-Yuri-Native-Preview"] == "1", Set(headers.keys).isSubset(of: ["X-Yuri-Native-Preview", "X-Yuri-Preview-Token"]) else { throw ResourceWebPreviewFailure.invalid }
            var request = try target.map { try self.remoteWire($0, path: path, method: method, connection: connection) }
                ?? self.makeRequest(path, connection: connection, method: method)
            request.httpBody = body; request.timeoutInterval = 60
            request.setValue(method == "POST" ? "application/json" : "*/*", forHTTPHeaderField: "Accept")
            if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
            for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
            let ticket = UUID()
            var policy: String?
            let task = Task { () throws -> (status: Int, mime: String, data: Data) in
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                let result: (status: Int, mime: String, data: Data)
                if let relay = connection.relay {
                    let buffer = ResourceBytesBuffer(limit: limit)
                    let response = try await self.tunnel(for: relay).stream(path: self.route(request), method: method, headers: request.allHTTPHeaderFields ?? [:], body: body, timeout: 60,
                        onResponse: { status, headers in
                            guard (200..<300).contains(status) else { throw ResourceWebPreviewFailure.response }
                            if let expected = target?.scopeGeneration, headers.first(where: { $0.key.lowercased() == "x-yuri-target-scope-generation" })?.value != expected { throw ResourceWebPreviewFailure.stale }
                            if let raw = headers.first(where: { $0.key.lowercased() == "content-length" })?.value, let length = Int(raw), length > limit { throw ResourceWebPreviewFailure.limit }
                        }, onData: { try await buffer.receive($0) })
                    policy = response.headers.first(where: { $0.key.lowercased() == "content-security-policy" })?.value
                    result = (response.status, response.headers.first(where: { $0.key.lowercased() == "content-type" })?.value ?? "application/octet-stream", await buffer.value())
                } else {
                    let (response, data) = try await Self.boundedBytes(request, session: self.session, limit: limit)
                    if let expected = target?.scopeGeneration, response.value(forHTTPHeaderField: "X-Yuri-Target-Scope-Generation") != expected { throw ResourceWebPreviewFailure.stale }
                    policy = response.value(forHTTPHeaderField: "Content-Security-Policy")
                    result = (response.statusCode, response.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream", data)
                }
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                guard (200..<300).contains(result.status) else { throw ResourceWebPreviewFailure.response }
                return result
            }
            self.resourceTasks[ticket] = task
            defer { self.resourceTasks.removeValue(forKey: ticket) }
            do {
                let result = try await withTaskCancellationHandler(operation: { try await task.value }, onCancel: { task.cancel() })
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                return ResourceWebPreviewResponse(status: result.status, mime: result.mime, data: result.data, contentSecurityPolicy: policy)
            } catch is CancellationError { throw CancellationError() }
            catch let failure as ResourceWebPreviewFailure { throw failure }
            catch { throw ResourceWebPreviewFailure.response }
        })
    }
    func iosPushTransport(expectedHost: RuntimeHostScope? = nil) throws -> NativeIOSPushTransport {
        let admission = try admit(expectedHost, required: expectedHost != nil)
        let connection = admission.connection
        guard let authorizationID = connection.authorizationID else { throw CancellationError() }
        return NativeIOSPushTransport(hostID: connection.id, authorizationID: authorizationID, current: { [weak self] in
            guard let self else { return false }
            return (try? self.checkHost(connection, generation: admission.generation, expected: admission.expectedHost)) != nil
        }, request: { [weak self] method, path, body in
            guard let self else { throw CancellationError() }
            let wire = try self.makeRequest(path, connection: connection, method: method, body: body)
            let (status, value) = try await self.scopedJSON(wire, connection: connection, scope: admission.generation, expectedHost: admission.expectedHost)
            return (status, value as? [String: Any] ?? [:])
        })
    }

    func resourceTransport(expectedHost: RuntimeHostScope? = nil, speechRemote: Any? = nil) throws -> ResourceTransport {
        let speechTarget = try speechRemote.map(RemoteTarget.init)
        let admission = try admit(expectedHost, required: expectedHost != nil)
        let connection = admission.connection, scope = admission.generation, mediaScope = mediaSessionGeneration
        let current = { [weak self] in
            guard let self else { return false }
            return (try? self.checkHost(connection, generation: scope, expected: admission.expectedHost)) != nil
        }
        let mediaCurrent = { [weak self] in
            guard let self, self.mediaSessionGeneration == mediaScope, let selected = self.store.selected else { return false }
            return selected.id == connection.id && selected.url == connection.url && selected.token == connection.token && selected.relay == connection.relay && selected.authorizationID == connection.authorizationID
        }
        var transport = ResourceTransport(read: { [weak self] path, limit in
            guard let self, current() else { throw CancellationError() }
            guard let parts = URLComponents(string: path) else { throw NativeFailure.message("无效的文件读取请求") }
            let icon = parts.path.range(of: #"\A/api/projects/[^/]+/icon\z"#, options: .regularExpression) != nil &&
                parts.percentEncodedQuery?.range(of: #"\Av=[1-9][0-9]{0,15}\z"#, options: .regularExpression) != nil
            guard limit > 0, limit <= 25 * 1024 * 1024,
                  !icon || limit <= 5 * 1024 * 1024,
                  icon || parts.path == "/api/fs/stat" || parts.path == "/api/fs/raw" || parts.path.hasPrefix("/api/fs/serve/") ||
                  parts.query == nil && parts.percentEncodedPath.range(of: "^/api/yuri/assistants/[^/]+/contact/attachments/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", options: .regularExpression) != nil else { throw NativeFailure.message("无效的文件读取请求") }
            var request = try self.makeRequest(path, connection: connection)
            request.setValue(icon ? "image/*" : "*/*", forHTTPHeaderField: "Accept")
            let ticket = UUID()
            let task = Task { () throws -> (status: Int, mime: String, data: Data) in
            try Task.checkCancellation(); guard current() else { throw CancellationError() }
            let result: (status: Int, mime: String, data: Data)
            if let relay = connection.relay {
                let buffer = ResourceBytesBuffer(limit: limit)
                let response = try await self.tunnel(for: relay).stream(path: self.route(request), headers: request.allHTTPHeaderFields ?? [:], timeout: 60,
                    onResponse: { _, headers in
                        if let raw = headers.first(where: { $0.key.lowercased() == "content-length" })?.value,
                           let length = Int(raw), length > limit { throw NativeFailure.message("文件超过原生预览大小限制") }
                    }, onData: { data in try await buffer.receive(data) })
                result = (response.status, response.headers.first(where: { $0.key.lowercased() == "content-type" })?.value ?? "application/octet-stream", await buffer.value())
            } else {
                result = try await Self.resourceBytes(request, session: self.session, limit: limit)
            }
            try Task.checkCancellation()
            guard current() else { throw CancellationError() }
            return result
            }
            self.resourceTasks[ticket] = task
            defer { self.resourceTasks.removeValue(forKey: ticket) }
            let result = try await withTaskCancellationHandler(operation: { try await task.value }, onCancel: { task.cancel() })
            try Task.checkCancellation(); guard current() else { throw CancellationError() }; return result
        }, isCurrent: current, connectionID: connection.id, authorizationID: connection.authorizationID)
        transport.speech = { [weak self] path, text in
            guard let self, current() else { throw CancellationError() }
            if path == "/api/voice/settings", text == nil {
                let response = try await self.readVoiceSettings(connection, target: speechTarget)
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                return response
            }
            guard ["/api/tts/speak", "/api/tts/say/speak", "/api/dictation/tts/speak"].contains(path), let text, !text.isEmpty,
                  (path == "/api/tts/speak" ? text.utf16.count <= 10_000 : text.utf8.count <= 4096) else { throw NativeFailure.message("无效的朗读请求") }
            let limit = 16 * 1024 * 1024
            var request = try self.voiceRequest(speechTarget, path, connection: connection, method: "POST", body: ["text": text])
            request.setValue("audio/*", forHTTPHeaderField: "Accept")
            let ticket = UUID()
            let task = Task { () throws -> SpeechResourceResponse in
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                let result: SpeechResourceResponse
                if let relay = connection.relay {
                    let buffer = ResourceBytesBuffer(limit: limit)
                    let response = try await self.tunnel(for: relay).stream(path: self.route(request), method: "POST", headers: request.allHTTPHeaderFields ?? [:], body: request.httpBody, timeout: 60,
                        onResponse: { _, headers in
                            if let raw = headers.first(where: { $0.key.lowercased() == "content-length" })?.value, let count = Int(raw), count > limit { throw NativeFailure.message("朗读响应超过限制") }
                        }, onData: { try await buffer.receive($0) })
                    func header(_ key: String) -> String? { response.headers.first(where: { $0.key.lowercased() == key })?.value }
                    result = SpeechResourceResponse(status: response.status, mime: header("content-type") ?? "", data: await buffer.value(), pitch: header("x-speech-pitch"), volume: header("x-speech-volume"))
                } else {
                    let (response, data) = try await Self.boundedBytes(request, session: self.session, limit: limit)
                    result = SpeechResourceResponse(status: response.statusCode, mime: response.value(forHTTPHeaderField: "Content-Type") ?? "", data: data, pitch: response.value(forHTTPHeaderField: "X-Speech-Pitch"), volume: response.value(forHTTPHeaderField: "X-Speech-Volume"))
                }
                try Task.checkCancellation()
                guard current() else { throw CancellationError() }
                return result
            }
            self.speechTasks[ticket] = task
            defer { self.speechTasks.removeValue(forKey: ticket) }
            let result = try await withTaskCancellationHandler(operation: { try await task.value }, onCancel: { task.cancel() })
            try Task.checkCancellation(); guard current() else { throw CancellationError() }; return result
        }
        transport.synthesizeVolcengine = { [weak self] text in
            guard let self, current() else { throw CancellationError() }
            guard let body = try await self.speechTicket(kind: "tts", target: speechTarget, connection: connection, current: current) else { return nil }
            let ticket = try VolcengineTTSTicket(body)
            let socket = try await self.openVolcengineSocket(ticket.speech.url, current: current)
            let result = try await VolcengineTTS.synthesize(text, ticket: ticket, socket: socket, current: current)
            return SpeechResourceResponse(status: 200, mime: "audio/wav", data: result.wav, pitch: String(ticket.pitch), volume: String(ticket.volume), subtitles: result.subtitles)
        }
        transport.streamVolcengine = { [weak self] text in
            guard let self, current() else { throw CancellationError() }
            guard let body = try await self.speechTicket(kind: "tts", target: speechTarget, connection: connection, current: current) else { return nil }
            let ticket = try VolcengineTTSTicket(body)
            let socket = try await self.openVolcengineSocket(ticket.speech.url, current: current)
            return SpeechStreamSession(pitch: ticket.pitch, volume: ticket.volume, run: { onAudio, onSubtitle in
                try await VolcengineTTS.stream(text, ticket: ticket, socket: socket, current: current, onAudio: onAudio, onSubtitle: onSubtitle)
            })
        }
        transport.isMediaCurrent = mediaCurrent
        transport.fetchTtsTicket = { [weak self] in
            guard let self, mediaCurrent() else { throw CancellationError() }
            return try await self.mediaSpeechTicket(target: speechTarget, connection: connection, current: mediaCurrent)
        }
        transport.openTtsSocket = { [weak self] url in
            guard let self, mediaCurrent() else { throw CancellationError() }
            return try await self.openMediaVolcengineSocket(url, current: mediaCurrent)
        }
        return transport
    }
    func resourceMediaTransport(expectedHost: RuntimeHostScope, remote input: [String: Any]? = nil, directory: String? = nil) throws -> @MainActor (String, Int64, Int64) async throws
        -> (status: Int, mime: String, range: String?, etag: String?, data: Data) {
        let admission = try admit(expectedHost, required: true)
        let connection = admission.connection
        let target = try input.map(RemoteTarget.init)
        return { [weak self] path, start, end in
            guard let self, start >= 0, end >= start, end - start < 1024 * 1024 else { throw RuntimeHostScopeFailure.invalid }
            try self.checkHost(connection, generation: admission.generation, expected: admission.expectedHost)
            try Task.checkCancellation()
            var route = URLComponents()
            route.path = "/api/fs/raw"; route.queryItems = [URLQueryItem(name: "path", value: path)]
            if let directory { route.queryItems?.append(URLQueryItem(name: "directory", value: directory)) }
            // Express decodes a literal plus in a query as space.
            route.percentEncodedQuery = route.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            var request = try target.map { try self.remoteWire($0, path: route.string!, method: "GET", connection: connection) }
                ?? self.makeRequest(route.string!, connection: connection)
            request.setValue("*/*", forHTTPHeaderField: "Accept")
            request.setValue("bytes=\(start)-\(end)", forHTTPHeaderField: "Range")
            let (status, headers, data) = try await self.resourceMediaBytes(request, connection: connection, limit: Int(end - start + 1),
                status: 206, scope: target?.scopeGeneration)
            try Task.checkCancellation()
            try self.checkHost(connection, generation: admission.generation, expected: admission.expectedHost)
            return (status, headers["content-type"] ?? "application/octet-stream", headers["content-range"], headers["etag"], data)
        }
    }

    private func resourceMediaBytes(_ wire: URLRequest, connection: SavedConnection, limit: Int, status expectedStatus: Int, scope: String?) async throws
        -> (Int, [String: String], Data) {
        var request = wire
        request.timeoutInterval = 30
        @Sendable func check(_ status: Int, _ headers: [String: String]) throws {
            if let scope, headers["x-yuri-target-scope-generation"] != scope { throw RuntimeHostScopeFailure.stale }
            guard status == expectedStatus else { throw RuntimeHostScopeFailure.invalid }
        }
        @Sendable func lowered(_ headers: [String: String]) -> [String: String] {
            Dictionary(headers.map { ($0.key.lowercased(), $0.value) }, uniquingKeysWith: { first, _ in first })
        }
        if let relay = connection.relay {
            let buffer = ResourceBytesBuffer(limit: limit)
            let response = try await tunnel(for: relay).stream(path: route(request), headers: request.allHTTPHeaderFields ?? [:], timeout: 30,
                onResponse: { status, headers in try check(status, lowered(headers)) },
                onData: { try await buffer.receive($0) })
            return (response.status, lowered(response.headers), await buffer.value())
        }
        let (response, data) = try await Self.boundedBytes(request, session: session, limit: limit)
        let headers = lowered(response.allHeaderFields.reduce(into: [String: String]()) { result, field in
            if let key = field.key as? String { result[key] = String(describing: field.value) }
        })
        try check(response.statusCode, headers)
        return (response.statusCode, headers, data)
    }

    func remoteResourceMediaTransport(expectedHost: RuntimeHostScope, input: [String: Any], directory: String) async throws
        -> (ResourceTransport, @MainActor (String, Int64, Int64) async throws -> (status: Int, mime: String, range: String?, etag: String?, data: Data)) {
        let admission = try admit(expectedHost, required: true), connection = admission.connection
        let target = try RemoteTarget(input)
        guard let scope = target.scopeGeneration else { throw RuntimeHostScopeFailure.invalid }
        if try await confirmRemoteTarget(target, connection: connection, scope: admission.generation, expectedHost: expectedHost) != nil {
            throw RuntimeHostScopeFailure.invalid
        }
        let transport = ResourceTransport(read: { [weak self] path, limit in
            guard let self, var stat = URLComponents(string: path), ["/api/fs/stat", "/api/fs/raw"].contains(stat.path),
                  stat.queryItems?.count == 1, stat.queryItems?.first?.name == "path",
                  limit > 0, limit <= (stat.path == "/api/fs/stat" ? 64 * 1024 : ResourceTransport.binaryLimit) else { throw RuntimeHostScopeFailure.invalid }
            let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~")
            stat.percentEncodedQuery = [stat.percentEncodedQuery ?? "", "directory=" + directory.addingPercentEncoding(withAllowedCharacters: allowed)!].joined(separator: "&")
            let wire = try self.remoteWire(target, path: stat.string!, method: "GET", connection: connection)
            try self.checkHost(connection, generation: admission.generation, expected: expectedHost)
            let (status, headers, data) = try await self.resourceMediaBytes(wire, connection: connection, limit: limit, status: 200, scope: scope)
            try self.checkHost(connection, generation: admission.generation, expected: expectedHost)
            return (status, headers["content-type"] ?? "", data)
        }, isCurrent: { [weak self] in
            guard let self else { return false }
            return (try? self.checkHost(connection, generation: admission.generation, expected: expectedHost)) != nil
        }, connectionID: connection.id, authorizationID: connection.authorizationID)
        return (transport, try resourceMediaTransport(expectedHost: expectedHost, remote: input, directory: directory))
    }
    func readRemoteProjectIcon(expectedHost: RuntimeHostScope, input: [String: Any], path: String, limit: Int) async throws -> (Int, String, Data) {
        let admission = try admit(expectedHost, required: true), connection = admission.connection
        let target = try RemoteTarget(input)
        guard let scope = target.scopeGeneration else { throw RuntimeHostScopeFailure.invalid }
        if try await confirmRemoteTarget(target, connection: connection, scope: admission.generation, expectedHost: expectedHost) != nil {
            throw RuntimeHostScopeFailure.invalid
        }
        var wire = try remoteWire(target, path: path, method: "GET", connection: connection)
        wire.setValue("image/*", forHTTPHeaderField: "Accept")
        let reply = try await resourceMediaBytes(wire, connection: connection, limit: limit, status: 200, scope: scope)
        try checkHost(connection, generation: admission.generation, expected: expectedHost)
        return (reply.0, reply.1["content-type"] ?? "", reply.2)
    }
    nonisolated private static func resourceBytes(_ request: URLRequest, session: URLSession, limit: Int) async throws -> (status: Int, mime: String, data: Data) {
        let (response, data) = try await boundedBytes(request, session: session, limit: limit)
        return (response.statusCode, response.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream", data)
    }
    nonisolated private static func boundedBytes(_ request: URLRequest, session: URLSession, limit: Int) async throws -> (HTTPURLResponse, Data) {
        let (bytes, response) = try await session.bytes(for: request)
        defer { bytes.task.cancel() }
        guard let response = response as? HTTPURLResponse else { throw NativeFailure.message("无效的 Host 响应") }
        guard response.expectedContentLength <= limit else { throw NativeFailure.message("文件超过原生预览大小限制") }
        var data = Data()
        for try await byte in bytes {
            if data.count & 65535 == 0 { try Task.checkCancellation() }
            guard data.count < limit else { throw NativeFailure.message("文件超过原生预览大小限制") }
            data.append(byte)
        }
        return (response, data)
    }
    func contactAttachmentOperation(expectedHost: RuntimeHostScope, assistantID: String, expectedGeneration: Int, requestID: String, context: AttachmentDraftContext, journal: AttachmentReceiptJournal) async throws -> NativeAttachmentOperation {
        let admission = try admit(expectedHost, required: true)
        let connection = admission.connection
        guard let authorizationID = connection.authorizationID, let transportID = connection.transportID, let connectionVersion = connection.editorVersion else { throw AttachmentUploadFailure.authorizationUnavailable }
        let policy = try AttachmentUploadPolicy(assistantID: assistantID)
        let current = { [weak self] in
            guard let self else { return false }
            return (try? self.checkHost(connection, generation: admission.generation, expected: admission.expectedHost)) != nil
                && (try? self.store.attachmentConnection(connectionID: connection.id, transportID: transportID, authorizationID: authorizationID, version: connectionVersion)) != nil
        }
        let send: AttachmentUploadPolicy.Send = { [weak self] upload in
            guard let self else { throw CancellationError() }
            try self.checkHost(connection, generation: admission.generation, expected: admission.expectedHost)
            _ = try self.store.attachmentConnection(connectionID: connection.id, transportID: transportID, authorizationID: authorizationID, version: connectionVersion)
            var request = try self.makeRequest(upload.path, connection: connection, method: upload.method)
            if !upload.data.isEmpty { request.httpBody = upload.data }
            request.timeoutInterval = 120
            for (key, value) in upload.headers { request.setValue(value, forHTTPHeaderField: key) }
            let result = try await self.scopedJSON(request, connection: connection, scope: admission.generation, expectedHost: admission.expectedHost)
            _ = try self.store.attachmentConnection(connectionID: connection.id, transportID: transportID, authorizationID: authorizationID, version: connectionVersion)
            return result
        }
        try await policy.prepare(expectedGeneration: expectedGeneration, current: current, send: send)
        let record = try AttachmentReceiptRecord(["requestID": requestID, "uploadID": policy.uploadID, "assistantID": assistantID, "generation": expectedGeneration,
            "connectionID": connection.id, "transportID": transportID, "authorizationID": authorizationID, "connectionVersion": connectionVersion, "draftID": context.identity, "draftRevision": context.revision,
            "pageOperation": context.pageOperation, "phase": "prepared", "descriptor": NSNull()])
        try journal.insert(record)
        policy.persist = { try journal.update(requestID: requestID, uploadID: policy.uploadID, phase: $0, descriptor: $1) }
        // This closure is native-only and can issue only this policy's exact
        // retirement. It keeps the original authenticated transport, never a new lease.
        let cleanup: AttachmentUploadPolicy.Send = { [weak self] upload in
            guard let self, upload.method == "DELETE" else { throw CancellationError() }
            _ = try self.store.attachmentConnection(connectionID: record.connectionID, transportID: record.transportID, authorizationID: record.authorizationID, version: record.connectionVersion)
            var request = try self.makeRequest(upload.path, connection: connection, method: "DELETE")
            request.httpBody = upload.data
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            return try await self.json(request, connection: connection)
        }
        return NativeAttachmentOperation(upload: { data, name, mime in
            do { return try await policy.upload(data, name: name, mime: mime, current: current, send: send) }
            catch { if !policy.attempted { throw AttachmentUploadFailure.notDispatched }; throw error }
        }, reconcile: { try await policy.reconcile(current: current, send: send) }, retire: {
            if !policy.retired { try await policy.retire(send: cleanup) }
            try journal.remove(requestID: requestID, uploadID: policy.uploadID)
        }, acknowledge: {
            // The original adopter already completed its CAS and durable write.
            // Releasing that exact local receipt after page/lease retirement is
            // not a new admission or a transport request.
            try policy.acknowledge($0, current: {
                (try? self.store.attachmentConnection(connectionID: record.connectionID, transportID: record.transportID, authorizationID: record.authorizationID, version: record.connectionVersion)) != nil
            })
            try journal.remove(requestID: requestID, uploadID: policy.uploadID)
        }, dispatched: { policy.attempted })
    }
    /// Cold restoration never captures a PUT capability. Original credential
    /// identity must resolve in Keychain for every GET/DELETE, including retry.
    func validateAttachmentHost(_ expectedHost: RuntimeHostScope) throws { _ = try admit(expectedHost, required: true) }
    func restoreAttachmentOperation(_ record: AttachmentReceiptRecord, expectedHost: RuntimeHostScope? = nil, journal: AttachmentReceiptJournal) throws -> NativeAttachmentOperation {
        let admission = try expectedHost.map { try admit($0, required: true) }
        if let admission, admission.connection.id != record.connectionID { throw AttachmentUploadFailure.authorizationUnavailable }
        _ = try store.attachmentConnection(connectionID: record.connectionID, transportID: record.transportID, authorizationID: record.authorizationID, version: record.connectionVersion)
        let policy = try AttachmentUploadPolicy(restoringAssistant: record.assistantID, uploadID: record.uploadID, generation: record.generation, descriptor: record.descriptor, phase: record.phase)
        policy.persist = { try journal.update(requestID: record.requestID, uploadID: record.uploadID, phase: $0, descriptor: $1) }
        let current = { [weak self] in
            guard let self, let admission else { return false }
            return (try? self.checkHost(admission.connection, generation: admission.generation, expected: admission.expectedHost)) != nil
        }
        let send: AttachmentUploadPolicy.Send = { [weak self] request in
            guard let self, request.method == "GET" || request.method == "DELETE" else { throw AttachmentUploadFailure.invalid }
            let connection = try self.store.attachmentConnection(connectionID: record.connectionID, transportID: record.transportID, authorizationID: record.authorizationID, version: record.connectionVersion)
            var wire = try self.makeRequest(request.path, connection: connection, method: request.method)
            if !request.data.isEmpty { wire.httpBody = request.data }
            for (key, value) in request.headers { wire.setValue(value, forHTTPHeaderField: key) }
            let result = try await self.json(wire, connection: connection)
            _ = try self.store.attachmentConnection(connectionID: record.connectionID, transportID: record.transportID, authorizationID: record.authorizationID, version: record.connectionVersion)
            return result
        }
        return NativeAttachmentOperation(upload: { _, _, _ in throw AttachmentUploadFailure.invalid }, reconcile: {
            try await policy.reconcile(current: current, send: send)
        }, retire: {
            if !policy.retired { try await policy.retire(send: send) }
            try journal.remove(requestID: record.requestID, uploadID: record.uploadID)
        }, acknowledge: {
            try policy.acknowledge($0, current: {
                (try? self.store.attachmentConnection(connectionID: record.connectionID, transportID: record.transportID, authorizationID: record.authorizationID, version: record.connectionVersion)) != nil
            })
            try journal.remove(requestID: record.requestID, uploadID: record.uploadID)
        })
    }
    func uploadStagedAttachment(_ expectedHost: RuntimeHostScope, _ remoteTarget: Any?, _ data: Data, _ name: String, _ mime: String) async throws -> [String: Any] {
        let admission = try admit(expectedHost, required: true)
        let connection = admission.connection
        let scope = admission.generation
        let target = try remoteTarget.map(RemoteTarget.init)
        guard !data.isEmpty, data.count <= 25 * 1024 * 1024 else { throw NativeFailure.message("附件须为非空文件，且不超过 25 MiB") }
        let digest = await Task.detached(priority: .userInitiated) { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }.value
        try Task.checkCancellation()
        try checkHost(connection, generation: scope, expected: admission.expectedHost)
        let identifier = UUID().uuidString.lowercased()
        let path = "/api/fs/prompt-attachments/\(identifier)?storage=temporary"
        var request: URLRequest
        if let target {
            request = try remoteWire(target, path: path, method: "PUT", connection: connection)
            if try await confirmRemoteTarget(target, connection: connection, scope: scope, expectedHost: admission.expectedHost) != nil {
                throw NativeFailure.message("remote_unavailable")
            }
        } else { request = try makeRequest(path, connection: connection, method: "PUT") }
        request.httpBody = data
        request.timeoutInterval = 120
        request.setValue(mime, forHTTPHeaderField: "Content-Type")
        request.setValue(String(data.count), forHTTPHeaderField: "X-Yuri-Content-Length")
        request.setValue(digest, forHTTPHeaderField: "X-Yuri-Sha256")
        request.setValue(mime, forHTTPHeaderField: "X-Yuri-Mime")
        let componentCharacters = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        request.setValue(name.addingPercentEncoding(withAllowedCharacters: componentCharacters), forHTTPHeaderField: "X-Yuri-Filename")
        let (status, body) = try await scopedJSON(request, connection: connection, scope: scope, expectedHost: admission.expectedHost)
        try Task.checkCancellation()
        try checkHost(connection, generation: scope, expected: admission.expectedHost)
        guard status == 200, let result = body as? [String: Any], result["success"] as? Bool == true,
              let hostPath = result["path"] as? String,
              result["sha256"] as? String == digest, result["size"] as? Int == data.count else { throw NativeFailure.message("附件上传失败 (\(status))，请重新选择文件重试") }
        let localPath: String
        if hostPath.hasPrefix("/") { localPath = hostPath }
        else if hostPath.range(of: "^[A-Za-z]:[/\\\\]", options: .regularExpression) != nil { localPath = "/" + hostPath.replacingOccurrences(of: "\\", with: "/") }
        else { throw NativeFailure.message("Host 返回了无效的附件绝对路径") }
        return ["uri": URL(fileURLWithPath: localPath).absoluteString, "name": name, "mime": mime, "size": data.count]
    }
    private static let deviceDedupeDefaultsKey = "com.yee94.yuri.nsh.deviceDedupeId"
    private static func mobileDedupeKey() -> String {
        let defaults = UserDefaults.standard
        if let existing = defaults.string(forKey: deviceDedupeDefaultsKey)?.trimmingCharacters(in: .whitespacesAndNewlines), !existing.isEmpty {
            return "mobile:\(existing)"
        }
        let generated = UUID().uuidString.lowercased()
        defaults.set(generated, forKey: deviceDedupeDefaultsKey)
        return "mobile:\(generated)"
    }
    private static var clientAppVersion: String {
        let raw = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? "0.1.0" : trimmed
    }
    private static func parseISO8601(_ value: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let parsed = fractional.date(from: value) { return parsed }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: value)
    }
    private func connect(_ input: Any?) async throws -> Any {
        try requireForeground()
        let args = input as? [String: Any] ?? [:]
        let editingID = args["id"] as? String
        let editingVersion = args["version"] as? String
        if let editingID {
            guard let editingVersion, !editingID.isEmpty, !editingVersion.isEmpty else { throw ConnectionEditorFailure.invalid }
            try store.validateReplacement(id: editingID, version: editingVersion, input: args)
        } else if args["id"] != nil || args["version"] != nil { throw ConnectionEditorFailure.invalid }
        connectionAttempt += 1
        let attempt = connectionAttempt
        let scope = generation
        func checkCurrent() throws {
            try Task.checkCancellation()
            guard hostAuthority.isForeground, attempt == connectionAttempt, scope == generation else { throw CancellationError() }
        }
        func send(_ request: URLRequest, connection: SavedConnection, tunnel: RelayTunnel? = nil) async throws -> (Int, Any) {
            try checkCurrent()
            let ticket = UUID()
            let work = Task {
                try checkCurrent()
                return try await self.json(request, connection: connection, candidateTunnel: tunnel)
            }
            runtimeRequests[ticket] = work
            defer { runtimeRequests.removeValue(forKey: ticket) }
            do {
                let result = try await withTaskCancellationHandler(operation: { try await work.value }, onCancel: { work.cancel() })
                try checkCurrent(); return result
            } catch { try checkCurrent(); throw error }
        }
        let pairing = (args["pairingLink"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var url: URL
        var token = args["token"] as? String ?? ""
        var label = (args["label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var relay: RelayConfiguration?
        var pairingTunnel: RelayTunnel?
        defer { if let tunnel = pairingTunnel { Task { await tunnel.close() } } }
        if !pairing.isEmpty {
            guard pairing.count <= 16384, let components = URLComponents(string: pairing), components.scheme == "yuri", components.host == "connect", components.queryItems?.first(where: { $0.name == "v" })?.value == "2", let encoded = components.queryItems?.first(where: { $0.name == "p" })?.value else { throw NativeFailure.message("invalid_pairing") }
            var base64 = encoded.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
            base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
            guard let data = Data(base64Encoded: base64), let payload = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], payload["v"] as? Int == 2, let candidates = payload["candidates"] as? [[String: Any]], !candidates.isEmpty, candidates.count <= 16, let pairingID = payload["pairingId"] as? String, let secret = payload["secret"] as? String, !pairingID.isEmpty, !secret.isEmpty else { throw NativeFailure.message("invalid_pairing") }
            if let expiry = payload["expiresAt"] {
                guard let value = expiry as? String, let date = Self.parseISO8601(value.trimmingCharacters(in: .whitespacesAndNewlines)) else {
                    throw NativeFailure.message("invalid_pairing")
                }
                guard date > Date() else { throw NativeFailure.message("pairing_expired") }
            }
            let ordered = candidates.enumerated().sorted {
                let leftRelay = $0.element["type"] as? String == "relay", rightRelay = $1.element["type"] as? String == "relay"
                if leftRelay != rightRelay { return !leftRelay }
                let left = $0.element["priority"] as? Int ?? 100, right = $1.element["priority"] as? Int ?? 100
                return left == right ? $0.offset < $1.offset : left < right
            }.map(\.element)
            let expectedServer = candidates.first { $0["type"] as? String == "relay" }?["serverId"] as? String
            var directCandidates: [SavedConnection] = []
            var relayCandidates: [(SavedConnection, RelayConfiguration)] = []
            for candidate in ordered {
                if candidate["type"] as? String == "relay" {
                    guard let address = candidate["relayUrl"] as? String, let server = candidate["serverId"] as? String, let key = candidate["hostEncPubJwk"] as? [String: String] else { throw NativeFailure.message("invalid_pairing") }
                    let canonical = try RelayConfiguration.canonicalAddress(address)
                    let configuration = RelayConfiguration(relayUrl: canonical, serverId: server, hostEncPubJwk: key)
                    // This origin is a routing placeholder; Relay never opens an HTTP connection to it.
                    let temporary = SavedConnection(id: "", label: "", url: URL(string: "https://relay.invalid")!, token: "", lastUsedAt: 0, relay: configuration)
                    relayCandidates.append((temporary, configuration))
                } else {
                    guard ["lan", "tunnel"].contains(candidate["type"] as? String ?? ""), let address = candidate["url"] as? String else { continue }
                    let endpoint = try Self.origin(address)
                    directCandidates.append(SavedConnection(id: "", label: "", url: endpoint, token: "", lastUsedAt: 0, relay: nil))
                }
            }
            guard !directCandidates.isEmpty || !relayCandidates.isEmpty else { throw NativeFailure.message("pairing_unreachable") }

            func probeDirectChain() async throws -> (SavedConnection, RelayTunnel?) {
                var lastFailure: Error?
                for temporary in directCandidates {
                    try Task.checkCancellation()
                    try checkCurrent()
                    do {
                        var request = try makeRequest("/health", connection: temporary)
                        request.timeoutInterval = 3
                        let (healthStatus, health) = try await send(request, connection: temporary, tunnel: nil)
                        try checkCurrent()
                        guard healthStatus == 200 else { throw NativeFailure.message("host_unavailable") }
                        if let expectedServer, (health as? [String: Any])?["serverId"] as? String != expectedServer { throw NativeFailure.message("host_mismatch") }
                        return (temporary, nil)
                    } catch {
                        if error is CancellationError { throw error }
                        try checkCurrent()
                        lastFailure = error
                    }
                }
                throw lastFailure ?? NativeFailure.message("pairing_unreachable")
            }

            func probeRelayChain() async throws -> (SavedConnection, RelayTunnel?) {
                var lastFailure: Error?
                for (temporary, configuration) in relayCandidates {
                    try Task.checkCancellation()
                    try checkCurrent()
                    let transport = try RelayTunnel(relayUrl: configuration.relayUrl, serverId: configuration.serverId, hostEncPubJwk: configuration.hostEncPubJwk)
                    do {
                        var request = try makeRequest("/health", connection: temporary)
                        request.timeoutInterval = 15
                        let (healthStatus, health) = try await send(request, connection: temporary, tunnel: transport)
                        try checkCurrent()
                        // Relay Host gate (authorizeRelayRequest) returns 403 for unauthenticated /health
                        // while the E2EE handshake with pinned hostEncPubJwk already proved Host identity.
                        guard healthStatus == 200 || healthStatus == 403 else { throw NativeFailure.message("host_unavailable") }
                        if healthStatus == 200, let expectedServer, (health as? [String: Any])?["serverId"] as? String != expectedServer { throw NativeFailure.message("host_mismatch") }
                        return (temporary, transport)
                    } catch {
                        await transport.close()
                        if error is CancellationError { throw error }
                        try checkCurrent()
                        lastFailure = error
                    }
                }
                throw lastFailure ?? NativeFailure.message("pairing_unreachable")
            }

            let temporary: SavedConnection
            if relayCandidates.isEmpty {
                (temporary, pairingTunnel) = try await probeDirectChain()
            } else if directCandidates.isEmpty {
                (temporary, pairingTunnel) = try await probeRelayChain()
            } else {
                // Race direct and Relay with a 1.2s headstart so reachable LAN wins without
                // dialing Relay, while an unreachable LAN IP falls back promptly.
                var directTask: Task<Void, Never>?
                var headstartTask: Task<Void, Never>?
                var relayTask: Task<Void, Never>?
                var settled = false
                var directDone = false
                var relayDone = false
                var directFailure: Error?
                var relayFailure: Error?
                var waiter: CheckedContinuation<(SavedConnection, RelayTunnel?), Error>?
                func settle(_ result: Result<(SavedConnection, RelayTunnel?), Error>) {
                    if settled {
                        if case .success((_, let unused?)) = result { Task { await unused.close() } }
                        return
                    }
                    settled = true
                    directTask?.cancel()
                    headstartTask?.cancel()
                    relayTask?.cancel()
                    let continuation = waiter
                    waiter = nil
                    continuation?.resume(with: result)
                }
                func maybeFail() {
                    guard !settled, directDone, relayDone else { return }
                    if directFailure is CancellationError || relayFailure is CancellationError {
                        settle(.failure(CancellationError()))
                    } else {
                        settle(.failure(relayFailure ?? directFailure ?? NativeFailure.message("pairing_unreachable")))
                    }
                }
                (temporary, pairingTunnel) = try await withTaskCancellationHandler(operation: {
                    try await withCheckedThrowingContinuation { continuation in
                        waiter = continuation
                        headstartTask = Task { @MainActor in
                            try? await Task.sleep(nanoseconds: 1_200_000_000)
                        }
                        directTask = Task { @MainActor in
                            do {
                                let winner = try await probeDirectChain()
                                settle(.success(winner))
                            } catch {
                                directFailure = error
                                directDone = true
                                headstartTask?.cancel()
                                maybeFail()
                            }
                        }
                        relayTask = Task { @MainActor in
                            if !directDone { await headstartTask?.value }
                            guard !settled, !Task.isCancelled else {
                                relayDone = true
                                maybeFail()
                                return
                            }
                            do {
                                let winner = try await probeRelayChain()
                                settle(.success(winner))
                            } catch {
                                relayFailure = error
                                relayDone = true
                                maybeFail()
                            }
                        }
                    }
                }, onCancel: {
                    Task { @MainActor in settle(.failure(CancellationError())) }
                })
            }
            try checkCurrent()
            url = temporary.url; relay = temporary.relay
            // Probe candidates before redeeming. A lost redemption response is ambiguous and never retried.
            let redeemBody: [String: Any] = [
                "pairingId": pairingID,
                "secret": secret,
                "clientKind": "mobile",
                "clientLabel": "Yuri Native iOS",
                "deviceName": "Yuri Native iOS",
                "devicePlatform": "ios",
                "dedupeKey": Self.mobileDedupeKey(),
                "appVersion": Self.clientAppVersion,
            ]
            let (status, response) = try await send(makeRequest("/api/client-auth/pairing/redeem", connection: temporary, method: "POST", body: redeemBody, authentication: true), connection: temporary, tunnel: pairingTunnel)
            try checkCurrent()
            if status == 410 { throw NativeFailure.message("pairing_expired") }
            guard status == 200, let body = response as? [String: Any], let credential = body["clientToken"] as? String, !credential.isEmpty else { throw NativeFailure.message("pairing_failed") }
            token = credential
            let payloadLabel = (payload["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let serverLabel = ((body["server"] as? [String: Any])?["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !payloadLabel.isEmpty { label = payloadLabel }
            else if !serverLabel.isEmpty { label = serverLabel }
        } else {
            url = try Self.origin(try string(input, "url"))
            if let password = args["password"] as? String, !password.isEmpty {
                let temporary = SavedConnection(id: "", label: "", url: url, token: "", lastUsedAt: 0)
                let loginBody: [String: Any] = [
                    "password": password,
                    "issueClientToken": true,
                    "trustDevice": true,
                    "clientKind": "mobile",
                    "clientLabel": "Yuri Native iOS",
                    "devicePlatform": "ios",
                    "dedupeKey": Self.mobileDedupeKey(),
                    "appVersion": Self.clientAppVersion,
                ]
                let (status, response) = try await send(makeRequest("/auth/session", connection: temporary, method: "POST", body: loginBody, authentication: true), connection: temporary)
                try checkCurrent()
                guard status == 200, let credential = (response as? [String: Any])?["clientToken"] as? String, !credential.isEmpty else { throw NativeFailure.message("unlock_failed") }
                token = credential
            }
            let candidate = SavedConnection(id: "", label: label, url: url, token: token, lastUsedAt: 0, relay: relay)
            let (status, _) = try await send(makeRequest("/api/config/settings", connection: candidate), connection: candidate, tunnel: pairingTunnel)
            try checkCurrent()
            if status == 401 || status == 403 { throw NativeFailure.message("auth_required") }
            guard status == 200 else { throw NativeFailure.message("host_unavailable") }
        }
        let invalidated = editingID == nil || store.selected?.id == editingID
        if invalidated, store.selected != nil {
            try await retirePushSelection()
            try checkCurrent()
        }
        // Persist only after validation succeeds; failed writes preserve the selected connection.
        if let editingID, let editingVersion {
            let requestedLabel = (args["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            try store.replace(id: editingID, version: editingVersion, url: url, token: token, label: requestedLabel.isEmpty ? label : requestedLabel, relay: relay)
        } else { try store.save(url: url, token: token, label: label, relay: relay) }
        if invalidated {
            stop()
            // Adopt the live pairing Relay tunnel so the initial refresh reuses it directly.
            if let relay, let tunnel = pairingTunnel, store.selected?.relay == relay, tunnels[relay.scope] == nil {
                tunnels[relay.scope] = tunnel
                pairingTunnel = nil
            }
        }
        await retryAuthorizationRetirements()
        var value = snapshot
        value["runtimeInvalidated"] = invalidated
        return value
    }
    private func stream(path: String, key: String, admission: HostAdmission) throws {
        let connection = admission.connection, scope = admission.generation, expected = admission.expectedHost
        let remote = Self.isRemoteStreamKey(key)
        guard (key == "global" && path == "/api/yuri/events") || (remote && path == "/api/global/event" && !connection.token.isEmpty) else {
            throw NativeFailure.message("不支持的事件流")
        }
        try checkHost(connection, generation: scope, expected: expected)
        var request = try makeRequest(path, connection: connection)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.timeoutInterval = 3600
        // Parsing, synchronous admission, route and request validation all precede
        // cancellation of a previously authorized same-key stream.
        streams.removeValue(forKey: key)?.cancel()
        let ticket = UUID(); streamTokens[key] = ticket
        streamScopes[key] = expected
        let current = { [weak self] in
            guard let self, self.streamTokens[key] == ticket, self.streamScopes[key] == expected else { return false }
            return (try? self.checkHost(connection, generation: scope, expected: expected)) != nil
        }
        enum StreamAuthFailure: Error { case unauthorized }
        @MainActor final class StreamBackoff {
            var delay: UInt64 = 1
            var openedAt: TimeInterval?

            func nextDelay() -> UInt64 {
                if let openedAt, ProcessInfo.processInfo.systemUptime - openedAt >= 5 { delay = 1 }
                self.openedAt = nil
                let wait = delay
                delay = min(wait * 2, 30)
                return wait
            }
        }
        let backoff = StreamBackoff()
        streams[key] = Task { [weak self] in
            guard let self else { return }
            while !Task.isCancelled && current() {
                do {
                    let parser = SSEEvents { [weak self] data in
                        guard let self, current(), !Task.isCancelled else { return }
                        self.app?.send("runtime.event", ["data": data, "key": key, "expectedHost": expected.publicValue])
                    }
                    try self.checkHost(connection, generation: scope, expected: expected)
                    guard current() else { return }
                    if let relay = connection.relay {
                        let transport = try self.tunnel(for: relay)
                        _ = try await transport.stream(path: path, headers: request.allHTTPHeaderFields ?? [:], onResponse: { [self] status, headers in
                            try Task.checkCancellation()
                            if status == 401 || status == 403 { throw StreamAuthFailure.unauthorized }
                            guard status == 200, headers.first(where: { $0.key.lowercased() == "content-type" })?.value.lowercased().contains("text/event-stream") == true else { throw NativeFailure.message("事件连接失败") }
                            try await MainActor.run {
                                guard current() else { throw CancellationError() }
                                backoff.openedAt = ProcessInfo.processInfo.systemUptime
                                self.app?.send("runtime.event", ["type": "reconnected", "key": key, "expectedHost": expected.publicValue])
                            }
                        }, onData: { data in
                            try Task.checkCancellation()
                            try await MainActor.run {
                                guard current() else { throw CancellationError() }
                                try parser.consume(data)
                            }
                        })
                    } else {
                    let (bytes, response) = try await self.session.bytes(for: request)
                    defer { bytes.task.cancel() }
                    try Task.checkCancellation()
                    guard current() else { return }
                    guard let http = response as? HTTPURLResponse else { throw NativeFailure.message("事件连接失败") }
                    if http.statusCode == 401 || http.statusCode == 403 { throw StreamAuthFailure.unauthorized }
                    guard http.statusCode == 200, http.value(forHTTPHeaderField: "Content-Type")?.lowercased().contains("text/event-stream") == true else { throw NativeFailure.message("事件连接失败") }
                    backoff.openedAt = ProcessInfo.processInfo.systemUptime
                    self.app?.send("runtime.event", ["type": "reconnected", "key": key, "expectedHost": expected.publicValue])
                    // Direct SSE receives server heartbeats every 25s; a 60s idle watchdog breaks
                    // half-open sockets instead of hanging for the 3600s URLRequest timeout.
                    @MainActor final class DirectSSEActivity {
                        var last = ProcessInfo.processInfo.systemUptime
                    }
                    let activity = DirectSSEActivity()
                    let watchdog = Task { @MainActor in
                        while !Task.isCancelled {
                            do { try await Task.sleep(nanoseconds: 1_000_000_000) } catch { return }
                            if ProcessInfo.processInfo.systemUptime - activity.last > 60 {
                                bytes.task.cancel()
                                return
                            }
                        }
                    }
                    defer { watchdog.cancel() }
                    // AsyncBytes.lines omits empty lines on some Foundation releases; SSE needs them.
                    for try await byte in bytes {
                        try Task.checkCancellation()
                        guard current() else { return }
                        activity.last = ProcessInfo.processInfo.systemUptime
                        try parser.consume(byte)
                    }
                    }
                    if !Task.isCancelled && current() { self.app?.send("runtime.disconnected", ["key": key, "expectedHost": expected.publicValue]) }
                } catch {
                    if Task.isCancelled || !current() { return }
                    if case StreamAuthFailure.unauthorized = error {
                        self.app?.send("runtime.disconnected", ["key": key, "reason": "unauthorized", "expectedHost": expected.publicValue])
                        return
                    }
                    if case RelayTunnel.Failure.authentication = error {
                        self.app?.send("runtime.disconnected", ["key": key, "reason": "relay_auth", "expectedHost": expected.publicValue])
                        return
                    }
                    self.app?.send("runtime.disconnected", ["key": key, "expectedHost": expected.publicValue])
                }
                let wait = backoff.nextDelay()
                do { try await self.sleepUntilRetry(seconds: TimeInterval(wait)) } catch { return }
            }
        }
    }

    private static func isRemoteStreamKey(_ value: String) -> Bool {
        let prefix = "remote-global:"
        return value.hasPrefix(prefix) && validStreamOwner(String(value.dropFirst(prefix.count)))
    }
    private static func validStreamOwner(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 128 && value.utf8.allSatisfy { (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95 }
    }
    private static func sessionSocketQuery(cursor: String?, omitReasoning: Bool) -> [URLQueryItem] {
        var items: [URLQueryItem] = []
        if let cursor, !cursor.isEmpty { items.append(URLQueryItem(name: "lastEventId", value: cursor)) }
        if omitReasoning { items.append(URLQueryItem(name: "includeReasoning", value: "false")) }
        return items
    }
    private func sessionStream(path: String, mode: SessionStreamMode, ownerID: String, admission: HostAdmission) throws {
        // `directory`, optionally followed by `includeReasoning=false` (Host-side reasoning projection).
        guard let parts = URLComponents(string: path), parts.scheme == nil, parts.host == nil, parts.fragment == nil,
              parts.path == "/api/event", let items = parts.queryItems, items.count == 1 || items.count == 2,
              items[0].name == "directory", let directory = items[0].value, !directory.isEmpty,
              !directory.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              items.count == 1 || (items[1].name == "includeReasoning" && items[1].value == "false") else { throw RuntimeHostScopeFailure.invalid }
        let omitReasoning = items.count == 2
        let connection = admission.connection, scope = admission.generation, expected = admission.expectedHost
        try checkHost(connection, generation: scope, expected: expected)
        var request = try makeRequest(path, connection: connection)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept"); request.timeoutInterval = 3600
        // Complete all synchronous validation before replacing the authorized stream.
        guard connection.relay == nil || !connection.token.isEmpty else { throw RuntimeHostScopeFailure.unavailable }
        streams.removeValue(forKey: "chat")?.cancel()
        let ticket = UUID(); streamTokens["chat"] = ticket; streamScopes["chat"] = expected; chatStreamOwner = ownerID
        let current = { [weak self] in
            guard let self, self.streamTokens["chat"] == ticket, self.streamScopes["chat"] == expected, self.chatStreamOwner == ownerID else { return false }
            return (try? self.checkHost(connection, generation: scope, expected: expected)) != nil
        }
        let transport = SessionStreamTransport(relay: connection.relay != nil, current: current, open: { [weak self] cursor in
            guard let self, current() else { throw CancellationError() }
            var ws = try self.makeRequest("/api/global/event/ws", connection: connection)
            if let relay = connection.relay {
                var mint = ws; mint.httpMethod = "POST"; mint.url = URL(string: "/auth/url-token", relativeTo: connection.url)!.absoluteURL; mint.timeoutInterval = 10
                let tunnel = try self.tunnel(for: relay)
                let started = ProcessInfo.processInfo.systemUptime
                let minted: (Int, [String: String], Any)
                if let io = self.sessionStreamIO?.mint { minted = try await io(mint, tunnel) }
                else {
                    guard self.sessionStreamIO == nil else { throw SessionStreamFailure.invalid }
                    let buffer = ResourceBytesBuffer(limit: 64 * 1024)
                    let response = try await tunnel.stream(path: "/auth/url-token", method: "POST", headers: mint.allHTTPHeaderFields ?? [:], timeout: 10,
                        onResponse: { status, headers in
                            guard status == 200 else { throw SessionStreamFailure.http(status) }
                            guard headers.first(where: { $0.key.lowercased() == "content-type" })?.value.split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased() == "application/json" else { throw SessionStreamFailure.invalid }
                        }, onData: { try await buffer.receive($0) })
                    minted = (response.status, response.headers, try JSONSerialization.jsonObject(with: await buffer.value()))
                }
                let receipt = try SessionMessageStream.urlToken(status: minted.0, headers: minted.1, body: minted.2, credential: connection.token, requestStartedAt: started, now: ProcessInfo.processInfo.systemUptime)
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                let token = try receipt.value(at: ProcessInfo.processInfo.systemUptime)
                let wsQuery = Self.sessionSocketQuery(cursor: cursor, omitReasoning: omitReasoning)
                if !wsQuery.isEmpty { var url = URLComponents(url: ws.url!, resolvingAgainstBaseURL: true)!; url.queryItems = wsQuery; ws.url = url.url }
                if let io = self.sessionStreamIO {
                    let socket = try await io.open(ws, tunnel, token)
                    guard current(), !Task.isCancelled else { socket.close(); throw CancellationError() }
                    return socket
                }
                let socket = try await tunnel.openSessionWebSocket(lastEventID: cursor, urlToken: token, validUntil: receipt.validUntil, omitReasoning: omitReasoning)
                guard current(), !Task.isCancelled else { await socket.close(); throw CancellationError() }
                return SessionStreamSocket(receive: {
                    guard case .text(let text) = try await socket.receive() else { throw SessionStreamFailure.invalid }
                    return text
                }, close: { Task { await socket.close() } })
            }
            var url = URLComponents(url: ws.url!, resolvingAgainstBaseURL: true)!
            url.scheme = connection.url.scheme == "https" ? "wss" : "ws"
            let wsQuery = Self.sessionSocketQuery(cursor: cursor, omitReasoning: omitReasoning)
            if !wsQuery.isEmpty { url.queryItems = wsQuery }
            ws.url = url.url
            ws.setValue(connection.url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")), forHTTPHeaderField: "Origin")
            if let io = self.sessionStreamIO {
                let socket = try await io.open(ws, nil, nil)
                guard current(), !Task.isCancelled else { socket.close(); throw CancellationError() }
                return socket
            }
            let socket = try await SessionMessageStreamDirect(request: ws).open()
            guard current(), !Task.isCancelled else { socket.close(); throw CancellationError() }
            return socket
        }, sse: { [weak self] cursor, ready, event in
            guard let self, current() else { throw CancellationError() }
            var sse = request
            if let cursor, !cursor.isEmpty { sse.setValue(cursor, forHTTPHeaderField: "Last-Event-ID") }
            let parser = SSEEvents(event: event, activity: { try event("", nil) })
            if let io = self.sessionStreamIO {
                let tunnel = try connection.relay.map { try self.tunnel(for: $0) }
                try await io.sse(sse, tunnel, {
                    guard current(), !Task.isCancelled else { return }; ready()
                }, { bytes in
                    try Task.checkCancellation(); guard current() else { throw CancellationError() }; try parser.consume(bytes)
                })
                return
            }
            if let relay = connection.relay {
                _ = try await self.tunnel(for: relay).stream(path: path, headers: sse.allHTTPHeaderFields ?? [:], onResponse: { status, headers in
                    guard status == 200, headers.first(where: { $0.key.lowercased() == "content-type" })?.value.lowercased().contains("text/event-stream") == true else { throw SessionStreamFailure.http(status) }
                    try await MainActor.run { try Task.checkCancellation(); guard current() else { throw CancellationError() }; ready() }
                }, onData: { data in
                    try await MainActor.run { try Task.checkCancellation(); guard current() else { throw CancellationError() }; try parser.consume(data) }
                })
            } else {
                let (bytes, response) = try await self.session.bytes(for: sse)
                defer { bytes.task.cancel() }
                try Task.checkCancellation(); guard current() else { throw CancellationError() }
                guard let http = response as? HTTPURLResponse, http.statusCode == 200, http.value(forHTTPHeaderField: "Content-Type")?.lowercased().contains("text/event-stream") == true else { throw SessionStreamFailure.invalid }
                ready()
                for try await byte in bytes { try Task.checkCancellation(); guard current() else { throw CancellationError() }; try parser.consume(byte) }
            }
        })
        let controller = SessionMessageStream(transport: transport, wait: { [weak self] seconds in
            guard let self else { throw CancellationError() }
            try await self.sleepUntilRetry(seconds: seconds)
        }) { [weak self] output in
            guard let self, current() else { return }
            var envelope: [String: Any] = ["key": "chat", "ownerID": ownerID, "expectedHost": expected.publicValue]
            switch output {
            case .event(let data): envelope["data"] = data; self.app?.send("runtime.event", envelope)
            case .ready: envelope["type"] = "reconnected"; self.app?.send("runtime.event", envelope)
            case .disconnected: self.app?.send("runtime.disconnected", envelope)
            }
        }
        streams["chat"] = Task { await controller.run(mode: mode) }
    }
}

/// Terminal-only direct socket; no desktop/dictation inbox limit or behavior is
/// changed. RuntimeBridge alone constructs its authenticated same-origin request.
@MainActor private final class TerminalDirectConnection: NSObject, URLSessionWebSocketDelegate {
    private let request: URLRequest
    private let inbox = TerminalStreamInbox()
    private var session: URLSession?, wire: URLSessionWebSocketTask?, reader: Task<Void, Never>?
    private var ended = false, sending = false
    init(request: URLRequest) { self.request = request }
    func open() async throws {
        try Task.checkCancellation()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil; configuration.httpShouldSetCookies = false; configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 15; configuration.timeoutIntervalForResource = 7 * 24 * 3600
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil); self.session = session
        let task = session.webSocketTask(with: request); wire = task; task.maximumMessageSize = TerminalTransportWire.messageLimit; task.resume()
        do {
            try await withTaskCancellationHandler(operation: { try await inbox.waitOpen(); try Task.checkCancellation() }, onCancel: { Task { @MainActor in self.close() } })
        } catch { close(); throw TerminalTransportWire.failure(error) }
    }
    func receive() async throws -> TerminalWireMessage {
        try await withTaskCancellationHandler(operation: {
            try Task.checkCancellation(); let value = try await inbox.receive(); try Task.checkCancellation(); return value
        }, onCancel: { Task { @MainActor in self.close() } })
    }
    func send(_ value: TerminalWireMessage) async throws {
        guard !ended, !sending, let wire else { throw TerminalFailure.connectionFailed }
        let message: URLSessionWebSocketTask.Message
        switch value {
        case .text(let text): guard text.utf8.count <= TerminalTransportWire.inputLimit else { throw TerminalFailure.overflow }; message = .string(text)
        case .binary(let bytes): guard bytes.count <= TerminalTransportWire.inputLimit else { throw TerminalFailure.overflow }; message = .data(bytes)
        case .closed: throw TerminalFailure.invalid
        }
        sending = true; defer { sending = false }
        try await withTaskCancellationHandler(operation: { try Task.checkCancellation(); try await wire.send(message); try Task.checkCancellation(); guard !ended else { throw CancellationError() } }, onCancel: { Task { @MainActor in self.close() } })
    }
    func close(error: Error = CancellationError()) {
        guard !ended else { return }; ended = true; reader?.cancel(); reader = nil
        wire?.cancel(with: .goingAway, reason: nil); wire = nil; session?.invalidateAndCancel(); session = nil; inbox.fail(error)
    }
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        Task { @MainActor [self] in
            guard !self.ended else { return }
            do { try self.inbox.didOpen() } catch { self.close(error: error); return }
            self.reader = Task { [weak self] in
                guard let self else { return }
                do {
                    while !Task.isCancelled && !self.ended {
                        let message = try await webSocketTask.receive(); try Task.checkCancellation()
                        switch message {
                        case .string(let text): try self.inbox.push(.text(text))
                        case .data(let bytes): try self.inbox.push(.binary(bytes))
                        @unknown default: throw TerminalFailure.protocolViolation
                        }
                    }
                } catch {
                    if !self.ended { let code = webSocketTask.closeCode.rawValue; if code > 0 { try? self.inbox.push(.closed(code)); self.inbox.end(TerminalFailure.connectionFailed) } else { self.inbox.fail(error) } }
                }
            }
        }
    }
    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        Task { @MainActor in if !self.ended { try? self.inbox.push(.closed(closeCode.rawValue)); self.inbox.end(TerminalFailure.connectionFailed) } }
    }
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        Task { @MainActor in
            guard !self.ended else { return }
            if let response = task.response as? HTTPURLResponse, response.statusCode != 101 { self.close(error: TerminalFailure.connectionFailed) }
            else if let error, (task as? URLSessionWebSocketTask)?.closeCode.rawValue ?? 0 <= 0 { self.close(error: error) }
        }
    }
}

/// Runtime-owned direct socket. URLSession preserves logical message boundaries;
/// the bounded mailbox fails closed rather than silently dropping screen/control.
@MainActor private final class DesktopDirectConnection: NSObject, URLSessionWebSocketDelegate {
    private let request: URLRequest
    private let inbox: NativeSocketInbox
    private var session: URLSession?
    private var task: URLSessionWebSocketTask?
    private var reader: Task<Void, Never>?
    private var timer: Task<Void, Never>?
    private var ended = false
    private var sending = false
    private let incomingLimit: Int
    private let outgoingLimit: Int
    private let pullMessages: Bool
    private var didOpen = false
    init(request: URLRequest, incomingLimit: Int = 512 * 1024, outgoingLimit: Int = 96 * 1024, pullMessages: Bool = false, inbox: NativeSocketInbox = NativeSocketInbox()) {
        self.request = request; self.incomingLimit = incomingLimit; self.outgoingLimit = outgoingLimit; self.pullMessages = pullMessages; self.inbox = inbox
    }
    func open() async throws {
        try Task.checkCancellation()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil; configuration.httpShouldSetCookies = false; configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 20; configuration.timeoutIntervalForResource = 3600
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        self.session = session
        let wire = session.webSocketTask(with: request); task = wire
        wire.maximumMessageSize = incomingLimit
        timer = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: 20_000_000_000) } catch { return }
            self?.close(error: RemoteDesktopBridgeFailure(code: "connection_failed"))
        }
        wire.resume()
        do {
            try await withTaskCancellationHandler(operation: {
                try await inbox.waitUntilOpen(); try Task.checkCancellation()
            }, onCancel: { Task { @MainActor in self.close() } })
            timer?.cancel(); timer = nil
        } catch { close(error: error); throw error }
    }
    func receive() async throws -> NativeSocketInbox.Message {
        try await withTaskCancellationHandler(operation: {
            try Task.checkCancellation()
            let message = try await inbox.receive()
            try Task.checkCancellation(); return message
        }, onCancel: { Task { @MainActor in self.close() } })
    }
    func receiveBinary() async throws -> Data {
        try await withTaskCancellationHandler(operation: {
            try Task.checkCancellation()
            guard pullMessages, !ended, let task, case .data(let data) = try await task.receive(), data.count <= incomingLimit else {
                throw VoiceRecognitionFailure.transport
            }
            try Task.checkCancellation(); return data
        }, onCancel: { Task { @MainActor in self.close() } })
    }
    func send(_ text: String) async throws {
        try await send(.string(text))
    }
    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        try Task.checkCancellation()
        let size: Int
        switch message {
        case .string(let text): size = text.utf8.count
        case .data(let data): size = data.count
        @unknown default: throw RemoteDesktopBridgeFailure(code: "connection_failed")
        }
        guard !ended, !sending, let task, size <= outgoingLimit else { throw RemoteDesktopBridgeFailure(code: "connection_failed") }
        sending = true
        defer { sending = false }
        let deadline = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: 20_000_000_000) } catch { return }
            self?.close(error: RemoteDesktopBridgeFailure(code: "connection_failed"))
        }
        defer { deadline.cancel() }
        try await withTaskCancellationHandler(operation: {
            try await task.send(message); try Task.checkCancellation()
            guard !ended else { throw CancellationError() }
        }, onCancel: { Task { @MainActor in self.close() } })
    }
    func close(error: Error = CancellationError()) {
        guard !ended else { return }; ended = true
        timer?.cancel(); timer = nil; reader?.cancel(); reader = nil
        task?.cancel(with: .goingAway, reason: nil); task = nil
        session?.invalidateAndCancel(); session = nil
        Task { await inbox.fail(error) }
    }
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        Task { @MainActor [self] in
            guard !self.ended else { return }
            self.didOpen = true
            do { try await self.inbox.didOpen() } catch { self.close(error: error); return }
            if self.pullMessages { return }
            self.reader = Task { [weak self] in
                guard let self else { return }
                do {
                    while !Task.isCancelled && !self.ended {
                        let message = try await webSocketTask.receive()
                        try Task.checkCancellation()
                        switch message {
                        case .string(let text): try await self.inbox.consume(type: 8, payload: Data(text.utf8))
                        case .data(let data): try await self.inbox.consume(type: 9, payload: data)
                        @unknown default: throw RelayTunnel.Failure.invalidFrame
                        }
                    }
                } catch {
                    if !self.ended {
                        let code = webSocketTask.closeCode.rawValue
                        if code > 0 { await self.inbox.end(code: code) }
                        self.close(error: RuntimeBridge.desktopError(error))
                    }
                }
            }
        }
    }
    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        Task { @MainActor in
            guard !self.ended, !(self.pullMessages && self.didOpen) else { return }
            await self.inbox.end(code: closeCode.rawValue); self.close()
        }
    }
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        Task { @MainActor in
            guard !self.ended, !(self.pullMessages && self.didOpen) else { return }
            if let response = task.response as? HTTPURLResponse, response.statusCode != 101 {
                self.close(error: RuntimeBridge.desktopFailure(status: response.statusCode))
            } else if let error {
                if let wire = task as? URLSessionWebSocketTask, wire.closeCode.rawValue > 0 { await self.inbox.end(code: wire.closeCode.rawValue) }
                self.close(error: RuntimeBridge.desktopError(error))
            }
        }
    }
}
