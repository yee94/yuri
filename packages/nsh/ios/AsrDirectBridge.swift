import Foundation

#if canImport(UIKit) && canImport(NativeShell)
import UIKit
import AVFoundation
import NativeShell

enum AsrDirectFailure: LocalizedError {
    case invalid
    case permissionDenied
    case audio
    case originDenied
    case transport(String)
    case busy

    var code: String {
        switch self {
        case .invalid: return "asr_direct_invalid"
        case .permissionDenied: return "asr_direct_permission_denied"
        case .audio: return "asr_direct_audio"
        case .originDenied: return "asr_direct_origin_not_allowed"
        case .transport(let reason): return reason
        case .busy: return "asr_direct_busy"
        }
    }

    var errorDescription: String? { code }
}

/// Validates that direct client WebSocket targets are strictly public `wss://`
/// origins explicitly allowlisted by the Host ticket.
enum AsrDirectOriginPolicy {
    static func normalizedWssOrigin(_ raw: String) -> String? {
        guard let comps = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              comps.scheme?.lowercased() == "wss",
              comps.user == nil,
              comps.password == nil,
              let host = comps.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }
        if isForbiddenHost(host) { return nil }
        if let port = comps.port, port != 443 {
            return "wss://\(host):\(port)"
        }
        return "wss://\(host)"
    }

    static func validate(urlString: String, allowedOrigins: [String]) throws -> URL {
        guard let targetOrigin = normalizedWssOrigin(urlString),
              let url = URL(string: urlString.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            throw AsrDirectFailure.originDenied
        }
        let allowed = Set(allowedOrigins.compactMap { normalizedWssOrigin($0) })
        guard !allowed.isEmpty, allowed.contains(targetOrigin) else {
            throw AsrDirectFailure.originDenied
        }
        return url
    }

    static func isForbiddenHost(_ rawHost: String) -> Bool {
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]")).lowercased()
        if host.isEmpty || host == "localhost" || host.hasSuffix(".localhost") || host.hasSuffix(".local") {
            return true
        }
        if host == "::1" || host == "::" || host.hasPrefix("fe80:") || host.hasPrefix("fc") || host.hasPrefix("fd") {
            return true
        }
        if host.hasPrefix("::ffff:") {
            return isForbiddenHost(String(host.dropFirst(7)))
        }
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        if parts.count == 4, let a = Int(parts[0]), let b = Int(parts[1]), let c = Int(parts[2]), let d = Int(parts[3]),
           (0...255).contains(a), (0...255).contains(b), (0...255).contains(c), (0...255).contains(d) {
            if a == 0 || a == 10 || a == 127 { return true }
            if a == 169 && b == 254 { return true }
            if a == 172 && (16...31).contains(b) { return true }
            if a == 192 && b == 168 { return true }
            if a == 100 && (64...127).contains(b) { return true }
        }
        return false
    }
}

@MainActor private final class AsrDirectPermissionWait {
    private var reply: CheckedContinuation<Bool, Never>?
    private var result: Bool?

    private func complete(_ value: Bool) {
        guard result == nil else { return }
        result = value
        reply?.resume(returning: value)
        reply = nil
    }

    func wait() async -> Bool {
        await withTaskCancellationHandler(operation: {
            await withCheckedContinuation { continuation in
                if let result {
                    continuation.resume(returning: result)
                    return
                }
                self.reply = continuation
                if Task.isCancelled {
                    complete(false)
                    return
                }
                let done: @Sendable (Bool) -> Void = { granted in
                    Task { @MainActor in self.complete(granted) }
                }
                if #available(iOS 17.0, *) {
                    AVAudioApplication.requestRecordPermission(completionHandler: done)
                } else {
                    AVAudioSession.sharedInstance().requestRecordPermission(done)
                }
            }
        }, onCancel: {
            Task { @MainActor in self.complete(false) }
        })
    }
}

/// Low-latency in-memory microphone capture backed by AVAudioEngine + AppleOpusEncoder.
/// Streams 60ms batches (three 20ms length-prefixed Opus frames or 1920B PCM16LE)
/// without writing temporary files or waiting on a polling loop.
private final class AsrDirectAudioCapture: @unchecked Sendable {
    enum Format: String {
        case opus20ms = "opus-20ms"
        case pcm16 = "pcm16-16k"
    }

    private let captureId: String
    private let format: Format
    private let maxPcmBytes: Int
    private let onChunk: @Sendable (Data, Double) -> Void
    private let onLimit: @Sendable () -> Void

    private let queue = DispatchQueue(label: "com.yee94.yuri.nsh.asr-direct-audio")
    private var engine: AVAudioEngine?
    private var converter: AVAudioConverter?
    private var targetFormat: AVAudioFormat?
    #if canImport(AudioToolbox)
    private var opusEncoder: AppleOpusEncoder?
    #endif
    private var pcmCarry = Data()
    private var opusBatch = Data()
    private var opusBatchFrames = 0
    private var totalPcmBytes = 0
    private var active = false
    private var sessionActivated = false

    init(
        captureId: String,
        format: Format,
        maximumSeconds: Int,
        onChunk: @escaping @Sendable (Data, Double) -> Void,
        onLimit: @escaping @Sendable () -> Void
    ) {
        self.captureId = captureId
        self.format = format
        let clampedSec = max(1, min(60, maximumSeconds))
        self.maxPcmBytes = clampedSec * 32_000
        self.onChunk = onChunk
        self.onLimit = onLimit
    }

    func start() throws {
        guard let target = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: 16_000,
            channels: 1,
            interleaved: true
        ) else {
            throw AsrDirectFailure.audio
        }
        #if canImport(AudioToolbox)
        if format == .opus20ms {
            guard let enc = AppleOpusEncoder(bitrateBps: 20_000) else {
                throw AsrDirectFailure.audio
            }
            self.opusEncoder = enc
        }
        #else
        if format == .opus20ms { throw AsrDirectFailure.audio }
        #endif

        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.record, mode: .measurement)
            try session.setActive(true)
            sessionActivated = true

            let engine = AVAudioEngine()
            let inputNode = engine.inputNode
            let inputFormat = inputNode.outputFormat(forBus: 0)
            guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
                  let converter = AVAudioConverter(from: inputFormat, to: target) else {
                throw AsrDirectFailure.audio
            }

            self.targetFormat = target
            self.converter = converter
            self.engine = engine
            self.active = true

            let tapFrames = AVAudioFrameCount(max(320, Int((inputFormat.sampleRate * 0.02).rounded())))
            inputNode.installTap(onBus: 0, bufferSize: tapFrames, format: inputFormat) { [weak self] buffer, _ in
                guard let self else { return }
                self.queue.async {
                    self.processBuffer(buffer)
                }
            }
            engine.prepare()
            try engine.start()
        } catch {
            cancel()
            throw error
        }
    }

    func stopAndFlushTail() -> Data {
        stopEngine()
        var tail = Data()
        queue.sync {
            active = false
            switch format {
            case .opus20ms:
                #if canImport(AudioToolbox)
                if let enc = opusEncoder {
                    while pcmCarry.count >= 640 {
                        let block = Data(pcmCarry.prefix(640))
                        pcmCarry.removeFirst(640)
                        appendEncodedOpusFrame(enc, pcm640: block, into: &opusBatch)
                    }
                    if !pcmCarry.isEmpty {
                        var padded = pcmCarry
                        padded.append(Data(repeating: 0, count: 640 - padded.count))
                        pcmCarry.removeAll(keepingCapacity: false)
                        appendEncodedOpusFrame(enc, pcm640: padded, into: &opusBatch)
                    }
                }
                #endif
                tail = opusBatch
                opusBatch.removeAll(keepingCapacity: false)
                opusBatchFrames = 0
            case .pcm16:
                if pcmCarry.count % 2 != 0 { pcmCarry.removeLast() }
                tail = pcmCarry
                pcmCarry.removeAll(keepingCapacity: false)
            }
        }
        deactivateSession()
        return tail
    }

    func cancel() {
        stopEngine()
        queue.sync {
            active = false
            pcmCarry.removeAll(keepingCapacity: false)
            opusBatch.removeAll(keepingCapacity: false)
            opusBatchFrames = 0
        }
        deactivateSession()
    }

    private func stopEngine() {
        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            self.engine = nil
        }
        converter = nil
        targetFormat = nil
    }

    private func deactivateSession() {
        if sessionActivated {
            sessionActivated = false
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private func processBuffer(_ inputBuffer: AVAudioPCMBuffer) {
        guard active, let converter, let targetFormat else { return }
        let ratio = targetFormat.sampleRate / max(1.0, inputBuffer.format.sampleRate)
        let outCap = AVAudioFrameCount(max(64, Int(ceil(Double(inputBuffer.frameLength) * ratio)) + 32))
        guard let outBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outCap) else { return }

        var provided = false
        var convError: NSError?
        let status = converter.convert(to: outBuffer, error: &convError) { _, outStatus in
            if provided {
                outStatus.pointee = .noDataNow
                return nil
            }
            provided = true
            outStatus.pointee = .haveData
            return inputBuffer
        }
        guard convError == nil, status != .error, outBuffer.frameLength > 0,
              let ch = outBuffer.int16ChannelData else { return }

        let byteCount = Int(outBuffer.frameLength) * 2
        let pcm = Data(bytes: ch[0], count: byteCount)
        if totalPcmBytes + byteCount > maxPcmBytes {
            active = false
            onLimit()
            return
        }
        totalPcmBytes += byteCount
        let level = VoiceRecognitionPCM.level(pcm)
        pcmCarry.append(pcm)

        switch format {
        case .opus20ms:
            #if canImport(AudioToolbox)
            guard let enc = opusEncoder else { return }
            while pcmCarry.count >= 640 {
                let block = Data(pcmCarry.prefix(640))
                pcmCarry.removeFirst(640)
                if appendEncodedOpusFrame(enc, pcm640: block, into: &opusBatch) {
                    opusBatchFrames += 1
                }
            }
            // Emit every 3 frames (60ms) for low latency + low bridge overhead.
            if opusBatchFrames >= 3 && !opusBatch.isEmpty {
                let chunk = opusBatch
                opusBatch.removeAll(keepingCapacity: true)
                opusBatchFrames = 0
                onChunk(chunk, level)
            }
            #endif
        case .pcm16:
            // Emit 60ms (1920 bytes) chunks.
            while pcmCarry.count >= 1920 {
                let chunk = Data(pcmCarry.prefix(1920))
                pcmCarry.removeFirst(1920)
                onChunk(chunk, level)
            }
        }
    }

    #if canImport(AudioToolbox)
    @discardableResult
    private func appendEncodedOpusFrame(_ encoder: AppleOpusEncoder, pcm640: Data, into dest: inout Data) -> Bool {
        guard let pkt = encoder.encodeFrame20ms(pcm640), !pkt.isEmpty, pkt.count <= Int(UInt16.max) else {
            return false
        }
        let len = UInt16(pkt.count)
        dest.append(UInt8(len & 0xff))
        dest.append(UInt8((len >> 8) & 0xff))
        dest.append(pkt)
        return true
    }
    #endif
}

@MainActor private final class AsrDirectSocket: NSObject, URLSessionWebSocketDelegate {
    private let socketId: String
    private let request: URLRequest
    private let onMessage: @MainActor (String, String) -> Void
    private let onClose: @MainActor (Int, String) -> Void
    private let onError: @MainActor (String) -> Void

    private var session: URLSession?
    private var task: URLSessionWebSocketTask?
    private var openContinuation: CheckedContinuation<Void, Error>?
    private var opened = false
    private var closed = false

    init(
        socketId: String,
        request: URLRequest,
        onMessage: @escaping @MainActor (String, String) -> Void,
        onClose: @escaping @MainActor (Int, String) -> Void,
        onError: @escaping @MainActor (String) -> Void
    ) {
        self.socketId = socketId
        self.request = request
        self.onMessage = onMessage
        self.onClose = onClose
        self.onError = onError
    }

    func open() async throws {
        try Task.checkCancellation()
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 120
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        self.session = session
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = 1024 * 1024
        self.task = task

        try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                self.openContinuation = cont
                task.resume()
            }
        }, onCancel: {
            Task { @MainActor [weak self] in self?.close(code: 1000, reason: "") }
        })
        receiveLoop()
    }

    func sendText(_ text: String) {
        guard !closed, let task else { return }
        task.send(.string(text)) { [weak self] error in
            guard let error else { return }
            Task { @MainActor [weak self] in self?.fail(error.localizedDescription) }
        }
    }

    func sendBinary(_ data: Data) {
        guard !closed, let task else { return }
        task.send(.data(data)) { [weak self] error in
            guard let error else { return }
            Task { @MainActor [weak self] in self?.fail(error.localizedDescription) }
        }
    }

    func close(code: Int, reason: String) {
        guard !closed else { return }
        closed = true
        let cont = openContinuation
        openContinuation = nil
        cont?.resume(throwing: CancellationError())
        let wsCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure
        task?.cancel(with: wsCode, reason: reason.data(using: .utf8))
        task = nil
        session?.invalidateAndCancel()
        session = nil
    }

    private func receiveLoop() {
        guard !closed, let task else { return }
        task.receive { [weak self] result in
            Task { @MainActor [weak self] in
                guard let self, !self.closed else { return }
                switch result {
                case .success(let message):
                    switch message {
                    case .string(let text):
                        self.onMessage("text", text)
                    case .data(let data):
                        self.onMessage("binary", data.base64EncodedString())
                    @unknown default:
                        break
                    }
                    self.receiveLoop()
                case .failure(let error):
                    if !self.closed {
                        self.fail(error.localizedDescription)
                    }
                }
            }
        }
    }

    private func fail(_ message: String) {
        guard !closed else { return }
        closed = true
        let cont = openContinuation
        openContinuation = nil
        task?.cancel(with: .abnormalClosure, reason: nil)
        task = nil
        session?.invalidateAndCancel()
        session = nil
        if let cont {
            cont.resume(throwing: AsrDirectFailure.transport(message))
        } else {
            onError(message)
        }
    }

    private func handlePeerClose(code: Int, reason: String) {
        guard !closed else { return }
        closed = true
        let cont = openContinuation
        openContinuation = nil
        task = nil
        session?.invalidateAndCancel()
        session = nil
        if let cont {
            cont.resume(throwing: AsrDirectFailure.transport("websocket_closed_\(code)"))
        } else {
            onClose(code, reason)
        }
    }

    nonisolated func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    nonisolated func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        Task { @MainActor [weak self] in
            guard let self, !self.closed, !self.opened else { return }
            self.opened = true
            let cont = self.openContinuation
            self.openContinuation = nil
            cont?.resume()
        }
    }

    nonisolated func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        let code = closeCode.rawValue
        let reasonText = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        Task { @MainActor [weak self] in
            self?.handlePeerClose(code: code, reason: reasonText)
        }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let status = (task.response as? HTTPURLResponse)?.statusCode
        let desc = error?.localizedDescription ?? (status.map { "http_\($0)" } ?? "websocket_closed")
        Task { @MainActor [weak self] in
            guard let self, !self.closed else { return }
            self.fail(desc)
        }
    }
}

/// Generic direct-ASR native bridge (in-memory mic+Opus capture and direct
/// allowlisted WebSocket with custom headers/subprotocols). Contains zero
/// third-party ASR protocol knowledge.
@MainActor final class AsrDirectBridge {
    private weak var app: NshAppView?
    private let beforeCapture: () -> Void
    private var activeCaptureId: String?
    private var activeCapture: AsrDirectAudioCapture?
    private var sockets: [String: AsrDirectSocket] = [:]
    private var observers: [NSObjectProtocol] = []

    private static let forbiddenHeaders: Set<String> = [
        "host", "upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "content-length"
    ]

    init(app: NshAppView, beforeCapture: @escaping () -> Void) {
        self.app = app
        self.beforeCapture = beforeCapture

        app.handle("asrDirect.capabilities") { _ async throws -> Any? in
            var formats = ["pcm16-16k"]
            #if canImport(AudioToolbox)
            if AppleOpusEncoder(bitrateBps: 20_000) != nil {
                formats.insert("opus-20ms", at: 0)
            }
            #endif
            return [
                "audioFormats": formats,
                "websocket": true,
                "maximumSeconds": 60
            ]
        }

        app.handle("asrDirect.captureStart") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            return try await self.captureStart(input)
        }

        app.handle("asrDirect.captureStop") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            return try self.captureStop(input)
        }

        app.handle("asrDirect.captureCancel") { [weak self] input async throws -> Any? in
            self?.captureCancel(input)
            return nil
        }

        app.handle("asrDirect.wsOpen") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            return try await self.wsOpen(input)
        }

        app.handle("asrDirect.wsSend") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            try self.wsSend(input)
            return nil
        }

        app.handle("asrDirect.wsClose") { [weak self] input async throws -> Any? in
            self?.wsClose(input)
            return nil
        }

        for name in [
            UIApplication.willResignActiveNotification,
            UIApplication.didEnterBackgroundNotification,
            AVAudioSession.interruptionNotification,
            AVAudioSession.mediaServicesWereResetNotification,
            AVAudioSession.routeChangeNotification
        ] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                if name == AVAudioSession.routeChangeNotification,
                   (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) != AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
                    return
                }
                Task { @MainActor [weak self] in self?.invalidate() }
            })
        }
    }

    deinit {
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    func invalidate() {
        let captureId = activeCaptureId
        activeCaptureId = nil
        activeCapture?.cancel()
        activeCapture = nil
        let existing = sockets
        sockets.removeAll()
        for socket in existing.values {
            socket.close(code: 1000, reason: "")
        }
        if let captureId {
            app?.send("asrDirect.invalidated", ["captureId": captureId])
        }
    }

    private func requestPermission() async -> Bool {
        if #available(iOS 17.0, *) {
            switch AVAudioApplication.shared.recordPermission {
            case .granted: return true
            case .denied: return false
            default: return await AsrDirectPermissionWait().wait()
            }
        } else {
            switch AVAudioSession.sharedInstance().recordPermission {
            case .granted: return true
            case .denied: return false
            default: return await AsrDirectPermissionWait().wait()
            }
        }
    }

    private func captureStart(_ raw: Any?) async throws -> [String: Any] {
        guard let obj = raw as? [String: Any],
              let captureId = obj["captureId"] as? String, !captureId.isEmpty, captureId.count <= 128,
              let formatStr = obj["format"] as? String,
              let format = AsrDirectAudioCapture.Format(rawValue: formatStr) else {
            throw AsrDirectFailure.invalid
        }
        guard UIApplication.shared.applicationState == .active else {
            throw AsrDirectFailure.audio
        }
        guard activeCapture == nil else {
            throw AsrDirectFailure.busy
        }
        let maxSeconds = (obj["maximumSeconds"] as? NSNumber)?.intValue ?? 60

        beforeCapture()
        guard await requestPermission() else {
            throw AsrDirectFailure.permissionDenied
        }
        guard UIApplication.shared.applicationState == .active, activeCapture == nil else {
            throw AsrDirectFailure.busy
        }

        let capture = AsrDirectAudioCapture(
            captureId: captureId,
            format: format,
            maximumSeconds: maxSeconds,
            onChunk: { [weak self] chunk, level in
                let b64 = chunk.base64EncodedString()
                Task { @MainActor [weak self] in
                    guard let self, self.activeCaptureId == captureId else { return }
                    self.app?.send("asrDirect.audio", [
                        "captureId": captureId,
                        "data": b64,
                        "level": level
                    ])
                }
            },
            onLimit: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.activeCaptureId == captureId else { return }
                    self.invalidate()
                }
            }
        )
        try capture.start()
        activeCaptureId = captureId
        activeCapture = capture
        return ["captureId": captureId]
    }

    private func captureStop(_ raw: Any?) throws -> [String: Any] {
        guard let obj = raw as? [String: Any],
              let captureId = obj["captureId"] as? String else {
            throw AsrDirectFailure.invalid
        }
        guard activeCaptureId == captureId, let capture = activeCapture else {
            return ["tail": ""]
        }
        activeCaptureId = nil
        activeCapture = nil
        let tail = capture.stopAndFlushTail()
        return ["tail": tail.base64EncodedString()]
    }

    private func captureCancel(_ raw: Any?) {
        guard let obj = raw as? [String: Any],
              let captureId = obj["captureId"] as? String else { return }
        guard activeCaptureId == captureId else { return }
        activeCaptureId = nil
        activeCapture?.cancel()
        activeCapture = nil
    }

    private func wsOpen(_ raw: Any?) async throws -> [String: Any] {
        guard let obj = raw as? [String: Any],
              let socketId = obj["socketId"] as? String, !socketId.isEmpty, socketId.count <= 128,
              let urlStr = obj["url"] as? String,
              let allowedOrigins = obj["allowedOrigins"] as? [String] else {
            throw AsrDirectFailure.invalid
        }
        guard sockets.count < 8 else { throw AsrDirectFailure.busy }
        let url = try AsrDirectOriginPolicy.validate(urlString: urlStr, allowedOrigins: allowedOrigins)

        var request = URLRequest(url: url)
        request.timeoutInterval = 15
        if let headers = obj["headers"] as? [String: Any] {
            for (k, v) in headers {
                let lower = k.lowercased()
                if Self.forbiddenHeaders.contains(lower) { continue }
                if let strVal = v as? String {
                    request.setValue(strVal, forHTTPHeaderField: k)
                }
            }
        }
        if let protocols = obj["protocols"] as? [String], !protocols.isEmpty {
            let clean = protocols.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            if !clean.isEmpty {
                request.setValue(clean.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
            }
        }

        let socket = AsrDirectSocket(
            socketId: socketId,
            request: request,
            onMessage: { [weak self] kind, data in
                self?.app?.send("asrDirect.wsMessage", [
                    "socketId": socketId,
                    "kind": kind,
                    "data": data
                ])
            },
            onClose: { [weak self] code, reason in
                self?.sockets.removeValue(forKey: socketId)
                self?.app?.send("asrDirect.wsClose", [
                    "socketId": socketId,
                    "code": code,
                    "reason": reason
                ])
            },
            onError: { [weak self] message in
                self?.sockets.removeValue(forKey: socketId)
                self?.app?.send("asrDirect.wsError", [
                    "socketId": socketId,
                    "message": message
                ])
            }
        )
        sockets[socketId] = socket
        do {
            try await socket.open()
            return ["socketId": socketId]
        } catch {
            sockets.removeValue(forKey: socketId)
            socket.close(code: 1000, reason: "")
            throw error
        }
    }

    private func wsSend(_ raw: Any?) throws {
        guard let obj = raw as? [String: Any],
              let socketId = obj["socketId"] as? String,
              let kind = obj["kind"] as? String,
              let data = obj["data"] as? String,
              let socket = sockets[socketId] else {
            return
        }
        if kind == "binary" {
            guard let bytes = Data(base64Encoded: data) else { throw AsrDirectFailure.invalid }
            socket.sendBinary(bytes)
        } else {
            socket.sendText(data)
        }
    }

    private func wsClose(_ raw: Any?) {
        guard let obj = raw as? [String: Any],
              let socketId = obj["socketId"] as? String,
              let socket = sockets.removeValue(forKey: socketId) else {
            return
        }
        let code = (obj["code"] as? NSNumber)?.intValue ?? 1000
        let reason = obj["reason"] as? String ?? ""
        socket.close(code: code, reason: reason)
    }
}
#endif
