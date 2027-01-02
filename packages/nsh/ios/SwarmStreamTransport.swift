import Foundation
import Network

struct SwarmBridgeError: LocalizedError {
    let code: String
    let message: String
    var errorDescription: String? { "\(code): \(message)" }
}

/// Real Tandem `tandem.network/1` in-app transport for iOS/macOS (Y1 / Y3 / T1–T6 / TN09 / TN10).
/// Implements:
/// - Authoritative Tandem directory HTTP RPC (`/v1/issuer`, `/v1/directory/op`)
/// - Encrypted `service-v1` stream open handshake (Ed25519 caller/target signatures + X25519 ephemeral kx)
/// - TDL1/TDP2 XChaCha20-Poly1305 authenticated frame transport over direct and relayed TCP (4-byte LE)
/// - Yuri HTTP-over-Stream binary framing (`packages/gateway/src/domains/swarm/network/framing.ts`)
/// Strictly zero VPN / zero TUN / zero PacketTunnel / zero system proxy configuration.
enum SwarmStreamTransport {
    static let allowedServices: Set<String> = [
        "catalog", "session", "workspace", "fleet", "config", "plugin",
        "provider", "usage", "worker", "folio", "desktop", "clipboard",
        "knowledge", "remote-desktop",
        "swarm.automation.source", "swarm.automation.worker"
    ]
    static let allowedMethods: Set<String> = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"]
    static let maxResponseBytes = 32 * 1024 * 1024
    static let maxFramePayloadBytes = 4 * 1024 * 1024
    static let maxChunkBytes = 60_000
    static let connectTimeoutSeconds: Double = 5.0

    static let forbiddenRequestHeaders: Set<String> = [
        "authorization", "host", "connection", "keep-alive", "proxy-authenticate",
        "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade",
        "content-length", "x-tandem-principal", "x-yuri-caller-principal",
        "x-yuri-principal", "x-yuri-verified-principal", "x-yuri-identity"
    ]

    // Yuri HTTP-over-Stream framing constants (framing.ts)
    private static let httpReqHead: UInt8 = 1
    private static let httpReqBody: UInt8 = 2
    private static let httpReqEnd: UInt8 = 3
    private static let httpResHead: UInt8 = 4
    private static let httpResBody: UInt8 = 5
    private static let httpResEnd: UInt8 = 6
    private static let httpErr: UInt8 = 7

    struct Principal {
        let issuerId: String
        let accountId: String
        let networkId: String
        let appId: String
        let deviceId: String
        let instanceId: String

        var dictionary: [String: Any] {
            [
                "issuerId": issuerId,
                "accountId": accountId,
                "networkId": networkId,
                "appId": appId,
                "deviceId": deviceId,
                "instanceId": instanceId,
            ]
        }
    }

    struct OfferKey {
        let issuerId: String
        let accountId: String
        let networkId: String
        let appId: String
        let deviceId: String
        let instanceId: String
        let service: String
        let offerId: String

        var canonical: String {
            "\(issuerId)|\(accountId)|\(networkId)|\(appId)|\(deviceId)|\(instanceId)|\(service)|\(offerId)"
        }

        var dictionary: [String: Any] {
            [
                "issuerId": issuerId,
                "accountId": accountId,
                "networkId": networkId,
                "appId": appId,
                "deviceId": deviceId,
                "instanceId": instanceId,
                "service": service,
                "offerId": offerId,
            ]
        }
    }

    final class Traffic: @unchecked Sendable {
        private let lock = NSLock()
        private let epoch = UUID().uuidString
        private var sent = 0, received = 0
        func add(sent: Int = 0, received: Int = 0) {
            lock.withLock { self.sent += sent; self.received += received }
        }
        func sample(active: Int) -> [String: Any] {
            lock.withLock { ["epoch": epoch, "at": ProcessInfo.processInfo.systemUptime * 1000,
                             "sent": sent, "received": received, "active": active] }
        }
    }

    struct ServiceRequestSpec {
        let caller: Principal
        let deviceSeed: Data
        let callerGrant: String
        let offerKey: OfferKey
        let generation: Int
        let revision: String
        let routePath: String
        let endpoint: String
        let method: String
        let requestPath: String
        let headers: [String: String]
        let body: Data?
        var traffic: Traffic? = nil
        var transit: TandemTransit.Route? = nil
    }

    struct ResponseValue {
        let status: Int
        let headers: [String: String]
        let bodyData: Data
        let handshakeMs: Int
        let appBytesTx: Int
        let appBytesRx: Int
        let wireBytesTx: Int
        let wireBytesRx: Int
    }

    // MARK: - Validation

    static func validateServiceRequest(_ spec: ServiceRequestSpec) throws {
        guard allowedServices.contains(spec.offerKey.service) else {
            throw SwarmBridgeError(code: "denied", message: "Service not allowed: \(spec.offerKey.service)")
        }
        guard allowedMethods.contains(spec.method) else {
            throw SwarmBridgeError(code: "denied", message: "Method not allowed: \(spec.method)")
        }
        let path = spec.requestPath
        guard path.hasPrefix("/"), !path.hasPrefix("//"), !path.contains("\\"),
              !path.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else {
            throw SwarmBridgeError(code: "denied", message: "Invalid request path")
        }
        let lower = path.lowercased()
        if lower.contains("/../") || lower.hasSuffix("/..") || lower.contains("%2e%2e") || lower.contains("%252e") {
            throw SwarmBridgeError(code: "denied", message: "Path traversal rejected")
        }
        for (key, value) in spec.headers {
            if forbiddenRequestHeaders.contains(key.lowercased()) {
                throw SwarmBridgeError(code: "denied", message: "Header not allowed: \(key)")
            }
            if key.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) ||
               value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) {
                throw SwarmBridgeError(code: "denied", message: "Invalid header characters")
            }
        }
        guard !spec.callerGrant.isEmpty else {
            throw SwarmBridgeError(code: "denied", message: "Missing Tandem app grant")
        }
        guard spec.offerKey.issuerId == spec.caller.issuerId,
              spec.offerKey.accountId == spec.caller.accountId,
              spec.offerKey.networkId == spec.caller.networkId,
              spec.offerKey.appId == spec.caller.appId else {
            throw SwarmBridgeError(code: "denied", message: "Cross-tenant or cross-app target rejected")
        }
    }

    // MARK: - Tandem Directory HTTP API

    static func deriveRelayUrl(from directoryUrl: String) -> String {
        guard var comps = URLComponents(string: directoryUrl) else { return directoryUrl }
        if comps.scheme == "https" { comps.scheme = "wss" }
        else if comps.scheme == "http" { comps.scheme = "ws" }
        let basePath = comps.path.hasSuffix("/") ? String(comps.path.dropLast()) : comps.path
        comps.path = basePath + "/v1/relay/service-v1"
        return comps.string ?? directoryUrl
    }

    static func deriveEventsUrl(from directoryUrl: String, principal: Principal) -> URL? {
        guard var comps = URLComponents(string: directoryUrl) else { return nil }
        if comps.scheme == "https" { comps.scheme = "wss" }
        else if comps.scheme == "http" { comps.scheme = "ws" }
        let basePath = comps.path.hasSuffix("/") ? String(comps.path.dropLast()) : comps.path
        comps.path = basePath + "/v1/events"
        comps.queryItems = nil
        return comps.url
    }

    static func buildWsAuthFrame(
        role: String,
        principal: Principal,
        deviceSeed: Data,
        appGrant: String,
        sessionId: String = "",
        targetDeviceId: String = "",
        targetInstanceId: String = ""
    ) throws -> Data {
        let ts = Int(Date().timeIntervalSince1970 * 1000)
        let nonce = TandemCrypto.randomHex(16)
        let canonical = "Tandem/ws-auth/v1|\(role)|\(principal.issuerId)|\(principal.accountId)|\(principal.networkId)|\(principal.appId)|\(principal.deviceId)|\(principal.instanceId)|\(sessionId)|\(targetDeviceId)|\(targetInstanceId)|\(ts)|\(nonce)"
        let sigHex = try TandemCrypto.signHex(seed: deviceSeed, message: canonical)
        let frame: [String: Any] = [
            "type": "auth",
            "v": 1,
            "role": role,
            "issuerId": principal.issuerId,
            "accountId": principal.accountId,
            "networkId": principal.networkId,
            "appId": principal.appId,
            "deviceId": principal.deviceId,
            "instanceId": principal.instanceId,
            "appGrant": appGrant,
            "sessionId": sessionId,
            "targetDeviceId": targetDeviceId,
            "targetInstanceId": targetInstanceId,
            "timestamp": ts,
            "nonce": nonce,
            "sigHex": sigHex,
        ]
        return try JSONSerialization.data(withJSONObject: frame)
    }

    static func fetchIssuerInfo(directoryUrl: String) async throws -> [String: Any] {
        let trimmed = directoryUrl.hasSuffix("/") ? String(directoryUrl.dropLast()) : directoryUrl
        guard let url = URL(string: "\(trimmed)/v1/issuer") else {
            throw SwarmBridgeError(code: "unavailable", message: "Invalid directory URL")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = connectTimeoutSeconds
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await URLSession.shared.data(for: req)
        } catch {
            throw SwarmBridgeError(code: "unavailable", message: "Directory unreachable: \(error.localizedDescription)")
        }
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw SwarmBridgeError(code: "unavailable", message: "Directory issuer HTTP error")
        }
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw SwarmBridgeError(code: "unavailable", message: "Invalid issuer JSON")
        }
        return obj
    }

    static func postDirectoryOp(
        directoryUrl: String,
        issuerId: String,
        deviceId: String,
        deviceSeed: Data,
        payload: [String: Any]
    ) async throws -> [String: Any] {
        try await directoryResponse(directoryUrl: directoryUrl, issuerId: issuerId, deviceId: deviceId,
                                    deviceSeed: deviceSeed, payload: payload).value
    }

    private static func directoryResponse(directoryUrl: String, issuerId: String, deviceId: String, deviceSeed: Data,
                                          payload: [String: Any]) async throws -> (value: [String: Any], bytes: Data) {
        let trimmed = directoryUrl.hasSuffix("/") ? String(directoryUrl.dropLast()) : directoryUrl
        guard let url = URL(string: "\(trimmed)/v1/directory/op") else {
            throw SwarmBridgeError(code: "unavailable", message: "Invalid directory URL")
        }
        let bodyData = try JSONSerialization.data(withJSONObject: payload)
        let ts = String(Int(Date().timeIntervalSince1970 * 1000))
        let nonce = TandemCrypto.randomHex(16)
        let bodyHash = TandemCrypto.sha256Hex(bodyData)
        let canonical = "Tandem/http-auth/v1|POST|/v1/directory/op|\(issuerId)|\(deviceId)|\(ts)|\(nonce)|\(bodyHash)"
        let sigHex = try TandemCrypto.signHex(seed: deviceSeed, message: canonical)

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 15.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("1", forHTTPHeaderField: "X-Tandem-Auth-Version")
        req.setValue(deviceId, forHTTPHeaderField: "X-Tandem-Device-Id")
        req.setValue(ts, forHTTPHeaderField: "X-Tandem-Timestamp")
        req.setValue(nonce, forHTTPHeaderField: "X-Tandem-Nonce")
        req.setValue(sigHex, forHTTPHeaderField: "X-Tandem-Signature")
        req.httpBody = bodyData
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await URLSession.shared.data(for: req)
        } catch {
            throw SwarmBridgeError(code: "unavailable", message: "Directory request failed: \(error.localizedDescription)")
        }
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if !(200..<300).contains(code) {
            if code == 409,
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               (obj["error"] as? String) != nil {
                return (obj, data)
            }
            if code == 401 || code == 403 {
                throw SwarmBridgeError(code: "denied", message: "Directory auth HTTP \(code)")
            }
            throw SwarmBridgeError(code: "unavailable", message: "Directory HTTP \(code)")
        }
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw SwarmBridgeError(code: "unavailable", message: "Malformed directory response")
        }
        return (obj, data)
    }

    // MARK: - Framed Leg Abstraction (Tandem TCP)

    fileprivate protocol FramedLeg: AnyObject {
        func cancelIO()
        func sendFrame(_ frame: Data) async throws
        func receiveFrame() async throws -> Data?
        func close()
    }

    private final class TcpFramedLeg: FramedLeg, @unchecked Sendable {
        var admission: TandemTransit.Admission?
        private let connection: NWConnection
        private var buffer = Data()
        private let decoder = TandemCrypto.RecordDecoder(.tcp)
        private var closed = false

        init(connection: NWConnection) {
            self.connection = connection
        }

        func sendFrame(_ frame: Data) async throws {
            guard !closed else {
                throw SwarmBridgeError(code: "delivery_unknown", message: "TCP leg closed")
            }
            let packet = try TandemCrypto.encodeRecord(.tcp, frame)
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                connection.send(content: packet, completion: .contentProcessed { error in
                    if let error {
                        cont.resume(throwing: SwarmBridgeError(code: "delivery_unknown", message: error.localizedDescription))
                    } else {
                        cont.resume(returning: ())
                    }
                })
            }
        }

        private func readMore() async throws -> Bool {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Bool, Error>) in
                connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, error in
                    if let data, !data.isEmpty {
                        self.buffer.append(data)
                        cont.resume(returning: true)
                    } else if let error {
                        cont.resume(throwing: SwarmBridgeError(code: "delivery_unknown", message: error.localizedDescription))
                    } else if isComplete {
                        cont.resume(returning: false)
                    } else {
                        cont.resume(returning: true)
                    }
                }
            }
        }

        func receivePrefix(_ count: Int) async throws -> Data {
            while buffer.count < count {
                guard try await readMore() else { throw SwarmBridgeError(code: "transportFailedBeforeDispatch", message: "Link closed") }
            }
            let result = Data(buffer.prefix(count))
            buffer.removeFirst(count)
            return result
        }

        func receiveFrame() async throws -> Data? {
            while true {
                if let record = try decoder.next(&buffer) { return record.payload }
                guard try await readMore() else { try decoder.finish(); return nil }
            }
        }

        func cancelIO() { connection.cancel() }

        func close() {
            guard !closed else { return }
            closed = true
            connection.cancel()
        }
    }

    // MARK: - Dialing & Handshake (`service-v1`)

    private static func parseHostPort(_ endpoint: String) -> (String, UInt16)? {
        let addr = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        if let url = URL(string: addr), let h = url.host, let p = url.port {
            return (h, UInt16(p))
        }
        if addr.hasPrefix("[") {
            guard let closeIdx = addr.firstIndex(of: "]") else { return nil }
            let host = String(addr[addr.index(after: addr.startIndex)..<closeIdx])
            let rest = addr[addr.index(after: closeIdx)...]
            guard rest.hasPrefix(":"), let port = UInt16(rest.dropFirst()) else { return nil }
            return (host, port)
        }
        guard let colon = addr.lastIndex(of: ":") else { return nil }
        let host = String(addr[..<colon])
        guard !host.isEmpty, let port = UInt16(addr[addr.index(after: colon)...]) else { return nil }
        return (host, port)
    }

    private static func dialLeg(spec: ServiceRequestSpec) async throws -> TcpFramedLeg {
        try Task.checkCancellation()
        let host: String
        let nwPort: NWEndpoint.Port
        var link: [String: Any]?
        var admission: TandemTransit.Admission?
        if spec.routePath == "relay" {
            var payload = spec.caller.dictionary
            payload["op"] = "open_link"
            payload["appGrant"] = spec.callerGrant
            payload["targetDeviceId"] = spec.offerKey.deviceId
            payload["targetInstanceId"] = spec.offerKey.instanceId
            try spec.transit?.prepareOpen(&payload)
            let (match, bytes) = try await directoryResponse(directoryUrl: spec.endpoint, issuerId: spec.caller.issuerId,
                deviceId: spec.caller.deviceId, deviceSeed: spec.deviceSeed, payload: payload)
            if let route = spec.transit {
                let permit = try route.admit(bytes)
                guard let endpoint = NWEndpoint.Port(rawValue: permit.port) else { throw TandemTransit.Failure.denied }
                admission = permit
                host = permit.host
                nwPort = endpoint
            } else {
                guard match["ok"] as? Bool == true, let name = URL(string: spec.endpoint)?.host,
                      let port = match["port"] as? Int, let valid = UInt16(exactly: port), valid > 0,
                      let endpoint = NWEndpoint.Port(rawValue: valid) else {
                    throw SwarmBridgeError(code: match["error"] as? String ?? "unavailable", message: "Link unavailable")
                }
                link = match
                host = name
                nwPort = endpoint
            }
        } else {
            guard let (name, port) = parseHostPort(spec.endpoint), let endpoint = NWEndpoint.Port(rawValue: port) else {
                throw SwarmBridgeError(code: "transportFailedBeforeDispatch", message: "Invalid direct endpoint")
            }
            host = name
            nwPort = endpoint
        }
        try Task.checkCancellation()
        try admission?.check()
        let connection = NWConnection(host: NWEndpoint.Host(host), port: nwPort, using: .tcp)
        let queue = DispatchQueue(label: "yuri.nsh.tandem.tcp.\(UUID().uuidString)")
        try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                var settled = false
                let finish: (Result<Void, Error>) -> Void = { result in
                    guard !settled else { return }
                    settled = true
                    cont.resume(with: result)
                }
                connection.stateUpdateHandler = { state in
                    switch state {
                    case .ready:
                        finish(.success(()))
                    case .waiting(let error):
                        connection.cancel()
                        finish(.failure(SwarmBridgeError(code: "transportFailedBeforeDispatch", message: error.localizedDescription)))
                    case .failed(let error):
                        finish(.failure(SwarmBridgeError(code: "transportFailedBeforeDispatch", message: error.localizedDescription)))
                    case .cancelled:
                        finish(.failure(SwarmBridgeError(code: "cancelled", message: "Connection cancelled before ready")))
                    default:
                        break
                    }
                }
                connection.start(queue: queue)
                queue.asyncAfter(deadline: .now() + connectTimeoutSeconds) {
                    if !settled {
                        connection.cancel()
                        finish(.failure(SwarmBridgeError(code: "transportFailedBeforeDispatch", message: "Direct connect timeout")))
                    }
                }
            }
        }, onCancel: {
            connection.cancel()
        })
        let leg = TcpFramedLeg(connection: connection)
        if let admission {
            let deadline = DispatchWorkItem { connection.cancel() }
            queue.asyncAfter(deadline: .now() + admission.timeout(connectTimeoutSeconds), execute: deadline)
            defer { deadline.cancel() }
            do {
                try await withTaskCancellationHandler(operation: {
                    try admission.check()
                    try await leg.sendFrame(admission.attach)
                    guard let reply = try await leg.receiveFrame() else { throw TandemTransit.Failure.unavailable }
                    try admission.accept(reply)
                    leg.admission = admission
                }, onCancel: { connection.cancel() })
            } catch { leg.close(); throw error }
        }
        if let link {
            let deadline = DispatchWorkItem { connection.cancel() }
            queue.asyncAfter(deadline: .now() + connectTimeoutSeconds, execute: deadline)
            defer { deadline.cancel() }
            do {
                try await withTaskCancellationHandler(operation: {
                    let challenge = try await leg.receivePrefix(32)
                    try await leg.sendFrame(TandemCrypto.serviceJoin(seed: spec.deviceSeed, peer: spec.offerKey.deviceId, challenge: challenge, match: link))
                    guard try await leg.receivePrefix(1) == Data([50]) else {
                        throw SwarmBridgeError(code: "denied", message: "Link match rejected")
                    }
                }, onCancel: { connection.cancel() })
            } catch { leg.close(); throw error }
        }
        return leg
    }

    private struct EstablishedStream {
        let leg: FramedLeg
        let streamId: String
        let rxKey: Data
        let txKey: Data
        let handshakeMs: Int
    }

    private static func establishEncryptedStream(_ spec: ServiceRequestSpec) async throws -> EstablishedStream {
        let start = Date()
        let openId = "open-\(Int(Date().timeIntervalSince1970 * 1000))-\(TandemCrypto.randomHex(4))"
        let streamId = "str-\(openId)"
        let leg: TcpFramedLeg
        do {
            if let route = spec.transit {
                leg = try await route.open { candidate in
                    var attempt = spec
                    attempt.transit = candidate
                    do { return try await dialLeg(spec: attempt) }
                    catch let error as SwarmBridgeError where error.code == "transportFailedBeforeDispatch" {
                        throw TandemTransit.Failure.unavailable
                    }
                }
            } else {
                leg = try await dialLeg(spec: spec)
            }
        }
        catch TandemTransit.Failure.denied { throw SwarmBridgeError(code: "denied", message: "Tandem admission rejected") }
        catch TandemTransit.Failure.unavailable { throw SwarmBridgeError(code: "transportFailedBeforeDispatch", message: "Tandem admission unavailable") }

        do {
            try Task.checkCancellation()
            let eph = TandemCrypto.generateEphemeral()
            let purpose = "yuri.\(spec.offerKey.service)"
            let canonical = spec.offerKey.canonical
            let signBody = "Tandem/service-v1|\(openId)|\(streamId)|\(canonical)|\(spec.generation)|\(spec.revision)|\(purpose)|\(eph.pkHex)"
            let sigHex = try TandemCrypto.signHex(seed: spec.deviceSeed, message: signBody)

            // Send `open` handshake with ZERO business payload!
            let helloObj: [String: Any] = [
                "v": 1,
                "scope": "service-v1",
                "mode": "open",
                "openId": openId,
                "streamId": streamId,
                "offerKey": spec.offerKey.dictionary,
                "generation": spec.generation,
                "revision": spec.revision,
                "purpose": purpose,
                "callerGrant": spec.callerGrant,
                "caller": spec.caller.dictionary,
                "ephPkHex": eph.pkHex,
                "sigHex": sigHex,
            ]
            let encoded = try JSONSerialization.data(withJSONObject: helloObj)
            let helloBytes = try leg.admission?.sealHello(encoded) ?? encoded
            do {
                try await leg.sendFrame(helloBytes)
            } catch {
                throw SwarmBridgeError(code: "transportFailedBeforeDispatch", message: "Handshake send failed")
            }

            let ready = try await withTaskCancellationHandler(operation: { try await leg.receiveFrame() }, onCancel: { leg.cancelIO() })
            guard let replyData = ready,
                  let reply = (try? JSONSerialization.jsonObject(with: replyData)) as? [String: Any] else {
                throw SwarmBridgeError(code: "transportFailedBeforeDispatch", message: "Closed before ready")
            }
            if (reply["ok"] as? Bool) != true {
                let code = (reply["code"] as? String) ?? "denied"
                let reason = (reply["reason"] as? String) ?? code
                throw SwarmBridgeError(code: code, message: "Target rejected open: \(reason)")
            }

            let peerEphPkHex = (reply["ephPkHex"] as? String) ?? ""
            let peerSigHex = (reply["sigHex"] as? String) ?? ""
            let replyBody = "Tandem/service-v1/ready|\(openId)|\(streamId)|\(canonical)|\(spec.generation)|\(spec.revision)|\(eph.pkHex)|\(peerEphPkHex)"
            guard TandemCrypto.verifyHex(pkHex: spec.offerKey.deviceId, message: replyBody, sigHex: peerSigHex) else {
                throw SwarmBridgeError(code: "denied", message: "Target ready signature verification failed")
            }

            let kx = try TandemCrypto.deriveClientSessionKeys(local: eph, peerPkHex: peerEphPkHex)
            try leg.admission?.check()
            let ms = max(0, Int(Date().timeIntervalSince(start) * 1000))
            return EstablishedStream(leg: leg, streamId: streamId, rxKey: kx.rxKey, txKey: kx.txKey, handshakeMs: ms)
        } catch {
            leg.close()
            throw error
        }
    }

    // MARK: - Yuri HTTP-over-Stream Framing (framing.ts)

    private static func encodeHttpFrame(type: UInt8, seq: UInt16, payload: Data) throws -> Data {
        try TandemCrypto.encodeRecord(.service, payload, kind: type, seq: seq)
    }

    struct DecodedHttpFrame {
        let type: UInt8
        let payload: Data
    }

    final class EncryptedHttpStreamReader {
        private let leg: FramedLeg
        private let rxKey: Data
        private var stash = Data()
        private var remoteFin = false
        private let decoder = TandemCrypto.RecordDecoder(.service)
        private var expectedWireSeq: UInt64 = 1
        var wireBytesRx = 0
        var appBytesRx = 0

        private let traffic: Traffic?
        fileprivate init(leg: FramedLeg, rxKey: Data, traffic: Traffic?) {
            self.traffic = traffic
            self.leg = leg
            self.rxKey = rxKey
        }

        func close() { leg.close() }

        private func pullChunk() async throws -> Bool {
            while !remoteFin {
                guard let wire = try await leg.receiveFrame() else {
                    remoteFin = true
                    return false
                }
                wireBytesRx += wire.count
                let frame = try TandemCrypto.openTdl1Frame(rxKey: rxKey, wire: wire)
                guard frame.streamId == 1, frame.seq == expectedWireSeq else {
                    throw SwarmBridgeError(code: "delivery_unknown", message: "Invalid stream sequence")
                }
                expectedWireSeq &+= 1
                if frame.kind == TandemCrypto.tdp2Data {
                    if !frame.payload.isEmpty {
                        traffic?.add(received: frame.payload.count)
                        appBytesRx += frame.payload.count
                        stash = frame.payload
                        return true
                    }
                } else if frame.kind == TandemCrypto.tdp2Fin {
                    remoteFin = true
                    return false
                } else if frame.kind == TandemCrypto.tdp2Reset {
                    remoteFin = true
                    let reason = String(data: frame.payload, encoding: .utf8) ?? "reset"
                    if reason == "revoked" {
                        throw SwarmBridgeError(code: "revoked", message: "Stream reset: revoked")
                    }
                    throw SwarmBridgeError(code: "delivery_unknown", message: "Stream reset: \(reason)")
                }
            }
            return false
        }

        func nextFrame() async throws -> DecodedHttpFrame? {
            while true {
                if let record = try decoder.next(&stash) {
                    return DecodedHttpFrame(type: record.kind, payload: record.payload)
                }
                guard try await pullChunk() else { try decoder.finish(); return nil }
            }
        }
    }

    static func openResponseStream(_ spec: ServiceRequestSpec) async throws -> EncryptedHttpStreamReader {
        try validateServiceRequest(spec)
        let stream = try await establishEncryptedStream(spec)
        do {
            _ = try await dispatchHttpRequest(stream: stream, spec: spec)
            return EncryptedHttpStreamReader(leg: stream.leg, rxKey: stream.rxKey, traffic: spec.traffic)
        } catch { stream.leg.close(); throw error }
    }

    private static func sendEncryptedBytes(
        leg: FramedLeg,
        txKey: Data,
        txSeq: inout UInt64,
        data: Data,
        wireBytesTx: inout Int,
        appBytesTx: inout Int, traffic: Traffic?
    ) async throws {
        var offset = 0
        while offset < data.count {
            let end = min(offset + maxChunkBytes, data.count)
            let slice = Data(data[offset..<end])
            let wire = try TandemCrypto.sealTdl1Frame(txKey: txKey, kind: TandemCrypto.tdp2Data, streamId: 1, seq: txSeq, payload: slice)
            txSeq += 1
            wireBytesTx += wire.count
            appBytesTx += slice.count
            try await leg.sendFrame(wire)
            traffic?.add(sent: slice.count)
            offset = end
        }
    }

    private static func dispatchHttpRequest(
        stream: EstablishedStream,
        spec: ServiceRequestSpec
    ) async throws -> (appBytesTx: Int, wireBytesTx: Int) {
        var headerTuples: [[String]] = []
        var hasContentType = false
        for (k, v) in spec.headers {
            if k.lowercased() == "content-type" { hasContentType = true }
            headerTuples.append([k, v])
        }
        if spec.body != nil && !hasContentType {
            headerTuples.append(["content-type", "application/json"])
        }
        let reqHeadObj: [String: Any] = [
            "method": spec.method,
            "path": spec.requestPath,
            "headers": headerTuples,
        ]
        let reqHeadPayload = try JSONSerialization.data(withJSONObject: reqHeadObj)

        var txSeq: UInt64 = 1
        var httpSeq: UInt16 = 0
        var wireBytesTx = 0
        var appBytesTx = 0

        let headFrame = try encodeHttpFrame(type: httpReqHead, seq: httpSeq, payload: reqHeadPayload)
        httpSeq &+= 1
        try await sendEncryptedBytes(leg: stream.leg, txKey: stream.txKey, txSeq: &txSeq, data: headFrame, wireBytesTx: &wireBytesTx, appBytesTx: &appBytesTx, traffic: spec.traffic)

        if let body = spec.body, !body.isEmpty {
            var off = 0
            while off < body.count {
                let end = min(off + maxChunkBytes, body.count)
                let bodyFrame = try encodeHttpFrame(type: httpReqBody, seq: httpSeq, payload: Data(body[off..<end]))
                httpSeq &+= 1
                try await sendEncryptedBytes(leg: stream.leg, txKey: stream.txKey, txSeq: &txSeq, data: bodyFrame, wireBytesTx: &wireBytesTx, appBytesTx: &appBytesTx, traffic: spec.traffic)
                off = end
            }
        }

        let endFrame = try encodeHttpFrame(type: httpReqEnd, seq: httpSeq, payload: Data())
        try await sendEncryptedBytes(leg: stream.leg, txKey: stream.txKey, txSeq: &txSeq, data: endFrame, wireBytesTx: &wireBytesTx, appBytesTx: &appBytesTx, traffic: spec.traffic)

        let finWire = try TandemCrypto.sealTdl1Frame(txKey: stream.txKey, kind: TandemCrypto.tdp2Fin, streamId: 1, seq: txSeq, payload: Data())
        wireBytesTx += finWire.count
        try await stream.leg.sendFrame(finWire)
        return (appBytesTx, wireBytesTx)
    }

    private static func parseHeadersFromResponseHead(_ obj: [String: Any]) -> [String: String] {
        var out: [String: String] = [:]
        if let tuples = obj["headers"] as? [[Any]] {
            for t in tuples where t.count >= 2 {
                if let k = t[0] as? String, let v = t[1] as? String {
                    out[k.lowercased()] = v
                }
            }
        }
        return out
    }

    private static func parseErrorFrame(_ payload: Data) -> SwarmBridgeError {
        if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any] {
            let code = (obj["code"] as? String) ?? "delivery_unknown"
            let msg = (obj["message"] as? String) ?? "Remote stream error"
            return SwarmBridgeError(code: code, message: msg)
        }
        return SwarmBridgeError(code: "delivery_unknown", message: "Remote stream error")
    }

    // MARK: - Public Encrypted Service Request & Streaming SSE

    static func performServiceRequest(_ spec: ServiceRequestSpec) async throws -> ResponseValue {
        try validateServiceRequest(spec)
        let stream = try await establishEncryptedStream(spec)
        defer { stream.leg.close() }

        let (appTx, wireTx) = try await dispatchHttpRequest(stream: stream, spec: spec)
        let reader = EncryptedHttpStreamReader(leg: stream.leg, rxKey: stream.rxKey, traffic: spec.traffic)

        guard let first = try await reader.nextFrame() else {
            throw SwarmBridgeError(code: "delivery_unknown", message: "Stream closed before response headers")
        }
        if first.type == httpErr {
            throw parseErrorFrame(first.payload)
        }
        guard first.type == httpResHead,
              let headObj = (try? JSONSerialization.jsonObject(with: first.payload)) as? [String: Any] else {
            throw SwarmBridgeError(code: "delivery_unknown", message: "Expected RES_HEAD frame")
        }
        let status = (headObj["status"] as? Int) ?? 500
        let headers = parseHeadersFromResponseHead(headObj)

        var bodyData = Data()
        if status != 204 && status != 304 {
            while let frame = try await reader.nextFrame() {
                if frame.type == httpResBody {
                    if bodyData.count + frame.payload.count > maxResponseBytes {
                        throw SwarmBridgeError(code: "delivery_unknown", message: "Response exceeded size limit")
                    }
                    bodyData.append(frame.payload)
                } else if frame.type == httpResEnd {
                    break
                } else if frame.type == httpErr {
                    throw parseErrorFrame(frame.payload)
                }
            }
        }
        return ResponseValue(
            status: status,
            headers: headers,
            bodyData: bodyData,
            handshakeMs: stream.handshakeMs,
            appBytesTx: appTx,
            appBytesRx: reader.appBytesRx,
            wireBytesTx: wireTx,
            wireBytesRx: reader.wireBytesRx
        )
    }

    static func openServiceStream(
        _ spec: ServiceRequestSpec,
        onReady: @escaping @Sendable () -> Void,
        onEvent: @escaping @Sendable (String, [String: Any]) -> Void
    ) async throws {
        try Task.checkCancellation()
        try validateServiceRequest(spec)
        let stream = try await establishEncryptedStream(spec)
        defer { stream.leg.close() }
        try await withTaskCancellationHandler(operation: {
            try Task.checkCancellation()
            try await readEvents(stream, spec, onReady, onEvent)
        }, onCancel: { stream.leg.cancelIO() })
    }

    private static func readEvents(_ stream: EstablishedStream, _ spec: ServiceRequestSpec,
                                   _ onReady: @Sendable () -> Void, _ onEvent: @Sendable (String, [String: Any]) -> Void) async throws {
        _ = try await dispatchHttpRequest(stream: stream, spec: spec)
        let reader = EncryptedHttpStreamReader(leg: stream.leg, rxKey: stream.rxKey, traffic: spec.traffic)

        guard let first = try await reader.nextFrame() else {
            throw SwarmBridgeError(code: "delivery_unknown", message: "Stream closed before SSE headers")
        }
        if first.type == httpErr {
            throw parseErrorFrame(first.payload)
        }
        guard first.type == httpResHead,
              let headObj = (try? JSONSerialization.jsonObject(with: first.payload)) as? [String: Any] else {
            throw SwarmBridgeError(code: "delivery_unknown", message: "Expected RES_HEAD for SSE stream")
        }
        let status = (headObj["status"] as? Int) ?? 500
        if status == 401 || status == 403 {
            throw SwarmBridgeError(code: "denied", message: "SSE HTTP \(status)")
        }
        if status == 410 {
            throw SwarmBridgeError(code: "revoked", message: "SSE HTTP 410")
        }
        guard (200..<300).contains(status) else {
            throw SwarmBridgeError(code: "unavailable", message: "SSE HTTP \(status)")
        }

        onReady()

        var sseBuffer = ""
        var currentEvent = "message"
        var currentEventId: String?
        var dataLines: [String] = []

        func flushEvent() {
            guard !dataLines.isEmpty else { currentEvent = "message"; currentEventId = nil; return }
            let joined = dataLines.joined(separator: "\n")
            dataLines.removeAll()
            let evType = currentEvent
            let evId = currentEventId
            currentEvent = "message"
            currentEventId = nil
            var payload: [String: Any]
            if let d = joined.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
                payload = obj
            } else {
                payload = ["raw": joined]
            }
            if let evId, !evId.isEmpty, payload["_sseId"] == nil {
                payload["_sseId"] = evId
            }
            onEvent(evType, payload)
        }

        while let frame = try await reader.nextFrame() {
            if Task.isCancelled { break }
            if frame.type == httpResBody {
                let text = String(decoding: frame.payload, as: UTF8.self)
                sseBuffer += text
                while let nlRange = sseBuffer.range(of: "\n") {
                    var line = String(sseBuffer[..<nlRange.lowerBound])
                    sseBuffer.removeSubrange(..<nlRange.upperBound)
                    if line.hasSuffix("\r") { line.removeLast() }
                    if line.isEmpty {
                        flushEvent()
                    } else if line.hasPrefix("event:") {
                        currentEvent = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                    } else if line.hasPrefix("id:") {
                        currentEventId = line.dropFirst(3).trimmingCharacters(in: .whitespaces)
                    } else if line.hasPrefix("data:") {
                        dataLines.append(line.dropFirst(5).trimmingCharacters(in: .whitespaces))
                    }
                }
            } else if frame.type == httpResEnd {
                flushEvent()
                break
            } else if frame.type == httpErr {
                throw parseErrorFrame(frame.payload)
            }
        }
    }
}
