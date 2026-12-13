import UIKit
import NativeShell

/// Owns the centered title capsule and the page-background fade under the transparent navigation bar.
/// The transcript hides UIKit's scroll edge effect so the page owns a single gradual blur.
@MainActor enum NativeChatHeaderEdge {
    static func install(on surface: NshAppView) {
        surface.register(component: "yuri.chat.headerEdge") { ChatHeaderEdgeOwner(context: $0) }
    }
}

/// The fade follows the navigation bar's collapse (`ChatHeaderCollapse`), so Web's header-owned fade goes with the header.
@MainActor enum NativeChatHeaderFade {
    private static let fades = NSMapTable<UINavigationBar, UIView>.weakToWeakObjects()
    static func register(_ fade: UIView, for bar: UINavigationBar) { fades.setObject(fade, forKey: bar) }
    /// Call inside the animation block that moves the bar.
    static func mirror(bar: UINavigationBar, progress: CGFloat) {
        guard let fade = fades.object(forKey: bar) else { return }
        fade.transform = CGAffineTransform(translationX: 0, y: -(bar.bounds.height + 32) * progress)
        fade.alpha = 1 - progress
    }
}

@MainActor private final class HeaderEdgeAnchorView: UIView {
    var changed: (() -> Void)?
    override func didMoveToWindow() { super.didMoveToWindow(); changed?() }
    override func layoutSubviews() { super.layoutSubviews(); changed?() }
}

@MainActor private final class HeaderGradientView: UIView {
    override class var layerClass: AnyClass { CAGradientLayer.self }
}

@MainActor private final class HeaderEdgeFadeView: UIView {
    private let blur = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterial))
    private let blurMask = HeaderGradientView()
    private let tint = HeaderGradientView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        addSubview(blur)
        addSubview(tint)
        NotificationCenter.default.addObserver(self, selector: #selector(updateTransparency),
            name: UIAccessibility.reduceTransparencyStatusDidChangeNotification, object: nil)
        updateTransparency()
    }

    required init?(coder: NSCoder) { fatalError() }

    @objc private func updateTransparency() {
        blur.isHidden = UIAccessibility.isReduceTransparencyEnabled
    }

    func update(color: UIColor, hold: CGFloat) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        tint.frame = bounds
        let locations: [NSNumber] = [0, NSNumber(value: Double(hold / bounds.height)), 1]
        let gradient = tint.layer as! CAGradientLayer
        gradient.colors = [color.cgColor, color.cgColor, color.withAlphaComponent(0).cgColor]
        gradient.locations = locations
        // Keep text diffused behind the controls, then soften the transition into the transcript.
        let blurHeight = bounds.height + 10
        let blurHold = hold + (bounds.height - hold) * 0.65
        let blurStops: [NSNumber] = [0, NSNumber(value: Double(blurHold / blurHeight)), 1]
        let mask = blurMask.layer as! CAGradientLayer
        let size = CGSize(width: bounds.width, height: blurHeight)
        guard blur.bounds.size != size || mask.locations != blurStops else { return }
        blur.frame = CGRect(origin: .zero, size: size)
        blurMask.frame = blur.bounds
        mask.colors = [UIColor.black.cgColor, UIColor.black.cgColor, UIColor.clear.cgColor]
        mask.locations = blurStops
        // UIKit copies the mask internally. Reapply it after changing its geometry.
        blur.mask = blurMask
    }
}

@MainActor private final class ChatHeaderEdgeOwner: NSObject, NshComponent {
    /// Points over which the page background fades out below the navigation bar.
    private static let fadeLength: CGFloat = 28
    /// Web `--yuri-mobile-header-fade`: the background at 85%, not opaque.
    private static let fadeOpacity: CGFloat = 0.85
    private static let transcriptID = "transcript"
    private static let hiddenEdgeScrollIDs: Set<String> = [transcriptID, "new-session-scroll"]
    private let anchor = HeaderEdgeAnchorView(frame: .zero)
    private let fade = HeaderEdgeFadeView(frame: .zero)
    private let context: NshComponentContext
    private let titleButton = UIButton(type: .system)
    private let title = UILabel()
    private let subtitle = UILabel()
    private let contextTrack = CAShapeLayer()
    private let contextFill = CAShapeLayer()
    private var titleWidth: CGFloat = 0
    var view: UIView { anchor }
    private var color = ""
    /// Assistant chats draw Web's own taller header scrim, so only the scroll-edge effect is switched off there.
    private var showsFade = true

    init(context: NshComponentContext) {
        self.context = context
        super.init()
        anchor.isUserInteractionEnabled = false
        anchor.accessibilityElementsHidden = true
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
        case "color": color = value as? String ?? ""; apply()
        case "fade": showsFade = value as? Bool ?? true; apply()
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
            fade.removeFromSuperview(); titleButton.removeFromSuperview(); return
        }
        hideScrollEdgeEffect(in: root, inside: false, isTranscript: false)
        let bar = navigation.navigationBar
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
        guard showsFade else { fade.removeFromSuperview(); return }
        keepTransparent(owner.navigationItem)
        let solid = root.safeAreaInsets.top
        guard solid > 0, root.bounds.width > 0 else { fade.removeFromSuperview(); return }
        let safeTop = root.window?.safeAreaInsets.top ?? 0
        let total: CGFloat, hold: CGFloat
        if #available(iOS 26, *), titleButton.superview === bar {
            // Keep the status bar shaded, then expose the transcript at the glass controls' lower edge.
            total = solid
            hold = min(safeTop, max(0, solid - bar.bounds.height))
        } else {
            total = solid + Self.fadeLength
            hold = min(total, safeTop + total * 0.35)
        }
        let base = (themeColor(color) ?? .systemBackground).withAlphaComponent(Self.fadeOpacity)
        // Keep the bar controls above the scrim. The collapse moves both together.
        if fade.superview !== root { fade.transform = bar.transform; fade.alpha = bar.alpha; root.addSubview(fade) }
        else if root.subviews.last !== fade { root.bringSubviewToFront(fade) }
        NativeChatHeaderFade.register(fade, for: bar)
        let identity = fade.transform
        fade.transform = .identity
        fade.frame = CGRect(x: 0, y: 0, width: root.bounds.width, height: total)
        fade.transform = identity
        fade.update(color: base, hold: hold)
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

    /// Only the transcript list and new-session scroll: sheets and other scroll views keep the system look.
    private func hideScrollEdgeEffect(in view: UIView, inside: Bool, isTranscript: Bool) {
        let nowTranscript = isTranscript || view.accessibilityIdentifier == Self.transcriptID
        let inside = inside || nowTranscript || view.accessibilityIdentifier.map({ Self.hiddenEdgeScrollIDs.contains($0) }) == true
        if inside, let scroll = view as? UIScrollView {
            if nowTranscript {
                // A tap anywhere on the header (the bar's glass button capsule included) otherwise starts UIKit's animated
                // "scroll to top", which the chat must never do: its history is read from the bottom.
                scroll.scrollsToTop = false
            }
            if #available(iOS 26.0, *) {
                // A list laid out upside down puts its visual top on the scroll view's bottom edge.
                let flipped = scroll.transform.d < 0 || scroll.layer.affineTransform().d < 0
                if flipped { scroll.bottomEdgeEffect.isHidden = true } else { scroll.topEdgeEffect.isHidden = true }
            }
        }
        for child in view.subviews { hideScrollEdgeEffect(in: child, inside: inside, isTranscript: nowTranscript) }
    }
}
