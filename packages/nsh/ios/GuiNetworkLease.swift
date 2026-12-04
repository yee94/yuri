import Foundation

@MainActor final class GuiNetworkLease {
    private var releaseOwner: (() -> Void)?
    private(set) var port: UInt16?
    var onPortChanged: ((UInt16?) -> Void)?

    init(port: UInt16, release: @escaping () -> Void) {
        self.port = port
        releaseOwner = release
    }

    func update(_ port: UInt16?) {
        guard releaseOwner != nil, self.port != port else { return }
        self.port = port
        onPortChanged?(port)
    }

    func release() {
        let release = releaseOwner
        revoke()
        release?()
    }

    fileprivate func revoke() {
        guard releaseOwner != nil else { return }
        releaseOwner = nil
        port = nil
        onPortChanged?(nil)
        onPortChanged = nil
    }
}

@MainActor final class GuiNetworkLeases {
    private let webSocketAlias: GuiNetworkWire.LoopbackWebSocketAlias?
    private var gateway: GuiNetworkGateway?
    private var startup: Task<UInt16, Error>?
    private var port: UInt16?
    private var portRevision: UInt64 = 0
    private var pending: Set<UUID> = []
    private var owners: [UUID: GuiNetworkLease] = [:]

    init(webSocketAlias: GuiNetworkWire.LoopbackWebSocketAlias? = nil) {
        self.webSocketAlias = webSocketAlias
    }

    func acquire(direct: Set<GuiNetworkWire.Target>, current: @escaping () -> Bool, open: @escaping GuiNetworkGateway.Open) async throws -> GuiNetworkLease {
        try Task.checkCancellation()
        guard current() else { throw CancellationError() }
        let id = UUID()
        pending.insert(id)
        let active: GuiNetworkGateway
        if let gateway { active = gateway }
        else {
            active = GuiNetworkGateway(direct: direct, webSocketAlias: webSocketAlias, open: open)
            gateway = active
            startup = Task { [weak self, weak active] in
                guard let active else { throw CancellationError() }
                let firstPort = try await active.start { [weak self, weak active] revision, port in
                    Task { @MainActor in
                        guard let self, let active, self.gateway === active, current(), revision > self.portRevision else { return }
                        self.portRevision = revision
                        self.port = port
                        for owner in self.owners.values { owner.update(port) }
                    }
                }
                guard let self, self.gateway === active, current() else { throw CancellationError() }
                if self.portRevision == 0 { self.port = firstPort }
                return firstPort
            }
        }
        return try await withTaskCancellationHandler(operation: {
            defer { if pending.remove(id) != nil { stopIfEmpty() } }
            if let startup { _ = try await startup.value }
            try Task.checkCancellation()
            guard gateway === active, current(), let port, pending.contains(id) else { throw CancellationError() }
            self.startup = nil
            let lease = GuiNetworkLease(port: port) { [weak self] in
                self?.owners.removeValue(forKey: id)
                self?.stopIfEmpty()
            }
            owners[id] = lease
            return lease
        }, onCancel: { [weak self] in
            Task { @MainActor in
                guard let self, self.pending.remove(id) != nil else { return }
                self.stopIfEmpty()
            }
        })
    }

    private func stopIfEmpty() {
        if pending.isEmpty, owners.isEmpty { revoke() }
    }

    func revoke() {
        let old = gateway; gateway = nil
        old?.stop()
        startup?.cancel(); startup = nil
        port = nil
        portRevision = 0
        pending.removeAll()
        let previous = owners; owners.removeAll()
        for owner in previous.values { owner.revoke() }
    }
}
