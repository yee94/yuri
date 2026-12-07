import UIKit
import NativeShell

@MainActor enum NativeUsageOrbGlass {
    static func install(on surface: NshAppView) {
        guard #available(iOS 26.0, *) else { return }
        surface.register(component: "yuri.usage.orb.glass") { UsageOrbGlass(context: $0) }
    }
}

@available(iOS 26.0, *)
@MainActor private final class UsageOrbGlass: UIVisualEffectView, NshComponent {
    private let context: NshComponentContext
    private weak var orbContent: UIView?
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
        applyGlassEffect(tint: nextColor, animated: window != nil && orbContent != nil)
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
        guard orbContent == nil, !scheduled, window != nil else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in self?.installOrbContent() }
    }

    private func installOrbContent() {
        scheduled = false
        guard orbContent == nil, let window, let wrapper = superview?.superview,
              let content = wrapper.subviews.first(where: { $0.accessibilityIdentifier == "home-usage-dock" }),
              content.window === window else { return }
        // Move only the stable orb button into contentView so UIKit's interactive UIGlassEffect owns press shimmer and stretch.
        contentView.addSubview(content)
        orbContent = content
        if let appliedTint {
            applyGlassEffect(tint: appliedTint, animated: false)
        }
        context.emit("ready", [:])
    }
}
