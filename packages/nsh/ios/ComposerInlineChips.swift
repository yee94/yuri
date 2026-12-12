import UIKit
import NativeShell

/**
 * Inline reference chips over the real multiline Input.
 *
 * The Input remains the only editor: its text, selection, IME, spellcheck,
 * metadata and draft are untouched. The bridge finds the same UITextView the
 * metadata/spellcheck bridges use, overlays an icon on each durable reference's
 * stored `@` trigger, and colors the label after it. Text storage attributes
 * change layout, not characters, so no visual placeholder can reach a send.
 */
@MainActor enum NativeComposerInlineChips {
    static func install(on surface: NshAppView) {
        surface.register(component: "yuri.composer.inlineChips") { ComposerInlineChipsOwner($0) }
    }
}

@MainActor private final class ComposerInlineChipsRegistration: UIView {
    var changed: (() -> Void)?
    override func didMoveToSuperview() { super.didMoveToSuperview(); changed?() }
    override func didMoveToWindow() { super.didMoveToWindow(); changed?() }
    override func layoutSubviews() { super.layoutSubviews(); changed?() }
}

@MainActor private final class ComposerInlineChipsOwner: NshComponent {
    private static let marker = NSAttributedString.Key("YuriComposerInlineChip")
    private static var iconCache: [String: UIImage] = [:]
    private static var faceCache: [String: UIImage] = [:]
    private static var imageCache: [String: UIImage] = [:]
    private static var imageCacheBytes = 0
    private let registration = ComposerInlineChipsRegistration(frame: .zero)
    var view: UIView { registration }
    private var plan: ComposerInlineChipPlan.Config?
    private var foreground: UIColor?
    private weak var editor: UITextView?
    private var observers: [NSObjectProtocol] = []
    private var applied: [(start: Int, label: NSRange, plan: ComposerInlineChipPlan.Chip)] = []
    private var appliedLength = -1
    private var appliedFont: UIFont?
    private var appliedForeground: UIColor?
    private var iconViews: [UIImageView] = []
    private var boundsObserver: NSKeyValueObservation?
    private var scheduled = false, removed = false, applying = false, retried = false

    init(_ context: NshComponentContext) {
        registration.isAccessibilityElement = false
        registration.accessibilityElementsHidden = true
        registration.isUserInteractionEnabled = false
        registration.changed = { [weak self] in self?.schedule() }
    }

    deinit {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        boundsObserver?.invalidate()
        MainActor.assumeIsolated { for icon in iconViews { icon.removeFromSuperview() } }
    }

    func setProp(_ name: String, _ value: Any?) {
        guard !removed else { return }
        switch name {
        case "config":
            plan = ComposerInlineChipPlan.parse(value)
            retried = false
            if plan == nil { clear() }
        case "foreground":
            foreground = (value as? String).flatMap { UIColor(composerHex: $0) }
        default: return
        }
        schedule()
    }

    func command(_ name: String, _ args: Any?) {
        guard name == "retire", !removed else { return }
        removed = true
        plan = nil
        clear()
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers = []
        boundsObserver?.invalidate(); boundsObserver = nil
        editor = nil
    }

    private func schedule() {
        guard !removed, !scheduled else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.scheduled = false
            self.reconcile()
        }
    }

    private func resolve() -> UITextView? {
        guard let plan, let window = registration.window,
              let host = registration.superview, let owner = host.superview,
              owner.accessibilityIdentifier == plan.ownerID,
              host.window === window, owner.window === window else { return nil }
        // NSH before #4054 tags the Input wrapper; later builds tag the hosted UITextView.
        let containers = owner.subviews.filter { container in
            container !== host && (container.accessibilityIdentifier == plan.inputID
                || container.subviews.contains { $0 is UITextView && $0.accessibilityIdentifier == plan.inputID })
        }
        guard containers.count == 1, let container = containers.first,
              container.superview === owner, container.window === window else { return nil }
        let editors = container.subviews.filter { $0 is UITextView }
        guard editors.count == 1, let editor = editors.first as? UITextView,
              editor.superview === container, editor.window === window else { return nil }
        return editor
    }

    private func chipMatches(_ chip: ComposerInlineChipPlan.Chip, in ns: NSString) -> Bool {
        guard chip.start >= 0, chip.end > chip.start, chip.end <= ns.length else { return false }
        let trigger = ns.character(at: chip.start)
        return chip.kind == "attachment" || chip.kind == "paste" ? trigger == 91 && ns.character(at: chip.end - 1) == 93 : trigger == 64
    }

    private func reconcile() {
        guard !removed, let plan else { return }
        // Plain text belongs to Input. A previously applied chip still needs cleanup.
        guard !plan.chips.isEmpty || !applied.isEmpty || !iconViews.isEmpty else { return }
        guard let found = resolve() else {
            clear()
            if !retried {
                retried = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.016) { [weak self] in self?.schedule() }
            }
            return
        }
        if found !== editor {
            clear()
            editor = found
            observe(found)
        }
        guard let editor else { return }
        let text = editor.text ?? ""
        let ns = text as NSString
        let length = ns.length
        if length == 0 {
            if !applied.isEmpty || !iconViews.isEmpty { clear() }
            retried = false
            return
        }
        if editor.markedTextRange != nil {
            if plan.chips.isEmpty {
                for icon in iconViews { icon.isHidden = true }
            } else {
                for (index, item) in applied.enumerated() where index < iconViews.count {
                    if !chipMatches(item.plan, in: ns) { iconViews[index].isHidden = true }
                }
            }
            return
        }
        if plan.chips.isEmpty {
            clear()
            retried = false
            return
        }
        guard length == plan.textLength else {
            if !applied.isEmpty || !iconViews.isEmpty {
                let anyValid = applied.contains { chipMatches($0.plan, in: ns) }
                if !anyValid && retried {
                    clear()
                } else {
                    for (index, item) in applied.enumerated() where index < iconViews.count {
                        if !chipMatches(item.plan, in: ns) { iconViews[index].isHidden = true }
                    }
                }
            }
            if !retried {
                retried = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.016) { [weak self] in self?.schedule() }
            }
            return
        }
        retried = false
        let chips = plan.chips.filter { chipMatches($0, in: ns) }
        if chips.isEmpty { clear(); return }
        let font = editor.font ?? UIFont.preferredFont(forTextStyle: .body)
        // UIKit can report the caret's chip color as textColor after a native edit.
        let base = foreground ?? appliedForeground ?? editor.textColor ?? UIColor.label
        if appliedLength == length, appliedFont?.isEqual(font) == true, appliedForeground?.isEqual(base) == true,
           chips.count == plan.chips.count, isApplied(chips) { positionIcons(); return }
        let em = font.pointSize
        applying = true
        let storage = editor.textStorage
        storage.beginEditing()
        let all = NSRange(location: 0, length: storage.length)
        storage.removeAttribute(.attachment, range: all)
        storage.removeAttribute(.kern, range: all)
        storage.removeAttribute(Self.marker, range: all)
        storage.addAttribute(.foregroundColor, value: base, range: all)
        var next: [(start: Int, label: NSRange, plan: ComposerInlineChipPlan.Chip)] = []
        for icon in iconViews { icon.removeFromSuperview() }; iconViews = []
        for chip in chips {
            if chip.kind == "paste", let color = UIColor(composerHex: chip.color) {
                // Tint-only: brackets stay visible; a hidden placeholder keeps iconViews index-aligned.
                let range = NSRange(location: chip.start, length: chip.end - chip.start)
                storage.addAttributes([.foregroundColor: color, Self.marker: chip.kind], range: range)
                let placeholder = UIImageView()
                placeholder.isHidden = true; placeholder.isUserInteractionEnabled = false; placeholder.isAccessibilityElement = false
                editor.addSubview(placeholder); iconViews.append(placeholder)
                next.append((chip.start, range, chip))
                continue
            }
            guard let color = UIColor(composerHex: chip.color),
                  let icon = chip.avatarKey.flatMap({ avatarImage($0, em: em) }) ?? icon(chip.icon, color: color, em: em) else { continue }
            let citation = chip.kind == "attachment"
            let headLength = citation && ns.character(at: chip.start + 1) == 0x2003 ? 2 : 1
            let head = NSRange(location: chip.start, length: headLength)
            let triggerWidth = (ns.substring(with: head) as NSString).size(withAttributes: [.font: font]).width
            storage.addAttributes([.foregroundColor: UIColor.clear, Self.marker: chip.kind], range: head)
            storage.addAttribute(.kern, value: em * 1.2 - triggerWidth, range: NSRange(location: chip.start + headLength - 1, length: 1))
            let image = UIImageView(image: icon)
            image.isUserInteractionEnabled = false; image.isAccessibilityElement = false
            image.accessibilityIdentifier = "yuri-inline-chip-icon"
            image.contentMode = .scaleAspectFit
            editor.addSubview(image); iconViews.append(image)
            let label = NSRange(location: chip.start + headLength, length: max(0, chip.end - chip.start - headLength - (citation ? 1 : 0)))
            if label.length > 0 {
                storage.addAttributes([.foregroundColor: color, Self.marker: chip.kind], range: label)
            }
            if citation {
                let width = ("]" as NSString).size(withAttributes: [.font: font]).width
                storage.addAttributes([.foregroundColor: UIColor.clear, .kern: -width], range: NSRange(location: chip.end - 1, length: 1))
            }
            next.append((chip.start, label, chip))
        }
        storage.endEditing()
        restoreTypingColor(editor, base)
        applied = next
        appliedLength = length
        appliedFont = font
        appliedForeground = base
        applying = false
        editor.invalidateIntrinsicContentSize()
        positionIcons()
    }

    private func observe(_ editor: UITextView) {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers = [
            NotificationCenter.default.addObserver(
                forName: NSTextStorage.didProcessEditingNotification, object: nil, queue: .main
            ) { [weak self] notification in
                MainActor.assumeIsolated {
                    guard let self, !self.applying, let editor = self.editor,
                          let storage = notification.object as? NSTextStorage, storage === editor.textStorage else { return }
                    self.retried = false
                    self.schedule()
                }
            },
            NotificationCenter.default.addObserver(
                forName: UITextView.textDidChangeNotification, object: nil, queue: .main
            ) { [weak self] notification in
                MainActor.assumeIsolated {
                    guard let self, !self.applying, let target = notification.object as? UITextView, target === self.editor else { return }
                    self.retried = false
                    self.schedule()
                }
            },
            NotificationCenter.default.addObserver(
                forName: UITextView.textDidEndEditingNotification, object: nil, queue: .main
            ) { [weak self] notification in
                MainActor.assumeIsolated {
                    guard let self, !self.applying, let target = notification.object as? UITextView, target === self.editor else { return }
                    self.retried = false
                    self.schedule()
                }
            },
        ]
        boundsObserver?.invalidate()
        boundsObserver = editor.observe(\.bounds, options: [.old, .new]) { [weak self] _, change in
            MainActor.assumeIsolated {
                if change.oldValue?.size != change.newValue?.size { self?.schedule() }
            }
        }
    }

    private func positionIcons() {
        guard let editor, editor.markedTextRange == nil else { return }
        let manager = editor.layoutManager, container = editor.textContainer
        manager.ensureLayout(for: container)
        let em = (editor.font ?? UIFont.preferredFont(forTextStyle: .body)).pointSize
        let storageLength = editor.textStorage.length
        for (index, chip) in applied.enumerated() where index < iconViews.count {
            guard chip.plan.kind != "paste", chip.start < storageLength, chip.plan.end <= storageLength else { iconViews[index].isHidden = true; continue }
            let range = manager.glyphRange(forCharacterRange: NSRange(location: chip.start, length: 1), actualCharacterRange: nil)
            let rect = manager.boundingRect(forGlyphRange: range, in: container)
            iconViews[index].frame = CGRect(x: rect.minX + editor.textContainerInset.left,
                y: rect.midY + editor.textContainerInset.top - em / 2, width: em * 1.2, height: em)
            iconViews[index].isHidden = false
        }
    }

    private func isApplied(_ chips: [ComposerInlineChipPlan.Chip]) -> Bool {
        guard applied.count == chips.count, let editor else { return false }
        let storage = editor.textStorage
        for (index, chip) in chips.enumerated() {
            guard applied[index].plan == chip,
                  storage.attribute(Self.marker, at: chip.start, effectiveRange: nil) as? String == chip.kind,
                  index < iconViews.count, iconViews[index].superview === editor else { return false }
        }
        return true
    }

    private func clear() {
        for icon in iconViews { icon.removeFromSuperview() }
        iconViews = []
        let base = foreground ?? appliedForeground ?? UIColor.label
        let hadApplied = !applied.isEmpty
        applied = []
        appliedLength = -1
        appliedFont = nil
        appliedForeground = nil
        guard let editor, hadApplied else { return }
        applying = true
        let storage = editor.textStorage
        if storage.length > 0 {
            storage.beginEditing()
            let all = NSRange(location: 0, length: storage.length)
            storage.removeAttribute(.attachment, range: all)
            storage.removeAttribute(.kern, range: all)
            storage.removeAttribute(Self.marker, range: all)
            storage.addAttribute(.foregroundColor, value: base, range: all)
            storage.endEditing()
        }
        if editor.markedTextRange == nil { restoreTypingColor(editor, base) }
        applying = false
    }

    private func restoreTypingColor(_ editor: UITextView, _ color: UIColor) {
        var attributes = editor.typingAttributes
        guard (attributes[.foregroundColor] as? UIColor)?.isEqual(color) != true || attributes[Self.marker] != nil || attributes[.kern] != nil else { return }
        attributes[.foregroundColor] = color
        attributes[Self.marker] = nil
        attributes[.kern] = nil
        editor.typingAttributes = attributes
    }

    private func avatarImage(_ avatarKey: String, em: CGFloat) -> UIImage? {
        guard let parsed = ComposerInlineChipPlan.parseAgentAvatarKey(avatarKey),
              let bgColor = UIColor(composerHex: parsed.background) else { return nil }
        let key = "avatar|\(avatarKey)|\(Int(em * UIScreen.main.scale))"
        if let cached = Self.imageCache[key] { return cached }
        let face: UIImage
        if let cached = Self.faceCache[parsed.seed] { face = cached }
        else {
            guard let encoded = ComposerInlineChipIcons.agentFaces[parsed.seed],
                  let data = Data(base64Encoded: encoded),
                  let decoded = UIImage(data: data) else { return nil }
            face = decoded
            Self.faceCache[parsed.seed] = decoded
        }
        let size = CGSize(width: em * 1.2, height: em)
        let format = UIGraphicsImageRendererFormat.default()
        format.opaque = false
        format.scale = UIScreen.main.scale
        let image = UIGraphicsImageRenderer(size: size, format: format).image { ctx in
            let rect = CGRect(origin: .zero, size: CGSize(width: em, height: em))
            let clip = UIBezierPath(roundedRect: rect, cornerRadius: em * 0.2)
            ctx.cgContext.saveGState()
            clip.addClip()
            bgColor.setFill()
            UIRectFill(rect)
            face.draw(in: rect)
            ctx.cgContext.restoreGState()
        }.withRenderingMode(.alwaysOriginal)
        let bytes = image.cgImage.map { $0.bytesPerRow * $0.height } ?? 0
        if Self.imageCache.count >= 128 || Self.imageCacheBytes + bytes > 4 * 1024 * 1024 {
            Self.imageCache.removeAll(); Self.imageCacheBytes = 0
        }
        if bytes <= 4 * 1024 * 1024 { Self.imageCache[key] = image; Self.imageCacheBytes += bytes }
        return image
    }

    private func icon(_ kind: String, color: UIColor, em: CGFloat) -> UIImage? {
        let key = "\(kind)|\(color.description)|\(Int(em * UIScreen.main.scale))"
        if let cached = Self.imageCache[key] { return cached }
        let base: UIImage
        if let cached = Self.iconCache[kind] { base = cached }
        else {
            guard let encoded = ComposerInlineChipIcons.base64[kind], let data = Data(base64Encoded: encoded),
                  let decoded = UIImage(data: data) else { return nil }
            base = decoded
            Self.iconCache[kind] = decoded
        }
        let tinted = base.withTintColor(color, renderingMode: .alwaysOriginal)
        let size = CGSize(width: em * 1.2, height: em)
        let format = UIGraphicsImageRendererFormat.default()
        format.opaque = false
        format.scale = UIScreen.main.scale
        let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            tinted.draw(in: CGRect(origin: .zero, size: CGSize(width: em, height: em)))
        }
        let bytes = image.cgImage.map { $0.bytesPerRow * $0.height } ?? 0
        if Self.imageCache.count >= 128 || Self.imageCacheBytes + bytes > 4 * 1024 * 1024 {
            Self.imageCache.removeAll(); Self.imageCacheBytes = 0
        }
        if bytes <= 4 * 1024 * 1024 { Self.imageCache[key] = image; Self.imageCacheBytes += bytes }
        return image
    }
}

private extension UIColor {
    convenience init?(composerHex: String) {
        guard composerHex.first == "#", composerHex.count == 7 || composerHex.count == 9 else { return nil }
        let value = String(composerHex.dropFirst())
        guard let number = UInt32(value, radix: 16) else { return nil }
        let rgba = value.count == 8 ? number : (number << 8) | 0xff
        self.init(
            red: CGFloat(rgba >> 24) / 255,
            green: CGFloat((rgba >> 16) & 0xff) / 255,
            blue: CGFloat((rgba >> 8) & 0xff) / 255,
            alpha: CGFloat(rgba & 0xff) / 255
        )
    }
}
