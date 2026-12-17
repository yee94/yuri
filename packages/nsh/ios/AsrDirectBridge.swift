import Foundation
#if canImport(CryptoKit)
import CryptoKit
#endif
#if canImport(CommonCrypto)
import CommonCrypto
#endif
#if canImport(JavaScriptCore)
import JavaScriptCore
#endif
#if canImport(Security)
import Security
#endif
#if canImport(AudioToolbox)
import AudioToolbox
#endif

#if canImport(AudioToolbox)
final class AppleOpusEncoder {
    private var converter: AudioConverterRef?
    private var outBuffer = [UInt8](repeating: 0, count: 4096)

    private struct InputState {
        var ptr: UnsafeMutableRawPointer?
        var byteLen: UInt32
        var consumed: Bool
    }

    init?(bitrateBps: UInt32 = 20_000) {
        var inDesc = AudioStreamBasicDescription(
            mSampleRate: 16_000,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
            mBytesPerPacket: 2,
            mFramesPerPacket: 1,
            mBytesPerFrame: 2,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 16,
            mReserved: 0
        )
        var outDesc = AudioStreamBasicDescription(
            mSampleRate: 16_000,
            mFormatID: kAudioFormatOpus,
            mFormatFlags: 0,
            mBytesPerPacket: 0,
            mFramesPerPacket: 320,
            mBytesPerFrame: 0,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 0,
            mReserved: 0
        )
        var conv: AudioConverterRef?
        guard AudioConverterNew(&inDesc, &outDesc, &conv) == noErr, let conv else { return nil }
        var rate = bitrateBps
        _ = AudioConverterSetProperty(conv, kAudioConverterEncodeBitRate, UInt32(MemoryLayout<UInt32>.size), &rate)
        self.converter = conv
    }

    deinit {
        if let conv = converter { AudioConverterDispose(conv) }
    }

    func encodeFrame20ms(_ pcm640: Data) -> Data? {
        guard let conv = converter, pcm640.count == 640 else { return nil }
        var local = [UInt8](pcm640)
        return local.withUnsafeMutableBytes { inRaw -> Data? in
            var state = InputState(ptr: inRaw.baseAddress, byteLen: 640, consumed: false)
            var packetCount: UInt32 = 1
            var packetDesc = AudioStreamPacketDescription()
            let capacity = UInt32(outBuffer.count)
            var writtenLen = 0
            let status: OSStatus = outBuffer.withUnsafeMutableBytes { outRaw in
                var outList = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(
                        mNumberChannels: 1,
                        mDataByteSize: capacity,
                        mData: outRaw.baseAddress
                    )
                )
                return withUnsafeMutablePointer(to: &state) { statePtr in
                    AudioConverterFillComplexBuffer(
                        conv,
                        { _, ioPackets, ioData, _, userData in
                            guard let userData else { ioPackets.pointee = 0; return noErr }
                            let st = userData.assumingMemoryBound(to: InputState.self)
                            if st.pointee.consumed || st.pointee.byteLen == 0 {
                                ioPackets.pointee = 0
                                ioData.pointee.mBuffers.mDataByteSize = 0
                                ioData.pointee.mBuffers.mData = nil
                                return noErr
                            }
                            st.pointee.consumed = true
                            ioPackets.pointee = st.pointee.byteLen / 2
                            ioData.pointee.mBuffers.mNumberChannels = 1
                            ioData.pointee.mBuffers.mDataByteSize = st.pointee.byteLen
                            ioData.pointee.mBuffers.mData = st.pointee.ptr
                            return noErr
                        },
                        statePtr,
                        &packetCount,
                        &outList,
                        &packetDesc
                    )
                }
            }
            guard status == noErr, packetCount > 0 else { return nil }
            writtenLen = Int(packetDesc.mDataByteSize)
            guard writtenLen > 0, writtenLen <= outBuffer.count else { return nil }
            return Data(outBuffer.prefix(writtenLen))
        }
    }
}
#endif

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

#if canImport(CryptoKit) && canImport(CommonCrypto)
enum AsrDirectCrypto {
    static func md5Hex(_ data: Data) -> String {
        Insecure.MD5.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    static func randomBytes(_ count: Int) -> Data {
        let clamped = max(0, min(4096, count))
        guard clamped > 0 else { return Data() }
        var bytes = [UInt8](repeating: 0, count: clamped)
        #if canImport(Security)
        let status = SecRandomCopyBytes(kSecRandomDefault, clamped, &bytes)
        if status == errSecSuccess {
            return Data(bytes)
        }
        #endif
        for i in 0..<clamped {
            bytes[i] = UInt8.random(in: 0...255)
        }
        return Data(bytes)
    }

    static func normalizeAes256Key(_ keyData: Data) throws -> Data {
        if keyData.count == 32 { return keyData }
        if keyData.count == 64, let hex = String(data: keyData, encoding: .ascii) {
            var decoded = Data(capacity: 32)
            var idx = hex.startIndex
            while idx < hex.endIndex {
                let next = hex.index(idx, offsetBy: 2)
                guard let byte = UInt8(hex[idx..<next], radix: 16) else {
                    throw AsrDirectFailure.invalid
                }
                decoded.append(byte)
                idx = next
            }
            if decoded.count == 32 { return decoded }
        }
        throw AsrDirectFailure.invalid
    }

    static func aes256Ecb(key: Data, data: Data, encrypt: Bool) throws -> Data {
        let normKey = try normalizeAes256Key(key)
        let outCap = data.count + kCCBlockSizeAES128
        var outBytes = [UInt8](repeating: 0, count: outCap)
        var outMoved = 0
        var dummy: UInt8 = 0

        let status: CCCryptorStatus = normKey.withUnsafeBytes { keyRaw in
            data.withUnsafeBytes { inRaw in
                withUnsafeBytes(of: &dummy) { dummyRaw in
                    let inPtr = data.isEmpty ? dummyRaw.baseAddress : inRaw.baseAddress
                    return CCCrypt(
                        encrypt ? CCOperation(kCCEncrypt) : CCOperation(kCCDecrypt),
                        CCAlgorithm(kCCAlgorithmAES),
                        CCOptions(kCCOptionECBMode | kCCOptionPKCS7Padding),
                        keyRaw.baseAddress,
                        kCCKeySizeAES256,
                        nil,
                        inPtr,
                        data.count,
                        &outBytes,
                        outCap,
                        &outMoved
                    )
                }
            }
        }
        guard status == kCCSuccess else {
            throw AsrDirectFailure.transport("aes256_ecb_failed_\(status)")
        }
        return Data(outBytes.prefix(outMoved))
    }
}
#endif

@MainActor final class AsrDirectSocket: NSObject, URLSessionWebSocketDelegate {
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

#if canImport(JavaScriptCore) && canImport(CryptoKit) && canImport(CommonCrypto)
/// Persistent JavaScriptCore runtime for direct ASR plugin drivers.
/// Compiles each driver ONCE per hash and retains the compiled factory in memory
/// across dictations, while executing crypto and allowlisted wss:// sockets natively.
final class AsrDirectDriverRuntime: @unchecked Sendable {
    private static let forbiddenHeaders: Set<String> = [
        "host", "upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "content-length"
    ]

    private let jscQueue = DispatchQueue(label: "com.yee94.yuri.nsh.asr-direct-jsc")
    private let onPartial: @Sendable (String, String) -> Void
    private let onError: @Sendable (String, String, Bool) -> Void

    private var vm: JSVirtualMachine?
    private var ctx: JSContext?
    private var timers: [Int: DispatchWorkItem] = [:]
    private var nextTimerId = 0
    private var nextReqId = 0
    private var pendingStart: [Int: CheckedContinuation<Void, Error>] = [:]
    private var pendingFinish: [Int: CheckedContinuation<String, Error>] = [:]

    // MainActor-owned socket & allowlist registry for sessions executed inside JSC.
    private final class SocketStore: @unchecked Sendable {
        var allowedOriginsBySession: [String: [String]] = [:]
        var socketsById: [String: (sessionId: String, socket: AsrDirectSocket)] = [:]
    }
    private let socketStore = SocketStore()

    init(
        onPartial: @escaping @Sendable (String, String) -> Void,
        onError: @escaping @Sendable (String, String, Bool) -> Void
    ) {
        self.onPartial = onPartial
        self.onError = onError
    }

    func loadDriver(hash: String, code: String) async throws -> Bool {
        try await withCheckedThrowingContinuation { cont in
            jscQueue.async {
                do {
                    let context = try self.ensureContextLocked()
                    guard let hostObj = context.objectForKeyedSubscript("__yuriAsr"),
                          let fn = hostObj.objectForKeyedSubscript("loadDriver") else {
                        throw AsrDirectFailure.transport("asr_direct_jsc_bootstrap_missing")
                    }
                    context.exception = nil
                    let result = fn.call(withArguments: [hash, code])
                    if let exc = context.exception {
                        context.exception = nil
                        throw AsrDirectFailure.transport(exc.toString() ?? "asr_direct_driver_compile_failed")
                    }
                    cont.resume(returning: result?.toBool() ?? false)
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    func startSession(
        sessionId: String,
        hash: String,
        ticketJson: String,
        allowedOrigins: [String],
        replayAll: Bool
    ) async throws {
        await MainActor.run {
            self.socketStore.allowedOriginsBySession[sessionId] = allowedOrigins
        }
        do {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                jscQueue.async {
                    do {
                        let context = try self.ensureContextLocked()
                        guard let hostObj = context.objectForKeyedSubscript("__yuriAsr"),
                              let fn = hostObj.objectForKeyedSubscript("startSession") else {
                            throw AsrDirectFailure.transport("asr_direct_jsc_bootstrap_missing")
                        }
                        self.nextReqId += 1
                        let reqId = self.nextReqId
                        self.pendingStart[reqId] = cont
                        context.exception = nil
                        _ = fn.call(withArguments: [reqId, sessionId, hash, ticketJson, replayAll])
                        if let exc = context.exception {
                            context.exception = nil
                            if let pending = self.pendingStart.removeValue(forKey: reqId) {
                                pending.resume(throwing: AsrDirectFailure.transport(exc.toString() ?? "asr_direct_start_failed"))
                            }
                        }
                    } catch {
                        cont.resume(throwing: error)
                    }
                }
            }
        } catch {
            if !replayAll {
                cancelSession(sessionId: sessionId)
            }
            throw error
        }
    }

    func pushAudio(sessionId: String, data: Data) {
        guard !data.isEmpty else { return }
        let b64 = data.base64EncodedString()
        jscQueue.async {
            guard let context = self.ctx,
                  let hostObj = context.objectForKeyedSubscript("__yuriAsr"),
                  let fn = hostObj.objectForKeyedSubscript("pushAudio") else {
                return
            }
            context.exception = nil
            _ = fn.call(withArguments: [sessionId, b64])
            context.exception = nil
        }
    }

    func finishSession(sessionId: String, tail: Data) async throws -> String {
        let tailB64 = tail.isEmpty ? "" : tail.base64EncodedString()
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<String, Error>) in
            jscQueue.async {
                guard let context = self.ctx,
                      let hostObj = context.objectForKeyedSubscript("__yuriAsr"),
                      let fn = hostObj.objectForKeyedSubscript("finishSession") else {
                    cont.resume(throwing: AsrDirectFailure.transport("asr_direct_session_missing"))
                    return
                }
                self.nextReqId += 1
                let reqId = self.nextReqId
                self.pendingFinish[reqId] = cont
                context.exception = nil
                _ = fn.call(withArguments: [reqId, sessionId, tailB64])
                if let exc = context.exception {
                    context.exception = nil
                    if let pending = self.pendingFinish.removeValue(forKey: reqId) {
                        pending.resume(throwing: AsrDirectFailure.transport(exc.toString() ?? "asr_direct_finish_failed"))
                    }
                }
            }
        }
    }

    func cancelSession(sessionId: String) {
        Task { @MainActor [socketStore] in
            socketStore.allowedOriginsBySession.removeValue(forKey: sessionId)
            let toClose = socketStore.socketsById.filter { $0.value.sessionId == sessionId }
            for (sid, entry) in toClose {
                socketStore.socketsById.removeValue(forKey: sid)
                entry.socket.close(code: 1000, reason: "")
            }
        }
        jscQueue.async {
            if let context = self.ctx,
               let hostObj = context.objectForKeyedSubscript("__yuriAsr"),
               let fn = hostObj.objectForKeyedSubscript("cancelSession") {
                context.exception = nil
                _ = fn.call(withArguments: [sessionId])
                context.exception = nil
            }
        }
    }

    func invalidateAll() {
        Task { @MainActor [socketStore] in
            socketStore.allowedOriginsBySession.removeAll()
            let all = socketStore.socketsById
            socketStore.socketsById.removeAll()
            for entry in all.values {
                entry.socket.close(code: 1000, reason: "")
            }
        }
        jscQueue.async {
            for (_, item) in self.timers { item.cancel() }
            self.timers.removeAll()
            let starts = self.pendingStart
            self.pendingStart.removeAll()
            for cont in starts.values { cont.resume(throwing: CancellationError()) }
            let finishes = self.pendingFinish
            self.pendingFinish.removeAll()
            for cont in finishes.values { cont.resume(throwing: CancellationError()) }
            if let context = self.ctx,
               let hostObj = context.objectForKeyedSubscript("__yuriAsr"),
               let fn = hostObj.objectForKeyedSubscript("cancelAll") {
                context.exception = nil
                _ = fn.call(withArguments: [])
                context.exception = nil
            }
        }
    }

    private func ensureContextLocked() throws -> JSContext {
        if let existing = ctx { return existing }
        guard let vm = JSVirtualMachine(), let context = JSContext(virtualMachine: vm) else {
            throw AsrDirectFailure.transport("asr_direct_jsc_init_failed")
        }
        self.vm = vm
        self.ctx = context

        let setTimeoutFn: @convention(block) (JSValue, Double) -> Int = { [weak self] callback, delayMs in
            guard let self else { return 0 }
            self.nextTimerId += 1
            let id = self.nextTimerId
            let item = DispatchWorkItem { [weak self] in
                guard let self, self.timers.removeValue(forKey: id) != nil else { return }
                _ = callback.call(withArguments: [])
            }
            self.timers[id] = item
            let delay = max(0.0, delayMs) / 1000.0
            self.jscQueue.asyncAfter(deadline: .now() + delay, execute: item)
            return id
        }
        let clearTimeoutFn: @convention(block) (Int) -> Void = { [weak self] id in
            guard let self else { return }
            self.timers.removeValue(forKey: id)?.cancel()
        }
        context.setObject(setTimeoutFn, forKeyedSubscript: "setTimeout" as NSString)
        context.setObject(clearTimeoutFn, forKeyedSubscript: "clearTimeout" as NSString)

        let md5HexFn: @convention(block) (String) -> String = { b64 in
            guard let data = Data(base64Encoded: b64) else { return "" }
            return AsrDirectCrypto.md5Hex(data)
        }
        let sha256HexFn: @convention(block) (String) -> String = { b64 in
            guard let data = Data(base64Encoded: b64) else { return "" }
            return AsrDirectCrypto.sha256Hex(data)
        }
        let aesEncFn: @convention(block) (String, String) -> String = { keyB64, dataB64 in
            guard let key = Data(base64Encoded: keyB64), let data = Data(base64Encoded: dataB64),
                  let enc = try? AsrDirectCrypto.aes256Ecb(key: key, data: data, encrypt: true) else {
                return ""
            }
            return enc.base64EncodedString()
        }
        let aesDecFn: @convention(block) (String, String) -> String = { keyB64, dataB64 in
            guard let key = Data(base64Encoded: keyB64), let data = Data(base64Encoded: dataB64),
                  let dec = try? AsrDirectCrypto.aes256Ecb(key: key, data: data, encrypt: false) else {
                return ""
            }
            return dec.base64EncodedString()
        }
        let randBytesFn: @convention(block) (Int) -> String = { size in
            AsrDirectCrypto.randomBytes(size).base64EncodedString()
        }
        let randUuidFn: @convention(block) () -> String = {
            UUID().uuidString.lowercased()
        }

        let wsOpenFn: @convention(block) (Int, String, String, String, String, String) -> Void = { [weak self] reqId, sessionId, socketId, urlStr, headersJson, protocolsJson in
            guard let self else { return }
            self.handleWsOpenFromJs(
                reqId: reqId,
                sessionId: sessionId,
                socketId: socketId,
                urlStr: urlStr,
                headersJson: headersJson,
                protocolsJson: protocolsJson
            )
        }
        let wsSendFn: @convention(block) (String, String, String) -> Void = { [weak self] socketId, kind, data in
            guard let self else { return }
            Task { @MainActor [socketStore = self.socketStore] in
                guard let socket = socketStore.socketsById[socketId]?.socket else { return }
                if kind == "binary" {
                    if let bytes = Data(base64Encoded: data) { socket.sendBinary(bytes) }
                } else {
                    socket.sendText(data)
                }
            }
        }
        let wsCloseFn: @convention(block) (String, Int, String) -> Void = { [weak self] socketId, code, reason in
            guard let self else { return }
            Task { @MainActor [socketStore = self.socketStore] in
                guard let entry = socketStore.socketsById.removeValue(forKey: socketId) else { return }
                entry.socket.close(code: code, reason: reason)
            }
        }

        let onStartResultFn: @convention(block) (Int, Bool, String) -> Void = { [weak self] reqId, ok, errMsg in
            guard let self, let cont = self.pendingStart.removeValue(forKey: reqId) else { return }
            if ok {
                cont.resume()
            } else {
                cont.resume(throwing: AsrDirectFailure.transport(errMsg.isEmpty ? "asr_direct_start_failed" : errMsg))
            }
        }
        let onFinishResultFn: @convention(block) (Int, Bool, String) -> Void = { [weak self] reqId, ok, value in
            guard let self, let cont = self.pendingFinish.removeValue(forKey: reqId) else { return }
            if ok {
                cont.resume(returning: value)
            } else {
                cont.resume(throwing: AsrDirectFailure.transport(value.isEmpty ? "asr_direct_finish_failed" : value))
            }
        }
        let onPartialFn: @convention(block) (String, String) -> Void = { [weak self] sessionId, text in
            self?.onPartial(sessionId, text)
        }
        let onErrorFn: @convention(block) (String, String, Bool) -> Void = { [weak self] sessionId, message, ticketExpired in
            self?.onError(sessionId, message, ticketExpired)
        }

        let nativeBridge = JSValue(newObjectIn: context)
        nativeBridge?.setObject(md5HexFn, forKeyedSubscript: "md5Hex" as NSString)
        nativeBridge?.setObject(sha256HexFn, forKeyedSubscript: "sha256Hex" as NSString)
        nativeBridge?.setObject(aesEncFn, forKeyedSubscript: "aes256EcbEncrypt" as NSString)
        nativeBridge?.setObject(aesDecFn, forKeyedSubscript: "aes256EcbDecrypt" as NSString)
        nativeBridge?.setObject(randBytesFn, forKeyedSubscript: "randomBytes" as NSString)
        nativeBridge?.setObject(randUuidFn, forKeyedSubscript: "randomUUID" as NSString)
        nativeBridge?.setObject(wsOpenFn, forKeyedSubscript: "wsOpen" as NSString)
        nativeBridge?.setObject(wsSendFn, forKeyedSubscript: "wsSend" as NSString)
        nativeBridge?.setObject(wsCloseFn, forKeyedSubscript: "wsClose" as NSString)
        nativeBridge?.setObject(onStartResultFn, forKeyedSubscript: "onStartResult" as NSString)
        nativeBridge?.setObject(onFinishResultFn, forKeyedSubscript: "onFinishResult" as NSString)
        nativeBridge?.setObject(onPartialFn, forKeyedSubscript: "onPartial" as NSString)
        nativeBridge?.setObject(onErrorFn, forKeyedSubscript: "onError" as NSString)
        context.setObject(nativeBridge, forKeyedSubscript: "__yuriAsrNative" as NSString)

        context.exception = nil
        _ = context.evaluateScript(Self.bootstrapScript)
        if let exc = context.exception {
            context.exception = nil
            throw AsrDirectFailure.transport(exc.toString() ?? "asr_direct_jsc_bootstrap_failed")
        }
        return context
    }

    private func handleWsOpenFromJs(
        reqId: Int,
        sessionId: String,
        socketId: String,
        urlStr: String,
        headersJson: String,
        protocolsJson: String
    ) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            let allowedOrigins = self.socketStore.allowedOriginsBySession[sessionId] ?? []
            guard self.socketStore.socketsById.count < 8 else {
                self.deliverJsCallback("onWsOpen", args: [reqId, false, "asr_direct_busy"])
                return
            }
            let url: URL
            do {
                url = try AsrDirectOriginPolicy.validate(urlString: urlStr, allowedOrigins: allowedOrigins)
            } catch {
                self.deliverJsCallback("onWsOpen", args: [reqId, false, "asr_direct_origin_not_allowed"])
                return
            }

            var request = URLRequest(url: url)
            request.timeoutInterval = 15
            if let data = headersJson.data(using: .utf8),
               let headers = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                for (k, v) in headers {
                    let lower = k.lowercased()
                    if Self.forbiddenHeaders.contains(lower) { continue }
                    if let strVal = v as? String {
                        request.setValue(strVal, forHTTPHeaderField: k)
                    }
                }
            }
            if let data = protocolsJson.data(using: .utf8),
               let protocols = (try? JSONSerialization.jsonObject(with: data)) as? [String], !protocols.isEmpty {
                let clean = protocols.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                if !clean.isEmpty {
                    request.setValue(clean.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
                }
            }

            let socket = AsrDirectSocket(
                socketId: socketId,
                request: request,
                onMessage: { [weak self] kind, data in
                    self?.deliverJsCallback("onWsMessage", args: [socketId, kind, data])
                },
                onClose: { [weak self] code, reason in
                    self?.socketStore.socketsById.removeValue(forKey: socketId)
                    self?.deliverJsCallback("onWsClose", args: [socketId, code, reason])
                },
                onError: { [weak self] message in
                    self?.socketStore.socketsById.removeValue(forKey: socketId)
                    self?.deliverJsCallback("onWsError", args: [socketId, message])
                }
            )
            self.socketStore.socketsById[socketId] = (sessionId: sessionId, socket: socket)
            do {
                try await socket.open()
                self.deliverJsCallback("onWsOpen", args: [reqId, true, ""])
            } catch {
                self.socketStore.socketsById.removeValue(forKey: socketId)
                socket.close(code: 1000, reason: "")
                self.deliverJsCallback("onWsOpen", args: [reqId, false, error.localizedDescription])
            }
        }
    }

    private func deliverJsCallback(_ method: String, args: [Any]) {
        jscQueue.async {
            guard let context = self.ctx,
                  let hostObj = context.objectForKeyedSubscript("__yuriAsr"),
                  let fn = hostObj.objectForKeyedSubscript(method) else {
                return
            }
            context.exception = nil
            _ = fn.call(withArguments: args)
            context.exception = nil
        }
    }

    static let bootstrapScript: String = #"""
(function() {
  const N = __yuriAsrNative;
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const B64_INV = new Int16Array(128);
  B64_INV.fill(-1);
  for (let i = 0; i < B64.length; i++) B64_INV[B64.charCodeAt(i)] = i;

  function bytesToBase64(bytes) {
    let out = '';
    const len = bytes.length;
    for (let i = 0; i < len; i += 3) {
      const b0 = bytes[i];
      const b1 = i + 1 < len ? bytes[i + 1] : 0;
      const b2 = i + 2 < len ? bytes[i + 2] : 0;
      const n = (b0 << 16) | (b1 << 8) | b2;
      out += B64[(n >> 18) & 63];
      out += B64[(n >> 12) & 63];
      out += i + 1 < len ? B64[(n >> 6) & 63] : '=';
      out += i + 2 < len ? B64[n & 63] : '=';
    }
    return out;
  }

  function base64ToBytes(str) {
    if (!str) return new Uint8Array(0);
    const out = [];
    let buf = 0;
    let bits = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c === 61) break;
      if (c >= 128) continue;
      const v = B64_INV[c];
      if (v < 0) continue;
      buf = (buf << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((buf >> bits) & 0xff);
      }
    }
    return new Uint8Array(out);
  }

  function utf8Encode(text) {
    const str = String(text);
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let code = str.charCodeAt(i);
      if (code < 0x80) out.push(code);
      else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      else if ((code & 0xfc00) === 0xd800 && i + 1 < str.length && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
        code = 0x10000 + (((code & 0x3ff) << 10) | (str.charCodeAt(++i) & 0x3ff));
        out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      } else {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  function utf8Decode(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length;) {
      const b0 = bytes[i++];
      if (b0 < 0x80) out += String.fromCharCode(b0);
      else if ((b0 & 0xe0) === 0xc0) out += String.fromCharCode(((b0 & 0x1f) << 6) | ((bytes[i++] || 0) & 0x3f));
      else if ((b0 & 0xf0) === 0xe0) out += String.fromCharCode(((b0 & 0x0f) << 12) | (((bytes[i++] || 0) & 0x3f) << 6) | ((bytes[i++] || 0) & 0x3f));
      else {
        const cp = (((b0 & 0x07) << 18) | (((bytes[i++] || 0) & 0x3f) << 12) | (((bytes[i++] || 0) & 0x3f) << 6) | ((bytes[i++] || 0) & 0x3f)) - 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      }
    }
    return out;
  }

  function toBytes(v) {
    return typeof v === 'string' ? utf8Encode(v) : (v instanceof Uint8Array ? v : new Uint8Array(v));
  }

  const drivers = new Map();
  const sessions = new Map();
  const earlyChunks = new Map();
  const sockets = new Map();
  const pendingWsOpen = new Map();
  let wsSeq = 0;
  let wsReqSeq = 0;
  const MAX_DRIVERS = 16;
  const MAX_BUFFERED_BYTES = 1920000;
  const FINAL_TIMEOUT_MS = 15000;

  function makeRuntime(getSessionId) {
    return {
      wsConnect(url, options, events) {
        const sessionId = getSessionId();
        if (!sessionId) return Promise.reject(new Error('asr_direct_no_active_session'));
        const socketId = 'jsc-ws-' + (++wsSeq);
        const reqId = ++wsReqSeq;
        const state = { open: false, sessionId, events: events || {} };
        sockets.set(socketId, state);
        const sess = sessions.get(sessionId);
        if (sess) sess.socketIds.add(socketId);
        return new Promise((resolve, reject) => {
          pendingWsOpen.set(reqId, {
            resolve: () => {
              state.open = true;
              resolve({
                send(data) {
                  if (!state.open) return;
                  if (typeof data === 'string') N.wsSend(socketId, 'text', data);
                  else N.wsSend(socketId, 'binary', bytesToBase64(toBytes(data)));
                },
                close(code, reason) {
                  if (!state.open) return;
                  state.open = false;
                  sockets.delete(socketId);
                  N.wsClose(socketId, typeof code === 'number' ? code : 1000, typeof reason === 'string' ? reason : '');
                },
                isOpen: () => state.open,
              });
            },
            reject: (msg) => {
              sockets.delete(socketId);
              reject(new Error(msg || 'asr_direct_ws_open_failed'));
            },
          });
          N.wsOpen(
            reqId,
            sessionId,
            socketId,
            String(url || ''),
            JSON.stringify((options && options.headers) || {}),
            JSON.stringify((options && options.protocols) || [])
          );
        });
      },
      crypto: {
        md5Hex: (d) => String(N.md5Hex(bytesToBase64(toBytes(d)))),
        sha256Hex: (d) => String(N.sha256Hex(bytesToBase64(toBytes(d)))),
        randomBytes: (n) => base64ToBytes(String(N.randomBytes(n | 0))),
        randomUUID: () => String(N.randomUUID()),
        aes256EcbEncrypt: (key, data) => {
          const res = String(N.aes256EcbEncrypt(bytesToBase64(toBytes(key)), bytesToBase64(toBytes(data))));
          if (!res) throw new Error('aes256_ecb_encrypt_failed');
          return base64ToBytes(res);
        },
        aes256EcbDecrypt: (key, data) => {
          const res = String(N.aes256EcbDecrypt(bytesToBase64(toBytes(key)), bytesToBase64(toBytes(data))));
          if (!res) throw new Error('aes256_ecb_decrypt_failed');
          return base64ToBytes(res);
        },
      },
      utf8Encode,
      utf8Decode,
      now: () => Date.now(),
    };
  }

  function closeSessionSockets(sess) {
    if (!sess) return;
    for (const sid of sess.socketIds) {
      const st = sockets.get(sid);
      if (st) st.open = false;
      sockets.delete(sid);
      N.wsClose(sid, 1000, '');
    }
    sess.socketIds.clear();
  }

  const api = {
    loadDriver(hash, code) {
      if (drivers.has(hash)) return false;
      let boundSessionId = null;
      const rt = makeRuntime(() => boundSessionId);
      const factory = new Function('runtime', code);
      const inst = factory(rt);
      if (!inst || typeof inst.createSession !== 'function') {
        throw new Error('asr_direct_invalid_driver_export');
      }
      drivers.set(hash, {
        driver: inst,
        setSessionId(id) { boundSessionId = id; },
      });
      while (drivers.size > MAX_DRIVERS) {
        const oldest = drivers.keys().next().value;
        if (oldest === undefined) break;
        drivers.delete(oldest);
      }
      return true;
    },

    startSession(reqId, sessionId, hash, ticketJson, replayAll) {
      const entry = drivers.get(hash);
      if (!entry) {
        N.onStartResult(reqId, false, 'asr_direct_driver_not_loaded');
        return;
      }
      let sess = sessions.get(sessionId);
      if (replayAll && sess) {
        try { sess.driverSession && sess.driverSession.close(); } catch (_) {}
        closeSessionSockets(sess);
        sess.connected = false;
        sess.finalText = null;
        sess.terminalError = null;
        sess.ticketExpired = false;
        sess.driverEntry = entry;
      } else {
        if (sess) {
          api.cancelSession(sessionId);
        }
        const early = earlyChunks.get(sessionId) || [];
        earlyChunks.delete(sessionId);
        let earlyBytes = 0;
        for (let i = 0; i < early.length; i++) earlyBytes += early[i].length;
        sess = {
          sessionId,
          driverEntry: entry,
          driverSession: null,
          socketIds: new Set(),
          recordedChunks: early.slice(),
          recordedBytes: earlyBytes,
          pendingChunks: early.slice(),
          connected: false,
          cancelled: false,
          lastPartial: '',
          finalText: null,
          terminalError: null,
          ticketExpired: false,
          finishReqId: null,
          finishTimer: null,
        };
        sessions.set(sessionId, sess);
      }

      try {
        const ticket = JSON.parse(ticketJson);
        entry.setSessionId(sessionId);
        const ds = entry.driver.createSession(ticket);
        sess.driverSession = ds;

        ds.onPartial((text) => {
          if (sess.cancelled || sess.driverSession !== ds) return;
          if (typeof text === 'string') {
            sess.lastPartial = text;
            N.onPartial(sessionId, text);
          }
        });
        ds.onFinal((text) => {
          if (sess.cancelled || sess.driverSession !== ds) return;
          const resolved = typeof text === 'string' ? text : '';
          sess.finalText = resolved;
          if (sess.finishReqId !== null) {
            const rid = sess.finishReqId;
            sess.finishReqId = null;
            if (sess.finishTimer !== null) { clearTimeout(sess.finishTimer); sess.finishTimer = null; }
            N.onFinishResult(rid, true, resolved || sess.lastPartial);
            api.cancelSession(sessionId);
          }
        });
        ds.onError((err, meta) => {
          if (sess.cancelled || sess.driverSession !== ds) return;
          const msg = err && err.message ? String(err.message) : String(err || 'asr_direct_error');
          const expired = Boolean(meta && meta.ticketExpired);
          sess.terminalError = msg;
          sess.ticketExpired = expired;
          if (sess.finishReqId !== null) {
            const rid = sess.finishReqId;
            sess.finishReqId = null;
            if (sess.finishTimer !== null) { clearTimeout(sess.finishTimer); sess.finishTimer = null; }
            N.onFinishResult(rid, false, expired ? 'asr_direct_ticket_expired' : msg);
            if (!expired) api.cancelSession(sessionId);
            return;
          }
          N.onError(sessionId, msg, expired);
        });

        Promise.resolve(ds.connect()).then(() => {
          if (sess.cancelled || sess.driverSession !== ds) {
            N.onStartResult(reqId, false, 'asr_direct_cancelled');
            return;
          }
          sess.connected = true;
          const flush = replayAll ? sess.recordedChunks.slice() : sess.pendingChunks.splice(0, sess.pendingChunks.length);
          sess.pendingChunks = [];
          for (let i = 0; i < flush.length; i++) {
            if (sess.cancelled || sess.driverSession !== ds) break;
            ds.pushAudio(flush[i]);
          }
          N.onStartResult(reqId, true, '');
        }, (err) => {
          const msg = err && err.message ? String(err.message) : String(err || 'asr_direct_connect_failed');
          N.onStartResult(reqId, false, msg);
        });
      } catch (err) {
        const msg = err && err.message ? String(err.message) : String(err || 'asr_direct_start_failed');
        N.onStartResult(reqId, false, msg);
      }
    },

    pushAudio(sessionId, base64Chunk) {
      if (!base64Chunk) return;
      const bytes = base64ToBytes(base64Chunk);
      if (bytes.length === 0) return;
      const sess = sessions.get(sessionId);
      if (!sess) {
        let list = earlyChunks.get(sessionId);
        if (!list) {
          list = [];
          earlyChunks.set(sessionId, list);
        }
        if (list.length < 32) list.push(bytes);
        return;
      }
      if (sess.cancelled) return;
      if (sess.recordedBytes + bytes.length <= MAX_BUFFERED_BYTES) {
        sess.recordedChunks.push(bytes);
        sess.recordedBytes += bytes.length;
      }
      if (sess.connected && sess.driverSession) {
        try { sess.driverSession.pushAudio(bytes); } catch (_) {}
      } else {
        sess.pendingChunks.push(bytes);
      }
    },

    finishSession(reqId, sessionId, tailBase64) {
      const sess = sessions.get(sessionId);
      if (!sess || sess.cancelled) {
        N.onFinishResult(reqId, false, 'asr_direct_session_missing');
        return;
      }
      if (tailBase64) {
        api.pushAudio(sessionId, tailBase64);
      }
      if (sess.finalText !== null) {
        const text = sess.finalText || sess.lastPartial;
        N.onFinishResult(reqId, true, text);
        api.cancelSession(sessionId);
        return;
      }
      if (sess.terminalError !== null) {
        const errCode = sess.ticketExpired ? 'asr_direct_ticket_expired' : sess.terminalError;
        N.onFinishResult(reqId, false, errCode);
        if (!sess.ticketExpired) api.cancelSession(sessionId);
        return;
      }
      sess.finishReqId = reqId;
      sess.finishTimer = setTimeout(() => {
        if (sess.finishReqId !== reqId) return;
        sess.finishReqId = null;
        sess.finishTimer = null;
        if (sess.lastPartial && sess.lastPartial.trim()) {
          N.onFinishResult(reqId, true, sess.lastPartial);
        } else {
          N.onFinishResult(reqId, false, 'asr_direct_final_timeout');
        }
        api.cancelSession(sessionId);
      }, FINAL_TIMEOUT_MS);
      try {
        sess.driverSession && sess.driverSession.commit();
      } catch (err) {
        if (sess.finishReqId === reqId) {
          sess.finishReqId = null;
          if (sess.finishTimer !== null) { clearTimeout(sess.finishTimer); sess.finishTimer = null; }
          N.onFinishResult(reqId, false, err && err.message ? String(err.message) : 'asr_direct_commit_failed');
          api.cancelSession(sessionId);
        }
      }
    },

    cancelSession(sessionId) {
      earlyChunks.delete(sessionId);
      const sess = sessions.get(sessionId);
      if (!sess) return;
      sess.cancelled = true;
      if (sess.finishTimer !== null) { clearTimeout(sess.finishTimer); sess.finishTimer = null; }
      if (sess.finishReqId !== null) {
        const rid = sess.finishReqId;
        sess.finishReqId = null;
        N.onFinishResult(rid, false, 'asr_direct_cancelled');
      }
      try { sess.driverSession && sess.driverSession.close(); } catch (_) {}
      sess.driverSession = null;
      closeSessionSockets(sess);
      sessions.delete(sessionId);
    },

    cancelAll() {
      earlyChunks.clear();
      for (const sid of Array.from(sessions.keys())) {
        api.cancelSession(sid);
      }
    },

    onWsOpen(reqId, ok, errMsg) {
      const p = pendingWsOpen.get(reqId);
      if (!p) return;
      pendingWsOpen.delete(reqId);
      if (ok) p.resolve();
      else p.reject(errMsg);
    },

    onWsMessage(socketId, kind, data) {
      const st = sockets.get(socketId);
      if (!st || !st.open) return;
      if (kind === 'binary') st.events.onMessage && st.events.onMessage(base64ToBytes(data));
      else st.events.onMessage && st.events.onMessage(data);
    },

    onWsClose(socketId, code, reason) {
      const st = sockets.get(socketId);
      if (!st) return;
      st.open = false;
      sockets.delete(socketId);
      st.events.onClose && st.events.onClose(code, reason);
    },

    onWsError(socketId, message) {
      const st = sockets.get(socketId);
      if (!st) return;
      st.open = false;
      sockets.delete(socketId);
      st.events.onError && st.events.onError(new Error(message || 'asr_direct_ws_error'));
    },
  };
  globalThis.__yuriAsr = api;
})();
"""#
}
#endif

#if canImport(UIKit) && canImport(NativeShell)
import UIKit
import AVFoundation
import NativeShell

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

/// Generic direct-ASR native bridge (in-memory mic+Opus capture, persistent
/// JavaScriptCore driver runtime compiled once per hash, and direct allowlisted
/// WebSocket). Contains zero third-party ASR protocol knowledge.
@MainActor final class AsrDirectBridge {
    private weak var app: NshAppView?
    private let beforeCapture: () -> Void
    private var activeCapture: AsrDirectAudioCapture?
    private var activeSessionId: String?
    private var cancelledBeforeStart: Set<String> = []
    private var observers: [NSObjectProtocol] = []
    #if canImport(JavaScriptCore) && canImport(CryptoKit) && canImport(CommonCrypto)
    private lazy var driverRuntime: AsrDirectDriverRuntime = AsrDirectDriverRuntime(
        onPartial: { [weak self] sessionId, text in
            Task { @MainActor [weak self] in
                guard let self, self.activeSessionId == sessionId else { return }
                self.app?.send("asrDirect.partial", [
                    "sessionId": sessionId,
                    "text": text
                ])
            }
        },
        onError: { [weak self] sessionId, message, ticketExpired in
            Task { @MainActor [weak self] in
                guard let self, self.activeSessionId == sessionId else { return }
                self.app?.send("asrDirect.error", [
                    "sessionId": sessionId,
                    "message": message,
                    "ticketExpired": ticketExpired
                ])
            }
        }
    )
    #endif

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
            #if canImport(JavaScriptCore) && canImport(CryptoKit) && canImport(CommonCrypto)
            let driverRuntime = "native"
            #else
            let driverRuntime = "unsupported"
            #endif
            return [
                "audioFormats": formats,
                "driverRuntime": driverRuntime,
                "maximumSeconds": 60
            ]
        }

        app.handle("asrDirect.driverLoad") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            return try await self.driverLoad(input)
        }

        app.handle("asrDirect.sessionStart") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            return try await self.sessionStart(input)
        }

        app.handle("asrDirect.sessionReplay") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            return try await self.sessionReplay(input)
        }

        app.handle("asrDirect.sessionFinish") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            return try await self.sessionFinish(input)
        }

        app.handle("asrDirect.sessionCancel") { [weak self] input async throws -> Any? in
            self?.sessionCancel(input)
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
        let sessionId = activeSessionId
        activeSessionId = nil
        activeCapture?.cancel()
        activeCapture = nil
        cancelledBeforeStart.removeAll()
        #if canImport(JavaScriptCore) && canImport(CryptoKit) && canImport(CommonCrypto)
        driverRuntime.invalidateAll()
        #endif
        if let sessionId {
            app?.send("asrDirect.invalidated", ["sessionId": sessionId])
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

    private func driverLoad(_ raw: Any?) async throws -> [String: Any] {
        #if canImport(JavaScriptCore) && canImport(CryptoKit) && canImport(CommonCrypto)
        guard let obj = raw as? [String: Any],
              let hash = obj["hash"] as? String, !hash.isEmpty, hash.count <= 128,
              let code = obj["code"] as? String, !code.isEmpty, code.utf8.count <= 256 * 1024 else {
            throw AsrDirectFailure.invalid
        }
        let compiled = try await driverRuntime.loadDriver(hash: hash, code: code)
        return ["hash": hash, "compiled": compiled]
        #else
        throw AsrDirectFailure.transport("asr_direct_native_runtime_unavailable")
        #endif
    }

    private func sessionStart(_ raw: Any?) async throws -> [String: Any] {
        #if canImport(JavaScriptCore) && canImport(CryptoKit) && canImport(CommonCrypto)
        guard let obj = raw as? [String: Any],
              let sessionId = obj["sessionId"] as? String, !sessionId.isEmpty, sessionId.count <= 128,
              let hash = obj["hash"] as? String, !hash.isEmpty, hash.count <= 128,
              let formatStr = obj["format"] as? String,
              let format = AsrDirectAudioCapture.Format(rawValue: formatStr),
              let ticketObj = obj["ticket"],
              let allowedOrigins = obj["allowedOrigins"] as? [String], !allowedOrigins.isEmpty else {
            throw AsrDirectFailure.invalid
        }
        guard JSONSerialization.isValidJSONObject(ticketObj),
              let ticketData = try? JSONSerialization.data(withJSONObject: ticketObj),
              let ticketJson = String(data: ticketData, encoding: .utf8) else {
            throw AsrDirectFailure.invalid
        }
        guard UIApplication.shared.applicationState == .active else {
            throw AsrDirectFailure.audio
        }
        guard activeCapture == nil, activeSessionId == nil else {
            throw AsrDirectFailure.busy
        }
        let maxSeconds = (obj["maximumSeconds"] as? NSNumber)?.intValue ?? 60

        beforeCapture()
        guard await requestPermission() else {
            throw AsrDirectFailure.permissionDenied
        }
        if cancelledBeforeStart.remove(sessionId) != nil {
            throw CancellationError()
        }
        guard UIApplication.shared.applicationState == .active, activeCapture == nil, activeSessionId == nil else {
            throw AsrDirectFailure.busy
        }

        let runtime = driverRuntime
        let capture = AsrDirectAudioCapture(
            captureId: sessionId,
            format: format,
            maximumSeconds: maxSeconds,
            onChunk: { [weak self, runtime] chunk, level in
                runtime.pushAudio(sessionId: sessionId, data: chunk)
                Task { @MainActor [weak self] in
                    guard let self, self.activeSessionId == sessionId else { return }
                    self.app?.send("asrDirect.level", [
                        "sessionId": sessionId,
                        "level": level
                    ])
                }
            },
            onLimit: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.activeSessionId == sessionId else { return }
                    self.invalidate()
                }
            }
        )
        try capture.start()
        activeSessionId = sessionId
        activeCapture = capture

        do {
            try await runtime.startSession(
                sessionId: sessionId,
                hash: hash,
                ticketJson: ticketJson,
                allowedOrigins: allowedOrigins,
                replayAll: false
            )
            guard activeSessionId == sessionId else {
                throw CancellationError()
            }
            return ["sessionId": sessionId]
        } catch {
            if activeSessionId == sessionId {
                activeSessionId = nil
                activeCapture?.cancel()
                activeCapture = nil
            }
            runtime.cancelSession(sessionId: sessionId)
            throw error
        }
        #else
        throw AsrDirectFailure.transport("asr_direct_native_runtime_unavailable")
        #endif
    }

    private func sessionReplay(_ raw: Any?) async throws -> [String: Any] {
        #if canImport(JavaScriptCore) && canImport(CryptoKit) && canImport(CommonCrypto)
        guard let obj = raw as? [String: Any],
              let sessionId = obj["sessionId"] as? String, !sessionId.isEmpty,
              let hash = obj["hash"] as? String, !hash.isEmpty,
              let ticketObj = obj["ticket"],
              let allowedOrigins = obj["allowedOrigins"] as? [String], !allowedOrigins.isEmpty else {
            throw AsrDirectFailure.invalid
        }
        guard activeSessionId == sessionId else {
            throw AsrDirectFailure.transport("asr_direct_session_missing")
        }
        guard JSONSerialization.isValidJSONObject(ticketObj),
              let ticketData = try? JSONSerialization.data(withJSONObject: ticketObj),
              let ticketJson = String(data: ticketData, encoding: .utf8) else {
            throw AsrDirectFailure.invalid
        }
        try await driverRuntime.startSession(
            sessionId: sessionId,
            hash: hash,
            ticketJson: ticketJson,
            allowedOrigins: allowedOrigins,
            replayAll: true
        )
        return ["sessionId": sessionId]
        #else
        throw AsrDirectFailure.transport("asr_direct_native_runtime_unavailable")
        #endif
    }

    private func sessionFinish(_ raw: Any?) async throws -> [String: Any] {
        #if canImport(JavaScriptCore) && canImport(CryptoKit) && canImport(CommonCrypto)
        guard let obj = raw as? [String: Any],
              let sessionId = obj["sessionId"] as? String, !sessionId.isEmpty else {
            throw AsrDirectFailure.invalid
        }
        guard activeSessionId == sessionId else {
            throw AsrDirectFailure.transport("asr_direct_session_missing")
        }
        var tail = Data()
        if let capture = activeCapture {
            activeCapture = nil
            tail = capture.stopAndFlushTail()
        }
        do {
            let text = try await driverRuntime.finishSession(sessionId: sessionId, tail: tail)
            if activeSessionId == sessionId {
                activeSessionId = nil
            }
            return ["text": text]
        } catch {
            let msg = error.localizedDescription
            if !msg.contains("asr_direct_ticket_expired") && activeSessionId == sessionId {
                activeSessionId = nil
            }
            throw error
        }
        #else
        throw AsrDirectFailure.transport("asr_direct_native_runtime_unavailable")
        #endif
    }

    private func sessionCancel(_ raw: Any?) {
        guard let obj = raw as? [String: Any],
              let sessionId = obj["sessionId"] as? String else { return }
        if activeSessionId == sessionId {
            activeSessionId = nil
            activeCapture?.cancel()
            activeCapture = nil
        } else if !sessionId.isEmpty {
            cancelledBeforeStart.insert(sessionId)
            if cancelledBeforeStart.count > 32 {
                cancelledBeforeStart.removeAll()
                cancelledBeforeStart.insert(sessionId)
            }
        }
        #if canImport(JavaScriptCore) && canImport(CryptoKit) && canImport(CommonCrypto)
        driverRuntime.cancelSession(sessionId: sessionId)
        #endif
    }
}
#endif
