import Foundation

/// In-memory deep-link gate and one-shot buffer shared by iOS cold/hot launches.
/// Never logs or persists links. Rejects legacy `connect` links and malformed `login` links,
/// while preserving valid `yuri://login?issuer=<64hex>&ticket=<64hex>` verbatim for TS confirmation.
struct DeepLinkInbox {
    static let maxLinkLength = 16384
    private static let loginPrefix = "yuri://login?"
    private static let loginTotalLength = 13 + 143 // "yuri://login?" + "issuer=<64>&ticket=<64>"

    private(set) var pendingLink: String?
    private(set) var visible = false
    private(set) var deepLinkReady = false

    static func isLowerHex64(_ value: Substring) -> Bool {
        guard value.count == 64 else { return false }
        for scalar in value.unicodeScalars {
            let v = scalar.value
            if !((v >= 48 && v <= 57) || (v >= 97 && v <= 102)) { return false }
        }
        return true
    }

    /// Strict parity with packages/ui/src/lib/tandemLogin.ts (`parseTandemLogin`).
    static func isValidLoginLink(_ raw: String) -> Bool {
        guard raw.count == loginTotalLength, raw.hasPrefix(loginPrefix) else { return false }
        let query = raw.dropFirst(loginPrefix.count)
        let parts = query.split(separator: "&", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return false }
        let first = parts[0]
        let second = parts[1]
        if first.hasPrefix("issuer=") && second.hasPrefix("ticket=") {
            return isLowerHex64(first.dropFirst(7)) && isLowerHex64(second.dropFirst(7))
        }
        if first.hasPrefix("ticket=") && second.hasPrefix("issuer=") {
            return isLowerHex64(first.dropFirst(7)) && isLowerHex64(second.dropFirst(7))
        }
        return false
    }

    private static func routeToken(for url: URL) -> String {
        if let host = url.host, !host.isEmpty {
            return host.lowercased()
        }
        let trimmed = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if let slash = trimmed.firstIndex(of: "/") {
            return String(trimmed[..<slash]).lowercased()
        }
        return trimmed.lowercased()
    }

    static func isAccepted(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw.count <= maxLinkLength,
              let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              !scheme.isEmpty, scheme != "http", scheme != "https" else {
            return false
        }
        let route = routeToken(for: url)
        if route == "connect" { return false }
        if route == "login" { return isValidLoginLink(raw) }
        return true
    }

    var pendingLinkIsLogin: Bool {
        guard let link = pendingLink else { return false }
        return Self.isValidLoginLink(link)
    }

    @discardableResult
    mutating func receive(_ raw: String) -> Bool {
        guard Self.isAccepted(raw) else { return false }
        pendingLink = raw
        return true
    }

    mutating func setVisible(_ value: Bool) {
        visible = value
    }

    mutating func markReady() {
        deepLinkReady = true
    }

    mutating func takeReady() -> String? {
        guard visible, deepLinkReady, let link = pendingLink else { return nil }
        pendingLink = nil
        return link
    }

    mutating func clearLogin() {
        if pendingLinkIsLogin {
            pendingLink = nil
        }
    }
}
