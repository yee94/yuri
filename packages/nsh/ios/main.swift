import UIKit
import NativeShell
import CryptoKit

@MainActor final class AppDelegate: UIResponder, UIApplicationDelegate {
    weak var scene: YuriSceneDelegate?
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        NotificationLaunchDelegate.shared.install()
        let navigationAppearance = UINavigationBarAppearance()
        navigationAppearance.configureWithDefaultBackground()
        navigationAppearance.backgroundColor = .clear
        navigationAppearance.shadowColor = .clear
        let navigationBar = UINavigationBar.appearance()
        navigationBar.standardAppearance = navigationAppearance
        navigationBar.scrollEdgeAppearance = navigationAppearance
        navigationBar.compactAppearance = navigationAppearance
        navigationBar.compactScrollEdgeAppearance = navigationAppearance
        let tabAppearance = UITabBarAppearance()
        tabAppearance.configureWithDefaultBackground()
        tabAppearance.backgroundColor = .clear
        tabAppearance.shadowColor = .clear
        let tabBar = UITabBar.appearance()
        tabBar.standardAppearance = tabAppearance
        tabBar.scrollEdgeAppearance = tabAppearance
        return true
    }
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        scene?.controller?.iosPush?.registered(deviceToken)
    }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        scene?.controller?.iosPush?.registrationFailed()
    }
    func applicationWillTerminate(_ application: UIApplication) {
        scene?.controller?.shutdown()
    }
}

@MainActor @objc(YuriSceneDelegate) final class YuriSceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    var controller: YuriController? { window?.rootViewController as? YuriController }

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = YuriController()
        self.window = window
        (UIApplication.shared.delegate as? AppDelegate)?.scene = self
        window.makeKeyAndVisible()
        self.scene(scene, openURLContexts: options.urlContexts)
        if let response = options.notificationResponse { NotificationLaunchDelegate.shared.receive(response) }
    }

    func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
        for context in contexts { controller?.receive(context.url) }
    }
    @available(iOS 26.0, *)
    func windowScene(_ windowScene: UIWindowScene, didUpdateEffectiveGeometry previousEffectiveGeometry: UIWindowScene.Geometry) {
        (controller?.presentedViewController as? QRScanner)?.updatePreviewLayout()
    }
    func windowScene(_ windowScene: UIWindowScene, didUpdate previousCoordinateSpace: UICoordinateSpace, interfaceOrientation previousInterfaceOrientation: UIInterfaceOrientation, traitCollection previousTraitCollection: UITraitCollection) {
        if #unavailable(iOS 26.0) {
            (controller?.presentedViewController as? QRScanner)?.updatePreviewLayout()
        }
    }
    func sceneDidBecomeActive(_ scene: UIScene) {
        if NativeIOSPush.signedForPush { UIApplication.shared.applicationIconBadgeNumber = 0 }
    }
    func sceneDidEnterBackground(_ scene: UIScene) { controller?.suspendResourcePreview() }
    func sceneWillEnterForeground(_ scene: UIScene) { controller?.resumeRuntime() }
    func sceneDidDisconnect(_ scene: UIScene) {
        controller?.shutdown()
        window = nil
    }
}

@MainActor final class YuriController: UIViewController {
    let surface = NshAppView()
    private var bridge: RuntimeBridge?
    private var swarmBridge: SwarmNetworkBridge?
    private var attachments: AttachmentBridge?
    private var resources: ResourceBridge?
    private var resourceWebPreview: ResourceWebPreviewBridge?
    private var guiPluginPreview: GuiPluginPreviewBridge?
    private var guiPluginResources: GuiPluginPreviewResources?
    private var appearance: AppearanceBridge?
    private var speech: SpeechPlaybackBridge?
    private var systemSpeech: SystemSpeechBridge?
    private var recognition: VoiceRecognitionBridge?
    private var asrDirect: AsrDirectBridge?
    private var remoteDesktop: RemoteDesktopBridge?
    private var terminal: TerminalBridge?
    private var terminalPage: NativeTerminalPreview?
    private var scheduleDate: ScheduleDateBridge?
    private var diagnostics: DiagnosticsBridge?
    private var notifications: NotificationBridge?
    private(set) var iosPush: NativeIOSPush?
    private var passkeys: PasskeyBridge?
    private var shutdownTask: Task<Void, Never>?
    private weak var failureView: UIView?
    private var authorizationCacheCleanup: AuthorizationCacheCleanupBridge?
    private var deepLinkInbox = DeepLinkInbox()
    private var lastPageOrientations: UIInterfaceOrientationMask?
    private var orientationBeforeLock: UIInterfaceOrientation?
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        // Host typography percentages are resolved in TSX. Keep the native baseline across Host changes.
        surface.fontScale = 1.06
        surface.onError = { [weak self] _ in self?.showFailure() }
        surface.handle("deepLink.ready") { [weak self] _, reply in
            reply.resolve(true)
            DispatchQueue.main.async { [weak self] in
                self?.deepLinkInbox.markReady()
                self?.deliverLinkIfReady()
            }
        }
        DraftStorage.install(on: surface)
        NativeSheetPresentation.install(on: surface)
        NativeDatePicker.install(on: surface)
        NativeSwitch.install(on: surface)
        NativeGlassControls.install(on: surface)
        NativeSettingsSearch.install(on: surface)
        NativeTabAvatar.install(on: surface)
        NativeChatBackButton.install(on: surface)
        NativeChatHeaderCollapse.install(on: surface)
        NativeChatHeaderEdge.install(on: surface)
        NativeOuterHeaderEdge.install(on: surface)
        RemoteDesktopSurface.install(on: surface)
        view.addSubview(surface); surface.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([surface.topAnchor.constraint(equalTo: view.topAnchor), surface.bottomAnchor.constraint(equalTo: view.bottomAnchor), surface.leadingAnchor.constraint(equalTo: view.leadingAnchor), surface.trailingAnchor.constraint(equalTo: view.trailingAnchor)])
        do {
            let swarm = SwarmNetworkBridge(app: surface)
            swarm.setForeground(UIApplication.shared.applicationState != .background)
            self.swarmBridge = swarm
            bridge = RuntimeBridge(app: surface, store: try ConnectionStore())
            if let bridge {
                bridge.setForeground(UIApplication.shared.applicationState != .background)
                let passkeys = PasskeyBridge(app: surface, presenter: self,
                    associatedDomains: Set(Bundle.main.object(forInfoDictionaryKey: "YuriWebcredentialsDomains") as? [String] ?? []),
                    capture: { [weak bridge] expectedHost in
                        guard let bridge else { throw CancellationError() }
                        return try bridge.passkeyTransport(expectedHost: expectedHost)
                    })
                self.passkeys = passkeys
                let appearance = AppearanceBridge(app: surface, selectedHost: { [weak bridge] in
                    guard let bridge, bridge.isForeground else { return nil }
                    return bridge.store.selected?.id
                })
                self.appearance = appearance
                let scheduleDate = ScheduleDateBridge(app: surface, capture: { [weak bridge] in
                    guard let bridge, let hostID = bridge.store.selected?.id else { throw CancellationError() }
                    let transport = try bridge.resourceTransport()
                    return ScheduleDateScope(hostID: hostID, isCurrent: transport.isCurrent)
                })
                self.scheduleDate = scheduleDate
                let diagnostics = DiagnosticsBridge(app: surface, controller: self, capture: { [weak bridge] in
                    guard let bridge, let hostID = bridge.store.selected?.id else { throw CancellationError() }
                    let transport = try bridge.resourceTransport()
                    return DiagnosticsScope(hostID: hostID, isCurrent: transport.isCurrent)
                })
                self.diagnostics = diagnostics
                let notifications = NotificationBridge(app: surface, capture: { [weak bridge] in
                    guard let bridge, let selected = bridge.store.selected else { throw CancellationError() }
                    let transport = try bridge.resourceTransport()
                    return NotificationHostScope(hostID: selected.id, isCurrent: transport.isCurrent, authorizationID: selected.authorizationID)
                })
                self.notifications = notifications
                let iosPush = NativeIOSPush(app: surface, runtime: bridge)
                self.iosPush = iosPush
                notifications.onConfigure = { [weak iosPush] in iosPush?.configure($0) }
                notifications.hasBackgroundPush = { [weak iosPush] in iosPush?.alertAccepted == true }
                NotificationLaunchDelegate.shared.receiveRemote = { [weak iosPush] in iosPush?.receiveRemote($0) == true }
                bridge.onPushSelectionRetired = { [weak iosPush] in await iosPush?.retireSelection() }
                let cacheCleanup = AuthorizationCacheCleanupBridge(app: surface, pending: { [weak bridge] in
                    Set((bridge?.store.pendingAuthorizationRetirements ?? []).map {
                        AuthorizationCacheCleanup.Identity(connectionID: $0.connectionID, authorizationID: $0.authorizationID)
                    })
                }, afterSweep: { [weak bridge] in
                    guard let bridge else { throw CancellationError() }
                    await bridge.retryAuthorizationRetirements()
                    guard let failed = bridge.authorizationRetirementStatus["failed"] as? Int, failed == 0 else {
                        throw NativeFailure.message("authorization_cleanup_failed")
                    }
                })
                self.authorizationCacheCleanup = cacheCleanup
                let terminal = TerminalBridge(capture: { [weak bridge] expectedHost in
                    guard let bridge else { throw CancellationError() }
                    return try bridge.terminalTransport(expectedHost: expectedHost)
                }, emit: { [weak self] event in self?.surface.send("terminal.event", event) })
                terminal.setForeground(UIApplication.shared.applicationState != .background)
                terminal.register(app: surface)
                self.terminal = terminal
                let terminalPage = NativeTerminalPreview(presenter: self, bridge: terminal, emit: { [weak self] event in self?.surface.send("terminal.preview.event", event) })
                terminalPage.register(app: surface)
                self.terminalPage = terminalPage
                let resources = try ResourceBridge(controller: self, capture: { [weak bridge] expectedHost in
                    guard let bridge else { throw CancellationError() }
                    return try bridge.resourceTransport(expectedHost: expectedHost)
                }, captureMedia: { [weak bridge] expectedHost in
                    guard let bridge else { throw CancellationError() }
                    return try bridge.resourceMediaTransport(expectedHost: expectedHost)
                }, captureRemoteMedia: { [weak bridge] expectedHost, target, directory in
                    guard let bridge else { throw CancellationError() }
                    return try await bridge.remoteResourceMediaTransport(expectedHost: expectedHost, input: target, directory: directory)
                })
                bridge.onAuthorizationRetired = { [weak self, weak notifications, weak cacheCleanup, weak resources] connectionID, authorizationID in
                    guard let notifications, let cacheCleanup else { throw CancellationError() }
                    cacheCleanup.requestSweep()
                    try cacheCleanup.requireCompletion(connectionID: connectionID, authorizationID: authorizationID)
                    try await resources?.retireAuthorization(connectionID: connectionID, authorizationID: authorizationID)
                    await self?.resourceWebPreview?.retireHost(connectionID)
                    try await notifications.retireAuthorization(connectionID: connectionID, authorizationID: authorizationID)
                }
                Task { [weak bridge] in await bridge?.retryAuthorizationRetirements() }
                resources.readRemoteIcon = { [weak bridge] expectedHost, target, path in
                    guard let bridge else { throw CancellationError() }
                    let (status, mime, data) = try await bridge.readRemoteProjectIcon(expectedHost: expectedHost, input: target, path: path, limit: ProjectIconResource.limit)
                    return try ProjectIconResource.imageSource(status: status, mime: mime, data: data)
                }
                self.resources = resources
                resources.install(on: surface)
                resources.installPresentationAnchor(on: surface)
                let svgResolve: ResourceSVGImageFactory.Resolve = { [weak resources] lease, expectedHost in
                    guard let resources else { throw CancellationError() }
                    let asset = try resources.svgAsset(lease, expectedHost: expectedHost)
                    return ResourceSVGImageAsset(url: asset.url, current: asset.current, observeRetirement: asset.observe)
                }
                ResourceSVGImageFactory.install(on: surface, resolve: svgResolve)
                let rasterResolve: ResourceRasterImageFactory.Resolve = { [weak resources] lease, expectedHost in
                    guard let resources else { throw CancellationError() }
                    let asset = try resources.rasterAsset(lease, expectedHost: expectedHost)
                    return ResourceRasterImageAsset(url: asset.url, current: asset.current, observeRetirement: asset.observe)
                }
                ResourceRasterImageFactory.install(on: surface, resolve: rasterResolve)
                resources.makeSVGPreview = { lease, expectedHost in
                    try ResourceSVGImageFactory.controller(lease: lease, expectedHost: expectedHost, resolve: svgResolve)
                }
                let acquirePreviewNetwork: (RuntimeHostScope, [String: Any]?) async throws -> ResourceWebPreviewNetworkLease = { [weak bridge] expectedHost, target in
                    guard let bridge else { throw CancellationError() }
                    let lease = try await bridge.acquireGuiNetwork(expectedHost: expectedHost, remote: target)
                    guard let port = lease.port else { lease.release(); throw CancellationError() }
                    let adapted = ResourceWebPreviewNetworkLease(port: port) { lease.release() }
                    lease.onPortChanged = { [weak adapted] nextPort in adapted?.update(nextPort) }
                    return adapted
                }
                let resourceWebPreview = ResourceWebPreviewBridge(controller: self, capture: { [weak bridge] expectedHost in
                    guard let bridge else { throw CancellationError() }
                    var transport = try bridge.resourceWebPreviewTransport(expectedHost: expectedHost)
                    transport.acquireNetwork = { try await acquirePreviewNetwork(expectedHost, nil) }
                    return transport
                })
                resourceWebPreview.remoteFile = { [weak bridge] expectedHost, target, directory in
                    guard let bridge else { throw CancellationError() }
                    let (resource, _) = try await bridge.remoteResourceMediaTransport(expectedHost: expectedHost, input: target, directory: directory)
                    return { route, limit in
                        let response = try await resource.read(route, limit)
                        return ResourceWebPreviewResponse(status: response.status, mime: response.mime, data: response.data)
                    }
                }
                resourceWebPreview.remoteLoopback = { [weak bridge] expectedHost, target in
                    guard let bridge else { throw CancellationError() }
                    var transport = try await bridge.remoteResourceWebPreviewTransport(expectedHost: expectedHost, input: target)
                    transport.acquireNetwork = { try await acquirePreviewNetwork(expectedHost, target) }
                    transport.acquireLoopbackWebSocketNetwork = { [weak bridge] url in
                        guard let bridge else { throw CancellationError() }
                        return try await bridge.acquireLoopbackWebSocketNetwork(expectedHost: expectedHost, remote: target, url: url)
                    }
                    return transport
                }
                self.resourceWebPreview = resourceWebPreview
                resources.onClearCache = { [weak resourceWebPreview] in await resourceWebPreview?.clearCache() }
                resourceWebPreview.install(on: surface)
                resourceWebPreview.initialFile = { [weak resources] lease, path, expectedHost in
                    guard let resources else { throw CancellationError() }
                    let original = try resources.htmlInitial(lease, path: path, expectedHost: expectedHost)
                    return ResourceWebPreviewResponse(status: 200, mime: original.mime, data: original.data)
                }
                resourceWebPreview.installView(on: surface, covered: { [weak resources] owner in resources?.ownsPresentation(owner) == true })
                let guiPluginPreview = GuiPluginPreviewBridge(controller: self, capture: { [weak self, weak bridge] expectedHost, target, directory in
                    guard let self, let bridge else { throw CancellationError() }
                    let io = try bridge.guiPluginPreviewCapture(expectedHost: expectedHost, remote: target, directory: directory)
                    let partition = try target.map { value in
                        let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
                        return "remote-" + SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
                    }
                    if self.guiPluginResources == nil {
                        guard let staged = Bundle.main.url(forResource: "gui-plugin-preview", withExtension: nil) else { throw GuiPluginPreviewFailure.unavailable }
                        let storage = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
                            .appendingPathComponent("gui-plugin-storage", isDirectory: true)
                        self.guiPluginResources = try GuiPluginPreviewResources(stagedDirectory: staged, storageDirectory: storage)
                    }
                    guard let resources = self.guiPluginResources else { throw GuiPluginPreviewFailure.unavailable }
                    var captured = try resources.capture(expectedHost: io.expectedHost,
                        isCurrent: { expected in expected == io.expectedHost && io.isCurrent() },
                        resource: io.resource, readGui: io.readGui, openGui: io.openGui, partition: partition)
                    captured.isHostResourceURL = io.isHostResourceURL
                    captured.acquireNetwork = { [weak bridge] in
                        guard let bridge else { throw CancellationError() }
                        return try await bridge.acquireGuiNetwork(expectedHost: expectedHost, remote: target)
                    }
                    return captured
                })
                self.guiPluginPreview = guiPluginPreview
                guiPluginPreview.install(on: surface)
                guiPluginPreview.installInlineContent(on: surface)
                let speech = SpeechPlaybackBridge(app: surface, captureVoices: { [weak bridge] expected in
                    guard let bridge else { throw CancellationError() }
                    let captured = try bridge.resourceTransport(expectedHost: expected)
                    return NativeSpeechVoiceScope(expectedHost: expected, isCurrent: captured.isCurrent)
                }, capture: { [weak bridge] expected, remote in
                    guard let bridge else { throw CancellationError() }
                    return try bridge.resourceTransport(expectedHost: expected, speechRemote: remote)
                })
                self.speech = speech
                self.systemSpeech = SystemSpeechBridge(app: surface)
                let recognition = VoiceRecognitionBridge(app: surface, capture: { [weak bridge] expectedHost, remote in
                    guard let bridge else { throw CancellationError() }
                    return try bridge.voiceRecognitionTransport(expectedHost: expectedHost, remote: remote)
                }, beforeCapture: { [weak speech] in speech?.invalidate() })
                self.recognition = recognition
                let asrDirect = AsrDirectBridge(app: surface, beforeCapture: { [weak speech] in speech?.invalidate() })
                self.asrDirect = asrDirect
                let remoteDesktop = RemoteDesktopBridge(
                    app: surface,
                    capture: { [weak bridge] in
                        guard let bridge else { throw CancellationError() }
                        return try bridge.remoteDesktopTransport()
                    },
                    captureSwarm: { [weak swarm] rawTarget in
                        guard let target = SwarmRemoteDesktopTransport.parseTarget(rawTarget) else {
                            throw RemoteDesktopBridgeFailure(code: "invalid_message")
                        }
                        return try SwarmRemoteDesktopTransport.makeTransport(
                            target: target,
                            credentialProvider: { [weak swarm] in swarm?.currentRemoteDesktopCredential(for: target) }
                        )
                    }
                )
                self.remoteDesktop = remoteDesktop
                swarm.onSessionRetired = { [weak remoteDesktop] in
                    remoteDesktop?.invalidate()
                }
                bridge.onVoiceSettingsChanged = { [weak speech] in
                    speech?.invalidate()
                }
                bridge.onInvalidate = { [weak self, weak resources, weak appearance, weak speech, weak systemSpeech, weak recognition, weak asrDirect, weak remoteDesktop, weak terminal, weak terminalPage, weak resourceWebPreview, weak guiPluginPreview, weak diagnostics, weak notifications] preserveAppearance in
                    resources?.invalidate()
                    resourceWebPreview?.invalidate()
                    guiPluginPreview?.invalidate()
                    if !preserveAppearance { speech?.invalidate() }
                    systemSpeech?.invalidate()
                    recognition?.invalidate()
                    asrDirect?.invalidate()
                    remoteDesktop?.invalidate()
                    terminalPage?.invalidate()
                    terminal?.invalidate()
                    diagnostics?.invalidate()
                    notifications?.invalidate()
                    if preserveAppearance { appearance?.retireRevision() }
                    else { do { try appearance?.invalidate() } catch { self?.surface.send("appearance.error", ["message": "原生外观重置失败"]) } }
                }
                let attachmentStorage = surface.storageDirectory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                    .appendingPathComponent("nsh", isDirectory: true).appendingPathComponent(Bundle.main.bundleIdentifier ?? "com.yee94.yuri.nsh", isDirectory: true)
                let attachments = AttachmentBridge(controller: self, runtime: bridge, journal: AttachmentReceiptJournal(directory: attachmentStorage),
                    stagedFolder: attachmentStorage.appendingPathComponent("draft-attachments", isDirectory: true))
                self.attachments = attachments
                surface.handle("runtime.pickAttachment") { [weak attachments] input async throws -> Any? in
                    guard let attachments else { throw CancellationError() }
                    return try await attachments.pick(input)
                }
                surface.handle("runtime.uploadStagedAttachment") { [weak attachments, weak bridge] input async throws -> Any? in
                    guard let attachments, let bridge else { throw CancellationError() }
                    return try await attachments.uploadStaged(input, upload: bridge.uploadStagedAttachment)
                }
                surface.handle("runtime.previewStagedAttachment") { [weak attachments] input async throws -> Any? in
                    guard let attachments else { throw CancellationError() }
                    return try await attachments.previewStaged(input)
                }
                surface.handle("runtime.discardStagedAttachment") { [weak attachments] input async throws -> Any? in
                    guard let attachments else { throw CancellationError() }
                    try attachments.discardStaged(input)
                    return nil
                }
                surface.handle("runtime.cancelAttachment") { [weak attachments] input async throws -> Any? in
                    guard let attachments else { throw CancellationError() }
                    try await attachments.retirePick(input)
                    return nil
                }
                surface.handle("runtime.reconcileAttachment") { [weak attachments] input async throws -> Any? in
                    guard let attachments else { throw CancellationError() }
                    return try await attachments.reconcilePick(input)
                }
                surface.handle("runtime.pendingAttachments") { [weak attachments] input async throws -> Any? in
                    guard let attachments else { throw CancellationError() }
                    return try attachments.pendingReceipts(input)
                }
                surface.handle("runtime.acknowledgeAttachment") { [weak attachments] input async throws -> Any? in
                    guard let attachments else { throw CancellationError() }
                    try attachments.acknowledgePick(input)
                    return nil
                }
            }
            surface.params["runtimeReload"] = true
            surface.params["nativeOrientation"] = true
            surface.handle("runtime.reload") { [weak self] _, reply in
                guard let self, self.shutdownTask == nil, self.failureView == nil, self.hostWindow != nil else {
                    reply.reject("reload_unavailable")
                    return
                }
                reply.resolve(true)
                // Unwind the JS-to-native call before retiring Host bridges and replacing the root controller.
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.shutdownTask == nil, self.failureView == nil else { return }
                    self.bridge?.setForeground(false)
                    self.shutdown()
                    self.reloadRuntime(nil)
                }
            }
            surface.handle("camera.canScan") { _, reply in
                reply.resolve(QRScanner.isAvailable)
            }
            surface.handle("camera.scan") { [weak self] _, reply in
                guard let self else { reply.reject("应用已关闭"); return }
                self.scan(reply)
            }
            NavigationBridge.install(on: surface)
            FeedbackLayoutBridge.install(on: surface)
            NewSessionPickerOwners.install(on: surface)
            NativeInputMetadataOwner.install(on: surface)
            NativeComposerSpellcheck.install(on: surface)
            NativeAssistantComposerGlass.install(on: surface)
            NativeSessionComposerGlass.install(on: surface)
            NativeUsageOrbGlass.install(on: surface)
            NativeTtsPlayerGlass.install(on: surface)
            NativeComposerInlineChips.install(on: surface)
            NativeSendRowSnapshot.install(on: surface)
            #if YURI_NSH_DEV
            // Hot-reload build only (scripts/dev-ios.mjs): JS and assets come from `nsh dev --server-only`.
            if let value = ProcessInfo.processInfo.environment["YURI_NSH_DEV_SERVER"], let server = URL(string: value) {
                try surface.connectDevServer(server)
                return
            }
            #endif
            guard let bundle = Bundle.main.url(forResource: "bundle", withExtension: "nshc", subdirectory: "nsh") else { throw NativeFailure.message("未找到原生应用资源") }
            try surface.loadBundle(at: bundle)
        } catch {
            showFailure()
        }
    }
    private func showFailure() {
        // Unwind the native-to-JS call before retiring its Host bridges or replacing the surface.
        DispatchQueue.main.async { [weak self] in
            guard let self, failureView == nil, shutdownTask == nil else { return }
            bridge?.setForeground(false)
            shutdown()
            surface.accessibilityElementsHidden = true
            failureView = RuntimeFailureView.show(in: view.window ?? view) { [weak self] overlay in self?.reloadRuntime(overlay) }
        }
    }
    private var hostWindow: UIWindow? {
        if let window = view.window, window.rootViewController === self { return window }
        return UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first { $0.rootViewController === self }
    }
    private func reloadRuntime(_ overlay: UIView?) {
        guard hostWindow != nil else { return }
        let link = deepLinkInbox.pendingLinkIsLogin ? nil : deepLinkInbox.pendingLink.flatMap(URL.init(string:))
        deepLinkInbox.clearLogin()
        let shutdown = shutdownTask
        Task { @MainActor [weak self] in
            await shutdown?.value
            guard let self, let window = self.hostWindow else { return }
            let finish = { [weak window] in
                guard let window else { return }
                window.rootViewController = nil
                DispatchQueue.main.async {
                    let replacement = YuriController()
                    window.rootViewController = replacement
                    if let link { replacement.receive(link) }
                    overlay?.removeFromSuperview()
                }
            }
            if self.presentedViewController != nil {
                self.dismiss(animated: false, completion: finish)
            } else {
                finish()
            }
        }
    }
    @discardableResult func receive(_ url: URL) -> Bool {
        if url.scheme?.lowercased() == "yuri-nsh" { loadViewIfNeeded(); return iosPush?.receiveActivity(url) == true }
        guard let scheme = url.scheme?.lowercased(), ["yuri", "openchamber", "openchambery"].contains(scheme), url.absoluteString.count <= 16384 else { return false }
        guard deepLinkInbox.receive(url.absoluteString) else { return false }
        deliverLinkIfReady()
        return true
    }
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated); deepLinkInbox.setVisible(true); deliverLinkIfReady()
    }
    override func viewDidDisappear(_ animated: Bool) { super.viewDidDisappear(animated); deepLinkInbox.setVisible(false) }
    func suspendResourcePreview() { systemSpeech?.invalidate(); terminal?.setForeground(false); bridge?.setForeground(false); swarmBridge?.setForeground(false); resourceWebPreview?.invalidate(); guiPluginPreview?.invalidate() }
    func resumeRuntime() {
        guard shutdownTask == nil else { return }
        bridge?.setForeground(true); swarmBridge?.setForeground(true); terminal?.setForeground(true)
        iosPush?.resumeForeground()
        authorizationCacheCleanup?.requestSweep()
        Task { [weak bridge] in await bridge?.retryAuthorizationRetirements() }
    }
    func shutdown() {
        guard shutdownTask == nil else { return }
        deepLinkInbox.clearLogin()
        systemSpeech?.invalidate()
        asrDirect?.invalidate()
        swarmBridge?.shutdown()
        let passkeys = passkeys
        Self.shutdown(bridge: bridge, notifications: notifications, diagnostics: diagnostics, recognition: recognition, terminal: terminal, terminalPage: terminalPage, guiPluginPreview: guiPluginPreview)
        shutdownTask = Task { @MainActor in await passkeys?.close() }
    }
    private static func shutdown(bridge: RuntimeBridge?, notifications: NotificationBridge?, diagnostics: DiagnosticsBridge?, recognition: VoiceRecognitionBridge?, terminal: TerminalBridge?, terminalPage: NativeTerminalPreview?, guiPluginPreview: GuiPluginPreviewBridge?) {
        withExtendedLifetime((notifications, diagnostics, recognition, terminal, terminalPage, guiPluginPreview)) {
            let installed = bridge?.onInvalidate != nil
            bridge?.stop()
            if !installed { notifications?.invalidate(); diagnostics?.invalidate(); recognition?.invalidate(); terminalPage?.invalidate(); terminal?.invalidate(); guiPluginPreview?.invalidate() }
        }
    }
    deinit {
        let bridge = bridge, notifications = notifications, diagnostics = diagnostics, recognition = recognition, terminal = terminal, terminalPage = terminalPage, guiPluginPreview = guiPluginPreview, passkeys = passkeys, pendingShutdown = shutdownTask
        Task { @MainActor in
            if let pendingShutdown { await pendingShutdown.value; return }
            Self.shutdown(bridge: bridge, notifications: notifications, diagnostics: diagnostics, recognition: recognition, terminal: terminal, terminalPage: terminalPage, guiPluginPreview: guiPluginPreview)
            await passkeys?.close()
        }
    }
    private func deliverLinkIfReady() {
        guard shutdownTask == nil, let link = deepLinkInbox.takeReady() else { return }
        surface.send("navigation.link", ["url": link])
    }
    private func scan(_ reply: NshHostReply) {
        guard presentedViewController == nil else { reply.reject("请先关闭当前窗口"); return }
        let scanner = QRScanner()
        scanner.modalPresentationStyle = .fullScreen
        scanner.complete = { [weak scanner] result in
            scanner?.dismiss(animated: true)
            switch result {
            case .scanned(let value): reply.resolve(value)
            case .cancelled: reply.reject("camera_cancelled")
            case .denied: reply.reject("camera_denied")
            case .unavailable: reply.reject("camera_unavailable")
            }
        }
        present(scanner, animated: true)
    }
    override var preferredStatusBarStyle: UIStatusBarStyle { NshAppView.preferredStatusBarStyle }
    override var prefersStatusBarHidden: Bool { NshAppView.prefersStatusBarHidden }
    override var preferredStatusBarUpdateAnimation: UIStatusBarAnimation { NshAppView.preferredStatusBarUpdateAnimation }
    override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
        NshAppView.supportedInterfaceOrientations ?? super.supportedInterfaceOrientations
    }
    @available(iOS 16.0, *)
    override func setNeedsUpdateOfSupportedInterfaceOrientations() {
        let previous = lastPageOrientations
        let next = NshAppView.supportedInterfaceOrientations
        let scene = view.window?.windowScene
        if previous == nil, next != nil, let scene {
            orientationBeforeLock = scene.effectiveGeometry.interfaceOrientation
        }
        lastPageOrientations = next
        super.setNeedsUpdateOfSupportedInterfaceOrientations()
        guard let scene else { return }
        if let next {
            let current = Self.orientationMask(for: scene.effectiveGeometry.interfaceOrientation)
            if current.isEmpty || !next.contains(current) {
                scene.requestGeometryUpdate(.iOS(interfaceOrientations: next)) { _ in }
            }
            return
        }
        guard previous != nil else { return }
        let wanted = Self.interfaceOrientation(for: UIDevice.current.orientation, fallback: orientationBeforeLock)
        orientationBeforeLock = nil
        guard let wanted, scene.effectiveGeometry.interfaceOrientation != wanted else { return }
        let wantedMask = Self.orientationMask(for: wanted)
        if !wantedMask.isEmpty && supportedInterfaceOrientations.contains(wantedMask) {
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: wantedMask)) { _ in }
        }
    }
    private static func orientationMask(for orientation: UIInterfaceOrientation) -> UIInterfaceOrientationMask {
        switch orientation {
        case .portrait: return .portrait
        case .portraitUpsideDown: return .portraitUpsideDown
        case .landscapeLeft: return .landscapeLeft
        case .landscapeRight: return .landscapeRight
        default: return []
        }
    }
    private static func interfaceOrientation(for device: UIDeviceOrientation, fallback: UIInterfaceOrientation?) -> UIInterfaceOrientation? {
        switch device {
        case .portrait: return .portrait
        case .portraitUpsideDown: return .portraitUpsideDown
        case .landscapeLeft: return .landscapeRight
        case .landscapeRight: return .landscapeLeft
        default: return fallback
        }
    }
}

UIApplicationMain(CommandLine.argc, CommandLine.unsafeArgv, nil, NSStringFromClass(AppDelegate.self))
