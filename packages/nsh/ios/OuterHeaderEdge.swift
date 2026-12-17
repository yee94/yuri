import UIKit
import NativeShell

/// Top-level pages (Projects, Assistants, Scheduled, Settings, Usage) share the same iOS 26 soft scroll-edge
/// diffusion as session headers: the bar stays clear while UIKit progressively blurs scrolling content behind
/// both the header controls and the status bar.
@MainActor enum NativeOuterHeaderEdge {
    static func install(on surface: NshAppView) {
        surface.register(component: "yuri.outer.headerEdge") { OuterHeaderEdgeOwner(context: $0) }
        if #available(iOS 26, *) {
            surface.params["outerHeaderEdge"] = true
        }
    }
}

@MainActor private final class OuterHeaderEdgeAnchorView: UIView {
    var changed: (() -> Void)?
    override func didMoveToSuperview() { super.didMoveToSuperview(); changed?() }
    override func didMoveToWindow() { super.didMoveToWindow(); changed?() }
    override func safeAreaInsetsDidChange() { super.safeAreaInsetsDidChange(); changed?() }
    override func layoutSubviews() { super.layoutSubviews(); changed?() }
}

@MainActor private final class OuterHeaderEdgeOwner: NSObject, NshComponent {
    @MainActor private final class Binding {
        weak var scroll: UIScrollView?
        let statusContainer = UIView()
        let statusGuide = UILabel()
        let barContainer = UIView()
        let barGuide = UILabel()
        var barEdge: UIInteraction?
        var statusEdge: UIInteraction?

        init(scroll: UIScrollView, host: UIView) {
            self.scroll = scroll
            for container in [statusContainer, barContainer] {
                container.isUserInteractionEnabled = false
                container.accessibilityElementsHidden = true
                host.addSubview(container)
            }
            statusContainer.addSubview(statusGuide)
            barContainer.addSubview(barGuide)
        }

        func layout(width: CGFloat, safeTop: CGFloat, barTop: CGFloat, barBottom: CGFloat) {
            if safeTop > 0, width > 0 {
                statusContainer.isHidden = false
                statusContainer.frame = CGRect(x: 0, y: 0, width: width, height: safeTop)
                statusGuide.frame = statusContainer.bounds
            } else {
                statusContainer.isHidden = true
                statusContainer.frame = .zero
                statusGuide.frame = .zero
            }

            let resolvedTop = safeTop > 0 ? min(safeTop, barTop > 0 ? barTop : safeTop) : barTop
            let resolvedHeight = max(0, barBottom - resolvedTop)
            if width > 0, resolvedHeight > 0 {
                barContainer.isHidden = false
                barContainer.frame = CGRect(x: 0, y: resolvedTop, width: width, height: resolvedHeight)
                barGuide.frame = barContainer.bounds
            } else {
                barContainer.isHidden = true
                barContainer.frame = .zero
                barGuide.frame = .zero
            }
        }

        func detach() {
            if let barEdge { barEdge.view?.removeInteraction(barEdge) }
            if let statusEdge { statusEdge.view?.removeInteraction(statusEdge) }
            barEdge = nil
            statusEdge = nil
            if #available(iOS 26, *), let scroll {
                scroll.topEdgeEffect.isHidden = true
            }
            statusContainer.removeFromSuperview()
            barContainer.removeFromSuperview()
        }
    }

    private let anchor = OuterHeaderEdgeAnchorView(frame: .zero)
    private var bindings: [ObjectIdentifier: Binding] = [:]
    private var scrollTargets: [String] = []
    private var scrollRevision = ""
    private var topInset: CGFloat = 0
    private var barTop: CGFloat = 0
    private var barHeight: CGFloat = 0
    private var pendingRetries = 0
    private var retryScheduled = false
    private var alignmentRetries = 0
    private var alignmentScheduled = false
    var view: UIView { anchor }

    init(context: NshComponentContext) {
        super.init()
        anchor.isUserInteractionEnabled = false
        anchor.accessibilityElementsHidden = true
        anchor.changed = { [weak self] in
            self?.pendingRetries = 0
            self?.apply()
        }
    }

    deinit {
        MainActor.assumeIsolated {
            detachAll()
        }
    }

    func setProp(_ name: String, _ value: Any?) {
        switch name {
        case "scrollTargets":
            let raw = value as? String ?? ""
            let next = raw.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            if next != scrollTargets {
                scrollTargets = next
                pendingRetries = 0
                alignmentRetries = 0
                apply()
                scheduleAsyncApply()
            }
        case "scrollRevision":
            let next = value as? String ?? ""
            if next != scrollRevision {
                scrollRevision = next
                pendingRetries = 0
                alignmentRetries = 0
                apply()
                scheduleAsyncApply()
            }
        case "topInset":
            let next = max(0, CGFloat((value as? NSNumber)?.doubleValue ?? 0))
            if next != topInset { topInset = next; apply() }
        case "barTop":
            let next = max(0, CGFloat((value as? NSNumber)?.doubleValue ?? 0))
            if next != barTop { barTop = next; apply() }
        case "barHeight":
            let next = max(0, CGFloat((value as? NSNumber)?.doubleValue ?? 0))
            if next != barHeight { barHeight = next; apply() }
        default:
            break
        }
    }

    private func scheduleAsyncApply() {
        guard !retryScheduled else { return }
        retryScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.retryScheduled = false
            self.apply()
        }
    }

    private func scheduleAlignmentCheck() {
        guard !alignmentScheduled else { return }
        alignmentScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
            guard let self else { return }
            self.alignmentScheduled = false
            self.apply()
        }
    }

    private func detachAll() {
        for binding in bindings.values {
            binding.detach()
        }
        bindings.removeAll()
    }

    private func pageRoot() -> UIView? {
        // Walk up past NSH's component host wrapper and `outer-header` itself to reach the owning tab page root.
        var cursor = anchor.superview
        while let view = cursor {
            if view.accessibilityIdentifier == "outer-header" {
                return view.superview ?? view
            }
            cursor = view.superview
        }
        var responder: UIResponder? = anchor
        while let current = responder {
            if let controller = current as? UIViewController, let root = controller.viewIfLoaded {
                return root
            }
            responder = current.next
        }
        return anchor.superview?.superview?.superview ?? anchor.superview?.superview
    }

    private func findScroll(in view: UIView, target: String, matched: Bool = false) -> UIScrollView? {
        if view === anchor { return nil }
        let hit = matched || view.accessibilityIdentifier == target
        if hit, let scroll = view as? UIScrollView { return scroll }
        for child in view.subviews {
            if let found = findScroll(in: child, target: target, matched: hit) { return found }
        }
        return nil
    }

    private func findFallbackScroll(in view: UIView) -> UIScrollView? {
        if view === anchor || view === anchor.superview { return nil }
        if let scroll = view as? UIScrollView, !scroll.isHidden, scroll.alpha > 0, !scroll.isPagingEnabled {
            return scroll
        }
        for child in view.subviews {
            if let found = findFallbackScroll(in: child) { return found }
        }
        return nil
    }

    private func resolveScrolls(in root: UIView) -> (scrolls: [UIScrollView], complete: Bool) {
        if scrollTargets.isEmpty {
            if let fallback = findFallbackScroll(in: root) { return ([fallback], true) }
            return ([], false)
        }
        var seen = Set<ObjectIdentifier>()
        var found: [UIScrollView] = []
        var missing = false
        for target in scrollTargets {
            if let scroll = findScroll(in: root, target: target) {
                let id = ObjectIdentifier(scroll)
                if seen.insert(id).inserted { found.append(scroll) }
            } else {
                missing = true
            }
        }
        return (found, !missing)
    }

    private func hasAnimatingAncestorScroll(_ scroll: UIScrollView) -> Bool {
        var cursor = scroll.superview
        while let view = cursor {
            if let ancestor = view as? UIScrollView {
                if ancestor.isDragging || ancestor.isDecelerating { return true }
                if let keys = ancestor.layer.animationKeys(), !keys.isEmpty { return true }
            }
            cursor = view.superview
        }
        return false
    }

    private func presentationMinX(_ view: UIView) -> CGFloat? {
        guard let windowLayer = view.window?.layer else { return nil }
        let layer = view.layer.presentation() ?? view.layer
        return layer.convert(CGPoint.zero, to: windowLayer).x
    }

    private func apply() {
        guard anchor.window != nil, let root = pageRoot() else {
            detachAll()
            return
        }
        guard #available(iOS 26, *) else { return }

        let (scrolls, complete) = resolveScrolls(in: root)
        let activeIDs = Set(scrolls.map { ObjectIdentifier($0) })
        let width = anchor.bounds.width > 0 ? anchor.bounds.width : root.bounds.width
        let safeTop = topInset > 0 ? topInset : (anchor.window?.safeAreaInsets.top ?? 0)
        let barBottom = max(barTop + barHeight, anchor.bounds.height)

        // Detach bindings for scroll views that were replaced or removed.
        for (id, binding) in bindings where !activeIDs.contains(id) || binding.scroll == nil {
            binding.detach()
            bindings.removeValue(forKey: id)
        }

        func bind(_ existing: UIInteraction?, to container: UIView, scroll: UIScrollView) -> UIInteraction {
            let interaction = existing as? UIScrollEdgeElementContainerInteraction ?? UIScrollEdgeElementContainerInteraction()
            if interaction.scrollView !== scroll { interaction.scrollView = scroll }
            if interaction.edge != .top { interaction.edge = .top }
            if interaction.view !== container { container.addInteraction(interaction) }
            return interaction
        }

        var needsAlignmentRetry = false
        let anchorInWindow = anchor.convert(anchor.bounds, to: nil)
        let anchorPresentedX = presentationMinX(anchor) ?? anchorInWindow.minX
        for scroll in scrolls {
            let scrollInWindow = scroll.convert(scroll.bounds, to: nil)
            let scrollPresentedX = presentationMinX(scroll) ?? scrollInWindow.minX
            let misaligned = anchorInWindow.width > 0 && scrollInWindow.width > 0
                && (abs(scrollInWindow.minX - anchorInWindow.minX) > 1
                    || abs(scrollPresentedX - anchorPresentedX) > 1
                    || hasAnimatingAncestorScroll(scroll))
            let id = ObjectIdentifier(scroll)
            if misaligned {
                if let existing = bindings.removeValue(forKey: id) {
                    existing.detach()
                }
                needsAlignmentRetry = true
                continue
            }

            let effect = scroll.topEdgeEffect
            if effect.style != .soft { effect.style = .soft }
            if effect.isHidden { effect.isHidden = false }

            let binding = bindings[id] ?? {
                let created = Binding(scroll: scroll, host: anchor)
                bindings[id] = created
                return created
            }()
            binding.layout(width: width, safeTop: safeTop, barTop: barTop, barBottom: barBottom)
            binding.barEdge = bind(binding.barEdge, to: binding.barContainer, scroll: scroll)
            if !binding.statusContainer.isHidden {
                binding.statusEdge = bind(binding.statusEdge, to: binding.statusContainer, scroll: scroll)
            } else if let statusEdge = binding.statusEdge {
                statusEdge.view?.removeInteraction(statusEdge)
                binding.statusEdge = nil
            }
            scroll.setNeedsLayout()
        }

        // Sibling Scroll/List views can finish mounting after the header in the same NSH batch.
        if !complete, pendingRetries < 4 {
            pendingRetries += 1
            scheduleAsyncApply()
        } else if complete {
            pendingRetries = 0
        }

        // Programmatic horizontal pager animations (e.g. Usage Overview <-> Limits) move the target
        // scroll view into the viewport asynchronously; refresh layout once it lands under the header.
        if needsAlignmentRetry, alignmentRetries < 10 {
            alignmentRetries += 1
            scheduleAlignmentCheck()
        } else if !needsAlignmentRetry {
            alignmentRetries = 0
        }
    }
}
