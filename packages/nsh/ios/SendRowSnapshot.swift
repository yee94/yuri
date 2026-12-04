import UIKit
import NativeShell

@MainActor enum NativeSendRowSnapshot {
    static func install(on surface: NshAppView) {
        surface.register(component: "yuri.chat.sendRowSnapshot") { SendRowSnapshotView(context: $0) }
    }
}

@MainActor private final class SendRowSnapshotView: UIImageView, NshComponent {
    private let context: NshComponentContext
    private var attempted = false
    var view: UIView { self }

    init(context: NshComponentContext) {
        self.context = context
        super.init(frame: .zero)
        contentMode = .topLeft
        isUserInteractionEnabled = false
        accessibilityElementsHidden = true
    }

    required init?(coder: NSCoder) { nil }

    func setProp(_ name: String, _ value: Any?) {}

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard window != nil, !attempted else { return }
        DispatchQueue.main.async { [weak self] in self?.capture() }
    }

    private func capture() {
        guard let window, !attempted else { return }
        attempted = true
        guard let host = superview, let row = host.superview,
              let source = row.subviews.first(where: { $0 !== host && $0.accessibilityIdentifier == "send-row-snapshot-source" }),
              source.window === window else { context.emit("unavailable", [:]); return }
        let size = source.bounds.size
        guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 else { context.emit("unavailable", [:]); return }
        let scale = min(window.screen.scale, sqrt(2_000_000 / (size.width * size.height)))
        guard size.width * scale >= 1, size.height * scale >= 1 else { context.emit("unavailable", [:]); return }

        let format = UIGraphicsImageRendererFormat()
        format.opaque = false
        format.scale = scale
        // Render the row's own layer. Its ancestors may clip or hide it until the flight starts.
        image = UIGraphicsImageRenderer(size: size, format: format).image { source.layer.render(in: $0.cgContext) }
        context.emit("ready", ["width": size.width, "height": size.height])
    }
}
