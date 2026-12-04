import CoreFoundation
import Foundation
import Network

enum GuiNetworkWire {
    static let path = "/api/gui-network/ws"
    static let chunk = 16 * 1024
    static let window = 128 * 1024
    static let streamLimit = 32

    enum Frame: Sendable {
        case text(String)
        case binary(Data)
    }

    struct Socket {
        let receive: () async throws -> Frame
        let send: (Frame) async throws -> Void
        let close: () -> Void
    }

    struct Target: Hashable {
        let host: String
        let port: UInt16

        init?(host: String, port: UInt16) {
            guard (1...253).contains(host.utf16.count), port != 0,
                  host.rangeOfCharacter(from: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "/\\@\0"))) == nil else { return nil }
            let bare = host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
            self.host = IPv6Address(bare)?.debugDescription ?? bare.lowercased()
            self.port = port
        }

        init?(_ url: URL) {
            guard let host = url.host, let scheme = url.scheme?.lowercased(),
                  ["https", "http", "wss", "ws"].contains(scheme),
                  let port = UInt16(exactly: url.port ?? (["https", "wss"].contains(scheme) ? 443 : 80)) else { return nil }
            self.init(host: host, port: port)
        }
    }

    struct LoopbackWebSocketAlias {
        let target: Target
        let address: Target
        private let originalAuthority: String
        private let aliasAuthority: String
        static let headerEnd = Data("\r\n\r\n".utf8)

        init?(url: URL) {
            guard url.scheme?.lowercased() == "http", let target = Target(url),
                  ["127.0.0.1", "::1"].contains(target.host),
                  let address = Target(host: "localhost", port: target.port) else { return nil }
            self.target = target
            self.address = address
            let suffix = target.port == 80 ? "" : ":\(target.port)"
            originalAuthority = (target.host == "::1" ? "[::1]" : target.host) + suffix
            aliasAuthority = "localhost" + suffix
        }

        func handshake(_ bytes: Data, header: Range<Data.Index>) -> Data? {
            guard let text = String(data: bytes[..<header.lowerBound], encoding: .utf8) else { return nil }
            var lines = text.components(separatedBy: "\r\n")
            guard lines.first?.hasPrefix("GET /") == true, lines.first?.hasSuffix(" HTTP/1.1") == true,
                  lines.contains(where: { $0.lowercased() == "upgrade: websocket" }) else { return nil }
            let hosts = lines.indices.filter { lines[$0].lowercased().hasPrefix("host:") }
            guard hosts.count == 1, let index = hosts.first,
                  lines[index].lowercased() == "host: \(aliasAuthority)" else { return nil }
            lines[index] = "Host: \(originalAuthority)"
            return Data(lines.joined(separator: "\r\n").utf8) + bytes[header.lowerBound...]
        }
    }

    static func integer(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        return Int(exactly: number.doubleValue)
    }

    static func object(_ text: String) throws -> [String: Any] {
        guard text.utf8.count <= chunk + 4,
              let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { throw URLError(.badServerResponse) }
        return object
    }

    static func ready(_ frame: Frame) throws -> String? {
        guard case .text(let text) = frame else { throw URLError(.badServerResponse) }
        let value = try object(text)
        guard value["type"] as? String == "ready", integer(value["version"]) == 1 else { throw URLError(.badServerResponse) }
        guard let raw = value["httpOrigin"] else { return nil }
        let prefix = "http://localhost:"
        guard let origin = raw as? String, origin.hasPrefix(prefix) else { throw URLError(.badServerResponse) }
        let address = origin.hasSuffix("/") ? String(origin.dropLast()) : origin
        guard let port = UInt16(address.dropFirst(prefix.count)), port > 0, address == prefix + String(port) else { throw URLError(.badServerResponse) }
        return address
    }

    static func control(_ type: String, id: UInt32? = nil, fields: [String: Any] = [:]) -> Frame {
        var value = fields
        value["type"] = type
        if let id { value["id"] = id }
        return .text(String(decoding: try! JSONSerialization.data(withJSONObject: value), as: UTF8.self))
    }

    static func binary(_ id: UInt32, _ body: Data) -> Frame {
        var networkID = id.bigEndian
        var data = withUnsafeBytes(of: &networkID) { Data($0) }
        data.append(body)
        return .binary(data)
    }
}

private final class GuiNetworkNoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

extension GuiNetworkWire {
    static func directSocket(_ request: URLRequest) -> Socket {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        let session = URLSession(configuration: configuration, delegate: GuiNetworkNoRedirect(), delegateQueue: nil)
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = chunk + 4
        task.resume()
        return Socket(receive: {
            switch try await task.receive() {
            case .string(let text): return .text(text)
            case .data(let bytes): return .binary(bytes)
            @unknown default: throw URLError(.badServerResponse)
            }
        }, send: { frame in
            switch frame {
            case .text(let text): try await task.send(.string(text))
            case .binary(let bytes): try await task.send(.data(bytes))
            }
        }, close: {
            task.cancel(with: .goingAway, reason: nil)
            session.invalidateAndCancel()
        })
    }
}
