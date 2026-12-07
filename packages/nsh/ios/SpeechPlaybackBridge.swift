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
        func number(_ key: String, _ range: ClosedRange<Double>) throws -> Double {
            guard let n = value[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite, range.contains(n.doubleValue) else { throw SpeechFailure.invalid }
            return n.doubleValue
        }
        self.provider = provider; self.mode = mode; self.visible = flag.boolValue
        rate = try number("speechRate", 0.5...2); pitch = try number("speechPitch", 0.5...2); volume = try number("speechVolume", 0...1)
        voice = value["browserVoice"] as? String ?? ""
    }
    var route: String? {
        switch provider { case "browser": return nil; case "local": return "/api/dictation/tts/speak"; case "say": return "/api/tts/say/speak"; default: return "/api/tts/speak" }
    }
    var publicValue: [String: Any] { ["provider": provider, "mode": mode, "visible": visible] }
}
enum SpeechFailure: LocalizedError {
    case invalid, unavailable, audio, cancelled
    var errorDescription: String? {
        if case .unavailable = self { return "speech_unavailable" }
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
        guard let value = input as? [String: Any], Set(value.keys).isSubset(of: ["owner", "revision", "text", "source"]),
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

#if canImport(UIKit) && canImport(NativeShell)
import UIKit
import AVFoundation
import NativeShell

/// One page lease and one native player. Network tasks retain the captured Host fence.
@MainActor final class SpeechPlaybackBridge: NSObject, @preconcurrency AVSpeechSynthesizerDelegate, @preconcurrency AVAudioPlayerDelegate {
    private weak var app: NshAppView?
    private let capture: () throws -> ResourceTransport
    private var transport: ResourceTransport?
    private var settings: NativeSpeechSettings?
    private var owner = ""
    private var revision = 0
    private var awakeRevision = 0
    private var preparing: UUID?
    private var fetching: Task<SpeechResourceResponse, Error>?
    private var streaming: Task<Void, Never>?
    private var completion: CheckedContinuation<Void, Error>?
    private var synthesizer: AVSpeechSynthesizer?
    private var player: AVAudioPlayer?
    private var engine: AVAudioEngine?
    private var node: AVAudioPlayerNode?
    private var temporary: URL?
    private var watchdog: Task<Void, Never>?
    private var playbackClock: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []
    init(app: NshAppView, captureVoices: ((RuntimeHostScope) throws -> NativeSpeechVoiceScope)? = nil, capture: @escaping () throws -> ResourceTransport) {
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
            guard let self, let value = input as? [String: Any], Set(value.keys) == ["owner"], let owner = value["owner"] as? String, !owner.isEmpty, owner.utf8.count <= 128 else { throw SpeechFailure.invalid }
            self.invalidate()
            let ticket = UUID(); self.preparing = ticket
            let transport = try self.capture()
            guard let read = transport.speech else { throw SpeechFailure.unavailable }
            let task = Task { try await read("/api/voice/settings", nil) }; self.fetching = task
            let response: SpeechResourceResponse
            do { response = try await task.value }
            catch {
                // A read another owner took over, a retired lease or the background ended is a lost race.
                guard self.preparing == ticket, transport.isCurrent(), UIApplication.shared.applicationState == .active else { throw SpeechFailure.cancelled }
                throw error
            }
            guard self.preparing == ticket, transport.isCurrent(), UIApplication.shared.applicationState == .active else { throw SpeechFailure.cancelled }
            self.fetching = nil; self.preparing = nil
            guard (200..<300).contains(response.status), response.mime.lowercased().hasPrefix("application/json") else { throw SpeechFailure.unavailable }
            let settings = try NativeSpeechSettings(response.data)
            self.owner = owner; self.transport = transport; self.settings = settings
            return settings.publicValue
        }
        app.handle("speech.segment") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            try await self.segment(input); return nil
        }
        app.handle("speech.stop") { [weak self] input async throws -> Any? in
            guard let self, let value = input as? [String: Any], Set(value.keys) == ["owner", "revision"], value["owner"] as? String == self.owner,
                  let revision = value["revision"] as? Int, revision >= self.revision else { return nil }
            self.revision = revision; self.stop(); return nil
        }
        app.handle("speech.release") { [weak self] input async throws -> Any? in
            if let self, (input as? [String: Any])?["owner"] as? String == self.owner { self.invalidate() }; return nil
        }
        app.handle("speech.awake") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            let request = try NativeSpeechAwakeRequest(input, owner: self.owner, revision: self.awakeRevision)
            let response = try request.response(current: self.settings != nil && self.transport?.isCurrent() == true, foreground: UIApplication.shared.applicationState == .active)
            self.awakeRevision = request.revision
            return response
        }
        for name in [UIApplication.willResignActiveNotification, UIApplication.didEnterBackgroundNotification, AVAudioSession.interruptionNotification, AVAudioSession.mediaServicesWereResetNotification, AVAudioSession.routeChangeNotification] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                // A route addition need not stop playback; unplugging headphones must.
                if name == AVAudioSession.routeChangeNotification, (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) != AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue { return }
                Task { @MainActor [weak self] in self?.invalidate() }
            })
        }
    }
    deinit { for observer in observers { NotificationCenter.default.removeObserver(observer) } }
    func invalidate() {
        let previous = owner
        owner = ""; preparing = nil; settings = nil; transport = nil; revision = 0; awakeRevision = 0; stop()
        if !previous.isEmpty { app?.send("speech.invalidated", ["owner": previous]) }
    }
    private func stop() {
        watchdog?.cancel(); watchdog = nil
        playbackClock?.cancel(); playbackClock = nil
        fetching?.cancel(); fetching = nil
        streaming?.cancel(); streaming = nil
        let pending = completion; completion = nil
        synthesizer?.delegate = nil; synthesizer?.stopSpeaking(at: .immediate); synthesizer = nil
        player?.delegate = nil; player?.stop(); player = nil
        node?.stop(); engine?.stop(); node = nil; engine = nil
        if let temporary { try? FileManager.default.removeItem(at: temporary) }; temporary = nil
        pending?.resume(throwing: CancellationError())
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
    private func segment(_ input: Any?) async throws {
        let segment = try NativeSpeechSegment(input, owner: owner, revision: revision, provider: settings?.provider)
        let text = segment.text, next = segment.revision
        guard let settings, let transport else { throw SpeechFailure.invalid }
        try segment.validatePlayback(visible: settings.visible, current: transport.isCurrent(), foreground: UIApplication.shared.applicationState == .active)
        stop(); revision = next
        let capturedOwner = owner
        func current() -> Bool { self.owner == capturedOwner && self.revision == next && transport.isCurrent() && UIApplication.shared.applicationState == .active }
        do {
            if settings.provider == "volcengine", let openStream = transport.streamVolcengine {
                if let stream = try await openStream(text) {
                    guard current() else { throw CancellationError() }
                    try await playStream(stream, owner: capturedOwner, revision: next, current: current)
                    guard current() else { throw CancellationError() }
                    return
                }
                guard current() else { throw CancellationError() }
            }
            var bytes: Data?
            var audio: NativeSpeechAudio?
            var subtitles: [[String: Any]] = []
            if let route = settings.route {
                guard let read = transport.speech else { throw SpeechFailure.unavailable }
                let task = Task {
                    if settings.provider == "volcengine", let response = try await transport.synthesizeVolcengine?(text) { return response }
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
                    if current() { self?.finish(SpeechFailure.audio) }
                }
                do {
                    if let bytes, let audio { try play(bytes, pitch: audio.pitch, volume: audio.volume, current: current) }
                    else {
                        let utterance = AVSpeechUtterance(string: text)
                        if let browserVoice { utterance.voice = browserVoice }
                        let rate = AVSpeechUtteranceDefaultSpeechRate * Float(settings.rate)
                        guard rate >= AVSpeechUtteranceMinimumSpeechRate, rate <= AVSpeechUtteranceMaximumSpeechRate, settings.pitch >= 0.5 else { throw SpeechFailure.unavailable }
                        utterance.rate = rate; utterance.pitchMultiplier = Float(settings.pitch); utterance.volume = Float(settings.volume)
                        let synth = AVSpeechSynthesizer(); synthesizer = synth; synth.delegate = self; synth.speak(utterance)
                    }
                    if bytes != nil {
                        var event: [String: Any] = ["owner": capturedOwner, "revision": next]
                        if !subtitles.isEmpty { event["subtitles"] = subtitles }
                        app?.send("speech.playing", event)
                        if !subtitles.isEmpty { trackPosition(owner: capturedOwner, revision: next, current: current) }
                    }
                } catch { finish(error) }
            }
            guard current() else { throw CancellationError() }
        } catch {
            if current() { stop() }
            if let failure = error as? SpeechFailure, case .unavailable = failure { throw failure }
            throw error is CancellationError ? CancellationError() : SpeechFailure.audio
        }
    }
    /// Streams 24 kHz mono signed PCM16LE directly to AVAudioEngine once 400 ms is buffered,
    /// forwarding subtitles incrementally like WebView's direct-tts + pcm-stream.
    private func playStream(_ stream: SpeechStreamSession, owner: String, revision: Int, current: @escaping () -> Bool) async throws {
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24000, channels: 1, interleaved: false) else { throw SpeechFailure.audio }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio); try session.setActive(true)
        let engine = AVAudioEngine(), node = AVAudioPlayerNode()
        self.engine = engine; self.node = node
        node.volume = Float(stream.volume)
        engine.attach(node)
        let playbackRate = pow(2.0, stream.pitch - 1.0)
        if abs(stream.pitch - 1.0) > 0.0001 {
            let speed = AVAudioUnitVarispeed()
            speed.rate = Float(playbackRate)
            engine.attach(speed)
            engine.connect(node, to: speed, format: format)
            engine.connect(speed, to: engine.mainMixerNode, format: format)
        } else {
            engine.connect(node, to: engine.mainMixerNode, format: format)
        }
        try engine.start()
        let startupBytes = max(2, Int((0.4 * playbackRate * 48000.0).rounded()) & ~1)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            completion = continuation
            watchdog = Task { [weak self] in
                do { try await Task.sleep(nanoseconds: 720_000_000_000) } catch { return }
                if current() { self?.finish(SpeechFailure.audio) }
            }
            var pending = Data()
            var carry: UInt8?
            var started = false
            var ended = false
            var inflight = 0
            var scheduledFrames = 0
            var rawQueue: [Data] = []
            var rawQueueIndex = 0
            var rawQueueBytes = 0
            let maxScheduledFrames = 48000 // ~2 seconds of 24 kHz audio
            var queuedSubtitles: [[String: Any]] = []
            @MainActor func completeIfDone() {
                if ended && inflight == 0 && rawQueueIndex >= rawQueue.count && current() { self.finish(nil) }
            }
            @MainActor func startPlayback() {
                guard !started else { return }
                started = true
                node.play()
                var event: [String: Any] = ["owner": owner, "revision": revision]
                if !queuedSubtitles.isEmpty { event["subtitles"] = queuedSubtitles; queuedSubtitles.removeAll() }
                self.app?.send("speech.playing", event)
                self.trackPosition(owner: owner, revision: revision, current: current)
            }
            @MainActor func schedule(_ data: Data) throws {
                let sampleCount = data.count / 2
                guard sampleCount > 0 else { return }
                guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(sampleCount)),
                      let channel = buffer.floatChannelData?[0] else { throw SpeechFailure.audio }
                buffer.frameLength = AVAudioFrameCount(sampleCount)
                data.withUnsafeBytes { raw in
                    let bytes = raw.bindMemory(to: UInt8.self)
                    for i in 0..<sampleCount {
                        let bits = UInt16(bytes[i * 2]) | (UInt16(bytes[i * 2 + 1]) << 8)
                        channel[i] = Float(Int16(bitPattern: bits)) / 32768.0
                    }
                }
                inflight += 1
                scheduledFrames += sampleCount
                node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                    Task { @MainActor [weak self] in
                        guard self != nil else { return }
                        inflight -= 1
                        scheduledFrames = max(0, scheduledFrames - sampleCount)
                        do {
                            try pump()
                            completeIfDone()
                        } catch {
                            if current() { self?.finish(error) }
                        }
                    }
                }
            }
            @MainActor func pump() throws {
                while rawQueueIndex < rawQueue.count && (scheduledFrames < maxScheduledFrames || inflight == 0) {
                    let nextChunk = rawQueue[rawQueueIndex]
                    rawQueueIndex += 1
                    rawQueueBytes -= nextChunk.count
                    if rawQueueIndex >= 64 && rawQueueIndex * 2 >= rawQueue.count {
                        rawQueue.removeFirst(rawQueueIndex)
                        rawQueueIndex = 0
                    }
                    try schedule(nextChunk)
                }
            }
            @MainActor func enqueue(_ data: Data) throws {
                guard rawQueueBytes + data.count <= 24 * 1024 * 1024 else { throw SpeechFailure.audio }
                rawQueue.append(data)
                rawQueueBytes += data.count
                try pump()
            }
            streaming = Task { [weak self] in
                do {
                    try await stream.run({ chunk in
                        guard current() else { throw CancellationError() }
                        var combined = Data()
                        if let leftover = carry { combined.append(leftover); carry = nil }
                        combined.append(chunk)
                        if combined.count % 2 == 1 {
                            carry = combined.removeLast()
                        }
                        guard !combined.isEmpty else { return }
                        if !started {
                            pending.append(combined)
                            if pending.count >= startupBytes {
                                let initial = pending; pending = Data()
                                try enqueue(initial)
                                startPlayback()
                            }
                        } else {
                            try enqueue(combined)
                        }
                    }, { subtitle in
                        guard current() else { return }
                        if !started { queuedSubtitles.append(subtitle) }
                        else { self?.app?.send("speech.subtitle", ["owner": owner, "revision": revision, "subtitle": subtitle]) }
                    })
                    guard current() else { throw CancellationError() }
                    if carry != nil { throw SpeechFailure.audio }
                    if !pending.isEmpty {
                        let tail = pending; pending = Data()
                        try enqueue(tail)
                    }
                    if !started {
                        guard inflight > 0 else { throw SpeechFailure.audio }
                        startPlayback()
                    }
                    ended = true
                    completeIfDone()
                } catch {
                    if current() { self?.finish(error) }
                }
            }
        }
    }
    private func trackPosition(owner: String, revision: Int, current: @escaping () -> Bool) {
        playbackClock = Task { [weak self] in
            while !Task.isCancelled && current(), let self {
                let position: Double?
                if let player = self.player, player.isPlaying { position = player.currentTime }
                else if let node = self.node, let render = node.lastRenderTime, let time = node.playerTime(forNodeTime: render) {
                    position = time.sampleRate > 0 ? Double(time.sampleTime) / time.sampleRate : nil
                } else { position = nil }
                if let position, position >= 0 { self.app?.send("speech.position", ["owner": owner, "revision": revision, "position": position]) }
                do { try await Task.sleep(nanoseconds: 80_000_000) } catch { return }
            }
        }
    }
    private func play(_ bytes: Data, pitch: Double, volume: Double, current: @escaping () -> Bool) throws {
        if pitch == 1 {
            let audio = try AVAudioPlayer(data: bytes); player = audio; audio.delegate = self; audio.volume = Float(volume)
            guard audio.prepareToPlay(), audio.play() else { throw SpeechFailure.audio }
        } else {
            // Web playbackRate changes pitch and duration together. Varispeed preserves that contract.
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".audio")
            temporary = url
            try bytes.write(to: url, options: [.atomic, .completeFileProtection])
            let file = try AVAudioFile(forReading: url)
            let engine = AVAudioEngine(), node = AVAudioPlayerNode(), speed = AVAudioUnitVarispeed()
            self.engine = engine; self.node = node; speed.rate = Float(pitch); node.volume = Float(volume)
            engine.attach(node); engine.attach(speed); engine.connect(node, to: speed, format: file.processingFormat); engine.connect(speed, to: engine.mainMixerNode, format: file.processingFormat)
            node.scheduleFile(file, at: nil, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                Task { @MainActor [weak self] in if current() { self?.finish(nil) } }
            }
            try engine.start(); node.play()
        }
    }
    private func finish(_ error: Error?) {
        let pending = completion; completion = nil
        stop()
        if let error { pending?.resume(throwing: error) } else { pending?.resume() }
    }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { if self.synthesizer === synthesizer { finish(nil) } }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) { if self.synthesizer === synthesizer { app?.send("speech.playing", ["owner": owner, "revision": revision]) } }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) { if self.synthesizer === synthesizer { finish(CancellationError()) } }
    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) { if self.player === player { finish(flag ? nil : SpeechFailure.audio) } }
    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) { if self.player === player { finish(SpeechFailure.audio) } }
}
#endif
