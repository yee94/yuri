import UIKit
import NativeShell

@MainActor enum NavigationBridge {
    static func install(on surface: NshAppView) {
        let keyboardHandoff = NavigationKeyboardHandoff()
        surface.handle("navigation.keyboard-handoff") { [weak surface] input, reply in
            let options = input as? [String: Any]
            if let ticket = options?["cancel"] as? Int {
                keyboardHandoff.cancel(ticket)
                reply.resolve(nil)
                return
            }
            reply.resolve(surface.flatMap { keyboardHandoff.begin(in: $0) })
        }
        surface.handle("navigation.anchor") { [weak surface] input, reply in
            guard let surface,
                  let id = (input as? [String: Any])?["id"] as? String,
                  ["chat-header-metadata", "chat-header-options"].contains(id),
                  let window = surface.window,
                  let anchor = find(id, in: window),
                  !anchor.isHidden, anchor.alpha > 0 else { reply.resolve(nil); return }
            let bounds = anchor.convert(anchor.bounds, to: surface)
            guard bounds.width > 0, bounds.height > 0, surface.bounds.intersects(bounds) else { reply.resolve(nil); return }
            reply.resolve(["origin": ["x": bounds.minX, "y": bounds.minY], "size": ["width": bounds.width, "height": bounds.height]])
        }
    }

    private static func find(_ id: String, in view: UIView) -> UIView? {
        if view.accessibilityIdentifier == id { return view }
        for child in view.subviews {
            if let match = find(id, in: child) { return match }
        }
        return nil
    }
}

@MainActor private final class NavigationKeyboardHandoff: NSObject, UITextViewDelegate {
    private var ticket = 0
    private var keeper: UITextView?

    func begin(in surface: UIView) -> Int? {
        guard keeper == nil, let window = surface.window, window.isKeyWindow,
              let source = focusedEditor(in: surface), source.markedTextRange == nil else { return nil }

        // NSH ends editing on the outgoing controller. The responder must be outside its view hierarchy.
        let view = UITextView(frame: CGRect(x: -20, y: -20, width: 1, height: 1))
        view.keyboardType = source.keyboardType
        view.keyboardAppearance = source.keyboardAppearance
        view.returnKeyType = source.returnKeyType
        view.autocapitalizationType = source.autocapitalizationType
        view.autocorrectionType = source.autocorrectionType
        view.spellCheckingType = source.spellCheckingType
        view.isAccessibilityElement = false
        view.accessibilityElementsHidden = true
        view.delegate = self
        window.addSubview(view)
        guard view.becomeFirstResponder() else { view.removeFromSuperview(); return nil }

        ticket += 1
        let current = ticket
        keeper = view
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.cancel(current) }
        return current
    }

    func cancel(_ ticket: Int) {
        guard self.ticket == ticket, let view = keeper else { return }
        keeper = nil
        view.delegate = nil
        view.removeFromSuperview()
    }

    func textViewDidEndEditing(_ textView: UITextView) {
        guard textView === keeper else { return }
        let current = ticket
        DispatchQueue.main.async { [weak self] in self?.cancel(current) }
    }

    func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool { false }

    private func focusedEditor(in view: UIView) -> UITextView? {
        if view.isFirstResponder { return view as? UITextView }
        return view.subviews.lazy.compactMap { self.focusedEditor(in: $0) }.first
    }
}
