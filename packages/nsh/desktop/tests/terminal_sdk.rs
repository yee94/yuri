#![cfg(yuri_terminal_cell_press)]

use nsh_base::{
    TerminalEmulator, TerminalEmulatorEvent, TerminalMouseTracking, TerminalSize, VtEmulator,
};

#[test]
fn working_directory_coexists_with_titles_and_mouse_tracking() {
    let mut term = VtEmulator::new(TerminalSize::new(80, 24), 100);
    term.feed(b"\x1b]2;build;debug\x07\x1b]7;file://localhost/project%20one;two\x07");
    assert_eq!(term.cwd().as_deref(), Some("/project one;two"));
    assert_eq!(
        term.take_events(),
        vec![TerminalEmulatorEvent::Title("build;debug".into())]
    );
    term.feed(b"\x1b[?1049h\x1b[?1000;1006h");
    assert!(term.is_alternate_screen());
    assert_eq!(
        term.modes().mouse_tracking,
        Some(TerminalMouseTracking::Press)
    );
    term.feed(b"\x1b[?1000l\x1b[?1049l");
    assert!(!term.is_alternate_screen());
    assert!(term.modes().mouse_tracking.is_none());
    assert_eq!(term.cwd().as_deref(), Some("/project one;two"));
}
