import Foundation
import Network
import Security
import NativeShell
#if canImport(UIKit)
import UIKit
#endif

/// iOS native Swarm bridge backed by the real Tandem `tandem.network/1` protocol.
/// Owns:
/// - Encrypted Keychain persistence of device Ed25519 identity + Tandem app grant
/// - Authoritative Tandem directory login, registration, approval, claimDecision (unsealing sealedGrant), revoke, recover, signOut
/// - Real service discovery (`snapshot` + `/v1/events` WebSocket push)
/// - Real encrypted `service-v1` requests and SSE streams (`TDL1/TDP2` XChaCha20-Poly1305)
/// Strictly zero VPN / zero TUN / zero system proxy configuration.
@MainActor final class SwarmNetworkBridge {
    struct BuiltInProfile: Codable {
        let directoryUrl: String
        let issuerId: String
        let relayUrl: String?
    }

    private struct PersistedSession: Codable {
        var directoryUrl: String
        var relayUrl: String
        var issuerId: String
        var appId: String
        var deviceSeedHex: String
        var instanceId: String
        var displayName: String
        var accountId: String
        var networkId: String
        var appGrant: String
        var membershipEpoch: Int
        var pendingJoinRequestId: String?
        var allowLan: Bool
        var allowRelay: Bool
        var allowOfflineDirect: Bool
        var usingBuiltInProfile: Bool?
    }

    struct DiscoveredOffer {
        let offerKey: SwarmStreamTransport.OfferKey
        let generation: Int
        let revision: String
        let major: Int
        let expiresAt: Double
        let features: [String]
        let metadata: [String: Any]
        var endpoints: [(path: String, address: String)]
        let onlineOnly: Bool
        var transit: TandemTransit.Route?
    }

    struct NetworkState: Equatable {
        var online: Bool = true
        var transportType: String = "wifi"
        var lanAllowed: Bool = true
        var relayAllowed: Bool = true
        var offlineDirectAllowed: Bool = false
        var externalVpnActive: Bool = false

        var publicValue: [String: Any] {
            [
                "online": online,
                "transportType": transportType,
                "lanAllowed": lanAllowed,
                "relayAllowed": relayAllowed,
                "offlineDirectAllowed": offlineDirectAllowed,
                "externalVpnActive": externalVpnActive,
            ]
        }
    }

    private static let keychainService = "com.yee94.yuri.nsh.swarm"
    private static let keychainAccount = "tandem-session-v1"
    private static let builtInProfileResource = "TandemBuildProfile"

    private weak var app: NshAppView?
    private let pathMonitor = NWPathMonitor()
    private let pathQueue = DispatchQueue(label: "yuri.nsh.swarm.path-monitor")
    private var isForeground = false
    private let builtInProfile: BuiltInProfile?
    private var session: PersistedSession?
    private var keypair: TandemCrypto.Keypair?
    private var networkState = NetworkState()
    private var networkBeforeSuspension: NetworkState?
    private var pathAllowsLan = true
    private var relayDefault = true
    private var activeStreams: [String: (id: UUID, task: Task<Void, Never>)] = [:]
    private var lifecycle: UInt64 = 0
    private var eventsSocket: URLSessionWebSocketTask?
    private var transit: TandemTransit?
    private var watchedServices: Set<String> = []
    private var cachedOffersByService: [String: [DiscoveredOffer]] = [:]
    private var eventsTask: Task<Void, Never>?
    private var traffic = SwarmStreamTransport.Traffic()
    private var observeSamples: [[String: Any]] = []
    private var isShutdown = false
    private let persistToKeychain: Bool
    private var lastDevices: [[String: Any]] = []
    private var lastPendingCount: Int = 0
    private var lastAccountState: String = "unconfigured"
    private(set) var persistedWriteCountForTesting: Int = 0
    private(set) var persistedClearCountForTesting: Int = 0
    private(set) var lastPersistedBytesForTesting: Data?
    var onSessionRetired: (() -> Void)?

    #if os(iOS)
    init(app: NshAppView, persistToKeychain: Bool = true, builtInProfile: BuiltInProfile? = nil) {
        self.app = app
        self.persistToKeychain = persistToKeychain
        self.builtInProfile = Self.validateBuiltInProfile(builtInProfile ?? Self.loadBundledProfile())
        if persistToKeychain { loadPersistedSession() }
        applyBuiltInProfileIfNeeded()
        startNetworkMonitor()
        registerHandlers(on: app)
    }
    #else
    init(app: NshAppView, persistToKeychain: Bool = false, builtInProfile: BuiltInProfile? = nil, persistedSessionForTesting: Data? = nil) {
        self.app = app
        self.persistToKeychain = persistToKeychain
        self.builtInProfile = Self.validateBuiltInProfile(builtInProfile ?? Self.loadBundledProfile())
        if let persistedSessionForTesting { restorePersistedSession(persistedSessionForTesting) }
        else if persistToKeychain { loadPersistedSession() }
        applyBuiltInProfileIfNeeded()
        startNetworkMonitor()
        registerHandlers(on: app)
    }
    #endif

    // MARK: - Built-In Tandem Build Profile

    private static func isHex64(_ value: String) -> Bool {
        guard value.count == 64 else { return false }
        for scalar in value.unicodeScalars {
            let v = scalar.value
            let isDigit = v >= 48 && v <= 57
            let isLowerHex = v >= 97 && v <= 102
            if !isDigit && !isLowerHex { return false }
        }
        return true
    }

    private static func isLoopbackHost(_ host: String) -> Bool {
        let h = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "[::1]"
    }

    private static func normalizeHttpUrl(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              let host = url.host,
              !host.isEmpty,
              url.user == nil,
              url.password == nil else {
            return nil
        }
        if scheme != "https" && !(scheme == "http" && isLoopbackHost(host)) {
            return nil
        }
        let s = url.absoluteString
        return s.hasSuffix("/") ? String(s.dropLast()) : s
    }

    private static func normalizeWsUrl(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              let host = url.host,
              !host.isEmpty,
              url.user == nil,
              url.password == nil else {
            return nil
        }
        if scheme != "wss" && scheme != "https" && !((scheme == "ws" || scheme == "http") && isLoopbackHost(host)) {
            return nil
        }
        return url.absoluteString
    }

    private static func validateBuiltInProfile(_ candidate: BuiltInProfile?) -> BuiltInProfile? {
        guard let candidate else { return nil }
        guard let dir = normalizeHttpUrl(candidate.directoryUrl) else { return nil }
        let issuer = candidate.issuerId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard isHex64(issuer) else { return nil }
        let relayRaw = (candidate.relayUrl ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let relay = relayRaw.isEmpty ? SwarmStreamTransport.deriveRelayUrl(from: dir) : (normalizeWsUrl(relayRaw) ?? "")
        guard !relay.isEmpty else { return nil }
        return BuiltInProfile(directoryUrl: dir, issuerId: issuer, relayUrl: relay)
    }

    private static func loadBundledProfile() -> BuiltInProfile? {
        guard let url = Bundle.main.url(forResource: builtInProfileResource, withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(BuiltInProfile.self, from: data) else {
            return nil
        }
        return decoded
    }

    private static func defaultHostDeviceName() -> String {
        #if os(iOS) && canImport(UIKit)
        let name = UIDevice.current.name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty { return name }
        #endif
        return "Yuri iOS"
    }

    private func applyBuiltInProfileIfNeeded() {
        guard let profile = builtInProfile else { return }
        let profileRelay = profile.relayUrl ?? SwarmStreamTransport.deriveRelayUrl(from: profile.directoryUrl)
        if let existing = session {
            // Keep active/pending custom or matching session; refresh built-in URLs if signed out on built-in.
            if existing.usingBuiltInProfile == true && existing.appGrant.isEmpty && existing.pendingJoinRequestId == nil {
                var updated = existing
                updated.directoryUrl = profile.directoryUrl
                updated.issuerId = profile.issuerId
                updated.relayUrl = profileRelay
                self.session = updated
                self.lastAccountState = "signed_out"
            }
            return
        }
        guard let (kp, inst) = try? ensureKeypair() else { return }
        self.session = PersistedSession(
            directoryUrl: profile.directoryUrl,
            relayUrl: profileRelay,
            issuerId: profile.issuerId,
            appId: "yuri",
            deviceSeedHex: kp.seedHex,
            instanceId: inst,
            displayName: Self.defaultHostDeviceName(),
            accountId: "",
            networkId: "",
            appGrant: "",
            membershipEpoch: 0,
            pendingJoinRequestId: nil,
            allowLan: true,
            allowRelay: relayDefault,
            allowOfflineDirect: false,
            usingBuiltInProfile: true
        )
        self.lastAccountState = "signed_out"
    }

    // MARK: - Keychain Persistence (Zero Plaintext Logs)

    private func loadPersistedSession() {
        guard persistToKeychain else { return }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keychainService,
            kSecAttrAccount as String: Self.keychainAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &out)
        if status == errSecItemNotFound { return }
        guard status == errSecSuccess, let data = out as? Data else {
            relayDefault = false
            networkState.relayAllowed = false
            return
        }
        restorePersistedSession(data)
    }

    private func restorePersistedSession(_ data: Data) {
        // A stored policy must be readable before the fresh-install default can apply.
        relayDefault = false
        networkState.relayAllowed = false
        guard let loaded = try? JSONDecoder().decode(PersistedSession.self, from: data),
              let seed = TandemCrypto.fromHex(loaded.deviceSeedHex),
              let kp = try? TandemCrypto.keypair(fromSeed: seed) else {
            return
        }
        guard !loaded.appGrant.isEmpty, !loaded.accountId.isEmpty, !loaded.networkId.isEmpty else {
            clearPersistedSession()
            return
        }
        self.session = loaded
        relayDefault = true
        self.keypair = kp
        self.networkState.lanAllowed = loaded.allowLan
        self.networkState.relayAllowed = loaded.allowRelay
        self.networkState.offlineDirectAllowed = loaded.allowOfflineDirect
        self.lastAccountState = "active"
    }

    private func savePersistedSession() {
        // Never persist unauthenticated/pending state or login tickets to Keychain/disk.
        guard let session,
              !session.appGrant.isEmpty,
              !session.accountId.isEmpty,
              !session.networkId.isEmpty,
              let data = try? JSONEncoder().encode(session) else {
            return
        }
        persistedWriteCountForTesting += 1
        lastPersistedBytesForTesting = data
        guard persistToKeychain else { return }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keychainService,
            kSecAttrAccount as String: Self.keychainAccount,
        ]
        let attrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attrs as CFDictionary)
        if updateStatus == errSecItemNotFound {
            var addQuery = query
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            _ = SecItemAdd(addQuery as CFDictionary, nil)
        }
    }

    private func clearPersistedSession() {
        persistedClearCountForTesting += 1
        lastPersistedBytesForTesting = nil
        guard persistToKeychain else { return }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keychainService,
            kSecAttrAccount as String: Self.keychainAccount,
        ]
        _ = SecItemDelete(query as CFDictionary)
    }

    private func ensureKeypair() throws -> (TandemCrypto.Keypair, String) {
        if let kp = keypair, let s = session {
            return (kp, s.instanceId)
        }
        let kp = try TandemCrypto.generateKeypair()
        let inst = "ios-\(TandemCrypto.randomHex(6))"
        self.keypair = kp
        return (kp, inst)
    }

    // MARK: - Network Monitor & Lifecycle

    private func startNetworkMonitor() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            let type: String
            if path.usesInterfaceType(.wifi) { type = "wifi" }
            else if path.usesInterfaceType(.cellular) { type = "cellular" }
            else if path.usesInterfaceType(.wiredEthernet) { type = "wired" }
            else if path.usesInterfaceType(.other) { type = "other" }
            else { type = "none" }
            let externalVpn = path.availableInterfaces.contains { iface in
                iface.type == .other && (iface.name.hasPrefix("utun") || iface.name.hasPrefix("ipsec") || iface.name.hasPrefix("ppp"))
            }
            Task { @MainActor [weak self] in
                guard let self, !self.isShutdown else { return }
                self.applyNetworkPath(online: online, transportType: type, externalVpnActive: externalVpn)
            }
        }
        pathMonitor.start(queue: pathQueue)
    }

    func updateNetworkPolicyForTesting(online: Bool, transportType: String, lanAllowed: Bool, externalVpnActive: Bool) {
        pathAllowsLan = lanAllowed
        applyNetworkPath(online: online, transportType: transportType, externalVpnActive: externalVpnActive)
    }

    private func applyNetworkPath(online: Bool, transportType: String, externalVpnActive: Bool) {
        let previous = networkState
        networkState.online = online
        networkState.transportType = transportType
        networkState.lanAllowed = pathAllowsLan && session?.allowLan != false
        networkState.externalVpnActive = externalVpnActive
        guard previous != networkState else { return }
        transit?.networkChanged(allowRelay: networkState.relayAllowed, allowLan: networkState.lanAllowed)
        guard isForeground else { return }
        app?.send("swarm.network.changed", networkState.publicValue)
        guard !previous.online, online, session?.appGrant.isEmpty == false else { return }
        startEventsSubscriptionIfNeeded()
        let services = Array(watchedServices)
        guard !services.isEmpty else { return }
        Task { @MainActor [weak self] in
            for svc in services {
                _ = try? await self?.refreshServiceSnapshot(service: svc)
            }
        }
    }

    func setForeground(_ active: Bool) {
        guard !isShutdown, active != isForeground else { return }
        isForeground = active
        if !active {
            networkBeforeSuspension = networkState
            stopStreams(reason: "suspended")
        } else {
            if let previous = networkBeforeSuspension, previous != networkState {
                app?.send("swarm.network.changed", networkState.publicValue)
            }
            networkBeforeSuspension = nil
            if session?.appGrant.isEmpty == false { startEventsSubscriptionIfNeeded() }
        }
    }

    private func stopStreams(reason: String) {
        lifecycle &+= 1
        for (streamId, entry) in activeStreams {
            entry.task.cancel()
            app?.send("swarm.stream.closed", ["streamId": streamId, "reason": reason])
        }
        activeStreams.removeAll()
        stopEventsSubscription()
    }

    private func stopEventsSubscription() {
        eventsTask?.cancel()
        eventsTask = nil
        eventsSocket?.cancel(with: .normalClosure, reason: nil)
        eventsSocket = nil
        transit?.invalidate()
        transit = nil
    }

    private func retireActiveConnections(reason: String) {
        traffic = SwarmStreamTransport.Traffic()
        observeSamples.removeAll()
        stopStreams(reason: reason)
        watchedServices.removeAll()
        cachedOffersByService.removeAll()
        onSessionRetired?()
        if reason != "shutdown" {
            app?.send("swarm.status.changed", ["reason": reason, "accountState": lastAccountState])
        }
    }

    private func revokeCurrentSession() {
        guard session?.appGrant.isEmpty == false else { return }
        session?.appGrant = ""
        clearPersistedSession()
        lastAccountState = "revoked"
        lastDevices = []
        lastPendingCount = 0
        retireActiveConnections(reason: "revoked")
    }

    #if os(iOS)
    func currentRemoteDesktopCredential(for target: SwarmRemoteDesktopTarget) -> SwarmRemoteDesktopCredential? {
        guard isForeground, !isShutdown, let s = session, let kp = keypair, !s.appGrant.isEmpty,
              !s.accountId.isEmpty, !s.networkId.isEmpty else { return nil }
        let principal = SwarmStreamTransport.Principal(
            issuerId: s.issuerId,
            accountId: s.accountId,
            networkId: s.networkId,
            appId: s.appId,
            deviceId: kp.pkHex,
            instanceId: s.instanceId
        )
        let selected = cachedOffersByService["desktop"]?.first {
            $0.offerKey.deviceId == target.deviceId && $0.offerKey.instanceId == target.instanceId &&
            $0.offerKey.offerId == target.offerId && $0.generation == target.generation && $0.revision == target.revision
        }
        return SwarmRemoteDesktopCredential(
            caller: principal,
            deviceSeed: kp.seed,
            callerGrant: s.appGrant,
            directoryUrl: s.directoryUrl,
            allowLan: networkState.lanAllowed,
            allowRelay: networkState.relayAllowed,
            transit: selected?.transit
        )
    }
    #endif

    func shutdown() {
        guard !isShutdown else { return }
        isShutdown = true
        pathMonitor.cancel()
        retireActiveConnections(reason: "shutdown")
    }

    // MARK: - Host Handlers

    private func registerHandlers(on app: NshAppView) {
        app.handle("swarm.status") { [weak self] _ async throws -> Any? in
            guard let self else { return nil }
            return await self.fetchStatusSnapshot()
        }

        app.handle("swarm.configure") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            return try await self.handleConfigure(input)
        }

        app.handle("swarm.network.state") { [weak self] _ async throws -> Any? in
            guard let self else { return nil }
            return self.networkState.publicValue
        }

        app.handle("swarm.watch") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            return try await self.handleWatch(input)
        }

        app.handle("swarm.unwatch") { [weak self] input async throws -> Any? in
            guard let self, let body = input as? [String: Any], let service = body["service"] as? String else { return true }
            self.watchedServices.remove(service)
            self.cachedOffersByService.removeValue(forKey: service)
            return true
        }

        app.handle("swarm.request") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            return try await self.handleRequest(input)
        }

        app.handle("swarm.stream.open") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            return try self.handleStreamOpen(input)
        }

        app.handle("swarm.stream.close") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            if let body = input as? [String: Any], let streamId = body["streamId"] as? String {
                self.activeStreams.removeValue(forKey: streamId)?.task.cancel()
            }
            return true
        }

        app.handle("swarm.observe") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            if (input as? [String: Any])?["sample"] as? Bool == true { return self.traffic.sample(active: self.activeStreams.count) }
            return ["events": self.observeSamples]
        }

        for action in ["register", "signIn", "createLoginTicket", "redeemLoginTicket", "listPending", "approve", "reject", "revoke", "recover", "signOut", "claimDecision"] {
            app.handle("swarm.account.\(action)") { [weak self] input async throws -> Any? in
                guard let self else { return nil }
                return try await self.handleAccountAction(action, input: input)
            }
        }
    }

    // MARK: - Configure & Authoritative Status

    private func handleConfigure(_ input: Any?) async throws -> [String: Any] {
        let body = (input as? [String: Any]) ?? [:]
        let useBuiltIn = (body["useBuiltIn"] as? Bool) == true
        let requestedApp = (body["appId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let displayName = (body["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? session?.displayName ?? Self.defaultHostDeviceName()

        let directoryUrl: String
        let relayUrl: String
        let issuerId: String
        let usingBuiltIn: Bool

        if useBuiltIn {
            guard let profile = builtInProfile else {
                throw SwarmBridgeError(code: "unavailable", message: "No built-in Tandem profile available")
            }
            directoryUrl = profile.directoryUrl
            relayUrl = profile.relayUrl ?? SwarmStreamTransport.deriveRelayUrl(from: profile.directoryUrl)
            issuerId = profile.issuerId
            usingBuiltIn = true
        } else {
            let rawDir = (body["directoryUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard let normalizedDir = Self.normalizeHttpUrl(rawDir) else {
                throw SwarmBridgeError(code: "denied", message: "Valid https (or loopback http) directoryUrl is required")
            }
            directoryUrl = normalizedDir

            let rawIssuer = (body["issuerId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            let rawRelay = (body["relayUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

            if let profile = builtInProfile,
               profile.directoryUrl == directoryUrl,
               (rawIssuer.isEmpty || rawIssuer == profile.issuerId) {
                let defaultRelay = profile.relayUrl ?? SwarmStreamTransport.deriveRelayUrl(from: profile.directoryUrl)
                issuerId = profile.issuerId
                if rawRelay.isEmpty {
                    relayUrl = defaultRelay
                } else {
                    guard let normalizedRelay = Self.normalizeWsUrl(rawRelay) else {
                        throw SwarmBridgeError(code: "denied", message: "Valid wss (or loopback ws) relayUrl is required")
                    }
                    relayUrl = normalizedRelay
                }
                usingBuiltIn = (relayUrl == defaultRelay)
            } else {
                // Default security policy: never send credentials to an unverified directory.
                guard Self.isHex64(rawIssuer) else {
                    throw SwarmBridgeError(code: "denied", message: "Pinned issuerId (64-hex) is required for custom directory; refusing to trust unverified server")
                }
                let info = try await SwarmStreamTransport.fetchIssuerInfo(directoryUrl: directoryUrl)
                guard (info["ok"] as? Bool) == true,
                      let serverIssuer = (info["issuerId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                      serverIssuer == rawIssuer else {
                    throw SwarmBridgeError(code: "denied", message: "Directory issuerId mismatch; refusing to send credentials to unverified server")
                }
                issuerId = rawIssuer
                if rawRelay.isEmpty {
                    relayUrl = SwarmStreamTransport.deriveRelayUrl(from: directoryUrl)
                } else {
                    guard let normalizedRelay = Self.normalizeWsUrl(rawRelay) else {
                        throw SwarmBridgeError(code: "denied", message: "Valid ws/wss relayUrl is required")
                    }
                    relayUrl = normalizedRelay
                }
                usingBuiltIn = false
            }
        }

        let (kp, defaultInst) = try ensureKeypair()
        let instanceId = (body["instanceId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? session?.instanceId ?? defaultInst

        let sameDirectory = session?.directoryUrl == directoryUrl && session?.issuerId == issuerId
        let appId = requestedApp ?? (sameDirectory ? session?.appId : nil) ?? "yuri"
        let sameIdentity = sameDirectory && session?.appId == appId && session?.instanceId == instanceId
        let previous = sameDirectory ? session : nil
        let allowLan = body["allowLan"] == nil ? (previous?.allowLan ?? true) : (body["allowLan"] as? Bool == true)
        let allowRelay = body["allowRelay"] == nil ? (previous?.allowRelay ?? relayDefault) : (body["allowRelay"] as? Bool == true)
        let allowOfflineDirect = body["allowOfflineDirect"] == nil ? (previous?.allowOfflineDirect ?? false) : (body["allowOfflineDirect"] as? Bool == true)
        if !sameIdentity && session != nil {
            retireActiveConnections(reason: sameDirectory ? "account_switched" : "directory_changed")
        }
        let next = PersistedSession(
            directoryUrl: directoryUrl,
            relayUrl: relayUrl,
            issuerId: issuerId,
            appId: appId,
            deviceSeedHex: kp.seedHex,
            instanceId: instanceId,
            displayName: displayName,
            accountId: sameIdentity ? (session?.accountId ?? "") : "",
            networkId: sameIdentity ? (session?.networkId ?? "") : "",
            appGrant: sameIdentity ? (session?.appGrant ?? "") : "",
            membershipEpoch: sameIdentity ? (session?.membershipEpoch ?? 0) : 0,
            pendingJoinRequestId: sameIdentity ? session?.pendingJoinRequestId : nil,
            allowLan: allowLan,
            allowRelay: allowRelay,
            allowOfflineDirect: allowOfflineDirect,
            usingBuiltInProfile: usingBuiltIn
        )
        let hadActiveSession = !(session?.appGrant.isEmpty ?? true)
        let activateTransit = !networkState.relayAllowed && allowRelay && transit == nil && TandemCrypto.supportsTransit
        self.session = next
        if networkState.lanAllowed != (allowLan && pathAllowsLan) || networkState.relayAllowed != allowRelay {
            transit?.networkChanged(allowRelay: allowRelay, allowLan: allowLan && pathAllowsLan)
        }
        self.networkState.lanAllowed = allowLan && pathAllowsLan
        self.networkState.relayAllowed = allowRelay
        self.networkState.offlineDirectAllowed = allowOfflineDirect
        self.lastAccountState = !next.appGrant.isEmpty ? "active" : (next.pendingJoinRequestId != nil ? "pending" : "signed_out")
        if !next.appGrant.isEmpty {
            savePersistedSession()
            if activateTransit {
                stopEventsSubscription()
                startEventsSubscriptionIfNeeded()
            }
        } else if hadActiveSession {
            clearPersistedSession()
        }
        return await fetchStatusSnapshot()
    }

    private func currentPrincipal() -> SwarmStreamTransport.Principal? {
        guard let s = session, let kp = keypair,
              !s.issuerId.isEmpty, !s.accountId.isEmpty, !s.networkId.isEmpty else { return nil }
        return SwarmStreamTransport.Principal(
            issuerId: s.issuerId,
            accountId: s.accountId,
            networkId: s.networkId,
            appId: s.appId,
            deviceId: kp.pkHex,
            instanceId: s.instanceId
        )
    }

    private func postSignedDirectoryOp(_ s: PersistedSession, _ kp: TandemCrypto.Keypair, payload: [String: Any]) async throws -> [String: Any] {
        try await SwarmStreamTransport.postDirectoryOp(
            directoryUrl: s.directoryUrl,
            issuerId: s.issuerId,
            deviceId: kp.pkHex,
            deviceSeed: kp.seed,
            payload: payload
        )
    }

    private func fetchStatusSnapshot() async -> [String: Any] {
        guard var s = session, let kp = keypair, !s.directoryUrl.isEmpty, Self.isHex64(s.issuerId) else {
            return [
                "available": false,
                "connected": false,
                "accountState": "unconfigured",
                "hasBuiltInProfile": builtInProfile != nil,
                "usingBuiltInProfile": false,
                "devices": [],
                "reason": "unconfigured",
                "vpnFree": true,
            ]
        }

        if s.accountId.isEmpty || s.appGrant.isEmpty {
            let state = s.pendingJoinRequestId != nil ? "pending" : (lastAccountState == "revoked" ? "revoked" : "signed_out")
            lastAccountState = state
            var out: [String: Any] = [
                "available": true,
                "connected": false,
                "accountState": state,
                "directoryUrl": s.directoryUrl,
                "issuerId": s.issuerId,
                "hasBuiltInProfile": builtInProfile != nil,
                "usingBuiltInProfile": s.usingBuiltInProfile ?? false,
                "deviceId": kp.pkHex,
                "instanceId": s.instanceId,
                "membershipEpoch": s.membershipEpoch,
                "devices": [],
                "pendingCount": 0,
                "reason": state == "pending" ? "pending_approval" : state,
                "vpnFree": true,
            ]
            if let pendingId = s.pendingJoinRequestId {
                out["pendingJoinRequestId"] = pendingId
            }
            if !s.accountId.isEmpty { out["accountId"] = s.accountId }
            if !s.networkId.isEmpty { out["networkId"] = s.networkId }
            return out
        }

        // Authoritative directory query
        var connected = false
        var reason: String?
        do {
            let res = try await postSignedDirectoryOp(s, kp, payload: [
                    "op": "account_status",
                    "accountId": s.accountId,
                    "networkId": s.networkId,
                    "appId": s.appId,
                    "deviceId": kp.pkHex,
                    "instanceId": s.instanceId,
                    "appGrant": s.appGrant,
                ]
            )
            guard session?.appGrant == s.appGrant, !isShutdown else { throw CancellationError() }
            if (res["ok"] as? Bool) == true {
                if let epoch = res["membershipEpoch"] as? Int {
                    s.membershipEpoch = epoch
                    self.session?.membershipEpoch = epoch
                    savePersistedSession()
                }
                let rawDevs = (res["devices"] as? [[String: Any]]) ?? []
                var devices: [[String: Any]] = []
                var selfRevoked = false
                for d in rawDevs {
                    let devId = (d["deviceId"] as? String) ?? ""
                    let revoked = (d["revoked"] as? Bool) ?? false
                    if revoked {
                        if devId == kp.pkHex { selfRevoked = true }
                        continue
                    }
                    let services = cachedServicesForDevice(devId)
                    var deviceDict: [String: Any] = [
                        "deviceId": devId,
                        "name": (d["displayName"] as? String) ?? devId,
                        "online": (d["active"] as? Bool) ?? false,
                        "role": (d["role"] as? String) ?? "member",
                        "services": services,
                    ]
                    if let explicitReady = d["mirrorReady"] as? Bool {
                        deviceDict["mirrorReady"] = explicitReady
                    } else if let cachedReady = cachedMirrorReadyForDevice(devId) {
                        deviceDict["mirrorReady"] = cachedReady
                    }
                    devices.append(deviceDict)
                }
                lastDevices = devices
                lastPendingCount = (res["pendingCount"] as? Int) ?? 0
                if selfRevoked {
                    revokeCurrentSession()
                    connected = false
                    reason = "revoked"
                } else {
                    lastAccountState = "active"
                    connected = true
                }
            } else {
                connected = false
                reason = (res["error"] as? String) ?? "unavailable"
                if reason == "revoked" { revokeCurrentSession() }
            }
        } catch {
            connected = false
            reason = "offline"
        }

        let selfDict = currentPrincipal()?.dictionary ?? [:]
        var out: [String: Any] = [
            "available": true,
            "connected": connected,
            "accountState": lastAccountState,
            "directoryUrl": s.directoryUrl,
            "issuerId": s.issuerId,
            "hasBuiltInProfile": builtInProfile != nil,
            "usingBuiltInProfile": s.usingBuiltInProfile ?? false,
            "membershipEpoch": s.membershipEpoch,
            "pendingCount": lastPendingCount,
            "self": selfDict,
            "devices": lastDevices,
            "vpnFree": true,
        ]
        if let reason { out["reason"] = reason }
        return out
    }

    private func cachedMirrorReadyForDevice(_ deviceId: String) -> Bool? {
        guard let offers = cachedOffersByService["catalog"] else { return nil }
        var sawFalse = false
        for off in offers where off.offerKey.deviceId == deviceId {
            if let ready = off.metadata["mirrorReady"] as? Bool {
                if ready { return true }
                sawFalse = true
            }
        }
        return sawFalse ? false : nil
    }

    private func cachedServicesForDevice(_ deviceId: String) -> [String] {
        var found = Set<String>()
        for (svc, offers) in cachedOffersByService {
            if offers.contains(where: { $0.offerKey.deviceId == deviceId }) {
                found.insert(svc)
            }
        }
        return Array(found).sorted()
    }

    // MARK: - Account Lifecycle (Real Tandem Directory RPC)

    private static func mapLoginTicketErrorCode(_ raw: String?) -> String {
        switch raw {
        case "expired": return "ticket_expired"
        case "invalid_arg": return "invalid_argument"
        case let value? where !value.isEmpty: return value
        default: return "denied"
        }
    }

    private static func parsePositiveInt64(_ raw: Any?) -> Int64? {
        if let v = raw as? Int64, v > 0 { return v }
        if let v = raw as? Int, v > 0 { return Int64(v) }
        if let v = raw as? NSNumber {
            let d = v.doubleValue
            if d.isFinite && d > 0 && floor(d) == d { return Int64(d) }
        }
        return nil
    }

    private func handleAccountAction(_ action: String, input: Any?) async throws -> [String: Any] {
        let body = (input as? [String: Any]) ?? [:]
        let isTicketAction = action == "createLoginTicket" || action == "redeemLoginTicket"

        // Allow inline directory configuration (or switching back to built-in) on non-ticket account actions only.
        // Login tickets strictly use the already-configured trusted directory and never override directory or issuer.
        if !isTicketAction {
            let wantsBuiltIn = (body["useBuiltIn"] as? Bool) == true
            let inlineDir = (body["directoryUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if wantsBuiltIn || !inlineDir.isEmpty {
                _ = try await handleConfigure(body)
            }
        }

        if action == "createLoginTicket" {
            guard body.isEmpty else {
                throw SwarmBridgeError(code: "invalid_argument", message: "createLoginTicket does not accept parameters")
            }
        } else if action == "redeemLoginTicket" {
            let allowedKeys: Set<String> = ["ticket", "issuerId", "displayName", "requestId"]
            for key in body.keys where !allowedKeys.contains(key) {
                throw SwarmBridgeError(code: "invalid_argument", message: "Unexpected argument for redeemLoginTicket: \(key)")
            }
            guard let ticket = body["ticket"] as? String, Self.isHex64(ticket) else {
                throw SwarmBridgeError(code: "invalid_ticket", message: "Login ticket must be a 64-character lowercase hex string")
            }
            guard let issuer = body["issuerId"] as? String, Self.isHex64(issuer) else {
                throw SwarmBridgeError(code: "invalid_argument", message: "issuerId must be a 64-character lowercase hex string")
            }
            if let dn = body["displayName"], !(dn is String) {
                throw SwarmBridgeError(code: "invalid_argument", message: "displayName must be a string")
            }
            if let rid = body["requestId"], !(rid is String) || (rid as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true {
                throw SwarmBridgeError(code: "invalid_argument", message: "requestId must be a non-empty string")
            }
        }

        guard var s = session, let kp = keypair, !s.directoryUrl.isEmpty, Self.isHex64(s.issuerId) else {
            throw SwarmBridgeError(code: "denied", message: "Verified Tandem directory is not configured")
        }

        let reqId = (body["requestId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? "ios-\(action)-\(Int(Date().timeIntervalSince1970 * 1000))-\(TandemCrypto.randomHex(3))"

        switch action {
        case "register":
            guard let accountId = (body["accountId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !accountId.isEmpty else {
                throw SwarmBridgeError(code: "denied", message: "accountId is required")
            }
            let displayName = (body["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? s.displayName
            let res = try await postSignedDirectoryOp(s, kp, payload: [
                "op": "register",
                "requestId": reqId,
                "accountId": accountId,
                "appId": s.appId,
                "deviceId": kp.pkHex,
                "instanceId": s.instanceId,
                "displayName": displayName,
            ])
            guard (res["ok"] as? Bool) == true else {
                throw SwarmBridgeError(code: (res["error"] as? String) ?? "denied", message: "register failed: \(res["error"] ?? "denied")")
            }
            let membership = (res["membership"] as? [String: Any]) ?? [:]
            let principal = (membership["principal"] as? [String: Any]) ?? [:]
            let networkId = (res["network_id"] as? String) ?? (principal["networkId"] as? String) ?? ""
            let appGrant = (res["app_grant"] as? String) ?? ""
            let recoveryKey = (res["recovery_key"] as? String) ?? ""
            let epoch = (membership["membershipEpoch"] as? Int) ?? 1

            let prevAccount = s.accountId
            let prevNetwork = s.networkId
            if !prevAccount.isEmpty && (prevAccount != accountId || prevNetwork != networkId) {
                retireActiveConnections(reason: "account_switched")
            }
            s.accountId = accountId
            s.networkId = networkId
            s.displayName = displayName
            s.appGrant = appGrant
            s.membershipEpoch = epoch
            s.pendingJoinRequestId = nil
            self.session = s
            self.lastAccountState = "active"
            savePersistedSession()
            startEventsSubscriptionIfNeeded()

            return [
                "state": "active",
                "self": currentPrincipal()?.dictionary ?? [:],
                "membership": membership,
                "membershipEpoch": epoch,
                "networkId": networkId,
                "accountRecoveryKey": recoveryKey,
                "vpnFree": true,
            ]

        case "signIn":
            guard let accountId = (body["accountId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !accountId.isEmpty,
                  let networkId = (body["networkId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !networkId.isEmpty else {
                throw SwarmBridgeError(code: "denied", message: "accountId and networkId are required")
            }
            let displayName = (body["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? s.displayName
            let res = try await postSignedDirectoryOp(s, kp, payload: [
                "op": "sign_in",
                "requestId": reqId,
                "accountId": accountId,
                "networkId": networkId,
                "appId": s.appId,
                "deviceId": kp.pkHex,
                "instanceId": s.instanceId,
                "displayName": displayName,
            ])
            guard (res["ok"] as? Bool) == true else {
                throw SwarmBridgeError(code: (res["error"] as? String) ?? "denied", message: "signIn failed: \(res["error"] ?? "denied")")
            }
            let state = (res["state"] as? String) ?? "pending"
            let prevAccount = s.accountId
            let prevNetwork = s.networkId
            if !prevAccount.isEmpty && (prevAccount != accountId || prevNetwork != networkId) {
                retireActiveConnections(reason: "account_switched")
            }
            s.accountId = accountId
            s.networkId = networkId
            s.displayName = displayName
            if state == "active", let membership = res["membership"] as? [String: Any] {
                s.appGrant = (res["app_grant"] as? String) ?? s.appGrant
                s.membershipEpoch = (membership["membershipEpoch"] as? Int) ?? max(s.membershipEpoch, 1)
                s.pendingJoinRequestId = nil
                self.session = s
                self.lastAccountState = "active"
                savePersistedSession()
                startEventsSubscriptionIfNeeded()
                return [
                    "state": "active",
                    "self": currentPrincipal()?.dictionary ?? [:],
                    "membership": membership,
                    "membershipEpoch": s.membershipEpoch,
                    "vpnFree": true,
                ]
            } else {
                let jr = res["join_request"] as? [String: Any]
                let joinReqId = (jr?["requestId"] as? String) ?? reqId
                s.pendingJoinRequestId = state == "pending" ? joinReqId : nil
                self.session = s
                self.lastAccountState = state
                var out: [String: Any] = [
                    "state": state,
                    "deviceId": kp.pkHex,
                    "instanceId": s.instanceId,
                    "vpnFree": true,
                ]
                if let jr { out["joinRequest"] = jr }
                if let decision = res["decision"] { out["decision"] = decision }
                return out
            }

        case "createLoginTicket":
            guard !s.accountId.isEmpty, !s.networkId.isEmpty, !s.appGrant.isEmpty else {
                if lastAccountState == "revoked" {
                    throw SwarmBridgeError(code: "revoked", message: "Device has been revoked")
                }
                throw SwarmBridgeError(code: "not_signed_in", message: "Sign in before creating a login ticket")
            }
            let res = try await postSignedDirectoryOp(s, kp, payload: [
                "op": "create_login_ticket",
                "accountId": s.accountId,
                "networkId": s.networkId,
                "appId": s.appId,
                "deviceId": kp.pkHex,
                "instanceId": s.instanceId,
                "appGrant": s.appGrant,
            ])
            guard (res["ok"] as? Bool) == true else {
                let errCode = Self.mapLoginTicketErrorCode(res["error"] as? String)
                if errCode == "revoked" {
                    s.appGrant = ""
                    self.session = s
                    self.lastAccountState = "revoked"
                    clearPersistedSession()
                    retireActiveConnections(reason: "revoked")
                }
                throw SwarmBridgeError(code: errCode, message: "createLoginTicket failed")
            }
            guard let ticket = res["ticket"] as? String, Self.isHex64(ticket),
                  let expiresAt = Self.parsePositiveInt64(res["expiresAt"]) else {
                throw SwarmBridgeError(code: "unavailable", message: "Directory returned invalid login ticket")
            }
            return [
                "ticket": ticket,
                "expiresAt": expiresAt,
                "issuerId": s.issuerId,
            ]

        case "redeemLoginTicket":
            let ticket = body["ticket"] as! String
            let providedIssuerId = body["issuerId"] as! String
            // Verify trusted issuerId and refuse implicit account switching BEFORE submitting the ticket.
            guard providedIssuerId == s.issuerId else {
                throw SwarmBridgeError(code: "issuer_mismatch", message: "Login ticket issuer does not match trusted directory")
            }
            guard s.appGrant.isEmpty else {
                throw SwarmBridgeError(code: "already_signed_in", message: "Already signed in; sign out before redeeming a login ticket")
            }
            let displayName = (body["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? s.displayName
            let res = try await postSignedDirectoryOp(s, kp, payload: [
                "op": "redeem_login_ticket",
                "ticket": ticket,
                "requestId": reqId,
                "appId": s.appId,
                "deviceId": kp.pkHex,
                "instanceId": s.instanceId,
                "displayName": displayName,
            ])
            guard (res["ok"] as? Bool) == true else {
                let errCode = Self.mapLoginTicketErrorCode(res["error"] as? String)
                throw SwarmBridgeError(code: errCode, message: "redeemLoginTicket failed")
            }
            guard let accountId = (res["accountId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !accountId.isEmpty,
                  let networkId = (res["networkId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !networkId.isEmpty else {
                throw SwarmBridgeError(code: "unavailable", message: "Directory returned incomplete login ticket response")
            }
            let state = (res["state"] as? String) ?? "pending"
            let rawGrant = (res["app_grant"] as? String) ?? ""
            guard state != "active", rawGrant.isEmpty else {
                throw SwarmBridgeError(code: "denied", message: "Login ticket redemption must remain pending approval")
            }
            let jr = res["join_request"] as? [String: Any]
            let joinReqId = (jr?["requestId"] as? String) ?? reqId
            s.accountId = accountId
            s.networkId = networkId
            s.displayName = displayName
            s.appGrant = ""
            s.pendingJoinRequestId = state == "pending" ? joinReqId : nil
            self.session = s
            self.lastAccountState = state
            // Unlogged-in / pending state is kept in memory only; never persisted to Keychain/disk.
            var out: [String: Any] = [
                "state": state,
                "accountId": accountId,
                "networkId": networkId,
                "deviceId": kp.pkHex,
                "instanceId": s.instanceId,
                "vpnFree": true,
            ]
            if let jr { out["joinRequest"] = jr }
            if let decision = res["decision"] { out["decision"] = decision }
            return out

        case "claimDecision":
            let joinRequestId = (body["joinRequestId"] as? String)?.nilIfEmpty ?? s.pendingJoinRequestId ?? ""
            guard !joinRequestId.isEmpty, !s.accountId.isEmpty else {
                throw SwarmBridgeError(code: "denied", message: "No pending joinRequestId to claim")
            }
            let res = try await postSignedDirectoryOp(s, kp, payload: [
                "op": "claim_decision",
                "accountId": s.accountId,
                "joinRequestId": joinRequestId,
                "deviceId": kp.pkHex,
                "appId": s.appId,
                "instanceId": s.instanceId,
            ])
            guard (res["ok"] as? Bool) == true else {
                throw SwarmBridgeError(code: (res["error"] as? String) ?? "denied", message: "claimDecision failed: \(res["error"] ?? "denied")")
            }
            let state = (res["state"] as? String) ?? "pending"
            var appGrant = s.appGrant
            if state == "active",
               let decision = res["decision"] as? [String: Any],
               let sealedGrant = decision["sealedGrant"] as? String, !sealedGrant.isEmpty {
                // Real libsodium crypto_box_seal_open unsealing!
                appGrant = try TandemCrypto.unsealHex(recipientSeed: kp.seed, recipientEdPk: kp.publicKey, cipherHex: sealedGrant)
            }
            if state == "active", let membership = res["membership"] as? [String: Any] {
                s.appGrant = appGrant
                s.membershipEpoch = (membership["membershipEpoch"] as? Int) ?? max(s.membershipEpoch, 1)
                s.pendingJoinRequestId = nil
                self.session = s
                self.lastAccountState = "active"
                savePersistedSession()
                startEventsSubscriptionIfNeeded()
                return [
                    "state": "active",
                    "self": currentPrincipal()?.dictionary ?? [:],
                    "membership": membership,
                    "membershipEpoch": s.membershipEpoch,
                    "vpnFree": true,
                ]
            }
            if state == "rejected" || state == "expired" {
                s.pendingJoinRequestId = nil
                s.accountId = ""
                s.networkId = ""
                s.appGrant = ""
                self.session = s
                self.lastAccountState = state
                clearPersistedSession()
            }
            var out: [String: Any] = ["state": state, "vpnFree": true]
            if let decision = res["decision"] { out["decision"] = decision }
            return out

        case "listPending":
            guard !s.accountId.isEmpty else { return ["requests": []] }
            let res = try await postSignedDirectoryOp(s, kp, payload: [
                "op": "list_pending",
                "accountId": s.accountId,
                "networkId": s.networkId,
                "appId": s.appId,
                "deviceId": kp.pkHex,
                "instanceId": s.instanceId,
                "appGrant": s.appGrant,
            ])
            guard (res["ok"] as? Bool) == true else {
                throw SwarmBridgeError(code: (res["error"] as? String) ?? "denied", message: "listPending failed")
            }
            return ["requests": (res["requests"] as? [[String: Any]]) ?? []]

        case "approve", "reject":
            guard let joinRequestId = (body["joinRequestId"] as? String)?.nilIfEmpty else {
                throw SwarmBridgeError(code: "denied", message: "joinRequestId is required")
            }
            let expectedEpoch = (body["expectedEpoch"] as? Int) ?? s.membershipEpoch
            let res = try await postSignedDirectoryOp(s, kp, payload: [
                "op": action,
                "requestId": reqId,
                "accountId": s.accountId,
                "networkId": s.networkId,
                "deviceId": kp.pkHex,
                "appId": s.appId,
                "instanceId": s.instanceId,
                "appGrant": s.appGrant,
                "joinRequestId": joinRequestId,
                "expectedEpoch": expectedEpoch,
            ])
            guard (res["ok"] as? Bool) == true else {
                throw SwarmBridgeError(code: (res["error"] as? String) ?? "denied", message: "\(action) failed: \(res["error"] ?? "denied")")
            }
            if let latest = res["latest_epoch"] as? Int {
                s.membershipEpoch = latest
                self.session = s
                savePersistedSession()
            }
            return [
                "requestId": reqId,
                "decision": res["decision"] ?? [:],
                "membershipEpoch": s.membershipEpoch,
            ]

        case "revoke":
            guard let targetDeviceId = (body["targetDeviceId"] as? String)?.nilIfEmpty else {
                throw SwarmBridgeError(code: "denied", message: "targetDeviceId is required")
            }
            let expectedEpoch = (body["expectedEpoch"] as? Int) ?? s.membershipEpoch
            let res = try await postSignedDirectoryOp(s, kp, payload: [
                "op": "revoke",
                "requestId": reqId,
                "accountId": s.accountId,
                "networkId": s.networkId,
                "appId": s.appId,
                "deviceId": kp.pkHex,
                "instanceId": s.instanceId,
                "appGrant": s.appGrant,
                "targetDeviceId": targetDeviceId,
                "expectedEpoch": expectedEpoch,
            ])
            guard (res["ok"] as? Bool) == true else {
                throw SwarmBridgeError(code: (res["error"] as? String) ?? "denied", message: "revoke failed: \(res["error"] ?? "denied")")
            }
            if let epoch = res["membership_epoch"] as? Int {
                s.membershipEpoch = epoch
                self.session = s
                savePersistedSession()
            }
            return ["membershipEpoch": s.membershipEpoch, "revokedDeviceId": targetDeviceId]

        case "recover":
            guard let accountId = (body["accountId"] as? String)?.nilIfEmpty,
                  let networkId = (body["networkId"] as? String)?.nilIfEmpty,
                  let recoveryKey = (body["accountRecoveryKey"] as? String)?.nilIfEmpty else {
                throw SwarmBridgeError(code: "denied", message: "accountId, networkId, and accountRecoveryKey are required")
            }
            let expectedEpoch = (body["expectedEpoch"] as? NSNumber)?.intValue ?? max(s.membershipEpoch, 1)
            let displayName = (body["displayName"] as? String)?.nilIfEmpty ?? s.displayName
            let res = try await postSignedDirectoryOp(s, kp, payload: [
                "op": "recover",
                "requestId": reqId,
                "accountId": accountId,
                "networkId": networkId,
                "recoveryKey": recoveryKey,
                "deviceId": kp.pkHex,
                "appId": s.appId,
                "instanceId": s.instanceId,
                "displayName": displayName,
                "expectedEpoch": expectedEpoch,
            ])
            guard (res["ok"] as? Bool) == true else {
                throw SwarmBridgeError(code: (res["error"] as? String) ?? "denied", message: "recover failed: \(res["error"] ?? "denied")")
            }
            let membership = (res["membership"] as? [String: Any]) ?? [:]
            let prevAccount = s.accountId
            let prevNetwork = s.networkId
            if !prevAccount.isEmpty && (prevAccount != accountId || prevNetwork != networkId) {
                retireActiveConnections(reason: "account_switched")
            }
            s.accountId = accountId
            s.networkId = networkId
            s.displayName = displayName
            s.appGrant = (res["app_grant"] as? String) ?? ""
            s.membershipEpoch = (membership["membershipEpoch"] as? Int) ?? max(expectedEpoch, 1)
            s.pendingJoinRequestId = nil
            self.session = s
            self.lastAccountState = "active"
            savePersistedSession()
            startEventsSubscriptionIfNeeded()
            return [
                "state": "active",
                "self": currentPrincipal()?.dictionary ?? [:],
                "membership": membership,
                "membershipEpoch": s.membershipEpoch,
            ]

        case "signOut":
            let confirm = (body["confirmRecoveryOrTransfer"] as? Bool) ?? false
            if !s.accountId.isEmpty {
                let res = try await postSignedDirectoryOp(s, kp, payload: [
                    "op": "sign_out",
                    "requestId": reqId,
                    "accountId": s.accountId,
                    "deviceId": kp.pkHex,
                    "confirmRecoveryOrTransfer": confirm,
                ])
                if (res["ok"] as? Bool) != true {
                    throw SwarmBridgeError(code: (res["error"] as? String) ?? "denied", message: "signOut failed: \(res["error"] ?? "denied")")
                }
            }
            retireActiveConnections(reason: "sign_out")
            s.accountId = ""
            s.networkId = ""
            s.appGrant = ""
            s.pendingJoinRequestId = nil
            self.session = s
            self.lastAccountState = "signed_out"
            clearPersistedSession()
            return ["signedOut": true]

        default:
            throw SwarmBridgeError(code: "denied", message: "Unknown account action: \(action)")
        }
    }

    // MARK: - Service Discovery (`snapshot` + `/v1/events`)

    private func handleWatch(_ input: Any?) async throws -> [String: Any] {
        try requireForeground()
        guard let body = input as? [String: Any],
              let service = body["service"] as? String,
              SwarmStreamTransport.allowedServices.contains(service) else {
            throw SwarmBridgeError(code: "denied", message: "Unsupported service watch")
        }
        let major = (body["major"] as? Int) ?? 1
        watchedServices.insert(service)
        startEventsSubscriptionIfNeeded()
        let routes = try await refreshServiceSnapshot(service: service, major: major)
        return ["service": service, "routes": routes]
    }

    private func requireForeground() throws {
        guard isForeground, !isShutdown, !Task.isCancelled else {
            throw SwarmBridgeError(code: "cancelled", message: "Swarm suspended")
        }
    }

    private func refreshServiceSnapshot(service: String, major: Int = 1) async throws -> [[String: Any]] {
        try requireForeground()
        let generation = lifecycle
        guard let s = session, let kp = keypair, !s.appGrant.isEmpty, !s.networkId.isEmpty else {
            throw SwarmBridgeError(code: "unavailable", message: "Swarm account not active")
        }
        var page = 0
        var snapshotId = ""
        var discovered: [DiscoveredOffer] = []
        let controller = networkState.relayAllowed ? transit : nil

        while true {
            var payload: [String: Any] = [
                "op": "snapshot",
                "networkId": s.networkId,
                "appId": s.appId,
                "deviceId": kp.pkHex,
                "instanceId": s.instanceId,
                "appGrant": s.appGrant,
                "service": service,
                "major": major,
                "pageSize": 64,
                "snapshotId": snapshotId,
                "page": page,
            ]
            await controller?.prepareSnapshot(&payload)
            guard generation == lifecycle, watchedServices.contains(service) else { throw CancellationError() }
            let res = try await postSignedDirectoryOp(s, kp, payload: payload)
            guard generation == lifecycle, watchedServices.contains(service) else { throw CancellationError() }
            guard (res["ok"] as? Bool) == true else {
                throw SwarmBridgeError(code: (res["error"] as? String) ?? "unavailable", message: "snapshot failed: \(res["error"] ?? "unavailable")")
            }
            snapshotId = (res["snapshotId"] as? String) ?? snapshotId
            if let items = res["items"] as? [[String: Any]] {
                for raw in items {
                    if var parsed = parseOffer(raw) {
                        if let ep = parsed.endpoints.first(where: { $0.path == "relay" }) {
                            parsed.transit = try controller?.route(page: res, key: parsed.offerKey.dictionary,
                                version: parsed.generation, revision: parsed.revision, endpoint: ep.address)
                        }
                        discovered.append(parsed)
                    }
                }
            }
            let next = (res["next"] as? String) ?? ""
            if next.isEmpty { break }
            page += 1
        }

        let policy = networkState
        let selected = try await Self.buildRoutesJson(offers: discovered, session: s, deviceId: kp.pkHex, networkState: policy)
        guard lifecycle == generation, watchedServices.contains(service),
              policy.lanAllowed == networkState.lanAllowed, policy.relayAllowed == networkState.relayAllowed else { throw CancellationError() }
        cachedOffersByService[service] = selected.offers
        let routes = selected.routes
        app?.send("swarm.watch.event", [
            "type": "snapshot",
            "service": service,
            "routes": routes,
        ])
        return routes
    }

    private func parseOffer(_ raw: [String: Any]) -> DiscoveredOffer? {
        guard let keyObj = raw["key"] as? [String: Any],
              let issuerId = keyObj["issuerId"] as? String,
              let accountId = keyObj["accountId"] as? String,
              let networkId = keyObj["networkId"] as? String,
              let appId = keyObj["appId"] as? String,
              let deviceId = keyObj["deviceId"] as? String,
              let instanceId = keyObj["instanceId"] as? String,
              let service = keyObj["service"] as? String,
              let offerId = keyObj["offerId"] as? String else {
            return nil
        }
        let offerKey = SwarmStreamTransport.OfferKey(
            issuerId: issuerId, accountId: accountId, networkId: networkId,
            appId: appId, deviceId: deviceId, instanceId: instanceId,
            service: service, offerId: offerId
        )
        let generation = (raw["generation"] as? Int) ?? 1
        let revision = (raw["revision"] as? String) ?? ""
        let major = (raw["major"] as? Int) ?? 1
        let expiresAt = (raw["expiresAt"] as? Double) ?? Double((raw["expiresAt"] as? Int) ?? 0)
        let features = (raw["features"] as? [String]) ?? []
        let onlineOnly = (raw["onlineOnly"] as? Bool) ?? false

        var metadata: [String: Any] = [:]
        if let metaStr = raw["opaqueMetadata"] as? String,
           let data = metaStr.data(using: .utf8),
           let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            metadata = parsed
        } else if let metaDict = raw["metadata"] as? [String: Any] {
            metadata = metaDict
        }

        var endpoints: [(path: String, address: String)] = []
        if let eps = raw["endpoints"] as? [[String: Any]] {
            for ep in eps {
                if let p = ep["path"] as? String, let addr = ep["address"] as? String, !addr.isEmpty {
                    endpoints.append((path: p, address: addr))
                }
            }
        }
        return DiscoveredOffer(
            offerKey: offerKey, generation: generation, revision: revision,
            major: major, expiresAt: expiresAt, features: features,
            metadata: metadata, endpoints: endpoints, onlineOnly: onlineOnly
        )
    }

    private nonisolated static func buildRoutesJson(offers: [DiscoveredOffer], session: PersistedSession, deviceId: String,
                                                    networkState: NetworkState) async throws -> (offers: [DiscoveredOffer], routes: [[String: Any]]) {
        let nowMs = Int(Date().timeIntervalSince1970 * 1000)
        var out: [[String: Any]] = []
        let publicOffers: [[String: Any]] = offers.map { off in
            [
                "id": off.offerKey.offerId,
                "service": off.offerKey.service,
                "instanceId": off.offerKey.instanceId,
                "deviceId": off.offerKey.deviceId,
                "revision": off.revision,
                "generation": off.generation,
                "major": off.major,
                "expiresAt": off.expiresAt,
                "features": off.features,
                "metadata": off.metadata,
            ]
        }
        if TandemCrypto.supportsNativeSelection && !offers.isEmpty {
            let config: [String: Any] = ["appId": session.appId, "issuerId": session.issuerId, "instanceId": session.instanceId,
                "deviceId": deviceId, "allowLan": networkState.lanAllowed, "allowRelay": networkState.relayAllowed,
                "allowOfflineDirect": networkState.offlineDirectAllowed, "allowUdp": false]
            var byKey: [[String: String]: Int] = [:]
            var selected = offers
            let eligible: [[String: Any]] = offers.enumerated().map { index, offer in
                let key = offer.offerKey.dictionary
                if let strings = key as? [String: String] { byKey[strings] = index }
                selected[index].endpoints = []
                return ["key": key, "generation": offer.generation, "revision": offer.revision, "expiresAt": offer.expiresAt,
                        "endpoints": offer.endpoints.map { ["path": $0.path, "address": $0.address] }]
            }
            for route in try TandemCrypto.selectRoutes(config: config, eligible: eligible) {
                guard let key = route["offerKey"] as? [String: String], let index = byKey[key],
                      let path = route["path"] as? String, let address = route["endpoint"] as? String else {
                    throw SwarmBridgeError(code: "unavailable", message: "Invalid Tandem route")
                }
                let endpoint = path == "relay" ? session.directoryUrl : address
                if path == "relay", selected[index].transit?.available == false { continue }
                selected[index].endpoints.append((path, endpoint))
                out.append(["offer": publicOffers[index], "path": path, "endpoint": endpoint,
                            "observedAt": route["observedAt"] ?? nowMs, "expiresAt": offers[index].expiresAt])
            }
            return (selected, out)
        }
        for (index, off) in offers.enumerated() {
            let offerDict = publicOffers[index]
            var hasRelay = false
            for ep in off.endpoints {
                if ep.path == "relay" { hasRelay = true }
                if ep.path == "lan" && !networkState.lanAllowed { continue }
                if ep.path == "relay" && !networkState.relayAllowed { continue }
                out.append([
                    "offer": offerDict,
                    "path": ep.path,
                    "endpoint": ep.path == "relay" ? session.directoryUrl : ep.address,
                    "observedAt": nowMs,
                    "expiresAt": off.expiresAt,
                ])
            }
            if !hasRelay && networkState.relayAllowed && !session.directoryUrl.isEmpty {
                out.append([
                    "offer": offerDict,
                    "path": "relay",
                    "endpoint": session.directoryUrl,
                    "observedAt": nowMs,
                    "expiresAt": off.expiresAt,
                ])
            }
        }
        return (offers, out)
    }

    private func makeTransitController() -> TandemTransit? {
        guard networkState.relayAllowed, let principal = currentPrincipal(), let kp = keypair else { return nil }
        return TandemCrypto.controller(principal.dictionary, seed: kp.seed, lan: networkState.lanAllowed)
    }

    private func startEventsSubscriptionIfNeeded() {
        guard eventsTask == nil, isForeground, !isShutdown,
              let initialSession = session, !initialSession.appGrant.isEmpty else {
            return
        }
        transit = makeTransitController()
        eventsTask = Task { [weak self] in
            var backoffNs: UInt64 = 1_000_000_000
            let maxBackoffNs: UInt64 = 15_000_000_000
            var attempt = 0
            while !Task.isCancelled {
                if attempt != 0 { self?.transit = self?.makeTransitController() }
                let controller = self?.transit
                let connParams: (URL, Data, Bool)? = await MainActor.run { [weak self] in
                    guard let self, !self.isShutdown, self.isForeground,
                          let s = self.session, let kp = self.keypair,
                          let principal = self.currentPrincipal(), !s.appGrant.isEmpty,
                          let wsUrl = SwarmStreamTransport.deriveEventsUrl(from: s.directoryUrl, principal: principal),
                          let authFrame = try? SwarmStreamTransport.buildWsAuthFrame(
                            role: "events",
                            principal: principal,
                            deviceSeed: kp.seed,
                            appGrant: s.appGrant,
                            sessionId: try controller?.sessionId() ?? ""
                          ) else {
                        return nil
                    }
                    return (wsUrl, authFrame, attempt > 0)
                }
                guard !Task.isCancelled, let (wsUrl, authFrame, isReconnect) = connParams else {
                    break
                }
                attempt += 1
                let task = URLSession.shared.webSocketTask(with: wsUrl)
                self?.eventsSocket = task
                task.resume()
                var opened = false
                do {
                    try await task.send(.string(String(decoding: authFrame, as: UTF8.self)))
                    try Task.checkCancellation()
                    opened = true
                    backoffNs = 1_000_000_000
                    if isReconnect {
                        await MainActor.run { [weak self] in
                            guard let self, !self.isShutdown else { return }
                            let services = Array(self.watchedServices)
                            if !services.isEmpty {
                                Task { @MainActor [weak self] in
                                    guard let self, !self.isShutdown else { return }
                                    for svc in services {
                                        _ = try? await self.refreshServiceSnapshot(service: svc)
                                    }
                                }
                            }
                        }
                    }
                    while !Task.isCancelled {
                        let msg = try await task.receive()
                        try Task.checkCancellation()
                        let text: String
                        switch msg {
                        case .string(let s): text = s
                        case .data(let d): text = String(decoding: d, as: UTF8.self)
                        @unknown default: continue
                        }
                        guard let data = text.data(using: .utf8),
                              let ev = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                              let type = ev["type"] as? String else { continue }
                        controller?.onEvent(ev)
                        await MainActor.run { [weak self] in
                            guard let self, !self.isShutdown, !Task.isCancelled else { return }
                            if type == "revoked" {
                                let revokedDev = (ev["revokedDeviceId"] as? String) ?? ""
                                if revokedDev == self.keypair?.pkHex {
                                    self.revokeCurrentSession()
                                } else {
                                    Task { @MainActor in
                                        for svc in self.watchedServices {
                                            _ = try? await self.refreshServiceSnapshot(service: svc)
                                        }
                                    }
                                }
                            } else if type == "directory_changed" {
                                Task { @MainActor in
                                    for svc in self.watchedServices {
                                        _ = try? await self.refreshServiceSnapshot(service: svc)
                                    }
                                }
                            }
                        }
                    }
                } catch {
                    // Disconnect or transient failure; fall through to bounded foreground backoff.
                    if !Task.isCancelled, task.closeCode.rawValue == 4003, self?.eventsSocket === task {
                        self?.revokeCurrentSession()
                    }
                }
                controller?.invalidate()
                task.cancel(with: .normalClosure, reason: nil)
                if Task.isCancelled { break }
                let shouldRetry = await MainActor.run { [weak self] in
                    guard let self, !self.isShutdown, self.isForeground,
                          let s = self.session, !s.appGrant.isEmpty else {
                        return false
                    }
                    return true
                }
                if !shouldRetry { break }
                let wait = opened ? 1_000_000_000 : backoffNs
                backoffNs = min(backoffNs * 2, maxBackoffNs)
                try? await Task.sleep(nanoseconds: wait)
            }
            await MainActor.run { [weak self] in
                guard !Task.isCancelled else { return }
                self?.eventsTask = nil
                self?.eventsSocket = nil
            }
        }
    }

    // MARK: - Encrypted Service Request & Stream Open

    private func buildServiceRequestSpec(from body: [String: Any], defaultMethod: String) throws -> SwarmStreamTransport.ServiceRequestSpec {
        try requireForeground()
        guard let s = session, let kp = keypair, let principal = currentPrincipal(), !s.appGrant.isEmpty else {
            if lastAccountState == "revoked" {
                throw SwarmBridgeError(code: "revoked", message: "Swarm device has been revoked")
            }
            throw SwarmBridgeError(code: "unavailable", message: "Swarm account not active")
        }
        guard let service = body["service"] as? String,
              let instanceId = body["instanceId"] as? String,
              let deviceId = body["deviceId"] as? String,
              let offerId = body["offerId"] as? String,
              let routePath = body["path"] as? String,
              let requestPath = body["requestPath"] as? String else {
            throw SwarmBridgeError(code: "denied", message: "Incomplete swarm request parameters")
        }

        // Look up authoritative offer metadata from discovered snapshot (never trust spoofed values)
        let matched = cachedOffersByService[service]?.first {
            $0.offerKey.offerId == offerId && $0.offerKey.deviceId == deviceId && $0.offerKey.instanceId == instanceId
        }
        let selected = matched?.endpoints.first(where: { $0.path == routePath })
        if TandemCrypto.supportsNativeSelection {
            guard let matched, selected != nil, matched.expiresAt <= 0 || matched.expiresAt > Date().timeIntervalSince1970 * 1000 else {
                throw SwarmBridgeError(code: "transportFailedBeforeDispatch", message: "No current Tandem route")
            }
        }
        let offerKey = matched?.offerKey ?? SwarmStreamTransport.OfferKey(
            issuerId: s.issuerId, accountId: s.accountId, networkId: s.networkId,
            appId: s.appId, deviceId: deviceId, instanceId: instanceId,
            service: service, offerId: offerId
        )
        let generation = matched?.generation ?? (body["generation"] as? Int) ?? 1
        let revision = matched?.revision ?? (body["revision"] as? String) ?? ""
        let endpoint: String
        if routePath == "relay" {
            endpoint = s.directoryUrl
        } else if let ep = selected?.address {
            endpoint = ep
        } else if let ep = (body["endpoint"] as? String)?.nilIfEmpty {
            endpoint = ep
        } else {
            throw SwarmBridgeError(code: "transportFailedBeforeDispatch", message: "No endpoint for route path \(routePath)")
        }

        if routePath == "lan" && !networkState.lanAllowed {
            throw SwarmBridgeError(code: "transportFailedBeforeDispatch", message: "LAN route disabled by policy")
        }
        if routePath == "relay" && !networkState.relayAllowed {
            throw SwarmBridgeError(code: "transportFailedBeforeDispatch", message: "Relay route disabled by policy")
        }
        if routePath == "relay", matched?.transit?.available == false {
            throw SwarmBridgeError(code: "transportFailedBeforeDispatch", message: "Tandem route retired")
        }

        let method = ((body["method"] as? String) ?? defaultMethod).uppercased()
        let headers = (body["headers"] as? [String: String]) ?? [:]
        var bodyData: Data?
        if let rawBody = body["body"] {
            if let str = rawBody as? String {
                bodyData = Data(str.utf8)
            } else if JSONSerialization.isValidJSONObject(rawBody) {
                bodyData = try JSONSerialization.data(withJSONObject: rawBody)
            }
        }

        return SwarmStreamTransport.ServiceRequestSpec(
            caller: principal,
            deviceSeed: kp.seed,
            callerGrant: s.appGrant,
            offerKey: offerKey,
            generation: generation,
            revision: revision,
            routePath: routePath,
            endpoint: endpoint,
            method: method,
            requestPath: requestPath,
            headers: headers,
            body: bodyData, traffic: traffic, transit: routePath == "relay" ? matched?.transit : nil
        )
    }

    private func handleRequest(_ input: Any?) async throws -> [String: Any] {
        guard let body = input as? [String: Any] else {
            throw SwarmBridgeError(code: "denied", message: "Invalid swarm.request payload")
        }
        let spec = try buildServiceRequestSpec(from: body, defaultMethod: "POST")
        let started = ProcessInfo.processInfo.systemUptime
        let response = try await SwarmStreamTransport.performServiceRequest(spec)
        guard spec.traffic === traffic else { throw CancellationError() }
        recordObserve(
            kind: "ready",
            service: spec.offerKey.service,
            path: spec.routePath,
            handshakeMs: response.handshakeMs,
            appBytesTx: response.appBytesTx,
            appBytesRx: response.appBytesRx,
            wireBytesTx: response.wireBytesTx,
            wireBytesRx: response.wireBytesRx,
            reason: "http_\(response.status)", durationMs: (ProcessInfo.processInfo.systemUptime - started) * 1000
        )
        let parsedBody: Any
        if response.bodyData.isEmpty {
            parsedBody = [String: Any]()
        } else if let json = try? JSONSerialization.jsonObject(with: response.bodyData) {
            parsedBody = json
        } else {
            parsedBody = String(decoding: response.bodyData, as: UTF8.self)
        }
        return [
            "status": response.status,
            "headers": response.headers,
            "body": parsedBody,
        ]
    }

    private func handleStreamOpen(_ input: Any?) throws -> [String: Any] {
        guard let body = input as? [String: Any],
              let streamId = body["streamId"] as? String, !streamId.isEmpty else {
            throw SwarmBridgeError(code: "denied", message: "Invalid swarm.stream.open payload")
        }
        let spec = try buildServiceRequestSpec(from: body, defaultMethod: "GET")
        try SwarmStreamTransport.validateServiceRequest(spec)

        activeStreams[streamId]?.task.cancel()
        let id = UUID()
        weak let weakSelf = self
        let task = Task {
            do {
                try await SwarmStreamTransport.openServiceStream(
                    spec,
                    onReady: {
                        Task { @MainActor in
                            guard weakSelf?.activeStreams[streamId]?.id == id else { return }
                            weakSelf?.recordObserve(kind: "ready", service: spec.offerKey.service, path: spec.routePath, handshakeMs: 0, appBytesTx: 0, appBytesRx: 0, wireBytesTx: 0, wireBytesRx: 0, reason: "stream_ready")
                            weakSelf?.app?.send("swarm.stream.event", ["streamId": streamId, "ready": true])
                        }
                    },
                    onEvent: { eventType, eventData in
                        Task { @MainActor in
                            guard weakSelf?.activeStreams[streamId]?.id == id else { return }
                            weakSelf?.app?.send("swarm.stream.event", [
                                "streamId": streamId,
                                "type": eventType,
                                "data": eventData,
                            ])
                        }
                    }
                )
                weakSelf?.finishStream(streamId, id, reason: "eof")
            } catch {
                weakSelf?.finishStream(streamId, id, reason: (error as? SwarmBridgeError)?.code ?? "closed")
            }
        }
        activeStreams[streamId] = (id, task)
        return ["streamId": streamId, "opened": true]
    }

    private func finishStream(_ streamId: String, _ id: UUID, reason: String) {
        guard activeStreams[streamId]?.id == id else { return }
        activeStreams.removeValue(forKey: streamId)
        app?.send("swarm.stream.closed", ["streamId": streamId, "reason": reason])
    }

    private func recordObserve(
        kind: String,
        service: String,
        path: String,
        handshakeMs: Int,
        appBytesTx: Int,
        appBytesRx: Int,
        wireBytesTx: Int,
        wireBytesRx: Int,
        reason: String, durationMs: Double = 0
    ) {
        observeSamples.append([
            "durationMs": durationMs,
            "kind": kind,
            "service": service,
            "path": path,
            "handshakeMs": handshakeMs,
            "appBytesTx": appBytesTx,
            "appBytesRx": appBytesRx,
            "wireBytesTx": wireBytesTx,
            "wireBytesRx": wireBytesRx,
            "reason": reason,
            "atMs": Int(Date().timeIntervalSince1970 * 1000),
        ])
        if observeSamples.count > 128 {
            observeSamples.removeFirst(observeSamples.count - 128)
        }
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
