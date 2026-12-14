import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function terminalCellPressRevisionToken() {
  return createHash('sha256')
    .update(readFileSync(fileURLToPath(import.meta.url)))
    .digest('hex');
}

function editFile(baseDir, relFile, changes) {
  const target = path.join(baseDir, relFile);
  let text = readFileSync(target, 'utf8').replaceAll('\r\n', '\n');
  for (const [anchor, replacement, count = 1] of changes) {
    if (text.split(anchor).length !== count + 1) {
      throw new Error(`Review NSH terminal cell press patch in ${relFile}: ${anchor}`);
    }
    text = text.replaceAll(anchor, () => replacement);
  }
  writeFileSync(target, text);
}

/**
 * Patches a staged copy of `crates/nsh-base` to emit on-demand single-row cell press
 * and Cmd/Ctrl-hover link underline events (plus OSC 7 cwd and alternate-screen state)
 * without touching output hot paths or breaking selectable_view text selection.
 */
export function patchNshBaseTerminalCellPress(nshBaseDir, { root, dependency }) {
  // Rewrite workspace-relative dev-dependencies when staging outside the upstream repo.
  const cargoPath = path.join(nshBaseDir, 'Cargo.toml');
  let cargoText = readFileSync(cargoPath, 'utf8').replaceAll('\r\n', '\n');
  for (const dep of ['nsh-engine', 'nsh-testing']) {
    const marker = `path = "../${dep}"`;
    if (cargoText.includes(marker)) {
      const replacement = dependency
        ? `git = "${dependency[1]}", rev = "${dependency[2]}"`
        : `path = "${path.join(root, 'crates', dep).replaceAll('\\', '/')}"`;
      cargoText = cargoText.replaceAll(marker, () => replacement);
    }
  }
  writeFileSync(cargoPath, cargoText);

  editFile(nshBaseDir, 'src/term/emulator.rs', [
    [
      `    /// The input modes the program set.
    fn modes(&self) -> TerminalModes {
        TerminalModes::default()
    }`,
      `    /// The input modes the program set.
    fn modes(&self) -> TerminalModes {
        TerminalModes::default()
    }
    /// Whether the alternate screen buffer (vim, htop, tmux, TUI) is active.
    fn is_alternate_screen(&self) -> bool {
        false
    }
    /// Most recent working directory reported by the shell via OSC 7, if any.
    fn cwd(&self) -> Option<String> {
        None
    }`,
    ],
  ]);

  editFile(nshBaseDir, 'src/term/vt.rs', [
    [
      `    modes: TerminalModes,
    events: Vec<TerminalEmulatorEvent>,
}`,
      `    modes: TerminalModes,
    events: Vec<TerminalEmulatorEvent>,
    cwd: Option<String>,
}`,
    ],
    [
      `                modes: TerminalModes::default(),
                events: Vec::new(),
            },`,
      `                modes: TerminalModes::default(),
                events: Vec::new(),
                cwd: None,
            },`,
    ],
    [
      `    fn modes(&self) -> TerminalModes {
        self.state.modes
    }
}`,
      `    fn modes(&self) -> TerminalModes {
        self.state.modes
    }

    fn is_alternate_screen(&self) -> bool {
        self.state.primary.is_some()
    }

    fn cwd(&self) -> Option<String> {
        self.state.cwd.clone()
    }
}`,
    ],
    [
      `    fn osc_dispatch(&mut self, params: &[&[u8]], _bell_terminated: bool) {
        if let [b"0" | b"2", title, ..] = params {
            self.events.push(TerminalEmulatorEvent::Title(
                String::from_utf8_lossy(title).into_owned(),
            ));
        }
    }`,
      `    fn osc_dispatch(&mut self, params: &[&[u8]], _bell_terminated: bool) {
        if let [b"0" | b"2", title, ..] = params {
            self.events.push(TerminalEmulatorEvent::Title(
                String::from_utf8_lossy(title).into_owned(),
            ));
        } else if let [b"7", uri, ..] = params
            && let Some(dir) = parse_osc7_cwd(uri)
        {
            self.cwd = Some(dir);
        }
    }`,
    ],
    [
      `/// A row as runs, its trailing default blanks left out.`,
      `/// Parses a standard OSC 7 \`file://host/path\` URI into a decoded local path
/// (handling both POSIX paths and Windows \`file://host/C:/...\` drive URIs).
fn parse_osc7_cwd(uri: &[u8]) -> Option<String> {
    let raw = std::str::from_utf8(uri).ok()?.trim();
    let rest = raw.strip_prefix("file://")?;
    let slash = rest.find('/')?;
    let encoded = &rest[slash..];
    let bytes = encoded.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            decoded.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        decoded.push(bytes[i]);
        i += 1;
    }
    let mut path = String::from_utf8(decoded).ok()?;
    if path.is_empty() || path.contains('\\0') {
        return None;
    }
    if path.len() >= 3
        && path.as_bytes()[0] == b'/'
        && path.as_bytes()[1].is_ascii_alphabetic()
        && path.as_bytes()[2] == b':'
    {
        path.remove(0);
    }
    Some(path)
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// A row as runs, its trailing default blanks left out.`,
    ],
  ]);

  editFile(nshBaseDir, 'src/term/mod.rs', [
    [
      `use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    time::Duration,
};`,
      `use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    sync::{
        Arc, OnceLock, RwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

/// Single-click cell press metadata emitted on demand for host-side file link detection.
#[derive(Debug, Clone)]
pub struct TerminalCellPress {
    /// Mounted terminal instance identifier.
    pub term_id: u64,
    /// Scrollback + screen row index.
    pub row: usize,
    /// Visual cell column index.
    pub col: usize,
    /// Plain text of the clicked row.
    pub line_text: String,
    /// Single-cell advance width in points.
    pub cell_width: f32,
    /// Row height in points.
    pub line_height: f32,
    /// Local X coordinate within the clicked row.
    pub position_x: f32,
    /// Local Y coordinate within the clicked row.
    pub position_y: f32,
    /// Root-view page X coordinate.
    pub page_x: f32,
    /// Root-view page Y coordinate.
    pub page_y: f32,
    /// Consecutive click count.
    pub clicks: u32,
    /// Platform modifier (Command/Super).
    pub platform_mod: bool,
    /// Control modifier.
    pub control_mod: bool,
    /// Alt/Option modifier.
    pub alt_mod: bool,
    /// Shift modifier.
    pub shift_mod: bool,
    /// Whether the alternate screen buffer is active.
    pub alternate_screen: bool,
    /// Latest OSC 7 working directory, if reported.
    pub osc7_cwd: Option<String>,
}

/// On-demand Cmd/Ctrl-hover probe metadata emitted only while the link modifier is held.
#[derive(Debug, Clone)]
pub struct TerminalCellHover {
    /// Mounted terminal instance identifier.
    pub term_id: u64,
    /// False when leaving the terminal or clearing hover state.
    pub active: bool,
    /// Scrollback + screen row index.
    pub row: usize,
    /// Visual cell column index.
    pub col: usize,
    /// Plain text of the hovered row.
    pub line_text: String,
    /// Whether the alternate screen buffer is active.
    pub alternate_screen: bool,
    /// Latest OSC 7 working directory, if reported.
    pub osc7_cwd: Option<String>,
}

type TerminalCellPressHandler = Arc<dyn Fn(TerminalCellPress) + Send + Sync>;
type TerminalCellHoverHandler = Arc<dyn Fn(TerminalCellHover) + Send + Sync>;

static NEXT_TERMINAL_ID: AtomicU64 = AtomicU64::new(1);
static TERMINAL_CELL_PRESS_HANDLER: OnceLock<RwLock<Option<TerminalCellPressHandler>>> =
    OnceLock::new();
static TERMINAL_CELL_HOVER_HANDLER: OnceLock<RwLock<Option<TerminalCellHoverHandler>>> =
    OnceLock::new();

thread_local! {
    static LIVE_TERMINALS: RefCell<HashMap<u64, Term>> = RefCell::new(HashMap::new());
    static LAST_HOVERED_TERM: Cell<Option<u64>> = const { Cell::new(None) };
}

/// Registers the host callback invoked when a terminal row cell receives a primary click.
pub fn set_terminal_cell_press_handler(handler: TerminalCellPressHandler) {
    let slot = TERMINAL_CELL_PRESS_HANDLER.get_or_init(|| RwLock::new(None));
    if let Ok(mut guard) = slot.write() {
        *guard = Some(handler);
    }
}

/// Registers the host callback invoked when a terminal row cell is hovered with Cmd/Ctrl held.
pub fn set_terminal_cell_hover_handler(handler: TerminalCellHoverHandler) {
    let slot = TERMINAL_CELL_HOVER_HANDLER.get_or_init(|| RwLock::new(None));
    if let Ok(mut guard) = slot.write() {
        *guard = Some(handler);
    }
}

/// Queues the underlined hover link span \`(row, start_col, end_col)\` on a mounted terminal.
/// Applied on the reactive runtime by \`TerminalApi::write("")\` (or immediately on the next row event)
/// so host-channel callbacks never touch signals outside NSH's reactive runtime.
pub fn set_terminal_hover_link(term_id: u64, span: Option<(usize, usize, usize)>) {
    LIVE_TERMINALS.with_borrow(|map| {
        for (&id, term) in map {
            if id == term_id {
                term.pending_hover_link.set(Some(span));
            } else if span.is_some() {
                term.pending_hover_link.set(Some(None));
            }
        }
    });
}

/// Responds to global Cmd/Ctrl modifier press or release on the engine thread without touching
/// signals directly (safe from \`HostChannel::handle\`):
/// - On release: queues clearing all hover underlines (flushed by \`write("")\` or next pointer event).
/// - On press: probes the currently stationary hovered cell so the underline appears immediately.
pub fn trigger_terminal_hover_modifier(active: bool) {
    if !active {
        LIVE_TERMINALS.with_borrow(|map| {
            for term in map.values() {
                term.last_hover_emitted.set(None);
                term.pending_hover_link.set(Some(None));
            }
        });
        return;
    }
    let Some(term_id) = LAST_HOVERED_TERM.with(Cell::get) else {
        return;
    };
    let Some(term) = LIVE_TERMINALS.with_borrow(|map| map.get(&term_id).cloned()) else {
        return;
    };
    let Some((row, col)) = term.last_hover_cell.get() else {
        return;
    };
    term.last_hover_emitted.set(Some((row, col)));
    let (line_text, alternate_screen, osc7_cwd) = {
        let emu = term.emu.borrow();
        (emu.line(row).text(), emu.is_alternate_screen(), emu.cwd())
    };
    notify_terminal_cell_hover(TerminalCellHover {
        term_id,
        active: true,
        row,
        col,
        line_text,
        alternate_screen,
        osc7_cwd,
    });
}

fn notify_terminal_cell_press(event: TerminalCellPress) {
    let Some(slot) = TERMINAL_CELL_PRESS_HANDLER.get() else {
        return;
    };
    let handler = slot.read().ok().and_then(|guard| guard.clone());
    if let Some(handler) = handler {
        handler(event);
    }
}

fn notify_terminal_cell_hover(event: TerminalCellHover) {
    let Some(slot) = TERMINAL_CELL_HOVER_HANDLER.get() else {
        return;
    };
    let handler = slot.read().ok().and_then(|guard| guard.clone());
    if let Some(handler) = handler {
        handler(event);
    }
}`,
    ],
    [
      `    /// Shows \`data\`, the program's output.
    pub fn write(&self, data: String) {
        self.term.write(data.as_bytes());
    }`,
      `    /// Shows \`data\`, the program's output.
    /// An empty write flushes any pending hover-link underline update on the reactive runtime
    /// without touching the emulator or bumping \`rev\`.
    pub fn write(&self, data: String) {
        if data.is_empty() {
            self.term.flush_pending_hover_link();
            return;
        }
        self.term.write(data.as_bytes());
    }`,
    ],
    [
      `    /// What of the hidden input's text was sent.
    sink_text: Rc<RefCell<SinkText>>,
}`,
      `    /// What of the hidden input's text was sent.
    sink_text: Rc<RefCell<SinkText>>,
    /// Unique identifier for this mounted terminal instance.
    term_id: u64,
    /// Most recent left mouse-up hit inside a virtualized row, consumed by outer \`on_press\`.
    last_row_hit: Rc<Cell<Option<(usize, f32, f32, f32, f32)>>>,
    /// Currently highlighted Cmd/Ctrl-hover link span \`(row, start_col, end_col)\`.
    hover_link: Signal<Option<(usize, usize, usize)>>,
    /// Pending hover link update queued from \`HostChannel::handle\` outside the reactive runtime.
    pending_hover_link: Rc<Cell<Option<Option<(usize, usize, usize)>>>>,
    /// Most recent pointer cell \`(row, col)\` inside this terminal for stationary modifier presses.
    last_hover_cell: Rc<Cell<Option<(usize, usize)>>>,
    /// Last \`(row, col)\` emitted for a hover probe, to avoid duplicate bridge messages per cell.
    last_hover_emitted: Rc<Cell<Option<(usize, usize)>>>,
}`,
    ],
    [
      `impl Term {
    fn write(&self, bytes: &[u8]) {`,
      `impl Term {
    fn flush_pending_hover_link(&self) {
        if let Some(next) = self.pending_hover_link.take()
            && self.hover_link.get_untracked() != next
        {
            self.hover_link.set(next);
        }
    }

    fn write(&self, bytes: &[u8]) {`,
    ],
    [
      `        rows_frame: signal(Bounds::default()),
        sink_text: Rc::default(),
    };`,
      `        rows_frame: signal(Bounds::default()),
        sink_text: Rc::default(),
        term_id: NEXT_TERMINAL_ID.fetch_add(1, Ordering::Relaxed),
        last_row_hit: Rc::new(Cell::new(None)),
        hover_link: signal(None),
        pending_hover_link: Rc::new(Cell::new(None)),
        last_hover_cell: Rc::new(Cell::new(None)),
        last_hover_emitted: Rc::new(Cell::new(None)),
    };
    {
        let registered_id = term.term_id;
        LIVE_TERMINALS.with_borrow_mut(|map| {
            map.insert(registered_id, term.clone());
        });
        cleanup(move || {
            LIVE_TERMINALS.with_borrow_mut(|map| {
                map.remove(&registered_id);
            });
            LAST_HOVERED_TERM.with(|slot| {
                if slot.get() == Some(registered_id) {
                    slot.set(None);
                }
            });
        });
    }`,
    ],
    [
      `    let (layout_term, press_term) = (term.clone(), term.clone());
    view()
        .overflow_hidden()
        .font_family(family)
        .text_size(move || Length::from(props.font_size.get()))
        .text_color(move || theme().foreground)
        .on_press(move |_: &PressEvent| press_term.sink.focus())`,
      `    let (layout_term, press_term, leave_term) = (term.clone(), term.clone(), term.clone());
    let (press_cw, press_lh) = (cell_width, lh);
    let rows_hover_link = term.hover_link;
    view()
        .overflow_hidden()
        .font_family(family)
        .text_size(move || Length::from(props.font_size.get()))
        .text_color(move || theme().foreground)
        .on_mouse_leave(move |_: &nsh_core::MouseEvent| {
            leave_term.last_hover_cell.set(None);
            leave_term.last_hover_emitted.set(None);
            leave_term.pending_hover_link.set(None);
            if leave_term.hover_link.get_untracked().is_some() {
                leave_term.hover_link.set(None);
            }
            LAST_HOVERED_TERM.with(|slot| {
                if slot.get() == Some(leave_term.term_id) {
                    slot.set(None);
                }
            });
            notify_terminal_cell_hover(TerminalCellHover {
                term_id: leave_term.term_id,
                active: false,
                row: 0,
                col: 0,
                line_text: String::new(),
                alternate_screen: false,
                osc7_cwd: None,
            });
        })
        .on_press(move |event: &PressEvent| {
            press_term.sink.focus();
            if event.clicks != 1 {
                press_term.last_row_hit.set(None);
                return;
            }
            let Some((row_index, local_x, local_y, hit_page_x, hit_page_y)) =
                press_term.last_row_hit.take()
            else {
                return;
            };
            if (hit_page_x - event.page_position.x.0).abs() > 2.5
                || (hit_page_y - event.page_position.y.0).abs() > 2.5
            {
                return;
            }
            let cw = press_cw.get_untracked().0;
            let row_h = press_lh.get_untracked().0;
            if cw <= 0.0 || row_h <= 0.0 {
                return;
            }
            let col = (local_x / cw).floor().max(0.0) as usize;
            let (line_text, alternate_screen, osc7_cwd) = {
                let emu = press_term.emu.borrow();
                (
                    emu.line(row_index).text(),
                    emu.is_alternate_screen(),
                    emu.cwd(),
                )
            };
            notify_terminal_cell_press(TerminalCellPress {
                term_id: press_term.term_id,
                row: row_index,
                col,
                line_text,
                cell_width: cw,
                line_height: row_h,
                position_x: local_x,
                position_y: local_y,
                page_x: event.page_position.x.0,
                page_y: event.page_position.y.0,
                clicks: event.clicks,
                platform_mod: event.modifiers.cmd,
                control_mod: event.modifiers.ctrl,
                alt_mod: event.modifiers.alt,
                shift_mod: event.modifiers.shift,
                alternate_screen,
                osc7_cwd,
            });
        })`,
    ],
    [
      `            rows.selectable(true)
                .flex_1()`,
      `            rows.selectable(true)
                .cursor(move || {
                    if rows_hover_link.get().is_some() {
                        nsh_core::Cursor::Pointer
                    } else {
                        nsh_core::Cursor::Auto
                    }
                })
                .flex_1()`,
    ],
    [
      `    let line = {
        let term = term.clone();`,
      `    let hit_slot = term.last_row_hit.clone();
    let hover_link = term.hover_link;
    let hover_pending_slot = term.pending_hover_link.clone();
    let hover_cell_slot = term.last_hover_cell.clone();
    let hover_emitted_slot = term.last_hover_emitted.clone();
    let hover_emu = term.emu.clone();
    let hover_term_id = term.term_id;
    let hover_span = computed(move || {
        let (r, start, end) = hover_link.get()?;
        (r == at.index() && end > start).then_some((start, end))
    });
    let line = {
        let term = term.clone();`,
    ],
    [
      `    let backgrounds = line;
    view()
        .h(move || Length::from(lh.get()))
        .justify_center()`,
      `    let backgrounds = line;
    view()
        .h(move || Length::from(lh.get()))
        .justify_center()
        .on_mouse_move(move |e: &nsh_core::MouseEvent| {
            let cw = cell_width.get_untracked().0;
            if cw <= 0.0 {
                return;
            }
            let row_index = at.index();
            let col = (e.position.x.0 / cw).floor().max(0.0) as usize;
            hover_cell_slot.set(Some((row_index, col)));
            LAST_HOVERED_TERM.with(|slot| slot.set(Some(hover_term_id)));
            let link_mod = if cfg!(target_os = "macos") {
                e.modifiers.cmd
            } else {
                e.modifiers.ctrl
            };
            if !link_mod {
                hover_emitted_slot.set(None);
                hover_pending_slot.set(None);
                if hover_link.get_untracked().is_some() {
                    hover_link.set(None);
                }
                return;
            }
            if hover_emitted_slot.get() == Some((row_index, col)) {
                return;
            }
            hover_emitted_slot.set(Some((row_index, col)));
            let (line_text, alternate_screen, osc7_cwd) = {
                let emu = hover_emu.borrow();
                (
                    emu.line(row_index).text(),
                    emu.is_alternate_screen(),
                    emu.cwd(),
                )
            };
            notify_terminal_cell_hover(TerminalCellHover {
                term_id: hover_term_id,
                active: true,
                row: row_index,
                col,
                line_text,
                alternate_screen,
                osc7_cwd,
            });
        })
        .on_mouse_up(move |e: &nsh_core::MouseEvent| {
            if e.button == Some(nsh_core::MouseButton::Left) {
                hit_slot.set(Some((
                    at.index(),
                    e.position.x.0,
                    e.position.y.0,
                    e.page_position.x.0,
                    e.page_position.y.0,
                )));
            }
        })`,
    ],
    [
      `        .child(when(
            move || cursor.get().is_some(),`,
      `        .child(when(
            move || hover_span.get().is_some(),
            move || {
                view()
                    .absolute()
                    .bottom(px(1.0))
                    .h(px(1.0))
                    .left(move || {
                        Length::from(
                            cell_width.get()
                                * hover_span.get().map_or(0, |(start, _)| start) as f32,
                        )
                    })
                    .w(move || {
                        Length::from(
                            cell_width.get()
                                * hover_span
                                    .get()
                                    .map_or(0, |(start, end)| end.saturating_sub(start))
                                    as f32,
                        )
                    })
                    .bg(move || theme().foreground)
                    .pointer_events(PointerEvents::None)
            },
        ))
        .child(when(
            move || cursor.get().is_some(),`,
    ],
  ]);

  editFile(nshBaseDir, 'src/lib.rs', [
    [
      `#[cfg(feature = "term")]
pub use crate::term::{
    Terminal, TerminalApi, TerminalColor, TerminalCursor, TerminalElement, TerminalEmulator,
    TerminalEmulatorEvent, TerminalEmulatorFactory, TerminalEvent, TerminalLine, TerminalModes,
    TerminalProps, TerminalRun, TerminalSize, TerminalStyle, VtEmulator, terminal,
};`,
      `#[cfg(feature = "term")]
pub use crate::term::{
    Terminal, TerminalApi, TerminalCellHover, TerminalCellPress, TerminalColor, TerminalCursor,
    TerminalElement, TerminalEmulator, TerminalEmulatorEvent, TerminalEmulatorFactory,
    TerminalEvent, TerminalLine, TerminalModes, TerminalProps, TerminalRun, TerminalSize,
    TerminalStyle, VtEmulator, set_terminal_cell_hover_handler, set_terminal_cell_press_handler,
    set_terminal_hover_link, terminal, trigger_terminal_hover_modifier,
};`,
    ],
  ]);
}
