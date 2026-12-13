import UIKit
import NativeShell

/// The bar stays clear. UIKit diffuses the scrolling content behind its controls.
@MainActor enum NativeChatHeaderEdge {
    static func install(on surface: NshAppView) {
        surface.register(component: "yuri.chat.headerEdge") { ChatHeaderEdgeOwner(context: $0) }
    }
}

@MainActor private final class HeaderEdgeAnchorView: UIView {
    var changed: (() -> Void)?
    override func didMoveToWindow() { super.didMoveToWindow(); changed?() }
    override func safeAreaInsetsDidChange() { super.safeAreaInsetsDidChange(); changed?() }
    override func layoutSubviews() { super.layoutSubviews(); changed?() }
}

@MainActor private final class ChatHeaderEdgeOwner: NSObject, NshComponent {
    private static let transcriptID = "transcript"
    private let anchor = HeaderEdgeAnchorView(frame: .zero)
    private let statusContainer = UIView()
    private let statusGuide = UILabel()
    private var barEdge: UIInteraction?
    private var statusEdge: UIInteraction?
    private let context: NshComponentContext
    private let titleButton = UIButton(type: .system)
    private let title = UILabel()
    private let subtitle = UILabel()
    private let contextTrack = CAShapeLayer()
    private let contextFill = CAShapeLayer()
    private var titleWidth: CGFloat = 0
    var view: UIView { anchor }
    /// Assistant chats draw Web's own taller header scrim, so only the scroll-edge effect is switched off there.
    private var showsFade = true

    init(context: NshComponentContext) {
        self.context = context
        super.init()
        anchor.isUserInteractionEnabled = false
        anchor.accessibilityElementsHidden = true
        statusContainer.isUserInteractionEnabled = false
        statusContainer.accessibilityElementsHidden = true
        statusContainer.addSubview(statusGuide)
        title.font = .systemFont(ofSize: 15, weight: .semibold)
        subtitle.font = .systemFont(ofSize: 11)
        for label in [title, subtitle] {
            label.textAlignment = .center
            label.lineBreakMode = .byTruncatingTail
            label.adjustsFontForContentSizeCategory = true
            label.isAccessibilityElement = false
        }
        subtitle.isHidden = true
        var configuration: UIButton.Configuration
        if #available(iOS 26, *) { configuration = .glass() }
        else { configuration = .tinted(); configuration.baseBackgroundColor = .secondarySystemFill }
        configuration.cornerStyle = .capsule
        configuration.contentInsets = .zero
        titleButton.configuration = configuration
        titleButton.accessibilityIdentifier = "chat-header-details"
        titleButton.addTarget(self, action: #selector(pressTitle), for: .touchUpInside)
        let labels = UIStackView(arrangedSubviews: [title, subtitle])
        labels.axis = .vertical
        labels.isUserInteractionEnabled = false
        labels.translatesAutoresizingMaskIntoConstraints = false
        titleButton.addSubview(labels)
        let ring = UIView()
        ring.isUserInteractionEnabled = false
        ring.accessibilityElementsHidden = true
        ring.translatesAutoresizingMaskIntoConstraints = false
        titleButton.addSubview(ring)
        let ringSize: CGFloat = 20, ringInset: CGFloat = 10, labelGap: CGFloat = 8
        let ringCenter = ringSize / 2
        let circle = UIBezierPath(arcCenter: CGPoint(x: ringCenter, y: ringCenter), radius: ringCenter - 2,
                                  startAngle: -.pi / 2, endAngle: 3 * .pi / 2, clockwise: true)
        for layer in [contextTrack, contextFill] {
            layer.path = circle.cgPath
            layer.fillColor = nil
            layer.lineWidth = 2
            ring.layer.addSublayer(layer)
        }
        contextTrack.strokeColor = UIColor.secondaryLabel.withAlphaComponent(0.4).cgColor
        contextFill.lineCap = .round
        contextFill.strokeEnd = 0
        NSLayoutConstraint.activate([
            labels.leadingAnchor.constraint(equalTo: titleButton.leadingAnchor, constant: ringInset + ringSize + labelGap),
            labels.trailingAnchor.constraint(equalTo: ring.leadingAnchor, constant: -labelGap),
            labels.centerYAnchor.constraint(equalTo: titleButton.centerYAnchor),
            ring.trailingAnchor.constraint(equalTo: titleButton.trailingAnchor, constant: -ringInset),
            ring.centerYAnchor.constraint(equalTo: titleButton.centerYAnchor),
            ring.widthAnchor.constraint(equalToConstant: ringSize),
            ring.heightAnchor.constraint(equalToConstant: ringSize),
        ])
        anchor.changed = { [weak self] in self?.apply() }
    }

    func setProp(_ name: String, _ value: Any?) {
        switch name {
        case "scrollReady":
            // The list ref may arrive before the native mount transaction has finished.
            apply()
            DispatchQueue.main.async { [weak self] in self?.apply() }
        case "fade":
            showsFade = value as? Bool ?? true
            apply()
            DispatchQueue.main.async { [weak self] in self?.apply() }
        case "title": title.text = value as? String; titleButton.accessibilityLabel = title.text; apply()
        case "titleColor": title.textColor = themeColor(value as? String ?? "") ?? .label
        case "subtitle":
            subtitle.text = value as? String
            subtitle.isHidden = subtitle.text?.isEmpty != false
            titleButton.accessibilityValue = subtitle.text
        case "subtitleColor":
            let color = themeColor(value as? String ?? "") ?? .secondaryLabel
            subtitle.textColor = color
            contextTrack.strokeColor = color.withAlphaComponent(0.4).cgColor
        case "titleHint": titleButton.accessibilityHint = value as? String
        case "titleEnabled":
            titleButton.isEnabled = value as? Bool ?? false
            // The session sheet flips this and rebuilds the right bar item; the new item needs its shared background hidden again.
            apply()
            DispatchQueue.main.async { [weak self] in self?.apply() }
        case "titleWidth": titleWidth = max(0, CGFloat((value as? NSNumber)?.doubleValue ?? 0)); apply()
        case "contextProgress":
            let ratio = (value as? NSNumber)?.doubleValue ?? 0
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            contextFill.strokeEnd = ratio.isFinite ? CGFloat(min(1, max(0, ratio))) : 0
            CATransaction.commit()
        case "contextColor": contextFill.strokeColor = themeColor(value as? String ?? "")?.cgColor
        default: break
        }
    }

    @objc private func pressTitle() { context.emit("press", [:]) }

    private func themeColor(_ color: String) -> UIColor? {
        let digits = color.hasPrefix("#") ? String(color.dropFirst()) : color
        guard digits.count == 6 || digits.count == 8, let value = UInt32(digits.prefix(6), radix: 16) else { return nil }
        return UIColor(red: CGFloat((value >> 16) & 0xff) / 255, green: CGFloat((value >> 8) & 0xff) / 255, blue: CGFloat(value & 0xff) / 255, alpha: 1)
    }

    private func apply() {
        var responder: UIResponder? = anchor
        var owner: UIViewController?
        while let current = responder {
            if let controller = current as? UIViewController { owner = controller; break }
            responder = current.next
        }
        guard anchor.window != nil, let owner, let root = owner.viewIfLoaded,
              let navigation = owner.navigationController, navigation.topViewController === owner else {
            detachEdge(); titleButton.removeFromSuperview(); return
        }
        let bar = navigation.navigationBar
        if showsFade { keepTransparent(owner.navigationItem) }
        configureEdge(in: root, bar: bar)
        let menuItem = owner.navigationItem.rightBarButtonItem
        if #available(iOS 26, *), let menuItem, !menuItem.hidesSharedBackground {
            // The MenuButton supplies its own circular glass; the shared background would stack a second circle.
            menuItem.hidesSharedBackground = true
        }
        if showsFade, title.text?.isEmpty == false, titleWidth > 0, bar.bounds.width > 0 {
            let center = bar.bounds.midX
            let gap: CGFloat = 8
            let trailing = menuItem?.customView.flatMap { view in
                view.isDescendant(of: bar) && view.bounds.width > 0 ? view.convert(view.bounds, to: bar).minX : nil
            }
            let available = trailing.map { max(0, 2 * ($0 - center - gap)) } ?? titleWidth
            let width = min(titleWidth, available)
            if titleButton.superview !== bar { bar.addSubview(titleButton) }
            titleButton.frame = CGRect(x: center - width / 2, y: bar.bounds.minY, width: width, height: 44)
        } else {
            titleButton.removeFromSuperview()
        }
    }

    // Keep overrides local to this page, including compact scroll-edge transitions.
    private func keepTransparent(_ item: UINavigationItem) {
        for key in [\UINavigationItem.standardAppearance, \.scrollEdgeAppearance, \.compactAppearance, \.compactScrollEdgeAppearance] {
            if let current = item[keyPath: key], current.backgroundEffect == nil,
               current.backgroundImage == nil, (current.backgroundColor?.cgColor.alpha ?? 0) == 0,
               current.shadowImage == nil, (current.shadowColor?.cgColor.alpha ?? 0) == 0 { continue }
            let clear = item[keyPath: key]?.copy() as? UINavigationBarAppearance ?? UINavigationBarAppearance()
            clear.configureWithTransparentBackground()
            clear.shadowColor = nil
            item[keyPath: key] = clear
        }
    }

    // Stop at the outer scroll view. Code blocks and sheets own their own edges.
    private func pageScroll(in view: UIView, target: String? = nil) -> (UIScrollView, String)? {
        let id = view.accessibilityIdentifier
        let target = target ?? (id == Self.transcriptID || id == "new-session-scroll" ? id : nil)
        if let target, let scroll = view as? UIScrollView { return (scroll, target) }
        for child in view.subviews {
            if let scroll = pageScroll(in: child, target: target) { return scroll }
        }
        return nil
    }

    private func detachEdge() {
        statusContainer.removeFromSuperview()
        if let barEdge { barEdge.view?.removeInteraction(barEdge) }
        if let statusEdge { statusEdge.view?.removeInteraction(statusEdge) }
        barEdge = nil
        statusEdge = nil
    }

    private func configureEdge(in root: UIView, bar: UINavigationBar) {
        guard let (scroll, id) = pageScroll(in: root) else { detachEdge(); return }
        // A tap anywhere on the header (the bar's glass button capsule included) otherwise starts UIKit's animated
        // "scroll to top", which the chat must never do: its history is read from the bottom.
        if id == Self.transcriptID { scroll.scrollsToTop = false }
        guard #available(iOS 26, *) else { return }
        // A list laid out upside down puts its visual top on the scroll view's bottom edge.
        let flipped = scroll.transform.d < 0 || scroll.layer.affineTransform().d < 0
        let effect = flipped ? scroll.bottomEdgeEffect : scroll.topEdgeEffect
        if effect.style != .soft { effect.style = .soft }
        if effect.isHidden == showsFade { effect.isHidden = !showsFade }
        guard showsFade else { detachEdge(); return }
        let edge: UIRectEdge = flipped ? .bottom : .top
        func bind(_ existing: UIInteraction?, to container: UIView) -> UIInteraction {
            let interaction = existing as? UIScrollEdgeElementContainerInteraction ?? UIScrollEdgeElementContainerInteraction()
            if interaction.scrollView !== scroll { interaction.scrollView = scroll }
            if interaction.edge != edge { interaction.edge = edge }
            if interaction.view !== container { container.addInteraction(interaction) }
            return interaction
        }
        barEdge = bind(barEdge, to: bar)
        // An empty label gives UIKit a fixed status-icon footprint on the same soft edge.
        let top = root.window?.safeAreaInsets.top ?? 0
        guard id == Self.transcriptID, top > 0 else { statusContainer.removeFromSuperview(); return }
        statusContainer.frame = CGRect(x: 0, y: 0, width: root.bounds.width, height: top * 0.6)
        statusGuide.frame = statusContainer.bounds
        if statusContainer.superview !== root { root.addSubview(statusContainer) }
        statusEdge = bind(statusEdge, to: statusContainer)
    }
}
