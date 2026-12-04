import Foundation
import AVFoundation
import Speech
import NativeShell

@MainActor
final class SystemSpeechBridge {
    private weak var app: NshAppView?
    private var activeSessionID: Int?
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var interim = true
    private var latestText = ""
    private var stopping = false

    init(app: NshAppView) {
        self.app = app
        app.handle("systemSpeech.available") { [weak self] _ async throws -> Any? in
            guard let self else { return false }
            return await self.checkAvailable()
        }
        app.handle("systemSpeech.start") { [weak self] data, reply in
            guard let self else { reply.reject("unavailable"); return }
            let fields = data as? [String: Any]
            let sessionID = (fields?["sessionID"] as? NSNumber)?.intValue ?? 0
            let interim = fields?["interim"] as? Bool ?? true
            guard sessionID > 0 else { reply.reject("invalid_session"); return }
            do {
                try self.start(sessionID: sessionID, interim: interim)
                reply.resolve(true)
            } catch {
                self.cleanupAudio(deactivate: true)
                reply.reject(error.localizedDescription)
            }
        }
        app.handle("systemSpeech.stop") { [weak self] data, reply in
            let sessionID = ((data as? [String: Any])?["sessionID"] as? NSNumber)?.intValue ?? 0
            self?.stop(sessionID: sessionID)
            reply.resolve(true)
        }
        app.handle("systemSpeech.abort") { [weak self] data, reply in
            let sessionID = ((data as? [String: Any])?["sessionID"] as? NSNumber)?.intValue ?? 0
            self?.abort(sessionID: sessionID)
            reply.resolve(true)
        }
    }

    func invalidate() {
        if let sessionID = activeSessionID {
            abort(sessionID: sessionID)
        } else {
            cleanupAudio(deactivate: true)
        }
    }

    private func checkAvailable() async -> Bool {
        let speechAllowed = await withCheckedContinuation { continuation in
            switch SFSpeechRecognizer.authorizationStatus() {
            case .authorized:
                continuation.resume(returning: true)
            case .denied, .restricted:
                continuation.resume(returning: false)
            case .notDetermined:
                SFSpeechRecognizer.requestAuthorization { status in
                    continuation.resume(returning: status == .authorized)
                }
            @unknown default:
                continuation.resume(returning: false)
            }
        }
        guard speechAllowed else { return false }
        let recordAllowed = await withCheckedContinuation { continuation in
            if #available(iOS 17.0, *) {
                switch AVAudioApplication.shared.recordPermission {
                case .granted:
                    continuation.resume(returning: true)
                case .denied:
                    continuation.resume(returning: false)
                case .undetermined:
                    AVAudioApplication.requestRecordPermission { granted in
                        continuation.resume(returning: granted)
                    }
                @unknown default:
                    continuation.resume(returning: false)
                }
            } else {
                switch AVAudioSession.sharedInstance().recordPermission {
                case .granted:
                    continuation.resume(returning: true)
                case .denied:
                    continuation.resume(returning: false)
                case .undetermined:
                    AVAudioSession.sharedInstance().requestRecordPermission { granted in
                        continuation.resume(returning: granted)
                    }
                @unknown default:
                    continuation.resume(returning: false)
                }
            }
        }
        guard recordAllowed else { return false }
        return SFSpeechRecognizer()?.isAvailable == true
    }

    private func start(sessionID: Int, interim: Bool) throws {
        if let previous = activeSessionID, previous != sessionID {
            abort(sessionID: previous)
        }
        guard let recognizer = SFSpeechRecognizer(), recognizer.isAvailable else {
            throw NativeFailure.message("speech_unavailable")
        }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement, options: .duckOthers)
        try session.setActive(true, options: .notifyOthersOnDeactivation)

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = interim
        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak request] buffer, _ in
            request?.append(buffer)
        }
        engine.prepare()
        try engine.start()

        self.activeSessionID = sessionID
        self.interim = interim
        self.latestText = ""
        self.stopping = false
        self.audioEngine = engine
        self.recognitionRequest = request
        self.recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor [weak self] in
                guard let self, self.activeSessionID == sessionID else { return }
                if let result {
                    let text = result.bestTranscription.formattedString
                    self.latestText = text
                    if self.interim || result.isFinal {
                        self.app?.send("systemSpeech.event", [
                            "sessionID": sessionID,
                            "type": "result",
                            "text": text,
                            "isFinal": result.isFinal,
                        ])
                    }
                    if result.isFinal {
                        self.finish(sessionID: sessionID, error: nil)
                        return
                    }
                }
                if let error {
                    // Ignore cancellation noise after user stop if we already got final/partial text.
                    let nsError = error as NSError
                    if self.stopping && nsError.domain == "kAFAssistantErrorDomain" && (nsError.code == 216 || nsError.code == 209 || nsError.code == 1110) {
                        self.finish(sessionID: sessionID, error: nil)
                    } else {
                        self.finish(sessionID: sessionID, error: error.localizedDescription)
                    }
                }
            }
        }
    }

    private func stop(sessionID: Int) {
        guard activeSessionID == sessionID, !stopping else { return }
        stopping = true
        audioEngine?.stop()
        audioEngine?.inputNode.removeTap(onBus: 0)
        recognitionRequest?.endAudio()
    }

    private func abort(sessionID: Int) {
        guard activeSessionID == sessionID else { return }
        activeSessionID = nil
        stopping = true
        recognitionTask?.cancel()
        cleanupAudio(deactivate: true)
        app?.send("systemSpeech.event", ["sessionID": sessionID, "type": "end"])
    }

    private func finish(sessionID: Int, error: String?) {
        guard activeSessionID == sessionID else { return }
        activeSessionID = nil
        cleanupAudio(deactivate: true)
        var payload: [String: Any] = ["sessionID": sessionID, "type": "end"]
        if let error, !error.isEmpty {
            payload["error"] = error
        }
        app?.send("systemSpeech.event", payload)
    }

    private func cleanupAudio(deactivate: Bool) {
        if let engine = audioEngine {
            if engine.isRunning { engine.stop() }
            engine.inputNode.removeTap(onBus: 0)
        }
        audioEngine = nil
        recognitionRequest = nil
        recognitionTask = nil
        if deactivate {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }
}
