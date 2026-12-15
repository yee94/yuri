import UIKit
import NativeShell

@MainActor enum NativeTtsPlayerGlass {
    static func install(on surface: NshAppView) {
        guard #available(iOS 26.0, *) else { return }
        surface.params["nativeTtsPlayerGlass"] = true
        surface.register(component: "yuri.tts.player.glass") { TtsPlayerGlass(context: $0) }
    }
}

@available(iOS 26.0, *)
@MainActor private final class TtsPlayerGlass: UIVisualEffectView, NshComponent {
    private let context: NshComponentContext
    private weak var pillContent: UIView?
    private var scheduled = false
    private var lastTintSpec = ""
    private var appliedTint: UIColor?
    var view: UIView { self }

    init(context: NshComponentContext) {
        self.context = context
        let glass = UIGlassEffect(style: .regular)
        glass.isInteractive = true
        super.init(effect: glass)
        cornerConfiguration = .capsule()
    }

    required init?(coder: NSCoder) { nil }

    func setProp(_ name: String, _ value: Any?) {
        guard name == "tint" else { return }
        let spec = value as? String ?? ""
        guard spec != lastTintSpec else { return }
        lastTintSpec = spec
        let nextColor = Self.parseTint(spec)
        appliedTint = nextColor
        applyGlassEffect(tint: nextColor, animated: window != nil && pillContent != nil)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        scheduleInstall()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scheduleInstall()
    }

    private func applyGlassEffect(tint: UIColor?, animated: Bool) {
        let glass = UIGlassEffect(style: .regular)
        glass.isInteractive = true
        glass.tintColor = tint
        if animated && !UIAccessibility.isReduceMotionEnabled {
            UIView.animate(withDuration: 0.35, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
                self.effect = glass
            }
        } else {
            self.effect = glass
        }
    }

    private static func parseTint(_ spec: String) -> UIColor? {
        let parts = spec.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
        guard parts.count == 4 else { return nil }
        return UIColor(
            red: CGFloat(max(0, min(255, parts[0])) / 255.0),
            green: CGFloat(max(0, min(255, parts[1])) / 255.0),
            blue: CGFloat(max(0, min(255, parts[2])) / 255.0),
            alpha: CGFloat(max(0, min(1, parts[3])))
        )
    }

    private func scheduleInstall() {
        guard pillContent == nil, !scheduled, window != nil else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in self?.installPillContent() }
    }

    private func installPillContent() {
        scheduled = false
        guard pillContent == nil, let window else { return }
        let container = superview?.superview
        let content = container?.subviews.first(where: { $0.accessibilityIdentifier == "tts-media-player-pill" })
            ?? superview?.subviews.first(where: { $0.accessibilityIdentifier == "tts-media-player-pill" })
        guard let content, content.window === window else { return }
        contentView.addSubview(content)
        pillContent = content
        if let appliedTint {
            applyGlassEffect(tint: appliedTint, animated: false)
        }
        context.emit("ready", [:])
    }
}
