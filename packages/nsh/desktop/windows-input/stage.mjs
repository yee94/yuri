import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { patchNshBaseTerminalCellPress } from '../terminal-cell-press/stage.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.dirname(here);
const name = 'nsh-platform-windows';

// Override the locked Windows host and terminal bindings in a private build copy.
export function stageWindowsInput(env, args = []) {
  env.YURI_TERMINAL_CELL_PRESS = '1';
  const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--format-version=1',
    '--filter-platform=x86_64-pc-windows-msvc', ...(args.length ? [] : ['--locked']), ...args], { cwd: desktop, env, maxBuffer: 64 << 20 }));
  const source = metadata.packages.find(pkg => pkg.name === name);
  const original = path.dirname(source.manifest_path);
  const root = path.resolve(original, '../..');
  const out = path.join(desktop, 'target/windows-input');
  const crate = path.join(out, 'crates', name);
  mkdirSync(out, { recursive: true });
  const dependency = source.source?.match(/^git\+(.+?)\?.*#([a-f0-9]+)$/);
  const workspace = readFileSync(path.join(root, 'Cargo.toml'), 'utf8');
  const shared = workspace.slice(workspace.indexOf('[workspace.package]')).split(/^\[(?:profile\.|patch\.)/m)[0]
    .replace(/path = "(crates\/[^"\n]+)"/g, (_, dir) => dependency
      ? `git = "${dependency[1]}", rev = "${dependency[2]}"`
      : `path = "${path.join(root, dir).replaceAll('\\', '/')}"`);
  writeFileSync(path.join(out, 'Cargo.toml'), `[workspace]\nresolver = "3"\nmembers = ["crates/${name}", "crates/nsh-base"]\n${shared}`);
  // The upstream text and text_input tests include these fonts by relative path.
  for (const font of ['examples/gallery/fonts/Pacifico-Regular.ttf', 'crates/nsh-platform-web/tests/fonts/AdwaitaSans-Var-Subset.ttf']) {
    cpSync(path.join(root, font), path.join(out, font));
  }
  cpSync(original, crate, { recursive: true });
  const base = path.join(out, 'crates/nsh-base');
  cpSync(path.join(root, 'crates/nsh-base'), base, { recursive: true });
  const src = path.join(crate, 'src');
  function replace(file, anchor, code, directory = src) {
    const target = path.join(directory, file);
    const text = readFileSync(target, 'utf8').replaceAll('\r\n', '\n');
    if (text.split(anchor).length !== 2) throw new Error(`NSH Windows integration needs review in ${file} at ${anchor}`);
    writeFileSync(target, text.replace(anchor, () => code));
  }
  function inject(file, anchor, code) {
    replace(file, anchor, code + '\n' + anchor);
  }
  // Preserve the unversioned test dependencies outside the staged workspace.
  for (const dep of ['nsh-engine', 'nsh-testing']) {
    replace('Cargo.toml', `path = "../${dep}"`, dependency
      ? `git = "${dependency[1]}", rev = "${dependency[2]}"`
      : `path = "${path.join(root, 'crates', dep).replaceAll('\\', '/')}"`, base);
  }
  patchNshBaseTerminalCellPress(base, { root, dependency });
  // The native Paste role synthesizes Ctrl+V for the focused input. Copy and
  // Select All still target the selectable rows under the pointer.
  replace('src/term/mod.rs', '            rows.selectable(true)', `            rows.selectable(true)
                .on_context_menu({
                    let target = term.clone();
                    move |event: &ContextMenuEvent| {
                        use nsh_core::{desktop::MenuRole, element::desktop::{MenuItem, popup_menu_at}};
                        target.sink.focus();
                        let menu = vec![
                            MenuItem::role(MenuRole::Copy),
                            MenuItem::role(MenuRole::Paste),
                            MenuItem::role(MenuRole::SelectAll),
                        ];
                        drop(popup_menu_at(menu, event.page_position));
                    }
                })`, base);
  // Let Win32 deliver Ctrl+V to the terminal's onPaste handler before the
  // terminal keymap can turn it into SYN (0x16). Keep Ctrl+C as interrupt.
  replace('src/term/keys.rs', 'if !apple && *keys == "ctrl+q" {',
    'if !apple && matches!(*keys, "ctrl+q" | "ctrl+v") {', base);
  replace('src/term/keys.rs', '    fn pastes_send_line_breaks_as_enter() {', String.raw`    fn yuri_windows_terminal_leaves_paste_to_the_input() {
        let keys = bindings(false);
        for shortcut in ["ctrl+v", "ctrl+shift+v", "shift+insert"] {
            assert!(!keys.iter().any(|(key, _)| key == shortcut), "{shortcut}");
        }
        let (_, interrupt) = keys.iter().find(|(key, _)| key == "ctrl+c").unwrap();
        assert_eq!(interrupt.encode(TerminalModes::default()), "\x03");
    }

    #[test]
    fn pastes_send_line_breaks_as_enter() {`, base);
  // Claim the process-wide mutex before OTA selection. NSH still registers schemes,
  // the launch URLs and the window property on its separate UI thread in run_app.
  inject('lib.rs', 'mod text_input;', 'pub use app::yuri_forward_launch;');
  inject('app.rs', 'fn wait_for_replaced_process() {', `pub fn yuri_forward_launch(id: &str) -> bool {
    if unregistering(std::env::args_os().skip(1)) {
        crate::notifications::unregister(id);
        return true;
    }
    wait_for_replaced_process();
    matches!(crate::linking::start(id, "", &[], &[], true), crate::linking::Start::Forwarded)
}`);
  replace('linking.rs', '    let first = unsafe {', `    static PRIMARY: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    let first = *PRIMARY.get_or_init(|| unsafe {`);
  replace('linking.rs', '        handle.is_invalid() || GetLastError() != ERROR_ALREADY_EXISTS\n    };',
    '        !handle.is_invalid() && GetLastError() != ERROR_ALREADY_EXISTS\n    });');
  replace('linking.rs', '        log::warn!("single instance: the running instance did not answer; opening another");',
    '        log::warn!("single instance: the running instance did not answer");\n        return Start::Forwarded;');
  inject('lib.rs', 'mod text_input;', '/// Release the packaged Gateway before the updater swaps files.\npub static YURI_BEFORE_UPDATE: std::sync::OnceLock<Box<dyn Fn() + Send + Sync>> = std::sync::OnceLock::new();');
  inject('app.rs', '    nsh_core::restart::run_at_exit();', '    if let Some(stop) = crate::YURI_BEFORE_UPDATE.get() { stop(); }');
  inject('lib.rs', 'mod text_input;', '/// Port of the trusted local GUI plugin entry page.\npub static YURI_GUI_PORT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();');
  cpSync(path.join(here, 'gui_network.rs'), path.join(src, 'native/gui_network.rs'));
  inject('native.rs', 'impl ComponentContext {', '#[cfg(feature = "webview")]\nmod gui_network;');
  inject('native/web.rs', '    /// The props asked for (applied once the controller is ready).', '    yuri_folder: RefCell<Option<String>>,');
  inject('native/web.rs', '            props: RefCell::new(None),', '            yuri_folder: RefCell::new(None),');
  inject('native/web.rs', '        let weak = Rc::downgrade(self);\n        with_environment(&folder, move |env| {', `        let folder = match super::gui_network::profile(&folder, self.props.borrow().as_ref().and_then(|p| p.src.as_deref()), crate::YURI_GUI_PORT.get().copied()) {
            Some(profile) => {
                self.yuri_folder.replace(Some(profile.clone()));
                super::gui_network::retain(&profile);
                profile
            }
            None => folder,
        };`);
  replace('native/web.rs', 'impl Drop for WebItem {\n    fn drop(&mut self) {\n        self.shutdown();', `impl Drop for WebItem {
    fn drop(&mut self) {
        self.shutdown();
        if let Some(folder) = self.yuri_folder.take() && super::gui_network::release(&folder) {
            let _ = ENVIRONMENTS.try_with(|envs| envs.borrow_mut().remove(&folder));
            super::gui_network::discard(folder);
        }`);
  // NSH 0.12's answer_environment only completes pending profiles, ignoring late replies after removal.
  inject('native/web_scheme.rs', '    options(&registrations(folder, Registrations::fix))', `    if let Some(args) = super::gui_network::arguments(folder) {
        let options = CoreWebView2EnvironmentOptions::default();
        // SAFETY: the environment has not been published to WebView2 yet.
        unsafe { options.set_additional_browser_arguments(args) };
        return Some(options.into());
    }`);
  // With no monitor-sized overlay area NSH lays out anchored overlays in the owning
  // window. Direct2D can then sample its content instead of a transparent popup target.
  inject('lib.rs', 'mod text_input;', 'pub const YURI_IN_WINDOW_OVERLAYS: bool = true;');
  replace('popup.rs', 'if !surface.popups.size_moving.get() {',
    'if !crate::YURI_IN_WINDOW_OVERLAYS && !surface.popups.size_moving.get() {');
  inject('render.rs', '    mod capture;', readFileSync(path.join(here, 'popover_test.rs'), 'utf8'));
  inject('lib.rs', 'mod text_input;', 'pub use text_input::inline::{Decoration, DecorationPlan, InputIcon};');
  inject('native.rs', 'impl ComponentContext {', readFileSync(path.join(here, 'binding.rs'), 'utf8'));
  inject('native.rs', '    /// Draws the component in its view', `    /// Optional formatting for the next sibling input.
    fn input_decorations(&self) -> Option<Rc<crate::DecorationPlan>> { None }`);
  inject('richedit.rs', '    /// Runs `f` with RichEdit', '    pub(crate) fn document(&self) -> Option<windows::Win32::UI::Controls::RichEdit::ITextDocument> { use windows::core::Interface; self.services.cast().ok() }');
  inject('image.rs', '/// Decodes the first frame of an encoded image (an icon\'s that fits) with', `pub(crate) fn input_icon(bytes: &[u8]) -> Option<Arc<Frame>> { decode_wic(bytes, 96).ok()?.frames().first().cloned() }
pub(crate) fn input_bgra(width: u32, height: u32, data: Vec<u8>) -> Arc<Frame> { Frame::new(Pixels { width, height, data }) }`);
  mkdirSync(path.join(src, 'text_input'), { recursive: true });
  cpSync(path.join(here, 'inline.rs'), path.join(src, 'text_input/inline.rs'));
  cpSync(path.join(here, 'plan.rs'), path.join(src, 'text_input/inline/plan.rs'));
  inject('text_input.rs', '/// The native side of an input view', 'pub(crate) mod inline;');
  inject('text_input.rs', '    reported_text: RefCell<String>,', '    inline: inline::State,');
  inject('text_input.rs', '                reported_text: RefCell::default(),', '                inline: Default::default(),');
  inject('text_input.rs', '    input.reported_text.replace(text.clone());', '    input.inline.edited(&input.reported_text.borrow(), &text);');
  inject('text_input.rs', '    input.with_editor(|e| e.set_text(text));', '    input.inline.reset_document();');
  inject('text_input.rs', '        let twips = 1440.0 / richedit::dpi(surface.hwnd());', '        self.inline.invalidate();');
  inject('text_input.rs', '        let needs_record =', '        self.inline.prepare(self, e, &key);');
  inject('text_input.rs', '            if self.drawn.borrow().as_ref().is_some_and(|d| d.key == key)', '            self.inline.layout(self, e, cx);');
  inject('text_input.rs', '            // SAFETY: a COM call between BeginDraw and EndDraw.\n            unsafe {\n                cx.dc.DrawImage(', '            let clip = self.inline.begin(cx);');
  inject('text_input.rs', '            if faded {\n                cx.pop();', '            self.inline.finish(cx, clip);');
  inject('text_input.rs', '    #[test]\n    fn indicator_thumb_follows_the_text_scroll()', readFileSync(path.join(here, 'render_test.rs'), 'utf8'));
  return ['--config', `paths = ["${crate.replaceAll('\\', '/')}", "${base.replaceAll('\\', '/')}"]`];
}
