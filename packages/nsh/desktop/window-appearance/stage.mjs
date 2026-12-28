import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  patchNshBaseTerminalCellPress,
  terminalCellPressRevisionToken,
} from '../terminal-cell-press/stage.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.dirname(here);

// Like windows-input, work on private copies of the SDK selected by Cargo.
export function stageWindowAppearance(env, args) {
  const mac = process.platform === 'darwin';
  env.YURI_SCALED_OVERLAY_ANCHORS = '1';
  if (mac) env.YURI_TERMINAL_CELL_PRESS = '1';
  const target = mac ? `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin` : 'x86_64-pc-windows-msvc';
  const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--format-version=1', '--filter-platform', target, ...(args.length ? [] : ['--locked']), ...args],
    { cwd: desktop, env, maxBuffer: 64 << 20 }));
  const core = metadata.packages.find(pkg => pkg.name === 'nsh-core');
  const root = path.resolve(path.dirname(core.manifest_path), '../..');
  const out = path.join(desktop, 'target/window-appearance');
  const names = mac ? ['nsh-core', 'nsh-platform-macos', 'nsh-base'] : ['nsh-core'];
  const dependency = core.source?.match(/^git\+(.+?)\?.*#([a-f0-9]+)$/);
  const methods = readFileSync(path.join(here, 'classes.rs.inc'), 'utf8');
  const config = ['--config', `paths=${JSON.stringify(names.map(name => path.join(out, 'crates', name)))}`];
  // Keep Cargo's incremental builds warm only for an immutable SDK revision.
  const stamp = path.join(out, '.revision');
  const revision = createHash('sha256')
    .update(String(core.source))
    .update(target)
    .update(methods)
    .update(readFileSync(fileURLToPath(import.meta.url)))
    .update(mac ? terminalCellPressRevisionToken() : '')
    .digest('hex');
  if (dependency && existsSync(stamp) && readFileSync(stamp, 'utf8') === revision) return config;
  const workspace = readFileSync(path.join(root, 'Cargo.toml'), 'utf8');
  const shared = workspace.slice(workspace.indexOf('[workspace.package]')).split(/^\[(?:profile\.|patch\.)/m)[0]
    .replace(/path = "(crates\/[^"\n]+)"/g, (_, dir) => dependency
      ? `git = "${dependency[1]}", rev = "${dependency[2]}"`
      : `path = "${path.join(root, dir).replaceAll('\\', '/')}"`);
  mkdirSync(out, { recursive: true });
  writeFileSync(stamp, '');
  writeFileSync(path.join(out, 'Cargo.toml'), `[workspace]\nresolver = "3"\nmembers = ["crates/*"]\n${shared}`);
  for (const name of names) cpSync(path.join(root, 'crates', name), path.join(out, 'crates', name), { recursive: true, preserveTimestamps: true });
  function edit(file, changes) {
    const target = path.join(out, 'crates', file);
    let text = readFileSync(target, 'utf8').replaceAll('\r\n', '\n');
    for (const [anchor, replacement, count = 1] of changes) {
      if (text.split(anchor).length !== count + 1) throw new Error(`Review NSH window appearance in ${file}: ${anchor}`);
      text = text.replaceAll(anchor, () => replacement);
    }
    writeFileSync(target, text);
  }
  // Preserve the upstream unversioned self-dependency on the original source.
  edit('nsh-core/Cargo.toml', [['nsh-core = { path = ".", features = ["shader"] }', dependency
    ? `nsh-core = { git = "${dependency[1]}", rev = "${dependency[2]}", features = ["shader"] }`
    : `nsh-core = { path = "${path.dirname(core.manifest_path).replaceAll('\\', '/')}", features = ["shader"] }`]]);
  edit('nsh-core/src/props.rs', [['pub struct ViewProps {', `pub struct ViewProps {
    /// A local override on a desktop workspace root. Descendants inherit it.
    pub window_dark: Option<bool>,`]]);
  edit('nsh-core/src/core/mod.rs', [
    ['    /// Laid out right to left (the resolved `direction`).', '    window_dark: Option<bool>,\n    /// Laid out right to left (the resolved `direction`).'],
    ['            rtl: false,', '            window_dark: None,\n            rtl: false,'],
    // Anchored overlays leave their logical parent for a separate native panel.
    ['        props.overlay_anchor = self', `        if self.is_overlay() {
            props.window_dark = self.window_dark;
        }
        props.overlay_anchor = self`],
  ]);
  edit('nsh-core/src/core/tree.rs', [
    ...['new_key', 'child'].map(k => [`        self.update_direction(${k});\n        if self.nodes[parent`, `        self.inherit_window_scheme(${k}, parent);\n        self.update_direction(${k});\n        if self.nodes[parent`]),
  ]);
  edit('nsh-core/src/core/props.rs', [
    ['                self.set_classes(key, Some(names), None);', `                match names.as_ref() {
                    "group/yuri-window-dark" => self.set_window_scheme(key, true),
                    "group/yuri-window-light" => self.set_window_scheme(key, false),
                    _ => self.set_classes(key, Some(names), None),
                }`],
  ]);
  edit('nsh-core/src/core/measure.rs', [[`    /// \`bounds\` in view \`id\` moved by where the view is in its root view.
    fn page_bounds(&self, id: NodeId, bounds: Bounds<Points>) -> Bounds<Points> {
        let page = self.measure(id).map_or(Point::default(), |m| m.page);
        Bounds {
            origin: point(page.x + bounds.origin.x, page.y + bounds.origin.y),
            size: bounds.size,
        }
    }`, `    /// \`bounds\` in view \`id\` moved by where the view is in its root view.
    fn page_bounds(&self, id: NodeId, bounds: Bounds<Points>) -> Bounds<Points> {
        let (page, scale) = self
            .key(id)
            .ok()
            .and_then(|key| {
                let node = &self.nodes[key as usize];
                if !(node.created || node.culled) || node.layout.is_none() || !valid(&node.frame) {
                    return None;
                }
                let origin = self.page_origin(key);
                origin.in_tree.then_some((
                    point(Points(origin.offset.0), Points(origin.offset.1)),
                    origin.scale,
                ))
            })
            .unwrap_or((Point::default(), 1.0));
        Bounds {
            origin: point(
                Points(page.x.0 + bounds.origin.x.0 * scale),
                Points(page.y.0 + bounds.origin.y.0 * scale),
            ),
            size: Size::new(
                Points(bounds.size.width.0 * scale),
                Points(bounds.size.height.0 * scale),
            ),
        }
    }

    /// \`id\`'s visual bounds in its root view with its frame size scaled by any
    /// enclosing scroll zoom (matching \`page_bounds\`), plus that cumulative scale.
    pub(super) fn measure_bounds_scaled(&self, id: NodeId) -> Option<(Bounds<Points>, f32)> {
        let key = self.key(id).ok()?;
        let node = &self.nodes[key as usize];
        if !(node.created || node.culled) || node.layout.is_none() || !valid(&node.frame) {
            return None;
        }
        let origin = self.page_origin(key);
        if !origin.in_tree {
            return None;
        }
        Some((
            Bounds {
                origin: point(Points(origin.offset.0), Points(origin.offset.1)),
                size: Size::new(
                    Points(node.frame.size.width.0 * origin.scale),
                    Points(node.frame.size.height.0 * origin.scale),
                ),
            },
            origin.scale,
        ))
    }`]]);
  edit('nsh-core/src/core/overlay.rs', [
    [`            OverlayAnchor::Node(id) => self.measure(id).map(|m| Bounds {
                origin: m.page,
                size: m.frame.size,
            }),
            OverlayAnchor::Content(id) => self.content_bounds(self.content_anchor(id)),
            OverlayAnchor::Beside { node, edges } => {
                match (self.measure(node), self.measure(edges)) {
                    (Some(n), Some(e)) => Some(if config.placement.is_horizontal() {
                        rect(
                            e.page.x.0,
                            n.page.y.0,
                            e.frame.size.width.0,
                            n.frame.size.height.0,
                        )
                    } else {
                        rect(
                            n.page.x.0,
                            e.page.y.0,
                            n.frame.size.width.0,
                            e.frame.size.height.0,
                        )
                    }),
                    (Some(n), None) => Some(Bounds {
                        origin: n.page,
                        size: n.frame.size,
                    }),
                    _ => None,
                }
            }`, `            OverlayAnchor::Node(id) => self.measure_bounds_scaled(id).map(|(b, _)| b),
            OverlayAnchor::Content(id) => self.content_bounds(self.content_anchor(id)),
            OverlayAnchor::Beside { node, edges } => {
                match (
                    self.measure_bounds_scaled(node),
                    self.measure_bounds_scaled(edges),
                ) {
                    (Some((n, _)), Some((e, _))) => Some(if config.placement.is_horizontal() {
                        rect(
                            e.origin.x.0,
                            n.origin.y.0,
                            e.size.width.0,
                            n.size.height.0,
                        )
                    } else {
                        rect(
                            n.origin.x.0,
                            e.origin.y.0,
                            n.size.width.0,
                            e.size.height.0,
                        )
                    }),
                    (Some((n, _)), None) => Some(n),
                    _ => None,
                }
            }`],
    [`    fn content_bounds(&self, id: NodeId) -> Option<Bounds<Points>> {
        let own = self.measure(id)?;
        let key = self.key(id).ok()?;
        let mut out: Option<(f32, f32, f32, f32)> = None;
        let count = self.nodes[key as usize].children.len();
        for i in 0..count {
            let c = self.nodes[key as usize].children[i];
            if !self.own_child(key, c) {
                continue;
            }
            let n = &self.nodes[c as usize];
            if n.is_overlay() || n.layout.is_none() {
                continue;
            }
            let Some(m) = self.measure(n.id) else {
                continue;
            };
            let (x0, y0) = (m.page.x.0, m.page.y.0);
            let (x1, y1) = (x0 + m.frame.size.width.0, y0 + m.frame.size.height.0);
            out = Some(match out {
                None => (x0, y0, x1, y1),
                Some((a, b, c, d)) => (a.min(x0), b.min(y0), c.max(x1), d.max(y1)),
            });
        }
        Some(match out {
            // Around the children, and the view's own padding and border
            // around them (a trigger draws those too), within its frame.
            Some((x0, y0, x1, y1)) => {
                let l = self.rounded_layout(self.nodes[key as usize].layout?);
                let (left, top) = (own.page.x.0, own.page.y.0);
                let (right, bottom) =
                    (left + own.frame.size.width.0, top + own.frame.size.height.0);
                let size = self.layout.style(self.nodes[key as usize].layout?).size;
                let auto = taffy::Dimension::auto();
                let (x0, x1) = if size.width == auto {
                    (
                        (x0 - l.padding.left - l.border.left).max(left),
                        (x1 + l.padding.right + l.border.right).min(right),
                    )
                } else {
                    (left, right)
                };
                let (y0, y1) = if size.height == auto {
                    (
                        (y0 - l.padding.top - l.border.top).max(top),
                        (y1 + l.padding.bottom + l.border.bottom).min(bottom),
                    )
                } else {
                    (top, bottom)
                };
                rect(x0, y0, (x1 - x0).max(0.0), (y1 - y0).max(0.0))
            }
            None => Bounds {
                origin: own.page,
                size: own.frame.size,
            },
        })
    }`, `    fn content_bounds(&self, id: NodeId) -> Option<Bounds<Points>> {
        let (own, scale) = self.measure_bounds_scaled(id)?;
        let key = self.key(id).ok()?;
        let mut out: Option<(f32, f32, f32, f32)> = None;
        let count = self.nodes[key as usize].children.len();
        for i in 0..count {
            let c = self.nodes[key as usize].children[i];
            if !self.own_child(key, c) {
                continue;
            }
            let n = &self.nodes[c as usize];
            if n.is_overlay() || n.layout.is_none() {
                continue;
            }
            let Some((m, _)) = self.measure_bounds_scaled(n.id) else {
                continue;
            };
            let (x0, y0) = (m.origin.x.0, m.origin.y.0);
            let (x1, y1) = (x0 + m.size.width.0, y0 + m.size.height.0);
            out = Some(match out {
                None => (x0, y0, x1, y1),
                Some((a, b, c, d)) => (a.min(x0), b.min(y0), c.max(x1), d.max(y1)),
            });
        }
        Some(match out {
            // Around the children, and the view's own padding and border
            // around them (a trigger draws those too), within its frame.
            Some((x0, y0, x1, y1)) => {
                let l = self.rounded_layout(self.nodes[key as usize].layout?);
                let (left, top) = (own.origin.x.0, own.origin.y.0);
                let (right, bottom) = (left + own.size.width.0, top + own.size.height.0);
                let size = self.layout.style(self.nodes[key as usize].layout?).size;
                let auto = taffy::Dimension::auto();
                let (x0, x1) = if size.width == auto {
                    (
                        (x0 - (l.padding.left + l.border.left) * scale).max(left),
                        (x1 + (l.padding.right + l.border.right) * scale).min(right),
                    )
                } else {
                    (left, right)
                };
                let (y0, y1) = if size.height == auto {
                    (
                        (y0 - (l.padding.top + l.border.top) * scale).max(top),
                        (y1 + (l.padding.bottom + l.border.bottom) * scale).min(bottom),
                    )
                } else {
                    (top, bottom)
                };
                rect(x0, y0, (x1 - x0).max(0.0), (y1 - y0).max(0.0))
            }
            None => own,
        })
    }`],
  ]);
  edit('nsh-core/src/core/classes.rs', [
    ['    /// Sets the environment class variants depend on', methods + '\n    /// Sets the environment class variants depend on'],
    ['env: self.class_env,', 'env: self.window_environment(key),', 3],
    ['&self.class_env,', '&self.window_environment(key),'],
  ]);
  if (mac) {
    patchNshBaseTerminalCellPress(path.join(out, 'crates', 'nsh-base'), { root, dependency });
    edit('nsh-platform-macos/src/mount.rs', [['                crate::input::props_changed(surface, view, old);', `                if old.window_dark != props.window_dark {
                    use objc2_app_kit::NSAppearanceCustomization;
                    use nsh_core::platform::Appearance;
                    let mode = match props.window_dark {
                        Some(true) => Appearance::Dark,
                        Some(false) => Appearance::Light,
                        None => Appearance::System,
                    };
                    view.ns().setAppearance(crate::system::ns_appearance(mode).as_deref());
                }
                crate::input::props_changed(surface, view, old);`]]);
    edit('nsh-platform-macos/src/popup.rs', [[`    if adoption_changed && let Ok(anim) = surface.anim.try_borrow() {
        anim.invalidate_visibility();
    }
    follow_while_open();`, `    if adoption_changed && let Ok(anim) = surface.anim.try_borrow() {
        anim.invalidate_visibility();
    }
    follow_while_open();
    if !OPEN.with_borrow(Vec::is_empty) {
        follow();
    }`]]);
    // Materializing leaves of a cell leaf (e.g. a bare TextView paragraph receiving an inline
    // math/image/custom child view) must materialize the enclosing cell leaf into the NSView
    // hierarchy first; otherwise its leaf NSViews are added to a detached NSView and disappear.
    edit('nsh-platform-macos/src/view.rs', [[`    /// Makes its leaves child views again, in their order.
    pub(crate) fn materialize_leaves(&self) {
        self.compact_leaves();`, `    /// Makes its leaves child views again, in their order.
    pub(crate) fn materialize_leaves(&self) {
        if self.is_cell_leaf() {
            self.materialize_cell();
        }
        self.compact_leaves();`]]);
    // Do not auto-reveal focused descendants inside non-scrollable Scroll views (such as the
    // desktop zoom viewport root), otherwise focus in an overflowing pane scrolls the whole
    // window off-origin with no manual way for the user to scroll back.
    edit('nsh-platform-macos/src/scroll.rs', [[`        let (base, p, lims, dims) = {
            let state = view.state();
            let Some(s) = &state.scroll else { continue };
            let base = match s.live.phase {`, `        let (base, p, lims, dims) = {
            let state = view.state();
            let Some(s) = &state.scroll else { continue };
            if !s.behavior.enabled {
                continue;
            }
            let base = match s.live.phase {`]]);
    // In window model v2 the standalone host container window starts borderless with
    // deferred chrome and never hosts visible UI; Dock reopen must not order it front
    // when all workspace windows are hidden, otherwise closing the reopened workspace
    // exposes a 1280x800 borderless black block that cannot be closed with Cmd+W.
    edit('nsh-platform-macos/src/app.rs', [
      [`            match dock_reopen(
                running
                    .as_ref()
                    .is_some_and(|(_, surface)| surface.engine_running()),
                running.is_some(),
                visible,
            ) {`, `            match dock_reopen(
                running
                    .as_ref()
                    .is_some_and(|(_, surface)| surface.engine_running()),
                running.is_some(),
                visible,
                running
                    .as_ref()
                    .is_some_and(|(_, surface)| surface.main_window.deferred_chrome.get()),
            ) {`],
      [`pub(crate) fn dock_reopen(
    engine_alive: bool,
    runner_alive: bool,
    any_window_visible: bool,
) -> DockReopen {
    if !runner_alive {
        DockReopen::Relaunch
    } else if !engine_alive {
        DockReopen::Restart
    } else {
        DockReopen::Deliver {
            show_host: !any_window_visible,
        }
    }
}`, `pub(crate) fn dock_reopen(
    engine_alive: bool,
    runner_alive: bool,
    any_window_visible: bool,
    deferred_host_chrome: bool,
) -> DockReopen {
    if !runner_alive {
        DockReopen::Relaunch
    } else if !engine_alive {
        DockReopen::Restart
    } else {
        DockReopen::Deliver {
            show_host: !any_window_visible && !deferred_host_chrome,
        }
    }
}`],
      [`    #[test]
    fn dock_reopen_restarts_a_dead_engine_and_shows_a_hidden_host() {
        use super::{DockReopen, dock_reopen};

        assert_eq!(dock_reopen(false, false, false), DockReopen::Relaunch);
        assert_eq!(dock_reopen(false, false, true), DockReopen::Relaunch);
        assert_eq!(dock_reopen(false, true, false), DockReopen::Restart);
        assert_eq!(dock_reopen(false, true, true), DockReopen::Restart);
        assert_eq!(
            dock_reopen(true, true, false),
            DockReopen::Deliver { show_host: true }
        );
        assert_eq!(
            dock_reopen(true, true, true),
            DockReopen::Deliver { show_host: false }
        );
    }`, `    #[test]
    fn dock_reopen_restarts_a_dead_engine_and_shows_a_hidden_host() {
        use super::{DockReopen, dock_reopen};

        assert_eq!(dock_reopen(false, false, false, false), DockReopen::Relaunch);
        assert_eq!(dock_reopen(false, false, true, false), DockReopen::Relaunch);
        assert_eq!(dock_reopen(false, true, false, false), DockReopen::Restart);
        assert_eq!(dock_reopen(false, true, true, false), DockReopen::Restart);
        assert_eq!(
            dock_reopen(true, true, false, false),
            DockReopen::Deliver { show_host: true }
        );
        assert_eq!(
            dock_reopen(true, true, true, false),
            DockReopen::Deliver { show_host: false }
        );
    }

    #[test]
    fn dock_reopen_keeps_deferred_host_hidden_when_no_windows_are_visible() {
        use super::{DockReopen, dock_reopen};

        assert_eq!(dock_reopen(false, false, false, true), DockReopen::Relaunch);
        assert_eq!(dock_reopen(false, true, false, true), DockReopen::Restart);
        assert_eq!(
            dock_reopen(true, true, false, true),
            DockReopen::Deliver { show_host: false }
        );
        assert_eq!(
            dock_reopen(true, true, true, true),
            DockReopen::Deliver { show_host: false }
        );

        // SAFETY: detached test surface used only to inspect \`main_window.deferred_chrome\`.
        let mtm = unsafe { objc2::MainThreadMarker::new_unchecked() };
        let surface = crate::surface::Surface::detached_for_tests(
            mtm,
            nsh_engine::Environment::default(),
        );
        assert!(!surface.main_window.deferred_chrome.get());
        assert_eq!(
            dock_reopen(true, true, false, surface.main_window.deferred_chrome.get()),
            DockReopen::Deliver { show_host: true }
        );
        surface.main_window.deferred_chrome.set(true);
        assert_eq!(
            dock_reopen(true, true, false, surface.main_window.deferred_chrome.get()),
            DockReopen::Deliver { show_host: false }
        );
    }`],
    ]);
  }
  if (dependency) writeFileSync(stamp, revision);
  return config;
}
