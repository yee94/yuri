import Foundation
#if canImport(ActivityKit) && os(iOS)
import ActivityKit
#endif

enum YuriLiveActivityError: LocalizedError {
    case sessionIdRequired
    case startedAtRequired
    case statusInvalid
    case eventVersionRequired
    case updatedAtRequired
    case unsupported
    case disabled
    case requestFailed(String)

    var errorDescription: String? {
        switch self {
        case .sessionIdRequired:
            return "sessionId is required"
        case .startedAtRequired:
            return "startedAt is required"
        case .statusInvalid:
            return "status is invalid"
        case .eventVersionRequired:
            return "eventVersion is required"
        case .updatedAtRequired:
            return "updatedAt is required"
        case .unsupported:
            return "Live Activities are not supported"
        case .disabled:
            return "Live Activities are disabled"
        case .requestFailed(let message):
            return message
        }
    }
}

struct YuriLiveActivityItem: Codable {
    let sessionId: String
    let title: String
    let status: String
    let startedAt: Double
    let endedAt: Double?
}

struct YuriLiveActivityRequest: Decodable {
    let sessionId: String
    let startedAt: Double?
    let status: String
    let eventVersion: Int
    let updatedAt: Double
    let endedAt: Double?
    let dismissalSeconds: Double?
    let title: String?
    let workingCount: Int?
    let items: [YuriLiveActivityItem]?

    static let allowedStatuses: Set<String> = [
        "working", "tool", "retry", "input", "permission", "stale", "complete", "error",
    ]

    func validate(requireStartedAt: Bool) throws {
        if sessionId.isEmpty {
            throw YuriLiveActivityError.sessionIdRequired
        }
        if requireStartedAt {
            guard let startedAt, startedAt.isFinite else {
                throw YuriLiveActivityError.startedAtRequired
            }
        }
        if !Self.allowedStatuses.contains(status) {
            throw YuriLiveActivityError.statusInvalid
        }
        guard updatedAt.isFinite else {
            throw YuriLiveActivityError.updatedAtRequired
        }
        if let endedAt, !endedAt.isFinite {
            throw YuriLiveActivityError.updatedAtRequired
        }
    }
}

enum YuriLiveActivityManager {
    static let staleInterval: TimeInterval = 20 * 60
    static let successDismissal: TimeInterval = 15 * 60
    static let errorDismissal: TimeInterval = 60 * 60

    typealias PushTokenListener = (_ activityId: String, _ sessionId: String, _ token: String) -> Void
    typealias StateListener = (_ activityId: String, _ sessionId: String, _ dismissed: Bool) -> Void

    /// Process-scoped: a user-dismissed Activity is not rebuilt for the same task.
    private static var dismissedSessionIDs = Set<String>()
    private static var trackedSessionIDs = Set<String>()
    private static var pushTokenTasks: [String: Task<Void, Never>] = [:]
    private static var activityStateTasks: [String: Task<Void, Never>] = [:]
    private static var pushTokenListener: PushTokenListener?
    private static var stateListener: StateListener?

    static func setPushTokenListener(_ listener: PushTokenListener?) {
        pushTokenListener = listener
    }

    static func setStateListener(_ listener: StateListener?) {
        stateListener = listener
    }

    static func clearDismissal(for sessionId: String) {
        clearTask(for: sessionId)
    }

    static func retireScopedActivities(except sessionId: String?) async {
        #if canImport(ActivityKit) && os(iOS)
        if #available(iOS 17.0, *) {
            for activity in Activity<YuriActivityAttributes>.activities
                where activity.attributes.sessionID.hasPrefix("live.") && activity.attributes.sessionID != sessionId {
                await endImmediately(activity)
                clearTask(for: activity.attributes.sessionID)
            }
        }
        #endif
    }

    /// Millisecond timestamps (e.g. 1_700_000_000_000) must replace a recovered small counter.
    static func shouldApply(eventVersion: Int, onto current: Int) -> Bool {
        eventVersion > current
    }

    static func isSupported() -> Bool {
        #if canImport(ActivityKit) && os(iOS)
        if #available(iOS 17.0, *) {
            return ActivityAuthorizationInfo().areActivitiesEnabled
        }
        #endif
        return false
    }

    static func activeID(for sessionId: String) -> String? {
        #if canImport(ActivityKit) && os(iOS)
        if #available(iOS 17.0, *) {
            return matchingActivities(sessionId: sessionId).first {
                $0.activityState == .active || $0.activityState == .stale
            }?.id
        }
        #endif
        return nil
    }

    static func start(_ request: YuriLiveActivityRequest, pushEnabled: Bool = true) async throws -> String? {
        try request.validate(requireStartedAt: true)
        try Self.requireRuntimeSupport()
        #if canImport(ActivityKit) && os(iOS)
        if #available(iOS 17.0, *) {
            return try await startAvailable(request, pushEnabled: pushEnabled)
        }
        #endif
        throw YuriLiveActivityError.unsupported
    }

    static func update(_ request: YuriLiveActivityRequest) async throws {
        try request.validate(requireStartedAt: false)
        try Self.requireOSSupport()
        #if canImport(ActivityKit) && os(iOS)
        if #available(iOS 17.0, *) {
            await updateAvailable(request)
            return
        }
        #endif
        throw YuriLiveActivityError.unsupported
    }

    static func end(_ request: YuriLiveActivityRequest) async throws {
        try request.validate(requireStartedAt: false)
        try Self.requireOSSupport()
        #if canImport(ActivityKit) && os(iOS)
        if #available(iOS 17.0, *) {
            await endAvailable(request)
            return
        }
        #endif
        throw YuriLiveActivityError.unsupported
    }

    private static func requireOSSupport() throws {
        #if canImport(ActivityKit) && os(iOS)
        if #available(iOS 17.0, *) {
            return
        }
        #endif
        throw YuriLiveActivityError.unsupported
    }

    private static func requireRuntimeSupport() throws {
        try requireOSSupport()
        #if canImport(ActivityKit) && os(iOS)
        if #available(iOS 17.0, *) {
            if ActivityAuthorizationInfo().areActivitiesEnabled {
                return
            }
            throw YuriLiveActivityError.disabled
        }
        #endif
        throw YuriLiveActivityError.unsupported
    }

    private static func track(_ sessionId: String) {
        trackedSessionIDs.insert(sessionId)
        dismissedSessionIDs.remove(sessionId)
    }

    private static func markDismissed(_ sessionId: String) {
        dismissedSessionIDs.insert(sessionId)
        trackedSessionIDs.remove(sessionId)
    }

    private static func clearTask(for sessionId: String) {
        dismissedSessionIDs.remove(sessionId)
        trackedSessionIDs.remove(sessionId)
    }
}

#if canImport(ActivityKit) && os(iOS)
@available(iOS 17.0, *)
private extension YuriLiveActivityManager {
    static func startAvailable(_ request: YuriLiveActivityRequest, pushEnabled: Bool) async throws -> String? {
        let activities = Activity<YuriActivityAttributes>.activities
        var reusable: [Activity<YuriActivityAttributes>] = []

        for activity in activities {
            switch activity.activityState {
            case .active, .stale:
                if request.sessionId.hasPrefix("live.") && activity.attributes.sessionID != request.sessionId {
                    await endImmediately(activity)
                    clearTask(for: activity.attributes.sessionID)
                } else {
                    reusable.append(activity)
                }
            case .ended, .dismissed, .pending:
                await endImmediately(activity)
                clearTask(for: activity.attributes.sessionID)
            @unknown default:
                await endImmediately(activity)
                clearTask(for: activity.attributes.sessionID)
            }
        }
        for extra in reusable.dropFirst() {
            await endImmediately(extra)
            clearTask(for: extra.attributes.sessionID)
        }

        if let existing = reusable.first {
            if shouldApply(eventVersion: request.eventVersion, onto: existing.content.state.eventVersion) {
                await existing.update(makeContent(request))
            }
            track(request.sessionId)
            ensurePushTokenUpdates(for: existing)
            return existing.id
        }

        if dismissedSessionIDs.contains(request.sessionId) || trackedSessionIDs.contains(request.sessionId) {
            markDismissed(request.sessionId)
            return nil
        }

        do {
            let attributes = YuriActivityAttributes(
                sessionID: request.sessionId,
                startedAt: request.startedAt ?? 0
            )
            let activity = try Activity.request(
                attributes: attributes,
                content: makeContent(request),
                pushType: pushEnabled ? .token : nil
            )
            track(request.sessionId)
            ensurePushTokenUpdates(for: activity)
            return activity.id
        } catch {
            throw YuriLiveActivityError.requestFailed(error.localizedDescription)
        }
    }

    static func matchingActivities(sessionId: String) -> [Activity<YuriActivityAttributes>] {
        let activities = Activity<YuriActivityAttributes>.activities
        let exact = activities.filter { $0.attributes.sessionID == sessionId }
        return exact.isEmpty && !sessionId.hasPrefix("live.") ? activities : exact
    }

    static func updateAvailable(_ request: YuriLiveActivityRequest) async {
        let matching = matchingActivities(sessionId: request.sessionId)
        guard let existing = matching.first else {
            if trackedSessionIDs.contains(request.sessionId) {
                markDismissed(request.sessionId)
            }
            return
        }
        for extra in matching.dropFirst() {
            await endImmediately(extra)
        }
        ensurePushTokenUpdates(for: existing)
        guard shouldApply(eventVersion: request.eventVersion, onto: existing.content.state.eventVersion) else {
            return
        }
        await existing.update(makeContent(request))
        track(request.sessionId)
    }

    static func endAvailable(_ request: YuriLiveActivityRequest) async {
        let matching = matchingActivities(sessionId: request.sessionId)
        guard let existing = matching.first else {
            clearTask(for: request.sessionId)
            return
        }
        for extra in matching.dropFirst() {
            await endImmediately(extra)
        }
        guard shouldApply(eventVersion: request.eventVersion, onto: existing.content.state.eventVersion) else {
            return
        }
        cancelPushTokenTask(for: existing.id)
        await existing.end(makeContent(request), dismissalPolicy: dismissalPolicy(for: request))
        clearTask(for: request.sessionId)
    }

    static func makeContent(
        _ request: YuriLiveActivityRequest
    ) -> ActivityContent<YuriActivityAttributes.ContentState> {
        let items = request.items?.map { item in
            YuriActivityAttributes.SessionItem(
                sessionID: item.sessionId,
                title: item.title,
                status: item.status,
                startedAt: item.startedAt,
                endedAt: item.endedAt
            )
        }
        let state = YuriActivityAttributes.ContentState(
            status: request.status,
            eventVersion: request.eventVersion,
            updatedAt: request.updatedAt,
            endedAt: request.endedAt,
            title: request.title,
            workingCount: request.workingCount,
            items: items
        )
        let staleDate = Date(timeIntervalSince1970: request.updatedAt + staleInterval)
        return ActivityContent(state: state, staleDate: staleDate)
    }

    static func dismissalPolicy(
        for request: YuriLiveActivityRequest
    ) -> ActivityUIDismissalPolicy {
        if let dismissalSeconds = request.dismissalSeconds {
            if dismissalSeconds <= 0 {
                return .immediate
            }
            return .after(Date().addingTimeInterval(dismissalSeconds))
        }
        if request.status == "error" {
            return .after(Date().addingTimeInterval(errorDismissal))
        }
        return .after(Date().addingTimeInterval(successDismissal))
    }

    static func endImmediately(_ activity: Activity<YuriActivityAttributes>) async {
        cancelPushTokenTask(for: activity.id)
        let content = ActivityContent(
            state: activity.content.state,
            staleDate: activity.content.staleDate
        )
        await activity.end(content, dismissalPolicy: .immediate)
    }

    static func ensurePushTokenUpdates(for activity: Activity<YuriActivityAttributes>) {
        let activityId = activity.id
        if pushTokenTasks[activityId] != nil {
            return
        }
        let sessionId = activity.attributes.sessionID
        if let token = activity.pushToken {
            emitPushToken(activityId: activityId, sessionId: sessionId, token: hexString(from: token))
        }
        pushTokenTasks[activityId] = Task {
            for await pushToken in activity.pushTokenUpdates {
                if Task.isCancelled { break }
                emitPushToken(
                    activityId: activityId,
                    sessionId: sessionId,
                    token: hexString(from: pushToken)
                )
            }
        }
        activityStateTasks[activityId] = Task {
            for await state in activity.activityStateUpdates {
                if Task.isCancelled { break }
                if state == .ended || state == .dismissed {
                    let dismissed = state == .dismissed
                    if dismissed { markDismissed(sessionId) }
                    else { clearTask(for: sessionId) }
                    cancelPushTokenTask(for: activityId)
                    emitActivityEnded(activityId: activityId, sessionId: sessionId, dismissed: dismissed)
                    break
                }
            }
        }
    }

    static func cancelPushTokenTask(for activityId: String) {
        pushTokenTasks[activityId]?.cancel()
        pushTokenTasks.removeValue(forKey: activityId)
        activityStateTasks.removeValue(forKey: activityId)?.cancel()
    }

    static func emitPushToken(activityId: String, sessionId: String, token: String) {
        guard !token.isEmpty else { return }
        let listener = pushTokenListener
        DispatchQueue.main.async {
            listener?(activityId, sessionId, token)
        }
    }

    static func emitActivityEnded(activityId: String, sessionId: String, dismissed: Bool) {
        let listener = stateListener
        DispatchQueue.main.async {
            listener?(activityId, sessionId, dismissed)
        }
    }

    static func hexString(from token: Data) -> String {
        token.map { String(format: "%02x", $0) }.joined()
    }
}
#endif
