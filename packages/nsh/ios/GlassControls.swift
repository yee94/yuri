import UIKit
import NativeShell

/// System controls that take on Liquid Glass on iOS 26 and keep their standard look on earlier systems.
@MainActor enum NativeGlassControls {
    static func install(on surface: NshAppView) {
        surface.register(component: "yuri.glass.button") { GlassButton(context: $0) }
        surface.register(component: "yuri.glass.segments") { GlassSegments(context: $0) }
        surface.params["nativeGlassControls"] = true
    }
}

/// A capsule button. The component is as tall as a touch target; the capsule is centered in it.
@MainActor private final class GlassButton: UIView, NshComponent {
    private static let touchHeight: CGFloat = 44
    private static let capsuleHeight: CGFloat = 36
    private let context: NshComponentContext
    private let button = UIButton(type: .system)
    private var title = ""
    private var symbol: String?
    private var prominent = false
    private var busy = false
    private var tint: UIColor?
    private var content: UIColor?
    private var reported = CGSize.zero
    var view: UIView { self }

    init(context: NshComponentContext) {
        self.context = context
        super.init(frame: .zero)
        button.addTarget(self, action: #selector(press), for: .touchUpInside)
        addSubview(button)
    }

    required init?(coder: NSCoder) { nil }

    func setProp(_ name: String, _ value: Any?) {
        switch name {
        case "title": title = value as? String ?? ""
        case "symbol": symbol = value as? String
        case "prominent": prominent = value as? Bool ?? false
        case "busy": busy = value as? Bool ?? false
        case "disabled": button.isEnabled = !(value as? Bool ?? false)
        case "dark": overrideUserInterfaceStyle = value as? Bool == true ? .dark : .light
        case "tint": tint = NativeSwitch.color(value as? String)
        case "content": content = NativeSwitch.color(value as? String)
        case "identifier": button.accessibilityIdentifier = value as? String
        default: return
        }
        apply()
    }

    private func apply() {
        var configuration: UIButton.Configuration
        if #available(iOS 26.0, *) { configuration = prominent ? .prominentGlass() : .glass() }
        else { configuration = prominent ? .filled() : .gray() }
        configuration.cornerStyle = .capsule
        configuration.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 14, bottom: 0, trailing: 14)
        configuration.imagePadding = 5
        configuration.titleLineBreakMode = .byTruncatingTail
        var text = AttributeContainer()
        text.font = .systemFont(ofSize: 15, weight: .semibold)
        configuration.attributedTitle = AttributedString(title, attributes: text)
        configuration.image = symbol.flatMap { UIImage(systemName: $0) }
        configuration.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 12, weight: .bold)
        configuration.showsActivityIndicator = busy
        if prominent, button.isEnabled || busy {
            configuration.baseBackgroundColor = tint
            configuration.baseForegroundColor = content
        } else {
            configuration.baseForegroundColor = button.isEnabled ? .label : .tertiaryLabel
        }
        button.configuration = configuration
        button.accessibilityLabel = title
        let size = CGSize(width: ceil(button.sizeThatFits(CGSize(width: CGFloat.greatestFiniteMagnitude, height: Self.capsuleHeight)).width), height: Self.touchHeight)
        if size != reported { reported = size; context.setSize(size) }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        button.frame = CGRect(x: 0, y: (bounds.height - Self.capsuleHeight) / 2, width: bounds.width, height: Self.capsuleHeight)
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard isUserInteractionEnabled, !isHidden, button.isEnabled, bounds.contains(point) else { return nil }
        return button
    }

    @objc private func press() {
        guard !busy else { return }
        context.emit("press", [:])
    }
}

/// The system segmented control as numbered steps. A finished step shows a check mark.
@MainActor private final class GlassSegments: UIView, NshComponent {
    private struct Segment: Equatable {
        let id: String
        let label: String
        let text: String
        let symbol: String?
    }

    private static let segmentWidth: CGFloat = 38
    private static let height: CGFloat = 32
    private let context: NshComponentContext
    private let control = UISegmentedControl()
    private var segments: [Segment] = []
    private var selected = ""
    var view: UIView { self }

    init(context: NshComponentContext) {
        self.context = context
        super.init(frame: .zero)
        control.addTarget(self, action: #selector(changed), for: .valueChanged)
        addSubview(control)
    }

    required init?(coder: NSCoder) { nil }

    func setProp(_ name: String, _ value: Any?) {
        switch name {
        case "items": update((value as? [[String: Any]] ?? []).compactMap { item in
            guard let id = item["id"] as? String else { return nil }
            return Segment(id: id, label: item["label"] as? String ?? id, text: item["text"] as? String ?? "", symbol: item["symbol"] as? String)
        })
        case "selected":
            selected = value as? String ?? ""
            showSelected()
        case "dark": overrideUserInterfaceStyle = value as? Bool == true ? .dark : .light
        case "label": control.accessibilityLabel = value as? String
        case "identifier": control.accessibilityIdentifier = value as? String
        default: break
        }
    }

    private func update(_ next: [Segment]) {
        guard next != segments else { return }
        let sameSteps = next.map(\.id) == segments.map(\.id)
        let previous = segments
        segments = next
        if sameSteps {
            // Replacing only the changed glyph keeps a drag on the glass thumb alive.
            for (index, segment) in next.enumerated() where segment != previous[index] { control.setImage(Self.image(segment), forSegmentAt: index) }
            return
        }
        control.removeAllSegments()
        for (index, segment) in next.enumerated() { control.insertSegment(with: Self.image(segment), at: index, animated: false) }
        context.setSize(CGSize(width: CGFloat(next.count) * Self.segmentWidth, height: Self.height))
        showSelected()
    }

    private func showSelected() {
        let index = segments.firstIndex { $0.id == selected } ?? UISegmentedControl.noSegment
        if control.selectedSegmentIndex != index { control.selectedSegmentIndex = index }
    }

    /// Images carry the spoken name, which a segment's short title could not.
    private static func image(_ segment: Segment) -> UIImage? {
        let image: UIImage?
        if let symbol = segment.symbol {
            let source = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold))
            // Rasterize to give every segment a distinct UIImage; SF Symbols are cached and
            // mutating their accessibilityLabel otherwise makes all completed steps speak alike.
            image = source.map { symbol in
                UIGraphicsImageRenderer(size: CGSize(width: 16, height: 16)).image { _ in symbol.draw(in: CGRect(x: 1, y: 1, width: 14, height: 14)) }.withRenderingMode(.alwaysTemplate)
            }
        } else {
            let text = NSAttributedString(string: segment.text, attributes: [.font: UIFont.monospacedDigitSystemFont(ofSize: 14, weight: .semibold)])
            image = UIGraphicsImageRenderer(size: text.size()).image { _ in text.draw(at: .zero) }.withRenderingMode(.alwaysTemplate)
        }
        image?.accessibilityLabel = segment.label
        return image
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        control.frame = bounds
    }

    @objc private func changed() {
        guard segments.indices.contains(control.selectedSegmentIndex) else { return }
        selected = segments[control.selectedSegmentIndex].id
        context.emit("change", ["id": selected])
    }
}
