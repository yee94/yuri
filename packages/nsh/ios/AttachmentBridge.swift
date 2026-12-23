import UIKit
import UniformTypeIdentifiers
import PhotosUI
import Darwin
import CryptoKit
import ImageIO

private struct NativeAttachment: Sendable {
    let data: Data
    let name: String
    let mime: String
}

/// Pickers own file access. Draft attachments expose an opaque local identifier.
@MainActor final class AttachmentBridge: NSObject, UIDocumentPickerDelegate, PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
    private static let batchLimit = 10
    private weak var controller: UIViewController?
    private let runtime: RuntimeBridge
    private var continuation: CheckedContinuation<NativeAttachment?, Error>?
    private var operation: UUID?
    private var presentedPicker: UIViewController?
    private var dismissalStarted = false
    private var dismissalComplete = false
    private var pickerResult: Result<NativeAttachment?, Error>?
    private var backgroundObserver: NSObjectProtocol?
    private var requestID: String?
    private var expectedHost: RuntimeHostScope?
    private var invalidated = false
    private var uploadTask: Task<Any, Error>?
    private var allowsMultiple = false
    private var activeBatchLimit = AttachmentBridge.batchLimit
    private var truncated = false
    private var photoResults: [PHPickerResult] = []
    private var documentURLs: [URL] = []
    private struct ReceiptOwner {
        let host: RuntimeHostScope
        let operation: NativeAttachmentOperation
    }
    private var receipts: [String: ReceiptOwner] = [:]
    private struct LocalAcknowledgementOwner {
        let host: RuntimeHostScope
        let acknowledge: (Any?) throws -> Void
    }
    private var recoveredAcknowledgements: [String: LocalAcknowledgementOwner] = [:]
    private let journal: AttachmentReceiptJournal
    private let stagedFolder: URL
    private var confirmedRetirements: [String] = []
    private var confirmedAdmissions: [(String, RuntimeHostScope, [String: Any])] = []
    init(controller: UIViewController, runtime: RuntimeBridge, journal: AttachmentReceiptJournal, stagedFolder: URL? = nil) {
        self.controller = controller; self.runtime = runtime; self.journal = journal
        self.stagedFolder = stagedFolder ?? FileManager.default.temporaryDirectory.appendingPathComponent("yuri-draft-attachments", isDirectory: true)
    }

    private func stagedURL(_ uri: String, host: RuntimeHostScope) throws -> URL {
        guard uri.hasPrefix("local-attachment:"), let id = UUID(uuidString: String(uri.dropFirst("local-attachment:".count))),
              uri == "local-attachment:" + id.uuidString.lowercased() else { throw AttachmentUploadFailure.invalid }
        let owner = SHA256.hash(data: Data(host.hostID.utf8)).map { String(format: "%02x", $0) }.joined()
        return stagedFolder.appendingPathComponent(owner, isDirectory: true).appendingPathComponent(id.uuidString.lowercased())
    }

    private func stage(_ file: NativeAttachment, host: RuntimeHostScope) async throws -> [String: Any] {
        try runtime.validateAttachmentHost(host)
        let uri = "local-attachment:" + UUID().uuidString.lowercased()
        let url = try stagedURL(uri, host: host)
        do {
            try await Task.detached(priority: .userInitiated) {
                let directory = url.deletingLastPathComponent()
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
#if os(iOS)
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                var backupExcludedDirectory = directory
                try backupExcludedDirectory.setResourceValues(values)
                try file.data.write(to: url, options: [.atomic, .completeFileProtection])
#else
                try file.data.write(to: url, options: .atomic)
#endif
            }.value
            try Task.checkCancellation()
            try runtime.validateAttachmentHost(host)
        } catch {
            try? FileManager.default.removeItem(at: url)
            throw error
        }
        return ["uri": uri, "name": file.name, "mime": file.mime]
    }

    func stagedAttachment(_ input: Any?) throws -> (URL, RuntimeHostScope, [String: Any]) {
        guard let args = input as? [String: Any], let uri = args["uri"] as? String else { throw AttachmentUploadFailure.invalid }
        let expected = try RuntimeHostScope(args["expectedHost"])
        try runtime.validateAttachmentHost(expected)
        return (try stagedURL(uri, host: expected), expected, args)
    }

    func uploadStaged(_ input: Any?, upload: (RuntimeHostScope, Any?, Data, String, String) async throws -> [String: Any]) async throws -> Any {
        let (url, expected, args) = try stagedAttachment(input)
        guard let name = args["name"] as? String, (name as NSString).lastPathComponent == name, !name.contains("\\"),
              let mime = args["mime"] as? String, mime.range(of: #"^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+\z"#, options: .regularExpression) != nil else { throw AttachmentUploadFailure.invalid }
        let file = try await Task.detached(priority: .userInitiated) {
            Self.transcodeHeicIfNeeded(try Self.read(url, name: name, mime: mime))
        }.value
        try Task.checkCancellation()
        return try await upload(expected, args["remoteTarget"], file.data, file.name, file.mime)
    }

    nonisolated private static func transcodeHeicIfNeeded(_ file: NativeAttachment) -> NativeAttachment {
        let lowerMime = file.mime.lowercased()
        let lowerName = file.name.lowercased()
        guard lowerMime == "image/heic" || lowerMime == "image/heif" || lowerName.hasSuffix(".heic") || lowerName.hasSuffix(".heif") else {
            return file
        }
        guard let source = CGImageSourceCreateWithData(file.data as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            return file
        }
        let bytes = NSMutableData()
        guard let writer = CGImageDestinationCreateWithData(bytes as CFMutableData, "public.jpeg" as CFString, 1, nil) else {
            return file
        }
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        var options: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: 0.9]
        if let orientation = properties?[kCGImagePropertyOrientation] {
            options[kCGImagePropertyOrientation] = orientation
        }
        CGImageDestinationAddImage(writer, image, options as CFDictionary)
        guard CGImageDestinationFinalize(writer), bytes.length > 0, bytes.length <= 25 * 1024 * 1024 else {
            return file
        }
        let jpegName: String
        if lowerName.hasSuffix(".heic") || lowerName.hasSuffix(".heif") {
            jpegName = String(file.name.dropLast(5)) + ".jpg"
        } else if (file.name as NSString).pathExtension.isEmpty {
            jpegName = file.name + ".jpg"
        } else {
            jpegName = file.name
        }
        return NativeAttachment(data: bytes as Data, name: jpegName, mime: "image/jpeg")
    }

    func previewStaged(_ input: Any?) async throws -> Any {
        let (url, expected, _) = try stagedAttachment(input)
        let thumbnail = try await Task.detached(priority: .userInitiated) {
            guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                  let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 1024, kCGImageSourceCreateThumbnailWithTransform: true] as CFDictionary) else { throw AttachmentUploadFailure.invalid }
            let bytes = NSMutableData()
            guard let writer = CGImageDestinationCreateWithData(bytes as CFMutableData, "public.jpeg" as CFString, 1, nil) else { throw AttachmentUploadFailure.invalid }
            CGImageDestinationAddImage(writer, image, nil)
            guard CGImageDestinationFinalize(writer) else { throw AttachmentUploadFailure.invalid }
            return "data:image/jpeg;base64," + bytes.base64EncodedString()
        }.value
        try runtime.validateAttachmentHost(expected)
        return thumbnail
    }

    func discardStaged(_ input: Any?) throws {
        let (url, _, _) = try stagedAttachment(input)
        if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    }

    func pendingReceipts(_ input: Any?) throws -> Any {
        guard let args = input as? [String: Any], let assistantID = args["assistantID"] as? String else { throw AttachmentUploadFailure.invalid }
        let expected = try RuntimeHostScope(args["expectedHost"]), context = try AttachmentDraftContext(args)
        try runtime.validateAttachmentHost(expected)
        return try journal.records().filter { $0.connectionID == expected.hostID && $0.assistantID == assistantID && $0.draftID == context.identity }.map { saved in
            var value = saved.publicValue
            if let live = receipts[saved.requestID] {
                // A newly opened JS page cannot inherit an older page's live
                // adopter. It can only retire that exact captured operation.
                value["phase"] = "retiring"; value["cleanupHost"] = live.host.publicValue
            }
            return value
        }
    }

    func pick(_ input: Any?) async throws -> Any? {
        let args = input as? [String: Any] ?? [:]
        guard args["assistantID"] == nil || args["assistantID"] is String else { throw AttachmentUploadFailure.invalid }
        guard let kind = args["kind"] as? String, ["images", "files"].contains(kind) else { throw NativeFailure.message("无效的附件类型") }
        guard let controller, controller.presentedViewController == nil, operation == nil else { throw NativeFailure.message("请先关闭当前选择窗口") }
        let expected = try RuntimeHostScope(args["expectedHost"])
        guard let requestID = args["requestId"] as? String, !requestID.isEmpty, requestID.utf8.count <= 128,
              !requestID.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { throw AttachmentUploadFailure.invalid }
        if args["assistantID"] != nil {
            guard receipts[requestID] == nil, try journal.records().count < 64 else { throw AttachmentUploadFailure.capacity }
        }
        // Reserve the picker before awaiting generation/protocol capture so a
        // second bridge call cannot race presentation or reuse the request ID.
        let ticket = UUID()
        operation = ticket
        self.requestID = requestID
        expectedHost = expected
        invalidated = false
        dismissalStarted = false
        dismissalComplete = false
        pickerResult = nil
        allowsMultiple = (kind == "images" || kind == "files") && args["assistantID"] == nil
        let requestedLimit = (args["maxCount"] as? NSNumber)?.intValue
        activeBatchLimit = requestedLimit.map { max(1, min(Self.batchLimit, $0)) } ?? Self.batchLimit
        truncated = false
        defer {
            if let backgroundObserver { NotificationCenter.default.removeObserver(backgroundObserver) }
            backgroundObserver = nil
            operation = nil
            presentedPicker = nil
            self.requestID = nil
            expectedHost = nil
            uploadTask = nil
            allowsMultiple = false
            activeBatchLimit = Self.batchLimit
            truncated = false
            photoResults = []
            documentURLs = []
        }
        let upload: (Data, String, String) async throws -> [String: Any]
        var unclaimed: [URL] = []
        defer { for url in unclaimed { try? FileManager.default.removeItem(at: url) } }
        if let assistantID = args["assistantID"] as? String {
            let context = try AttachmentDraftContext(args), contactGeneration = try AttachmentUploadPolicy.safeInteger(args["contactGeneration"])
            let captured: NativeAttachmentOperation
            do { captured = try await runtime.contactAttachmentOperation(expectedHost: expected, assistantID: assistantID, expectedGeneration: contactGeneration, requestID: requestID, context: context, journal: journal) }
            catch { throw NativeFailure.message("attachment_capture_not_dispatched:\((error as? AttachmentUploadFailure)?.rawValue ?? "attachment_upload_invalid")") }
            receipts[requestID] = ReceiptOwner(host: expected, operation: captured)
            guard !invalidated, !Task.isCancelled else { try await captured.retire(); receipts.removeValue(forKey: requestID); confirmRetirement(requestID); throw CancellationError() }
            upload = captured.upload
        } else {
            try runtime.validateAttachmentHost(expected)
            upload = { data, name, mime in
                let staged = try await self.stage(NativeAttachment(data: data, name: name, mime: mime), host: expected)
                if let uri = staged["uri"] as? String { unclaimed.append(try self.stagedURL(uri, host: expected)) }
                return staged
            }
        }
        do {
        let attachment = try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { continuation in
                self.continuation = continuation
                if Task.isCancelled { finish(.failure(CancellationError()), ticket: ticket); return }
                let picker: UIViewController
                if kind == "images" {
                    var configuration = PHPickerConfiguration()
                    configuration.filter = .images
                    configuration.selectionLimit = allowsMultiple ? activeBatchLimit : 1
                    if #available(iOS 15, *), allowsMultiple && activeBatchLimit > 1 { configuration.selection = .ordered }
                    configuration.preferredAssetRepresentationMode = .current
                    let photos = PHPickerViewController(configuration: configuration)
                    photos.delegate = self; picker = photos
                } else {
                    let documents = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
                    documents.allowsMultipleSelection = allowsMultiple && activeBatchLimit > 1; documents.delegate = self; picker = documents
                }
                presentedPicker = picker
                backgroundObserver = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
                    Task { @MainActor in self?.cancel(ticket) }
                }
                controller.present(picker, animated: true)
                picker.presentationController?.delegate = self
            }
        }, onCancel: { [weak self] in Task { @MainActor in self?.cancel(ticket) } })
        let photos = photoResults
        let documents = documentURLs
        let wasTruncated = truncated
        guard attachment != nil || !photos.isEmpty || !documents.isEmpty else {
            if let receipt = receipts[requestID] { try await receipt.operation.retire(); receipts.removeValue(forKey: requestID); confirmRetirement(requestID) }
            return nil
        }
        try Task.checkCancellation()
        guard !invalidated else { throw CancellationError() }
        let work = Task<Any, Error> {
            if let attachment {
                let single = try await upload(attachment.data, attachment.name, attachment.mime)
                return wasTruncated ? (["attachments": [single], "truncated": true] as [String: Any]) : single
            }
            var uploaded: [[String: Any]] = []
            var firstFailure: Error?
            if !photos.isEmpty {
                for photo in photos {
                    try Task.checkCancellation()
                    do {
                        let file = try await withCheckedThrowingContinuation { continuation in
                            Self.readPhoto(photo) { continuation.resume(with: $0) }
                        }
                        try Task.checkCancellation()
                        uploaded.append(try await upload(file.data, file.name, file.mime))
                    } catch {
                        try Task.checkCancellation()
                        if firstFailure == nil { firstFailure = error }
                    }
                }
            } else {
                for url in documents {
                    try Task.checkCancellation()
                    do {
                        let file = try await Task.detached(priority: .userInitiated) { try Self.read(url, name: url.lastPathComponent) }.value
                        try Task.checkCancellation()
                        uploaded.append(try await upload(file.data, file.name, file.mime))
                    } catch {
                        try Task.checkCancellation()
                        if firstFailure == nil { firstFailure = error }
                    }
                }
            }
            if let firstFailure {
                guard !uploaded.isEmpty else { throw firstFailure }
                var result: [String: Any] = ["attachments": uploaded, "incomplete": true]
                if wasTruncated { result["truncated"] = true }
                return result
            }
            if wasTruncated {
                return ["attachments": uploaded, "truncated": true] as [String: Any]
            }
            return uploaded
        }
        uploadTask = work
        let result = try await withTaskCancellationHandler(operation: { try await work.value }, onCancel: { work.cancel() })
        guard !Task.isCancelled, !invalidated else { throw AttachmentUploadFailure.unknown }
        unclaimed.removeAll()
        return result
        } catch {
            if let receipt = receipts[requestID], !receipt.operation.dispatched() { throw AttachmentUploadFailure.notDispatched }
            throw error
        }
    }

    /// Exact old page cleanup is allowed after its Host lease has retired. It
    /// cannot capture a fresh Host or dismiss/cancel another selection's work.
    func cancelPick(_ input: Any?) throws {
        guard let args = input as? [String: Any], let requestID = args["requestId"] as? String else { throw AttachmentUploadFailure.invalid }
        let expected = try RuntimeHostScope(args["expectedHost"])
        guard requestID == self.requestID, expected == expectedHost, let ticket = operation else { return }
        cancel(ticket)
    }
    /// The async bridge must await this ACK: picker dismissal alone cannot ACK
    /// a lost upload or an exact tombstone write.
    func retirePick(_ input: Any?) async throws {
        guard let args = input as? [String: Any], let requestID = args["requestId"] as? String else { throw AttachmentUploadFailure.invalid }
        let expected = try RuntimeHostScope(args["expectedHost"])
        try cancelPick(input)
        guard let receipt = receipts[requestID] else {
            // A generation capture may still be in flight; absence is not ACK.
            guard self.requestID != requestID else { throw AttachmentUploadFailure.unknown }
            if let saved = try journal.records().first(where: { $0.requestID == requestID }) {
                guard saved.connectionID == expected.hostID else { throw AttachmentUploadFailure.invalid }
                recoveredAcknowledgements.removeValue(forKey: requestID)
                if saved.phase == "retired" { try journal.remove(requestID: requestID, uploadID: saved.uploadID) }
                else { try await runtime.restoreAttachmentOperation(saved, journal: journal).retire() }
                confirmRetirement(requestID)
            } else if args["assistantID"] != nil && !confirmedRetirements.contains(requestID) { throw AttachmentUploadFailure.unknown }
            return
        }
        guard receipt.host == expected else { throw AttachmentUploadFailure.invalid }
        try await receipt.operation.retire()
        receipts.removeValue(forKey: requestID)
        confirmRetirement(requestID)
    }
    private func confirmRetirement(_ requestID: String) {
        confirmedRetirements.removeAll { $0 == requestID }; confirmedRetirements.append(requestID)
        if confirmedRetirements.count > 64 { confirmedRetirements.removeFirst() }
    }
    func reconcilePick(_ input: Any?) async throws -> Any? {
        guard let args = input as? [String: Any], let requestID = args["requestId"] as? String else { throw AttachmentUploadFailure.invalid }
        let expected = try RuntimeHostScope(args["expectedHost"])
        if let receipt = receipts[requestID] {
            guard receipt.host == expected else { throw AttachmentUploadFailure.invalid }
            return try await receipt.operation.reconcile()
        }
        guard let saved = try journal.records().first(where: { $0.requestID == requestID }) else { throw AttachmentUploadFailure.unknown }
        let recovered = try runtime.restoreAttachmentOperation(saved, expectedHost: expected, journal: journal)
        let descriptor = try await recovered.reconcile()
        if descriptor != nil {
            // Retain only exact local disposal after a successful cold GET. No
            // GET/PUT capability or fresh lease can be obtained from this owner.
            recoveredAcknowledgements[requestID] = LocalAcknowledgementOwner(host: expected, acknowledge: recovered.acknowledge)
        }
        return descriptor
    }
    func acknowledgePick(_ input: Any?) throws {
        guard let args = input as? [String: Any], let requestID = args["requestId"] as? String else { throw AttachmentUploadFailure.invalid }
        let expected = try RuntimeHostScope(args["expectedHost"])
        if let prior = confirmedAdmissions.first(where: { $0.0 == requestID }) {
            guard prior.1 == expected, let descriptor = args["descriptor"] as? [String: Any], NSDictionary(dictionary: prior.2).isEqual(to: descriptor) else { throw AttachmentUploadFailure.invalid }
            return
        }
        if let receipt = receipts[requestID] {
            guard receipt.host == expected else { throw AttachmentUploadFailure.invalid }
            try receipt.operation.acknowledge(args["descriptor"])
            receipts.removeValue(forKey: requestID)
        } else if let recovered = recoveredAcknowledgements[requestID] {
            guard recovered.host == expected else { throw AttachmentUploadFailure.invalid }
            try recovered.acknowledge(args["descriptor"])
            recoveredAcknowledgements.removeValue(forKey: requestID)
        } else { throw AttachmentUploadFailure.unknown }
        guard let descriptor = args["descriptor"] as? [String: Any] else { throw AttachmentUploadFailure.invalid }
        confirmedAdmissions.append((requestID, expected, descriptor))
        if confirmedAdmissions.count > 64 { confirmedAdmissions.removeFirst() }
    }
    private func cancel(_ ticket: UUID) {
        guard operation == ticket else { return }
        invalidated = true
        uploadTask?.cancel()
        finish(.failure(CancellationError()), ticket: ticket)
    }
    private func finish(_ result: Result<NativeAttachment?, Error>, ticket: UUID) {
        guard operation == ticket, let continuation else { return }
        if invalidated { pickerResult = .failure(CancellationError()) }
        else if pickerResult == nil { pickerResult = result }
        if !dismissalComplete { dismissPicker(ticket); return }
        guard let pickerResult else { return }
        self.continuation = nil
        continuation.resume(with: pickerResult)
    }
    private func dismissPicker(_ ticket: UUID) {
        guard operation == ticket, !dismissalStarted else { return }
        guard let picker = presentedPicker else {
            dismissalComplete = true
            if let pickerResult { finish(pickerResult, ticket: ticket) }
            return
        }
        dismissalStarted = true
        picker.dismiss(animated: true) { [weak self, weak picker] in
            guard let self, let picker, self.operation == ticket, self.presentedPicker === picker else { return }
            self.dismissalComplete = true
            if let result = self.pickerResult { self.finish(result, ticket: ticket) }
        }
    }
    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        guard controller === presentedPicker, let ticket = operation else { return }
        finish(.success(nil), ticket: ticket)
    }
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard presentationController.presentedViewController === presentedPicker, let ticket = operation else { return }
        dismissalComplete = true
        finish(.success(nil), ticket: ticket)
    }
    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard controller === presentedPicker, let ticket = operation else { return }
        if allowsMultiple && urls.count > 1 {
            if urls.count > activeBatchLimit {
                truncated = true
                documentURLs = Array(urls.prefix(activeBatchLimit))
            } else {
                documentURLs = urls
            }
            finish(.success(nil), ticket: ticket)
            return
        }
        guard let url = urls.first else { finish(.success(nil), ticket: ticket); return }
        Task {
            do {
                let value = try await Task.detached(priority: .userInitiated) { try Self.read(url, name: url.lastPathComponent) }.value
                finish(.success(value), ticket: ticket)
            } catch { finish(.failure(NativeFailure.message("无法读取附件，请重新选择文件")), ticket: ticket) }
        }
    }
    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        guard picker === presentedPicker, let ticket = operation else { return }
        dismissPicker(ticket)
        if allowsMultiple && results.count > 1 {
            if results.count > activeBatchLimit {
                truncated = true
                photoResults = Array(results.prefix(activeBatchLimit))
            } else {
                photoResults = results
            }
            finish(.success(nil), ticket: ticket)
            return
        }
        guard let photo = results.first else { finish(.success(nil), ticket: ticket); return }
        Self.readPhoto(photo) { [weak self] result in
            Task { @MainActor in self?.finish(result.map(Optional.some), ticket: ticket) }
        }
    }

    private static func readPhoto(_ photo: PHPickerResult, completion: @escaping (Result<NativeAttachment, Error>) -> Void) {
        let provider = photo.itemProvider
        guard let identifier = provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .image) == true }) else { completion(.failure(NativeFailure.message("无法读取所选图片"))); return }
        let type = UTType(identifier)
        var name = provider.suggestedName ?? "image"
        if (name as NSString).pathExtension.isEmpty, let ext = type?.preferredFilenameExtension { name += ".\(ext)" }
        let filename = name
        provider.loadFileRepresentation(forTypeIdentifier: identifier) { url, error in
            // The provider removes this temporary URL when its callback returns.
            let result: Result<NativeAttachment, Error>
            do {
                if let error { throw error }
                guard let url else { throw NativeFailure.message("无法读取所选图片") }
                result = .success(try Self.read(url, name: filename, mime: type?.preferredMIMEType))
            } catch { result = .failure(NativeFailure.message("无法读取所选图片")) }
            completion(result)
        }
    }

    nonisolated private static func read(_ url: URL, name: String, mime: String? = nil) throws -> NativeAttachment {
        guard url.isFileURL else { throw NativeFailure.message("附件必须是本地文件") }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let descriptor = open(url.path, O_RDONLY | O_NOFOLLOW)
        guard descriptor >= 0 else { throw NativeFailure.message("无法读取附件，请重新选择文件") }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? handle.close() }
        var info = stat()
        guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else { throw NativeFailure.message("不支持目录或符号链接，请选择单个文件") }
        let limit = 25 * 1024 * 1024
        guard info.st_size > 0, info.st_size <= limit else { throw NativeFailure.message("附件须为非空文件，且不超过 25 MiB") }
        var data = Data()
        while let chunk = try handle.read(upToCount: min(64 * 1024, limit + 1 - data.count)), !chunk.isEmpty {
            data.append(chunk)
            guard data.count <= limit else { throw NativeFailure.message("附件超过 25 MiB 限制") }
        }
        guard !data.isEmpty else { throw NativeFailure.message("附件为空") }
        let filename = (name as NSString).lastPathComponent
        guard !filename.isEmpty, filename.utf8.count <= 1024, !filename.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { throw NativeFailure.message("无效的附件文件名") }
        let contentType = mime ?? UTType(filenameExtension: (filename as NSString).pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        return NativeAttachment(data: data, name: filename, mime: contentType)
    }
}
