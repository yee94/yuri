import UIKit
import NativeShell

@MainActor extension GuiPluginPreviewBridge {
    func installInlineContent(on app: NshAppView) {
        app.register(component: "yuri.gui.previewContent") { [weak self] _ in GuiPluginInlineContent(bridge: self) }
    }
}

@MainActor private final class GuiPluginInlineContainer: UIView {
    var changed: (() -> Void)?
    override func didMoveToWindow() { super.didMoveToWindow(); changed?() }
}

/// Hosts the matched file surface inside the resource sheet that requested it.
@MainActor private final class GuiPluginInlineContent: NshComponent {
    private let container = GuiPluginInlineContainer()
    var view: UIView { container }
    private weak var bridge: GuiPluginPreviewBridge?
    private var ticket: String?
    init(bridge: GuiPluginPreviewBridge?) {
        self.bridge = bridge
        container.clipsToBounds = true
        container.changed = { [weak self] in self?.attach() }
    }
    func setProp(_ name: String, _ value: Any?) {
        guard name == "ticket" else { return }
        ticket = value as? String; attach()
    }
    private func attach() { bridge?.attachInline(ticket, in: container) }
}
