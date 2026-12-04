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
    private let restingGlass = UIGlassEffect(style: .regular)
    private let highlightedGlass: UIGlassEffect = {
        let effect = UIGlassEffect(style: .regular)
        effect.tintColor = UIColor { traits in
            UIColor.white.withAlphaComponent(traits.userInterfaceStyle == .dark ? 0.24 : 0.48)
        }
        return effect
    }()
    private let context: NshComponentContext
    private let press = AssistantComposerGlassPress()
    private weak var row: UIView?
    private var pressed = false
    private var ready = false
    var view: UIView { self }

    init(context: NshComponentContext) {
        self.context = context
        let effect = UIGlassContainerEffect()
        effect.spacing = 4
        group = UIVisualEffectView(effect: effect)
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        accessibilityElementsHidden = true
        addSubview(group)
        group.contentView.addSubview(attachment)
        group.contentView.addSubview(field)
        press.changed = { [weak self] pressed in self?.setPressed(pressed) }
    }

    required init?(coder: NSCoder) { nil }
    func setProp(_ name: String, _ value: Any?) {}

    override func didMoveToWindow() {
        super.didMoveToWindow()
        attachPress()
    }

    private func attachPress() {
        let owner = window == nil ? nil : sequence(first: superview, next: { $0?.superview })
            .first { $0?.accessibilityIdentifier == "bot-composer-row" } ?? nil
        guard owner !== row else { return }
        setPressed(false, animated: false)
        row?.removeGestureRecognizer(press)
        row = owner
        owner?.addGestureRecognizer(press)
    }

    private func setPressed(_ value: Bool, animated: Bool = true) {
        let next = value && !UIAccessibility.isReduceMotionEnabled
        guard next != pressed else { return }
        pressed = next
        let direction: CGFloat = effectiveUserInterfaceLayoutDirection == .rightToLeft ? -1 : 1
        let buttonTransform = next ? CGAffineTransform(translationX: 2 * direction, y: 0).scaledBy(x: 1.08, y: 1.08) : .identity
        let fieldTransform = next ? CGAffineTransform(scaleX: 1.04, y: 1.08) : .identity
        let buttonContent = row?.subviews.first { $0.accessibilityIdentifier == "composer-attach" }
        let fieldContent = row?.subviews.first { $0.accessibilityIdentifier == "bot-composer-field" }
        let update = {
            let glass = next ? self.highlightedGlass : self.restingGlass
            self.attachment.effect = glass
            self.field.effect = glass
            self.attachment.transform = buttonTransform
            self.field.transform = fieldTransform
            buttonContent?.transform = buttonTransform
            fieldContent?.transform = fieldTransform
        }
        if animated {
            UIView.animate(withDuration: next ? 0.16 : 0.28, delay: 0, usingSpringWithDamping: next ? 1 : 0.78,
                           initialSpringVelocity: 0, options: [.beginFromCurrentState, .allowUserInteraction], animations: update)
        } else {
            UIView.performWithoutAnimation(update)
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        attachPress()
        let diameter: CGFloat = 44
        let fieldWidth = max(0, bounds.width - diameter - 8)
        group.frame = bounds
        let leadingX = effectiveUserInterfaceLayoutDirection == .rightToLeft ? bounds.width - diameter : 0
        attachment.bounds = CGRect(x: 0, y: 0, width: diameter, height: diameter)
        attachment.center = CGPoint(x: leadingX + diameter / 2, y: bounds.midY)
        attachment.cornerConfiguration = .capsule()
        field.bounds = CGRect(x: 0, y: 0, width: fieldWidth, height: bounds.height)
        field.center = CGPoint(x: (leadingX == 0 ? diameter + 8 : 0) + fieldWidth / 2, y: bounds.midY)
        field.cornerConfiguration = .corners(radius: .fixed(24))
        if !ready && window != nil && fieldWidth > 0 && bounds.height > 0 {
            ready = true
            context.emit("ready", [:])
        }
    }
}

@MainActor private final class AssistantComposerGlassPress: UIGestureRecognizer, UIGestureRecognizerDelegate {
    var changed: ((Bool) -> Void)?

    init() {
        super.init(target: nil, action: nil)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
        delegate = self
    }

    override func canPrevent(_ other: UIGestureRecognizer) -> Bool { false }
    override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }
    nonisolated func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) { changed?(true) }
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { state = .failed; changed?(false) }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { state = .failed; changed?(false) }
    override func reset() { super.reset(); changed?(false) }
}
