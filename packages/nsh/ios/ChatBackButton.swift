import UIKit
import NativeShell

@MainActor enum NativeChatBackButton {
    static func install(on surface: NshAppView) {
        surface.register(component: "yuri.chat.backButton") { ChatBackButtonOwner(context: $0) }
        surface.params["fixedNavigationBack"] = true
        surface.params["fixedNavigationBackReservesLeading"] = true
    }
}

@MainActor private final class ChatBackAnchor: UIView {
    var moved: (() -> Void)?
    override func didMoveToWindow() { super.didMoveToWindow(); moved?() }
}

@MainActor private final class ChatBackAppearance: UIViewController {
    var visibility: ((Bool) -> Void)?
    override func viewWillAppear(_ animated: Bool) { super.viewWillAppear(animated); visibility?(true) }
    override func viewWillDisappear(_ animated: Bool) { super.viewWillDisappear(animated); visibility?(false) }
}

@MainActor private final class ChatBackButtonOwner: NSObject, NshComponent {
    private let anchor = ChatBackAnchor(frame: .zero)
    private let appearance = ChatBackAppearance()
    private let overlay = UIView()
    private let button = UIButton(type: .system)
    private let context: NshComponentContext
    private weak var screen: UIViewController?
    private var visible = false
    private var transitioning = false
    private var progress: CGFloat = 0
    private var duration: TimeInterval = 0
    private var standalone = false
    private var disabled = false
    private var topInset: CGFloat = 0
    private var topConstraint: NSLayoutConstraint?
    private var leadingSpacer: UIBarButtonItem?
    private var leftItemsObservation: NSKeyValueObservation?
    var view: UIView { anchor }

    init(context: NshComponentContext) {
        self.context = context
        super.init()
        anchor.isUserInteractionEnabled = false
        anchor.accessibilityElementsHidden = true
        anchor.moved = { [weak self] in self?.attach() }
        appearance.visibility = { [weak self] visible in self?.show(visible) }
        overlay.translatesAutoresizingMaskIntoConstraints = false
        overlay.alpha = 0
        button.frame = CGRect(x: 0, y: 0, width: 44, height: 44)
        button.accessibilityIdentifier = "chat-header-back"
        var configuration: UIButton.Configuration
        if #available(iOS 26, *) { configuration = .glass() }
        else { configuration = .tinted(); configuration.baseBackgroundColor = .secondarySystemFill }
        configuration.image = UIImage(systemName: "chevron.backward")
        configuration.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 17, weight: .semibold)
        configuration.cornerStyle = .capsule
        configuration.contentInsets = .zero
        button.configuration = configuration
        button.addTarget(self, action: #selector(press), for: .touchUpInside)
        overlay.addSubview(button)
    }

    func setProp(_ name: String, _ value: Any?) {
        switch name {
        case "label": button.accessibilityLabel = value as? String
        case "identifier": button.accessibilityIdentifier = value as? String ?? "chat-header-back"
        case "standalone":
            standalone = (value as? Bool) == true
            if !transitioning, let screen { settle(screen.navigationController?.topViewController === screen) }
        case "disabled":
            disabled = (value as? Bool) == true
            button.isEnabled = !disabled
        case "topInset":
            topInset = max(0, CGFloat((value as? NSNumber)?.doubleValue ?? 0))
            topConstraint?.constant = topInset
        case "duration": duration = max(0, (value as? NSNumber)?.doubleValue ?? 0) / 1000
        case "progress":
            progress = min(1, max(0, CGFloat((value as? NSNumber)?.doubleValue ?? 0)))
            if !transitioning { applyCollapse(animated: true) }
        default: break
        }
    }

    func command(_ name: String, _ args: Any?) {
        guard name == "pop" else { return }
        // Let NSH finish dispatching the command before UIKit calls the stack delegate.
        DispatchQueue.main.async { [weak self] in
            guard let self, self.visible, !self.transitioning, !self.disabled, let screen = self.screen,
                  let navigation = screen.navigationController, navigation.topViewController === screen,
                  navigation.transitionCoordinator == nil else { return }
            navigation.popViewController(animated: true)
        }
    }

    private func attach() {
        guard anchor.window != nil else {
            overlay.removeFromSuperview()
            appearance.willMove(toParent: nil)
            appearance.view.removeFromSuperview()
            appearance.removeFromParent()
            clearLeadingSpacer()
            screen = nil
            transitioning = false
            overlay.alpha = 0
            return
        }
        var responder: UIResponder? = anchor.next
        while let current = responder, !(current is UIViewController) { responder = current.next }
        guard screen == nil, let owner = responder as? UIViewController, let navigation = owner.navigationController,
              let host = navigation.view else { return }
        screen = owner
        owner.addChild(appearance)
        anchor.addSubview(appearance.view)
        appearance.didMove(toParent: owner)

        // The navigation controller's root stays in place while its screens and bar items slide.
        host.addSubview(overlay)
        let top = overlay.topAnchor.constraint(equalTo: host.safeAreaLayoutGuide.topAnchor, constant: topInset)
        topConstraint = top
        NSLayoutConstraint.activate([
            overlay.leadingAnchor.constraint(equalTo: host.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            top,
            overlay.widthAnchor.constraint(equalToConstant: 44),
            overlay.heightAnchor.constraint(equalToConstant: 44),
        ])
        button.tintColor = navigation.navigationBar.tintColor
        leftItemsObservation = owner.navigationItem.observe(\.leftBarButtonItems, options: [.new]) { [weak self] _, _ in
            Task { @MainActor [weak self] in self?.syncLeadingSpacer() }
        }
        syncLeadingSpacer()
        applyCollapse(animated: false)
        show(navigation.topViewController === owner)
    }

    private func show(_ shown: Bool) {
        guard let screen, let navigation = screen.navigationController else { return }
        let shown = shown && (standalone || navigation.viewControllers.first !== screen)
        visible = shown
        guard !transitioning else { return }
        if let coordinator = screen.transitionCoordinator,
           coordinator.viewController(forKey: shown ? .to : .from) === screen {
            transitioning = true
            updateInteraction()
            if coordinator.animateAlongsideTransition(in: overlay.superview, animation: { [weak self] _ in
                self?.overlay.alpha = shown ? 1 : 0
            }, completion: { [weak self, weak screen, weak navigation] _ in
                guard let self, let screen, self.screen === screen else { return }
                self.transitioning = false
                self.settle(navigation?.topViewController === screen)
            }) { return }
            transitioning = false
        }
        settle(shown)
    }

    private func settle(_ shown: Bool) {
        visible = shown && (standalone || screen?.navigationController?.viewControllers.first !== screen)
        overlay.alpha = visible ? 1 : 0
        if visible, let host = overlay.superview { host.bringSubviewToFront(overlay) }
        syncLeadingSpacer()
        applyCollapse(animated: false)
    }

    private func makeLeadingSpacer() -> UIBarButtonItem {
        // UIKit 26 adds 8 pt of platter padding around custom bar items, matching the 44 pt fixed back button.
        let width: CGFloat
        if #available(iOS 26, *) { width = 36 } else { width = 44 }
        let spacer = UIView(frame: CGRect(x: 0, y: 0, width: width, height: 44))
        spacer.translatesAutoresizingMaskIntoConstraints = false
        spacer.isUserInteractionEnabled = false
        spacer.isAccessibilityElement = false
        spacer.accessibilityElementsHidden = true
        NSLayoutConstraint.activate([
            spacer.widthAnchor.constraint(equalToConstant: width),
            spacer.heightAnchor.constraint(equalToConstant: 44),
        ])
        let item = UIBarButtonItem(customView: spacer)
        item.isEnabled = false
        item.isAccessibilityElement = false
        if #available(iOS 26, *) {
            item.hidesSharedBackground = true
        }
        return item
    }

    private func syncLeadingSpacer() {
        guard let screen, let navigation = screen.navigationController else { return }
        let reserves = standalone || navigation.viewControllers.first !== screen
        let item = screen.navigationItem
        if reserves {
            if item.leftBarButtonItems?.isEmpty != false {
                let spacer = leadingSpacer ?? makeLeadingSpacer()
                leadingSpacer = spacer
                item.leftBarButtonItem = spacer
            }
        } else if let spacer = leadingSpacer, item.leftBarButtonItems == [spacer] {
            item.leftBarButtonItems = nil
        }
    }

    private func clearLeadingSpacer() {
        leftItemsObservation?.invalidate()
        leftItemsObservation = nil
        if let screen, let spacer = leadingSpacer, screen.navigationItem.leftBarButtonItems == [spacer] {
            screen.navigationItem.leftBarButtonItems = nil
        }
        leadingSpacer = nil
    }

    private func applyCollapse(animated: Bool) {
        updateInteraction()
        let height = screen?.navigationController?.navigationBar.bounds.height ?? 44
        let changes = {
            self.button.transform = CGAffineTransform(translationX: 0, y: -(height + 32) * self.progress)
            self.button.alpha = 1 - self.progress
        }
        if animated && duration > 0 && !UIAccessibility.isReduceMotionEnabled {
            UIView.animate(withDuration: duration, delay: 0, options: [.beginFromCurrentState, .curveEaseOut], animations: changes)
        } else {
            button.layer.removeAllAnimations()
            changes()
        }
    }

    private func updateInteraction() {
        overlay.isUserInteractionEnabled = visible && !transitioning && progress == 0
        overlay.accessibilityElementsHidden = !overlay.isUserInteractionEnabled
    }

    @objc private func press() {
        guard visible, !disabled, let screen, screen.navigationController?.topViewController === screen, !transitioning else { return }
        context.emit("press", [:])
    }
}
