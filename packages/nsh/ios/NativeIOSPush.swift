import NativeShell
import UIKit
import UserNotifications

@MainActor final class NativeIOSPush {
    private struct Destination {
        let receipt = UUID().uuidString
        let binding: String
        let kind: String
        let id: String
        let projectID: String?
    }

    private weak var app: NshAppView?
    private weak var runtime: RuntimeBridge?
    private var alert = NativeNotificationAPNSRegistration()
    private var retiredAlerts: [String: NativeNotificationAPNSRegistration] = [:]
    private var awaitingAlertCallback: NativeNotificationAPNSRegistration?
    private var alertKey: String?
    private var alertWork: Task<Void, Never>?
    private var retiring = false
    private var destination: Destination?
    private var activityToken: (id: String, token: String)?
    private var activityBinding: String?
    private var activityItems: [[String: Any]] = []
    private var activityVersion = 0
    private var hostOwnedActivityID: String?
    private var activityRegistration: Task<Void, Never>?

    static var signedForPush: Bool { Bundle.main.object(forInfoDictionaryKey: "YuriAPNSEnvironment") is String }
    var alertAccepted: Bool {
        guard let current = try? runtime?.iosPushTransport() else { return false }
        return alert.state == .hostAccepted && alertKey?.hasPrefix(current.binding + ".") == true
    }

    init(app: NshAppView, runtime: RuntimeBridge) {
        self.app = app
        self.runtime = runtime
        app.handle("notification.external.peek") { [weak self] _ async throws -> Any? in
            guard let self, let target = self.destination,
                  let transport = try? self.runtime?.iosPushTransport(), transport.binding == target.binding else { return nil }
            var value = ["receipt": target.receipt, "kind": target.kind, "id": target.id]
            value["projectID"] = target.projectID
            return value
        }
        app.handle("notification.external.take") { [weak self] input async throws -> Any? in
            guard let self, let target = self.destination,
                  let receipt = (input as? [String: Any])?["receipt"] as? String, receipt == target.receipt,
                  let transport = try? self.runtime?.iosPushTransport(), transport.binding == target.binding else { return false }
            self.destination = nil
            return true
        }
        app.handle("liveActivity.command") { [weak self] input async throws -> Any? in
            guard let self else { throw CancellationError() }
            return try await self.activity(input)
        }
        YuriLiveActivityManager.setPushTokenListener { [weak self] id, scope, token in
            guard let self, let binding = self.activityBinding, scope == "live.\(binding)" else { return }
            self.activityToken = (id, token)
            self.registerActivity()
        }
        YuriLiveActivityManager.setStateListener { [weak self] id, scope, dismissed in
            guard let self, let binding = self.activityBinding, scope == "live.\(binding)" else { return }
            let token = self.activityToken?.id == id ? self.activityToken?.token : nil
            if self.hostOwnedActivityID == id { self.hostOwnedActivityID = nil }
            if self.activityToken?.id == id { self.activityToken = nil }
            if dismissed, let token, let transport = try? self.runtime?.iosPushTransport(), transport.binding == binding {
                Task { @MainActor in
                    _ = try? await transport.request("DELETE", "/api/push/live-activity-token", ["token": token])
                }
            }
        }
    }

    func configure(_ value: NativeNotificationConfiguration) {
        guard !retiring, Self.signedForPush, let transport = try? runtime?.iosPushTransport() else { return }
        let binding = transport.binding
        let prior = alertWork
        alertWork = Task { @MainActor [weak self] in
            await prior?.value
            guard let self, transport.current() else { return }
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            guard transport.current() else { return }
            let enabled = value.enabled && [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus)
            let key = "\(binding).\(value.language)"
            if let previous = self.retiredAlerts[binding], await previous.cancel() { self.retiredAlerts.removeValue(forKey: binding) }
            guard transport.current(), self.retiredAlerts[binding] == nil else { return }
            if enabled, self.alertKey == key, self.alert.state == .hostAccepted || self.alert.state == .awaitingOS { return }
            if self.alertKey != nil {
                guard await self.alert.cancel() else { return }
                self.alertKey = nil
            }
            guard enabled, self.awaitingAlertCallback == nil, let bundleID = Bundle.main.bundleIdentifier, transport.current() else { return }
            let selected = { [weak self] in
                guard let current = try? self?.runtime?.iosPushTransport(), current.binding == binding else { return false }
                return current.current()
            }
            let context = NativeNotificationAPNSRegistration.Context(hostID: transport.hostID, bundleID: bundleID,
                locale: value.language, verifiedPushConfiguration: true, isCurrent: selected, request: { [weak self] method, path, body in
                    guard let current = try self?.runtime?.iosPushTransport(), current.binding == binding else { throw CancellationError() }
                    return try await current.request(method, path, body)
                }, routeBinding: binding)
            if self.alert.begin(context) {
                self.alertKey = key
                self.awaitingAlertCallback = self.alert
                UIApplication.shared.registerForRemoteNotifications()
            }
        }
    }

    func registered(_ token: Data) {
        guard let owner = awaitingAlertCallback else { return }
        awaitingAlertCallback = nil
        Task {
            await owner.didRegister(token)
            app?.send("notification.status", [:])
        }
    }
    func registrationFailed() {
        awaitingAlertCallback?.didFailToRegister()
        awaitingAlertCallback = nil
    }

    func retireSelection() async {
        guard !retiring else { return }
        retiring = true
        defer { retiring = false }
        let transport = try? runtime?.iosPushTransport()
        await alertWork?.value
        if !(await alert.cancel()), let transport { retiredAlerts[transport.binding] = alert }
        alert = NativeNotificationAPNSRegistration()
        alertKey = nil
        let registration = activityRegistration
        let token = activityToken?.token
        activityBinding = nil; activityToken = nil; activityItems = []; hostOwnedActivityID = nil
        await YuriLiveActivityManager.retireScopedActivities(except: nil)
        await registration?.value
        if let token, let transport {
            _ = try? await transport.request("DELETE", "/api/push/live-activity-token", ["token": token])
        }
    }

    func receiveRemote(_ response: UNNotificationResponse) -> Bool {
        let request = response.notification.request
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              request.trigger is UNPushNotificationTrigger else { return false }
        let data = request.content.userInfo
        guard let binding = data["routeBinding"] as? String else { return false }
        if let id = data["taskID"] as? String, let projectID = data["projectID"] as? String {
            return queue(binding, "schedule", id, projectID: projectID)
        }
        if let id = data["assistantID"] as? String { return queue(binding, "assistant", id) }
        if let id = data["sessionId"] as? String { return queue(binding, "session", id) }
        return false
    }

    func resumeForeground() {
        guard destination != nil else { return }
        app?.send("notification.external.available", [:])
    }

    func receiveActivity(_ url: URL) -> Bool {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false), parts.scheme?.lowercased() == "yuri-nsh",
              parts.host?.lowercased() == "activity", parts.fragment == nil, parts.user == nil, parts.password == nil, parts.port == nil,
              let query = parts.queryItems, query.count == 1, query[0].name == "binding", let binding = query[0].value else { return false }
        return queue(binding, "session", String(parts.path.dropFirst()))
    }

    private func queue(_ binding: String, _ kind: String, _ id: String, projectID: String? = nil) -> Bool {
        guard binding.range(of: #"\A[0-9a-f]{64}\z"#, options: .regularExpression) != nil,
              NativeNotificationPolicy.identifier(id), id != "live",
              projectID.map(NativeNotificationPolicy.identifier) ?? true else { return false }
        destination = Destination(binding: binding, kind: kind, id: id, projectID: projectID)
        app?.send("notification.external.available", [:])
        return true
    }

    private func activity(_ input: Any?) async throws -> Any? {
        guard var payload = input as? [String: Any], let command = payload.removeValue(forKey: "command") as? String else { throw NativeNotificationFailure.invalid }
        if command == "supported" {
            let installed = Bundle.main.object(forInfoDictionaryKey: "NSSupportsLiveActivities") as? Bool == true
            return ["supported": installed && YuriLiveActivityManager.isSupported()]
        }
        guard !retiring, let runtime, let expected = payload.removeValue(forKey: "expectedHost") else { throw CancellationError() }
        let transport = try runtime.iosPushTransport(expectedHost: RuntimeHostScope(expected))
        let binding = transport.binding
        let sessionId = "live.\(binding)"
        payload["sessionId"] = sessionId
        let request = try JSONDecoder().decode(YuriLiveActivityRequest.self, from: JSONSerialization.data(withJSONObject: payload))
        let items = payload["items"] as? [[String: Any]] ?? []
        guard items.count <= 4, (request.items ?? []).allSatisfy({ NativeNotificationPolicy.identifier($0.sessionId) && $0.title.utf16.count <= 80 && YuriLiveActivityRequest.allowedStatuses.contains($0.status) && $0.startedAt.isFinite && ($0.endedAt?.isFinite ?? true) }) else { throw NativeNotificationFailure.invalid }
        if activityBinding != binding {
            await YuriLiveActivityManager.retireScopedActivities(except: sessionId)
            guard transport.current() else { throw CancellationError() }
            activityToken = nil; activityBinding = binding; hostOwnedActivityID = nil
        }
        switch command {
        case "start":
            if let id = hostOwnedActivityID, YuriLiveActivityManager.activeID(for: sessionId) == id {
                return ["activityId": id]
            }
            hostOwnedActivityID = nil
            let id = try await YuriLiveActivityManager.start(request, pushEnabled: Self.signedForPush)
            guard transport.current() else { throw CancellationError() }
            if activityToken?.id != id { activityToken = nil }
            activityItems = items; activityVersion = request.eventVersion; registerActivity()
            return ["activityId": id as Any? ?? NSNull()]
        case "update":
            if hostOwnedActivityID != nil { return nil }
            try await YuriLiveActivityManager.update(request)
            guard transport.current() else { throw CancellationError() }
            activityItems = items; activityVersion = request.eventVersion; registerActivity()
        case "end":
            if hostOwnedActivityID != nil {
                YuriLiveActivityManager.clearDismissal(for: sessionId)
                if YuriLiveActivityManager.activeID(for: sessionId) == nil {
                    hostOwnedActivityID = nil
                }
                return nil
            }
            try await YuriLiveActivityManager.end(request)
            guard transport.current() else { throw CancellationError() }
            let token = activityToken?.token
            activityToken = nil
            await activityRegistration?.value
            if let token { _ = try? await transport.request("DELETE", "/api/push/live-activity-token", ["token": token]) }
        default: throw NativeNotificationFailure.invalid
        }
        return nil
    }

    private func registerActivity() {
        guard !retiring, Self.signedForPush, let activityToken, !activityItems.isEmpty, let bundleID = Bundle.main.bundleIdentifier,
              let transport = try? runtime?.iosPushTransport(), activityBinding == transport.binding else { return }
        let previous = activityRegistration, items = activityItems, version = activityVersion
        activityRegistration = Task { @MainActor [weak self] in
            await previous?.value
            guard transport.current(), self?.activityToken?.token == activityToken.token else { return }
            guard let (status, response) = try? await transport.request("POST", "/api/push/live-activity-token", [
                "activityId": activityToken.id, "sessionId": "live", "token": activityToken.token, "bundleId": bundleID,
                "items": items, "eventVersion": version,
            ]), (200..<300).contains(status), (try? NativeNotificationPolicy.boolean(response["deliveryConfigured"])) == true,
                transport.current(), self?.activityToken?.token == activityToken.token else { return }
            self?.hostOwnedActivityID = activityToken.id
        }
    }
}
