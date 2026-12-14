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
    ['                self.set_classes(key, Some(names), None);', `                match names.as_ref() {
                    "group/yuri-window-dark" => self.set_window_scheme(key, true),
                    "group/yuri-window-light" => self.set_window_scheme(key, false),
                    _ => self.set_classes(key, Some(names), None),
                }`],
    ...['new_key', 'child'].map(k => [`        self.update_direction(${k});\n        if self.nodes[parent`, `        self.inherit_window_scheme(${k}, parent);\n        self.update_direction(${k});\n        if self.nodes[parent`]),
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
    }`]]);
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
  }
  if (dependency) writeFileSync(stamp, revision);
  return config;
}
