import UIKit
import NativeShell

@MainActor enum NativeAssistantComposerGlass {
    static func install(on surface: NshAppView) {
        guard #available(iOS 26.0, *) else { return }
        surface.register(component: "yuri.assistant.composer.glass") { AssistantComposerGlass(context: $0) }
    }
}

@available(iOS 26.0, *)
@MainActor private final class AssistantComposerGlass: UIView, NshComponent {
    private let group: UIVisualEffectView
    private let attachment = UIVisualEffectView(effect: UIGlassEffect(style: .regular))
    private let field = UIVisualEffectView(effect: UIGlassEffect(style: .regular))
    private let context: NshComponentContext
    private var ready = false
    var view: UIView { self }

    init(context: NshComponentContext) {
        self.context = context
        let effect = UIGlassContainerEffect()
        effect.spacing = 20
        group = UIVisualEffectView(effect: effect)
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        accessibilityElementsHidden = true
        addSubview(group)
        group.contentView.addSubview(attachment)
        group.contentView.addSubview(field)
    }

    required init?(coder: NSCoder) { nil }
    func setProp(_ name: String, _ value: Any?) {}

    override func layoutSubviews() {
        super.layoutSubviews()
        let diameter: CGFloat = 44
        let fieldWidth = max(0, bounds.width - diameter - 8)
        group.frame = bounds
        let leadingX = effectiveUserInterfaceLayoutDirection == .rightToLeft ? bounds.width - diameter : 0
        attachment.frame = CGRect(x: leadingX, y: (bounds.height - diameter) / 2, width: diameter, height: diameter)
        attachment.cornerConfiguration = .capsule()
        field.frame = CGRect(x: leadingX == 0 ? diameter + 8 : 0, y: 0, width: fieldWidth, height: bounds.height)
        field.cornerConfiguration = .capsule()
        if !ready && window != nil && fieldWidth > 0 && bounds.height > 0 {
            ready = true
            context.emit("ready", [:])
        }
    }
}
