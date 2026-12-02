import UIKit
import NativeShell

@MainActor final class NativeSwitch: NSObject, NshComponent {
    private let control = UISwitch()
    private let context: NshComponentContext
    private var checked = false
    var view: UIView { control }

    static func install(on surface: NshAppView) {
        surface.register(component: "yuri.switch") { NativeSwitch(context: $0) }
        surface.params["nativeSwitch"] = true
    }

    private init(context: NshComponentContext) {
        self.context = context
        super.init()
        control.addTarget(self, action: #selector(changed), for: .valueChanged)
        context.setSize(control.sizeThatFits(.zero))
    }

    func setProp(_ name: String, _ value: Any?) {
        switch name {
        case "checked":
            checked = value as? Bool ?? false
            showChecked()
        case "revision": showChecked()
        case "disabled": control.isEnabled = !(value as? Bool ?? false)
        case "accessibilityLabel": control.accessibilityLabel = value as? String
        case "tint": control.onTintColor = Self.color(value as? String)
        default: break
        }
    }

    private func showChecked() {
        if control.isOn != checked { control.setOn(checked, animated: control.window != nil) }
    }

    @objc private func changed() { context.emit("change", ["checked": control.isOn]) }

    private static func color(_ text: String?) -> UIColor? {
        guard let text, text.first == "#", text.count == 9, let rgba = UInt32(text.dropFirst(), radix: 16) else { return nil }
        return UIColor(red: CGFloat(rgba >> 24) / 255, green: CGFloat((rgba >> 16) & 255) / 255,
                       blue: CGFloat((rgba >> 8) & 255) / 255, alpha: CGFloat(rgba & 255) / 255)
    }
}
