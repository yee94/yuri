import UIKit
import NativeShell

/// Drives the production card through its real UIKit controls and records what each step shows.
@MainActor private final class Carrier: UIViewController {
    let surface = NshAppView()
    private let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    private var audit: [[String: Any]] = []

    override func viewDidLoad() {
        super.viewDidLoad()
        surface.frame = view.bounds
        surface.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(surface)
        surface.fontScale = 1.06
        NativeSwitch.install(on: surface)
        NativeGlassControls.install(on: surface)
        surface.cacheOptions = NshCacheOptions(location: .off, images: .off)
        do {
            try surface.grantCapabilities("{}")
            try surface.loadBundle(at: Bundle.main.url(forResource: "bundle", withExtension: "nshc", subdirectory: "nsh")!)
        } catch { print("[question-card-carrier] bundle failed") }
        Task { await run() }
    }

    private func descendants(_ root: UIView) -> [UIView] { [root] + root.subviews.flatMap(descendants) }
    private func find(_ identifier: String) -> UIView? { descendants(surface).first { $0.accessibilityIdentifier == identifier } }
    private func controls<T: UIControl>(_ type: T.Type, _ identifier: String) -> T? { find(identifier) as? T }

    /// The runner takes the screenshot: only the simulator's own capture composites Liquid Glass.
    private func record(_ step: String) async {
        try? await Task.sleep(nanoseconds: 700_000_000)
        let submit = controls(UIButton.self, "question-submit-control")
        let steps = controls(UISegmentedControl.self, "question-tab-control")
        let card = find("question-card-frm_several")
        let inCard = { (identifier: String) in card.map { self.descendants($0).contains { $0.accessibilityIdentifier == identifier } } ?? false }
        audit.append([
            "countdown": inCard("question-delegate-countdown"), "delegateRetry": inCard("question-delegate-retry"),
            "singleCountdown": find("question-card-frm_single").map { descendants($0).contains { $0.accessibilityIdentifier == "question-delegate-countdown" } } ?? false,
            "step": step,
            "submit": submit?.configuration?.title ?? "", "enabled": submit?.isEnabled ?? false, "busy": submit?.configuration?.showsActivityIndicator ?? false,
            "submitHeight": submit?.bounds.height ?? 0, "submitTouchHeight": submit?.superview?.bounds.height ?? 0,
            "segments": steps?.numberOfSegments ?? 0, "segment": steps?.selectedSegmentIndex ?? -1,
            "segmentLabels": (0..<(steps?.numberOfSegments ?? 0)).map { steps?.imageForSegment(at: $0)?.accessibilityLabel ?? "" },
            "cardHeight": find("question-card-frm_several")?.bounds.height ?? 0,
        ])
        try? Data().write(to: documents.appendingPathComponent("\(step).ready"))
        for _ in 0..<60 where !FileManager.default.fileExists(atPath: documents.appendingPathComponent("\(step).done").path) {
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    private func select(_ index: Int) {
        guard let steps = controls(UISegmentedControl.self, "question-tab-control") else { return }
        steps.selectedSegmentIndex = index
        steps.sendActions(for: .valueChanged)
    }

    private func press(_ identifier: String) { controls(UIButton.self, identifier)?.sendActions(for: .touchUpInside) }
    private func choose(_ identifier: String) { _ = find(identifier)?.accessibilityActivate() }

    private func choose(_ identifier: String, inCard card: String) {
        guard let root = find(card) else { return }
        _ = descendants(root).first { $0.accessibilityIdentifier == identifier }?.accessibilityActivate()
    }

    private func run() async {
        for _ in 0..<80 where find("question-submit-control") == nil { try? await Task.sleep(nanoseconds: 100_000_000) }
        await record("1-initial")
        // Choosing Other to type an answer is an operation too.
        choose("question-option-other", inCard: "question-card-frm_single")
        await record("1-other")
        view.endEditing(true)
        choose("question-option-0:SQLite (Recommended)")
        await record("2-picked")
        press("question-submit-control")
        await record("3-next")
        choose("question-option-0:iOS"); choose("question-option-2:Desktop")
        await record("4-multiple")
        select(2)
        await record("5-option")
        choose("question-option-1:单独 OTA")
        // A press in a scroll view lands a beat later; switching tabs first would file the answer under the summary.
        try? await Task.sleep(nanoseconds: 400_000_000)
        view.endEditing(true)
        select(3)
        await record("6-summary")
        press("question-submit-control")
        await record("7-submitting")
        if let data = try? JSONSerialization.data(withJSONObject: audit, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: documents.appendingPathComponent("audit.json"), options: .atomic)
        }
    }
}

@main @MainActor final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.overrideUserInterfaceStyle = ProcessInfo.processInfo.environment["QUESTION_SCHEME"] == "dark" ? .dark : .light
        window.rootViewController = Carrier(); window.makeKeyAndVisible(); self.window = window
        return true
    }
}
