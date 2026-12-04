import CryptoKit
import Foundation
import NativeShell

actor DraftStorage {
    private let directory: URL
    private let maxBytes = 5 * 1024 * 1024

    init(directory: URL) { self.directory = directory }

    @MainActor static func install(on app: NshAppView) {
        let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("drafts-v1", isDirectory: true)
        let store = DraftStorage(directory: directory)
        app.handle("draftStorage.read") { input async throws -> Any? in
            let (key, _) = try arguments(input, writing: false)
            do { return try await store.read(key).map { $0 as Any } ?? NSNull() }
            catch { throw NativeFailure.message("draft_storage_read_failed") }
        }
        app.handle("draftStorage.write") { input async throws -> Any? in
            let (key, value) = try arguments(input, writing: true)
            guard let value else { throw NativeFailure.message("draft_storage_invalid_request") }
            do { try await store.write(key, value); return true }
            catch { throw NativeFailure.message("draft_storage_write_failed") }
        }
        app.params["draftStorage"] = true
    }

    private static func arguments(_ input: Any?, writing: Bool) throws -> (String, String?) {
        guard let args = input as? [String: Any], Set(args.keys) == (writing ? ["key", "value"] : ["key"]),
              let key = args["key"] as? String, key.utf8.count <= 128 * 1024,
              key.hasPrefix("nsh:chat-draft:v1:") || key.hasPrefix("nsh:new-session:v1:") else {
            throw NativeFailure.message("draft_storage_invalid_request")
        }
        return (key, args["value"] as? String)
    }

    private func file(_ key: String) -> URL {
        let name = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(name + ".json")
    }

    private func read(_ key: String) throws -> String? {
        do {
            return try String(contentsOf: file(key), encoding: .utf8)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return nil
        }
    }

    private func write(_ key: String, _ value: String) throws {
        let data = Data(value.utf8)
        guard data.count <= maxBytes else { throw NativeFailure.message("draft_storage_invalid_request") }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try data.write(to: file(key), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}
