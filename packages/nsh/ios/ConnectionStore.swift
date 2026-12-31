import Foundation
import Security

struct RelayConfiguration: Codable, Equatable {
    let relayUrl: String
    let serverId: String
    let hostEncPubJwk: [String: String]
    var scope: String { relayUrl + "\n" + serverId }
    static func canonicalAddress(_ value: String) throws -> String {
        guard var components = URLComponents(string: value),
              ["ws", "wss"].contains(components.scheme?.lowercased() ?? ""),
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              components.port == nil || (1...65535).contains(components.port!),
              !value.contains("\\"), !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { throw ConnectionEditorFailure.invalid }
        components.scheme = components.scheme?.lowercased(); components.host = host.lowercased()
        if (components.scheme == "wss" && components.port == 443) || (components.scheme == "ws" && components.port == 80) { components.port = nil }
        guard let address = components.string, components.url != nil else { throw ConnectionEditorFailure.invalid }
        return address
    }
}

struct SavedConnection: Codable {
    let id: String
    var label: String
    let url: URL
    let token: String
    var lastUsedAt: Double
    var relay: RelayConfiguration? = nil
    var editorVersion: String? = nil
    /// Durable credential authorization generation. Missing legacy values remain
    /// unknown; ordinary metadata edits never manufacture a cold-restore proof.
    var authorizationID: String? = nil
    var transportID: String? = nil
    var publicValue: [String: Any] {
        var value: [String: Any] = ["id": id, "label": label, "url": relay?.relayUrl ?? url.absoluteString, "transport": relay == nil ? "direct" : "relay", "lastUsedAt": lastUsedAt]
        if let authorizationID { value["authorizationID"] = authorizationID }
        if let transportID { value["transportID"] = transportID }
        return value
    }
    var editorValue: [String: Any] {
        var value = publicValue
        value["version"] = editorVersion ?? "legacy"
        return value
    }
}

enum NativeFailure: LocalizedError {
    case message(String)
    var errorDescription: String? { if case .message(let value) = self { return value }; return nil }
}

/// No saved Host credentials are consulted by the mobile runtime.
@MainActor final class ConnectionStore {
    private typealias State = ConnectionEditorRecords
    private var state: State
    // Tandem owns mobile identity. Do not open or mutate the pre-swarm Keychain records.
    init() throws { state = State() }
    var selected: SavedConnection? { state.connections.first { $0.id == state.selected } }
    /// Reconstitute only the exact original attachment authorization. Selection
    /// and metadata edits do not grant a replacement credential this authority.
    func attachmentConnection(connectionID: String, transportID: String, authorizationID: String, version: String) throws -> SavedConnection {
        guard let connection = state.connections.first(where: { $0.id == connectionID && $0.transportID == transportID && $0.authorizationID == authorizationID && $0.editorVersion == version }) else { throw NativeFailure.message("attachment_original_authorization_unavailable") }
        return connection
    }
    var snapshot: [String: Any] {
        ["connections": state.connections.sorted { $0.lastUsedAt > $1.lastUsedAt }.map(\.publicValue), "selected": state.selected as Any? ?? NSNull()]
    }
    func remove(_ id: String) throws {
        guard state.connections.contains(where: { $0.id == id }) else { return }
        var next = state
        next.connections.removeAll { $0.id == id }
        if next.selected == id { next.selected = nil }
        try state.commit(next, persist: { _ in })
    }
    /// Native cleanup only; never expose these identities as JS mutation authority.
    var pendingAuthorizationRetirements: [AuthorizationRetirement] { state.pendingAuthorizationRetirements }
    /// Call only after NotificationBridge successfully retires this exact pair.
    func acknowledgeAuthorizationRetirement(connectionID: String, authorizationID: String) throws {
        let retired = try AuthorizationRetirement(connectionID: connectionID, authorizationID: authorizationID)
        guard state.pendingAuthorizationRetirements.contains(retired) else { return }
        let next = state
        try state.commit(next, acknowledging: retired, persist: { _ in })
    }
}
