import Foundation
import Network

/// Credential snapshot provided by the app's Tandem/Swarm bridge for remote desktop sessions.
struct SwarmRemoteDesktopCredential {
    let caller: SwarmStreamTransport.Principal
    let deviceSeed: Data
    let callerGrant: String
    let relayUrl: String
    let allowLan: Bool
    let allowRelay: Bool
}

struct SwarmRemoteDesktopEndpoint: Equatable {
    let path: String
    let address: String
}

struct SwarmRemoteDesktopTarget {
    let deviceId: String
    let instanceId: String
    let offerId: String
    let revision: String
    let generation: Int
    let name: String
    let endpoints: [SwarmRemoteDesktopEndpoint]
}

/// Standalone iOS Swarm remote desktop transport over Tandem `service-v1` + `yrd-v1` binary framing.
/// Reuses `SwarmStreamTransport.performServiceRequest` for control RPCs (`capability`, `sessions`,
/// `input`, `DELETE`) and `TandemCrypto` for encrypted Direct TCP / Relay binary `yrd-v1` streaming,
/// returning a standard `RemoteDesktopTransport` consumed directly by `RemoteDesktopBridge`.
/// Strictly zero VPN / zero TUN / zero legacy pairing.
enum SwarmRemoteDesktopTransport {
    static let yrdFrameJson: UInt8 = 0x01
    static let yrdFrameBinary: UInt8 = 0x02
    static let maxSignalBytes = 96 * 1024
    static let maxFrameBytes = 1024 * 1024

    private static let httpFrameVersion: UInt8 = 1
    private static let httpReqHead: UInt8 = 1
    private static let httpReqEnd: UInt8 = 3
    private static let httpResHead: UInt8 = 4
    private static let httpResBody: UInt8 = 5
    private static let httpResEnd: UInt8 = 6
    private static let httpErr: UInt8 = 7
    private static let connectTimeoutSeconds: Double = 5.0

    static func isValidIdPart(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 512,
              value.trimmingCharacters(in: .whitespacesAndNewlines) == value else {
            return false
        }
        for scalar in value.unicodeScalars {
            let v = scalar.value
            if v <= 0x20 || v == 0x7f { return false }
            if scalar == "/" || scalar == "\\" || scalar == "?" || scalar == "#" { return false }
        }
        return true
    }

    static func parseTarget(_ raw: Any?) -> SwarmRemoteDesktopTarget? {
        guard let dict = raw as? [String: Any],
              let deviceId = dict["deviceId"] as? String,
              let instanceId = dict["instanceId"] as? String,
              isValidIdPart(deviceId),
              isValidIdPart(instanceId) else {
            return nil
        }
        let offerId = (dict["offerId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let revRaw = (dict["revision"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let revision = revRaw.isEmpty ? "1" : revRaw
        let generation: Int
        if let n = dict["generation"] as? Int { generation = max(1, n) }
        else if let n = dict["generation"] as? Double { generation = max(1, Int(n)) }
        else { generation = 1 }
        let rawName = (dict["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let name = rawName.isEmpty ? deviceId : rawName
        var endpoints: [SwarmRemoteDesktopEndpoint] = []
        if let list = dict["endpoints"] as? [[String: Any]] {
            for item in list {
                guard let path = (item["path"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      let address = (item["address"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !path.isEmpty, !address.isEmpty else { continue }
                endpoints.append(SwarmRemoteDesktopEndpoint(path: path, address: address))
            }
        }
        return SwarmRemoteDesktopTarget(
            deviceId: deviceId,
            instanceId: instanceId,
            offerId: offerId,
            revision: revision,
            generation: generation,
            name: name,
            endpoints: endpoints
        )
    }

    static func mapSwarmErrorCode(status: Int, body: [String: Any]) -> String {
        if let code = body["code"] as? String {
            switch code {
            case "disabled": return "disabled"
            case "unsupported": return "unsupported"
            case "occupied": return "occupied"
            case "self_control_denied", "forbidden", "access_revoked", "permission_denied", "denied", "revoked":
                return "permission_denied"
            case "authentication_required", "OWNER_REQUIRED":
                return "authentication_required"
            default:
                break
            }
        }
        switch status {
        case 401: return "authentication_required"
        case 403: return "permission_denied"
        case 409: return "occupied"
        case 501: return "unsupported"
        default: return "connection_failed"
        }
    }

    static func mapSwarmBridgeError(_ error: Error) -> String {
        if let failure = error as? RemoteDesktopBridgeFailure { return failure.code }
        if let bridgeErr = error as? SwarmBridgeError {
            if bridgeErr.code == "denied" || bridgeErr.code == "revoked" { return "permission_denied" }
        }
        return "connection_failed"
    }

    static func orderedRoutes(
        target: SwarmRemoteDesktopTarget,
        cred: SwarmRemoteDesktopCredential,
        preferred: SwarmRemoteDesktopEndpoint?
    ) -> [SwarmRemoteDesktopEndpoint] {
        var lan: [SwarmRemoteDesktopEndpoint] = []
        var relay: [SwarmRemoteDesktopEndpoint] = []
        for ep in target.endpoints {
            if ep.path == "relay" {
                if cred.allowRelay { relay.append(ep) }
            } else if cred.allowLan {
                lan.append(ep)
            }
        }
        if relay.isEmpty && cred.allowRelay && !cred.relayUrl.isEmpty {
            relay.append(SwarmRemoteDesktopEndpoint(path: "relay", address: cred.relayUrl))
        }
        var out: [SwarmRemoteDesktopEndpoint] = []
        if let preferred {
            let allowed = preferred.path == "relay" ? cred.allowRelay : cred.allowLan
            if allowed { out.append(preferred) }
        }
        for ep in lan where !out.contains(ep) { out.append(ep) }
        for ep in relay where !out.contains(ep) { out.append(ep) }
        return out
    }

    /// Incremental `yrd-v1` frame decoder (1-byte kind + uint32 BE length + payload).
    final class YrdFrameDecoder {
        private var buffer = Data()

        func push(_ chunk: Data) throws -> [RemoteDesktopWireMessage] {
            if !chunk.isEmpty { buffer.append(chunk) }
            var out: [RemoteDesktopWireMessage] = []
            var offset = 0
            while buffer.count - offset >= 5 {
                let kind = buffer[buffer.startIndex + offset]
                let len = Int(
                    (UInt32(buffer[buffer.startIndex + offset + 1]) << 24)
                    | (UInt32(buffer[buffer.startIndex + offset + 2]) << 16)
                    | (UInt32(buffer[buffer.startIndex + offset + 3]) << 8)
                    | UInt32(buffer[buffer.startIndex + offset + 4])
                )
                let maxLen: Int
                switch kind {
                case yrdFrameJson: maxLen = maxSignalBytes
                case yrdFrameBinary: maxLen = maxFrameBytes
                default: throw RemoteDesktopBridgeFailure(code: "invalid_message")
                }
                if (kind == yrdFrameBinary && len == 0) || len > maxLen {
                    throw RemoteDesktopBridgeFailure(code: "invalid_message")
                }
                let total = 5 + len
                if buffer.count - offset < total { break }
                let start = buffer.startIndex + offset + 5
                let payload = Data(buffer[start..<(start + len)])
                if kind == yrdFrameJson {
                    if let text = String(data: payload, encoding: .utf8) {
                        out.append(.text(text))
                    }
                } else {
                    out.append(.binary(payload))
                }
                offset += total
            }
            if offset > 0 {
                buffer.removeFirst(offset)
            }
            return out
        }
    }

    private actor SessionState {
        var activeRoute: SwarmRemoteDesktopEndpoint?
        func setRoute(_ route: SwarmRemoteDesktopEndpoint) { activeRoute = route }
        func getRoute() -> SwarmRemoteDesktopEndpoint? { activeRoute }
    }

    private actor MessageInbox {
        private var queue: [RemoteDesktopWireMessage] = []
        private var waiter: CheckedContinuation<RemoteDesktopWireMessage, Error>?
        private var terminalError: Error?
        private var closed = false
        private let maxQueued = 32

        func push(_ msg: RemoteDesktopWireMessage) {
            guard !closed, terminalError == nil else { return }
            if let waiter {
                self.waiter = nil
                waiter.resume(returning: msg)
                return
            }
            if queue.count >= maxQueued {
                fail(RemoteDesktopBridgeFailure(code: "connection_failed"))
                return
            }
            queue.append(msg)
        }

        func fail(_ error: Error) {
            guard terminalError == nil else { return }
            terminalError = error
            queue.removeAll()
            if let waiter {
                self.waiter = nil
                waiter.resume(throwing: error)
            }
        }

        func close() {
            closed = true
            queue.removeAll()
            if let waiter {
                self.waiter = nil
                waiter.resume(throwing: RemoteDesktopBridgeFailure(code: "connection_failed"))
            }
        }

        func receive() async throws -> RemoteDesktopWireMessage {
            if let terminalError { throw terminalError }
            if !queue.isEmpty { return queue.removeFirst() }
            if closed { throw RemoteDesktopBridgeFailure(code: "connection_failed") }
            return try await withCheckedThrowingContinuation { cont in
                waiter = cont
            }
        }
    }

    private actor SeqCounter {
        private var value: UInt64 = 0
        func next() -> UInt64 {
            value &+= 1
            return value
        }
    }

    @MainActor
    static func makeTransport(
        target: SwarmRemoteDesktopTarget,
        credentialProvider: @escaping @MainActor () -> SwarmRemoteDesktopCredential?
    ) throws -> RemoteDesktopTransport {
        guard let initial = credentialProvider(), !initial.callerGrant.isEmpty else {
            throw RemoteDesktopBridgeFailure(code: "authentication_required")
        }
        let initialAccount = initial.caller.accountId
        let initialGrant = initial.callerGrant
        let state = SessionState()

        let isCurrent: () -> Bool = {
            guard let cur = credentialProvider() else { return false }
            return cur.caller.accountId == initialAccount && cur.callerGrant == initialGrant
        }

        let capability: () async throws -> (status: Int, body: [String: Any]) = {
            guard let cred = credentialProvider(), !cred.callerGrant.isEmpty else {
                throw RemoteDesktopBridgeFailure(code: "authentication_required")
            }
            let preferred = await state.getRoute()
            let candidates = orderedRoutes(target: target, cred: cred, preferred: preferred)
            guard !candidates.isEmpty else { throw RemoteDesktopBridgeFailure(code: "connection_failed") }
            var lastCode = "connection_failed"
            for ep in candidates {
                do {
                    let res = try await SwarmStreamTransport.performServiceRequest(
                        buildSpec(cred: cred, target: target, route: ep, method: "GET", requestPath: "/capability", headers: [:], body: nil)
                    )
                    let body = parseJsonObject(res.bodyData)
                    if res.status == 200 { await state.setRoute(ep) }
                    return (status: res.status, body: body)
                } catch {
                    let mapped = mapSwarmBridgeError(error)
                    if mapped == "permission_denied" { throw RemoteDesktopBridgeFailure(code: mapped) }
                    lastCode = mapped
                }
            }
            throw RemoteDesktopBridgeFailure(code: lastCode)
        }

        let open: () async throws -> RemoteDesktopSocket = {
            guard let cred = credentialProvider(), !cred.callerGrant.isEmpty else {
                throw RemoteDesktopBridgeFailure(code: "authentication_required")
            }
            let preferred = await state.getRoute()
            let candidates = orderedRoutes(target: target, cred: cred, preferred: preferred)
            guard !candidates.isEmpty else { throw RemoteDesktopBridgeFailure(code: "connection_failed") }

            let createBody = Data("{\"clipboard\":true}".utf8)
            var created: SwarmStreamTransport.ResponseValue?
            var chosen: SwarmRemoteDesktopEndpoint?
            var lastCode = "connection_failed"

            for ep in candidates {
                do {
                    let res = try await SwarmStreamTransport.performServiceRequest(
                        buildSpec(
                            cred: cred,
                            target: target,
                            route: ep,
                            method: "POST",
                            requestPath: "/sessions",
                            headers: ["content-type": "application/json"],
                            body: createBody
                        )
                    )
                    if res.status == 201 || res.status == 200 {
                        created = res
                        chosen = ep
                        await state.setRoute(ep)
                        break
                    }
                    let errBody = parseJsonObject(res.bodyData)
                    throw RemoteDesktopBridgeFailure(code: mapSwarmErrorCode(status: res.status, body: errBody))
                } catch let failure as RemoteDesktopBridgeFailure {
                    throw failure
                } catch {
                    let mapped = mapSwarmBridgeError(error)
                    if mapped == "permission_denied" { throw RemoteDesktopBridgeFailure(code: mapped) }
                    lastCode = mapped
                }
            }
            guard let created, let initialRoute = chosen else {
                throw RemoteDesktopBridgeFailure(code: lastCode)
            }
            let createdObj = parseJsonObject(created.bodyData)
            guard let sessionId = createdObj["sessionId"] as? String, !sessionId.isEmpty else {
                throw RemoteDesktopBridgeFailure(code: "connection_failed")
            }
            let reattachGraceMs = (createdObj["reattachGraceMs"] as? Int)
                ?? (createdObj["reattachGraceMs"] as? Double).map(Int.init)
                ?? 5_000
            let encSid = encodePathSegment(sessionId)

            let inbox = MessageInbox()
            let seqCounter = SeqCounter()
            let activeRouteBox = SessionState()
            await activeRouteBox.setRoute(initialRoute)

            let readerTask = Task.detached {
                let initialPath = "/sessions/\(encSid)/stream"
                let resumePath = "/sessions/\(encSid)/stream?resume=1"
                var first = true
                while !Task.isCancelled {
                    let route = await activeRouteBox.getRoute() ?? initialRoute
                    let reqPath = first ? initialPath : resumePath
                    do {
                        try await streamBinaryYrd(
                            spec: buildSpec(
                                cred: cred,
                                target: target,
                                route: route,
                                method: "GET",
                                requestPath: reqPath,
                                headers: ["accept": "application/vnd.yuri.desktop-stream-v1"],
                                body: nil
                            ),
                            inbox: inbox
                        )
                        if Task.isCancelled { return }
                        if first && reattachGraceMs > 0 {
                            first = false
                            if let alt = candidates.first(where: { $0 != route }) {
                                await activeRouteBox.setRoute(alt)
                            }
                            try? await Task.sleep(nanoseconds: 80_000_000)
                            continue
                        }
                        await inbox.push(.closed(1000))
                        return
                    } catch {
                        if Task.isCancelled { return }
                        let code = mapSwarmBridgeError(error)
                        if ["permission_denied", "authentication_required", "disabled", "unsupported"].contains(code) {
                            await inbox.fail(RemoteDesktopBridgeFailure(code: code))
                            return
                        }
                        if first && reattachGraceMs > 0 {
                            first = false
                            if let alt = candidates.first(where: { $0 != route }) {
                                await activeRouteBox.setRoute(alt)
                            }
                            try? await Task.sleep(nanoseconds: 80_000_000)
                            continue
                        }
                        await inbox.fail(RemoteDesktopBridgeFailure(code: code))
                        return
                    }
                }
            }

            return RemoteDesktopSocket(
                receive: {
                    try await inbox.receive()
                },
                send: { text in
                    guard let msgData = text.data(using: .utf8),
                          let msgObj = try? JSONSerialization.jsonObject(with: msgData) else {
                        throw RemoteDesktopBridgeFailure(code: "invalid_message")
                    }
                    let seq = await seqCounter.next()
                    let envelope: [String: Any] = ["seq": seq, "message": msgObj]
                    let payload = try JSONSerialization.data(withJSONObject: envelope)
                    let route = await activeRouteBox.getRoute() ?? initialRoute
                    do {
                        let res = try await SwarmStreamTransport.performServiceRequest(
                            buildSpec(
                                cred: cred,
                                target: target,
                                route: route,
                                method: "POST",
                                requestPath: "/sessions/\(encSid)/input",
                                headers: ["content-type": "application/json"],
                                body: payload
                            )
                        )
                        if res.status == 200 {
                            let obj = parseJsonObject(res.bodyData)
                            if let pong = obj["pong"],
                               let pongData = try? JSONSerialization.data(withJSONObject: pong),
                               let pongText = String(data: pongData, encoding: .utf8) {
                                await inbox.push(.text(pongText))
                            }
                            return
                        }
                        let errObj = parseJsonObject(res.bodyData)
                        if res.status == 403 && (errObj["code"] as? String) == "clipboard_denied" {
                            return
                        }
                        if res.status == 403 || res.status == 410 {
                            let mapped = mapSwarmErrorCode(status: res.status, body: errObj)
                            await inbox.fail(RemoteDesktopBridgeFailure(code: mapped))
                            throw RemoteDesktopBridgeFailure(code: mapped)
                        }
                    } catch let failure as RemoteDesktopBridgeFailure {
                        throw failure
                    } catch {
                        let mapped = mapSwarmBridgeError(error)
                        if mapped == "permission_denied" {
                            await inbox.fail(RemoteDesktopBridgeFailure(code: mapped))
                            throw RemoteDesktopBridgeFailure(code: mapped)
                        }
                    }
                },
                close: {
                    readerTask.cancel()
                    Task.detached {
                        await inbox.close()
                        let route = await activeRouteBox.getRoute() ?? initialRoute
                        _ = try? await SwarmStreamTransport.performServiceRequest(
                            buildSpec(
                                cred: cred,
                                target: target,
                                route: route,
                                method: "DELETE",
                                requestPath: "/sessions/\(encSid)",
                                headers: [:],
                                body: nil
                            )
                        )
                    }
                }
            )
        }

        return RemoteDesktopTransport(capability: capability, open: open, isCurrent: isCurrent)
    }

    private static func buildSpec(
        cred: SwarmRemoteDesktopCredential,
        target: SwarmRemoteDesktopTarget,
        route: SwarmRemoteDesktopEndpoint,
        method: String,
        requestPath: String,
        headers: [String: String],
        body: Data?
    ) -> SwarmStreamTransport.ServiceRequestSpec {
        let offerKey = SwarmStreamTransport.OfferKey(
            issuerId: cred.caller.issuerId,
            accountId: cred.caller.accountId,
            networkId: cred.caller.networkId,
            appId: cred.caller.appId,
            deviceId: target.deviceId,
            instanceId: target.instanceId,
            service: "desktop",
            offerId: target.offerId
        )
        return SwarmStreamTransport.ServiceRequestSpec(
            caller: cred.caller,
            deviceSeed: cred.deviceSeed,
            callerGrant: cred.callerGrant,
            offerKey: offerKey,
            generation: max(1, target.generation),
            revision: target.revision,
            routePath: route.path,
            endpoint: route.address,
            method: method,
            requestPath: requestPath,
            headers: headers,
            body: body
        )
    }

    private static func parseJsonObject(_ data: Data) -> [String: Any] {
        guard !data.isEmpty,
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return [:]
        }
        return obj
    }

    private static func encodePathSegment(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    // MARK: - Encrypted Binary HTTP-over-Stream (`yrd-v1`)

    private protocol FramedLeg: AnyObject {
        func sendFrame(_ payload: Data) async throws
        func receiveFrame() async throws -> Data?
        func close()
    }

    private static func streamBinaryYrd(
        spec: SwarmStreamTransport.ServiceRequestSpec,
        inbox: MessageInbox
    ) async throws {
        try SwarmStreamTransport.validateServiceRequest(spec)
        let openId = "open-\(Int(Date().timeIntervalSince1970 * 1000))-\(TandemCrypto.randomHex(4))"
        let streamId = "str-\(openId)"
        let leg = try await dialLeg(spec: spec, sessionId: openId)
        defer { leg.close() }

        let eph = TandemCrypto.generateEphemeral()
        let purpose = "yuri.\(spec.offerKey.service)"
        let canonical = spec.offerKey.canonical
        let signBody = "Tandem/service-v1|\(openId)|\(streamId)|\(canonical)|\(spec.generation)|\(spec.revision)|\(purpose)|\(eph.pkHex)"
        let sigHex = try TandemCrypto.signHex(seed: spec.deviceSeed, message: signBody)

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
        try await leg.sendFrame(try JSONSerialization.data(withJSONObject: helloObj))

        guard let replyData = try await leg.receiveFrame(),
              let reply = (try? JSONSerialization.jsonObject(with: replyData)) as? [String: Any] else {
            throw RemoteDesktopBridgeFailure(code: "connection_failed")
        }
        if (reply["ok"] as? Bool) != true {
            let code = (reply["code"] as? String) ?? "denied"
            throw RemoteDesktopBridgeFailure(code: (code == "denied" || code == "revoked") ? "permission_denied" : "connection_failed")
        }
        let peerEphPkHex = (reply["ephPkHex"] as? String) ?? ""
        let peerSigHex = (reply["sigHex"] as? String) ?? ""
        let replyBody = "Tandem/service-v1/ready|\(openId)|\(streamId)|\(canonical)|\(spec.generation)|\(spec.revision)|\(eph.pkHex)|\(peerEphPkHex)"
        guard TandemCrypto.verifyHex(pkHex: spec.offerKey.deviceId, message: replyBody, sigHex: peerSigHex) else {
            throw RemoteDesktopBridgeFailure(code: "permission_denied")
        }
        let kx = try TandemCrypto.deriveClientSessionKeys(local: eph, peerPkHex: peerEphPkHex)

        // Dispatch HTTP GET /sessions/:id/stream
        let headerTuples = spec.headers.map { [$0.key, $0.value] }
        let reqHeadPayload = try JSONSerialization.data(withJSONObject: [
            "method": spec.method,
            "path": spec.requestPath,
            "headers": headerTuples,
        ])
        var txSeq: UInt64 = 1
        try await leg.sendFrame(try TandemCrypto.sealTdl1Frame(txKey: kx.txKey, kind: TandemCrypto.tdp2Data, streamId: 1, seq: txSeq, payload: encodeHttpFrame(type: httpReqHead, seq: 0, payload: reqHeadPayload)))
        txSeq &+= 1
        try await leg.sendFrame(try TandemCrypto.sealTdl1Frame(txKey: kx.txKey, kind: TandemCrypto.tdp2Data, streamId: 1, seq: txSeq, payload: encodeHttpFrame(type: httpReqEnd, seq: 1, payload: Data())))
        txSeq &+= 1
        try await leg.sendFrame(try TandemCrypto.sealTdl1Frame(txKey: kx.txKey, kind: TandemCrypto.tdp2Fin, streamId: 1, seq: txSeq, payload: Data()))

        let reader = EncryptedHttpReader(leg: leg, rxKey: kx.rxKey)
        guard let first = try await reader.nextFrame() else {
            throw RemoteDesktopBridgeFailure(code: "connection_failed")
        }
        if first.type == httpErr {
            throw RemoteDesktopBridgeFailure(code: mapSwarmErrorCode(status: 500, body: parseJsonObject(first.payload)))
        }
        guard first.type == httpResHead else {
            throw RemoteDesktopBridgeFailure(code: "connection_failed")
        }
        let headObj = parseJsonObject(first.payload)
        let status = (headObj["status"] as? Int) ?? 500
        if status != 200 {
            var errData = Data()
            while let f = try await reader.nextFrame() {
                if f.type == httpResBody && errData.count < 4096 {
                    errData.append(f.payload.prefix(4096 - errData.count))
                } else if f.type == httpResEnd || f.type == httpErr {
                    break
                }
            }
            throw RemoteDesktopBridgeFailure(code: mapSwarmErrorCode(status: status, body: parseJsonObject(errData)))
        }

        let decoder = YrdFrameDecoder()
        while !Task.isCancelled, let frame = try await reader.nextFrame() {
            if frame.type == httpResBody {
                let messages = try decoder.push(frame.payload)
                for msg in messages {
                    await inbox.push(msg)
                }
            } else if frame.type == httpResEnd {
                break
            } else if frame.type == httpErr {
                throw RemoteDesktopBridgeFailure(code: mapSwarmErrorCode(status: 500, body: parseJsonObject(frame.payload)))
            }
        }
    }

    private static func encodeHttpFrame(type: UInt8, seq: UInt16, payload: Data) -> Data {
        var frame = Data(capacity: 9 + payload.count)
        frame.append(httpFrameVersion)
        frame.append(type)
        frame.append(0)
        var lenBE = UInt32(payload.count).bigEndian
        withUnsafeBytes(of: &lenBE) { frame.append(contentsOf: $0) }
        var seqBE = seq.bigEndian
        withUnsafeBytes(of: &seqBE) { frame.append(contentsOf: $0) }
        frame.append(payload)
        return frame
    }

    private struct HttpFrame {
        let type: UInt8
        let payload: Data
    }

    private final class EncryptedHttpReader {
        private let leg: FramedLeg
        private let rxKey: Data
        private var stash = Data()
        private var remoteFin = false
        private var expectedSeq: UInt16 = 0

        init(leg: FramedLeg, rxKey: Data) {
            self.leg = leg
            self.rxKey = rxKey
        }

        private func pullChunk() async throws -> Bool {
            while !remoteFin {
                guard let wire = try await leg.receiveFrame() else {
                    remoteFin = true
                    return false
                }
                let frame = try TandemCrypto.openTdl1Frame(rxKey: rxKey, wire: wire)
                if frame.kind == TandemCrypto.tdp2Data {
                    if !frame.payload.isEmpty {
                        stash.append(frame.payload)
                        return true
                    }
                } else if frame.kind == TandemCrypto.tdp2Fin {
                    remoteFin = true
                    return false
                } else if frame.kind == TandemCrypto.tdp2Reset {
                    remoteFin = true
                    let reason = String(data: frame.payload, encoding: .utf8) ?? "reset"
                    if reason == "revoked" {
                        throw RemoteDesktopBridgeFailure(code: "permission_denied")
                    }
                    throw RemoteDesktopBridgeFailure(code: "connection_failed")
                }
            }
            return false
        }

        private func readExact(_ count: Int) async throws -> Data? {
            while stash.count < count {
                let got = try await pullChunk()
                if !got {
                    if stash.isEmpty { return nil }
                    throw RemoteDesktopBridgeFailure(code: "connection_failed")
                }
            }
            let out = Data(stash.prefix(count))
            stash.removeFirst(count)
            return out
        }

        func nextFrame() async throws -> HttpFrame? {
            guard let hdr = try await readExact(9) else { return nil }
            guard hdr[0] == httpFrameVersion else {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
            let type = hdr[1]
            let length = Int(
                (UInt32(hdr[3]) << 24)
                | (UInt32(hdr[4]) << 16)
                | (UInt32(hdr[5]) << 8)
                | UInt32(hdr[6])
            )
            let seq = (UInt16(hdr[7]) << 8) | UInt16(hdr[8])
            guard length <= SwarmStreamTransport.maxFramePayloadBytes, seq == expectedSeq else {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
            expectedSeq &+= 1
            let payload: Data
            if length > 0 {
                guard let body = try await readExact(length) else {
                    throw RemoteDesktopBridgeFailure(code: "connection_failed")
                }
                payload = body
            } else {
                payload = Data()
            }
            return HttpFrame(type: type, payload: payload)
        }
    }

    private static func parseHostPort(_ endpoint: String) -> (String, UInt16)? {
        let trimmed = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") || trimmed.hasPrefix("tcp://"),
           let u = URL(string: trimmed), let host = u.host, let port = u.port, port > 0, port <= 65535 {
            return (host, UInt16(port))
        }
        if trimmed.hasPrefix("["), let close = trimmed.firstIndex(of: "]") {
            let host = String(trimmed[trimmed.index(after: trimmed.startIndex)..<close])
            let rest = trimmed[trimmed.index(after: close)...]
            if rest.hasPrefix(":"), let port = UInt16(rest.dropFirst()) {
                return (host, port)
            }
            return nil
        }
        guard let colon = trimmed.lastIndex(of: ":") else { return nil }
        let host = String(trimmed[..<colon])
        guard !host.isEmpty, let port = UInt16(trimmed[trimmed.index(after: colon)...]) else { return nil }
        return (host, port)
    }

    private static func dialLeg(
        spec: SwarmStreamTransport.ServiceRequestSpec,
        sessionId: String
    ) async throws -> FramedLeg {
        if spec.routePath == "relay" {
            guard let wsUrl = URL(string: spec.endpoint) else {
                throw RemoteDesktopBridgeFailure(code: "connection_failed")
            }
            let authFrame = try SwarmStreamTransport.buildWsAuthFrame(
                role: "dial",
                principal: spec.caller,
                deviceSeed: spec.deviceSeed,
                appGrant: spec.callerGrant,
                sessionId: sessionId,
                targetDeviceId: spec.offerKey.deviceId,
                targetInstanceId: spec.offerKey.instanceId
            )
            let task = URLSession.shared.webSocketTask(with: wsUrl)
            task.resume()
            do {
                try await task.send(.string(String(decoding: authFrame, as: UTF8.self)))
                let firstMsg = try await withThrowingTaskGroup(of: URLSessionWebSocketTask.Message.self) { group in
                    group.addTask { try await task.receive() }
                    group.addTask {
                        try await Task.sleep(nanoseconds: UInt64(connectTimeoutSeconds * 1_000_000_000))
                        throw RemoteDesktopBridgeFailure(code: "connection_failed")
                    }
                    let result = try await group.next()!
                    group.cancelAll()
                    return result
                }
                let bytes: Data
                switch firstMsg {
                case .data(let d): bytes = d
                case .string(let s): bytes = Data(s.utf8)
                @unknown default: bytes = Data()
                }
                guard bytes.count == 1 && bytes[0] == 49 else {
                    task.cancel(with: .normalClosure, reason: nil)
                    throw RemoteDesktopBridgeFailure(code: "connection_failed")
                }
                return WsFramedLeg(task: task)
            } catch {
                task.cancel(with: .normalClosure, reason: nil)
                throw error
            }
        }

        guard let (host, portNum) = parseHostPort(spec.endpoint),
              let nwPort = NWEndpoint.Port(rawValue: portNum) else {
            throw RemoteDesktopBridgeFailure(code: "connection_failed")
        }
        let connection = NWConnection(host: NWEndpoint.Host(host), port: nwPort, using: .tcp)
        let queue = DispatchQueue(label: "yuri.nsh.swarm.desktop.tcp.\(UUID().uuidString)")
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
                    case .ready: finish(.success(()))
                    case .waiting, .failed, .cancelled:
                        connection.cancel()
                        finish(.failure(RemoteDesktopBridgeFailure(code: "connection_failed")))
                    default: break
                    }
                }
                connection.start(queue: queue)
                queue.asyncAfter(deadline: .now() + connectTimeoutSeconds) {
                    if !settled {
                        connection.cancel()
                        finish(.failure(RemoteDesktopBridgeFailure(code: "connection_failed")))
                    }
                }
            }
        }, onCancel: {
            connection.cancel()
        })
        return TcpFramedLeg(connection: connection)
    }

    private final class WsFramedLeg: FramedLeg {
        private let task: URLSessionWebSocketTask
        init(task: URLSessionWebSocketTask) { self.task = task }
        func sendFrame(_ payload: Data) async throws {
            try await task.send(.data(payload))
        }
        func receiveFrame() async throws -> Data? {
            do {
                let msg = try await task.receive()
                switch msg {
                case .data(let d): return d
                case .string(let s): return Data(s.utf8)
                @unknown default: return nil
                }
            } catch {
                return nil
            }
        }
        func close() {
            task.cancel(with: .normalClosure, reason: nil)
        }
    }

    private final class TcpFramedLeg: FramedLeg {
        private let connection: NWConnection
        private var readBuffer = Data()
        init(connection: NWConnection) { self.connection = connection }
        func sendFrame(_ payload: Data) async throws {
            var framed = Data(capacity: 4 + payload.count)
            var lenLE = UInt32(payload.count).littleEndian
            withUnsafeBytes(of: &lenLE) { framed.append(contentsOf: $0) }
            framed.append(payload)
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                connection.send(content: framed, completion: .contentProcessed { error in
                    if let error { cont.resume(throwing: error) } else { cont.resume() }
                })
            }
        }
        private func readExact(_ count: Int) async throws -> Data? {
            while readBuffer.count < count {
                let chunk: Data? = try await withCheckedThrowingContinuation { cont in
                    connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, error in
                        if let error { cont.resume(throwing: error); return }
                        if let data, !data.isEmpty { cont.resume(returning: data); return }
                        if isComplete { cont.resume(returning: nil); return }
                        cont.resume(returning: nil)
                    }
                }
                guard let chunk, !chunk.isEmpty else {
                    if readBuffer.isEmpty { return nil }
                    throw RemoteDesktopBridgeFailure(code: "connection_failed")
                }
                readBuffer.append(chunk)
            }
            let out = Data(readBuffer.prefix(count))
            readBuffer.removeFirst(count)
            return out
        }
        func receiveFrame() async throws -> Data? {
            guard let hdr = try await readExact(4) else { return nil }
            let len = Int(TandemCrypto.loadU32LE([UInt8](hdr), 0))
            guard len <= SwarmStreamTransport.maxFramePayloadBytes else {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
            if len == 0 { return Data() }
            return try await readExact(len)
        }
        func close() {
            connection.cancel()
        }
    }
}
