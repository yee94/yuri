import Foundation
import NativeShell

@main struct RuntimeRunner {
    @MainActor static func main() async throws {
        setbuf(stdout, nil)
        let configURL = URL(string: CommandLine.arguments[1])!
        let (data, _) = try await URLSession.shared.data(from: configURL)
        let config = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        let relay = CommandLine.arguments[3] == "relay" ? RelayConfiguration(relayUrl: config["relayUrl"] as! String,
            serverId: config["serverId"] as! String, hostEncPubJwk: config["hostEncPubJwk"] as! [String: String]) : nil
        let connection = try ConnectionStore()
        let url = relay == nil ? URL(string: config["origin"] as! String)! : URL(string: "https://relay.invalid")!
        try connection.save(url: url, token: config["credential"] as! String, label: "fixture", relay: relay)
        let runtime = RuntimeBridge(app: NshAppView(), store: connection)
        runtime.setForeground(true)
        defer { runtime.stop() }
        let expected = try RuntimeHostScope(runtime.snapshot["runtimeScope"])
        if relay != nil {
            let primary = try runtime.remoteDesktopTransport()
            let health = try await primary.capability()
            precondition(health.0 == 200)
        }
        let remote = CommandLine.arguments.count > 4 ? config["remoteTarget"] as? [String: Any] : nil
        let lease = try await runtime.acquireGuiNetwork(expectedHost: expected, remote: remote)
        print("port \(lease.port!)")
        await withCheckedContinuation { reply in DispatchQueue.global().async { _ = readLine(); reply.resume() } }
        runtime.setForeground(false)
        precondition(lease.port == nil)
        print("retired")
    }
}
