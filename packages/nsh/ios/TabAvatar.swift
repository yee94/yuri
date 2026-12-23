import UIKit
import NativeShell

@MainActor enum NativeTabAvatar {
    static func install(on surface: NshAppView) {
        surface.register(component: "yuri.tabAvatar") { _ in TabAvatarOwner() }
    }
}

@MainActor private final class TabAvatarAnchor: UIView {
    var changed: (() -> Void)?
    override func didMoveToWindow() { super.didMoveToWindow(); changed?() }
    override func layoutSubviews() { super.layoutSubviews(); changed?() }
}

/// Keeps the sibling NSH TabBar icon-only and supplies the assistant avatar.
@MainActor private final class TabAvatarOwner: NshComponent {
    private let anchor = TabAvatarAnchor()
    var view: UIView { anchor }
    private var index = -1
    private var title = ""
    private var image: UIImage?
    private var deselected = false
    private var scheduled = false
    private weak var appliedItem: UITabBarItem?
    private var original: UIImage?
    private var originalSelected: UIImage?

    init() {
        anchor.isUserInteractionEnabled = false
        anchor.accessibilityElementsHidden = true
        anchor.changed = { [weak self] in self?.schedule() }
    }

    func setProp(_ name: String, _ value: Any?) {
        switch name {
        case "index": index = value as? Int ?? -1
        case "title": title = value as? String ?? ""
        case "png":
            image = (value as? String).flatMap { encoded in
                Data(base64Encoded: encoded).flatMap { UIImage(data: $0, scale: 3) }
            }?.withRenderingMode(.alwaysOriginal)
        case "deselected": deselected = value as? Bool == true
        default: return
        }
        schedule()
    }

    private func schedule(retries: Int = 3, delay: DispatchTimeInterval = .milliseconds(0)) {
        guard !scheduled else { return }
        scheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self else { return }
            self.scheduled = false
            self.apply(retries: retries)
        }
    }

    private func apply(retries: Int) {
        let bar = anchor.superview?.superview?.subviews.lazy.compactMap { view in
            (view as? UITabBar) ?? view.subviews.compactMap { $0 as? UITabBar }.first
        }.first
        if deselected, let bar, bar.selectedItem != nil {
            bar.selectedItem = nil
        }
        guard anchor.window != nil else {
            restore()
            return
        }
        let items = bar?.items ?? []
        for item in items {
            // NSH creates new UIKit items on locale changes. Keep their names for VoiceOver.
            guard let label = item.title, !label.isEmpty else { continue }
            item.accessibilityLabel = label
            item.title = nil
            if let symbol = item.image, symbol.isSymbolImage {
                item.image = symbol.applyingSymbolConfiguration(.init(pointSize: 24))
            }
        }
        guard !items.isEmpty, index < 0 || (items.indices.contains(index) && items[index].accessibilityLabel == title) else {
            // NSH briefly clears UIKit's items on the first layout and on width changes.
            if retries > 0 {
                schedule(retries: retries - 1, delay: .milliseconds(30))
            }
            return
        }
        guard let image, index >= 0 else {
            restore()
            return
        }
        let item = items[index]
        if item !== appliedItem {
            restore()
            appliedItem = item
            original = item.image
            originalSelected = item.selectedImage
        }
        if item.image !== image {
            item.image = image
            item.selectedImage = image
        }
    }

    private func restore() {
        appliedItem?.image = original
        appliedItem?.selectedImage = originalSelected
        appliedItem = nil
        original = nil
        originalSelected = nil
    }
}
