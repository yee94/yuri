import Foundation

struct VolcengineTTSTicket {
    let speech: VolcengineSpeechTicket
    let provider: String
    let voice: String
    let speed: Double, playbackRate: Double, pitch: Double, volume: Double
    let expiresAt: Double

    init(_ body: [String: Any]) throws {
        speech = try VolcengineSpeechTicket(body, path: "/api/v3/tts/bidirection")
        guard let voice = body["voice"] as? String, voice.range(of: #"\A[A-Za-z0-9_-]{1,200}\z"#, options: .regularExpression) != nil,
              let speed = VolcengineSpeechTicket.number(body["speed"], range: 0.5...2),
              let pitch = VolcengineSpeechTicket.number(body["pitch"], range: 0.5...2),
              let volume = VolcengineSpeechTicket.number(body["volume"], range: 0...1) else { throw VoiceRecognitionFailure.transport }
        let providerValue = (body["provider"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "volcengine"
        let playbackRateValue = VolcengineSpeechTicket.number(body["playbackRate"], range: 0.5...2) ?? speed
        let expiresAtValue = VolcengineSpeechTicket.number(body["expiresAt"], range: 0...Double.greatestFiniteMagnitude)
            ?? (Date().timeIntervalSince1970 * 1000 + 300_000)
        self.provider = providerValue
        self.voice = voice; self.speed = speed; self.playbackRate = playbackRateValue; self.pitch = pitch; self.volume = volume
        self.expiresAt = expiresAtValue
    }
}

@MainActor protocol NativeTtsStreamProvider: AnyObject {
    var providerID: String { get }
    var sampleRate: UInt32 { get }
    var volume: Double { get }
    func invalidateTicket()
    func stream(
        text: String,
        refreshTicket: Bool,
        current: @escaping () -> Bool,
        limit: Int,
        onAudio: @escaping (Data) async throws -> Void,
        onSubtitle: @escaping ([String: Any]) -> Void
    ) async throws
}

@MainActor final class VolcengineTtsStreamProvider: NativeTtsStreamProvider {
    static let ticketRenewLeewayMs: Double = 45_000
    let providerID = "volcengine"
    let sampleRate: UInt32 = VolcengineTTS.sampleRate
    private(set) var volume: Double
    private let fetchTicket: () async throws -> SpeechDirectTicket
    private let openSocket: (URL) async throws -> SpeechBinarySocket
    private var cachedTicket: SpeechDirectTicket?

    init(
        defaultVolume: Double = 1.0,
        fetchTicket: @escaping () async throws -> SpeechDirectTicket,
        openSocket: @escaping (URL) async throws -> SpeechBinarySocket
    ) {
        self.volume = defaultVolume
        self.fetchTicket = fetchTicket
        self.openSocket = openSocket
    }

    func invalidateTicket() {
        cachedTicket = nil
    }

    private func activeTicket(forceRefresh: Bool) async throws -> SpeechDirectTicket {
        let nowMs = Date().timeIntervalSince1970 * 1000
        if !forceRefresh, let existing = cachedTicket, (existing.expiresAt - nowMs) >= Self.ticketRenewLeewayMs {
            return existing
        }
        let fresh = try await fetchTicket()
        cachedTicket = fresh
        volume = fresh.volume
        return fresh
    }

    func stream(
        text: String,
        refreshTicket: Bool,
        current: @escaping () -> Bool,
        limit: Int,
        onAudio: @escaping (Data) async throws -> Void,
        onSubtitle: @escaping ([String: Any]) -> Void
    ) async throws {
        let ticket = try await activeTicket(forceRefresh: refreshTicket)
        guard current() else { throw CancellationError() }
        let binarySocket = try await openSocket(ticket.url)
        let socket = VolcengineSpeechSocket(receive: binarySocket.receive, send: binarySocket.send, close: binarySocket.close)
        try await VolcengineTTS.stream(
            text,
            resource: ticket.resource,
            voice: ticket.voice,
            socket: socket,
            current: current,
            limit: limit,
            allowEmpty: true,
            onAudio: onAudio,
            onSubtitle: onSubtitle
        )
    }
}

enum VolcengineTTS {
    static let sampleRate: UInt32 = 24000
    static let streamAudioLimit = 32 * 1024 * 1024
    private static let audioLimit = 16 * 1024 * 1024 - 44

    struct Result {
        let wav: Data
        let subtitles: [[String: Any]]
    }

    @MainActor static func stream(_ text: String, ticket: VolcengineTTSTicket, socket: VolcengineSpeechSocket, current: () -> Bool,
                                  limit: Int = streamAudioLimit,
                                  onAudio: @escaping (Data) async throws -> Void,
                                  onSubtitle: @escaping ([String: Any]) -> Void) async throws {
        try await stream(text, resource: ticket.speech.resource, voice: ticket.voice, socket: socket, current: current, limit: limit, onAudio: onAudio, onSubtitle: onSubtitle)
    }

    @MainActor static func stream(_ text: String, resource: String, voice: String, socket: VolcengineSpeechSocket, current: () -> Bool,
                                  limit: Int = streamAudioLimit,
                                  allowEmpty: Bool = false,
                                  onAudio: @escaping (Data) async throws -> Void,
                                  onSubtitle: @escaping ([String: Any]) -> Void) async throws {
        defer { socket.close() }
        let session = UUID().uuidString
        // Server synthesis is always 1.0x (speech_rate = 0); client audio engine applies real-time pitch-preserving rate.
        var audio: [String: Any] = ["format": "pcm", "sample_rate": sampleRate, "speech_rate": 0]
        if ["seed-tts-2.0", "seed-icl-2.0"].contains(resource) { audio["enable_subtitle"] = true }
        var params: [String: Any] = ["speaker": voice, "audio_params": audio]
        if resource == "seed-tts-2.0", voice == "zh_female_vv_uranus_bigtts" {
            let additions = try JSONSerialization.data(withJSONObject: ["context_texts": ["请用自然、温暖的对话语气朗读，根据文本内容表达恰当的情感，保持清晰自然的停顿与重音，避免夸张的播音腔。"]])
            params["additions"] = String(decoding: additions, as: UTF8.self)
        }
        func check() throws {
            try Task.checkCancellation(); guard current() else { throw CancellationError() }
        }
        func send(_ event: UInt32, sessionID: String = "", payload: [String: Any] = [:]) async throws {
            try check()
            var frame = Data([0x11, 0x14, 0x10, 0])
            append(event, to: &frame)
            if !sessionID.isEmpty {
                append(UInt32(sessionID.utf8.count), to: &frame)
                frame.append(contentsOf: sessionID.utf8)
            }
            let json = try JSONSerialization.data(withJSONObject: payload)
            append(UInt32(json.count), to: &frame)
            frame.append(json)
            try await socket.send(frame)
        }
        func request(_ event: UInt32) async throws {
            try await send(event, sessionID: session, payload: ["user": ["uid": "yuri"], "namespace": "BidirectionalTTS", "event": event, "req_params": params])
        }
        var totalBytes = 0
        var subtitleCount = 0, subtitleBytes = 0
        var expected: UInt32 = 50
        try await send(1)
        while true {
            let timeout = Task {
                do { try await Task.sleep(nanoseconds: 60_000_000_000) } catch { return }
                socket.close()
            }
            let reply: (type: UInt8, event: UInt32, id: String, payload: Data)
            do {
                defer { timeout.cancel() }
                reply = try decode(await socket.receive())
            }
            try check()
            if reply.event >= 100 && reply.id != session { throw VoiceRecognitionFailure.transport }
            switch (expected, reply.event) {
            case (50, 50):
                expected = 150
                try await request(100)
            case (150, 150):
                expected = 152
                params["text"] = text
                try await request(200)
                try await send(102, sessionID: session)
            case (152, 352) where reply.type == 11:
                guard reply.payload.count <= limit - totalBytes else { throw VoiceRecognitionFailure.limit }
                totalBytes += reply.payload.count
                if !reply.payload.isEmpty { try await onAudio(reply.payload) }
            case (152, 364):
                if subtitleCount < 1000, reply.payload.count <= 512 * 1024 - subtitleBytes,
                   let payload = (try? JSONSerialization.jsonObject(with: reply.payload)) as? [String: Any],
                   let text = payload["text"] as? String, let words = payload["words"] as? [[String: Any]] {
                    let subtitle: [String: Any] = ["text": text, "words": words.compactMap { word -> [String: Any]? in
                        guard let value = word["word"] as? String, let start = word["startTime"], let end = word["endTime"] else { return nil }
                        return ["word": value, "startTime": start, "endTime": end]
                    }]
                    subtitleCount += 1
                    subtitleBytes += reply.payload.count
                    onSubtitle(subtitle)
                }
            case (_, 350), (_, 351):
                break
            case (152, 152):
                guard let result = try JSONSerialization.jsonObject(with: reply.payload) as? [String: Any],
                      result["status_code"] == nil || [0, 20000000].contains(VolcengineSpeechTicket.number(result["status_code"], range: 0...20000000) ?? -1),
                      allowEmpty || totalBytes > 0, totalBytes.isMultiple(of: 2) else { throw VoiceRecognitionFailure.transport }
                try? await send(2)
                try check()
                return
            default:
                throw VoiceRecognitionFailure.transport
            }
        }
    }

    @MainActor static func synthesize(_ text: String, ticket: VolcengineTTSTicket, socket: VolcengineSpeechSocket, current: () -> Bool) async throws -> Result {
        var pcm = Data()
        var subtitles: [[String: Any]] = []
        try await stream(text, ticket: ticket, socket: socket, current: current, limit: audioLimit, onAudio: { chunk in
            pcm.append(chunk)
        }, onSubtitle: { subtitle in
            subtitles.append(subtitle)
        })
        return Result(wav: try VoiceRecognitionPCM.wav(pcm, rate: sampleRate, limit: audioLimit), subtitles: subtitles)
    }

    private static func decode(_ frame: Data) throws -> (UInt8, UInt32, String, Data) {
        let bytes = [UInt8](frame)
        guard (16...VolcengineASRWire.maximumFrame).contains(bytes.count), bytes[0] >> 4 == 1,
              [9, 11].contains(bytes[1] >> 4), bytes[1] & 4 != 0 else { throw VoiceRecognitionFailure.transport }
        var offset = Int(bytes[0] & 15) * 4 + (bytes[1] & 1 == 0 ? 0 : 4)
        guard bytes[0] & 15 > 0 else { throw VoiceRecognitionFailure.transport }
        func read() throws -> UInt32 {
            guard offset + 4 <= bytes.count else { throw VoiceRecognitionFailure.transport }
            defer { offset += 4 }
            return bytes[offset..<offset + 4].reduce(0) { ($0 << 8) | UInt32($1) }
        }
        let event = try read(), size = Int(try read())
        guard size <= 256, offset + size <= bytes.count, let id = String(bytes: bytes[offset..<offset + size], encoding: .utf8) else { throw VoiceRecognitionFailure.transport }
        offset += size
        guard Int(try read()) == bytes.count - offset else { throw VoiceRecognitionFailure.transport }
        let payload = Data(bytes[offset...])
        switch bytes[2] & 15 {
        case 0: return (bytes[1] >> 4, event, id, payload)
        case 1: return (bytes[1] >> 4, event, id, try VolcengineASRWire.gunzip(payload))
        default: throw VoiceRecognitionFailure.transport
        }
    }

    private static func append(_ value: UInt32, to data: inout Data) {
        for shift in [24, 16, 8, 0] { data.append(UInt8(truncatingIfNeeded: value >> shift)) }
    }

}
