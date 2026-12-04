import UIKit

@MainActor enum RuntimeFailureView {
    static func show(in host: UIView, reload: @escaping (UIView) -> Void) -> UIView {
        let copy = labels()
        let backdrop = UIView()
        backdrop.accessibilityViewIsModal = true
        backdrop.backgroundColor = .systemBackground
        backdrop.translatesAutoresizingMaskIntoConstraints = false
        let title = UILabel()
        title.text = copy[0]
        title.font = .preferredFont(forTextStyle: .title2)
        title.adjustsFontForContentSizeCategory = true
        title.textAlignment = .center
        title.numberOfLines = 0
        title.accessibilityTraits.insert(.header)
        var configuration = UIButton.Configuration.gray()
        configuration.title = copy[1]
        let button = UIButton(configuration: configuration, primaryAction: UIAction { [weak backdrop] action in
            guard let backdrop else { return }
            (action.sender as? UIButton)?.isEnabled = false
            reload(backdrop)
        })
        button.accessibilityIdentifier = "runtime-reload"
        let content = UIStackView(arrangedSubviews: [title, button])
        content.axis = .vertical
        content.alignment = .center
        content.spacing = 16
        content.translatesAutoresizingMaskIntoConstraints = false
        backdrop.addSubview(content)
        host.addSubview(backdrop)
        let space = backdrop.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            backdrop.topAnchor.constraint(equalTo: host.topAnchor), backdrop.bottomAnchor.constraint(equalTo: host.bottomAnchor),
            backdrop.leadingAnchor.constraint(equalTo: host.leadingAnchor), backdrop.trailingAnchor.constraint(equalTo: host.trailingAnchor),
            content.leadingAnchor.constraint(equalTo: space.leadingAnchor, constant: 24),
            content.trailingAnchor.constraint(equalTo: space.trailingAnchor, constant: -24),
            content.centerYAnchor.constraint(equalTo: space.centerYAnchor),
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
        ])
        UIAccessibility.post(notification: .screenChanged, argument: title)
        return backdrop
    }

    private static func labels() -> [String] {
        guard let url = Bundle.main.url(forResource: "RuntimeRecovery", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let copy = try? JSONDecoder().decode([String: [String]].self, from: data) else {
            return ["Yuri encountered an error", "Reload Yuri"]
        }
        let locale = Bundle.preferredLocalizations(from: Array(copy.keys)).first ?? "en"
        return copy[locale] ?? copy["en"] ?? ["Yuri encountered an error", "Reload Yuri"]
    }
}
