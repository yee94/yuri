import Foundation
import CoreFoundation

/// Data-only allowlist. Credentials and audio never enter the NSH runtime.
struct NativeSpeechSettings {
    let provider: String
    let mode: String
    let visible: Bool
    let rate: Double
    let pitch: Double
    let volume: Double
    let voice: String
    init(_ data: Data) throws {
        guard data.count <= 65536, let value = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let provider = value["voiceProvider"] as? String,
              ["browser", "local", "say", "openai", "openai-compatible", "volcengine"].contains(provider),
              let mode = value["ttsInputMode"] as? String, ["final", "sanitized", "raw", "summarized"].contains(mode),
              let flag = value["showMessageTTSButtons"] as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { throw SpeechFailure.invalid }
        func number(_ key: String, _ range: ClosedRange<Double>, defaultValue: Double? = nil) throws -> Double {
            guard let raw = value[key] else {
                if let defaultValue { return defaultValue }
                throw SpeechFailure.invalid
            }
            guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite, range.contains(n.doubleValue) else { throw SpeechFailure.invalid }
            return n.doubleValue
        }
        self.provider = provider; self.mode = mode; self.visible = flag.boolValue
        rate = try number("speechRate", 0.5...2, defaultValue: 1.0)
        pitch = try number("speechPitch", 0.5...2, defaultValue: 1.0)
        volume = try number("speechVolume", 0...1, defaultValue: 1.0)
        voice = value["browserVoice"] as? String ?? ""
    }
    var route: String? {
        switch provider { case "browser": return nil; case "local": return "/api/dictation/tts/speak"; case "say": return "/api/tts/say/speak"; default: return "/api/tts/speak" }
    }
    var normalizedProvider: String { "volcengine" }
    var publicValue: [String: Any] { ["provider": normalizedProvider, "mode": mode, "visible": visible, "rate": rate] }
}
enum SpeechFailure: LocalizedError {
    case invalid, unavailable, notConfigured, audio, cancelled
    var errorDescription: String? {
        if case .unavailable = self { return "speech_unavailable" }
        if case .notConfigured = self { return "speech_not_configured" }
        // Android's SpeechFailure code for the same lost prepare; the JS owner classifies it.
        if case .cancelled = self { return "cancelled" }
        return "原生朗读失败，请重试或检查语音设置"
    }
}
/// Web persists a name, never a native identifier. Only an empty name uses the system default.
enum NativeBrowserSpeechVoice {
    static func resolve<Voice>(name: String, voices: [Voice], nameOf: (Voice) -> String) throws -> Voice? {
        guard !name.isEmpty else { return nil }
        let matches = voices.filter { nameOf($0).utf8.elementsEqual(name.utf8) }
        guard matches.count == 1 else { throw SpeechFailure.unavailable }
        return matches[0]
    }
}
struct NativeSpeechSegment {
    let text: String
    let revision: Int
    let source: String
    init(_ input: Any?, owner: String, revision: Int, provider: String? = nil) throws {
        guard let value = input as? [String: Any], Set(value.keys).isSubset(of: ["owner", "revision", "text", "source", "expectedHost"]),
               value["owner"] as? String == owner, !owner.isEmpty,
               let number = value["revision"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
               number.doubleValue == Double(number.intValue), number.intValue > revision,
               let text = value["text"] as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               (provider == "volcengine" ? text.utf16.count <= 10_000 : text.utf8.count <= 4096) else { throw SpeechFailure.invalid }
        let source = value["source"] ?? "manual"
        guard let source = source as? String, ["manual", "auto-read", "settings-preview"].contains(source) else { throw SpeechFailure.invalid }
        self.text = text; self.revision = number.intValue; self.source = source
    }
    func validatePlayback(visible: Bool, current: Bool, foreground: Bool) throws {
        guard (visible || source == "auto-read" || source == "settings-preview"), current, foreground else { throw SpeechFailure.invalid }
    }
}
struct NativeSpeechPlayRequest {
    let revision: Int
    let nodes: [String]
    let rate: Double?
    let source: String
    let title: String
    let subtitle: String
    let messageID: String?
    init(_ input: Any?, owner: String, revision: Int) throws {
        let allowedKeys: Set<String> = ["owner", "revision", "nodes", "rate", "source", "title", "subtitle", "messageID", "expectedHost"]
        guard let value = input as? [String: Any], Set(value.keys).isSubset(of: allowedKeys),
              value["owner"] as? String == owner, !owner.isEmpty,
              let number = value["revision"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue == Double(number.intValue), number.intValue > revision,
              let rawNodes = value["nodes"] as? [String], (1...200).contains(rawNodes.count) else { throw SpeechFailure.invalid }
        var totalUtf16 = 0
        var validated: [String] = []
        validated.reserveCapacity(rawNodes.count)
        for node in rawNodes {
            let trimmed = node.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, node.utf16.count <= 4000 else { throw SpeechFailure.invalid }
            totalUtf16 += node.utf16.count
            guard totalUtf16 <= 50_000 else { throw SpeechFailure.invalid }
            validated.append(node)
        }
        let parsedRate: Double?
        if let rawRate = value["rate"] {
            guard let n = rawRate as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite, (0.5...2.0).contains(n.doubleValue) else { throw SpeechFailure.invalid }
            parsedRate = n.doubleValue
        } else {
            parsedRate = nil
        }
        let sourceValue = value["source"] ?? "manual"
        guard let source = sourceValue as? String, ["manual", "auto-read", "settings-preview"].contains(source) else { throw SpeechFailure.invalid }
        let title = (value["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let subtitle = (value["subtitle"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if value["title"] != nil && !(value["title"] is String) { throw SpeechFailure.invalid }
        if value["subtitle"] != nil && !(value["subtitle"] is String) { throw SpeechFailure.invalid }
        if value["messageID"] != nil && !(value["messageID"] is String) { throw SpeechFailure.invalid }
        self.revision = number.intValue
        self.nodes = validated
        self.rate = parsedRate
        self.source = source
        self.title = title
        self.subtitle = subtitle
        self.messageID = value["messageID"] as? String
    }
    func validatePlayback(visible: Bool, current: Bool) throws {
        guard (visible || source == "auto-read" || source == "settings-preview"), current else { throw SpeechFailure.invalid }
    }
}
struct NativeSpeechAwakeRequest {
    let revision: Int
    let enabled: Bool
    init(_ input: Any?, owner: String, revision: Int) throws {
        guard let value = input as? [String: Any], Set(value.keys) == ["owner", "revision", "enabled"],
              value["owner"] as? String == owner, !owner.isEmpty,
              let number = value["revision"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue == Double(number.intValue), number.intValue > revision,
              let enabled = value["enabled"] as? NSNumber, CFGetTypeID(enabled) == CFBooleanGetTypeID() else { throw SpeechFailure.invalid }
        self.revision = number.intValue; self.enabled = enabled.boolValue
    }
    func response(current: Bool, foreground: Bool) throws -> [String: Any] {
        guard !enabled || (current && foreground) else { throw SpeechFailure.invalid }
        // UIKit exposes an app-wide Bool, not a releasable assertion. Without the app's
        // common idle-timer owner, restoring it could clear another holder's request.
        // Report the gap; never mutate another feature's idleTimerDisabled state.
        return ["supported": false, "enabled": false]
    }
}
struct NativeSpeechAudio {
    let pitch: Double
    let volume: Double
    init(status: Int, mime: String, data: Data, pitch: String?, volume: String?, settings: NativeSpeechSettings) throws {
        guard (200..<300).contains(status), mime.lowercased().hasPrefix("audio/"), !data.isEmpty, data.count <= 16 * 1024 * 1024 else { throw SpeechFailure.audio }
        let p = pitch.flatMap(Double.init) ?? (pitch == nil ? settings.pitch : .nan)
        let v = volume.flatMap(Double.init) ?? (volume == nil ? settings.volume : .nan)
        guard p.isFinite, (0.5...2).contains(p), v.isFinite, (0...1).contains(v) else { throw SpeechFailure.audio }
        self.pitch = p; self.volume = v
    }
}
/// Computes the remaining unspoken substring when a streaming node drops mid-flight.
enum NativeSpeechSubtitleAligner {
    static func remainingSubstring(full: String, spoken: String) -> String {
        let trimmedSpoken = spoken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSpoken.isEmpty else { return full }
        if let direct = full.range(of: trimmedSpoken) {
            return trimLeadingPunctuation(String(full[direct.upperBound...]))
        }
        let alnum = CharacterSet.alphanumerics
        var fullEntries: [(char: Character, end: String.Index)] = []
        var idx = full.startIndex
        while idx < full.endIndex {
            let next = full.index(after: idx)
            let ch = full[idx]
            if ch.unicodeScalars.allSatisfy({ alnum.contains($0) }) {
                let lower = String(ch).lowercased()
                if let first = lower.first { fullEntries.append((first, next)) }
            }
            idx = next
        }
        var spokenChars: [Character] = []
        for ch in trimmedSpoken {
            if ch.unicodeScalars.allSatisfy({ alnum.contains($0) }) {
                if let first = String(ch).lowercased().first { spokenChars.append(first) }
            }
        }
        guard !spokenChars.isEmpty, !fullEntries.isEmpty else { return full }
        // Exact normalized prefix match
        let prefixLen = min(spokenChars.count, fullEntries.count)
        var matched = 0
        while matched < prefixLen && fullEntries[matched].char == spokenChars[matched] {
            matched += 1
        }
        if matched >= spokenChars.count {
            if matched >= fullEntries.count { return "" }
            return trimLeadingPunctuation(String(full[fullEntries[matched - 1].end...]))
        }
        // Suffix anchor match for cases where TTS normalized numbers or symbols earlier in the node.
        let maxAnchor = min(6, spokenChars.count)
        if maxAnchor >= 2 {
            for anchorLen in stride(from: maxAnchor, through: 2, by: -1) where fullEntries.count >= anchorLen {
                let anchor = Array(spokenChars.suffix(anchorLen))
                for start in stride(from: fullEntries.count - anchorLen, through: 0, by: -1) {
                    var ok = true
                    for offset in 0..<anchorLen {
                        if fullEntries[start + offset].char != anchor[offset] { ok = false; break }
                    }
                    if ok {
                        let endPos = start + anchorLen
                        if endPos >= fullEntries.count { return "" }
                        return trimLeadingPunctuation(String(full[fullEntries[endPos - 1].end...]))
                    }
                }
            }
        }
        return full
    }
    private static func trimLeadingPunctuation(_ value: String) -> String {
        let trimSet = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters)
        var index = value.startIndex
        while index < value.endIndex && value[index].unicodeScalars.allSatisfy({ trimSet.contains($0) }) {
            index = value.index(after: index)
        }
        return String(value[index...]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

#if canImport(UIKit) && canImport(NativeShell)
import UIKit
import AVFoundation
import MediaPlayer
import Network
import NativeShell

private enum SpeechMediaStatus: String {
    case loading
    case playing
    case paused
    case buffering
    case idle
    case error
}

/// Random-access 24 kHz mono PCM16LE media buffer (48,000 bytes/sec, capped at 64 MiB).
@MainActor private final class NativePcmMediaBuffer {
    static let sampleRate: Double = 24_000
    static let bytesPerSecond: Double = 48_000
    static let maxBytes = 64 * 1024 * 1024
    private(set) var data = Data()
    private(set) var nodeStartBytes: [Int] = []

    var totalBytes: Int { data.count }
    var bufferedSeconds: Double { Double(data.count) / Self.bytesPerSecond }
    var remainingCapacity: Int { max(0, Self.maxBytes - data.count) }

    func reset() {
        data.removeAll(keepingCapacity: false)
        nodeStartBytes.removeAll(keepingCapacity: false)
    }

    @discardableResult func beginNode() -> Int {
        let start = data.count & ~1
        nodeStartBytes.append(start)
        return start
    }

    @discardableResult func append(_ chunk: Data) -> Int {
        let budget = remainingCapacity & ~1
        let count = min(chunk.count & ~1, budget)
        guard count > 0 else { return 0 }
        if count == chunk.count { data.append(chunk) }
        else { data.append(chunk.prefix(count)) }
        return count
    }

    func slice(from byteOffset: Int, maxBytes count: Int) -> Data {
        let start = max(0, min(byteOffset & ~1, data.count & ~1))
        let end = min((data.count & ~1), start + (count & ~1))
        guard end > start else { return Data() }
        return data.subdata(in: start..<end)
    }

    func nodeIndex(forByteOffset offset: Int, nodeCount: Int) -> Int {
        guard !nodeStartBytes.isEmpty, nodeCount > 0 else { return 0 }
        var resolved = 0
        for (idx, boundary) in nodeStartBytes.enumerated() {
            if boundary <= offset { resolved = idx } else { break }
        }
        return min(resolved, nodeCount - 1)
    }
}

/// One page lease and one native media player. Network tasks retain the captured Host fence
/// and survive background/lock-screen transitions while active.
@MainActor final class SpeechPlaybackBridge: NSObject, @preconcurrency AVSpeechSynthesizerDelegate, @preconcurrency AVAudioPlayerDelegate {
    private static let pcmSampleRate: Double = 24_000
    private static let pcmBytesPerSecond: Double = 48_000
    private static let startupBufferBytes = 19_200 // 400ms of 24kHz mono PCM16LE
    private static let scheduleChunkBytes = 9_600  // 200ms per scheduled AVAudioPCMBuffer
    private static let maxScheduledFrames = 48_000 // ~2 seconds scheduled ahead
    private static let silenceKeepAliveFrames = 4_800 // 200ms silent frame
    private static let maxContinuousKeepAliveSeconds: TimeInterval = 60.0
    private static let retryBackoffsNs: [UInt64] = [500_000_000, 1_500_000_000, 3_000_000_000, 5_000_000_000, 8_000_000_000]
    private static let maxTotalAttemptsPerNode = 12

    private static func hasSpeakableContent(_ text: String) -> Bool {
        text.unicodeScalars.contains { CharacterSet.alphanumerics.contains($0) }
    }

    private weak var app: NshAppView?
    private let capture: (RuntimeHostScope?, Any?) throws -> ResourceTransport
    private var transport: ResourceTransport?
    private var settings: NativeSpeechSettings?
    private var owner = ""
    private var revision = 0
    private var awakeRevision = 0
    private var preparing: UUID?
    private var preferredRate: Double = 1.0

    // Active audio & streaming tasks
    private var fetching: Task<SpeechResourceResponse, Error>?
    private var streaming: Task<Void, Never>?
    private var completion: CheckedContinuation<Void, Error>?
    private var synthesizer: AVSpeechSynthesizer?
    private var player: AVAudioPlayer?
    private var engine: AVAudioEngine?
    private var node: AVAudioPlayerNode?
    private var timePitch: AVAudioUnitTimePitch?
    private var temporary: URL?
    private var watchdog: Task<Void, Never>?
    private var playbackClock: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []

    // Media player state
    private let mediaBuffer = NativePcmMediaBuffer()
    private var mediaSessionActive = false
    private var mediaStatus: SpeechMediaStatus = .idle
    private var currentRate: Double = 1.0
    private var currentVolume: Double = 1.0
    private var nodeCount = 0
    private var failedNodes = 0
    private var retrying = false
    private var streamFinished = false
    private var playbackStarted = false
    private var scheduleEpoch = 0
    private var playheadBaseByteOffset = 0
    private var playedRealByteOffset = 0
    private var currentCursorByteOffset = 0
    private var scheduledEndByteOffset = 0
    private var anchorSampleTime: AVAudioFramePosition = 0
    private var inflightRealBuffers = 0
    private var inflightSilenceBuffers = 0
    private var inflightFrames = 0
    private var keepAliveStallStartedAt: TimeInterval?
    private var queuedSubtitles: [[String: Any]] = []
    private var prefetchWaiter: CheckedContinuation<Void, Never>?
    private var nowPlayingTitle = ""
    private var nowPlayingSubtitle = ""
    private var lastNowPlayingSync: TimeInterval = 0
    private var remoteCommandTokens: [(MPRemoteCommand, Any)] = []
    private var resumeAfterInterruption = false
    private var activeProvider: NativeTtsStreamProvider?

    init(app: NshAppView, captureVoices: ((RuntimeHostScope) throws -> NativeSpeechVoiceScope)? = nil, capture: @escaping (RuntimeHostScope?, Any?) throws -> ResourceTransport) {
        self.app = app; self.capture = capture
        super.init()
        app.handle("speech.voices") { input async throws -> Any? in
            guard let captureVoices else { throw SpeechFailure.unavailable }
            return try NativeSpeechVoiceCatalog.read(input, capture: captureVoices,
                foreground: { UIApplication.shared.applicationState == .active },
                voices: { AVSpeechSynthesisVoice.speechVoices().map {
                    NativeSpeechVoiceIdentity(identifier: $0.identifier, name: $0.name, language: $0.language)
                } })
        }
        app.handle("speech.prepare") { [weak self] input async throws -> Any? in
            guard let self, let value = input as? [String: Any],
                  Set(value.keys).isSubset(of: ["owner", "expectedHost", "remoteTarget"]),
                  let owner = value["owner"] as? String, !owner.isEmpty, owner.utf8.count <= 128 else { throw SpeechFailure.invalid }
            let keepLiveMedia = self.owner == owner && [.loading, .playing, .paused, .buffering].contains(self.mediaStatus)
            if !keepLiveMedia { self.invalidate() }
            let ticket = UUID(); self.preparing = ticket
            let expected = try value["expectedHost"].map { try RuntimeHostScope($0) }
            guard value["remoteTarget"] == nil || expected != nil else { throw SpeechFailure.invalid }
            let transport = try self.capture(expected, value["remoteTarget"])
            guard let read = transport.speech else { throw SpeechFailure.unavailable }
            let task = Task { try await read("/api/voice/settings", nil) }; self.fetching = task
            let response: SpeechResourceResponse
            do { response = try await task.value }
            catch {
                // A read another owner took over, a retired lease or the background ended is a lost race.
                let alive = transport.isMediaCurrent?() ?? transport.isCurrent()
                guard self.preparing == ticket, alive else { throw SpeechFailure.cancelled }
                throw error
            }
            let alive = transport.isMediaCurrent?() ?? transport.isCurrent()
            guard self.preparing == ticket, alive else { throw SpeechFailure.cancelled }
            self.fetching = nil; self.preparing = nil
            guard (200..<300).contains(response.status), response.mime.lowercased().hasPrefix("application/json") else { throw SpeechFailure.unavailable }
            let settings = try NativeSpeechSettings(response.data)
            self.owner = owner; self.transport = transport; self.settings = settings
            self.preferredRate = settings.rate
            self.currentRate = settings.rate
            self.currentVolume = settings.volume
            return settings.publicValue
        }
        app.handle("speech.play") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            try await self.playNodes(input); return nil
        }
        app.handle("speech.segment") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            try await self.segment(input); return nil
        }
        app.handle("speech.pause") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            try self.validateControlInput(input)
            self.pauseMedia()
            return nil
        }
        app.handle("speech.resume") { [weak self] input async throws -> Any? in
            guard let self else { return nil }
            try self.validateControlInput(input)
            self.resumeMedia()
            return nil
        }
        app.handle("speech.seek") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let (position, delta) = try self.parseSeekInput(input)
            let resolved = self.seekMedia(position: position, delta: delta)
            return ["position": resolved]
        }
        app.handle("speech.setRate") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let rate = try self.parseSetRateInput(input)
            self.applyRate(rate)
            return ["rate": rate]
        }
        app.handle("speech.stop") { [weak self] input async throws -> Any? in
            guard let self, let value = input as? [String: Any],
                  Set(value.keys).isSubset(of: ["owner", "revision"]),
                  value["owner"] as? String == self.owner, !self.owner.isEmpty else { return nil }
            if let rawRev = value["revision"] {
                guard let rev = rawRev as? NSNumber, CFGetTypeID(rev) != CFBooleanGetTypeID(),
                      rev.doubleValue == Double(rev.intValue), rev.intValue >= self.revision else { return nil }
                self.revision = rev.intValue
            }
            self.stop(emitIdle: true); return nil
        }
        app.handle("speech.release") { [weak self] input async throws -> Any? in
            if let self, (input as? [String: Any])?["owner"] as? String == self.owner { self.invalidate() }; return nil
        }
        app.handle("speech.awake") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let request = try NativeSpeechAwakeRequest(input, owner: self.owner, revision: self.awakeRevision)
            let alive = self.transport?.isMediaCurrent?() ?? self.transport?.isCurrent() ?? false
            let response = try request.response(current: self.settings != nil && alive, foreground: UIApplication.shared.applicationState == .active)
            self.awakeRevision = request.revision
            return response
        }

        // Background/lock-screen playback stays alive; only audio session interruptions,
        // headphone removal (pause), and media daemon reset are handled here.
        observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let typeRaw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            let optionsRaw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            Task { @MainActor [weak self] in
                self?.handleAudioInterruption(typeRaw: typeRaw, optionsRaw: optionsRaw)
            }
        })
        observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
            // A route addition need not stop playback; unplugging headphones pauses media playback without discarding buffered audio.
            guard (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue else { return }
            Task { @MainActor [weak self] in
                self?.handleRouteUnavailable()
            }
        })
        observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.invalidate() }
        })
    }

    deinit { for observer in observers { NotificationCenter.default.removeObserver(observer) } }

    func invalidate() {
        let previous = owner
        owner = ""; preparing = nil; settings = nil; transport = nil; revision = 0; awakeRevision = 0
        stop(emitIdle: false)
        if !previous.isEmpty { app?.send("speech.invalidated", ["owner": previous]) }
    }

    // MARK: - Audio Session Notifications

    private func handleAudioInterruption(typeRaw: UInt?, optionsRaw: UInt) {
        guard let typeRaw, let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
        switch type {
        case .began:
            if mediaSessionActive {
                if mediaStatus == .playing || mediaStatus == .buffering {
                    resumeAfterInterruption = true
                    pauseMedia()
                }
            } else if completion != nil {
                invalidate()
            }
        case .ended:
            let shouldResume = AVAudioSession.InterruptionOptions(rawValue: optionsRaw).contains(.shouldResume)
            let wasPlaying = resumeAfterInterruption
            resumeAfterInterruption = false
            if mediaSessionActive, wasPlaying, shouldResume, mediaStatus == .paused {
                resumeMedia()
            }
        @unknown default:
            break
        }
    }

    private func handleRouteUnavailable() {
        if mediaSessionActive {
            if mediaStatus == .playing || mediaStatus == .buffering {
                pauseMedia()
            }
        } else if completion != nil {
            invalidate()
        }
    }

    // MARK: - Control Validation Helpers

    private func validateControlInput(_ input: Any?) throws {
        guard let value = input as? [String: Any],
              Set(value.keys).isSubset(of: ["owner", "revision"]),
              value["owner"] as? String == owner, !owner.isEmpty else { throw SpeechFailure.invalid }
        if let rawRev = value["revision"] {
            guard let rev = rawRev as? NSNumber, CFGetTypeID(rev) != CFBooleanGetTypeID(),
                  rev.doubleValue == Double(rev.intValue), rev.intValue == revision else { throw SpeechFailure.invalid }
        }
    }

    private func parseSeekInput(_ input: Any?) throws -> (position: Double?, delta: Double?) {
        guard let value = input as? [String: Any],
              Set(value.keys).isSubset(of: ["owner", "revision", "position", "delta"]),
              value["owner"] as? String == owner, !owner.isEmpty else { throw SpeechFailure.invalid }
        if let rawRev = value["revision"] {
            guard let rev = rawRev as? NSNumber, CFGetTypeID(rev) != CFBooleanGetTypeID(),
                  rev.doubleValue == Double(rev.intValue), rev.intValue == revision else { throw SpeechFailure.invalid }
        }
        var position: Double?
        if let rawPos = value["position"] {
            guard let n = rawPos as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { throw SpeechFailure.invalid }
            position = n.doubleValue
        }
        var delta: Double?
        if let rawDelta = value["delta"] {
            guard let n = rawDelta as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { throw SpeechFailure.invalid }
            delta = n.doubleValue
        }
        guard position != nil || delta != nil else { throw SpeechFailure.invalid }
        return (position, delta)
    }

    private func parseSetRateInput(_ input: Any?) throws -> Double {
        guard let value = input as? [String: Any],
              Set(value.keys).isSubset(of: ["owner", "revision", "rate"]),
              value["owner"] as? String == owner, !owner.isEmpty,
              let rawRate = value["rate"] as? NSNumber, CFGetTypeID(rawRate) != CFBooleanGetTypeID(),
              rawRate.doubleValue.isFinite, (0.5...2.0).contains(rawRate.doubleValue) else { throw SpeechFailure.invalid }
        if let rawRev = value["revision"] {
            guard let rev = rawRev as? NSNumber, CFGetTypeID(rev) != CFBooleanGetTypeID(),
                  rev.doubleValue == Double(rev.intValue), rev.intValue == revision else { throw SpeechFailure.invalid }
        }
        return rawRate.doubleValue
    }

    // MARK: - Stop & Cleanup

    private func stop(emitIdle: Bool = false) {
        let emitOwner = owner
        let emitRev = revision
        watchdog?.cancel(); watchdog = nil
        playbackClock?.cancel(); playbackClock = nil
        fetching?.cancel(); fetching = nil
        streaming?.cancel(); streaming = nil
        wakePrefetch()
        scheduleEpoch += 1
        let pending = completion; completion = nil
        synthesizer?.delegate = nil; synthesizer?.stopSpeaking(at: .immediate); synthesizer = nil
        player?.delegate = nil; player?.stop(); player = nil
        node?.stop(); engine?.stop(); node = nil; timePitch = nil; engine = nil
        if let temporary { try? FileManager.default.removeItem(at: temporary) }; temporary = nil
        activeProvider = nil
        mediaBuffer.reset()
        mediaSessionActive = false
        mediaStatus = .idle
        nodeCount = 0
        failedNodes = 0
        retrying = false
        streamFinished = false
        playbackStarted = false
        playheadBaseByteOffset = 0
        playedRealByteOffset = 0
        currentCursorByteOffset = 0
        scheduledEndByteOffset = 0
        anchorSampleTime = 0
        inflightRealBuffers = 0
        inflightSilenceBuffers = 0
        inflightFrames = 0
        keepAliveStallStartedAt = nil
        queuedSubtitles.removeAll()
        nowPlayingTitle = ""
        nowPlayingSubtitle = ""
        resumeAfterInterruption = false
        clearNowPlayingAndRemoteCommands()
        if emitIdle, !emitOwner.isEmpty {
            emitState(owner: emitOwner, revision: emitRev, status: .idle, position: 0, buffered: 0, duration: nil, nodeIndex: 0, nodeCount: 0, failedNodes: 0, retrying: false)
        }
        pending?.resume(throwing: SpeechFailure.cancelled)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    // MARK: - Playback Entrypoints

    private func playNodes(_ input: Any?) async throws {
        let request = try NativeSpeechPlayRequest(input, owner: owner, revision: revision)
        guard let settings, let transport else { throw SpeechFailure.invalid }
        let mediaAlive = { transport.isMediaCurrent?() ?? transport.isCurrent() }
        try request.validatePlayback(visible: settings.visible, current: mediaAlive())
        try await runDirectMediaPlayback(
            nodes: request.nodes,
            nextRevision: request.revision,
            rate: request.rate ?? preferredRate,
            title: request.title,
            subtitle: request.subtitle,
            settings: settings,
            transport: transport
        )
    }

    private func segment(_ input: Any?) async throws {
        let segment = try NativeSpeechSegment(input, owner: owner, revision: revision, provider: settings?.provider)
        let text = segment.text, next = segment.revision
        guard let settings, let transport else { throw SpeechFailure.invalid }
        let mediaAlive = { transport.isMediaCurrent?() ?? transport.isCurrent() }
        // Direct streaming media player path for Volcengine / ticket-capable hosts (supports background playback).
        if transport.fetchTtsTicket != nil, transport.openTtsSocket != nil {
            guard (settings.visible || segment.source == "auto-read" || segment.source == "settings-preview"), mediaAlive() else { throw SpeechFailure.invalid }
            do {
                try await runDirectMediaPlayback(
                    nodes: [text],
                    nextRevision: next,
                    rate: preferredRate,
                    title: "",
                    subtitle: "",
                    settings: settings,
                    transport: transport
                )
                return
            } catch SpeechTicketFailure.legacyHost {
                // Fall back to legacy host HTTP / AVSpeechSynthesizer route when host has no /api/voice/session ticket endpoint.
                guard self.owner == owner, self.revision == next, mediaAlive() else { throw SpeechFailure.cancelled }
            }
        }
        try await runLegacySegment(segment, settings: settings, transport: transport)
    }

    // MARK: - Direct Streaming Media Engine

    private func runDirectMediaPlayback(
        nodes: [String],
        nextRevision: Int,
        rate: Double,
        title: String,
        subtitle: String,
        settings: NativeSpeechSettings,
        transport: ResourceTransport
    ) async throws {
        guard let fetchTicket = transport.fetchTtsTicket, let openSocket = transport.openTtsSocket else {
            throw SpeechFailure.unavailable
        }
        stop(emitIdle: false)
        revision = nextRevision
        let capturedOwner = owner
        let mediaCurrent: () -> Bool = { [weak self] in
            guard let self else { return false }
            return self.owner == capturedOwner && self.revision == nextRevision && (transport.isMediaCurrent?() ?? transport.isCurrent())
        }

        let provider = VolcengineTtsStreamProvider(defaultVolume: settings.volume, fetchTicket: fetchTicket, openSocket: openSocket)
        activeProvider = provider
        mediaSessionActive = true
        mediaStatus = .loading
        currentRate = max(0.5, min(2.0, rate))
        preferredRate = currentRate
        currentVolume = settings.volume
        nodeCount = nodes.count
        failedNodes = 0
        retrying = false
        streamFinished = false
        playbackStarted = false
        nowPlayingTitle = title
        nowPlayingSubtitle = subtitle
        mediaBuffer.reset()
        queuedSubtitles.removeAll()
        playheadBaseByteOffset = 0
        playedRealByteOffset = 0
        currentCursorByteOffset = 0
        scheduledEndByteOffset = 0
        anchorSampleTime = 0
        inflightRealBuffers = 0
        inflightSilenceBuffers = 0
        inflightFrames = 0
        keepAliveStallStartedAt = nil

        do {
            try setupAudioEngine()
        } catch {
            stop(emitIdle: false)
            throw SpeechFailure.audio
        }

        installRemoteCommands()
        emitCurrentState()
        updateNowPlayingInfo(force: true)

        do {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                self.completion = continuation
                self.startMediaTicker(owner: capturedOwner, revision: nextRevision, current: mediaCurrent)
                self.streaming = Task { [weak self] in
                    await self?.runPrefetchLoop(
                        nodes: nodes,
                        provider: provider,
                        owner: capturedOwner,
                        revision: nextRevision,
                        current: mediaCurrent
                    )
                }
            }
            guard mediaCurrent() else { throw SpeechFailure.cancelled }
        } catch {
            if mediaCurrent() {
                let mapped = mapFatalError(error)
                if case .cancelled = mapped {
                    stop(emitIdle: true)
                } else {
                    emitState(owner: capturedOwner, revision: nextRevision, status: .error, position: currentPositionSeconds(), buffered: mediaBuffer.bufferedSeconds, duration: streamFinished ? mediaBuffer.bufferedSeconds : nil, nodeIndex: currentNodeIndex(), nodeCount: nodeCount, failedNodes: failedNodes, retrying: false)
                    stop(emitIdle: false)
                }
                throw mapped
            }
            throw SpeechFailure.cancelled
        }
    }

    private func setupAudioEngine() throws {
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Self.pcmSampleRate, channels: 1, interleaved: false) else {
            throw SpeechFailure.audio
        }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio, options: [])
        try session.setActive(true)

        let engine = AVAudioEngine()
        let playerNode = AVAudioPlayerNode()
        let pitchUnit = AVAudioUnitTimePitch()
        pitchUnit.rate = Float(currentRate)
        pitchUnit.pitch = 0
        playerNode.volume = Float(currentVolume)

        engine.attach(playerNode)
        engine.attach(pitchUnit)
        engine.connect(playerNode, to: pitchUnit, format: format)
        engine.connect(pitchUnit, to: engine.mainMixerNode, format: format)
        try engine.start()

        self.engine = engine
        self.node = playerNode
        self.timePitch = pitchUnit
    }

    private func ensureAudioEngineRunning() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio, options: [])
        try session.setActive(true)
        if engine == nil || node == nil || timePitch == nil {
            try setupAudioEngine()
            return
        }
        if let engine, !engine.isRunning {
            try engine.start()
        }
    }

    // MARK: - N+1 Prefetch & 3-Layer Node Compensation

    private func runPrefetchLoop(
        nodes: [String],
        provider: NativeTtsStreamProvider,
        owner: String,
        revision: Int,
        current: @escaping () -> Bool
    ) async {
        do {
            for (index, fullText) in nodes.enumerated() {
                guard current(), !Task.isCancelled else { throw CancellationError() }

                // N+1 prefetch pacing: fetch node k and k+1 immediately; hold k+2 until playback advances
                // to k+1 or buffered audio ahead drops below 10 seconds.
                while current(), !Task.isCancelled {
                    let playingIdx = currentNodeIndex()
                    let bufferedAheadBytes = max(0, mediaBuffer.totalBytes - currentByteOffset())
                    if index <= playingIdx + 1 || bufferedAheadBytes < Int(10.0 * Self.pcmBytesPerSecond) {
                        break
                    }
                    await waitForPrefetchSignal()
                }
                guard current(), !Task.isCancelled else { throw CancellationError() }
                guard mediaBuffer.remainingCapacity >= 4096 else { break }

                mediaBuffer.beginNode()
                var remainingText = fullText
                var retryCount = 0
                var totalAttempts = 0
                var nodeCompleted = false

                while !nodeCompleted {
                    guard current(), !Task.isCancelled else { throw CancellationError() }
                    let trimmed = remainingText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if trimmed.isEmpty || !Self.hasSpeakableContent(trimmed) {
                        nodeCompleted = true
                        break
                    }
                    totalAttempts += 1
                    let attemptStartByte = mediaBuffer.totalBytes & ~1
                    let attemptStartSeconds = Double(attemptStartByte) / Self.pcmBytesPerSecond
                    var spokenInAttempt = ""
                    var carry: UInt8?

                    do {
                        try await provider.stream(
                            text: remainingText,
                            refreshTicket: retryCount > 0 || totalAttempts > 1,
                            current: current,
                            limit: mediaBuffer.remainingCapacity,
                            onAudio: { [weak self] (chunk: Data) in
                                guard let self, current() else { throw CancellationError() }
                                var combined = Data()
                                if let leftover = carry { combined.append(leftover); carry = nil }
                                combined.append(chunk)
                                if combined.count % 2 == 1 {
                                    carry = combined.removeLast()
                                }
                                guard !combined.isEmpty else { return }
                                self.currentVolume = provider.volume
                                self.node?.volume = Float(self.currentVolume)
                                let appended = self.mediaBuffer.append(combined)
                                guard appended > 0 else { return }
                                if self.retrying {
                                    self.retrying = false
                                    self.emitCurrentState()
                                }
                                self.handleNewPcmArrived(owner: owner, revision: revision, current: current)
                            },
                            onSubtitle: { [weak self] (subtitle: [String: Any]) in
                                guard let self, current() else { return }
                                if let subText = subtitle["text"] as? String, !subText.isEmpty {
                                    spokenInAttempt += subText
                                }
                                let shifted = self.shiftSubtitle(subtitle, offsetSeconds: attemptStartSeconds)
                                let payload: [String: Any] = [
                                    "owner": owner,
                                    "revision": revision,
                                    "nodeIndex": index,
                                    "offsetSeconds": attemptStartSeconds,
                                    "subtitle": shifted,
                                ]
                                if !self.playbackStarted {
                                    self.queuedSubtitles.append(payload)
                                } else {
                                    self.app?.send("speech.subtitle", payload)
                                }
                            }
                        )
                        guard current(), !Task.isCancelled else { throw CancellationError() }
                        nodeCompleted = true
                        if retrying {
                            retrying = false
                            emitCurrentState()
                        }
                    } catch {
                        if error is CancellationError || !current() { throw CancellationError() }
                        if let ticketError = error as? SpeechTicketFailure {
                            switch ticketError {
                            case .notConfigured, .authDenied, .legacyHost:
                                throw ticketError
                            case .transient:
                                break
                            }
                        }
                        // Layer 1: Mid-node resume from subtitle offset (reset consecutive retries on forward progress).
                        var madeProgress = false
                        if !spokenInAttempt.isEmpty {
                            let nextRemaining = NativeSpeechSubtitleAligner.remainingSubstring(full: remainingText, spoken: spokenInAttempt)
                            if nextRemaining.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                nodeCompleted = true
                                retrying = false
                                emitCurrentState()
                                break
                            }
                            if nextRemaining.count < remainingText.count {
                                madeProgress = true
                                retryCount = 0
                            }
                            remainingText = nextRemaining
                        }
                        if retryCount < Self.retryBackoffsNs.count && totalAttempts < Self.maxTotalAttemptsPerNode {
                            let delayNs = madeProgress ? Self.retryBackoffsNs[0] : Self.retryBackoffsNs[retryCount]
                            if !madeProgress { retryCount += 1 }
                            retrying = true
                            provider.invalidateTicket()
                            emitCurrentState()
                            // Ensure iOS background audio session stays alive while waiting to retry.
                            if mediaStatus != .paused && inflightRealBuffers == 0 && inflightSilenceBuffers == 0 {
                                enterBufferingWithSilence(owner: owner, revision: revision, current: current)
                            }
                            await sleepRetryOrNetworkRestored(nanoseconds: delayNs, current: current)
                            guard current(), !Task.isCancelled else { throw CancellationError() }
                        } else {
                            // Layer 3: Bad-node isolation — count failedNodes and advance to next node.
                            retrying = false
                            failedNodes += 1
                            emitCurrentState()
                            break
                        }
                    }
                }
            }

            guard current(), !Task.isCancelled else { throw CancellationError() }
            streamFinished = true
            retrying = false
            if mediaBuffer.totalBytes == 0 {
                finishMedia(SpeechFailure.audio)
                return
            }
            if !playbackStarted {
                startInitialMediaPlayback(owner: owner, revision: revision, current: current)
            } else if mediaStatus == .buffering {
                if currentCursorByteOffset < mediaBuffer.totalBytes {
                    keepAliveStallStartedAt = nil
                    recoverFromBufferingToPlaying(owner: owner, revision: revision, current: current)
                } else {
                    checkMediaPlaybackComplete(owner: owner, revision: revision, current: current)
                }
            } else if mediaStatus == .playing {
                pumpMediaAudio(owner: owner, revision: revision, current: current)
            }
            emitCurrentState()
            updateNowPlayingInfo(force: true)
            checkMediaPlaybackComplete(owner: owner, revision: revision, current: current)
        } catch {
            if current() {
                finishMedia(error)
            }
        }
    }

    private final class RetryWaitState: @unchecked Sendable {
        private let lock = NSLock()
        private let monitor = NWPathMonitor()
        private let continuation: CheckedContinuation<Void, Never>
        private var resumed = false
        private var sawUnsatisfied = false
        private var timerTask: Task<Void, Never>?

        init(continuation: CheckedContinuation<Void, Never>) {
            self.continuation = continuation
        }

        func start(nanoseconds: UInt64, current: @escaping @MainActor () -> Bool) {
            monitor.pathUpdateHandler = { [weak self] path in
                self?.handlePath(satisfied: path.status == .satisfied)
            }
            monitor.start(queue: DispatchQueue.global(qos: .utility))

            // Strongly capture `self` for the lifetime of the wait so RetryWaitState
            // cannot deallocate before `finish()` resumes the continuation.
            let task = Task {
                let sliceNs: UInt64 = 100_000_000
                var remaining = nanoseconds
                while remaining > 0 {
                    if Task.isCancelled { break }
                    let alive = await MainActor.run { current() }
                    if !alive { break }
                    let step = min(remaining, sliceNs)
                    do { try await Task.sleep(nanoseconds: step) } catch { break }
                    remaining -= step
                }
                self.finish()
            }
            lock.lock()
            if resumed {
                lock.unlock()
                task.cancel()
            } else {
                timerTask = task
                lock.unlock()
            }
        }

        private func handlePath(satisfied: Bool) {
            var shouldWake = false
            lock.lock()
            if !satisfied {
                sawUnsatisfied = true
            } else if sawUnsatisfied {
                shouldWake = true
            }
            lock.unlock()
            if shouldWake { finish() }
        }

        func finish() {
            lock.lock()
            if resumed {
                lock.unlock()
                return
            }
            resumed = true
            let task = timerTask
            timerTask = nil
            lock.unlock()
            monitor.pathUpdateHandler = nil
            monitor.cancel()
            task?.cancel()
            continuation.resume()
        }
    }

    /// Waits for retry backoff, waking up early if network transitions from unsatisfied to satisfied.
    private func sleepRetryOrNetworkRestored(nanoseconds: UInt64, current: @escaping @MainActor () -> Bool) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let state = RetryWaitState(continuation: continuation)
            state.start(nanoseconds: nanoseconds, current: current)
        }
    }

    private func waitForPrefetchSignal() async {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            prefetchWaiter?.resume()
            prefetchWaiter = cont
        }
    }

    private func wakePrefetch() {
        let waiter = prefetchWaiter
        prefetchWaiter = nil
        waiter?.resume()
    }

    // MARK: - PCM Scheduling, Keep-Alive & Playback Control

    private func handleNewPcmArrived(owner: String, revision: Int, current: @escaping () -> Bool) {
        if !playbackStarted {
            if mediaBuffer.totalBytes >= Self.startupBufferBytes {
                startInitialMediaPlayback(owner: owner, revision: revision, current: current)
            }
            return
        }
        if mediaStatus == .buffering {
            let available = mediaBuffer.totalBytes - currentCursorByteOffset
            if available >= Self.scheduleChunkBytes || (streamFinished && available > 0) {
                keepAliveStallStartedAt = nil
                recoverFromBufferingToPlaying(owner: owner, revision: revision, current: current)
            }
            return
        }
        if mediaStatus == .playing {
            pumpMediaAudio(owner: owner, revision: revision, current: current)
        }
    }

    private func startInitialMediaPlayback(owner: String, revision: Int, current: @escaping () -> Bool) {
        guard !playbackStarted else { return }
        playbackStarted = true
        keepAliveStallStartedAt = nil
        do {
            try ensureAudioEngineRunning()
            scheduleEpoch += 1
            node?.stop()
            inflightRealBuffers = 0
            inflightSilenceBuffers = 0
            inflightFrames = 0
            playheadBaseByteOffset = currentCursorByteOffset
            playedRealByteOffset = currentCursorByteOffset
            scheduledEndByteOffset = currentCursorByteOffset
            anchorSampleTime = 0
            mediaStatus = .playing
            pumpMediaAudio(owner: owner, revision: revision, current: current)
            node?.play()
            var event: [String: Any] = ["owner": owner, "revision": revision]
            if !queuedSubtitles.isEmpty {
                event["subtitles"] = queuedSubtitles.compactMap { $0["subtitle"] }
            }
            app?.send("speech.playing", event)
            if !queuedSubtitles.isEmpty {
                let pending = queuedSubtitles
                queuedSubtitles.removeAll()
                for payload in pending {
                    app?.send("speech.subtitle", payload)
                }
            }
            emitCurrentState()
            updateNowPlayingInfo(force: true)
        } catch {
            finishMedia(SpeechFailure.audio)
        }
    }

    private func recoverFromBufferingToPlaying(owner: String, revision: Int, current: @escaping () -> Bool) {
        do {
            try ensureAudioEngineRunning()
            scheduleEpoch += 1
            node?.stop()
            inflightRealBuffers = 0
            inflightSilenceBuffers = 0
            inflightFrames = 0
            playheadBaseByteOffset = currentCursorByteOffset
            playedRealByteOffset = currentCursorByteOffset
            scheduledEndByteOffset = currentCursorByteOffset
            anchorSampleTime = 0
            mediaStatus = .playing
            pumpMediaAudio(owner: owner, revision: revision, current: current)
            node?.play()
            emitCurrentState()
            updateNowPlayingInfo(force: true)
        } catch {
            finishMedia(SpeechFailure.audio)
        }
    }

    private func enterBufferingWithSilence(owner: String, revision: Int, current: @escaping () -> Bool) {
        guard current(), mediaSessionActive, mediaStatus != .paused else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if let stallStart = keepAliveStallStartedAt {
            if now - stallStart >= Self.maxContinuousKeepAliveSeconds {
                finishMedia(SpeechFailure.audio)
                return
            }
        } else {
            keepAliveStallStartedAt = now
        }
        if mediaStatus != .buffering {
            mediaStatus = .buffering
            emitCurrentState()
            updateNowPlayingInfo(force: true)
        }
        guard inflightSilenceBuffers == 0, inflightRealBuffers == 0 else { return }
        scheduleSilenceKeepAlive(owner: owner, revision: revision, current: current)
    }

    private func scheduleSilenceKeepAlive(owner: String, revision: Int, current: @escaping () -> Bool) {
        guard let playerNode = node,
              let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Self.pcmSampleRate, channels: 1, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(Self.silenceKeepAliveFrames)) else { return }
        buffer.frameLength = AVAudioFrameCount(Self.silenceKeepAliveFrames)
        if let channel = buffer.floatChannelData?[0] {
            channel.initialize(repeating: 0, count: Self.silenceKeepAliveFrames)
        }
        do {
            try ensureAudioEngineRunning()
            if !playerNode.isPlaying { playerNode.play() }
        } catch {
            return
        }
        let epoch = scheduleEpoch
        inflightSilenceBuffers += 1
        playerNode.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.scheduleEpoch == epoch, current(), self.mediaSessionActive else { return }
                self.inflightSilenceBuffers = max(0, self.inflightSilenceBuffers - 1)
                guard self.mediaStatus != .paused else { return }
                if self.mediaBuffer.totalBytes > self.currentCursorByteOffset {
                    let available = self.mediaBuffer.totalBytes - self.currentCursorByteOffset
                    if !self.playbackStarted && (available >= Self.startupBufferBytes || self.streamFinished) {
                        self.startInitialMediaPlayback(owner: owner, revision: revision, current: current)
                        return
                    }
                    if self.playbackStarted && (available >= Self.scheduleChunkBytes || self.streamFinished) {
                        self.keepAliveStallStartedAt = nil
                        self.recoverFromBufferingToPlaying(owner: owner, revision: revision, current: current)
                        return
                    }
                }
                if self.streamFinished {
                    self.checkMediaPlaybackComplete(owner: owner, revision: revision, current: current)
                } else {
                    self.enterBufferingWithSilence(owner: owner, revision: revision, current: current)
                }
            }
        }
    }

    private func pumpMediaAudio(owner: String, revision: Int, current: @escaping () -> Bool) {
        guard mediaSessionActive, mediaStatus == .playing, let playerNode = node else { return }
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Self.pcmSampleRate, channels: 1, interleaved: false) else { return }

        while (inflightFrames < Self.maxScheduledFrames || inflightRealBuffers == 0) && scheduledEndByteOffset < mediaBuffer.totalBytes {
            let chunk = mediaBuffer.slice(from: scheduledEndByteOffset, maxBytes: Self.scheduleChunkBytes)
            let sampleCount = chunk.count / 2
            guard sampleCount > 0 else { break }
            guard let pcmBuffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(sampleCount)),
                  let channel = pcmBuffer.floatChannelData?[0] else {
                finishMedia(SpeechFailure.audio)
                return
            }
            pcmBuffer.frameLength = AVAudioFrameCount(sampleCount)
            chunk.withUnsafeBytes { raw in
                let bytes = raw.bindMemory(to: UInt8.self)
                for i in 0..<sampleCount {
                    let bits = UInt16(bytes[i * 2]) | (UInt16(bytes[i * 2 + 1]) << 8)
                    channel[i] = Float(Int16(bitPattern: bits)) / 32768.0
                }
            }
            let chunkEndByte = scheduledEndByteOffset + chunk.count
            scheduledEndByteOffset = chunkEndByte
            inflightRealBuffers += 1
            inflightFrames += sampleCount
            let epoch = scheduleEpoch
            playerNode.scheduleBuffer(pcmBuffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, self.scheduleEpoch == epoch, current(), self.mediaSessionActive else { return }
                    self.inflightRealBuffers = max(0, self.inflightRealBuffers - 1)
                    self.inflightFrames = max(0, self.inflightFrames - sampleCount)
                    self.playedRealByteOffset = max(self.playedRealByteOffset, chunkEndByte)
                    self.currentCursorByteOffset = max(self.currentCursorByteOffset, chunkEndByte)
                    self.wakePrefetch()
                    guard self.mediaStatus == .playing else { return }
                    self.pumpMediaAudio(owner: owner, revision: revision, current: current)
                    if self.inflightRealBuffers == 0 {
                        if self.streamFinished && self.scheduledEndByteOffset >= self.mediaBuffer.totalBytes {
                            self.checkMediaPlaybackComplete(owner: owner, revision: revision, current: current)
                        } else if !self.streamFinished {
                            self.enterBufferingWithSilence(owner: owner, revision: revision, current: current)
                        }
                    }
                }
            }
        }
    }

    private func checkMediaPlaybackComplete(owner: String, revision: Int, current: @escaping () -> Bool) {
        guard current(), mediaSessionActive, streamFinished, mediaStatus != .paused else { return }
        if inflightRealBuffers == 0 && scheduledEndByteOffset >= mediaBuffer.totalBytes {
            finishMedia(nil)
        }
    }

    private func finishMedia(_ error: Error?) {
        let finishedOwner = owner
        let finishedRevision = revision
        let totalDuration = mediaBuffer.bufferedSeconds
        let pending = completion; completion = nil
        if error == nil, !finishedOwner.isEmpty {
            emitState(owner: finishedOwner, revision: finishedRevision, status: .idle, position: totalDuration, buffered: totalDuration, duration: totalDuration, nodeIndex: max(0, nodeCount - 1), nodeCount: nodeCount, failedNodes: failedNodes, retrying: false)
        }
        stop(emitIdle: false)
        if let error { pending?.resume(throwing: error) } else { pending?.resume() }
    }

    // MARK: - Media Player Actions (Pause / Resume / Seek / Rate)

    private func pauseMedia() {
        guard mediaSessionActive else { return }
        guard mediaStatus == .playing || mediaStatus == .buffering || mediaStatus == .loading else { return }
        let exactByte = currentByteOffset()
        currentCursorByteOffset = exactByte
        playheadBaseByteOffset = exactByte
        playedRealByteOffset = exactByte
        scheduledEndByteOffset = exactByte
        scheduleEpoch += 1
        inflightRealBuffers = 0
        inflightSilenceBuffers = 0
        inflightFrames = 0
        keepAliveStallStartedAt = nil
        node?.stop()
        mediaStatus = .paused
        emitCurrentState()
        updateNowPlayingInfo(force: true)
    }

    private func resumeMedia() {
        guard mediaSessionActive, mediaStatus == .paused else { return }
        guard let transport else { return }
        let capturedOwner = owner
        let capturedRevision = revision
        let mediaCurrent: () -> Bool = { [weak self] in
            guard let self else { return false }
            return self.owner == capturedOwner && self.revision == capturedRevision && (transport.isMediaCurrent?() ?? transport.isCurrent())
        }
        guard mediaCurrent() else { return }

        if streamFinished && currentCursorByteOffset >= mediaBuffer.totalBytes {
            currentCursorByteOffset = 0
        }
        do {
            try ensureAudioEngineRunning()
        } catch {
            finishMedia(SpeechFailure.audio)
            return
        }
        scheduleEpoch += 1
        node?.stop()
        inflightRealBuffers = 0
        inflightSilenceBuffers = 0
        inflightFrames = 0
        keepAliveStallStartedAt = nil
        playheadBaseByteOffset = currentCursorByteOffset
        playedRealByteOffset = currentCursorByteOffset
        scheduledEndByteOffset = currentCursorByteOffset
        anchorSampleTime = 0

        if currentCursorByteOffset < mediaBuffer.totalBytes {
            playbackStarted = true
            mediaStatus = .playing
            pumpMediaAudio(owner: capturedOwner, revision: capturedRevision, current: mediaCurrent)
            node?.play()
        } else if !streamFinished {
            mediaStatus = .buffering
            enterBufferingWithSilence(owner: capturedOwner, revision: capturedRevision, current: mediaCurrent)
        } else {
            finishMedia(nil)
            return
        }
        emitCurrentState()
        updateNowPlayingInfo(force: true)
    }

    @discardableResult
    private func seekMedia(position: Double?, delta: Double?) -> Double {
        guard mediaSessionActive else { return 0 }
        let currentPos = currentPositionSeconds()
        let rawTarget = position ?? (currentPos + (delta ?? 0))
        let upperBound = mediaBuffer.bufferedSeconds
        let clampedSeconds = max(0.0, min(rawTarget, upperBound))
        let targetByte = min(mediaBuffer.totalBytes & ~1, max(0, Int((clampedSeconds * Self.pcmBytesPerSecond).rounded()) & ~1))
        let actualPosition = Double(targetByte) / Self.pcmBytesPerSecond

        let wasPaused = (mediaStatus == .paused)
        scheduleEpoch += 1
        node?.stop()
        inflightRealBuffers = 0
        inflightSilenceBuffers = 0
        inflightFrames = 0
        keepAliveStallStartedAt = nil
        currentCursorByteOffset = targetByte
        playheadBaseByteOffset = targetByte
        playedRealByteOffset = targetByte
        scheduledEndByteOffset = targetByte
        anchorSampleTime = 0
        wakePrefetch()

        if !wasPaused, let transport {
            let capturedOwner = owner
            let capturedRevision = revision
            let mediaCurrent: () -> Bool = { [weak self] in
                guard let self else { return false }
                return self.owner == capturedOwner && self.revision == capturedRevision && (transport.isMediaCurrent?() ?? transport.isCurrent())
            }
            if targetByte < mediaBuffer.totalBytes {
                do {
                    try ensureAudioEngineRunning()
                    playbackStarted = true
                    mediaStatus = .playing
                    pumpMediaAudio(owner: capturedOwner, revision: capturedRevision, current: mediaCurrent)
                    node?.play()
                } catch {
                    finishMedia(SpeechFailure.audio)
                    return actualPosition
                }
            } else if !streamFinished {
                enterBufferingWithSilence(owner: capturedOwner, revision: capturedRevision, current: mediaCurrent)
            } else {
                emitCurrentState()
                updateNowPlayingInfo(force: true)
                finishMedia(nil)
                return actualPosition
            }
        }

        emitCurrentState()
        if !owner.isEmpty {
            app?.send("speech.position", ["owner": owner, "revision": revision, "position": actualPosition])
        }
        updateNowPlayingInfo(force: true)
        return actualPosition
    }

    private func applyRate(_ rate: Double) {
        let clamped = max(0.5, min(2.0, rate))
        preferredRate = clamped
        currentRate = clamped
        timePitch?.rate = Float(clamped)
        if mediaSessionActive {
            emitCurrentState()
            updateNowPlayingInfo(force: true)
        }
    }

    // MARK: - Timeline, State & NowPlaying

    private func currentByteOffset() -> Int {
        if mediaStatus == .playing,
           let playerNode = node,
           inflightRealBuffers > 0,
           let render = playerNode.lastRenderTime,
           let playerTime = playerNode.playerTime(forNodeTime: render),
           playerTime.sampleTime >= 0 {
            let deltaSamples = max(0, playerTime.sampleTime - anchorSampleTime)
            let computed = playheadBaseByteOffset + Int(deltaSamples) * 2
            let clamped = min(max(computed, playedRealByteOffset), scheduledEndByteOffset)
            return clamped & ~1
        }
        return currentCursorByteOffset & ~1
    }

    private func currentPositionSeconds() -> Double {
        Double(currentByteOffset()) / Self.pcmBytesPerSecond
    }

    private func currentNodeIndex() -> Int {
        mediaBuffer.nodeIndex(forByteOffset: currentByteOffset(), nodeCount: nodeCount)
    }

    private func emitCurrentState() {
        guard !owner.isEmpty else { return }
        emitState(
            owner: owner,
            revision: revision,
            status: mediaStatus,
            position: currentPositionSeconds(),
            buffered: mediaBuffer.bufferedSeconds,
            duration: streamFinished ? mediaBuffer.bufferedSeconds : nil,
            nodeIndex: currentNodeIndex(),
            nodeCount: nodeCount,
            failedNodes: failedNodes,
            retrying: retrying
        )
    }

    private func emitState(
        owner: String,
        revision: Int,
        status: SpeechMediaStatus,
        position: Double,
        buffered: Double,
        duration: Double?,
        nodeIndex: Int,
        nodeCount: Int,
        failedNodes: Int,
        retrying: Bool
    ) {
        app?.send("speech.state", [
            "owner": owner,
            "revision": revision,
            "status": status.rawValue,
            "position": position,
            "buffered": buffered,
            "duration": duration ?? NSNull(),
            "rate": currentRate,
            "nodeIndex": nodeIndex,
            "nodeCount": nodeCount,
            "failedNodes": failedNodes,
            "retrying": retrying,
        ])
    }

    private func startMediaTicker(owner: String, revision: Int, current: @escaping () -> Bool) {
        playbackClock?.cancel()
        playbackClock = Task { [weak self] in
            while !Task.isCancelled && current(), let self, self.mediaSessionActive {
                if self.mediaStatus == .playing || self.mediaStatus == .buffering {
                    let pos = self.currentPositionSeconds()
                    self.emitCurrentState()
                    if self.mediaStatus == .playing {
                        self.app?.send("speech.position", ["owner": owner, "revision": revision, "position": pos])
                    }
                    self.wakePrefetch()
                    self.updateNowPlayingInfo(force: false)
                }
                do { try await Task.sleep(nanoseconds: 100_000_000) } catch { return }
            }
        }
    }

    private func shiftSubtitle(_ subtitle: [String: Any], offsetSeconds: Double) -> [String: Any] {
        guard offsetSeconds > 0, let words = subtitle["words"] as? [[String: Any]] else { return subtitle }
        var copy = subtitle
        copy["words"] = words.map { word -> [String: Any] in
            var shifted = word
            if let start = (word["startTime"] as? NSNumber)?.doubleValue {
                shifted["startTime"] = start + offsetSeconds
            }
            if let end = (word["endTime"] as? NSNumber)?.doubleValue {
                shifted["endTime"] = end + offsetSeconds
            }
            return shifted
        }
        return copy
    }

    private func installRemoteCommands() {
        clearNowPlayingAndRemoteCommands()
        let center = MPRemoteCommandCenter.shared()

        center.playCommand.isEnabled = true
        let playToken = center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in self?.resumeMedia() }
            return .success
        }
        remoteCommandTokens.append((center.playCommand, playToken))

        center.pauseCommand.isEnabled = true
        let pauseToken = center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in self?.pauseMedia() }
            return .success
        }
        remoteCommandTokens.append((center.pauseCommand, pauseToken))

        center.togglePlayPauseCommand.isEnabled = true
        let toggleToken = center.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.mediaStatus == .paused { self.resumeMedia() }
                else if self.mediaStatus == .playing || self.mediaStatus == .buffering { self.pauseMedia() }
            }
            return .success
        }
        remoteCommandTokens.append((center.togglePlayPauseCommand, toggleToken))

        center.skipBackwardCommand.isEnabled = true
        center.skipBackwardCommand.preferredIntervals = [15]
        let backToken = center.skipBackwardCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in self?.seekMedia(position: nil, delta: -15) }
            return .success
        }
        remoteCommandTokens.append((center.skipBackwardCommand, backToken))

        center.skipForwardCommand.isEnabled = true
        center.skipForwardCommand.preferredIntervals = [15]
        let forwardToken = center.skipForwardCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in self?.seekMedia(position: nil, delta: 15) }
            return .success
        }
        remoteCommandTokens.append((center.skipForwardCommand, forwardToken))

        center.changePlaybackPositionCommand.isEnabled = true
        let scrubToken = center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let positionEvent = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            let target = positionEvent.positionTime
            Task { @MainActor [weak self] in self?.seekMedia(position: target, delta: nil) }
            return .success
        }
        remoteCommandTokens.append((center.changePlaybackPositionCommand, scrubToken))
    }

    private func clearNowPlayingAndRemoteCommands() {
        for (command, token) in remoteCommandTokens {
            command.removeTarget(token)
            command.isEnabled = false
        }
        remoteCommandTokens.removeAll()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        lastNowPlayingSync = 0
    }

    private func updateNowPlayingInfo(force: Bool) {
        guard mediaSessionActive else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if !force && (now - lastNowPlayingSync) < 1.5 { return }
        lastNowPlayingSync = now
        let position = currentPositionSeconds()
        let duration = max(mediaBuffer.bufferedSeconds, position)
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: nowPlayingTitle.isEmpty ? "Yuri" : nowPlayingTitle,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: position,
            MPNowPlayingInfoPropertyPlaybackRate: mediaStatus == .playing ? currentRate : 0.0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: currentRate,
            MPMediaItemPropertyPlaybackDuration: duration,
            MPNowPlayingInfoPropertyIsLiveStream: false,
        ]
        if !nowPlayingSubtitle.isEmpty {
            info[MPMediaItemPropertyArtist] = nowPlayingSubtitle
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func mapFatalError(_ error: Error) -> SpeechFailure {
        if error is CancellationError { return .cancelled }
        if let failure = error as? SpeechFailure { return failure }
        if let ticketError = error as? SpeechTicketFailure {
            switch ticketError {
            case .notConfigured: return .notConfigured
            case .authDenied, .legacyHost: return .unavailable
            case .transient: return .audio
            }
        }
        return .audio
    }

    // MARK: - Legacy Host Fallback (speech.segment for non-ticket hosts)

    private func runLegacySegment(_ segment: NativeSpeechSegment, settings: NativeSpeechSettings, transport: ResourceTransport) async throws {
        let text = segment.text, next = segment.revision
        try segment.validatePlayback(visible: settings.visible, current: transport.isCurrent(), foreground: UIApplication.shared.applicationState == .active)
        stop(emitIdle: false); revision = next
        let capturedOwner = owner
        func current() -> Bool { self.owner == capturedOwner && self.revision == next && transport.isCurrent() }
        do {
            var bytes: Data?
            var audio: NativeSpeechAudio?
            var subtitles: [[String: Any]] = []
            if let route = settings.route {
                guard let read = transport.speech else { throw SpeechFailure.unavailable }
                let task = Task {
                    try Task.checkCancellation(); guard current() else { throw CancellationError() }
                    return try await read(route, text)
                }; fetching = task
                let response = try await task.value
                guard current() else { throw CancellationError() }
                fetching = nil
                audio = try NativeSpeechAudio(status: response.status, mime: response.mime, data: response.data, pitch: response.pitch, volume: response.volume, settings: settings)
                bytes = response.data
                subtitles = response.subtitles
            }
            guard current() else { throw CancellationError() }
            let browserVoice = settings.route == nil ? try NativeBrowserSpeechVoice.resolve(name: settings.voice,
                voices: AVSpeechSynthesisVoice.speechVoices(), nameOf: { $0.name }) : nil
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .spokenAudio); try session.setActive(true)
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                completion = continuation
                watchdog = Task { [weak self] in
                    do { try await Task.sleep(nanoseconds: settings.provider == "volcengine" ? 720_000_000_000 : 180_000_000_000) } catch { return }
                    if current() { self?.finishLegacy(SpeechFailure.audio) }
                }
                do {
                    if let bytes, let audio { try playLegacy(bytes, rate: preferredRate, volume: audio.volume, current: current) }
                    else {
                        let utterance = AVSpeechUtterance(string: text)
                        if let browserVoice { utterance.voice = browserVoice }
                        let rate = AVSpeechUtteranceDefaultSpeechRate * Float(preferredRate)
                        guard rate >= AVSpeechUtteranceMinimumSpeechRate, rate <= AVSpeechUtteranceMaximumSpeechRate, settings.pitch >= 0.5 else { throw SpeechFailure.unavailable }
                        utterance.rate = rate; utterance.pitchMultiplier = Float(settings.pitch); utterance.volume = Float(settings.volume)
                        let synth = AVSpeechSynthesizer(); synthesizer = synth; synth.delegate = self; synth.speak(utterance)
                    }
                    if bytes != nil {
                        var event: [String: Any] = ["owner": capturedOwner, "revision": next]
                        if !subtitles.isEmpty { event["subtitles"] = subtitles }
                        app?.send("speech.playing", event)
                        if !subtitles.isEmpty { trackLegacyPosition(owner: capturedOwner, revision: next, current: current) }
                    }
                } catch { finishLegacy(error) }
            }
            guard current() else { throw CancellationError() }
        } catch {
            if current() { stop(emitIdle: false) }
            if let failure = error as? SpeechFailure, case .unavailable = failure { throw failure }
            throw error is CancellationError ? CancellationError() : SpeechFailure.audio
        }
    }

    private func trackLegacyPosition(owner: String, revision: Int, current: @escaping () -> Bool) {
        playbackClock = Task { [weak self] in
            while !Task.isCancelled && current(), let self {
                let position: Double?
                if let player = self.player, player.isPlaying { position = player.currentTime }
                else if let node = self.node, let render = node.lastRenderTime, let time = node.playerTime(forNodeTime: render) {
                    position = time.sampleRate > 0 ? Double(time.sampleTime) / time.sampleRate : nil
                } else { position = nil }
                if let position, position >= 0 { self.app?.send("speech.position", ["owner": owner, "revision": revision, "position": position]) }
                do { try await Task.sleep(nanoseconds: 100_000_000) } catch { return }
            }
        }
    }

    private func playLegacy(_ bytes: Data, rate: Double, volume: Double, current: @escaping () -> Bool) throws {
        if abs(rate - 1.0) < 0.0001 {
            let audio = try AVAudioPlayer(data: bytes); player = audio; audio.delegate = self; audio.volume = Float(volume)
            guard audio.prepareToPlay(), audio.play() else { throw SpeechFailure.audio }
        } else {
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".audio")
            temporary = url
            try bytes.write(to: url, options: [.atomic, .completeFileProtection])
            let file = try AVAudioFile(forReading: url)
            let engine = AVAudioEngine(), node = AVAudioPlayerNode(), pitchUnit = AVAudioUnitTimePitch()
            self.engine = engine; self.node = node; self.timePitch = pitchUnit
            pitchUnit.rate = Float(max(0.5, min(2.0, rate))); pitchUnit.pitch = 0; node.volume = Float(volume)
            engine.attach(node); engine.attach(pitchUnit)
            engine.connect(node, to: pitchUnit, format: file.processingFormat)
            engine.connect(pitchUnit, to: engine.mainMixerNode, format: file.processingFormat)
            node.scheduleFile(file, at: nil, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                Task { @MainActor [weak self] in if current() { self?.finishLegacy(nil) } }
            }
            try engine.start(); node.play()
        }
    }

    private func finishLegacy(_ error: Error?) {
        let pending = completion; completion = nil
        stop(emitIdle: false)
        if let error { pending?.resume(throwing: error) } else { pending?.resume() }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { if self.synthesizer === synthesizer { finishLegacy(nil) } }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) { if self.synthesizer === synthesizer { app?.send("speech.playing", ["owner": owner, "revision": revision]) } }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) { if self.synthesizer === synthesizer { finishLegacy(CancellationError()) } }
    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) { if self.player === player { finishLegacy(flag ? nil : SpeechFailure.audio) } }
    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) { if self.player === player { finishLegacy(SpeechFailure.audio) } }
}
#endif
