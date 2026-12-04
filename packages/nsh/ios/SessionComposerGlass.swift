import UIKit
import NativeShell

@MainActor enum NativeSessionComposerGlass {
    static func install(on surface: NshAppView) {
        guard #available(iOS 26.0, *) else { return }
        surface.register(component: "yuri.session.composer.glass") { SessionComposerGlass(context: $0) }
    }
}

@available(iOS 26.0, *)
@MainActor private final class SessionComposerGlass: UIVisualEffectView, NshComponent {
    private let context: NshComponentContext
    private weak var card: UIView?
    private var scheduled = false
    var view: UIView { self }

    init(context: NshComponentContext) {
        self.context = context
        let glass = UIGlassEffect(style: .regular)
        glass.isInteractive = true
        super.init(effect: glass)
        cornerConfiguration = .corners(radius: .fixed(24))
    }

    required init?(coder: NSCoder) { nil }
    func setProp(_ name: String, _ value: Any?) {}

    override func didMoveToWindow() {
        super.didMoveToWindow()
        scheduleInstall()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scheduleInstall()
    }

    private func scheduleInstall() {
        guard card == nil, !scheduled, window != nil else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in self?.installCard() }
    }

    private func installCard() {
        scheduled = false
        guard card == nil, let window, let wrapper = superview?.superview,
              let content = wrapper.subviews.first(where: {
                  $0.accessibilityIdentifier == "composer-glass" || $0.accessibilityIdentifier == "new-session-composer-glass"
              }),
              content.window === window else { return }
        // Move only the stable layout root. NSH still mounts and updates its dynamic children in place.
        contentView.addSubview(content)
        card = content
        context.emit("ready", [:])
    }
}
