import UIKit
import NativeShell

@MainActor enum NativeSettingsSearch {
    static func install(on surface: NshAppView) {
        surface.register(component: "yuri.settings.search") { SettingsSearchView(context: $0) }
        surface.register(component: "yuri.projects.search") { SettingsSearchView(context: $0, globalSearch: true) }
        surface.params["nativeProjectsSearch"] = true
    }
}

@MainActor private final class SettingsSearchView: UIView, NshComponent, UISearchTextFieldDelegate {
    private let context: NshComponentContext
    private let globalSearch: Bool
    private let field = UISearchTextField()
    private let material: UIVisualEffectView
    private let cancel = UIButton(type: .system)
    private var fieldTrailing: NSLayoutConstraint!
    private var ready = false
    private var active = false
    private var composing = false
    private var committedText = ""
    private var didAutoFocus = false
    var view: UIView { self }

    init(context: NshComponentContext, globalSearch: Bool = false) {
        self.context = context
        self.globalSearch = globalSearch
        if #available(iOS 26.0, *) {
            let glass = UIGlassEffect(style: .regular)
            glass.isInteractive = true
            material = UIVisualEffectView(effect: glass)
            material.cornerConfiguration = .capsule()
            cancel.configuration = .glass()
        } else {
            material = UIVisualEffectView(effect: UIBlurEffect(style: .systemMaterial))
            material.layer.cornerRadius = 22
            material.clipsToBounds = true
            cancel.configuration = .gray()
        }
        super.init(frame: .zero)

        field.borderStyle = .none
        field.background = UIImage()
        field.backgroundColor = .clear
        field.returnKeyType = .search
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.clearButtonMode = .always
        field.adjustsFontForContentSizeCategory = true
        field.accessibilityIdentifier = globalSearch ? "projects-global-search" : "settings-search"
        if globalSearch {
            field.font = .preferredFont(forTextStyle: .subheadline)
            field.spellCheckingType = .no
        }
        field.delegate = self
        field.addTarget(self, action: #selector(editingChanged), for: .editingChanged)

        cancel.configuration?.image = UIImage(systemName: "xmark")
        cancel.configuration?.cornerStyle = .capsule
        cancel.tintColor = .label
        cancel.accessibilityIdentifier = "settings-search-cancel"
        cancel.alpha = 0
        cancel.transform = CGAffineTransform(scaleX: 0.75, y: 0.75)
        cancel.isUserInteractionEnabled = false
        cancel.addTarget(self, action: #selector(cancelSearch), for: .touchUpInside)

        addSubview(material)
        addSubview(cancel)
        material.contentView.addSubview(field)
        for view in [material, field, cancel] { view.translatesAutoresizingMaskIntoConstraints = false }
        fieldTrailing = material.trailingAnchor.constraint(equalTo: trailingAnchor)
        NSLayoutConstraint.activate([
            material.leadingAnchor.constraint(equalTo: leadingAnchor), fieldTrailing,
            material.topAnchor.constraint(equalTo: topAnchor), material.bottomAnchor.constraint(equalTo: bottomAnchor),
            field.leadingAnchor.constraint(equalTo: material.contentView.leadingAnchor, constant: 6),
            field.trailingAnchor.constraint(equalTo: material.contentView.trailingAnchor, constant: -6),
            field.topAnchor.constraint(equalTo: material.contentView.topAnchor),
            field.bottomAnchor.constraint(equalTo: material.contentView.bottomAnchor),
            cancel.trailingAnchor.constraint(equalTo: trailingAnchor), cancel.centerYAnchor.constraint(equalTo: centerYAnchor),
            cancel.widthAnchor.constraint(equalToConstant: 44), cancel.heightAnchor.constraint(equalToConstant: 44),
        ])
    }

    required init?(coder: NSCoder) { nil }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard !ready, window != nil, bounds.width > 0 else { return }
        ready = true
        context.emit("ready", [:])
        autoFocusIfNeeded()
    }

    func setProp(_ name: String, _ value: Any?) {
        switch name {
        case "initialValue":
            if let text = value as? String { field.text = text; committedText = text }
        case "active":
            active = value as? Bool == true
            if !active { field.resignFirstResponder() }
            else { autoFocusIfNeeded() }
        case "dark": overrideUserInterfaceStyle = value as? Bool == true ? .dark : .light
        case "hint":
            field.attributedPlaceholder = (value as? String).map { NSAttributedString(string: $0, attributes: [.foregroundColor: UIColor.secondaryLabel]) }
        case "label": field.accessibilityLabel = value as? String
        case "cancelLabel": cancel.accessibilityLabel = value as? String
        default: break
        }
    }

    func command(_ name: String, _ args: Any?) {
        switch name {
        case "blur": field.resignFirstResponder()
        case "clear": field.text = ""; committedText = ""
        case "setText":
            let text = (args as? [String: Any])?["value"] as? String ?? ""
            field.unmarkText()
            field.text = text
            committedText = text
        default: break
        }
    }

    func textFieldShouldBeginEditing(_ textField: UITextField) -> Bool { active }

    func textFieldDidBeginEditing(_ textField: UITextField) {
        didAutoFocus = true
        if !globalSearch { setExpanded(true) }
        context.emit("editing", ["focused": true])
    }

    func textFieldDidEndEditing(_ textField: UITextField) {
        editingChanged()
        if !globalSearch { setExpanded(false) }
        context.emit("editing", ["focused": false])
    }

    func textFieldDidChangeSelection(_ textField: UITextField) { editingChanged() }

    func textFieldShouldClear(_ textField: UITextField) -> Bool {
        guard globalSearch else { return true }
        guard active else { return false }
        field.unmarkText()
        field.text = ""
        editingChanged()
        return false
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        guard active, field.markedTextRange == nil else { return false }
        editingChanged()
        context.emit("submit", [:])
        return false
    }

    @objc private func editingChanged() {
        let marked = field.markedTextRange != nil
        if composing != marked {
            composing = marked
            context.emit("composition", ["composing": marked])
        }
        let text = field.text ?? ""
        guard !marked, text != committedText else { return }
        committedText = text
        context.emit("change", ["value": text])
    }

    @objc private func cancelSearch() {
        guard active else { return }
        field.unmarkText()
        field.text = ""
        editingChanged()
        field.resignFirstResponder()
    }

    private func autoFocusIfNeeded() {
        guard globalSearch, ready, active, !didAutoFocus else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, self.active, !self.didAutoFocus, self.window != nil else { return }
            self.field.becomeFirstResponder()
        }
    }

    private func setExpanded(_ expanded: Bool) {
        layoutIfNeeded()
        fieldTrailing.constant = expanded ? -52 : 0
        cancel.isUserInteractionEnabled = expanded
        let update = {
            self.cancel.alpha = expanded ? 1 : 0
            self.cancel.transform = expanded ? .identity : CGAffineTransform(scaleX: 0.75, y: 0.75)
            self.layoutIfNeeded()
        }
        if UIAccessibility.isReduceMotionEnabled || window == nil {
            UIView.performWithoutAnimation(update)
        } else {
            UIView.animate(withDuration: 0.28, delay: 0, usingSpringWithDamping: 0.86,
                           initialSpringVelocity: 0, options: [.beginFromCurrentState, .allowUserInteraction], animations: update)
        }
    }
}
