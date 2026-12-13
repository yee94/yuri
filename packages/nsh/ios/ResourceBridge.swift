import Foundation
import CryptoKit
import CoreFoundation

/// Contact preview is an opaque owned resource, never a Host filesystem path.
struct ContactAttachmentResource: Equatable {
    let route: String
    let generationRoute: String
    let assistantID: String
    let attachmentID: String
    let generation: Int?
    let filename: String?
    let name: String
    let size: Int
    let sha256: String
    let mime: String
    init(_ input: Any?) throws {
        guard let source = input as? [String: Any], Set(source.keys) == ["kind", "assistantID", "descriptor"], source["kind"] as? String == "contact",
              let assistant = source["assistantID"] as? String, !assistant.isEmpty, assistant.utf8.count <= 256,
              !assistant.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              let descriptor = source["descriptor"] as? [String: Any], Set(descriptor.keys).isSubset(of: ["type", "attachmentID", "sha256", "size", "mime", "filename", "generation"]),
              descriptor["type"] as? String == "file", let id = descriptor["attachmentID"] as? String,
              id.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", options: .regularExpression) != nil,
              let digest = descriptor["sha256"] as? String, digest.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              let bytes = descriptor["size"] as? NSNumber, CFGetTypeID(bytes) != CFBooleanGetTypeID(), bytes.doubleValue == Double(bytes.intValue), bytes.intValue > 0, bytes.intValue <= 25 * 1024 * 1024,
              let mime = descriptor["mime"] as? String, mime.range(of: "^[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+$", options: .regularExpression) != nil,
              descriptor["filename"] == nil || descriptor["filename"] is String else { throw RuntimeHostScopeFailure.invalid }
        let name = descriptor["filename"] as? String ?? id
        guard !name.isEmpty, name.utf16.count <= 512, name.utf8.count <= 1024, name == name.trimmingCharacters(in: .whitespacesAndNewlines),
              !name.contains("/"), !name.contains("\\"), !name.contains(".."), !name.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { throw RuntimeHostScopeFailure.invalid }
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        guard let encoded = assistant.addingPercentEncoding(withAllowedCharacters: allowed) else { throw RuntimeHostScopeFailure.invalid }
        route = "/api/yuri/assistants/\(encoded)/contact/attachments/\(id)"
        generationRoute = "/api/yuri/assistants/\(encoded)/contact/messages?limit=1"
        assistantID = assistant; attachmentID = id; filename = descriptor["filename"] as? String
        generation = try descriptor["generation"].map(Self.safeGeneration)
        self.name = name; size = bytes.intValue; sha256 = digest; self.mime = mime
    }
    var descriptor: [String: Any] {
        var value: [String: Any] = ["type": "file", "attachmentID": attachmentID, "sha256": sha256, "size": size, "mime": mime]
        if let filename { value["filename"] = filename }
        if let generation { value["generation"] = generation }
        return value
    }
    private static func safeGeneration(_ raw: Any) throws -> Int {
        guard let value = raw as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.isFinite,
              value.doubleValue >= 0, value.doubleValue <= 9007199254740991,
              value.doubleValue.rounded(.towardZero) == value.doubleValue else { throw RuntimeHostScopeFailure.invalid }
        return value.intValue
    }
    typealias Read = @MainActor (String, Int) async throws -> (status: Int, mime: String, data: Data)
    @MainActor func validateGeneration(current: () -> Bool, read: Read) async throws {
        guard let generation else { return } // Legacy descriptors retain their existing raw GET contract.
        try Task.checkCancellation()
        guard current() else { throw RuntimeHostScopeFailure.stale }
        let response = try await read(generationRoute, ResourceMediaPolicy.textLimit)
        try Task.checkCancellation()
        guard current(), response.status == 200, response.data.count <= ResourceMediaPolicy.textLimit,
              let body = try JSONSerialization.jsonObject(with: response.data) as? [String: Any],
              let raw = body["generation"], try Self.safeGeneration(raw) == generation else { throw RuntimeHostScopeFailure.stale }
    }
    @MainActor func readVerified(limit: Int, current: () -> Bool, read: Read) async throws -> (status: Int, mime: String, data: Data) {
        try await validateGeneration(current: current, read: read)
        guard current() else { throw RuntimeHostScopeFailure.stale }
        let response = try await read(route, limit)
        try Task.checkCancellation()
        guard current(), response.data.count <= limit else { throw RuntimeHostScopeFailure.stale }
        try verify(status: response.status, mime: response.mime, data: response.data)
        try await validateGeneration(current: current, read: read)
        return response
    }
    func verify(status: Int, mime: String, data: Data) throws {
        guard status == 200, data.count == size, mime.split(separator: ";", maxSplits: 1).first.map(String.init) == self.mime,
              SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() == sha256 else { throw RuntimeHostScopeFailure.invalid }
    }
}

struct ProjectIconResource {
    static let limit = 5 * 1024 * 1024
    let route: String
    let remote: [String: Any]?

    init(_ input: [String: Any]) throws {
        guard Set(input.keys).subtracting(["remote"]) == ["kind", "projectID", "updatedAt"], input["kind"] as? String == "projectIcon",
              let id = input["projectID"] as? String, !id.isEmpty, id.utf8.count <= 8192,
              id == id.trimmingCharacters(in: .whitespacesAndNewlines), id != ".", id != "..",
              !id.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) || "/\\%".unicodeScalars.contains($0) }),
              let version = input["updatedAt"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(),
              version.doubleValue >= 1, version.doubleValue <= 9007199254740991,
              version.doubleValue.rounded(.towardZero) == version.doubleValue else { throw RuntimeHostScopeFailure.invalid }
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        guard let encoded = id.addingPercentEncoding(withAllowedCharacters: allowed) else { throw RuntimeHostScopeFailure.invalid }
        route = "/api/projects/\(encoded)/icon?v=\(version.int64Value)"
        remote = input["remote"] as? [String: Any]
        if input.keys.contains("remote"), remote == nil { throw RuntimeHostScopeFailure.invalid }
    }

    static func imageSource(status: Int, mime: String, data: Data) throws -> String {
        let type = mime.components(separatedBy: ";")[0].trimmingCharacters(in: .whitespaces).lowercased()
        guard status == 200, !data.isEmpty, data.count <= limit,
              ["image/png", "image/jpeg", "image/svg+xml", "image/webp", "image/x-icon"].contains(type) else {
            throw RuntimeHostScopeFailure.invalid
        }
        return "data:\(type);base64,\(data.base64EncodedString())"
    }
}

/// The same strict parser/admission is used by UIKit startRead and Foundation-only
/// tests. A queued old page cannot ask native to capture the latest Host implicitly.
struct ResourceReadRequest {
    static func isAbsolute(_ path: String) -> Bool {
        path.hasPrefix("/") || path.range(of: #"\A[A-Za-z]:/"#, options: .regularExpression) != nil
    }

    let path: String?
    let requestID: String?
    let expectedHost: RuntimeHostScope
    let contact: ContactAttachmentResource?
    let projectIcon: ProjectIconResource?
    let linkedMedia: LinkedMedia?
    init(_ input: Any?) throws {
        guard let value = input as? [String: Any], Set(value.keys).isSubset(of: ["path", "source", "requestId", "expectedHost"]),
              value["source"] == nil || value["path"] == nil else { throw RuntimeHostScopeFailure.invalid }
        let source = value["source"] as? [String: Any]
        projectIcon = try source.flatMap { $0["kind"] as? String == "projectIcon" ? try ProjectIconResource($0) : nil }
        linkedMedia = try source.flatMap { try LinkedMedia($0) }
        contact = projectIcon == nil && linkedMedia == nil ? try value["source"].map { try ContactAttachmentResource($0) } : nil
        if projectIcon == nil {
            guard let filePath = linkedMedia?.path ?? contact.map({ "/" + $0.name }) ?? value["path"] as? String, Self.isAbsolute(filePath), !filePath.contains("\\"),
                  !filePath.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
                  !filePath.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) else { throw RuntimeHostScopeFailure.invalid }
            path = filePath
        } else { path = nil }
        guard value["requestId"] == nil || value["requestId"] is String else { throw RuntimeHostScopeFailure.invalid }
        let requestID = value["requestId"] as? String
        if let requestID, requestID.isEmpty || requestID.utf8.count > 128 { throw RuntimeHostScopeFailure.invalid }
        self.requestID = requestID
        expectedHost = try RuntimeHostScope(value["expectedHost"])
    }
    @MainActor static func admit<Transport>(_ input: Any?, capture: (RuntimeHostScope) throws -> Transport) throws -> (request: Self, transport: Transport) {
        let request = try Self(input)
        return (request, try capture(request.expectedHost))
    }
}

struct LinkedMedia {
    let path: String
    let mime: String
    let data: String?
    let url: URL?
    let remote: (directory: String, target: [String: Any])?

    init?(_ source: [String: Any]) throws {
        guard let kind = source["kind"] as? String, ["remoteFile", "remoteMedia", "inlineMedia", "publicMedia"].contains(kind) else { return nil }
        guard let name = source["name"] as? String, !name.isEmpty, name.utf8.count <= 480, !name.contains("/"), !name.contains("\\"),
              name != ".", name != "..", !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else { throw RuntimeHostScopeFailure.invalid }
        if kind == "remoteMedia" || kind == "remoteFile" {
            guard Set(source.keys) == ["kind", "name", "path", "directory", "target"],
                  let path = source["path"] as? String, let directory = source["directory"] as? String,
                  ResourceReadRequest.isAbsolute(directory), !directory.contains("\\"), !directory.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
                  !directory.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }),
                  path.hasPrefix(directory.hasSuffix("/") ? directory : directory + "/"), let target = source["target"] as? [String: Any] else { throw RuntimeHostScopeFailure.invalid }
            self.path = path; remote = (directory, target); mime = ""; data = nil; url = nil
            return
        }
        guard let mime = source["mime"] as? String, mime.utf8.count <= 128,
              mime.isEmpty || mime.range(of: #"\A(?:audio|video|image)/[a-z0-9][a-z0-9.+-]*\z"#, options: .regularExpression) != nil else { throw RuntimeHostScopeFailure.invalid }
        self.mime = mime; remote = nil
        if kind == "inlineMedia" {
            guard Set(source.keys) == ["kind", "name", "mime", "data"], !mime.isEmpty,
                  let encoded = source["data"] as? String, !encoded.isEmpty, encoded.utf8.count <= 5_592_408,
                  ["audio", "video", "image", "svg"].contains(ResourceMediaPolicy.kind(path: name, mime: mime)) else { throw RuntimeHostScopeFailure.invalid }
            data = encoded; url = nil; path = "/" + name
        } else {
            guard Set(source.keys) == ["kind", "name", "mime", "url"], let value = source["url"] as? String, value.utf8.count <= 8192,
                  let parts = URLComponents(string: value), let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
                  parts.host?.isEmpty == false, parts.user == nil, parts.password == nil,
                  !(parts.queryItems ?? []).contains(where: { ["token", "oc_client_token", "yuri_url_token"].contains($0.name.lowercased()) }),
                  let url = parts.url,
                  ["audio", "video", "image", "svg"].contains(ResourceMediaPolicy.kind(path: url.path, mime: mime)) else { throw RuntimeHostScopeFailure.invalid }
            self.url = url; data = nil; path = "/" + name
        }
    }
}

/// Admission only; AVFoundation probes decoder support against the local or ranged asset.
enum ResourceMediaPolicy {
    static let binaryLimit = ResourceTransport.binaryLimit
    static let textLimit = 1_000_000
    static let htmlLimit = 8 * 1024 * 1024
    private static let imageTypes: Set<String> = [
        "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp",
        "image/heic", "image/heif", "image/bmp", "image/tiff",
    ]
    static func kind(path: String, mime: String = "", binary: Bool = false, containsNull: Bool = false) -> String {
        let ext = (path as NSString).pathExtension.lowercased()
        let type = mime.components(separatedBy: ";")[0].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if ["m3u", "m3u8", "pls", "mpd"].contains(ext) || ["application/vnd.apple.mpegurl", "application/x-mpegurl", "audio/mpegurl", "audio/x-mpegurl", "application/dash+xml"].contains(type) { return "binary" }
        if ext == "svg" || type == "image/svg+xml" { return "svg" }
        if ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tiff"].contains(ext) || imageTypes.contains(type) { return "image" }
        if ext == "pdf" { return "pdf" }
        if type.hasPrefix("video/") { return "video" }
        if type.hasPrefix("audio/") { return "audio" }
        if ["mp4", "m4v", "webm", "mov", "ogv", "ogg"].contains(ext) { return "video" }
        if ["mp3", "m4a", "aac", "wav", "wave", "aif", "aiff", "caf", "flac", "oga", "opus"].contains(ext) { return "audio" }
        return binary || containsNull ? "binary" : "text"
    }
    static func prefersPhotoLibrarySave(kind: String) -> Bool {
        kind == "image" || kind == "video"
    }
    static func readLimit(filePath: String?, kind: String) -> Int {
        if kind == "text", let filePath, ["html", "htm"].contains((filePath as NSString).pathExtension.lowercased()) { return htmlLimit }
        return kind == "text" || kind == "svg" ? textLimit : binaryLimit
    }
    static func preferredPhotoFilename(name: String, mime: String, isVideo: Bool) -> String {
        let cleaned = name.isEmpty ? (isVideo ? "video" : "image") : name
        if !(cleaned as NSString).pathExtension.isEmpty { return cleaned }
        let type = mime.components(separatedBy: ";")[0].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let ext: String
        if isVideo {
            switch type {
            case "video/quicktime": ext = "mov"
            case "video/x-m4v": ext = "m4v"
            default: ext = "mp4"
            }
        } else {
            switch type {
            case "image/jpeg", "image/jpg": ext = "jpg"
            case "image/gif": ext = "gif"
            case "image/webp": ext = "webp"
            case "image/heic": ext = "heic"
            case "image/heif": ext = "heif"
            case "image/bmp": ext = "bmp"
            case "image/tiff": ext = "tiff"
            default: ext = "png"
            }
        }
        return "\(cleaned).\(ext)"
    }
}

@MainActor struct ResourceMediaSource {
    static let chunkSize = 1024 * 1024
    typealias Response = (status: Int, mime: String, range: String?, etag: String?, data: Data)
    typealias Read = @MainActor (String, Int64, Int64) async throws -> Response
    let path: String
    let size: Int64
    let mime: String
    let etag: String?
    let read: Read

    static func open(path: String, size: Int64, binary: Bool = false, read: @escaping Read) async throws -> Self {
        guard size > 0 else { throw RuntimeHostScopeFailure.invalid }
        let head = try await read(path, 0, 0)
        let source = Self(path: path, size: size, mime: head.mime, etag: head.etag, read: read)
        _ = try source.validate(head, start: 0, end: 0)
        let kind = ResourceMediaPolicy.kind(path: path, mime: head.mime, binary: binary)
        guard binary ? kind == "binary" : ["video", "audio"].contains(kind),
              !head.mime.lowercased().hasPrefix("text/html") else { throw RuntimeHostScopeFailure.invalid }
        return source
    }

    func bytes(at start: Int64) async throws -> Data {
        try Task.checkCancellation()
        guard start >= 0, start < size else { throw RuntimeHostScopeFailure.invalid }
        let end = start + min(Int64(Self.chunkSize), size - start) - 1
        let response = try await read(path, start, end)
        try Task.checkCancellation()
        return try validate(response, start: start, end: end)
    }

    func revalidate() async throws {
        _ = try await validate(read(path, 0, 0), start: 0, end: 0)
    }

    private func validate(_ response: Response, start: Int64, end: Int64) throws -> Data {
        guard response.status == 206, response.range == "bytes \(start)-\(end)/\(size)",
              response.data.count == end - start + 1, response.mime == mime, response.etag == etag else {
            throw RuntimeHostScopeFailure.invalid
        }
        return response.data
    }
}

#if canImport(UIKit)
import UIKit
import QuickLook
import ImageIO
import AVKit
import AVFoundation
import Photos
import UniformTypeIdentifiers
import NativeShell

/// RuntimeBridge supplies a captured, generation-fenced transport. It must reject redirects,
/// inject Authorization itself, use its existing direct/Relay owner, and enforce limit while
/// receiving (including unknown Content-Length). Never return a fully buffered unbounded body.
@MainActor final class ResourceBridge: NSObject, QLPreviewControllerDataSource, @preconcurrency QLPreviewControllerDelegate, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private struct Lease { let url: URL; let current: () -> Bool; let expectedHost: RuntimeHostScope; let kind: String; let preview: String; let asset: AVURLAsset?; let sourcePath: String?; let mime: String; let contact: ContactAttachmentResource?; let transport: ResourceTransport?; var media: ResourceMediaSource? = nil; var publicURL: URL? = nil; var remoteMedia = false; var presentationRevision = 0 }
    private final class Presenter {
        weak var controller: UIViewController?
        let registration: UUID, expectedHost: RuntimeHostScope
        init(_ controller: UIViewController, _ registration: UUID, _ expectedHost: RuntimeHostScope) {
            self.controller = controller; self.registration = registration; self.expectedHost = expectedHost
        }
    }
    private var presenters: [String: Presenter] = [:]
    private var presentedOwner: String?
    private var presentationClosing = false
    private var presentationWaiters: [CheckedContinuation<Void, Never>] = []
    private weak var controller: UIViewController?
    private let capture: (RuntimeHostScope) throws -> ResourceTransport
    private let captureMedia: ((RuntimeHostScope) throws -> ResourceMediaSource.Read)?
    private let captureRemoteMedia: ((RuntimeHostScope, [String: Any], String) async throws -> (ResourceTransport, ResourceMediaSource.Read))?
    var readRemoteIcon: ((RuntimeHostScope, [String: Any], String) async throws -> String)?
    private var leases: [String: Lease] = [:]
    private var presented: String?
    private var completion: CheckedContinuation<Any?, Error>?
    private var reads: [UUID: Task<Any, Error>] = [:]
    private var requests: [String: UUID] = [:]
    private var generation = 0
    private var presentationID: UUID?
    private weak var app: NshAppView?
    private weak var sheet: UIViewController?
    private weak var embeddedSheet: UIViewController?
    private weak var mediaViewController: ResourceMediaViewController?
    private var mediaSaveButton: UIBarButtonItem?
    private var mediaShareButton: UIBarButtonItem?
    private var mediaActionTask: Task<Void, Never>?
    private var mediaFeedbackTask: Task<Void, Never>?
    private var photoLibrarySaveTask: Task<Void, Never>?
    private var photoLibrarySaveActive = false
    private var player: AVPlayer?
    private var mediaLoader: ResourceMediaLoader?
    private var exports: [String: Task<Void, Error>] = [:]
    private var playerStatus: NSKeyValueObservation?
    private var playbackFailureObserver: NSObjectProtocol?
    private var pendingRelease = Set<String>()
    private var leaseObservers: [String: [UUID: () -> Void]] = [:]
    var makeSVGPreview: ((String, RuntimeHostScope) throws -> UIViewController)?
    var onClearCache: (() async -> Void)?
    private let folder: URL
    private let imageCache: ResourceImageCache
    init(controller: UIViewController, capture: @escaping (RuntimeHostScope) throws -> ResourceTransport,
         captureMedia: ((RuntimeHostScope) throws -> ResourceMediaSource.Read)? = nil,
         captureRemoteMedia: ((RuntimeHostScope, [String: Any], String) async throws -> (ResourceTransport, ResourceMediaSource.Read))? = nil,
         imageCache: ResourceImageCache = ResourceImageCache(directory: ResourceImageCache.defaultDirectory())) throws {
        self.controller = controller; self.capture = capture; self.captureMedia = captureMedia
        self.captureRemoteMedia = captureRemoteMedia
        self.imageCache = imageCache
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("resources-" + UUID().uuidString, isDirectory: true)
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(willResignActive), name: UIApplication.willResignActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(suspend), name: UIApplication.didEnterBackgroundNotification, object: nil)
    }
    deinit {
        NotificationCenter.default.removeObserver(self)
        if let playbackFailureObserver { NotificationCenter.default.removeObserver(playbackFailureObserver) }
        try? FileManager.default.removeItem(at: folder)
    }
    func install(on app: NshAppView) {
        self.app = app
        app.handle("resources.read") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }; return try await self.startRead(input)
        }
        app.handle("resources.present") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }; return try await self.present(input)
        }
        app.handle("resources.release") { [weak self] input async throws -> Any? in
            if let key = (input as? [String: Any])?["lease"] as? String { self?.release(key) }; return true
        }
        app.handle("resources.cancel") { [weak self] input async throws -> Any? in
            if let id = (input as? [String: Any])?["requestId"] as? String, let ticket = self?.requests[id] { self?.reads[ticket]?.cancel() }; return true
        }
        app.handle("resources.close") { [weak self] input async throws -> Any? in
            if let key = (input as? [String: Any])?["lease"] as? String, let self {
                self.close(key)
                if self.presented == key { await withCheckedContinuation { self.presentationWaiters.append($0) } }
            }; return true
        }
        app.handle("resources.clearCache") { [weak self] _ async throws -> Any? in
            guard let self else { throw CancellationError() }
            try await self.clearImageCache()
            await self.onClearCache?()
            return true
        }
    }
    func retireAuthorization(connectionID: String, authorizationID: String) async throws {
        let cache = imageCache
        try await Task.detached(priority: .utility) {
            try cache.retireAuthorization(connectionID: connectionID, authorizationID: authorizationID)
        }.value
    }
    func clearImageCache() async throws {
        let cache = imageCache
        try await Task.detached(priority: .utility) {
            try cache.clearAll()
        }.value
    }
    /// Call synchronously whenever RuntimeBridge changes/stops its selected Host, and on teardown.
    func invalidate() {
        suspend()
        presenters.removeAll()
        for key in Array(leases.keys) { release(key) }
    }
    /// System photo-library permission prompts briefly resign active without entering background.
    @objc private func willResignActive() {
        if photoLibrarySaveActive { return }
        suspend()
    }
    /// Background stops playback and pending reads, but a valid foreground lease can reopen.
    @objc private func suspend() {
        generation += 1
        for task in reads.values { task.cancel() }
        for task in exports.values { task.cancel() }
        for key in Array(leaseObservers.keys) { retireLeaseObservers(key) }
        closePresentation(.failure(CancellationError()))
    }
    /// Only opaque leases reach the image views. Contact descriptors are never paths.
    /// The resolver returns an already verified private file plus a lease fence and
    /// retirement observer; it has no Host read capability of its own.
    private func imageAsset(_ key: String, kind: String, expectedHost: RuntimeHostScope) throws -> (url: URL, current: () -> Bool, observe: (@escaping () -> Void) -> (() -> Void)) {
        guard let lease = leases[key], lease.kind == kind, lease.expectedHost == expectedHost, lease.current() else { throw RuntimeHostScopeFailure.invalid }
        let url = lease.url
        let current = { [weak self] in self?.leases[key]?.url == url && lease.current() }
        return (url, current, { [weak self] retire in
            guard let self, current() else { retire(); return {} }
            let ticket = UUID(); self.leaseObservers[key, default: [:]][ticket] = retire
            return { [weak self] in self?.leaseObservers[key]?.removeValue(forKey: ticket) }
        })
    }
    func svgAsset(_ key: String, expectedHost: RuntimeHostScope) throws -> (url: URL, current: () -> Bool, observe: (@escaping () -> Void) -> (() -> Void)) {
        try imageAsset(key, kind: "svg", expectedHost: expectedHost)
    }
    /// Raster originals never cross QuickJS: the view decodes the private lease in place.
    func rasterAsset(_ key: String, expectedHost: RuntimeHostScope) throws -> (url: URL, current: () -> Bool, observe: (@escaping () -> Void) -> (() -> Void)) {
        try imageAsset(key, kind: "image", expectedHost: expectedHost)
    }
    private func retireLeaseObservers(_ key: String) {
        let observers = leaseObservers.removeValue(forKey: key) ?? [:]
        for retire in observers.values { retire() }
    }
    /// Copy the original bounded read once. Watcher lease adoption/release must not
    /// reload or revoke an already prepared HTML document; transport still owns Host validity.
    func htmlInitial(_ key: String, path: String, expectedHost: RuntimeHostScope) throws -> (mime: String, data: Data) {
        guard let lease = leases[key], lease.kind == "text", lease.sourcePath == path,
              lease.expectedHost == expectedHost, lease.current(), ["html", "htm"].contains(lease.url.pathExtension.lowercased()) else { throw RuntimeHostScopeFailure.invalid }
        let file = try FileHandle(forReadingFrom: lease.url); defer { try? file.close() }
        let data = try file.read(upToCount: ResourceMediaPolicy.htmlLimit + 1) ?? Data()
        guard data.count <= ResourceMediaPolicy.htmlLimit else { throw RuntimeHostScopeFailure.invalid }
        return (lease.mime, data)
    }
    func registerPresenter(_ owner: String, registration: UUID, expectedHost: RuntimeHostScope, controller: UIViewController) throws {
        guard try capture(expectedHost).isCurrent(), controller.presentingViewController != nil,
              presenters[owner] == nil || presenters[owner]?.registration == registration else { throw RuntimeHostScopeFailure.invalid }
        presenters[owner] = Presenter(controller, registration, expectedHost)
    }
    func unregisterPresenter(_ owner: String, registration: UUID) {
        guard presenters[owner]?.registration == registration else { return }
        if presentedOwner == owner { closePresentation(.failure(CancellationError())) }
        presenters.removeValue(forKey: owner)
    }
    func ownsPresentation(_ owner: String?) -> Bool { completion != nil && presentedOwner == owner }
    /// Native-only fixture entry; the installed handler uses this same admission.
    func startRead(_ input: Any?) async throws -> Any {
        // Parse and synchronously admit BEFORE any HTTP/stat, task or file side effect.
        let admitted = try ResourceReadRequest.admit(input, capture: capture)
        guard admitted.transport.isCurrent() else { throw CancellationError() }
        guard reads.count < 2 else { throw failure("正在读取其他文件，请稍后重试") }
        let request = admitted.request.requestID
        if let request, requests[request] != nil { throw failure("无效或重复的文件请求") }
        let ticket = UUID(), scope = generation, transport = admitted.transport
        let task = Task { try await self.read(admitted.request, generation: scope, transport: transport) }
        reads[ticket] = task
        if let request { requests[request] = ticket }
        defer { reads.removeValue(forKey: ticket); if let request { requests.removeValue(forKey: request) } }
        let result = try await withTaskCancellationHandler(operation: { try await task.value }, onCancel: { task.cancel() })
        guard !Task.isCancelled, scope == generation, transport.isCurrent() else {
            if let lease = (result as? [String: Any])?["lease"] as? String { release(lease) }
            throw CancellationError()
        }
        return result
    }
    func close(_ key: String) {
        leases[key]?.presentationRevision += 1
        exports[key]?.cancel()
        retireLeaseObservers(key)
        if key == presented { closePresentation(.failure(CancellationError())) }
    }
    func release(_ key: String) {
        leases[key]?.presentationRevision += 1
        exports[key]?.cancel()
        retireLeaseObservers(key)
        if key == presented { pendingRelease.insert(key); return }
        guard let lease = leases.removeValue(forKey: key) else { return }
        lease.asset?.cancelLoading()
        try? FileManager.default.removeItem(at: lease.url.deletingLastPathComponent())
    }
    private func read(_ request: ResourceReadRequest, generation scope: Int, transport local: ResourceTransport) async throws -> Any {
        try Task.checkCancellation()
        guard scope == generation, local.isCurrent() else { throw CancellationError() }
        var transport = local
        var remoteRead: ResourceMediaSource.Read?
        if let remote = request.linkedMedia?.remote {
            guard let captureRemoteMedia else { throw RuntimeHostScopeFailure.invalid }
            (transport, remoteRead) = try await captureRemoteMedia(request.expectedHost, remote.target, remote.directory)
            try Task.checkCancellation()
        }
        if let icon = request.projectIcon {
            let iconPartition: (String, String)? = {
                guard let cid = local.connectionID, let aid = local.authorizationID else { return nil }
                return (cid, aid)
            }()
            let iconKey: String? = iconPartition.map { _ in
                let remoteTag = icon.remote.flatMap { try? JSONSerialization.data(withJSONObject: $0, options: [.sortedKeys]) }.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                return ResourceImageCache.entryKey(["projectIcon", icon.route, remoteTag])
            }
            if let (cid, aid) = iconPartition, let iconKey {
                let cache = imageCache
                if let cached = await Task.detached(priority: .userInitiated, operation: { cache.lookupProjectIcon(connectionID: cid, authorizationID: aid, key: iconKey) }).value,
                   let image = try? ProjectIconResource.imageSource(status: 200, mime: cached.mime, data: cached.data) {
                    try Task.checkCancellation()
                    guard scope == generation, local.isCurrent() else { throw CancellationError() }
                    return image
                }
            }
            let cacheEpoch = imageCache.currentEpoch()
            if let remote = icon.remote {
                guard let readRemoteIcon else { throw RuntimeHostScopeFailure.invalid }
                let image = try await readRemoteIcon(request.expectedHost, remote, icon.route)
                try Task.checkCancellation()
                guard scope == generation, transport.isCurrent() else { throw CancellationError() }
                if let (cid, aid) = iconPartition, let iconKey,
                   let comma = image.firstIndex(of: ","),
                   let semicolon = image.firstIndex(of: ";"),
                   image.hasPrefix("data:"),
                   let bytes = Data(base64Encoded: String(image[image.index(after: comma)...])) {
                    let mime = String(image[image.index(image.startIndex, offsetBy: 5)..<semicolon])
                    let cache = imageCache
                    Task.detached(priority: .utility) { cache.storeProjectIcon(connectionID: cid, authorizationID: aid, key: iconKey, mime: mime, data: bytes, maxBytes: ProjectIconResource.limit, expectedEpoch: cacheEpoch) }
                }
                return image
            }
            let reply = try await transport.read(icon.route, ProjectIconResource.limit)
            try Task.checkCancellation()
            guard scope == generation, transport.isCurrent() else { throw CancellationError() }
            let image = try ProjectIconResource.imageSource(status: reply.status, mime: reply.mime, data: reply.data)
            if let (cid, aid) = iconPartition, let iconKey {
                let cache = imageCache
                let mime = reply.mime, data = reply.data
                Task.detached(priority: .utility) { cache.storeProjectIcon(connectionID: cid, authorizationID: aid, key: iconKey, mime: mime, data: data, maxBytes: ProjectIconResource.limit, expectedEpoch: cacheEpoch) }
            }
            return image
        }
        guard let path = request.path else { throw RuntimeHostScopeFailure.invalid }
        guard leases.count < 32 else { throw failure("打开文件过多，请关闭部分预览后重试") }
        let ext = (path as NSString).pathExtension.lowercased()
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        if let media = request.linkedMedia, let publicURL = media.url {
            let key = UUID().uuidString, kind = ResourceMediaPolicy.kind(path: publicURL.path, mime: media.mime)
            let url = folder.appendingPathComponent(key, isDirectory: true).appendingPathComponent((path as NSString).lastPathComponent)
            let preview = (kind == "audio" || kind == "video") ? "avkit" : "quicklook"
            leases[key] = Lease(url: url, current: transport.isCurrent, expectedHost: request.expectedHost, kind: kind, preview: preview,
                asset: nil, sourcePath: nil, mime: media.mime, contact: nil, transport: nil, publicURL: publicURL)
            return ["kind": kind, "lease": key, "preview": preview, "size": 0]
        }
        let cachePartition: (String, String)? = {
            guard let cid = transport.connectionID, let aid = transport.authorizationID else { return nil }
            return (cid, aid)
        }()
        let isImmutablePromptAttachment: Bool = {
            guard request.contact == nil, request.linkedMedia == nil else { return false }
            let components = path.split(separator: "/")
            return components.contains(where: { $0.hasPrefix("yuri-prompt-") })
                || (components.contains("prompt-attachments") && components.count >= 3)
        }()
        let remoteCacheTag: String = {
            guard let remote = request.linkedMedia?.remote else { return "" }
            let target = (try? JSONSerialization.data(withJSONObject: remote.target, options: [.sortedKeys])).flatMap { String(data: $0, encoding: .utf8) } ?? ""
            return "\(remote.directory)\0\(target)"
        }()
        let cacheKey: String? = {
            guard cachePartition != nil else { return nil }
            if let contact = request.contact {
                return ResourceImageCache.entryKey(["contact", contact.assistantID, contact.attachmentID, contact.sha256, String(contact.size), contact.mime, contact.name])
            }
            if request.linkedMedia?.data != nil { return nil }
            if remoteCacheTag.isEmpty {
                return ResourceImageCache.entryKey(["file", path])
            }
            return ResourceImageCache.entryKey(["remoteFile", remoteCacheTag, path])
        }()
        func adoptCachedImage(_ cached: ResourceImageCache.CachedImage) async throws -> [String: Any] {
            let key = UUID().uuidString
            let directory = folder.appendingPathComponent(key, isDirectory: true)
            let url = directory.appendingPathComponent((path as NSString).lastPathComponent)
            let cache = imageCache
            try await Task.detached(priority: .userInitiated) {
                try cache.materialize(cachedOriginal: cached.originalURL, to: url)
            }.value
            try Task.checkCancellation()
            guard scope == generation, transport.isCurrent() else {
                try? FileManager.default.removeItem(at: directory)
                throw CancellationError()
            }
            guard leases.count < 32 else {
                try? FileManager.default.removeItem(at: directory)
                throw failure("打开文件过多，请关闭部分预览后重试")
            }
            var result: [String: Any] = ["kind": cached.kind, "lease": key, "size": cached.size, "preview": cached.preview]
            if request.contact == nil, let size = cached.statSize, let mtime = cached.statMtimeMs, let binary = cached.statIsBinary {
                result["stat"] = ["size": size, "mtimeMs": mtime, "isBinary": binary]
            }
            if let thumbnail = cached.thumbnail { result["thumbnail"] = thumbnail }
            if let width = cached.width, let height = cached.height, width > 0, height > 0 {
                result["width"] = width
                result["height"] = height
            }
            leases[key] = Lease(url: url, current: transport.isCurrent, expectedHost: request.expectedHost, kind: cached.kind, preview: cached.preview, asset: nil,
                sourcePath: request.contact == nil ? path : nil, mime: cached.mime, contact: request.contact,
                transport: request.contact == nil ? nil : transport)
            return result
        }
        if isImmutablePromptAttachment, let (cid, aid) = cachePartition, let cacheKey,
           ["image", "svg"].contains(ResourceMediaPolicy.kind(path: path)) {
            let cache = imageCache
            if let cached = await Task.detached(priority: .userInitiated, operation: { cache.lookupResource(connectionID: cid, authorizationID: aid, key: cacheKey) }).value {
                try Task.checkCancellation()
                guard scope == generation, transport.isCurrent() else { throw CancellationError() }
                if let adopted = try? await adoptCachedImage(cached) { return adopted }
            }
        }
        let metadata: [String: Any]
        if let contact = request.contact {
            metadata = ["isFile": true, "size": contact.size, "isBinary": !contact.mime.hasPrefix("text/") && contact.mime != "application/json"]
        } else if let linked = request.linkedMedia, linked.data != nil {
            metadata = ["isFile": true, "isBinary": true, "mimeType": linked.mime]
        } else {
            let stat = try await transport.read("/api/fs/stat?path=" + path.addingPercentEncoding(withAllowedCharacters: allowed)!, 64 * 1024)
            try Task.checkCancellation()
            guard scope == generation, transport.isCurrent() else { throw CancellationError() }
            guard (200..<300).contains(stat.status), stat.data.count <= 64 * 1024,
                  let fields = try JSONSerialization.jsonObject(with: stat.data) as? [String: Any], fields["isFile"] as? Bool == true else { throw failure("无法读取文件属性，请检查文件权限与 Host 连接后重试") }
            metadata = fields
        }
        let initialKind = ResourceMediaPolicy.kind(path: path, mime: request.contact?.mime ?? metadata["mimeType"] as? String ?? "", binary: metadata["isBinary"] as? Bool == true)
        if ["image", "svg"].contains(initialKind), let (cid, aid) = cachePartition, let cacheKey {
            if let contact = request.contact {
                let cache = imageCache
                if let cached = await Task.detached(priority: .userInitiated, operation: { cache.lookupResource(connectionID: cid, authorizationID: aid, key: cacheKey) }).value {
                    try await contact.validateGeneration(current: transport.isCurrent, read: transport.read)
                    try Task.checkCancellation()
                    guard scope == generation, transport.isCurrent() else { throw CancellationError() }
                    if let adopted = try? await adoptCachedImage(cached) { return adopted }
                }
            } else if !isImmutablePromptAttachment,
                      let statSize = (metadata["size"] as? NSNumber)?.int64Value,
                      let statMtime = (metadata["mtimeMs"] as? NSNumber)?.doubleValue {
                let cache = imageCache
                if let cached = await Task.detached(priority: .userInitiated, operation: { cache.lookupResource(connectionID: cid, authorizationID: aid, key: cacheKey, expectedSize: statSize, expectedMtimeMs: statMtime) }).value {
                    try Task.checkCancellation()
                    guard scope == generation, transport.isCurrent() else { throw CancellationError() }
                    if let adopted = try? await adoptCachedImage(cached) { return adopted }
                }
            }
        }
        let binaryDownload = initialKind == "binary" && (metadata["size"] as? Int64 ?? 0) > 0 && (remoteRead != nil || captureMedia != nil)
        if request.contact == nil, binaryDownload || (["video", "audio"].contains(initialKind) && (remoteRead != nil || (metadata["size"] as? Int64 ?? 0) > ResourceMediaPolicy.binaryLimit)) {
            guard let size = metadata["size"] as? Int64, let rangeRead = try remoteRead ?? captureMedia?(request.expectedHost) else { throw RuntimeHostScopeFailure.invalid }
            let source = try await ResourceMediaSource.open(path: path, size: size, binary: binaryDownload, read: rangeRead)
            var playable = false
            if !binaryDownload {
                let loader = ResourceMediaLoader(source)
                let asset = loader.asset()
                defer { loader.cancel(); asset.cancelLoading() }
                playable = (try? await withTaskCancellationHandler(operation: { try await asset.load(.isPlayable) }, onCancel: { asset.cancelLoading() })) == true
                if let error = loader.failure { throw error }
            }
            try Task.checkCancellation()
            guard scope == generation, transport.isCurrent() else { throw CancellationError() }
            guard leases.count < 32 else { throw failure("打开文件过多，请关闭部分预览后重试") }
            let key = UUID().uuidString
            let url = folder.appendingPathComponent(key, isDirectory: true).appendingPathComponent((path as NSString).lastPathComponent)
            let kind = ResourceMediaPolicy.kind(path: path, mime: source.mime, binary: binaryDownload)
            let preview = playable ? "avkit" : "unsupported"
            leases[key] = Lease(url: url, current: transport.isCurrent, expectedHost: request.expectedHost, kind: kind, preview: preview,
                                asset: nil, sourcePath: path, mime: source.mime, contact: nil, transport: nil, media: source, remoteMedia: remoteRead != nil)
            var result: [String: Any] = ["kind": kind, "lease": key, "size": size, "preview": preview]
            if let mtime = metadata["mtimeMs"] as? NSNumber, let binary = metadata["isBinary"] as? Bool {
                result["stat"] = ["size": size, "mtimeMs": mtime, "isBinary": binary]
            }
            return result
        }
        let limit = ResourceMediaPolicy.readLimit(filePath: request.path, kind: initialKind)
        if let size = metadata["size"] as? Int, size > limit { throw failure("文件超过原生预览限制：文本 1 MB，HTML 8 MiB，其他文件 25 MiB；未下载文件") }
        let route = request.contact?.route ?? ("/api/fs/raw?path=" + path.addingPercentEncoding(withAllowedCharacters: allowed)!)
        let response: (status: Int, mime: String, data: Data)
        if let contact = request.contact { response = try await contact.readVerified(limit: limit, current: transport.isCurrent, read: transport.read) }
        else if let media = request.linkedMedia, let encoded = media.data {
            guard let data = Data(base64Encoded: encoded), !data.isEmpty, data.count <= 4 * 1024 * 1024 else { throw RuntimeHostScopeFailure.invalid }
            response = (200, media.mime, data)
        }
        else { response = try await transport.read(route, limit) }
        try Task.checkCancellation()
        guard scope == generation, transport.isCurrent() else { throw CancellationError() }
        guard response.status == 200 else { throw failure("文件读取失败 (HTTP \(response.status))；原有预览保留，可重试") }
        guard response.data.count <= limit else { throw failure("文件超过原生预览限制：文本 1 MB，HTML 8 MiB，其他文件 25 MiB；未保存不完整文件") }
        guard !response.mime.lowercased().hasPrefix("text/html") || ["html", "htm"].contains(ext) else { throw failure("Host 返回了 HTML 而非所需文件") }
        let kind = ResourceMediaPolicy.kind(path: path, mime: response.mime, binary: metadata["isBinary"] as? Bool == true, containsNull: response.data.contains(0))
        let key = UUID().uuidString
        let directory = folder.appendingPathComponent(key, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent((path as NSString).lastPathComponent)
        do {
            try response.data.write(to: url, options: [.atomic, .completeFileProtection])
            var result: [String: Any] = ["kind": kind, "lease": key, "size": response.data.count]
            if request.contact == nil, let size = metadata["size"] as? NSNumber, let mtime = metadata["mtimeMs"] as? NSNumber, let binary = metadata["isBinary"] as? Bool {
                result["stat"] = ["size": size, "mtimeMs": mtime, "isBinary": binary]
            }
            var preview = "unsupported"
            var asset: AVURLAsset?
            if ["image", "pdf"].contains(kind), QLPreviewController.canPreview(url as NSURL) { preview = "quicklook" }
            if kind == "svg" { preview = "svg-image" }
            if ["video", "audio"].contains(kind) {
                // Even a local MOV can reference remote/local media. Do not follow any reference.
                let candidate = AVURLAsset(url: url, options: [AVURLAssetReferenceRestrictionsKey: NSNumber(value: AVAssetReferenceRestrictions.forbidAll.rawValue)])
                do {
                    let playable = try await withTaskCancellationHandler(operation: { try await candidate.load(.isPlayable) }, onCancel: { candidate.cancelLoading() })
                    if playable { asset = candidate; preview = "avkit" }
                } catch {
                    try Task.checkCancellation()
                }
                if preview == "unsupported" { result["previewError"] = "此媒体编码或容器无法由系统原生播放；可保存或分享原文件" }
            }
            result["preview"] = preview
            if kind == "text", response.data.count <= ResourceMediaPolicy.textLimit {
                guard let text = String(data: response.data, encoding: .utf8) else { throw failure("文件不是有效的 UTF-8 文本，可按二进制文件导出") }
                result["text"] = text
            }
            var thumbnailJPEG: Data? = nil
            var decodedWidth: Int? = nil
            var decodedHeight: Int? = nil
            if kind == "image" {
                let data = response.data
                let decoded = try await Task.detached(priority: .userInitiated) {
                    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { throw NSError(domain: "Resources", code: 1, userInfo: [NSLocalizedDescriptionKey: "图片无法解码"]) }
                    let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
                    let pixelWidth = (properties?[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
                    let pixelHeight = (properties?[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
                    let orientation = (properties?[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1
                    let display = (5...8).contains(orientation) ? (width: pixelHeight, height: pixelWidth) : (width: pixelWidth, height: pixelHeight)
                    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 1024, kCGImageSourceCreateThumbnailWithTransform: true] as CFDictionary) else { throw NSError(domain: "Resources", code: 1, userInfo: [NSLocalizedDescriptionKey: "图片无法解码"]) }
                    return (UIImage(cgImage: image).jpegData(compressionQuality: 0.85), display)
                }.value
                guard scope == generation, transport.isCurrent() else { throw CancellationError() }
                guard let thumbnail = decoded.0 else { throw failure("无法生成缩略图") }
                thumbnailJPEG = thumbnail
                // Only a bounded, downsampled thumbnail crosses JS; original bytes stay native.
                result["thumbnail"] = "data:image/jpeg;base64," + thumbnail.base64EncodedString()
                // Optional intrinsic display size so a fullscreen owner can fit before decode.
                if decoded.1.width > 0, decoded.1.height > 0 {
                    decodedWidth = decoded.1.width
                    decodedHeight = decoded.1.height
                    result["width"] = decoded.1.width
                    result["height"] = decoded.1.height
                }
            }
            try Task.checkCancellation()
            if let contact = request.contact { try await contact.validateGeneration(current: transport.isCurrent, read: transport.read) }
            guard scope == generation, transport.isCurrent() else { throw CancellationError() }
            guard leases.count < 32 else { throw failure("打开文件过多，请关闭部分预览后重试") }
            leases[key] = Lease(url: url, current: transport.isCurrent, expectedHost: request.expectedHost, kind: kind, preview: preview, asset: asset,
                sourcePath: request.contact == nil ? path : nil, mime: response.mime, contact: request.contact,
                transport: request.contact == nil ? nil : transport)
            if ["image", "svg"].contains(kind), let (cid, aid) = cachePartition, let cacheKey {
                let cache = imageCache
                let cacheEpoch = cache.currentEpoch()
                let originalData = response.data
                let fileName = (path as NSString).lastPathComponent
                let statSize = request.contact == nil ? (metadata["size"] as? NSNumber)?.int64Value : nil
                let statMtime = request.contact == nil ? (metadata["mtimeMs"] as? NSNumber)?.doubleValue : nil
                let statIsBinary = request.contact == nil ? metadata["isBinary"] as? Bool : nil
                let mime = response.mime
                let previewMode = preview
                let thumb = thumbnailJPEG
                let width = decodedWidth, height = decodedHeight
                Task.detached(priority: .utility) {
                    cache.storeResource(connectionID: cid, authorizationID: aid, key: cacheKey, fileName: fileName,
                                        kind: kind, mime: mime, preview: previewMode, originalData: originalData,
                                        thumbnailJPEG: thumb, width: width, height: height,
                                        statSize: statSize, statMtimeMs: statMtime, statIsBinary: statIsBinary,
                                        expectedEpoch: cacheEpoch)
                }
            }
            return result
        } catch { try? FileManager.default.removeItem(at: directory); throw error }
    }
    private func present(_ input: Any?) async throws -> Any? {
        let args = input as? [String: Any] ?? [:]
        guard let key = args["lease"] as? String, let lease = leases[key], lease.current() else { throw failure("Host 已切换或文件已关闭，请重新加载") }
        guard let action = args["action"] as? String, ["preview", "save", "share"].contains(action) else { throw failure("无效的文件操作") }
        let scope = generation
        if action != "preview", lease.media != nil || lease.publicURL != nil {
            try await materialize(key: key, lease: lease)
        }
        if let contact = lease.contact {
            guard let transport = lease.transport else { throw RuntimeHostScopeFailure.invalid }
            // A new presentation is a new admission, not an already-owned turn's
            // materialization. Keep the original descriptor and authenticated transport.
            _ = try await contact.readVerified(limit: contact.size, current: transport.isCurrent, read: transport.read)
        }
        guard generation == scope, leases[key]?.presentationRevision == lease.presentationRevision, lease.current() else { throw CancellationError() }
        let owner: String?
        let presenter: UIViewController?
        if let requested = args["presentationOwner"] {
            guard let requested = requested as? String, let registration = presenters[requested], registration.expectedHost == lease.expectedHost,
                  let exact = registration.controller, !exact.isBeingDismissed, exact.viewIfLoaded?.window != nil else { throw failure("请先关闭当前系统窗口") }
            owner = requested; presenter = exact
        } else { owner = nil; presenter = controller }
        let directPhotoSave = action == "save" && ResourceMediaPolicy.prefersPhotoLibrarySave(kind: lease.kind)
        guard let controller = presenter, (directPhotoSave || controller.presentedViewController == nil), completion == nil else { throw failure("请先关闭当前系统窗口") }
        guard action != "preview" || lease.preview != "unsupported" else { throw failure("此格式或编码没有可用的原生预览；可保存或分享原文件") }
        try Task.checkCancellation()
        let id = UUID()
        presentedOwner = owner
        return try await withTaskCancellationHandler(operation: { try await self.show(key: key, lease: lease, action: action, controller: controller, id: id) }, onCancel: {
            Task { @MainActor [weak self] in
                guard self?.presentationID == id else { return }
                self?.closePresentation(.failure(CancellationError()))
            }
        })
    }
    private func show(key: String, lease: Lease, action: String, controller: UIViewController, id: UUID) async throws -> Any? {
        try Task.checkCancellation()
        return try await withCheckedThrowingContinuation { continuation in
            self.completion = continuation; self.presented = key; self.presentationID = id
            let sheet: UIViewController
            if action == "save" {
                if ResourceMediaPolicy.prefersPhotoLibrarySave(kind: lease.kind) {
                    self.saveMediaToPhotoLibraryOrPicker(key: key, lease: lease, controller: controller, id: id)
                    return
                }
                let picker = UIDocumentPickerViewController(forExporting: [lease.url], asCopy: true)
                picker.shouldShowFileExtensions = true
                picker.delegate = self; sheet = picker
            } else if action == "share" {
                let share = UIActivityViewController(activityItems: [lease.url], applicationActivities: nil)
                share.completionWithItemsHandler = { [weak self] _, completed, _, error in
                    guard self?.presentationID == id else { return }
                    if let error { self?.closePresentation(.failure(error)) } else { self?.closePresentation(.success(["completed": completed])) }
                }
                share.popoverPresentationController?.sourceView = controller.view
                share.popoverPresentationController?.sourceRect = CGRect(x: controller.view.bounds.midX, y: controller.view.bounds.midY, width: 1, height: 1)
                sheet = share
            } else if lease.kind == "svg" {
                guard let makeSVGPreview else { self.finish(.failure(failure("SVG 预览不可用"))); return }
                do {
                    let svg = try makeSVGPreview(key, lease.expectedHost)
                    svg.navigationItem.title = lease.url.lastPathComponent
                    svg.navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done, target: self, action: #selector(closeMedia))
                    sheet = UINavigationController(rootViewController: svg)
                } catch { self.finish(.failure(error)); return }
            } else if lease.preview == "avkit" {
                let loader = lease.media.map(ResourceMediaLoader.init)
                let publicAsset = lease.publicURL.map { AVURLAsset(url: $0, options: [
                    AVURLAssetReferenceRestrictionsKey: NSNumber(value: AVAssetReferenceRestrictions.forbidAll.rawValue), AVURLAssetHTTPCookiesKey: [HTTPCookie]()
                ]) }
                guard let asset = loader?.asset() ?? lease.asset ?? publicAsset else { self.finish(.failure(RuntimeHostScopeFailure.invalid)); return }
                self.mediaLoader = loader
                let item = AVPlayerItem(asset: asset), player = AVPlayer()
                player.allowsExternalPlayback = false
                let media = ResourceMediaViewController()
                media.playerController.player = player
                media.navigationItem.title = lease.url.lastPathComponent
                let saveButton = UIBarButtonItem(image: UIImage(systemName: "square.and.arrow.down"), style: .plain, target: self, action: #selector(savePresentedMedia))
                saveButton.accessibilityLabel = Self.isChineseLocale ? "保存" : "Save"
                let shareButton = UIBarButtonItem(image: UIImage(systemName: "square.and.arrow.up"), style: .plain, target: self, action: #selector(sharePresentedMedia))
                shareButton.accessibilityLabel = Self.isChineseLocale ? "分享" : "Share"
                media.navigationItem.leftBarButtonItems = [saveButton, shareButton]
                media.navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done, target: self, action: #selector(closeMedia))
                self.mediaViewController = media
                self.mediaSaveButton = saveButton
                self.mediaShareButton = shareButton
                let navigation = UINavigationController(rootViewController: media)
                self.player = player
                self.playerStatus = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
                    guard item.status == .failed else { return }
                    Task { @MainActor [weak self] in
                        self?.mediaFailed(id)
                    }
                }
                self.playbackFailureObserver = NotificationCenter.default.addObserver(forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main) { [weak self] _ in
                    Task { @MainActor [weak self] in self?.mediaFailed(id) }
                }
                player.replaceCurrentItem(with: item)
                sheet = navigation
            } else {
                // QL uses the system's zoomable image viewer / PDF reader, not WKWebView.
                let preview = QLPreviewController(); preview.dataSource = self; preview.delegate = self; sheet = preview
            }
            self.sheet = sheet
            sheet.presentationController?.delegate = self
            controller.present(sheet, animated: true)
            sheet.presentationController?.delegate = self
        }
    }
    private static var isChineseLocale: Bool {
        Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") == true
    }
    private func topmostPresenter(from root: UIViewController) -> UIViewController {
        var current = root
        while let next = current.presentedViewController, !next.isBeingDismissed {
            current = next
        }
        return current
    }
    private func presentDocumentPickerForSave(url: URL, controller: UIViewController, id: UUID) {
        let target = topmostPresenter(from: controller)
        guard target.presentedViewController == nil, !target.isBeingDismissed else {
            finish(.failure(failure("请先关闭当前系统窗口")), id: id)
            return
        }
        let picker = UIDocumentPickerViewController(forExporting: [url], asCopy: true)
        picker.shouldShowFileExtensions = true
        picker.delegate = self
        self.sheet = picker
        picker.presentationController?.delegate = self
        target.present(picker, animated: true)
        picker.presentationController?.delegate = self
    }
    private func saveMediaToPhotoLibraryOrPicker(key: String, lease: Lease, controller: UIViewController, id: UUID) {
        let url = lease.url
        let kind = lease.kind
        let mime = lease.mime
        let revision = lease.presentationRevision
        photoLibrarySaveTask?.cancel()
        photoLibrarySaveTask = Task { @MainActor [weak self] in
            defer {
                if let self, self.presentationID == id {
                    self.photoLibrarySaveTask = nil
                }
            }
            guard let self, self.presentationID == id, !self.presentationClosing else { return }
            guard FileManager.default.fileExists(atPath: url.path) else {
                self.finish(.failure(self.failure(Self.isChineseLocale ? "文件暂不可用，请重试" : "File is temporarily unavailable. Please try again.")), id: id)
                return
            }
            let isVideo = kind == "video"
            if isVideo {
                let compatible = await Task.detached(priority: .userInitiated) {
                    UIVideoAtPathIsCompatibleWithSavedPhotosAlbum(url.path)
                }.value
                guard self.presentationID == id, !self.presentationClosing else { return }
                if !compatible {
                    // Unsupported video container (e.g. WebM/OGV): fall back to Files document picker.
                    self.presentDocumentPickerForSave(url: url, controller: controller, id: id)
                    return
                }
            }
            do {
                try await self.performPhotoLibrarySave(url: url, isVideo: isVideo, mime: mime, checkStillActive: { [weak self] in
                    guard let self else { return false }
                    return self.presentationID == id && !self.presentationClosing && self.leases[key]?.presentationRevision == revision && lease.current()
                })
                guard self.presentationID == id, !self.presentationClosing else { return }
                self.finish(.success(["completed": true]), id: id)
            } catch {
                guard self.presentationID == id, !self.presentationClosing else { return }
                self.finish(.failure(error), id: id)
            }
        }
    }
    private func performPhotoLibrarySave(url: URL, isVideo: Bool, mime: String, checkStillActive: @escaping @MainActor () -> Bool) async throws {
        guard Bundle.main.object(forInfoDictionaryKey: "NSPhotoLibraryAddUsageDescription") is String else {
            throw failure(Self.isChineseLocale ? "缺少相册写入权限配置" : "Photo library permission description is missing.")
        }
        let isChinese = Self.isChineseLocale
        photoLibrarySaveActive = true
        defer { photoLibrarySaveActive = false }
        let status = await withCheckedContinuation { (continuation: CheckedContinuation<PHAuthorizationStatus, Never>) in
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                continuation.resume(returning: status)
            }
        }
        try Task.checkCancellation()
        guard checkStillActive() else { throw CancellationError() }
        guard status == .authorized || status == .limited else {
            throw failure(isChinese ? "没有相册写入权限，请在系统设置中允许 Yuri 添加照片" : "Photo library access denied. Allow Yuri to add photos in Settings.")
        }
        // Stage a hard link (copy fallback) with a canonical extension so Photos keeps reading the inode
        // safely even if the caller releases the lease while performChanges is finishing.
        let stagingDir = FileManager.default.temporaryDirectory.appendingPathComponent("photos-save-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: stagingDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: stagingDir) }
        let stagedName = ResourceMediaPolicy.preferredPhotoFilename(name: url.lastPathComponent, mime: mime, isVideo: isVideo)
        let stagedURL = stagingDir.appendingPathComponent(stagedName)
        do {
            try FileManager.default.linkItem(at: url, to: stagedURL)
        } catch {
            try FileManager.default.copyItem(at: url, to: stagedURL)
        }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            PHPhotoLibrary.shared().performChanges({
                if isVideo {
                    PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: stagedURL)
                } else {
                    PHAssetChangeRequest.creationRequestForAssetFromImage(atFileURL: stagedURL)
                }
            }) { saved, error in
                if saved {
                    continuation.resume(returning: ())
                } else {
                    let detail = error?.localizedDescription
                    let message: String
                    if let detail, !detail.isEmpty {
                        message = isChinese ? "保存到相册失败：\(detail)" : "Failed to save to Photos: \(detail)"
                    } else {
                        message = isChinese ? "保存到相册失败" : "Failed to save to Photos"
                    }
                    continuation.resume(throwing: NSError(domain: "Yuri.Resources", code: 1, userInfo: [NSLocalizedDescriptionKey: message]))
                }
            }
        }
    }
    @objc private func savePresentedMedia() { performMediaAction("save") }
    @objc private func sharePresentedMedia() { performMediaAction("share") }
    private func performMediaAction(_ action: String) {
        guard !presentationClosing, mediaActionTask == nil, embeddedSheet == nil,
              let id = presentationID, let key = presented, let lease = leases[key], lease.current(),
              let navigation = sheet as? UINavigationController, navigation.presentedViewController == nil else { return }
        let scope = generation
        let revision = lease.presentationRevision
        mediaFeedbackTask?.cancel(); mediaFeedbackTask = nil
        mediaSaveButton?.image = UIImage(systemName: "square.and.arrow.down")
        setMediaActionsBusy(action)
        mediaActionTask = Task { @MainActor [weak self] in
            defer {
                if let self, self.presentationID == id {
                    self.mediaActionTask = nil
                    self.restoreMediaActionButtons()
                }
            }
            guard let self else { return }
            do {
                if lease.media != nil || lease.publicURL != nil {
                    try await self.materialize(key: key, lease: lease)
                }
                if let contact = lease.contact {
                    guard let transport = lease.transport else { throw RuntimeHostScopeFailure.invalid }
                    _ = try await contact.readVerified(limit: contact.size, current: transport.isCurrent, read: transport.read)
                }
                try Task.checkCancellation()
                guard self.presentationID == id, !self.presentationClosing, self.generation == scope,
                      self.leases[key]?.presentationRevision == revision, lease.current(),
                      let navigation = self.sheet as? UINavigationController,
                      navigation.presentedViewController == nil else { return }
                guard FileManager.default.fileExists(atPath: lease.url.path) else {
                    throw self.failure(Self.isChineseLocale ? "文件暂不可用，请重试" : "File is temporarily unavailable. Please try again.")
                }
                if action == "save" {
                    let isVideo = lease.kind == "video"
                    let saveToPhotos: Bool
                    if isVideo {
                        let path = lease.url.path
                        saveToPhotos = await Task.detached(priority: .userInitiated) {
                            UIVideoAtPathIsCompatibleWithSavedPhotosAlbum(path)
                        }.value
                    } else {
                        saveToPhotos = false
                    }
                    try Task.checkCancellation()
                    guard self.presentationID == id, !self.presentationClosing, self.generation == scope,
                          self.leases[key]?.presentationRevision == revision, lease.current(),
                          let navigation = self.sheet as? UINavigationController,
                          navigation.presentedViewController == nil else { return }
                    if saveToPhotos {
                        try await self.performPhotoLibrarySave(url: lease.url, isVideo: true, mime: lease.mime, checkStillActive: { [weak self] in
                            guard let self else { return false }
                            return self.presentationID == id && !self.presentationClosing && self.generation == scope &&
                                self.leases[key]?.presentationRevision == revision && lease.current()
                        })
                        guard self.presentationID == id, !self.presentationClosing else { return }
                        self.showMediaSaveFeedback()
                    } else {
                        self.player?.pause()
                        let picker = UIDocumentPickerViewController(forExporting: [lease.url], asCopy: true)
                        picker.shouldShowFileExtensions = true
                        picker.delegate = self
                        picker.presentationController?.delegate = self
                        self.embeddedSheet = picker
                        navigation.present(picker, animated: true)
                        picker.presentationController?.delegate = self
                    }
                } else {
                    self.player?.pause()
                    let share = UIActivityViewController(activityItems: [lease.url], applicationActivities: nil)
                    share.completionWithItemsHandler = { [weak self, weak share] _, _, _, _ in
                        Task { @MainActor [weak self] in
                            guard let self, self.embeddedSheet === share else { return }
                            self.embeddedSheet = nil
                        }
                    }
                    share.popoverPresentationController?.barButtonItem = self.mediaShareButton
                    share.presentationController?.delegate = self
                    self.embeddedSheet = share
                    navigation.present(share, animated: true)
                    share.presentationController?.delegate = self
                }
            } catch {
                if error is CancellationError || Task.isCancelled { return }
                guard self.presentationID == id, !self.presentationClosing,
                      let navigation = self.sheet as? UINavigationController,
                      navigation.presentedViewController == nil else { return }
                let title = action == "save"
                    ? (Self.isChineseLocale ? "保存失败" : "Save failed")
                    : (Self.isChineseLocale ? "分享失败" : "Share failed")
                let alert = UIAlertController(title: title, message: error.localizedDescription, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: Self.isChineseLocale ? "好" : "OK", style: .default))
                navigation.present(alert, animated: true)
            }
        }
    }
    private func setMediaActionsBusy(_ action: String) {
        guard let media = mediaViewController, let save = mediaSaveButton, let share = mediaShareButton else { return }
        let indicator = UIActivityIndicatorView(style: .medium)
        indicator.startAnimating()
        let busyItem = UIBarButtonItem(customView: indicator)
        save.isEnabled = false
        share.isEnabled = false
        media.navigationItem.leftBarButtonItems = action == "save" ? [busyItem, share] : [save, busyItem]
    }
    private func restoreMediaActionButtons() {
        guard let media = mediaViewController, let save = mediaSaveButton, let share = mediaShareButton else { return }
        save.isEnabled = true
        share.isEnabled = true
        media.navigationItem.leftBarButtonItems = [save, share]
    }
    private func showMediaSaveFeedback() {
        guard let id = presentationID, let save = mediaSaveButton else { return }
        mediaFeedbackTask?.cancel()
        save.image = UIImage(systemName: "checkmark")
        mediaFeedbackTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 1_600_000_000)
            guard let self, !Task.isCancelled, self.presentationID == id else { return }
            self.mediaSaveButton?.image = UIImage(systemName: "square.and.arrow.down")
            self.mediaFeedbackTask = nil
        }
    }
    private func mediaFailed(_ id: UUID) {
        guard presentationID == id else { return }
        closePresentation(.failure(failure("媒体播放失败；原文件保留，可重试、保存或分享")))
    }
    @objc private func closeMedia() { closePresentation(.success(["completed": false])) }
    private func closePresentation(_ result: Result<Any?, Error>) {
        guard !presentationClosing, let id = presentationID else { return }
        presentationClosing = true
        mediaActionTask?.cancel(); mediaActionTask = nil
        mediaFeedbackTask?.cancel(); mediaFeedbackTask = nil
        photoLibrarySaveTask?.cancel(); photoLibrarySaveTask = nil
        if let key = presented { exports[key]?.cancel() }
        embeddedSheet = nil
        let currentSheet = sheet
        player?.pause(); player?.replaceCurrentItem(with: nil)
        mediaLoader?.cancel(); mediaLoader = nil
        if let currentSheet, currentSheet.presentingViewController != nil {
            currentSheet.dismiss(animated: false) { [self] in finish(result, id: id) }
        } else { finish(result, id: id) }
    }
    private func finish(_ result: Result<Any?, Error>, id: UUID? = nil) {
        if let id, presentationID != id { return }
        mediaActionTask?.cancel(); mediaActionTask = nil
        mediaFeedbackTask?.cancel(); mediaFeedbackTask = nil
        photoLibrarySaveTask?.cancel(); photoLibrarySaveTask = nil
        embeddedSheet = nil; mediaViewController = nil; mediaSaveButton = nil; mediaShareButton = nil
        playerStatus?.invalidate(); playerStatus = nil
        if let playbackFailureObserver { NotificationCenter.default.removeObserver(playbackFailureObserver) }
        playbackFailureObserver = nil
        player?.pause(); player?.replaceCurrentItem(with: nil); player = nil
        mediaLoader?.cancel(); mediaLoader = nil
        let continuation = completion, key = presented
        completion = nil; presented = nil; presentationID = nil; sheet = nil; presentedOwner = nil; presentationClosing = false
        if let key, pendingRelease.remove(key) != nil { release(key) }
        continuation?.resume(with: result)
        let waiters = presentationWaiters; presentationWaiters.removeAll(); waiters.forEach { $0.resume() }
    }
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        if presentationController.presentedViewController === sheet { finish(.success(["completed": false])) }
        else if presentationController.presentedViewController === embeddedSheet { embeddedSheet = nil }
    }
    func previewControllerDidDismiss(_ controller: QLPreviewController) { if controller === sheet { finish(.success(["completed": false])) } }
    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === sheet { closePresentation(.success(["completed": false])) }
        else if controller === embeddedSheet { embeddedSheet = nil }
    }
    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if controller === sheet { closePresentation(.success(["completed": true])) }
        else if controller === embeddedSheet {
            embeddedSheet = nil
            if !urls.isEmpty { showMediaSaveFeedback() }
        }
    }
    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { presented.flatMap { leases[$0] }?.current() == true ? 1 : 0 }
    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
        guard let key = presented, let lease = leases[key], lease.current() else { return folder.appendingPathComponent("closed") as NSURL }
        return lease.url as NSURL
    }
    private func failure(_ message: String) -> NSError { NSError(domain: "Yuri.Resources", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }

    private func emitProgress(lease: String, phase: String, received: Int64, total: Int64?, percent: Int?) {
        var payload: [String: Any] = ["lease": lease, "phase": phase, "received": received]
        if let total, total > 0 { payload["total"] = total }
        if let percent { payload["percent"] = max(0, min(100, percent)) } else { payload["percent"] = NSNull() }
        app?.send("resources.progress", payload)
    }

    private func materialize(key: String, lease: Lease) async throws {
        guard exports[key] == nil else { throw RuntimeHostScopeFailure.invalid }
        let task = Task {
            if FileManager.default.fileExists(atPath: lease.url.path) {
                if lease.remoteMedia { try await lease.media?.revalidate() }
                self.emitProgress(lease: key, phase: "download", received: 1, total: 1, percent: 100)
                return
            }
            let directory = lease.url.deletingLastPathComponent()
            let partial = directory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: partial) }
            var lastPercent: Int? = -1
            let report: @MainActor (Int64, Int64?) -> Void = { [weak self] received, total in
                let pct: Int? = (total != nil && total! > 0) ? Int(min(100, (received * 100) / total!)) : nil
                if pct == lastPercent { return }
                lastPercent = pct
                self?.emitProgress(lease: key, phase: "download", received: received, total: total, percent: pct)
            }
            if let url = lease.publicURL {
                let configuration = URLSessionConfiguration.ephemeral
                configuration.httpCookieStorage = nil
                configuration.urlCredentialStorage = nil
                let session = URLSession(configuration: configuration)
                defer { session.invalidateAndCancel() }
                let (bytes, response) = try await session.bytes(for: URLRequest(url: url))
                try Task.checkCancellation()
                guard lease.current(), let response = response as? HTTPURLResponse, response.statusCode == 200,
                      !(response.mimeType ?? "").hasPrefix("text/html") else { throw RuntimeHostScopeFailure.invalid }
                let total: Int64? = response.expectedContentLength > 0 ? response.expectedContentLength : nil
                report(0, total)
                try Data().write(to: partial, options: .completeFileProtection)
                let file = try FileHandle(forWritingTo: partial)
                defer { try? file.close() }
                var received: Int64 = 0
                var chunk = Data()
                chunk.reserveCapacity(64 * 1024)
                for try await byte in bytes {
                    chunk.append(byte)
                    if chunk.count >= 64 * 1024 {
                        try Task.checkCancellation()
                        guard lease.current() else { throw CancellationError() }
                        try file.write(contentsOf: chunk)
                        received += Int64(chunk.count)
                        chunk.removeAll(keepingCapacity: true)
                        report(received, total)
                    }
                }
                if !chunk.isEmpty {
                    try Task.checkCancellation()
                    guard lease.current() else { throw CancellationError() }
                    try file.write(contentsOf: chunk)
                    received += Int64(chunk.count)
                    report(received, total)
                }
                try file.close()
                try FileManager.default.moveItem(at: partial, to: lease.url)
                self.emitProgress(lease: key, phase: "download", received: received, total: total ?? received, percent: 100)
                return
            }
            guard let source = lease.media else { throw RuntimeHostScopeFailure.invalid }
            report(0, source.size)
            try Data().write(to: partial, options: .completeFileProtection)
            let file = try FileHandle(forWritingTo: partial)
            defer { try? file.close() }
            var offset: Int64 = 0
            while offset < source.size {
                let data = try await source.bytes(at: offset)
                try Task.checkCancellation()
                guard lease.current() else { throw CancellationError() }
                try file.write(contentsOf: data)
                offset += Int64(data.count)
                report(offset, source.size)
            }
            try file.close()
            try FileManager.default.moveItem(at: partial, to: lease.url)
            self.emitProgress(lease: key, phase: "download", received: source.size, total: source.size, percent: 100)
        }
        exports[key] = task
        defer { exports.removeValue(forKey: key) }
        try await withTaskCancellationHandler(operation: { try await task.value }, onCancel: { task.cancel() })
    }
}

@MainActor private final class ResourceMediaLoader: NSObject, @preconcurrency AVAssetResourceLoaderDelegate {
    private let source: ResourceMediaSource
    private let url: URL
    private var requests: [ObjectIdentifier: (AVAssetResourceLoadingRequest, Task<Void, Never>)] = [:]
    private var chunk: (offset: Int64, data: Data)?
    private(set) var failure: Error?
    init(_ source: ResourceMediaSource) {
        self.source = source
        var address = URLComponents()
        address.scheme = "yuri-media"; address.host = "resource"; address.path = "/" + (source.path as NSString).lastPathComponent
        self.url = address.url!
    }

    func asset() -> AVURLAsset {
        let asset = AVURLAsset(url: url, options: [AVURLAssetReferenceRestrictionsKey: NSNumber(value: AVAssetReferenceRestrictions.forbidAll.rawValue)])
        asset.resourceLoader.setDelegate(self, queue: .main)
        return asset
    }

    func resourceLoader(_ loader: AVAssetResourceLoader, shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
        guard request.request.url == url, requests.count < 8 else { return false }
        let key = ObjectIdentifier(request)
        requests[key] = (request, Task { [weak self] in
            guard let self else { return }
            do {
                if let info = request.contentInformationRequest {
                    info.contentLength = source.size; info.isByteRangeAccessSupported = true
                    let ext = (source.path as NSString).pathExtension
                    let mime = source.mime.split(separator: ";", maxSplits: 1).first.map(String.init) ?? ""
                    let type = (mime == "application/octet-stream" ? nil : UTType(mimeType: mime)) ?? UTType(filenameExtension: ext)
                    info.contentType = type?.identifier
                    if let allowed = info.allowedContentTypes, !allowed.isEmpty, !allowed.contains(info.contentType ?? "") {
                        throw RuntimeHostScopeFailure.invalid
                    }
                }
                if let data = request.dataRequest {
                    var position = max(data.currentOffset, data.requestedOffset)
                    guard data.requestedOffset >= 0, position >= 0, position <= source.size else { throw RuntimeHostScopeFailure.invalid }
                    let end = data.requestsAllDataToEndOfResource ? source.size
                        : data.requestedOffset + min(Int64(data.requestedLength), source.size - data.requestedOffset)
                    while position < end {
                        let start = position - position % Int64(ResourceMediaSource.chunkSize)
                        if chunk?.offset != start {
                            let bytes = try await source.bytes(at: start)
                            try Task.checkCancellation()
                            chunk = (start, bytes)
                        }
                        try Task.checkCancellation()
                        guard let chunk, chunk.offset == start else { throw RuntimeHostScopeFailure.invalid }
                        let offset = Int(position - start), length = min(Int(end - position), chunk.data.count - offset)
                        data.respond(with: chunk.data.subdata(in: offset..<(offset + length)))
                        position += Int64(length)
                        await Task.yield()
                        try Task.checkCancellation()
                    }
                }
                if requests.removeValue(forKey: key) != nil { request.finishLoading() }
            } catch {
                if requests.removeValue(forKey: key) != nil { failure = error; request.finishLoading(with: error) }
            }
        })
        return true
    }

    func resourceLoader(_ loader: AVAssetResourceLoader, didCancel request: AVAssetResourceLoadingRequest) {
        requests.removeValue(forKey: ObjectIdentifier(request))?.1.cancel()
    }

    func cancel() {
        let pending = requests; requests.removeAll(); chunk = nil
        for (request, task) in pending.values { task.cancel(); request.finishLoading(with: CancellationError()) }
    }
}

/// AVPlayerViewController is embedded, never subclassed; system controls own play/pause/seek.
@MainActor private final class ResourceMediaViewController: UIViewController {
    let playerController = AVPlayerViewController()
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        playerController.showsPlaybackControls = true
        playerController.allowsPictureInPicturePlayback = false
        addChild(playerController)
        playerController.view.frame = view.bounds
        playerController.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(playerController.view)
        playerController.didMove(toParent: self)
    }
    override func viewWillDisappear(_ animated: Bool) {
        if isBeingDismissed || navigationController?.isBeingDismissed == true { playerController.player?.pause() }
        super.viewWillDisappear(animated)
    }
}
#endif
