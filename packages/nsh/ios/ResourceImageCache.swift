import Foundation
import CryptoKit

/// Persistent, authorization-partitioned disk cache for authenticated Host image
/// resources (raster thumbnails/originals, SVGs, and versioned project icons).
///
/// Design invariants:
/// - Every partition is isolated by `(connectionID, authorizationID)` so switching,
///   removing, or re-authorizing a Host can never read a retired authorization's bytes.
/// - Files are stored under the app's private Caches directory with backup exclusion
///   and `.completeFileProtection` on iOS.
/// - Bounded LRU eviction enforces both total byte and entry count caps; corrupted
///   or partially written entries are ignored and cleaned up rather than trusted.
/// - Callers still validate mutable filesystem resources (size + mtimeMs via stat)
///   and contact attachment generation before adopting a cached entry.
final class ResourceImageCache {
    struct CachedImage: Equatable {
        let kind: String
        let mime: String
        let preview: String
        let size: Int
        let statSize: Int64?
        let statMtimeMs: Double?
        let statIsBinary: Bool?
        let width: Int?
        let height: Int?
        let thumbnail: String?
        let originalURL: URL
    }

    private struct Manifest: Codable {
        let version: Int
        let key: String
        let kind: String
        let mime: String
        let preview: String
        let size: Int
        let statSize: Int64?
        let statMtimeMs: Double?
        let statIsBinary: Bool?
        let width: Int?
        let height: Int?
        let hasThumbnail: Bool
        let fileName: String
        var accessedAt: TimeInterval
        let storedBytes: Int64
    }

    private static let formatVersion = 1
    private let root: URL
    private let maxBytes: Int64
    private let maxEntries: Int
    private let maxItemBytes: Int
    private let lock = NSLock()
    private var retiredPartitions: Set<String> = []
    private var clearEpoch: Int = 0

    func currentEpoch() -> Int {
        withLock { clearEpoch }
    }

    init(directory: URL, maxBytes: Int64 = 128 * 1024 * 1024, maxEntries: Int = 512, maxItemBytes: Int = 25 * 1024 * 1024) {
        self.root = directory
        self.maxBytes = max(1, maxBytes)
        self.maxEntries = max(1, maxEntries)
        self.maxItemBytes = max(1, maxItemBytes)
    }

    static func defaultDirectory() -> URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("yuri-resource-image-cache", isDirectory: true)
    }

    static func partitionName(connectionID: String, authorizationID: String) -> String? {
        guard !connectionID.isEmpty, !authorizationID.isEmpty, authorizationID != "legacy" else { return nil }
        return sha256Hex("yuri.resource.cache.v1\0\(connectionID)\0\(authorizationID)")
    }

    static func entryKey(_ parts: [String]) -> String {
        sha256Hex(parts.joined(separator: "\0"))
    }

    func lookupResource(connectionID: String, authorizationID: String, key: String,
                        expectedSize: Int64? = nil, expectedMtimeMs: Double? = nil) -> CachedImage? {
        guard let partition = Self.partitionName(connectionID: connectionID, authorizationID: authorizationID) else { return nil }
        return withLock {
            let dir = entryDirectory(partition: partition, key: key)
            let manifestURL = dir.appendingPathComponent("meta.json")
            guard let raw = try? Data(contentsOf: manifestURL),
                  var manifest = try? JSONDecoder().decode(Manifest.self, from: raw),
                  manifest.version == Self.formatVersion,
                  manifest.key == key,
                  !manifest.fileName.isEmpty, !manifest.fileName.contains("/"), !manifest.fileName.contains("\\"),
                  manifest.fileName != ".", manifest.fileName != ".." else {
                try? FileManager.default.removeItem(at: dir)
                return nil
            }
            if let expectedSize, manifest.statSize != expectedSize { return nil }
            if let expectedMtimeMs, manifest.statMtimeMs != expectedMtimeMs { return nil }
            let originalURL = dir.appendingPathComponent("orig").appendingPathComponent(manifest.fileName)
            guard FileManager.default.fileExists(atPath: originalURL.path),
                  let attrs = try? FileManager.default.attributesOfItem(atPath: originalURL.path),
                  let fileSize = (attrs[.size] as? NSNumber)?.intValue,
                  fileSize == manifest.size else {
                try? FileManager.default.removeItem(at: dir)
                return nil
            }
            var thumbnail: String? = nil
            if manifest.hasThumbnail {
                let thumbURL = dir.appendingPathComponent("thumb.jpg")
                guard let thumbData = try? Data(contentsOf: thumbURL), !thumbData.isEmpty else {
                    try? FileManager.default.removeItem(at: dir)
                    return nil
                }
                thumbnail = "data:image/jpeg;base64," + thumbData.base64EncodedString()
            }
            manifest.accessedAt = Date().timeIntervalSince1970
            if let encoded = try? JSONEncoder().encode(manifest) {
                try? writeProtected(encoded, to: manifestURL)
            }
            return CachedImage(kind: manifest.kind, mime: manifest.mime, preview: manifest.preview, size: manifest.size,
                               statSize: manifest.statSize, statMtimeMs: manifest.statMtimeMs, statIsBinary: manifest.statIsBinary,
                               width: manifest.width, height: manifest.height, thumbnail: thumbnail, originalURL: originalURL)
        }
    }

    func storeResource(connectionID: String, authorizationID: String, key: String, fileName: String,
                       kind: String, mime: String, preview: String, originalData: Data,
                       thumbnailJPEG: Data?, width: Int?, height: Int?,
                       statSize: Int64?, statMtimeMs: Double?, statIsBinary: Bool?,
                       expectedEpoch: Int? = nil) {
        guard let partition = Self.partitionName(connectionID: connectionID, authorizationID: authorizationID),
              !originalData.isEmpty, originalData.count <= maxItemBytes,
              !fileName.isEmpty, !fileName.contains("/"), !fileName.contains("\\"),
              fileName != ".", fileName != ".." else { return }
        withLock {
            guard !retiredPartitions.contains(partition), expectedEpoch == nil || expectedEpoch == clearEpoch else { return }
            let partDir = partitionDirectory(partition)
            let targetDir = entryDirectory(partition: partition, key: key)
            let stagingDir = partDir.appendingPathComponent(".tmp-" + UUID().uuidString, isDirectory: true)
            do {
                try ensureProtectedDirectory(partDir)
                let origDir = stagingDir.appendingPathComponent("orig", isDirectory: true)
                try ensureProtectedDirectory(origDir)
                let origURL = origDir.appendingPathComponent(fileName)
                try writeProtected(originalData, to: origURL)
                var totalBytes = Int64(originalData.count)
                if let thumbnailJPEG, !thumbnailJPEG.isEmpty {
                    let thumbURL = stagingDir.appendingPathComponent("thumb.jpg")
                    try writeProtected(thumbnailJPEG, to: thumbURL)
                    totalBytes += Int64(thumbnailJPEG.count)
                }
                let manifest = Manifest(version: Self.formatVersion, key: key, kind: kind, mime: mime, preview: preview,
                                        size: originalData.count, statSize: statSize, statMtimeMs: statMtimeMs,
                                        statIsBinary: statIsBinary, width: width, height: height,
                                        hasThumbnail: thumbnailJPEG != nil && !(thumbnailJPEG?.isEmpty ?? true),
                                        fileName: fileName, accessedAt: Date().timeIntervalSince1970, storedBytes: totalBytes)
                let encoded = try JSONEncoder().encode(manifest)
                try writeProtected(encoded, to: stagingDir.appendingPathComponent("meta.json"))
                try? FileManager.default.removeItem(at: targetDir)
                try FileManager.default.moveItem(at: stagingDir, to: targetDir)
                pruneLocked()
            } catch {
                try? FileManager.default.removeItem(at: stagingDir)
            }
        }
    }

    struct CachedIcon: Equatable {
        let mime: String
        let data: Data
    }

    func lookupProjectIcon(connectionID: String, authorizationID: String, key: String) -> CachedIcon? {
        guard let partition = Self.partitionName(connectionID: connectionID, authorizationID: authorizationID) else { return nil }
        return withLock {
            let dir = iconDirectory(partition: partition, key: key)
            let metaURL = dir.appendingPathComponent("meta.json")
            let dataURL = dir.appendingPathComponent("icon.bin")
            guard let metaRaw = try? Data(contentsOf: metaURL),
                  var meta = try? JSONSerialization.jsonObject(with: metaRaw) as? [String: Any],
                  meta["version"] as? Int == Self.formatVersion,
                  meta["key"] as? String == key,
                  let mime = meta["mime"] as? String,
                  let bytes = try? Data(contentsOf: dataURL),
                  !bytes.isEmpty else {
                try? FileManager.default.removeItem(at: dir)
                return nil
            }
            meta["accessedAt"] = Date().timeIntervalSince1970
            if let encoded = try? JSONSerialization.data(withJSONObject: meta) {
                try? writeProtected(encoded, to: metaURL)
            }
            return CachedIcon(mime: mime, data: bytes)
        }
    }

    func storeProjectIcon(connectionID: String, authorizationID: String, key: String, mime: String, data: Data,
                          maxBytes: Int = 256 * 1024, expectedEpoch: Int? = nil) {
        guard let partition = Self.partitionName(connectionID: connectionID, authorizationID: authorizationID),
              !data.isEmpty, data.count <= maxBytes else { return }
        withLock {
            guard !retiredPartitions.contains(partition), expectedEpoch == nil || expectedEpoch == clearEpoch else { return }
            let partDir = partitionDirectory(partition)
            let targetDir = iconDirectory(partition: partition, key: key)
            let stagingDir = partDir.appendingPathComponent(".tmp-icon-" + UUID().uuidString, isDirectory: true)
            do {
                try ensureProtectedDirectory(partDir)
                try ensureProtectedDirectory(stagingDir)
                try writeProtected(data, to: stagingDir.appendingPathComponent("icon.bin"))
                let meta: [String: Any] = [
                    "version": Self.formatVersion,
                    "key": key,
                    "mime": mime,
                    "accessedAt": Date().timeIntervalSince1970,
                    "storedBytes": Int64(data.count),
                ]
                let encoded = try JSONSerialization.data(withJSONObject: meta)
                try writeProtected(encoded, to: stagingDir.appendingPathComponent("meta.json"))
                try? FileManager.default.removeItem(at: targetDir)
                try FileManager.default.moveItem(at: stagingDir, to: targetDir)
                pruneLocked()
            } catch {
                try? FileManager.default.removeItem(at: stagingDir)
            }
        }
    }

    /// Materializes a cached original into a lease-owned directory (cloning/hard-linking
    /// when possible and falling back to copy) so releasing the lease never mutates the cache.
    func materialize(cachedOriginal: URL, to destination: URL) throws {
        try withLock {
            let directory = destination.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try? FileManager.default.removeItem(at: destination)
            do {
                try FileManager.default.copyItem(at: cachedOriginal, to: destination)
            } catch {
                let bytes = try Data(contentsOf: cachedOriginal)
                try writeProtected(bytes, to: destination)
            }
            #if os(iOS)
            try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: destination.path)
            #endif
        }
    }

    func retireAuthorization(connectionID: String, authorizationID: String) throws {
        guard let partition = Self.partitionName(connectionID: connectionID, authorizationID: authorizationID) else { return }
        try withLock {
            retiredPartitions.insert(partition)
            let dir = partitionDirectory(partition)
            if FileManager.default.fileExists(atPath: dir.path) {
                try FileManager.default.removeItem(at: dir)
            }
        }
    }

    func clearAll() throws {
        try withLock {
            clearEpoch += 1
            if FileManager.default.fileExists(atPath: root.path) {
                try FileManager.default.removeItem(at: root)
            }
        }
    }

    // MARK: - Internals

    private func withLock<T>(_ body: () throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body()
    }

    private func partitionDirectory(_ partition: String) -> URL {
        root.appendingPathComponent(partition, isDirectory: true)
    }

    private func entryDirectory(partition: String, key: String) -> URL {
        partitionDirectory(partition).appendingPathComponent("r-" + key, isDirectory: true)
    }

    private func iconDirectory(partition: String, key: String) -> URL {
        partitionDirectory(partition).appendingPathComponent("i-" + key, isDirectory: true)
    }

    private func ensureProtectedDirectory(_ dir: URL) throws {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        #if os(iOS)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutable = dir
        try? mutable.setResourceValues(values)
        #endif
    }

    private func writeProtected(_ data: Data, to url: URL) throws {
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtection])
        #else
        try data.write(to: url, options: [.atomic])
        #endif
    }

    private func pruneLocked() {
        guard let partitions = try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) else { return }
        struct Record { let url: URL; let accessedAt: TimeInterval; let bytes: Int64 }
        var records: [Record] = []
        var totalBytes: Int64 = 0
        for part in partitions {
            guard let items = try? FileManager.default.contentsOfDirectory(at: part, includingPropertiesForKeys: [.contentModificationDateKey], options: []) else { continue }
            for item in items {
                let name = item.lastPathComponent
                if name.hasPrefix(".tmp-") {
                    try? FileManager.default.removeItem(at: item)
                    continue
                }
                let metaURL = item.appendingPathComponent("meta.json")
                if let raw = try? Data(contentsOf: metaURL),
                   let obj = try? JSONSerialization.jsonObject(with: raw) as? [String: Any],
                   let accessed = (obj["accessedAt"] as? NSNumber)?.doubleValue,
                   let bytes = (obj["storedBytes"] as? NSNumber)?.int64Value, bytes >= 0 {
                    records.append(Record(url: item, accessedAt: accessed, bytes: bytes))
                    totalBytes += bytes
                } else {
                    try? FileManager.default.removeItem(at: item)
                }
            }
        }
        guard records.count > maxEntries || totalBytes > maxBytes else { return }
        records.sort { $0.accessedAt < $1.accessedAt }
        var remainingCount = records.count
        var remainingBytes = totalBytes
        for record in records {
            if remainingCount <= maxEntries && remainingBytes <= maxBytes { break }
            try? FileManager.default.removeItem(at: record.url)
            remainingCount -= 1
            remainingBytes -= record.bytes
        }
    }

    private static func sha256Hex(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
