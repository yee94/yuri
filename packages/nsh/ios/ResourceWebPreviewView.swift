#if canImport(UIKit) && canImport(WebKit) && canImport(NativeShell)
import UIKit
import WebKit
import Network

@MainActor struct ResourceHTMLPrepared {
    let scope: ResourceWebPreviewScope, owner: String, entry: URL
    let initial: ResourceWebPreviewResponse
    let rules: WKContentRuleList
    var proxiedRules: WKContentRuleList? = nil
    var network: ResourceWebPreviewNetworkLease? = nil
    var dataStore: WKWebsiteDataStore? = nil
    var loopbackOrigin: String? = nil
    var webSocketAliasPort: Int? = nil
    let current: () -> Bool
    let read: (String, Int) async throws -> ResourceWebPreviewResponse
    let diagnostic: (ResourceWebPreviewDiagnostic) -> Void
}

@MainActor private final class ResourceHTMLSchemeHandler: NSObject, WKURLSchemeHandler {
    weak var content: ResourceHTMLContentView?
    init(_ content: ResourceHTMLContentView) { self.content = content }
    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let content else { urlSchemeTask.didFailWithError(ResourceWebPreviewFailure.stale); return }
        content.start(urlSchemeTask)
    }
    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) { content?.cancel(urlSchemeTask) }
}

/// The actual UIView carrier is shared by inline Files and the legacy loopback
/// controller. No UIViewController.view is detached or borrowed without containment.
@MainActor final class ResourceHTMLContentView: UIView, WKNavigationDelegate {
    private let prepared: ResourceHTMLPrepared
    private var initial: ResourceWebPreviewResponse?
    private var web: WKWebView?
    private var sheetHandoff: SheetWebViewHandoff?
    private var tasks: [ObjectIdentifier: Task<Void, Never>] = [:]
    private var bytes = 0, requests = 0, stopped = false
    private var networkReady = false
    private var restoreProxy: (() -> Void)?
    var onFailure: (() -> Void)?
    var onLoaded: (() -> Void)?
    init(_ prepared: ResourceHTMLPrepared) {
        self.prepared = prepared; initial = prepared.initial
        super.init(frame: .zero)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = prepared.dataStore ?? .nonPersistent()
        configuration.setURLSchemeHandler(ResourceHTMLSchemeHandler(self), forURLScheme: ResourceWebPreviewScope.scheme)
        configuration.userContentController.add(prepared.rules)
        if let network = prepared.network, let proxiedRules = prepared.proxiedRules, #available(iOS 17.0, *) {
            installProxy(network, rules: proxiedRules, in: configuration)
        }
        if networkReady, let origin = prepared.loopbackOrigin, let proxyBase = prepared.scope.proxyBase,
           let arguments = try? JSONEncoder().encode([origin, proxyBase, prepared.webSocketAliasPort.map { "http://localhost:\($0)" }]),
           let json = String(data: arguments, encoding: .utf8) {
            configuration.userContentController.addUserScript(WKUserScript(source: Self.loopbackRequestScript + "(\(json));",
                injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.allowsAirPlayForMediaPlayback = false
        let web = WKWebView(frame: bounds, configuration: configuration); self.web = web
        web.scrollView.contentInsetAdjustmentBehavior = .never
        sheetHandoff = SheetWebViewHandoff(webView: web, headerHeight: 0)
        web.navigationDelegate = self; addSubview(web)
        web.load(URLRequest(url: prepared.entry))
    }
    @available(iOS 17.0, *)
    private func installProxy(_ network: ResourceWebPreviewNetworkLease, rules: WKContentRuleList, in configuration: WKWebViewConfiguration) {
        let store = configuration.websiteDataStore, content = configuration.userContentController
        let previous = store.proxyConfigurations
        restoreProxy = { store.proxyConfigurations = previous }
        content.add(rules)
        network.onPortChanged = { [weak self, weak content] port in
            guard let self, let content else { return }
            self.configureNetwork(port, store: store, content: content)
        }
        configureNetwork(network.port, store: store, content: content)
    }
    // The preview document has a custom scheme, which WebKit cannot resolve as
    // a WebSocket origin. Send same-preview sockets to the captured loopback
    // origin through the existing SOCKS lease, without handing JS any credential.
    private static let loopbackRequestScript = #"""
    (([origin, proxyBase, alias]) => {
        const page = new URL(location.href);
        const target = new URL(origin);
        if (alias) {
            const nativeFetch = window.fetch.bind(window);
            window.fetch = function(input, init) {
                const address = input instanceof Request ? input.url : String(input);
                let url;
                try { url = new URL(address); } catch { return nativeFetch(input, init); }
                if (url.origin !== target.origin || url.username || url.password) return nativeFetch(input, init);
                try {
                    const request = new Request(input, init);
                    if (request.method !== 'GET') return nativeFetch(request);
                    const resource = new URL(page.href);
                    resource.pathname = proxyBase + url.pathname;
                    resource.search = url.search;
                    resource.hash = '';
                    return nativeFetch(new Request(resource.href, request));
                } catch (error) { return Promise.reject(error); }
            };
        }
        const NativeWebSocket = window.WebSocket;
        window.WebSocket = new Proxy(NativeWebSocket, {
            construct(constructor, args, newTarget) {
                if (args.length) {
                    const input = String(args[0]);
                    args[0] = input;
                    let url;
                    try { url = new URL(input, location.href); } catch {}
                    const previewAddress = url && url.host === page.host && !url.username && !url.password &&
                        (url.protocol === page.protocol || ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol));
                    const literalAddress = alias && url && url.host === target.host && !url.username && !url.password &&
                        (url.protocol === 'http:' || url.protocol === 'ws:');
                    if (previewAddress || literalAddress) {
                        const socket = new URL(alias || target.href);
                        socket.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:';
                        socket.pathname = previewAddress && url.pathname.startsWith(proxyBase + '/') ? url.pathname.slice(proxyBase.length) : url.pathname;
                        socket.search = url.search;
                        socket.hash = url.hash;
                        args[0] = socket.href;
                    }
                }
                return Reflect.construct(constructor, args, newTarget);
            },
        });
    })
    """#
    @available(iOS 17.0, *)
    private func configureNetwork(_ port: UInt16?, store: WKWebsiteDataStore, content: WKUserContentController) {
        guard !stopped, prepared.current(), let port, let endpoint = NWEndpoint.Port(rawValue: port) else {
            if networkReady { content.add(prepared.rules) }
            networkReady = false
            return
        }
        var proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: .ipv4(.loopback), port: endpoint))
        proxy.allowFailover = false
        store.proxyConfigurations = [proxy]
        content.remove(prepared.rules)
        networkReady = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }
    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard window != nil, let pan = web?.scrollView.panGestureRecognizer else { return }
        var cursor: UIView? = superview
        while let view = cursor {
            for recognizer in view.gestureRecognizers ?? [] where recognizer is UIScreenEdgePanGestureRecognizer {
                pan.require(toFail: recognizer)
            }
            cursor = view.superview
        }
    }
    override func layoutSubviews() { super.layoutSubviews(); web?.frame = bounds }
    func stop() {
        guard !stopped else { return }
        stopped = true; tasks.values.forEach { $0.cancel() }; tasks.removeAll(); initial = nil
        if networkReady { web?.configuration.userContentController.add(prepared.rules) }
        networkReady = false
        prepared.network?.onPortChanged = nil
        sheetHandoff?.detach(); sheetHandoff = nil
        web?.stopLoading(); web?.navigationDelegate = nil; web?.removeFromSuperview(); web = nil
        restoreProxy?(); restoreProxy = nil
    }
    func start(_ task: WKURLSchemeTask) {
        let key = ObjectIdentifier(task), scope = prepared.scope, owner = prepared.owner
        guard !stopped, prepared.current(), tasks.count < 8, requests < 256, let url = task.request.url,
               task.request.httpMethod == "GET", let route = try? scope.route(url, owner: owner) else {
            prepared.diagnostic(ResourceWebPreviewDiagnostic(.schemeAdmission, error: ResourceWebPreviewFailure.invalid))
            task.didFailWithError(ResourceWebPreviewFailure.invalid)
            if task.request.url == prepared.entry { onFailure?() }
            return
        }
        let isDocument = route == (try? scope.route(prepared.entry, owner: owner))
        requests += 1
        tasks[key] = Task { [weak self] in
            guard let self else { return }
            var stage: ResourceWebPreviewDiagnostic.Stage = .schemeRoute
            do {
                var response: ResourceWebPreviewResponse
                if isDocument, let initial { self.initial = nil; response = initial }
                else {
                    let limit = min(ResourceWebPreviewScope.responseLimit, ResourceWebPreviewScope.totalLimit - bytes)
                    guard limit > 0 else { throw ResourceWebPreviewFailure.limit }
                    stage = .subresourceRead; prepared.diagnostic(ResourceWebPreviewDiagnostic(stage))
                    response = try await prepared.read(route, limit)
                }
                try Task.checkCancellation()
                guard tasks[key] != nil, !stopped, prepared.current() else { throw CancellationError() }
                stage = .responseValidate; prepared.diagnostic(ResourceWebPreviewDiagnostic(stage))
                try ResourceWebPreviewScope.validate(response, document: isDocument)
                guard response.data.count <= ResourceWebPreviewScope.totalLimit - bytes else { throw ResourceWebPreviewFailure.limit }
                bytes += response.data.count
                stage = .responseConstruct; prepared.diagnostic(ResourceWebPreviewDiagnostic(stage))
                if let port = prepared.webSocketAliasPort {
                    let policy = ResourceWebPreviewScope.policy.replacingOccurrences(of: "connect-src 'self';", with: "connect-src 'self' ws://localhost:\(port);")
                    response.contentSecurityPolicy = policy + (response.contentSecurityPolicy.map { ", " + $0 } ?? "")
                }
                let head = try response.webResponse(for: url, networkReady: networkReady)
                stage = .responseDeliver; prepared.diagnostic(ResourceWebPreviewDiagnostic(stage))
                task.didReceive(head); task.didReceive(response.data); task.didFinish(); tasks.removeValue(forKey: key)
            } catch {
                guard tasks.removeValue(forKey: key) != nil, !stopped else { return }
                prepared.diagnostic(ResourceWebPreviewDiagnostic(stage, error: error))
                task.didFailWithError(ResourceWebPreviewFailure.response)
                if isDocument { onFailure?() }
            }
        }
    }
    func cancel(_ task: WKURLSchemeTask) { tasks.removeValue(forKey: ObjectIdentifier(task))?.cancel() }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let permitted = !stopped && prepared.current() && action.request.url.map { url in
            if action.targetFrame?.isMainFrame == true {
                return action.request.httpMethod == "GET" && (try? prepared.scope.route(url, owner: prepared.owner)) != nil
            }
            if prepared.webSocketAliasPort != nil { return false }
            if networkReady, action.targetFrame != nil, ["http", "https"].contains(url.scheme?.lowercased() ?? "") { return true }
            return action.targetFrame != nil && action.request.httpMethod == "GET"
                && (["about:blank", "about:srcdoc"].contains(url.absoluteString) || url.scheme == "blob"
                    || (try? prepared.scope.route(url, owner: prepared.owner)) != nil)
        } == true
        prepared.diagnostic(ResourceWebPreviewDiagnostic(.navigationPolicy, error: permitted ? nil : ResourceWebPreviewFailure.invalid))
        decisionHandler(permitted ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail(.navigationProvisional, error) }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { if !stopped && prepared.current() { onLoaded?() } }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail(.navigationCommitted, error) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail(.contentProcess, ResourceWebPreviewFailure.response) }
    private func fail(_ stage: ResourceWebPreviewDiagnostic.Stage, _ error: Error) {
        guard !stopped else { return }; prepared.diagnostic(ResourceWebPreviewDiagnostic(stage, error: error)); onFailure?()
    }
}

@MainActor final class ResourceWebPreviewMountView: UIView {
    private weak var bridge: ResourceWebPreviewBridge?
    private let failure: (String) -> Void
    private let coveredByOwnPresentation: (String?) -> Bool
    private var config: [String: Any]?, owner: String?, presentationOwner: String?
    private var started = false, retired = false
    private var content: ResourceHTMLContentView?
    private let loading = UIActivityIndicatorView(style: .medium)
    init(bridge: ResourceWebPreviewBridge, failure: @escaping (String) -> Void, covered: @escaping (String?) -> Bool) {
        self.bridge = bridge; self.failure = failure; coveredByOwnPresentation = covered; super.init(frame: .zero)
        loading.hidesWhenStopped = true; addSubview(loading)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }
    func update(_ value: Any?) {
        guard !retired, !started, config == nil, var args = value as? [String: Any], let owner = args["owner"] as? String else { return }
        presentationOwner = args.removeValue(forKey: "presentationOwner") as? String
        config = args; self.owner = owner; begin()
    }
    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { begin() }
        else if started, !coveredByOwnPresentation(presentationOwner), let owner { retired = true; bridge?.detach(owner: owner) }
    }
    override func layoutSubviews() { super.layoutSubviews(); content?.frame = bounds; loading.center = CGPoint(x: bounds.midX, y: bounds.midY) }
    private func begin() {
        guard !retired, !started, window != nil, let config, let owner, let bridge else { return }
        started = true; loading.startAnimating()
        do { try bridge.mount(config, in: self) } catch { retired = true; loading.stopAnimating(); failure(owner) }
    }
    func adopt(_ content: ResourceHTMLContentView, owner: String) {
        guard !retired, self.owner == owner else { content.stop(); return }
        self.content = content; content.frame = bounds; insertSubview(content, belowSubview: loading)
        content.onLoaded = { [weak self] in self?.loading.stopAnimating() }
    }
    func failed(_ owner: String) { if self.owner == owner { loading.stopAnimating(); failure(owner) } }
    func stop(owner: String) {
        guard self.owner == owner else { return }
        retired = true; loading.stopAnimating(); content?.stop(); content?.removeFromSuperview(); content = nil; config = nil
    }
}
#endif

#if canImport(UIKit) && canImport(WebKit)
import UIKit
import WebKit

/// Coordinates downward pull-to-dismiss between a WKWebView (including nested
/// CSS overflow scrollers and cross-origin iframe WKChildScrollViews) and an
/// enclosing dismissible UISheetPresentationController.
@MainActor final class SheetWebViewHandoff: NSObject, UIGestureRecognizerDelegate {
    private weak var webView: WKWebView?
    private let headerHeight: CGFloat
    private let observer = UIPanGestureRecognizer()
    private var startedInHeader = false
    private var handedOff = false
    private var trackedScrollViews: [UIScrollView] = []

    init(webView: WKWebView, headerHeight: CGFloat) {
        self.webView = webView
        self.headerHeight = max(0, headerHeight)
        super.init()
        observer.addTarget(self, action: #selector(handlePan(_:)))
        observer.cancelsTouchesInView = false
        observer.delaysTouchesBegan = false
        observer.delaysTouchesEnded = false
        observer.delegate = self
        webView.addGestureRecognizer(observer)
    }

    func detach() {
        webView?.removeGestureRecognizer(observer)
        trackedScrollViews.removeAll()
        webView = nil
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        true
    }

    private func hasDismissibleSheet(from view: UIView) -> Bool {
        var responder: UIResponder? = view
        while let current = responder {
            if let vc = current as? UIViewController, vc.sheetPresentationController != nil {
                return !vc.isModalInPresentation
            }
            responder = current.next
        }
        return false
    }

    private func collectScrollViews(at point: CGPoint, in web: WKWebView) -> [UIScrollView] {
        var result: [UIScrollView] = []
        var cursor: UIView? = web.hitTest(point, with: nil)
        while let current = cursor {
            if let sv = current as? UIScrollView, !result.contains(where: { $0 === sv }) {
                result.append(sv)
            }
            if current === web { break }
            cursor = current.superview
        }
        if !result.contains(where: { $0 === web.scrollView }) {
            result.append(web.scrollView)
        }
        return result
    }

    private func isPurelyHorizontal(_ scrollView: UIScrollView) -> Bool {
        scrollView.contentSize.height <= scrollView.bounds.height + 1
            && scrollView.contentSize.width > scrollView.bounds.width + 1
    }

    private func allAtTop(_ scrollViews: [UIScrollView]) -> Bool {
        for sv in scrollViews {
            if isPurelyHorizontal(sv) { continue }
            let minY = -sv.adjustedContentInset.top
            if sv.contentOffset.y > minY + 1.0 { return false }
        }
        return true
    }

    private func cancelScrollPan(_ scrollView: UIScrollView) {
        let pan = scrollView.panGestureRecognizer
        if pan.state == .began || pan.state == .changed {
            let minY = -scrollView.adjustedContentInset.top
            if scrollView.contentOffset.y < minY {
                scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: minY), animated: false)
            }
            pan.isEnabled = false
            pan.isEnabled = true
        }
    }

    @objc private func handlePan(_ gesture: UIPanGestureRecognizer) {
        guard let web = webView else { return }
        switch gesture.state {
        case .began:
            handedOff = false
            trackedScrollViews.removeAll()
            guard hasDismissibleSheet(from: web) else { startedInHeader = false; return }
            let location = gesture.location(in: web)
            startedInHeader = headerHeight > 0 && location.y <= headerHeight
            trackedScrollViews = collectScrollViews(at: location, in: web)
        case .changed:
            guard !handedOff, gesture.numberOfTouches <= 1, hasDismissibleSheet(from: web) else { return }
            let translation = gesture.translation(in: web)
            let velocity = gesture.velocity(in: web)
            guard translation.y > 4, abs(translation.y) > abs(translation.x), velocity.y >= 0 else { return }
            if startedInHeader {
                for sv in trackedScrollViews { cancelScrollPan(sv) }
                handedOff = true
            } else if allAtTop(trackedScrollViews) {
                var cancelledNested = false
                for sv in trackedScrollViews where sv !== web.scrollView {
                    if isPurelyHorizontal(sv) { continue }
                    let pan = sv.panGestureRecognizer
                    if pan.state == .began || pan.state == .changed {
                        cancelScrollPan(sv)
                        cancelledNested = true
                    }
                }
                if cancelledNested { handedOff = true }
            }
        case .ended, .cancelled, .failed:
            startedInHeader = false
            handedOff = false
            trackedScrollViews.removeAll()
        default:
            break
        }
    }
}
#endif
