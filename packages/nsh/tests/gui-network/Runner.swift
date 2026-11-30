import Foundation

@MainActor private final class Harness {
    let leases = GuiNetworkLeases()
    var current = UUID()
    var first: GuiNetworkLease?
    var second: GuiNetworkLease?

    func acquire(origin: URL, directPort: UInt16, late: Bool = false) async throws -> GuiNetworkLease {
        let generation = current
        let direct = GuiNetworkWire.Target(host: "127.0.0.1", port: directPort)!
        return try await leases.acquire(direct: [direct], current: { self.current == generation }, open: {
            var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
            parts.scheme = "ws"
            parts.path = GuiNetworkWire.path
            var request = URLRequest(url: parts.url!)
            request.setValue(origin.absoluteString, forHTTPHeaderField: "Origin")
            let socket = GuiNetworkWire.directSocket(request)
            if late {
                _ = try await socket.receive()
                print("late-start")
                await withCheckedContinuation { reply in
                    DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) { reply.resume() }
                }
            }
            return socket
        })
    }
}

@main struct Runner {
    @MainActor static func main() async throws {
        setbuf(stdout, nil)
        try checkReady()
        let arguments = CommandLine.arguments
        let origin = URL(string: arguments[1])!
        let directPort = UInt16(arguments[2])!
        let harness = Harness()
        let first = try await harness.acquire(origin: origin, directPort: directPort, late: arguments.contains("late"))
        harness.first = first
        harness.second = try await harness.acquire(origin: origin, directPort: directPort)
        precondition(first.port == harness.second?.port)
        print("port \(first.port!)")
        let commands = AsyncStream<String> { reply in
            DispatchQueue.global().async {
                while let line = readLine() { reply.yield(line) }
                reply.finish()
            }
        }
        for await command in commands {
            switch command {
            case "release-first":
                harness.first?.release(); harness.first = nil
                print("released first")
            case "release-last":
                harness.second?.release(); harness.second = nil
                print("released last")
            case "rotate":
                harness.current = UUID()
                harness.leases.revoke()
                precondition(harness.first?.port == nil && harness.second?.port == nil)
                harness.first = try await harness.acquire(origin: origin, directPort: directPort)
                print("port \(harness.first!.port!)")
            default:
                harness.leases.revoke()
                return
            }
        }
        harness.leases.revoke()
    }

    private static func checkReady() throws {
        let oldHost = try GuiNetworkWire.ready(.text(#"{"type":"ready","version":1}"#))
        let origin = try GuiNetworkWire.ready(.text(#"{"type":"ready","version":1,"httpOrigin":"http://localhost:8080/"}"#))
        precondition(oldHost == nil && origin == "http://localhost:8080")
        for bad in ["http://localhost", "http://localhost:0", "http://localhost:08080", "http://localhost:65536", "http://localhost:8080/#",
                    "http://localhost:8080/path", "http://127.0.0.1:8080", "http://user@localhost:8080", "https://localhost:8080"] {
            let frame = GuiNetworkWire.control("ready", fields: ["version": 1, "httpOrigin": bad])
            do { _ = try GuiNetworkWire.ready(frame); preconditionFailure("invalid ready origin accepted") }
            catch let error as URLError { precondition(error.code == .badServerResponse) }
        }
    }
}
