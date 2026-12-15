import Foundation
import CoreFoundation
import zlib
#if canImport(AudioToolbox)
import AudioToolbox
#endif

enum VoiceRecognitionFailure: String, Error { case invalid, unavailable, permissionDenied, audio, limit, transport, settingsChanged }

func isPluginVoiceProvider(_ provider: String) -> Bool {
    guard provider.hasPrefix("plugin:") else { return false }
    let suffix = provider.dropFirst("plugin:".count)
    guard !suffix.isEmpty, suffix.count <= 121, let first = suffix.unicodeScalars.first else { return false }
    let isLowerOrDigit = { (s: UnicodeScalar) -> Bool in
        (s.value >= 97 && s.value <= 122) || (s.value >= 48 && s.value <= 57)
    }
    guard isLowerOrDigit(first) else { return false }
    return suffix.unicodeScalars.allSatisfy { s in
        isLowerOrDigit(s) || s == "." || s == "_" || s == ":" || s == "-"
    }
}

func isAllowedVoiceProvider(_ provider: String) -> Bool {
    ["local", "openai-compatible", "volcengine"].contains(provider) || isPluginVoiceProvider(provider)
}

/// Parsed outside UIKit so admission-before-side-effect is exercised by the same
/// production entrypoint in pure native tests. Old ASR starts have no fallback.
struct VoiceRecognitionRequest {
    let owner: String
    let revision: Int
    let provider: String?
    let expectedHost: RuntimeHostScope?
    let streaming: Bool
    init(_ input: Any?, start: Bool) throws {
        guard let object = input as? [String: Any],
              let owner = object["owner"] as? String, !owner.isEmpty, owner.utf8.count <= 128,
              let number = object["revision"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite, number.doubleValue > 0, number.doubleValue <= 9007199254740991, number.doubleValue.rounded() == number.doubleValue else { throw VoiceRecognitionFailure.invalid }
        let provider = object["provider"] as? String
        var keys: Set<String> = start ? ["owner", "revision", "provider", "expectedHost"] : ["owner", "revision"]
        streaming = start && object["streaming"] != nil
        if streaming {
            guard let requested = object["streaming"] as? NSNumber, CFGetTypeID(requested) == CFBooleanGetTypeID(), requested.boolValue else { throw VoiceRecognitionFailure.invalid }
            keys.insert("streaming")
        }
        guard Set(object.keys) == keys else { throw VoiceRecognitionFailure.invalid }
        if start && !isAllowedVoiceProvider(provider ?? "") { throw VoiceRecognitionFailure.invalid }
        self.owner = owner; revision = number.intValue; self.provider = provider
        expectedHost = start ? try RuntimeHostScope(object["expectedHost"]) : nil
    }
}

struct VoiceRecognitionResponse {
    let status: Int
    let mime: String
    let data: Data
}
enum VoiceRecognitionMessage { case text(String), closed }
@MainActor struct VoiceRecognitionSocket {
    let receive: () async throws -> VoiceRecognitionMessage
    let send: (String) async throws -> Void
    var sendBinary: ((Data) async throws -> Void)? = nil
    let close: () -> Void
}
/// RuntimeBridge supplies captured Host operations and opens the ticket-bound provider socket.
/// No provider key, audio or session ticket crosses the JavaScript boundary.
@MainActor struct VoiceRecognitionTransport {
    let settings: () async throws -> VoiceRecognitionResponse
    /// Exact POST /api/stt/transcribe, audio/wav, no configuration headers.
    let transcribe: (Data) async throws -> VoiceRecognitionResponse
    /// Exact /api/dictation/ws via existing native direct / authorized E2EE Relay.
    let open: () async throws -> VoiceRecognitionSocket
    let isCurrent: () -> Bool
    var openVolcengine: (() async throws -> (VolcengineASRTicket, VolcengineSpeechSocket)?)? = nil
}

struct VolcengineSpeechTicket {
    static let path = "/api/voice/session"
    let url: URL
    let resource: String

    static func body(_ response: VoiceRecognitionResponse) throws -> [String: Any]? {
        if response.status == 404 { return nil }
        guard (200..<300).contains(response.status), response.data.count <= 65536 else { throw VoiceRecognitionFailure.transport }
        if response.mime.lowercased().contains("text/html") { return nil }
        guard response.mime.lowercased().hasPrefix("application/json"),
              let body = try JSONSerialization.jsonObject(with: response.data) as? [String: Any] else { throw VoiceRecognitionFailure.transport }
        return body["transport"] as? String == "host" ? nil : body
    }

    init(_ body: [String: Any], path: String, now: Double = Date().timeIntervalSince1970 * 1000) throws {
        guard body["transport"] as? String == "volcengine-direct",
              let token = body["token"] as? String, token.utf8.count <= 16384, token.range(of: #"\A[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\z"#, options: .regularExpression) != nil,
              let app = body["appId"] as? String, app.range(of: #"\A[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) != nil,
              let resource = body["resourceId"] as? String, resource.range(of: #"\A[A-Za-z0-9._-]{1,128}\z"#, options: .regularExpression) != nil,
              let expiration = Self.number(body["expiresAt"], range: now...(now + 360000)), expiration > now + 5000 else { throw VoiceRecognitionFailure.transport }
        var parts = URLComponents()
        parts.scheme = "wss"; parts.host = "openspeech.bytedance.com"; parts.path = path
        parts.percentEncodedQuery = "api_app_key=\(app)&api_access_key=Jwt%3B%20\(token)&api_resource_id=\(resource)"
        guard let url = parts.url else { throw VoiceRecognitionFailure.transport }
        self.url = url; self.resource = resource
    }

    static func number(_ value: Any?, range: ClosedRange<Double>) -> Double? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), range.contains(number.doubleValue) else { return nil }
        return number.doubleValue
    }
}

struct VolcengineASRTicket {
    let speech: VolcengineSpeechTicket
    let context: String

    init(_ body: [String: Any]) throws {
        speech = try VolcengineSpeechTicket(body, path: "/api/v3/sauc/bigmodel_async")
        let context = body["asrContext"] as? String ?? ""
        guard (body["asrContext"] == nil || body["asrContext"] is String), context.utf16.count <= 2000, !context.contains("\0") else { throw VoiceRecognitionFailure.transport }
        self.context = context.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

@MainActor struct VolcengineSpeechSocket {
    let receive: () async throws -> Data
    let send: (Data) async throws -> Void
    let close: () -> Void
}

@MainActor private protocol RecognitionStream: AnyObject {
    func start() async throws
    func append(_ data: Data) async throws
    func finish() async throws -> String
    func cancel()
}

enum VolcengineASRWire {
    static let maximumFrame = 1024 * 1024

    static func encode(_ payload: Data, audio: Bool = false, final: Bool = false) -> Data {
        var frame = Data([0x11, (audio ? 0x20 : 0x10) | (final ? 2 : 0), audio ? 0 : 0x10, 0])
        let size = UInt32(payload.count)
        for shift in [24, 16, 8, 0] { frame.append(UInt8(truncatingIfNeeded: size >> shift)) }
        frame.append(payload)
        return frame
    }

    static func start(context: String) throws -> Data {
        var request: [String: Any] = ["model_name": "bigmodel", "result_type": "full", "enable_itn": true, "enable_punc": true, "enable_nonstream": true, "show_utterances": true]
        if !context.isEmpty {
            let corpus = try JSONSerialization.data(withJSONObject: ["context_type": "dialog_ctx", "context_data": [["text": context]]])
            request["corpus"] = ["context": String(decoding: corpus, as: UTF8.self)]
        }
        return encode(try JSONSerialization.data(withJSONObject: ["user": ["uid": "yuri"], "audio": ["format": "pcm", "codec": "raw", "rate": 16000, "bits": 16, "channel": 1], "request": request]))
    }

    static func decode(_ frame: Data) throws -> (text: String?, final: Bool) {
        let bytes = [UInt8](frame)
        guard (8...maximumFrame).contains(bytes.count), bytes[0] >> 4 == 1, bytes[1] >> 4 == 9 else { throw VoiceRecognitionFailure.transport }
        let flags = bytes[1] & 15
        let offset = Int(bytes[0] & 15) * 4 + (flags & 1 == 0 ? 0 : 4) + (flags & 4 == 0 ? 0 : 4)
        guard bytes[0] & 15 > 0, offset + 4 <= bytes.count else { throw VoiceRecognitionFailure.transport }
        let count = bytes[offset..<offset + 4].reduce(0) { ($0 << 8) | Int($1) }
        guard count == bytes.count - offset - 4 else { throw VoiceRecognitionFailure.transport }
        var payload = Data(bytes[(offset + 4)...])
        switch bytes[2] & 15 {
        case 0: break
        case 1: payload = try gunzip(payload)
        default: throw VoiceRecognitionFailure.transport
        }
        guard let body = try JSONSerialization.jsonObject(with: payload) as? [String: Any] else { throw VoiceRecognitionFailure.transport }
        if let code = body["code"], !["0", "1000", "20000000"].contains(String(describing: code)) { throw VoiceRecognitionFailure.transport }
        guard body["result"] == nil || body["result"] is [String: Any] else { throw VoiceRecognitionFailure.transport }
        let text = (body["result"] as? [String: Any])?["text"]
        guard text == nil || (text as? String)?.utf8.count ?? maximumFrame <= 65536 else { throw VoiceRecognitionFailure.transport }
        return (text as? String, flags & 2 != 0)
    }

    static func gunzip(_ data: Data) throws -> Data {
        var stream = z_stream()
        guard inflateInit2_(&stream, 31, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { throw VoiceRecognitionFailure.transport }
        defer { inflateEnd(&stream) }
        var input = [UInt8](data), output = [UInt8](repeating: 0, count: maximumFrame)
        let size = output.count
        let status = input.withUnsafeMutableBufferPointer { source in
            output.withUnsafeMutableBufferPointer { target in
                stream.next_in = source.baseAddress; stream.avail_in = UInt32(source.count)
                stream.next_out = target.baseAddress; stream.avail_out = UInt32(size)
                return inflate(&stream, Z_FINISH)
            }
        }
        guard status == Z_STREAM_END else { throw VoiceRecognitionFailure.transport }
        return Data(output.prefix(Int(stream.total_out)))
    }
}

@MainActor private final class VolcengineASRStream: RecognitionStream {
    let ticket: VolcengineASRTicket, socket: VolcengineSpeechSocket
    let current: () -> Bool, partial: (String) -> Void
    var reader: Task<Void, Error>?, finishing = false, text = ""
    init(ticket: VolcengineASRTicket, socket: VolcengineSpeechSocket, current: @escaping () -> Bool, partial: @escaping (String) -> Void) {
        self.ticket = ticket; self.socket = socket; self.current = current; self.partial = partial
    }
    func start() async throws {
        try await socket.send(VolcengineASRWire.start(context: ticket.context))
        reader = Task { [weak self] in
            guard let self else { throw CancellationError() }
            do {
                while self.current() {
                    let reply = try VolcengineASRWire.decode(try await self.socket.receive())
                    try Task.checkCancellation(); guard self.current() else { throw CancellationError() }
                    if let text = reply.text { self.text = text; if !reply.final { self.partial(text) } }
                    if reply.final { guard self.finishing else { throw VoiceRecognitionFailure.transport }; return }
                }
                throw CancellationError()
            } catch { self.socket.close(); throw VoiceRecognitionFailure.transport }
        }
    }
    func append(_ data: Data) async throws {
        for offset in stride(from: 0, to: data.count, by: VoiceRecognitionPCM.chunkBytes) {
            try await socket.send(VolcengineASRWire.encode(data.subdata(in: offset..<min(offset + VoiceRecognitionPCM.chunkBytes, data.count)), audio: true))
        }
    }
    func finish() async throws -> String {
        guard let reader else { throw VoiceRecognitionFailure.transport }
        finishing = true
        let timeout = Task { [socket] in
            do { try await Task.sleep(nanoseconds: 30_000_000_000) } catch { return }
            socket.close()
        }
        defer { timeout.cancel() }
        try await socket.send(VolcengineASRWire.encode(Data(), audio: true, final: true))
        try await reader.value
        return text
    }
    func cancel() { reader?.cancel(); reader = nil; socket.close() }
}
@MainActor protocol VoiceRecognitionAudio: AnyObject {
    func permission() async -> Bool
    func start() throws
    /// Incremental 16 kHz mono signed PCM16LE. Stop flushes the file before the last read.
    func readPCM() async throws -> Data
    func stop() throws
    /// Idempotent: stop recording, deactivate its session and remove temporary audio.
    func cancel() throws
}

struct VoiceRecognitionSettings {
    let authority: Data
    init(_ response: VoiceRecognitionResponse, expected: String) throws {
        guard (200..<300).contains(response.status), response.mime.lowercased().hasPrefix("application/json"),
              response.data.count <= 65536,
              let object = try JSONSerialization.jsonObject(with: response.data) as? [String: Any],
              let provider = object["sttProvider"] as? String,
              isAllowedVoiceProvider(provider) else { throw VoiceRecognitionFailure.invalid }
        guard provider == expected else { throw VoiceRecognitionFailure.settingsChanged }
        if provider == "volcengine", object["configured"] as? Bool != true { throw VoiceRecognitionFailure.unavailable }
        if provider == "openai-compatible", (object["sttServerUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false { throw VoiceRecognitionFailure.unavailable }
        if isPluginVoiceProvider(provider),
           let providers = object["sttProviders"] as? [[String: Any]],
           let meta = providers.first(where: { ($0["id"] as? String) == provider }) {
            let available = (meta["available"] as? Bool) ?? true
            let configured = (meta["configured"] as? Bool) ?? true
            if !available || !configured { throw VoiceRecognitionFailure.unavailable }
        }
        // Kept only in Swift. This detects saved non-secret ASR setting changes;
        // the existing Host API does not expose a secret/config revision token.
        let keys = ["sttProvider", "configured", "sttApiKeyConfigured", "sttServerUrl", "sttModel", "sttLocalModel", "sttLanguage", "asrResourceId", "asrContext", "sttPluginRevision"]
        var snapshot: [String: Any] = [:]
        for key in keys { snapshot[key] = object[key] ?? NSNull() }
        authority = try JSONSerialization.data(withJSONObject: snapshot, options: .sortedKeys)
    }
}

enum VoiceRecognitionPCM {
    static let sampleRate = 16000
    static let maximumSeconds: TimeInterval = 60
    static let maximumBytes = 16000 * 2 * 60
    static let chunkBytes = 6400
    static func level(_ pcm: Data) -> Double {
        pcm.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            guard bytes.count >= 2 else { return 0 }
            var squares = 0.0
            for offset in stride(from: 0, to: bytes.count - 1, by: 2) {
                let raw = UInt16(bytes[offset]) | UInt16(bytes[offset + 1]) << 8
                let sample = Double(Int16(bitPattern: raw)) / 32768
                squares += sample * sample
            }
            return min(1, sqrt(squares / Double(bytes.count / 2)) * 4)
        }
    }
    static func wav(_ pcm: Data, rate: UInt32 = UInt32(sampleRate), limit: Int = maximumBytes) throws -> Data {
        guard pcm.count % 2 == 0, pcm.count <= limit else { throw VoiceRecognitionFailure.limit }
        var data = Data("RIFF".utf8)
        func append(_ value: UInt32, bytes: Int = 4) { for i in 0..<bytes { data.append(UInt8((value >> (8 * i)) & 255)) } }
        append(UInt32(pcm.count + 36)); data.append(Data("WAVEfmt ".utf8)); append(16)
        append(1, bytes: 2); append(1, bytes: 2); append(rate); append(rate * 2); append(2, bytes: 2); append(16, bytes: 2)
        data.append(Data("data".utf8)); append(UInt32(pcm.count)); data.append(pcm); return data
    }
    /// AVAudioRecorder may leave RIFF/data lengths unfinished while capturing. Chunk
    /// traversal still validates the actual fmt block and uses the bounded file length.
    static func payloadOffset(_ data: Data) throws -> Int? {
        guard data.count >= 12 else { return nil }
        guard String(data: data[0..<4], encoding: .ascii) == "RIFF", String(data: data[8..<12], encoding: .ascii) == "WAVE" else { throw VoiceRecognitionFailure.audio }
        func number(_ offset: Int, _ count: Int) -> Int { (0..<count).reduce(0) { $0 | Int(data[offset + $1]) << (8 * $1) } }
        var offset = 12, validFormat = false
        while offset + 8 <= data.count {
            let kind = String(data: data[offset..<offset + 4], encoding: .ascii), size = number(offset + 4, 4)
            if kind == "data" { guard validFormat else { throw VoiceRecognitionFailure.audio }; return offset + 8 }
            guard size <= 65536 else { throw VoiceRecognitionFailure.audio }
            guard offset + 8 + size <= data.count else { return nil }
            if kind == "fmt " {
                guard size >= 16, number(offset + 8, 2) == 1, number(offset + 10, 2) == 1,
                      number(offset + 12, 4) == sampleRate, number(offset + 20, 2) == 2, number(offset + 22, 2) == 16 else { throw VoiceRecognitionFailure.audio }
                validFormat = true
            }
            offset += 8 + size + size % 2
        }
        return nil
    }
    static func transcript(_ response: VoiceRecognitionResponse) throws -> String {
        guard (200..<300).contains(response.status), response.mime.lowercased().hasPrefix("application/json"), response.data.count <= 131072,
              let object = try JSONSerialization.jsonObject(with: response.data) as? [String: Any], let text = object["transcript"] as? String,
              text.utf8.count <= 65536 else { throw VoiceRecognitionFailure.transport }
        return text
    }
}

private enum DictationBinaryWire {
    static let magic0: UInt8 = 0x59 // 'Y'
    static let magic1: UInt8 = 0x44 // 'D'
    static let codecPCM16: UInt8 = 0
    static let codecImaAdpcm: UInt8 = 1
    static let codecOpus: UInt8 = 2

    private static let indexTable: [Int] = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]
    private static let stepTable: [Int] = [
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60,
        66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371,
        408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707,
        1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132,
        7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623,
        27086, 29794, 32767,
    ]

    static func encodeImaAdpcm(_ pcm16le: Data) -> (data: Data, flags: UInt8) {
        let sampleCount = pcm16le.count / 2
        guard sampleCount > 0 else { return (Data(), 0) }
        return pcm16le.withUnsafeBytes { raw -> (Data, UInt8) in
            let bytes = raw.bindMemory(to: UInt8.self)
            func readSample(_ idx: Int) -> Int {
                let lo = UInt16(bytes[idx * 2])
                let hi = UInt16(bytes[idx * 2 + 1])
                return Int(Int16(bitPattern: lo | (hi << 8)))
            }
            var predictor = readSample(0)
            var stepIndex = 0
            let remaining = sampleCount - 1
            let dataBytes = (remaining + 1) / 2
            var out = [UInt8](repeating: 0, count: 4 + dataBytes)
            let p16 = UInt16(bitPattern: Int16(predictor))
            out[0] = UInt8(p16 & 0xff)
            out[1] = UInt8((p16 >> 8) & 0xff)
            out[2] = 0
            out[3] = 0
            var outPos = 4
            var lowHalf = true
            var packed: UInt8 = 0
            for i in 1..<sampleCount {
                let sample = readSample(i)
                var diff = sample - predictor
                var code = 0
                if diff < 0 {
                    code = 8
                    diff = -diff
                }
                var step = stepTable[stepIndex]
                var vpdiff = step >> 3
                if diff >= step { code |= 4; diff -= step; vpdiff += step }
                step >>= 1
                if diff >= step { code |= 2; diff -= step; vpdiff += step }
                step >>= 1
                if diff >= step { code |= 1; vpdiff += step }
                predictor = (code & 8) != 0 ? max(-32768, predictor - vpdiff) : min(32767, predictor + vpdiff)
                stepIndex = max(0, min(88, stepIndex + indexTable[code]))
                if lowHalf {
                    packed = UInt8(code & 0x0f)
                    lowHalf = false
                } else {
                    out[outPos] = packed | (UInt8(code & 0x0f) << 4)
                    outPos += 1
                    lowHalf = true
                }
            }
            let hasPad = !lowHalf
            if hasPad {
                out[outPos] = packed
            }
            return (Data(out), hasPad ? 1 : 0)
        }
    }

    static func frame(codec: UInt8, flags: UInt8, seq: UInt32, payload: Data) -> Data {
        var out = Data(capacity: 8 + payload.count)
        out.append(magic0)
        out.append(magic1)
        out.append(codec)
        out.append(flags)
        out.append(UInt8((seq >> 24) & 0xff))
        out.append(UInt8((seq >> 16) & 0xff))
        out.append(UInt8((seq >> 8) & 0xff))
        out.append(UInt8(seq & 0xff))
        out.append(payload)
        return out
    }
}

#if canImport(AudioToolbox)
private final class AppleOpusEncoder {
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

@MainActor private final class VoiceRecognitionStream: RecognitionStream {
    private enum ChunkMode { case legacyJson, binaryPcm, binaryImaAdpcm, binaryOpus }
    let socket: VoiceRecognitionSocket
    let id = UUID().uuidString
    var reader: Task<Void, Never>?
    var ready = false, started = false, closed = false, finishing = false
    var failure: Error?, text: String?
    var finishDeadline: TimeInterval?
    var sequence = 0
    private var chunkMode: ChunkMode = .legacyJson
    #if canImport(AudioToolbox)
    private var opusEncoder: AppleOpusEncoder?
    #endif
    private var opusCarry = Data()
    let current: () -> Bool
    let partial: (String) -> Void
    init(socket: VoiceRecognitionSocket, current: @escaping () -> Bool, partial: @escaping (String) -> Void) {
        self.socket = socket; self.current = current; self.partial = partial
        reader = Task { [weak self] in await self?.read() }
    }
    func start() async throws {
        try await wait(seconds: 10) { self.ready }
        try await send(["type": "start", "dictationId": id, "format": "audio/pcm;rate=16000;bits=16;channels=1"])
        try await wait(seconds: 15) { self.started }
    }
    func append(_ data: Data) async throws {
        for offset in stride(from: 0, to: data.count, by: VoiceRecognitionPCM.chunkBytes) {
            let chunk = data.subdata(in: offset..<min(offset + VoiceRecognitionPCM.chunkBytes, data.count))
            try await sendChunk(chunk)
        }
    }
    func finish() async throws -> String {
        try await flushOpusTail()
        finishing = true
        finishDeadline = ProcessInfo.processInfo.systemUptime + 30
        try await send(["type": "finish", "dictationId": id, "finalSeq": sequence - 1])
        while text == nil {
            try check()
            guard ProcessInfo.processInfo.systemUptime < (finishDeadline ?? 0) else { throw VoiceRecognitionFailure.transport }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        try check()
        return text!
    }
    func cancel() { guard !closed else { return }; closed = true; reader?.cancel(); reader = nil; socket.close() }
    private func sendChunk(_ chunk: Data) async throws {
        guard !chunk.isEmpty else { return }
        if chunkMode != .legacyJson, let sendBinary = socket.sendBinary {
            switch chunkMode {
            case .binaryOpus:
                #if canImport(AudioToolbox)
                opusCarry.append(chunk)
                var framed = Data()
                if let enc = opusEncoder {
                    while opusCarry.count >= 640 {
                        let block = Data(opusCarry.prefix(640))
                        opusCarry.removeFirst(640)
                        if let pkt = enc.encodeFrame20ms(block), pkt.count <= Int(UInt16.max) {
                            let len = UInt16(pkt.count)
                            framed.append(UInt8(len & 0xff))
                            framed.append(UInt8((len >> 8) & 0xff))
                            framed.append(pkt)
                        }
                    }
                }
                guard !framed.isEmpty else { return }
                let seq = sequence; sequence += 1
                try check()
                try await sendBinary(DictationBinaryWire.frame(codec: DictationBinaryWire.codecOpus, flags: 0, seq: UInt32(seq), payload: framed))
                try check()
                return
                #else
                break
                #endif
            case .binaryImaAdpcm:
                let encoded = DictationBinaryWire.encodeImaAdpcm(chunk)
                guard !encoded.data.isEmpty else { return }
                let seq = sequence; sequence += 1
                try check()
                try await sendBinary(DictationBinaryWire.frame(codec: DictationBinaryWire.codecImaAdpcm, flags: encoded.flags, seq: UInt32(seq), payload: encoded.data))
                try check()
                return
            case .binaryPcm:
                let seq = sequence; sequence += 1
                try check()
                try await sendBinary(DictationBinaryWire.frame(codec: DictationBinaryWire.codecPCM16, flags: 0, seq: UInt32(seq), payload: chunk))
                try check()
                return
            case .legacyJson:
                break
            }
        }
        let seq = sequence; sequence += 1
        try await send(["type": "chunk", "dictationId": id, "seq": seq, "audio": chunk.base64EncodedString()])
    }
    private func flushOpusTail() async throws {
        #if canImport(AudioToolbox)
        guard chunkMode == .binaryOpus, !opusCarry.isEmpty, let sendBinary = socket.sendBinary, let enc = opusEncoder else { return }
        var padded = opusCarry
        opusCarry.removeAll()
        if padded.count < 640 {
            padded.append(Data(repeating: 0, count: 640 - padded.count))
        }
        if let pkt = enc.encodeFrame20ms(Data(padded.prefix(640))), pkt.count <= Int(UInt16.max) {
            var framed = Data(capacity: 2 + pkt.count)
            let len = UInt16(pkt.count)
            framed.append(UInt8(len & 0xff))
            framed.append(UInt8((len >> 8) & 0xff))
            framed.append(pkt)
            let seq = sequence; sequence += 1
            try check()
            try await sendBinary(DictationBinaryWire.frame(codec: DictationBinaryWire.codecOpus, flags: 0, seq: UInt32(seq), payload: framed))
            try check()
        }
        #endif
    }
    private func negotiateReady(_ value: [String: Any]) {
        guard socket.sendBinary != nil, value["binaryChunks"] as? Bool == true else {
            chunkMode = .legacyJson
            return
        }
        let codecs = Set((value["codecs"] as? [String]) ?? [])
        #if canImport(AudioToolbox)
        if codecs.contains("opus"), let enc = AppleOpusEncoder(bitrateBps: 20_000) {
            opusEncoder = enc
            chunkMode = .binaryOpus
            return
        }
        #endif
        if codecs.contains("ima-adpcm") {
            chunkMode = .binaryImaAdpcm
        } else if codecs.contains("pcm") {
            chunkMode = .binaryPcm
        } else {
            chunkMode = .legacyJson
        }
    }
    private func send(_ object: [String: Any]) async throws {
        try check()
        guard let text = String(data: try JSONSerialization.data(withJSONObject: object), encoding: .utf8) else { throw VoiceRecognitionFailure.invalid }
        try await socket.send(text); try check()
    }
    private func check() throws { try Task.checkCancellation(); guard !closed, current() else { throw CancellationError() }; if let failure { throw failure } }
    private func wait(seconds: TimeInterval, until: () -> Bool) async throws {
        let deadline = ProcessInfo.processInfo.systemUptime + seconds
        while true { try check(); if until() { return }; guard ProcessInfo.processInfo.systemUptime < deadline else { throw VoiceRecognitionFailure.transport }; try await Task.sleep(nanoseconds: 10_000_000) }
    }
    private func read() async {
        do {
            while !closed {
                let message = try await socket.receive(); try check()
                guard case .text(let raw) = message, raw.utf8.count <= 131072,
                      let data = raw.data(using: .utf8), let value = try JSONSerialization.jsonObject(with: data) as? [String: Any], let type = value["type"] as? String else { throw VoiceRecognitionFailure.transport }
                if type == "ready" { guard !ready else { throw VoiceRecognitionFailure.transport }; negotiateReady(value); ready = true; continue }
                guard value["dictationId"] as? String == id else { throw VoiceRecognitionFailure.transport }
                switch type {
                case "ack":
                    guard let seq = value["ackSeq"] as? Int, seq >= -1, seq < sequence || seq == -1 else { throw VoiceRecognitionFailure.transport }
                    if seq == -1 { started = true }
                case "partial", "final":
                    guard started, type != "final" || finishing, let text = value["text"] as? String, text.utf8.count <= 65536 else { throw VoiceRecognitionFailure.transport }
                    if type == "final" { self.text = text; return }; partial(text)
                case "finish_accepted":
                    guard finishing, let timeout = value["timeoutMs"] as? NSNumber, CFGetTypeID(timeout) != CFBooleanGetTypeID(),
                          timeout.doubleValue.isFinite, (1...300000).contains(timeout.doubleValue) else { throw VoiceRecognitionFailure.transport }
                    // Same bounded adaptive budget as Host stream-manager, with a
                    // small transport margin. Do not shorten valid local ASR work.
                    finishDeadline = ProcessInfo.processInfo.systemUptime + timeout.doubleValue / 1000 + 5
                default: throw VoiceRecognitionFailure.transport
                }
            }
        } catch { if !closed { failure = error } }
    }
}

/// The Foundation-only owner is also the production state machine used by fake-audio
/// tests. A cancelled start cannot acquire audio, and failed finish retains bounded
/// PCM for an explicit retry with the same captured provider, never a new microphone.
@MainActor final class VoiceRecognitionCore {
    private final class Lease {
        let owner: String, revision: Int, expected: String
        let transport: VoiceRecognitionTransport, audio: VoiceRecognitionAudio
        let streaming: Bool
        var usesFileUpload: Bool { expected == "openai-compatible" && !streaming }
        var settings: VoiceRecognitionSettings?, stream: RecognitionStream?
        var usedDirectSpeech = false
        var pcm = Data(), recording = false, cancelled = false
        var failure: Error?, result: String?, pumping: Task<Void, Never>?, watchdog: Task<Void, Never>?
        var recordingDeadline: TimeInterval?
        var processing: Task<String, Error>?, starting: Task<Void, Error>?
        init(owner: String, revision: Int, expected: String, transport: VoiceRecognitionTransport, audio: VoiceRecognitionAudio, streaming: Bool) {
            self.owner = owner; self.revision = revision; self.expected = expected; self.transport = transport; self.audio = audio
            self.streaming = streaming
        }
    }
    private let capture: (RuntimeHostScope) throws -> VoiceRecognitionTransport
    private let beforeCapture: () -> Void
    private let makeAudio: () -> VoiceRecognitionAudio
    private let foreground: () -> Bool
    private let now: () -> TimeInterval
    private let partial: (String, Int, String) -> Void
    private let level: (String, Int, Double) -> Void
    private let invalidated: (String, Int) -> Void
    private var lease: Lease?
    init(capture: @escaping (RuntimeHostScope) throws -> VoiceRecognitionTransport, audio: @escaping () -> VoiceRecognitionAudio, beforeCapture: @escaping () -> Void = {},
         foreground: @escaping () -> Bool, partial: @escaping (String, Int, String) -> Void = { _, _, _ in }, level: @escaping (String, Int, Double) -> Void = { _, _, _ in }, invalidated: @escaping (String, Int) -> Void = { _, _ in }, now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.capture = capture; makeAudio = audio; self.beforeCapture = beforeCapture; self.foreground = foreground; self.partial = partial; self.invalidated = invalidated; self.now = now
        self.level = level
    }
    func start(_ input: Any?) async throws -> [String: Any] {
        try Task.checkCancellation()
        let request = try VoiceRecognitionRequest(input, start: true)
        return try await start(owner: request.owner, revision: request.revision, provider: request.provider!, expectedHost: request.expectedHost!, streaming: request.streaming)
    }
    func start(owner: String, revision: Int, provider: String, expectedHost: RuntimeHostScope, streaming: Bool = false) async throws -> [String: Any] {
        try Task.checkCancellation()
        guard !owner.isEmpty, owner.utf8.count <= 128, revision > 0, isAllowedVoiceProvider(provider), foreground() else { throw VoiceRecognitionFailure.invalid }
        // A page must cancel its exact prior lease before opening another one.
        guard lease == nil else { throw VoiceRecognitionFailure.unavailable }
        // capture performs native synchronous Host admission. It must precede TTS
        // stop, the recorder factory, settings GET, OS permission and audio start.
        let transport = try capture(expectedHost)
        try Task.checkCancellation()
        guard transport.isCurrent() else { throw CancellationError() }
        beforeCapture()
        try Task.checkCancellation()
        guard transport.isCurrent() else { throw CancellationError() }
        let value = Lease(owner: owner, revision: revision, expected: provider, transport: transport, audio: makeAudio(), streaming: streaming)
        lease = value
        value.watchdog = Task { [weak self, weak value] in
            guard let self, let value else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(nanoseconds: 200_000_000) } catch { return }
                guard self.lease === value else { return }
                let instant = self.now()
                if !self.current(value) || value.recordingDeadline.map({ instant >= $0 && value.recording }) == true { self.invalidate(); return }
            }
        }
        let work = Task { try await self.prepare(value) }; value.starting = work
        do {
            try await withTaskCancellationHandler(operation: { try await work.value }, onCancel: {
                // Mark the child cancelled synchronously, before its next actor
                // continuation can proceed past settings/permission to audio.
                work.cancel()
                Task { @MainActor [weak self, weak value] in
                    guard let self, let value, self.lease === value else { return }
                    try? self.cancel(owner: value.owner, revision: value.revision)
                }
            })
            try check(value); value.starting = nil; return ["provider": provider, "owner": owner, "revision": revision]
        }
        catch { if lease === value { try cancel(owner: owner, revision: revision) }; throw error }
    }
    private func prepare(_ value: Lease) async throws {
        try check(value)
        let settings = try VoiceRecognitionSettings(try await value.transport.settings(), expected: value.expected)
        try check(value); value.settings = settings
        guard await value.audio.permission() else { throw VoiceRecognitionFailure.permissionDenied }; try check(value)
        if !value.streaming && !value.usesFileUpload { _ = try await openStream(value) }
        try check(value); try value.audio.start(); value.recording = true
        let deadline = now() + VoiceRecognitionPCM.maximumSeconds
        value.recordingDeadline = deadline
        value.pumping = Task { [weak self, weak value] in
            guard let self, let value else { return }
            do {
                // The recorder retains the first samples while the recognizer connects.
                if value.streaming { _ = try await self.openStream(value) }
            } catch {
                guard self.current(value) else { return }
                if value.recording { self.invalidate() } else { value.failure = error }
                return
            }
            do {
                while value.recording {
                    try await Task.sleep(nanoseconds: 200_000_000); try self.check(value)
                    guard value.recording else { return }
                    if self.now() >= deadline { throw VoiceRecognitionFailure.limit }
                    let bytes = try await value.audio.readPCM(); try self.check(value)
                    try self.append(bytes, value)
                    if value.recording { self.level(value.owner, value.revision, VoiceRecognitionPCM.level(bytes)) }
                    if let stream = value.stream {
                        do { try await stream.append(bytes) }
                        catch { stream.cancel(); value.stream = nil }
                    }
                }
            } catch { if self.lease === value && !value.cancelled && value.recording { self.invalidate() } }
        }
    }
    func finish(owner: String, revision: Int) async throws -> String {
        let value = try owned(owner, revision)
        guard current(value), !Task.isCancelled else { try cancel(owner: owner, revision: revision); throw CancellationError() }
        guard value.starting == nil else { throw VoiceRecognitionFailure.unavailable }
        if let result = value.result { return result }
        if let work = value.processing { return try await work.value }
        let work = Task { try await self.process(value) }; value.processing = work
        defer { value.processing = nil }
        return try await work.value
    }
    private func process(_ value: Lease) async throws -> String {
        if value.recording {
            value.recording = false
            // Stop the microphone synchronously, before waiting for a slow socket.
            // Join the connection and sole incremental reader before reading the flushed tail.
            try value.audio.stop()
            await value.pumping?.value; value.pumping = nil; try check(value)
            let tail = try await value.audio.readPCM(); try check(value); try append(tail, value)
            if let stream = value.stream {
                do { try await stream.append(tail) } catch { stream.cancel(); value.stream = nil }
            }
        }
        if let failure = value.failure { throw failure }
        // Re-read before billing/replay. This Host API has no settings revision/CAS;
        // never substitute a draft or silently accept a changed provider.
        if !value.usedDirectSpeech {
            let saved = try VoiceRecognitionSettings(try await value.transport.settings(), expected: value.expected); try check(value)
            guard saved.authority == value.settings?.authority else { throw VoiceRecognitionFailure.settingsChanged }
        }
        let text: String
        if value.usesFileUpload {
            text = try VoiceRecognitionPCM.transcript(try await value.transport.transcribe(VoiceRecognitionPCM.wav(value.pcm)))
        } else {
            if value.stream == nil {
                let stream = try await openStream(value); value.stream = stream
                do { try await stream.append(value.pcm) } catch { stream.cancel(); value.stream = nil; throw error }
            }
            guard let stream = value.stream else { throw VoiceRecognitionFailure.transport }
            do { text = try await stream.finish(); stream.cancel(); value.stream = nil }
            catch { stream.cancel(); value.stream = nil; throw error }
        }
        try check(value); value.result = text; value.pcm.removeAll(); try value.audio.cancel(); return text
    }
    private func openStream(_ value: Lease) async throws -> RecognitionStream {
        try check(value)
        let isCurrent = { [weak self, weak value] in
            guard let self, let value else { return false }; return self.current(value)
        }
        let onPartial = { [weak self, weak value] (text: String) in
            guard let self, let value, self.current(value) else { return }; self.partial(value.owner, value.revision, text)
        }
        let stream: RecognitionStream
        if value.expected == "volcengine", let (ticket, socket) = try await value.transport.openVolcengine?() {
            do { try check(value) } catch { socket.close(); throw error }
            value.usedDirectSpeech = true
            stream = VolcengineASRStream(ticket: ticket, socket: socket, current: isCurrent, partial: onPartial)
        } else {
            guard !value.usedDirectSpeech else { throw VoiceRecognitionFailure.transport }
            let socket = try await value.transport.open()
            do { try check(value) } catch { socket.close(); throw error }
            stream = VoiceRecognitionStream(socket: socket, current: isCurrent, partial: onPartial)
        }
        // Install before suspension so cancellation closes an in-flight start too.
        value.stream = stream
        do { try await stream.start(); try check(value); return stream } catch { stream.cancel(); if value.stream === stream { value.stream = nil }; throw error }
    }
    private func append(_ data: Data, _ value: Lease) throws {
        guard data.count % 2 == 0, data.count <= VoiceRecognitionPCM.maximumBytes - value.pcm.count else { value.failure = VoiceRecognitionFailure.limit; throw VoiceRecognitionFailure.limit }
        value.pcm.append(data)
    }
    private func owned(_ owner: String, _ revision: Int) throws -> Lease {
        guard let value = lease, value.owner == owner, value.revision == revision else { throw CancellationError() }; return value
    }
    private func current(_ value: Lease) -> Bool { lease === value && !value.cancelled && value.transport.isCurrent() && foreground() }
    private func check(_ value: Lease) throws { try Task.checkCancellation(); guard current(value) else { throw CancellationError() } }
    func cancel(owner: String, revision: Int) throws {
        guard let value = lease, value.owner == owner, value.revision == revision else { return }
        value.cancelled = true; value.recording = false
        value.starting?.cancel(); value.starting = nil; value.processing?.cancel(); value.processing = nil
        value.watchdog?.cancel(); value.watchdog = nil
        value.pumping?.cancel(); value.pumping = nil; value.stream?.cancel(); value.stream = nil; value.pcm.removeAll()
        // Failed deletion/deactivation retains the exact cancelled lease, so UI
        // cleanup retries it and cannot acquire a second microphone owner.
        try value.audio.cancel(); if lease === value { lease = nil }
    }
    func invalidate() { if let value = lease { try? cancel(owner: value.owner, revision: value.revision); invalidated(value.owner, value.revision) } }
}
