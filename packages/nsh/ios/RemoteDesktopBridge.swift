import Foundation
import UIKit
import ImageIO
import CoreFoundation
import Network
import CryptoKit
import NativeShell

enum RemoteDesktopWireMessage {
    case text(String)
    case binary(Data)
    case closed(Int)
}

/// Implemented by the captured RuntimeBridge owner, never by JS or this feature.
/// Direct upgrades use the owner's credential/origin/redirect policy. Relay upgrades
/// MUST use the existing encrypted, paired-client-authorized mux, not a direct URL.
/// Socket messages retain their text/binary boundary after Relay fragmentation.
@MainActor struct RemoteDesktopSocket {
    let receive: () async throws -> RemoteDesktopWireMessage
    let send: (String) async throws -> Void
    let close: () -> Void
}

@MainActor struct RemoteDesktopTransport {
    /// Exact GET /api/remote-desktop via the existing authenticated JSON transport.
    let capability: () async throws -> (status: Int, body: [String: Any])
    /// Exact /api/remote-desktop/ws; mint fresh scoped URL auth for every attempt
    /// where the transport cannot carry Authorization. No long-lived token in URLs.
    /// Enforce incoming message <=512 KiB, outgoing <=96 KiB, bounded buffering,
    /// origin validation and cancellation in the RuntimeBridge/Relay implementation.
    let open: () async throws -> RemoteDesktopSocket
    /// Captured Host AND generation. A LAN/Relay/Host change invalidates this owner.
    let isCurrent: () -> Bool
}

struct RemoteDesktopBridgeFailure: Error { let code: String }

/// A deadline does not wait for a cancelled, non-cooperative transport to settle.
/// A late socket is explicitly closed rather than leaked or adopted by a retry.
@MainActor private final class DesktopDeadline<Value> {
    private var completion: CheckedContinuation<Value, Error>?
    private var work: Task<Void, Never>?
    private var timer: Task<Void, Never>?
    private var completed = false
    private let discard: (Value) -> Void
    init(discard: @escaping (Value) -> Void) { self.discard = discard }
    func run(seconds: UInt64, operation: @escaping @MainActor () async throws -> Value) async throws -> Value {
        try await withTaskCancellationHandler(operation: {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                guard !completed else { continuation.resume(throwing: CancellationError()); return }
                completion = continuation
                work = Task { [self] in
                    do { finish(.success(try await operation())) } catch { finish(.failure(error)) }
                }
                timer = Task { [self] in
                    do { try await Task.sleep(nanoseconds: seconds * 1_000_000_000) } catch { return }
                    finish(.failure(RemoteDesktopBridgeFailure(code: "connection_failed")))
                }
            }
        }, onCancel: { Task { @MainActor [self] in finish(.failure(CancellationError())) } })
    }
    private func finish(_ result: Result<Value, Error>) {
        guard !completed else { if case .success(let value) = result { discard(value) }; return }
        completed = true
        let reply = completion; completion = nil
        timer?.cancel(); timer = nil; work?.cancel(); work = nil
        reply?.resume(with: result)
    }
}

private actor RemoteDesktopDirectChannel {
    private static let maxRecordLength = 1024 * 1024 + 64
    private static let c2hPrefix: [UInt8] = [0x43, 0x32, 0x48, 0x00]
    private static let h2cPrefix: [UInt8] = [0x48, 0x32, 0x43, 0x00]

    private let connection: NWConnection
    private let key: SymmetricKey
    private var txCounter: UInt64 = 0
    private var lastRxCounter: UInt64 = 0
    private var closed = false

    private init(connection: NWConnection, key: SymmetricKey) {
        self.connection = connection
        self.key = key
    }

    static func raceConnect(
        endpoints: [String],
        sessionId: Data,
        key: SymmetricKey,
        connectTimeoutMs: UInt64 = 600,
        handshakeTimeoutMs: UInt64 = 1500
    ) async -> RemoteDesktopDirectChannel? {
        let parsed = endpoints.prefix(8).compactMap(Self.parseEndpoint)
        guard !parsed.isEmpty, sessionId.count == 16 else { return nil }
        guard let connection = await Self.raceTCP(endpoints: parsed, timeoutMs: connectTimeoutMs) else {
            return nil
        }
        let channel = RemoteDesktopDirectChannel(connection: connection, key: key)
        let established: Bool = await withTaskGroup(of: Bool.self) { group in
            group.addTask {
                do {
                    try await channel.sendRaw(sessionId)
                    let auth = Data("{\"type\":\"direct-auth\"}".utf8)
                    try await channel.sendEncrypted(kind: 0x01, body: auth)
                    let reply = try await channel.receive()
                    guard case .text(let text) = reply,
                          let data = text.data(using: .utf8),
                          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          object["type"] as? String == "transport",
                          object["transport"] as? String == "direct" else {
                        return false
                    }
                    return true
                } catch {
                    return false
                }
            }
            group.addTask {
                do { try await Task.sleep(nanoseconds: handshakeTimeoutMs * 1_000_000) } catch { return false }
                return false
            }
            let first = await group.next() ?? false
            group.cancelAll()
            return first
        }
        guard established else {
            await channel.close()
            return nil
        }
        return channel
    }

    func sendText(_ text: String) async throws {
        guard let body = text.data(using: .utf8), body.count <= 96 * 1024 else {
            throw RemoteDesktopBridgeFailure(code: "invalid_message")
        }
        try await sendEncrypted(kind: 0x01, body: body)
    }

    func receive() async throws -> RemoteDesktopWireMessage {
        guard !closed else { throw RemoteDesktopBridgeFailure(code: "connection_failed") }
        let lengthBytes = try await readExact(4)
        let recordLength = Int(
            (UInt32(lengthBytes[0]) << 24)
            | (UInt32(lengthBytes[1]) << 16)
            | (UInt32(lengthBytes[2]) << 8)
            | UInt32(lengthBytes[3])
        )
        guard recordLength >= 12 + 16 + 1, recordLength <= Self.maxRecordLength else {
            throw RemoteDesktopBridgeFailure(code: "invalid_message")
        }
        let record = try await readExact(recordLength)
        let nonceData = record.prefix(12)
        guard nonceData[0] == Self.h2cPrefix[0],
              nonceData[1] == Self.h2cPrefix[1],
              nonceData[2] == Self.h2cPrefix[2],
              nonceData[3] == Self.h2cPrefix[3] else {
            throw RemoteDesktopBridgeFailure(code: "invalid_message")
        }
        var counter: UInt64 = 0
        for i in 4..<12 {
            counter = (counter << 8) | UInt64(nonceData[i])
        }
        guard counter > lastRxCounter else {
            throw RemoteDesktopBridgeFailure(code: "invalid_message")
        }
        let ciphertextEnd = recordLength - 16
        let ciphertext = record.subdata(in: 12..<ciphertextEnd)
        let tag = record.subdata(in: ciphertextEnd..<recordLength)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
        let plaintext = try AES.GCM.open(box, using: key)
        lastRxCounter = counter
        guard !plaintext.isEmpty else {
            throw RemoteDesktopBridgeFailure(code: "invalid_message")
        }
        let kind = plaintext[plaintext.startIndex]
        let body = plaintext.count > 1 ? plaintext.subdata(in: 1..<plaintext.count) : Data()
        switch kind {
        case 0x01:
            guard let text = String(data: body, encoding: .utf8) else {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
            return .text(text)
        case 0x02, 0x03:
            return .binary(body)
        default:
            throw RemoteDesktopBridgeFailure(code: "invalid_message")
        }
    }

    func close() {
        guard !closed else { return }
        closed = true
        connection.stateUpdateHandler = nil
        connection.cancel()
    }

    private func sendEncrypted(kind: UInt8, body: Data) async throws {
        guard !closed else { throw RemoteDesktopBridgeFailure(code: "connection_failed") }
        txCounter &+= 1
        var nonceBytes = Data(Self.c2hPrefix)
        var counterBE = txCounter.bigEndian
        withUnsafeBytes(of: &counterBE) { nonceBytes.append(contentsOf: $0) }
        var plaintext = Data(capacity: 1 + body.count)
        plaintext.append(kind)
        plaintext.append(body)
        let nonce = try AES.GCM.Nonce(data: nonceBytes)
        let sealed = try AES.GCM.seal(plaintext, using: key, nonce: nonce)
        let payloadLen = UInt32(12 + sealed.ciphertext.count + sealed.tag.count)
        var frame = Data(capacity: 4 + Int(payloadLen))
        var lenBE = payloadLen.bigEndian
        withUnsafeBytes(of: &lenBE) { frame.append(contentsOf: $0) }
        frame.append(nonceBytes)
        frame.append(sealed.ciphertext)
        frame.append(sealed.tag)
        try await sendRaw(frame)
    }

    private func sendRaw(_ data: Data) async throws {
        guard !closed else { throw RemoteDesktopBridgeFailure(code: "connection_failed") }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(content: data, completion: .contentProcessed { error in
                if let error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume()
                }
            })
        }
    }

    private func readExact(_ count: Int) async throws -> Data {
        var buffer = Data(capacity: count)
        while buffer.count < count {
            let remaining = count - buffer.count
            let chunk: Data = try await withCheckedThrowingContinuation { continuation in
                connection.receive(minimumIncompleteLength: 1, maximumLength: remaining) { data, _, isComplete, error in
                    if let error {
                        continuation.resume(throwing: error)
                        return
                    }
                    if let data, !data.isEmpty {
                        continuation.resume(returning: data)
                        return
                    }
                    if isComplete {
                        continuation.resume(throwing: RemoteDesktopBridgeFailure(code: "connection_failed"))
                        return
                    }
                    continuation.resume(throwing: RemoteDesktopBridgeFailure(code: "connection_failed"))
                }
            }
            buffer.append(chunk)
        }
        return buffer
    }

    private static func parseEndpoint(_ value: String) -> (NWEndpoint.Host, NWEndpoint.Port)? {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let hostString: String
        let portString: String
        if trimmed.hasPrefix("[") {
            guard let close = trimmed.firstIndex(of: "]"),
                  trimmed.index(after: close) < trimmed.endIndex,
                  trimmed[trimmed.index(after: close)] == ":" else { return nil }
            hostString = String(trimmed[trimmed.index(after: trimmed.startIndex)..<close])
            portString = String(trimmed[trimmed.index(close, offsetBy: 2)...])
        } else {
            guard let colon = trimmed.lastIndex(of: ":") else { return nil }
            hostString = String(trimmed[..<colon])
            portString = String(trimmed[trimmed.index(after: colon)...])
        }
        guard !hostString.isEmpty, let portValue = UInt16(portString), portValue > 0,
              let port = NWEndpoint.Port(rawValue: portValue) else { return nil }
        return (NWEndpoint.Host(hostString), port)
    }

    private static func raceTCP(
        endpoints: [(NWEndpoint.Host, NWEndpoint.Port)],
        timeoutMs: UInt64
    ) async -> NWConnection? {
        final class RaceState: @unchecked Sendable {
            private let lock = NSLock()
            private var resolved = false
            private var continuation: CheckedContinuation<NWConnection?, Never>?
            private var connections: [NWConnection] = []
            private var pending = 0
            private var timer: DispatchWorkItem?

            func start(
                endpoints: [(NWEndpoint.Host, NWEndpoint.Port)],
                timeoutMs: UInt64,
                continuation: CheckedContinuation<NWConnection?, Never>
            ) {
                lock.lock()
                self.continuation = continuation
                self.pending = endpoints.count
                let queue = DispatchQueue(label: "Yuri.RemoteDesktop.DirectRace", qos: .userInitiated)
                let item = DispatchWorkItem { [weak self] in
                    self?.finish(winner: nil)
                }
                self.timer = item
                queue.asyncAfter(deadline: .now() + .milliseconds(Int(timeoutMs)), execute: item)

                let tcpOptions = NWProtocolTCP.Options()
                tcpOptions.noDelay = true
                tcpOptions.connectionTimeout = 1
                let params = NWParameters(tls: nil, tcp: tcpOptions)

                for (host, port) in endpoints {
                    let conn = NWConnection(host: host, port: port, using: params)
                    connections.append(conn)
                    conn.stateUpdateHandler = { [weak self, weak conn] state in
                        guard let self, let conn else { return }
                        switch state {
                        case .ready:
                            self.finish(winner: conn)
                        case .failed, .cancelled:
                            self.markFailed(conn)
                        default:
                            break
                        }
                    }
                    conn.start(queue: queue)
                }
                lock.unlock()
            }

            private func markFailed(_ conn: NWConnection) {
                lock.lock()
                if resolved {
                    lock.unlock()
                    return
                }
                conn.stateUpdateHandler = nil
                conn.cancel()
                pending -= 1
                let exhausted = pending <= 0
                lock.unlock()
                if exhausted {
                    finish(winner: nil)
                }
            }

            private func finish(winner: NWConnection?) {
                lock.lock()
                if resolved {
                    lock.unlock()
                    winner?.cancel()
                    return
                }
                resolved = true
                timer?.cancel()
                timer = nil
                let cont = continuation
                continuation = nil
                let all = connections
                connections = []
                lock.unlock()

                for conn in all where conn !== winner {
                    conn.stateUpdateHandler = nil
                    conn.cancel()
                }
                winner?.stateUpdateHandler = nil
                cont?.resume(returning: winner)
            }
        }

        let state = RaceState()
        return await withTaskCancellationHandler(operation: {
            await withCheckedContinuation { continuation in
                state.start(endpoints: endpoints, timeoutMs: timeoutMs, continuation: continuation)
            }
        }, onCancel: {
            // RaceState will finish on timeout or connection failure; caller cleans up any winner.
        })
    }
}

/// Native capture receiver only: no permission prompts, Host settings writes, WebView,
/// new network session, stored credential, frame persistence or input replay.
@MainActor final class RemoteDesktopBridge: NSObject {
    private static let maxBinaryFrameBytes = 1024 * 1024
    private static let maxClipboardBytes = 65_536
    private static let w3cKeyCodes: Set<String> = {
        var codes: Set<String> = [
            "Enter", "Escape", "Backspace", "Tab", "Space",
            "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash",
            "Semicolon", "Quote", "Backquote", "Comma", "Period", "Slash",
            "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
            "Home", "End", "PageUp", "PageDown", "Delete", "Insert",
            "CapsLock", "ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight",
            "AltLeft", "AltRight", "MetaLeft", "MetaRight",
            "NumpadEnter", "NumpadAdd", "NumpadSubtract", "NumpadMultiply", "NumpadDivide", "NumpadDecimal",
        ]
        for scalar in UnicodeScalar("A").value...UnicodeScalar("Z").value {
            if let ch = UnicodeScalar(scalar) { codes.insert("Key\(Character(ch))") }
        }
        for digit in 0...9 {
            codes.insert("Digit\(digit)")
            codes.insert("Numpad\(digit)")
        }
        for fn in 1...12 {
            codes.insert("F\(fn)")
        }
        return codes
    }()

    private struct Viewport {
        var width: Int
        var height: Int
        var scale: Double
    }

    @MainActor private final class Session {
        let owner: String
        let transport: RemoteDesktopTransport
        var task: Task<Void, Never>?
        var heartbeat: Task<Void, Never>?
        var frameDeadline: Task<Void, Never>?
        var writer: Task<Void, Error>?
        var writerID: UUID?
        var retryWait: Task<Void, Never>?
        var retryWaitID: UUID?
        var queued = 0
        var socket: RemoteDesktopSocket?
        var direct: RemoteDesktopDirectChannel?
        var directOfferTask: Task<Void, Never>?
        var directReader: Task<Void, Never>?
        var attempt = UUID()
        var attemptError: String?
        var frameSequence = 0
        var lastVideoSeq: UInt32?
        var needVideoKey = false
        var lastVideoProgress: TimeInterval?
        var videoStalled: Bool {
            guard let lastVideoProgress else { return false }
            return ProcessInfo.processInfo.systemUptime - lastVideoProgress >= 2
        }
        var pendingFrame: Int?
        var live = false
        var failures = 0
        var desiredZoom: Bool
        var sentZoom = false
        var zoomSupported = false
        var videoAckSupported = false
        var pendingVideoAckSeq: UInt32?
        var videoAckInFlight = false
        var syncingZoom = false
        var fallback = false
        var helloSent = false
        var hostProtocolVersion = 1
        var preferVideo: Bool
        var viewport: Viewport
        var deviceKind: String
        var cursorMode: String
        var quality: String
        var transportKind = "tunnel"
        var hostPlatform: String?
        var activeCodec: String?
        var virtualDisplay: Bool?
        var videoWidth = 0
        var videoHeight = 0
        var logicalWidth: Int?
        var logicalHeight: Int?
        var scaleFactor: Double?
        var rttMs: Int?
        var statsWindowStart = ProcessInfo.processInfo.systemUptime
        var statsWindowFrames = 0
        var statsWindowBytes = 0
        var measuredFps: Double = 0
        var measuredBitrateKbps: Int = 0
        var lastHostStatsAt: TimeInterval = 0
        var lastVideoEventAt: TimeInterval = 0
        var inputCount = 0
        var inputWindow = ProcessInfo.processInfo.systemUptime
        var startupDeadline: TimeInterval = 0
        var terminal = false
        init(
            owner: String,
            transport: RemoteDesktopTransport,
            zoomed: Bool,
            preferVideo: Bool,
            viewport: Viewport,
            deviceKind: String,
            cursorMode: String,
            quality: String
        ) {
            self.owner = owner
            self.transport = transport
            self.desiredZoom = zoomed
            self.preferVideo = preferVideo
            self.viewport = viewport
            self.deviceKind = deviceKind
            self.cursorMode = cursorMode
            self.quality = quality
        }
    }
    private weak var app: NshAppView?
    private let capture: () throws -> RemoteDesktopTransport
    private let captureSwarm: (([String: Any]) throws -> RemoteDesktopTransport)?
    private var session: Session?
    private let network = NWPathMonitor()
    private var online = true
    init(
        app: NshAppView,
        capture: @escaping () throws -> RemoteDesktopTransport,
        captureSwarm: (([String: Any]) throws -> RemoteDesktopTransport)? = nil
    ) {
        self.app = app; self.capture = capture; self.captureSwarm = captureSwarm
        super.init()
        app.handle("remoteDesktop.open") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            try self.open(input); return true
        }
        app.handle("remoteDesktop.close") { [weak self] input async throws -> Any? in
            guard let self else { return true }
            if let owner = (input as? [String: Any])?["owner"] as? String, self.session?.owner == owner { self.stopSession() }
            return true
        }
        app.handle("remoteDesktop.input") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let value = try self.owned(input)
            guard value.live, !value.videoStalled else { return false }
            guard let message = (input as? [String: Any])?["input"] as? [String: Any] else {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
            let projected = try Self.projectInput(message)
            let isCoalescable = (projected["type"] as? String == "pointer" && projected["action"] as? String == "move")
                || (projected["type"] as? String == "scroll")
            let now = ProcessInfo.processInfo.systemUptime
            if now - value.inputWindow >= 1 { value.inputWindow = now; value.inputCount = 0 }
            value.inputCount += 1
            if isCoalescable && (value.inputCount > 256 || value.queued >= 24) {
                return true
            }
            guard value.inputCount <= 256 else { throw RemoteDesktopBridgeFailure(code: "rate_limited") }
            try await self.send(projected, value, value.attempt)
            return true
        }
        app.handle("remoteDesktop.view") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let value = try self.owned(input)
            guard let zoomed = Self.boolean((input as? [String: Any])?["zoomed"]) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
            value.desiredZoom = zoomed
            try await self.syncZoom(value, value.attempt)
            return true
        }
        app.handle("remoteDesktop.ack") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let value = try self.owned(input), token = value.attempt
            guard let frame = Self.number((input as? [String: Any])?["frame"]), frame.rounded() == frame,
                  value.pendingFrame.map({ Double($0) == frame }) == true else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
            value.pendingFrame = nil; value.frameDeadline?.cancel(); value.frameDeadline = nil
            try await self.send(["type": "ack"], value, token)
            guard self.current(value, token) else { throw CancellationError() }
            value.failures = 0
            if !value.live { value.live = true; self.state(value, "live") }
            return true
        }
        app.handle("remoteDesktop.resize") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let value = try self.owned(input)
            guard let args = input as? [String: Any],
                  let vp = Self.parseViewport(args) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
            var deviceKind = value.deviceKind
            if let rawKind = args["deviceKind"] {
                guard let kind = rawKind as? String, ["desktop", "tablet", "phone"].contains(kind) else {
                    throw RemoteDesktopBridgeFailure(code: "invalid_message")
                }
                deviceKind = kind
            }
            value.viewport = vp
            value.deviceKind = deviceKind
            if value.helloSent, value.socket != nil || value.direct != nil {
                try await self.send([
                    "type": "resize",
                    "width": vp.width,
                    "height": vp.height,
                    "scale": vp.scale,
                    "deviceKind": deviceKind,
                ], value, value.attempt)
            }
            return true
        }
        app.handle("remoteDesktop.cursorMode") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let value = try self.owned(input)
            guard let mode = (input as? [String: Any])?["mode"] as? String,
                  mode == "host" || mode == "local" else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
            value.cursorMode = mode
            if value.helloSent, value.socket != nil || value.direct != nil {
                try await self.send(["type": "cursorMode", "mode": mode], value, value.attempt)
            }
            return true
        }
        app.handle("remoteDesktop.quality") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let value = try self.owned(input)
            guard let preset = (input as? [String: Any])?["preset"] as? String,
                  ["auto", "high", "saver"].contains(preset) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
            value.quality = preset
            if value.helloSent, value.socket != nil || value.direct != nil {
                try await self.send(["type": "quality", "preset": preset], value, value.attempt)
            }
            return true
        }
        app.handle("remoteDesktop.clipboard") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let value = try self.owned(input)
            guard value.live else { throw RemoteDesktopBridgeFailure(code: "connection_failed") }
            guard let args = input as? [String: Any],
                  let action = args["action"] as? String,
                  action == "set" || action == "get" else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
            var payload: [String: Any] = ["type": "clipboard", "action": action]
            if action == "set" {
                guard let text = args["text"] as? String, text.utf8.count <= Self.maxClipboardBytes else {
                    throw RemoteDesktopBridgeFailure(code: "invalid_message")
                }
                payload["text"] = text
            }
            try await self.send(payload, value, value.attempt)
            return true
        }
        app.handle("remoteDesktop.keyframe") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let value = try self.owned(input)
            if value.helloSent, value.socket != nil || value.direct != nil {
                try await self.send(["type": "keyframe"], value, value.attempt)
            }
            return true
        }
        NotificationCenter.default.addObserver(self, selector: #selector(background), name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(foreground), name: UIApplication.didBecomeActiveNotification, object: nil)
        network.pathUpdateHandler = { [weak self] path in
            let available = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self else { return }
                let recovered = !self.online && available
                self.online = available
                if recovered { self.session?.retryWait?.cancel() }
            }
        }
        network.start(queue: DispatchQueue(label: "Yuri.RemoteDesktop.Reachability"))
    }
    deinit { network.cancel(); NotificationCenter.default.removeObserver(self) }
    @objc private func background() {
        guard let value = session else { return }
        if !value.terminal { state(value, "paused") }
        value.task?.cancel(); value.task = nil
        value.retryWait?.cancel(); value.retryWait = nil; value.retryWaitID = nil
        stopAttempt(value)
    }
    @objc private func foreground() {
        // The native boundary also recovers if QuickJS was suspended before it could
        // process its background effect. It never revives an explicitly denied session.
        guard let value = session, value.task == nil, !value.terminal else { return }
        guard value.transport.isCurrent() else { invalidate(); return }
        value.task = Task { [weak self, weak value] in
            guard let self, let value else { return }; await self.run(value)
        }
    }
    /// Chain into RuntimeBridge.onInvalidate and native controller teardown.
    func invalidate() {
        guard let value = session else { return }
        state(value, "closed", "runtime_changed")
        stopSession()
    }
    private func stopSession() {
        guard let value = session else { return }
        session = nil
        RemoteDesktopSurfaceRegistry.shared.setSessionHandlers(for: value.owner, onBind: nil, onRequestKeyframe: nil)
        RemoteDesktopSurfaceRegistry.shared.clear(owner: value.owner)
        value.task?.cancel(); value.retryWait?.cancel(); value.retryWait = nil; value.retryWaitID = nil; stopAttempt(value)
    }
    private func owned(_ input: Any?) throws -> Session {
        guard let value = session, value.owner == (input as? [String: Any])?["owner"] as? String,
              value.transport.isCurrent(), UIApplication.shared.applicationState == .active else { throw CancellationError() }
        return value
    }
    private func open(_ input: Any?) throws {
        guard UIApplication.shared.applicationState == .active,
              let args = input as? [String: Any], let owner = args["owner"] as? String,
              owner.range(of: "^desktop-[0-9]{1,16}$", options: .regularExpression) != nil,
              let zoomed = Self.boolean(args["zoomed"]) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
        // JS retries cannot steal a different still-owned view's live session.
        guard session == nil else { throw RemoteDesktopBridgeFailure(code: "occupied") }

        let preferVideo: Bool
        if let rawPrefer = args["preferVideo"] {
            guard let flag = Self.boolean(rawPrefer) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
            preferVideo = flag
        } else {
            preferVideo = false
        }

        let viewport: Viewport
        if let rawViewport = args["viewport"] {
            guard let vpDict = rawViewport as? [String: Any],
                  let parsed = Self.parseViewport(vpDict) else {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
            viewport = parsed
        } else {
            viewport = Self.defaultViewport()
        }

        let deviceKind: String
        if let rawKind = args["deviceKind"] {
            guard let kind = rawKind as? String, ["desktop", "tablet", "phone"].contains(kind) else {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
            deviceKind = kind
        } else {
            deviceKind = UIDevice.current.userInterfaceIdiom == .pad ? "tablet" : "phone"
        }

        let cursorMode: String
        if let rawCursor = args["cursorMode"] {
            guard let mode = rawCursor as? String, mode == "host" || mode == "local" else {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
            cursorMode = mode
        } else {
            cursorMode = "local"
        }

        let quality: String
        if let rawQuality = args["quality"] {
            guard let preset = rawQuality as? String, ["auto", "high", "saver"].contains(preset) else {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
            quality = preset
        } else {
            quality = "auto"
        }

        let rawSwarmTarget = args["swarmTarget"] as? [String: Any]
        let wantsSwarm = rawSwarmTarget != nil || (args["hostId"] as? String)?.hasPrefix("swarm:") == true
        let transport: RemoteDesktopTransport
        if wantsSwarm {
            guard let captureSwarm, let targetDict = rawSwarmTarget else {
                throw RemoteDesktopBridgeFailure(code: "unsupported")
            }
            transport = try captureSwarm(targetDict)
        } else {
            transport = try capture()
        }
        guard transport.isCurrent() else { throw CancellationError() }
        let value = Session(
            owner: owner,
            transport: transport,
            zoomed: zoomed,
            preferVideo: preferVideo,
            viewport: viewport,
            deviceKind: deviceKind,
            cursorMode: cursorMode,
            quality: quality
        )
        session = value
        RemoteDesktopSurfaceRegistry.shared.setSessionHandlers(
            for: owner,
            onBind: { [weak self, weak value] in
                guard let self, let value, self.session === value, value.helloSent else { return }
                let token = value.attempt
                Task { @MainActor [weak self, weak value] in
                    guard let self, let value, self.current(value, token) else { return }
                    try? await self.send(["type": "keyframe"], value, token)
                }
            },
            onRequestKeyframe: { [weak self, weak value] in
                guard let self, let value, self.session === value, value.helloSent else { return }
                let token = value.attempt
                Task { @MainActor [weak self, weak value] in
                    guard let self, let value, self.current(value, token) else { return }
                    try? await self.send(["type": "keyframe"], value, token)
                }
            }
        )
        value.task = Task { [weak self, weak value] in
            guard let self, let value else { return }
            await self.run(value)
        }
    }
    private func current(_ value: Session, _ token: UUID) -> Bool {
        session === value && value.attempt == token && value.transport.isCurrent()
            && UIApplication.shared.applicationState == .active && !Task.isCancelled
    }
    private func state(_ value: Session, _ phase: String, _ code: String? = nil) {
        guard session === value else { return }
        var payload: [String: Any] = ["owner": value.owner, "type": "state", "phase": phase]
        if let code { payload["code"] = code }
        if let codec = value.activeCodec { payload["codec"] = codec }
        if value.hostProtocolVersion >= 2 || value.transportKind != "tunnel" {
            payload["transport"] = value.transportKind
        }
        if let platform = value.hostPlatform { payload["platform"] = platform }
        if let virtualDisplay = value.virtualDisplay { payload["virtualDisplay"] = virtualDisplay }
        if value.videoWidth > 0 && value.videoHeight > 0 {
            payload["width"] = value.videoWidth
            payload["height"] = value.videoHeight
        }
        if let logicalWidth = value.logicalWidth { payload["logicalWidth"] = logicalWidth }
        if let logicalHeight = value.logicalHeight { payload["logicalHeight"] = logicalHeight }
        if let scaleFactor = value.scaleFactor { payload["scaleFactor"] = scaleFactor }
        app?.send("remoteDesktop.event", payload)
    }
    private func stopAttempt(_ value: Session) {
        value.attempt = UUID(); value.live = false; value.pendingFrame = nil; value.syncingZoom = false
        value.lastVideoSeq = nil; value.needVideoKey = false; value.lastVideoProgress = nil
        value.helloSent = false; value.transportKind = "tunnel"
        value.heartbeat?.cancel(); value.heartbeat = nil
        value.frameDeadline?.cancel(); value.frameDeadline = nil
        value.directOfferTask?.cancel(); value.directOfferTask = nil
        value.directReader?.cancel(); value.directReader = nil
        if let direct = value.direct {
            value.direct = nil
            Task { await direct.close() }
        }
        value.writer?.cancel(); value.writer = nil; value.writerID = nil; value.queued = 0
        // Closing the socket is authoritative: the Host releases held native buttons on EOF.
        value.socket?.close(); value.socket = nil
    }
    private func failAttempt(_ value: Session, _ token: UUID, _ code: String) {
        guard current(value, token) else { return }
        value.attemptError = code; value.live = false
        if let direct = value.direct {
            value.direct = nil
            Task { await direct.close() }
        }
        value.socket?.close()
    }
    private func run(_ value: Session) async {
        var lastError: String?
        while session === value && !Task.isCancelled {
            if !value.transport.isCurrent() { value.terminal = true; state(value, "closed", "runtime_changed"); break }
            if !online {
                state(value, "closed", lastError ?? "connection_failed")
                await wait(value, seconds: 60)
                continue
            }
            let token = value.attempt
            value.attemptError = nil; value.fallback = false; value.helloSent = false
            value.zoomSupported = false; value.videoAckSupported = false; value.pendingVideoAckSeq = nil; value.videoAckInFlight = false; value.sentZoom = false
            value.transportKind = "tunnel"
            value.statsWindowStart = ProcessInfo.processInfo.systemUptime
            value.statsWindowFrames = 0
            value.statsWindowBytes = 0
            value.measuredFps = 0
            value.measuredBitrateKbps = 0
            value.lastHostStatsAt = 0
            value.lastVideoEventAt = 0
            state(value, "connecting", lastError)
            do {
                let capability = try await DesktopDeadline<(status: Int, body: [String: Any])>(discard: { _ in }).run(seconds: 10) { try await value.transport.capability() }
                guard current(value, token) else { break }
                if capability.status == 401 { throw RemoteDesktopBridgeFailure(code: "authentication_required") }
                if capability.status == 403 {
                    if let rawCode = capability.body["code"] as? String {
                        if ["permission_denied", "forbidden", "access_revoked", "self_control_denied"].contains(rawCode) {
                            throw RemoteDesktopBridgeFailure(code: "permission_denied")
                        }
                        if rawCode == "disabled" {
                            throw RemoteDesktopBridgeFailure(code: "disabled")
                        }
                    }
                    throw RemoteDesktopBridgeFailure(code: "authentication_required")
                }
                if capability.status == 501 { throw RemoteDesktopBridgeFailure(code: "unsupported") }
                guard capability.status == 200, let supported = Self.boolean(capability.body["supported"]), let enabled = Self.boolean(capability.body["enabled"]) else { throw RemoteDesktopBridgeFailure(code: "connection_failed") }
                guard supported else { throw RemoteDesktopBridgeFailure(code: "unsupported") }
                guard enabled else { throw RemoteDesktopBridgeFailure(code: "disabled") }

                if let pv = Self.number(capability.body["protocolVersion"]), pv >= 2 {
                    value.hostProtocolVersion = Int(pv)
                } else {
                    value.hostProtocolVersion = 1
                }
                if let platform = capability.body["platform"] as? String {
                    value.hostPlatform = platform
                }
                if let vd = Self.boolean(capability.body["virtualDisplay"]) {
                    value.virtualDisplay = vd
                }

                value.startupDeadline = ProcessInfo.processInfo.systemUptime + 60
                let socket = try await DesktopDeadline<RemoteDesktopSocket>(discard: { $0.close() }).run(seconds: 60) { try await value.transport.open() }
                guard current(value, token) else { socket.close(); break }
                guard ProcessInfo.processInfo.systemUptime < value.startupDeadline else { socket.close(); throw RemoteDesktopBridgeFailure(code: "connection_failed") }
                value.socket = socket
                value.heartbeat = Task { [weak self, weak value] in
                    while !Task.isCancelled {
                        do { try await Task.sleep(nanoseconds: 1_000_000_000) } catch { return }
                        guard let self, let value, self.current(value, token) else { return }
                        if value.live && value.videoStalled { self.recoverVideo(value, token) }
                        if let progress = value.lastVideoProgress, ProcessInfo.processInfo.systemUptime - progress >= 6 {
                            self.failAttempt(value, token, "connection_failed")
                            return
                        }
                        let ts = Int64(ProcessInfo.processInfo.systemUptime * 1000)
                        do { try await self.send(["type": "ping", "ts": ts], value, token) }
                        catch { self.failAttempt(value, token, "connection_failed"); return }
                    }
                }
                // With no native WebRTC library in this dependency-free client, request the
                // Host's existing compatibility stream. Never embed a browser peer instead.
                let remaining = UInt64(max(1, ceil(value.startupDeadline - ProcessInfo.processInfo.systemUptime)))
                let firstFrame = Task { [weak self, weak value] in
                    do { try await Task.sleep(nanoseconds: remaining * 1_000_000_000) } catch { return }
                    guard let self, let value else { return }; self.failAttempt(value, token, "connection_failed")
                }
                value.frameDeadline = firstFrame

                if value.hostProtocolVersion >= 2 && value.preferVideo {
                    try await sendHello(value, token)
                }

                while current(value, token) {
                    let message = try await DesktopDeadline<RemoteDesktopWireMessage>(discard: { _ in }).run(seconds: 30) { try await socket.receive() }
                    guard current(value, token) else { break }
                    try await receive(message, value, token)
                }
                throw RemoteDesktopBridgeFailure(code: value.attemptError ?? "connection_failed")
            } catch {
                guard session === value && !Task.isCancelled else { return }
                if !value.transport.isCurrent() { value.terminal = true; state(value, "closed", "runtime_changed"); break }
                let code = value.attemptError ?? (error as? RemoteDesktopBridgeFailure)?.code ?? "connection_failed"
                stopAttempt(value)
                lastError = code
                state(value, "closed", code)
                if ["disabled", "unsupported", "helper_unavailable", "authentication_required", "permission_denied", "runtime_changed", "local_disconnected"].contains(code) { value.terminal = true; break }
                let delay = code == "permission_required" || !online ? 60 : min(1 << min(value.failures, 5), 30)
                value.failures = min(value.failures + 1, 6)
                await wait(value, seconds: UInt64(delay))
            }
        }
        if session === value && !Task.isCancelled { stopAttempt(value) }
    }
    private func wait(_ value: Session, seconds: UInt64) async {
        let task = Task { do { try await Task.sleep(nanoseconds: seconds * 1_000_000_000) } catch { return } }
        let id = UUID()
        value.retryWait = task; value.retryWaitID = id
        await withTaskCancellationHandler(operation: { await task.value }, onCancel: { task.cancel() })
        if value.retryWaitID == id { value.retryWait = nil; value.retryWaitID = nil }
    }
    private func sendHello(_ value: Session, _ token: UUID) async throws {
        guard !value.helloSent else { return }
        value.helloSent = true
        let message: [String: Any] = [
            "type": "hello",
            "protocolVersion": 2,
            "codecs": ["h264", "jpeg"],
            "viewport": [
                "width": value.viewport.width,
                "height": value.viewport.height,
                "scale": value.viewport.scale,
            ],
            "deviceKind": value.deviceKind,
            "clientPlatform": "ios",
            "cursorMode": value.cursorMode,
            "quality": value.quality,
            "virtualDisplay": true,
        ]
        try await send(message, value, token)
        frameDeadline(value, token)
    }
    private func requestFallback(_ value: Session, _ token: UUID) async throws {
        guard !value.fallback else { return }
        value.fallback = true
        try await send(["type": "fallback"], value, token)
        frameDeadline(value, token)
    }
    private func frameDeadline(_ value: Session, _ token: UUID) {
        value.frameDeadline?.cancel()
        let delay = value.live ? 15 : min(15, UInt64(max(1, ceil(value.startupDeadline - ProcessInfo.processInfo.systemUptime))))
        value.frameDeadline = Task { [weak self, weak value] in
            do { try await Task.sleep(nanoseconds: delay * 1_000_000_000) } catch { return }
            guard let self, let value else { return }; self.failAttempt(value, token, "connection_failed")
        }
    }
    private func receive(_ message: RemoteDesktopWireMessage, _ value: Session, _ token: UUID) async throws {
        switch message {
        case .closed(let code): throw RemoteDesktopBridgeFailure(code: code == 4001 ? "authentication_required" : "connection_failed")
        case .text(let text):
            guard text.utf8.count <= 96 * 1024, let data = text.data(using: .utf8), let object = try JSONSerialization.jsonObject(with: data) as? [String: Any], let type = object["type"] as? String else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
            if type == "error" {
                let code = object["code"] as? String ?? "connection_failed"
                if code == "clipboard_denied" { return }
                throw RemoteDesktopBridgeFailure(code: code)
            }
            if type == "ready" {
                value.zoomSupported = Self.boolean(object["zoomQuality"]) == true
                value.videoAckSupported = Self.boolean(object["videoAck"]) == true
                if let pv = Self.number(object["protocolVersion"]), pv >= 2 {
                    value.hostProtocolVersion = Int(pv)
                }
                if let width = Self.number(object["width"]), width > 0 { value.videoWidth = Int(width) }
                if let height = Self.number(object["height"]), height > 0 { value.videoHeight = Int(height) }
                if let lw = Self.number(object["logicalWidth"]), lw > 0 { value.logicalWidth = Int(lw) }
                if let lh = Self.number(object["logicalHeight"]), lh > 0 { value.logicalHeight = Int(lh) }
                if let sf = Self.number(object["scaleFactor"]), sf > 0 { value.scaleFactor = sf }
                if let codec = object["codec"] as? String { value.activeCodec = codec }
                if let vd = Self.boolean(object["virtualDisplay"]) { value.virtualDisplay = vd }
                if let platform = object["platform"] as? String { value.hostPlatform = platform }
                if value.hostProtocolVersion >= 2 {
                    state(value, value.live ? "live" : "connecting")
                }
                if value.hostProtocolVersion >= 2 && value.preferVideo {
                    try await sendHello(value, token)
                } else {
                    try await syncZoom(value, token)
                    try await requestFallback(value, token)
                }
            } else if type == "offer" || type == "rtc-failed" {
                if !value.helloSent {
                    try await requestFallback(value, token)
                }
            } else if type == "transport" {
                guard let kind = object["transport"] as? String, kind == "tunnel" || kind == "direct" else {
                    throw RemoteDesktopBridgeFailure(code: "invalid_message")
                }
                value.transportKind = kind
                if value.hostProtocolVersion >= 2 || kind == "direct" {
                    state(value, value.live ? "live" : "connecting")
                }
            } else if type == "direct-offer" {
                handleDirectOffer(object, value, token)
            } else if type == "stats" {
                value.lastHostStatsAt = ProcessInfo.processInfo.systemUptime
                var event: [String: Any] = [
                    "owner": value.owner,
                    "type": "stats",
                    "transport": value.transportKind,
                ]
                if let fps = Self.number(object["fps"]) { event["fps"] = fps }
                else { event["fps"] = value.measuredFps }
                if let rtt = value.rttMs { event["rttMs"] = rtt }
                if let bitrate = Self.number(object["bitrateKbps"]) { event["bitrateKbps"] = bitrate }
                if let vd = Self.boolean(object["virtualDisplay"]) {
                    value.virtualDisplay = vd
                    event["virtualDisplay"] = vd
                }
                if let codec = object["codec"] as? String {
                    value.activeCodec = codec
                    event["codec"] = codec
                }
                app?.send("remoteDesktop.event", event)
            } else if type == "clipboard" {
                guard let clipText = object["text"] as? String, clipText.utf8.count <= Self.maxClipboardBytes else {
                    throw RemoteDesktopBridgeFailure(code: "invalid_message")
                }
                app?.send("remoteDesktop.event", ["owner": value.owner, "type": "clipboard", "text": clipText])
            } else if type == "pong" {
                if let ts = Self.number(object["ts"]) {
                    let nowMs = ProcessInfo.processInfo.systemUptime * 1000
                    let rtt = Int(max(0, round(nowMs - ts)))
                    if rtt <= 60_000 { value.rttMs = rtt }
                    if rtt < 2_000, value.lastVideoSeq != nil, !value.needVideoKey {
                        value.lastVideoProgress = ProcessInfo.processInfo.systemUptime
                    }
                }
            } else if type != "ice" {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
        case .binary(let data):
            guard !data.isEmpty, data.count <= Self.maxBinaryFrameBytes else {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
            if data.count >= 16, data[data.startIndex] == 0x59, data[data.startIndex + 1] == 0x52 {
                try receiveYRFrame(data, value, token)
                return
            }
            // Raw v1 JPEG frame (0xFF 0xD8)
            if value.preferVideo && RemoteDesktopSurfaceRegistry.shared.hasSurface(for: value.owner) {
                guard value.fallback || value.helloSent else {
                    throw RemoteDesktopBridgeFailure(code: "invalid_message")
                }
                let delivered = RemoteDesktopSurfaceRegistry.shared.deliverJpegFrame(
                    owner: value.owner,
                    data: data,
                    width: value.videoWidth,
                    height: value.videoHeight
                )
                guard delivered else { return }
                value.lastVideoProgress = nil
                value.needVideoKey = false
                value.lastVideoSeq = nil
                frameDeadline(value, token)
                recordFrameMetrics(byteCount: data.count, value: value)
                // Raw JPEG is ACK-gated even after a v2 hardware encoder fallback.
                try await send(["type": "ack"], value, token)
                guard current(value, token) else { throw CancellationError() }
                let becameLive = !value.live
                value.failures = 0
                value.activeCodec = "jpeg"
                if becameLive {
                    value.live = true
                    state(value, "live")
                }
                emitVideoFrameEvent(value, width: value.videoWidth, height: value.videoHeight, codec: "jpeg", force: becameLive)
                return
            }
            guard value.fallback, value.pendingFrame == nil else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
            let decoded = try await Task.detached(priority: .userInitiated) { () throws -> (Int, Int, String) in
                guard let source = CGImageSourceCreateWithData(data as CFData, nil),
                      CGImageSourceGetType(source) as String? == "public.jpeg",
                      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                      let width = properties[kCGImagePropertyPixelWidth] as? Int,
                      let height = properties[kCGImagePropertyPixelHeight] as? Int,
                      width > 0, height > 0, width <= 2560, height <= 2560, width * height <= 2560 * 1440,
                      let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
                      image.width == width, image.height == height else { throw RemoteDesktopBridgeFailure(code: "decode_failed") }
                try Task.checkCancellation()
                return (width, height, "data:image/jpeg;base64," + data.base64EncodedString())
            }.value
            guard current(value, token) else { throw CancellationError() }
            value.frameSequence += 1; value.pendingFrame = value.frameSequence
            frameDeadline(value, token)
            app?.send("remoteDesktop.event", ["owner": value.owner, "type": "frame", "frame": value.frameSequence, "width": decoded.0, "height": decoded.1, "source": decoded.2])
        }
    }
    private func recoverVideo(_ value: Session, _ token: UUID) {
        guard !value.needVideoKey else { return }
        value.needVideoKey = true
        value.live = false
        state(value, "connecting")
        Task { [weak self, weak value] in
            guard let self, let value, self.current(value, token) else { return }
            try? await self.send(["type": "release"], value, token)
            if value.needVideoKey { try? await self.send(["type": "keyframe"], value, token) }
        }
    }
    private func receiveYRFrame(_ data: Data, _ value: Session, _ token: UUID) throws {
        let base = data.startIndex
        let version = data[base + 2]
        guard version == 0x01 else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
        let codecByte = data[base + 3]
        let codecName: String
        switch codecByte {
        case 0x01: codecName = "h264"
        case 0x02: codecName = "hevc"
        case 0x03: codecName = "jpeg"
        default: throw RemoteDesktopBridgeFailure(code: "invalid_message")
        }
        let flags = data[base + 4]
        let width = Int((UInt16(data[base + 6]) << 8) | UInt16(data[base + 7]))
        let height = Int((UInt16(data[base + 8]) << 8) | UInt16(data[base + 9]))
        let seq = (UInt32(data[base + 10]) << 24)
            | (UInt32(data[base + 11]) << 16)
            | (UInt32(data[base + 12]) << 8)
            | UInt32(data[base + 13])
        guard width > 0, width <= 7680, height > 0, height <= 4320, data.count > 16 else {
            throw RemoteDesktopBridgeFailure(code: "invalid_message")
        }
        let step = value.lastVideoSeq.map { seq &- $0 } ?? 1
        guard step > 0, step < 0x8000_0000 else { return }
        value.lastVideoSeq = seq
        if codecByte != 3, flags & 1 == 0, step != 1 || value.needVideoKey {
            recoverVideo(value, token)
            return
        }
        value.needVideoKey = false
        let payload = data.subdata(in: (base + 16)..<data.endIndex)
        let virtualDisplayActive = (flags & 0x04) != 0
        let dimensionsChanged = value.videoWidth != width || value.videoHeight != height
        let codecChanged = value.activeCodec != codecName
        value.videoWidth = width
        value.videoHeight = height
        value.activeCodec = codecName
        value.virtualDisplay = virtualDisplayActive

        let delivered = RemoteDesktopSurfaceRegistry.shared.deliverVideoFrame(
            owner: value.owner,
            codec: codecByte,
            flags: flags,
            width: width,
            height: height,
            seq: seq,
            payload: payload
        )
        guard delivered else {
            if value.live { recoverVideo(value, token) }
            return
        }
        value.lastVideoProgress = ProcessInfo.processInfo.systemUptime
        if value.videoAckSupported && value.direct == nil {
            enqueueVideoAck(seq, value, token)
        }
        frameDeadline(value, token)
        recordFrameMetrics(byteCount: data.count, value: value)
        let becameLive = !value.live
        value.failures = 0
        if becameLive {
            value.live = true
            state(value, "live")
        }
        emitVideoFrameEvent(
            value,
            width: width,
            height: height,
            codec: codecName,
            force: becameLive || dimensionsChanged || codecChanged
        )
    }
    private func enqueueVideoAck(_ seq: UInt32, _ value: Session, _ token: UUID) {
        value.pendingVideoAckSeq = seq
        guard !value.videoAckInFlight else { return }
        value.videoAckInFlight = true
        Task { [weak self, weak value] in
            while let self, let value, self.current(value, token) {
                guard let nextSeq = value.pendingVideoAckSeq else { break }
                value.pendingVideoAckSeq = nil
                guard value.videoAckSupported && value.direct == nil else { break }
                if value.queued < 8 {
                    try? await self.send(["type": "videoAck", "seq": Int(nextSeq)], value, token)
                }
            }
            if let value, value.attempt == token {
                value.videoAckInFlight = false
            }
        }
    }
    private func recordFrameMetrics(byteCount: Int, value: Session) {
        let now = ProcessInfo.processInfo.systemUptime
        value.statsWindowFrames += 1
        value.statsWindowBytes += byteCount
        let elapsed = now - value.statsWindowStart
        if elapsed >= 1.0 {
            value.measuredFps = round((Double(value.statsWindowFrames) / elapsed) * 10) / 10
            value.measuredBitrateKbps = Int(round((Double(value.statsWindowBytes) * 8.0 / 1000.0) / elapsed))
            value.statsWindowStart = now
            value.statsWindowFrames = 0
            value.statsWindowBytes = 0
            if value.live && now - value.lastHostStatsAt >= 1.5 {
                var stats: [String: Any] = [
                    "owner": value.owner,
                    "type": "stats",
                    "fps": value.measuredFps,
                    "bitrateKbps": value.measuredBitrateKbps,
                    "transport": value.transportKind,
                ]
                if let rtt = value.rttMs { stats["rttMs"] = rtt }
                if let codec = value.activeCodec { stats["codec"] = codec }
                if let vd = value.virtualDisplay { stats["virtualDisplay"] = vd }
                app?.send("remoteDesktop.event", stats)
            }
        }
    }
    private func emitVideoFrameEvent(_ value: Session, width: Int, height: Int, codec: String, force: Bool) {
        let now = ProcessInfo.processInfo.systemUptime
        if !force && now - value.lastVideoEventAt < 0.5 { return }
        value.lastVideoEventAt = now
        var event: [String: Any] = [
            "owner": value.owner,
            "type": "videoFrame",
            "width": width,
            "height": height,
            "codec": codec,
            "transport": value.transportKind,
        ]
        if value.measuredFps > 0 { event["fps"] = value.measuredFps }
        if let rtt = value.rttMs { event["rttMs"] = rtt }
        if value.measuredBitrateKbps > 0 { event["bitrateKbps"] = value.measuredBitrateKbps }
        if let vd = value.virtualDisplay { event["virtualDisplay"] = vd }
        app?.send("remoteDesktop.event", event)
    }
    private func handleDirectOffer(_ object: [String: Any], _ value: Session, _ token: UUID) {
        guard value.direct == nil, value.directOfferTask == nil,
              let endpoints = object["endpoints"] as? [String], !endpoints.isEmpty,
              let sessionIdHex = object["sessionId"] as? String,
              let sessionId = Self.decodeHex(sessionIdHex), sessionId.count == 16,
              let keyBase64 = object["key"] as? String,
              let keyData = Data(base64Encoded: keyBase64), keyData.count == 32 else {
            return
        }
        let symmetricKey = SymmetricKey(data: keyData)
        value.directOfferTask = Task { [weak self, weak value] in
            let channel = await RemoteDesktopDirectChannel.raceConnect(
                endpoints: endpoints,
                sessionId: sessionId,
                key: symmetricKey
            )
            await MainActor.run { [weak self, weak value] in
                guard let self, let value else {
                    if let channel { Task { await channel.close() } }
                    return
                }
                if value.attempt == token {
                    value.directOfferTask = nil
                }
                guard let channel, self.current(value, token), value.direct == nil else {
                    if let channel { Task { await channel.close() } }
                    return
                }
                value.direct = channel
                value.transportKind = "direct"
                self.state(value, value.live ? "live" : "connecting")
                value.directReader = Task { [weak self, weak value] in
                    while !Task.isCancelled {
                        do {
                            let message = try await channel.receive()
                            guard let self, let value, self.current(value, token) else { break }
                            try await self.receive(message, value, token)
                        } catch {
                            await MainActor.run { [weak self, weak value] in
                                guard let self, let value, self.current(value, token), value.direct != nil else { return }
                                let dropped = value.direct
                                value.direct = nil
                                value.directReader = nil
                                value.transportKind = "tunnel"
                                if let dropped { Task { await dropped.close() } }
                                self.state(value, value.live ? "live" : "connecting")
                                Task { try? await self.send(["type": "keyframe"], value, token) }
                            }
                            break
                        }
                    }
                }
            }
        }
    }
    private func syncZoom(_ value: Session, _ token: UUID) async throws {
        guard value.zoomSupported, value.socket != nil, !value.syncingZoom else { return }
        value.syncingZoom = true
        defer { if value.attempt == token { value.syncingZoom = false } }
        while current(value, token) && value.desiredZoom != value.sentZoom {
            let desired = value.desiredZoom
            try await send(["type": "view", "zoomed": desired], value, token)
            if current(value, token) { value.sentZoom = desired }
        }
    }
    private func send(_ message: [String: Any], _ value: Session, _ token: UUID) async throws {
        guard current(value, token), value.socket != nil || value.direct != nil, value.attemptError == nil, value.queued < 32 else { throw RemoteDesktopBridgeFailure(code: "connection_failed") }
        let data = try JSONSerialization.data(withJSONObject: message)
        guard data.count <= 96 * 1024, let text = String(data: data, encoding: .utf8) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
        let previous = value.writer
        let writeID = UUID()
        value.queued += 1
        let task = Task { [weak self, weak value] in
            if let previous { try await previous.value }
            try Task.checkCancellation()
            guard let self, let value, self.current(value, token), value.attemptError == nil else { throw CancellationError() }
            if let direct = value.direct {
                try await DesktopDeadline<Void>(discard: { _ in }).run(seconds: 10) {
                    try await direct.sendText(text)
                    if message["type"] as? String == "ping", let socket = value.socket {
                        try await socket.send(#"{"type":"ping"}"#)
                    }
                }
            } else if let socket = value.socket {
                try await DesktopDeadline<Void>(discard: { _ in }).run(seconds: 10) {
                    try await socket.send(text)
                }
            } else {
                throw RemoteDesktopBridgeFailure(code: "connection_failed")
            }
            guard self.current(value, token) else { throw CancellationError() }
        }
        value.writer = task; value.writerID = writeID
        defer {
            if value.attempt == token {
                value.queued -= 1
                if value.writerID == writeID { value.writer = nil; value.writerID = nil }
            }
        }
        do { try await task.value }
        catch { failAttempt(value, token, "connection_failed"); throw error }
    }
    private static func defaultViewport() -> Viewport {
        let bounds = UIScreen.main.bounds
        let scale = max(1.0, min(4.0, Double(UIScreen.main.scale)))
        let width = max(200, min(7680, Int(round(bounds.width))))
        let height = max(200, min(4320, Int(round(bounds.height))))
        return Viewport(width: width, height: height, scale: scale)
    }
    private static func parseViewport(_ dict: [String: Any]) -> Viewport? {
        guard let w = number(dict["width"]), let h = number(dict["height"]), let s = number(dict["scale"]),
              w >= 200, w <= 7680, h >= 200, h <= 4320, s >= 1, s <= 4 else { return nil }
        return Viewport(width: Int(round(w)), height: Int(round(h)), scale: s)
    }
    private static func decodeHex(_ hex: String) -> Data? {
        let bytes = Array(hex.utf8)
        guard bytes.count % 2 == 0, !bytes.isEmpty else { return nil }
        var out = Data(capacity: bytes.count / 2)
        func nibble(_ c: UInt8) -> UInt8? {
            switch c {
            case 48...57: return c - 48
            case 65...70: return c - 55
            case 97...102: return c - 87
            default: return nil
            }
        }
        var i = 0
        while i < bytes.count {
            guard let hi = nibble(bytes[i]), let lo = nibble(bytes[i + 1]) else { return nil }
            out.append((hi << 4) | lo)
            i += 2
        }
        return out
    }
    private static func boolean(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }; return number.boolValue
    }
    private static func number(_ value: Any?) -> Double? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else { return nil }; return number.doubleValue
    }
    private static func integer(_ value: Any?, in range: ClosedRange<Int>) -> Int? {
        guard let n = number(value), n.rounded() == n else { return nil }
        let i = Int(n)
        return range.contains(i) ? i : nil
    }
    private static func projectInput(_ value: [String: Any]) throws -> [String: Any] {
        guard let type = value["type"] as? String else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
        if type == "release" { return ["type": type] }
        if type == "pointer", let action = value["action"] as? String, ["move", "down", "up", "click", "right"].contains(action),
           let x = number(value["x"]), let y = number(value["y"]), (0...1).contains(x), (0...1).contains(y) {
            var projected: [String: Any] = ["type": type, "action": action, "x": x, "y": y]
            if let rawButton = value["button"] {
                guard let button = integer(rawButton, in: 0...2) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
                projected["button"] = button
            }
            if let rawButtons = value["buttons"] {
                guard let buttons = integer(rawButtons, in: 0...31) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
                projected["buttons"] = buttons
            }
            if let rawModifiers = value["modifiers"] {
                guard let modifiers = integer(rawModifiers, in: 0...31) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
                projected["modifiers"] = modifiers
            }
            return projected
        }
        if type == "scroll", let dx = number(value["dx"]), let dy = number(value["dy"]) {
            var projected: [String: Any] = ["type": type, "dx": max(-1000, min(1000, dx)), "dy": max(-1000, min(1000, dy))]
            if let rawX = value["x"] {
                guard let x = number(rawX), (0...1).contains(x) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
                projected["x"] = x
            }
            if let rawY = value["y"] {
                guard let y = number(rawY), (0...1).contains(y) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
                projected["y"] = y
            }
            if let rawModifiers = value["modifiers"] {
                guard let modifiers = integer(rawModifiers, in: 0...31) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
                projected["modifiers"] = modifiers
            }
            return projected
        }
        if type == "text", let text = value["text"] as? String, !text.isEmpty, text.utf16.count <= 1024 { return ["type": type, "text": text] }
        if type == "key", let key = value["key"] as? String,
           ["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Delete", "Home", "End", "PageUp", "PageDown"].contains(key) { return ["type": type, "key": key] }
        if type == "keyEvent", let action = value["action"] as? String, action == "down" || action == "up",
           let code = value["code"] as? String, w3cKeyCodes.contains(code) {
            var projected: [String: Any] = ["type": type, "action": action, "code": code]
            if let rawModifiers = value["modifiers"] {
                guard let modifiers = integer(rawModifiers, in: 0...31) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
                projected["modifiers"] = modifiers
            }
            if let rawRepeat = value["repeat"] {
                guard let repeatFlag = boolean(rawRepeat) else { throw RemoteDesktopBridgeFailure(code: "invalid_message") }
                projected["repeat"] = repeatFlag
            }
            return projected
        }
        if type == "clipboard", let action = value["action"] as? String, action == "set" || action == "get" {
            var projected: [String: Any] = ["type": type, "action": action]
            if action == "set" {
                guard let text = value["text"] as? String, text.utf8.count <= maxClipboardBytes else {
                    throw RemoteDesktopBridgeFailure(code: "invalid_message")
                }
                projected["text"] = text
            } else if value["text"] != nil && !(value["text"] is NSNull) {
                throw RemoteDesktopBridgeFailure(code: "invalid_message")
            }
            return projected
        }
        throw RemoteDesktopBridgeFailure(code: "invalid_message")
    }
}
