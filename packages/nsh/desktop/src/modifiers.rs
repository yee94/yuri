use nsh_engine::HostChannel;

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::{Cell, RefCell};
    use std::ptr::{self, NonNull};
    use std::rc::Rc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    use block2::RcBlock;
    use dispatch2::DispatchQueue;
    use nsh_engine::HostChannel;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, ProtocolObject};
    use objc2::{MainThreadMarker, msg_send, sel};
    use objc2_app_kit::{
        NSApplicationDidResignActiveNotification, NSCursor, NSEvent, NSEventMask,
        NSEventModifierFlags, NSEventType, NSWindow,
    };
    use objc2_foundation::{
        NSNotification, NSNotificationCenter, NSObjectProtocol, NSOperationQueue, NSPoint,
        NSRunLoop, NSRunLoopCommonModes, NSTimer,
    };
    use serde_json::json;

    static INSTALLED: AtomicBool = AtomicBool::new(false);
    static HIDE_DICTATION_CURSOR: AtomicBool = AtomicBool::new(false);

    const BIT_PRIMARY: u8 = 1 << 0;
    const BIT_COMMAND: u8 = 1 << 1;
    const BIT_CONTROL: u8 = 1 << 2;
    const BIT_ALT: u8 = 1 << 3;
    const BIT_SHIFT: u8 = 1 << 4;
    const POINTER_SAMPLE_INTERVAL: f64 = 1.0 / 90.0;
    const MACOS_KEYCODE_Q: u16 = 12;
    const QUIT_SHORTCUT_CANCEL_WINDOW: Duration = Duration::from_millis(3000);

    pub(super) fn matches_macos_quit_shortcut_key(
        key_code: u16,
        chars_ignoring_modifiers: Option<&str>,
        cmd: bool,
        ctrl: bool,
        alt: bool,
        shift: bool,
        is_composing: bool,
    ) -> bool {
        if !cmd || ctrl || alt || shift || is_composing {
            return false;
        }
        if key_code == MACOS_KEYCODE_Q {
            return true;
        }
        chars_ignoring_modifiers.is_some_and(|chars| chars.eq_ignore_ascii_case("q"))
    }

    fn is_composing_in_event_window(e: &NSEvent) -> bool {
        // SAFETY: Querying the key event's window and firstResponder on AppKit's main thread.
        unsafe {
            let win: *mut AnyObject = msg_send![e, window];
            if win.is_null() {
                return false;
            }
            let responder: *mut AnyObject = msg_send![win, firstResponder];
            if responder.is_null() {
                return false;
            }
            let responds: Bool = msg_send![responder, respondsToSelector: sel!(hasMarkedText)];
            if !responds.as_bool() {
                return false;
            }
            let marked: Bool = msg_send![responder, hasMarkedText];
            marked.as_bool()
        }
    }

    fn is_quit_shortcut_event(e: &NSEvent) -> bool {
        let flags = e.modifierFlags();
        let cmd = flags.contains(NSEventModifierFlags::Command);
        let ctrl = flags.contains(NSEventModifierFlags::Control);
        let alt = flags.contains(NSEventModifierFlags::Option);
        let shift = flags.contains(NSEventModifierFlags::Shift);
        if !cmd || ctrl || alt || shift {
            return false;
        }
        let chars = e.charactersIgnoringModifiers().map(|s| s.to_string());
        matches_macos_quit_shortcut_key(
            e.keyCode(),
            chars.as_deref(),
            cmd,
            ctrl,
            alt,
            shift,
            is_composing_in_event_window(e),
        )
    }

    thread_local! {
        static EVENT_MONITOR: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
        static RESIGN_OBSERVER: RefCell<Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>> =
            const { RefCell::new(None) };
        static POINTER_TRACKING: RefCell<Option<PointerTracking>> = const { RefCell::new(None) };
        static CURSOR_HIDDEN: Cell<bool> = const { Cell::new(false) };
        static SECONDARY_HOLD: Cell<SecondaryHoldState> = const { Cell::new(SecondaryHoldState::new()) };
    }

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
    pub(super) struct SecondaryHoldState {
        pressed: bool,
        suppress_next_up: bool,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(super) struct SecondaryAction {
        pub(super) phase: Option<&'static str>,
        pub(super) consume: bool,
    }

    impl SecondaryHoldState {
        pub(super) const fn new() -> Self {
            Self {
                pressed: false,
                suppress_next_up: false,
            }
        }

        pub(super) fn on_right_down(&mut self, held_dictation: bool) -> SecondaryAction {
            if !held_dictation {
                self.pressed = false;
                self.suppress_next_up = false;
                return SecondaryAction {
                    phase: None,
                    consume: false,
                };
            }
            self.suppress_next_up = true;
            let phase = if !self.pressed {
                self.pressed = true;
                Some("secondaryDown")
            } else {
                None
            };
            SecondaryAction {
                phase,
                consume: true,
            }
        }

        pub(super) fn on_right_up(&mut self) -> SecondaryAction {
            let suppress = self.suppress_next_up;
            let was_pressed = self.pressed;
            self.suppress_next_up = false;
            self.pressed = false;
            SecondaryAction {
                phase: was_pressed.then_some("secondaryUp"),
                consume: suppress || was_pressed,
            }
        }

        pub(super) fn on_poll(
            &mut self,
            held_dictation: bool,
            right_down: bool,
        ) -> Option<&'static str> {
            if !held_dictation {
                return None;
            }
            if right_down {
                self.suppress_next_up = true;
                if !self.pressed {
                    self.pressed = true;
                    return Some("secondaryDown");
                }
            } else if self.pressed {
                self.pressed = false;
                self.suppress_next_up = false;
                return Some("secondaryUp");
            }
            None
        }

        pub(super) fn on_left_down(&mut self, right_down: bool) {
            if !right_down {
                self.pressed = false;
                self.suppress_next_up = false;
            }
        }

        pub(super) fn on_pointer_end(&mut self, phase: &str) {
            if phase != "up" {
                self.pressed = false;
                self.suppress_next_up = false;
            }
        }
    }

    fn update_secondary<R>(f: impl FnOnce(&mut SecondaryHoldState) -> R) -> R {
        SECONDARY_HOLD.with(|cell| {
            let mut state = cell.get();
            let result = f(&mut state);
            cell.set(state);
            result
        })
    }

    struct PointerTracking {
        window: Retained<NSWindow>,
        timer: Retained<NSTimer>,
        last_position: (f64, f64),
    }

    fn encode_bits(primary: bool, cmd: bool, ctrl: bool, alt: bool, shift: bool) -> u8 {
        let mut bits = 0u8;
        if primary {
            bits |= BIT_PRIMARY;
        }
        if cmd {
            bits |= BIT_COMMAND;
        }
        if ctrl {
            bits |= BIT_CONTROL;
        }
        if alt {
            bits |= BIT_ALT;
        }
        if shift {
            bits |= BIT_SHIFT;
        }
        bits
    }

    fn emit_if_changed(host: &HostChannel, last_bits: &Cell<u8>, bits: u8) {
        if last_bits.get() == bits {
            return;
        }
        last_bits.set(bits);
        let _ = host.send(
            "desktop.modifiers",
            json!({
                "primary": (bits & BIT_PRIMARY) != 0,
                "command": (bits & BIT_COMMAND) != 0,
                "control": (bits & BIT_CONTROL) != 0,
                "alt": (bits & BIT_ALT) != 0,
                "shift": (bits & BIT_SHIFT) != 0,
            }),
        );
    }

    /// Convert a window point into the top-left content coordinates used by NSH's `pagePosition`.
    fn content_position(window: &NSWindow, location: NSPoint) -> Option<((f64, f64), bool)> {
        let view = window.contentView()?;
        let point = view.convertPoint_fromView(location, None);
        let bounds = view.bounds();
        let x = point.x - bounds.origin.x;
        let y = point.y - bounds.origin.y;
        let y = if view.isFlipped() {
            y
        } else {
            bounds.size.height - y
        };
        let inside = x >= 0.0 && x < bounds.size.width && y >= 0.0 && y < bounds.size.height;
        (x.is_finite() && y.is_finite()).then_some(((x, y), inside))
    }

    fn set_cursor_hidden(hidden: bool) {
        if CURSOR_HIDDEN.with(|state| state.replace(hidden)) != hidden {
            if hidden {
                NSCursor::hide();
            } else {
                NSCursor::unhide();
            }
        }
    }

    fn end_pointer_tracking(host: &HostChannel, phase: &str) {
        HIDE_DICTATION_CURSOR.store(false, Ordering::Relaxed);
        set_cursor_hidden(false);
        update_secondary(|state| state.on_pointer_end(phase));
        if let Some(tracking) = POINTER_TRACKING.with(|state| state.borrow_mut().take()) {
            tracking.timer.invalidate();
            let _ = host.send("desktop.pointer", json!({ "phase": phase }));
        }
    }

    fn begin_pointer_tracking(
        host: &HostChannel,
        window: Retained<NSWindow>,
        position: (f64, f64),
    ) {
        let host = host.clone();
        // NSTextView consumes drag and release in a nested tracking loop, bypassing the local monitor.
        let sample = RcBlock::new(move |_: NonNull<NSTimer>| {
            let buttons = NSEvent::pressedMouseButtons();
            if buttons & 1 == 0 {
                end_pointer_tracking(&host, "up");
                return;
            }
            let held_dictation = HIDE_DICTATION_CURSOR.load(Ordering::Relaxed);
            if let Some(phase) =
                update_secondary(|state| state.on_poll(held_dictation, (buttons & 2) != 0))
            {
                let _ = host.send("desktop.pointer", json!({ "phase": phase }));
            }
            POINTER_TRACKING.with(|state| {
                let mut state = state.borrow_mut();
                let Some(tracking) = state.as_mut() else {
                    return;
                };
                let location = tracking.window.mouseLocationOutsideOfEventStream();
                let Some((position, inside)) = content_position(&tracking.window, location) else {
                    set_cursor_hidden(false);
                    return;
                };
                set_cursor_hidden(inside && held_dictation);
                if tracking.last_position != position {
                    tracking.last_position = position;
                    let (x, y) = position;
                    let _ = host.send(
                        "desktop.pointer",
                        json!({ "phase": "move", "x": x, "y": y }),
                    );
                }
            });
        });
        // SAFETY: The block captures a Send + Sync host and the timer fires on AppKit's main thread.
        let timer = unsafe {
            NSTimer::timerWithTimeInterval_repeats_block(POINTER_SAMPLE_INTERVAL, true, &sample)
        };
        // SAFETY: Common modes include AppKit's event-tracking mode on this run loop.
        unsafe { NSRunLoop::mainRunLoop().addTimer_forMode(&timer, NSRunLoopCommonModes) };
        POINTER_TRACKING.with(|state| {
            *state.borrow_mut() = Some(PointerTracking {
                window,
                timer,
                last_position: position,
            });
        });
    }

    fn install_on_main(host: HostChannel) {
        let last_bits = Rc::new(Cell::new(0u8));
        let last_quit_press = Rc::new(Cell::new(None::<Instant>));

        let monitor_host = host.clone();
        let monitor_bits = Rc::clone(&last_bits);
        let monitor_quit_press = Rc::clone(&last_quit_press);
        let event_block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
            // SAFETY: AppKit passes a valid NSEvent pointer for the duration of the handler.
            let e = unsafe { event.as_ref() };
            match e.r#type() {
                NSEventType::FlagsChanged => {
                    let flags = e.modifierFlags();
                    let cmd = flags.contains(NSEventModifierFlags::Command);
                    let ctrl = flags.contains(NSEventModifierFlags::Control);
                    let alt = flags.contains(NSEventModifierFlags::Option);
                    let shift = flags.contains(NSEventModifierFlags::Shift);
                    let primary = cmd && !ctrl && !alt && !shift;
                    let bits = encode_bits(primary, cmd, ctrl, alt, shift);
                    emit_if_changed(&monitor_host, &monitor_bits, bits);
                }
                NSEventType::KeyDown => {
                    let prev = monitor_bits.get();
                    if (prev & BIT_PRIMARY) != 0 {
                        // Any non-modifier key while Command is held suppresses the Cmd-hold hint immediately.
                        emit_if_changed(&monitor_host, &monitor_bits, prev & !BIT_PRIMARY);
                    }
                    if POINTER_TRACKING.with(|state| state.borrow().is_some()) {
                        let _ = monitor_host.send("desktop.pointer", json!({ "phase": "key" }));
                    }
                    if is_quit_shortcut_event(e) {
                        if !e.isARepeat() {
                            monitor_quit_press.set(Some(Instant::now()));
                            let _ = monitor_host
                                .send("desktop.quitShortcut", json!({ "phase": "press" }));
                        }
                        // Consume Cmd+Q so AppKit's Quit menu keyEquivalent does not terminate immediately;
                        // clicking Quit from the menu bar or Dock does not produce a KeyDown and still quits directly.
                        return ptr::null_mut();
                    }
                    if let Some(pressed_at) = monitor_quit_press.get() {
                        if pressed_at.elapsed() <= QUIT_SHORTCUT_CANCEL_WINDOW {
                            monitor_quit_press.set(None);
                            let _ = monitor_host
                                .send("desktop.quitShortcut", json!({ "phase": "cancel" }));
                        } else {
                            monitor_quit_press.set(None);
                        }
                    }
                }
                NSEventType::LeftMouseDown => {
                    update_secondary(|state| {
                        state.on_left_down((NSEvent::pressedMouseButtons() & 2) != 0);
                    });
                    if let Some(window) = MainThreadMarker::new().and_then(|mtm| e.window(mtm))
                        && let Some(((x, y), _)) = content_position(&window, e.locationInWindow())
                    {
                        let flags = e.modifierFlags();
                        let click_count = e.clickCount();
                        end_pointer_tracking(&monitor_host, "cancel");
                        begin_pointer_tracking(&monitor_host, window, (x, y));
                        let _ = monitor_host.send(
                            "desktop.pointer",
                            json!({
                                "phase": "down",
                                "x": x,
                                "y": y,
                                "clickCount": click_count,
                                "modifiers": {
                                    "platform": flags.contains(NSEventModifierFlags::Command),
                                    "control": flags.contains(NSEventModifierFlags::Control),
                                    "alt": flags.contains(NSEventModifierFlags::Option),
                                    "shift": flags.contains(NSEventModifierFlags::Shift),
                                },
                            }),
                        );
                    }
                }
                NSEventType::LeftMouseUp => {
                    end_pointer_tracking(&monitor_host, "up");
                }
                NSEventType::RightMouseDown => {
                    let held_dictation = HIDE_DICTATION_CURSOR.load(Ordering::Relaxed);
                    let action = update_secondary(|state| state.on_right_down(held_dictation));
                    if let Some(phase) = action.phase {
                        let _ = monitor_host.send("desktop.pointer", json!({ "phase": phase }));
                    }
                    if action.consume {
                        return ptr::null_mut();
                    }
                }
                NSEventType::RightMouseUp => {
                    let action = update_secondary(|state| state.on_right_up());
                    if let Some(phase) = action.phase {
                        let _ = monitor_host.send("desktop.pointer", json!({ "phase": phase }));
                    }
                    if action.consume {
                        return ptr::null_mut();
                    }
                }
                _ => {}
            }
            event.as_ptr()
        });

        let mask = NSEventMask::FlagsChanged
            | NSEventMask::KeyDown
            | NSEventMask::LeftMouseDown
            | NSEventMask::LeftMouseUp
            | NSEventMask::RightMouseDown
            | NSEventMask::RightMouseUp;
        // SAFETY: The handler returns either the incoming event unchanged or null when consuming
        // pure Cmd+Q for double-press quit confirmation (AppKit's documented local-monitor contract).
        let monitor =
            unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &event_block) };
        EVENT_MONITOR.with(|slot| {
            *slot.borrow_mut() = monitor;
        });

        let resign_host = host;
        let resign_bits = last_bits;
        let resign_quit_press = last_quit_press;
        let resign_block = RcBlock::new(move |_: NonNull<NSNotification>| {
            emit_if_changed(&resign_host, &resign_bits, 0);
            end_pointer_tracking(&resign_host, "cancel");
            if resign_quit_press.replace(None).is_some() {
                let _ = resign_host.send("desktop.quitShortcut", json!({ "phase": "cancel" }));
            }
        });

        let queue = NSOperationQueue::mainQueue();
        // SAFETY: Registered on the main operation queue; observer token is retained in thread-local storage.
        let observer = unsafe {
            NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                Some(NSApplicationDidResignActiveNotification),
                None,
                Some(&queue),
                &resign_block,
            )
        };
        RESIGN_OBSERVER.with(|slot| {
            *slot.borrow_mut() = Some(observer);
        });
    }

    pub fn install(host: &HostChannel) {
        if INSTALLED.swap(true, Ordering::SeqCst) {
            return;
        }
        host.handle("desktop.dictationCursor", |call| {
            let Some(hidden) = call
                .data()
                .get("hidden")
                .and_then(serde_json::Value::as_bool)
            else {
                call.reject("expected_cursor_visibility");
                return;
            };
            HIDE_DICTATION_CURSOR.store(hidden, Ordering::Relaxed);
            call.resolve(json!(true));
        });
        let host = host.clone();
        // Dispatch asynchronously to the main queue so installation runs right after
        // `platform::run_app` initializes NSApplication and enters the AppKit runloop.
        DispatchQueue::main().exec_async(move || {
            install_on_main(host);
        });
    }
}

#[cfg(target_os = "macos")]
pub fn install(host: &HostChannel) {
    macos::install(host);
}

#[cfg(not(target_os = "macos"))]
pub fn install(_host: &HostChannel) {}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::macos::{SecondaryAction, SecondaryHoldState, matches_macos_quit_shortcut_key};

    #[test]
    fn matches_pure_cmd_q_by_keycode_or_character() {
        assert!(matches_macos_quit_shortcut_key(12, Some("q"), true, false, false, false, false));
        assert!(matches_macos_quit_shortcut_key(12, Some("a"), true, false, false, false, false));
        assert!(matches_macos_quit_shortcut_key(0, Some("Q"), true, false, false, false, false));
        assert!(!matches_macos_quit_shortcut_key(12, Some("q"), false, false, false, false, false));
        assert!(!matches_macos_quit_shortcut_key(12, Some("q"), true, true, false, false, false));
        assert!(!matches_macos_quit_shortcut_key(12, Some("q"), true, false, true, false, false));
        assert!(!matches_macos_quit_shortcut_key(12, Some("q"), true, false, false, true, false));
        assert!(!matches_macos_quit_shortcut_key(12, Some("q"), true, false, false, false, true));
        assert!(!matches_macos_quit_shortcut_key(13, Some("w"), true, false, false, false, false));
    }

    #[test]
    fn secondary_hold_suppresses_right_click_only_during_held_dictation_and_trailing_release() {
        let mut state = SecondaryHoldState::new();

        // Idle right-click passes through untouched.
        assert_eq!(
            state.on_right_down(false),
            SecondaryAction { phase: None, consume: false }
        );
        assert_eq!(
            state.on_right_up(),
            SecondaryAction { phase: None, consume: false }
        );

        // During held dictation: right-down enters edit mode and consumes the context menu event.
        assert_eq!(
            state.on_right_down(true),
            SecondaryAction { phase: Some("secondaryDown"), consume: true }
        );
        // Releasing right-click while still holding left reverts back to send mode and consumes up.
        assert_eq!(
            state.on_right_up(),
            SecondaryAction { phase: Some("secondaryUp"), consume: true }
        );

        // Pressing right again, releasing left first ("up"), then releasing right still consumes the trailing right-up.
        assert_eq!(
            state.on_right_down(true),
            SecondaryAction { phase: Some("secondaryDown"), consume: true }
        );
        state.on_pointer_end("up");
        assert_eq!(
            state.on_right_up(),
            SecondaryAction { phase: Some("secondaryUp"), consume: true }
        );

        // If right-up happened outside the window after left-up, the next idle right-down clears stale state.
        assert_eq!(
            state.on_right_down(true),
            SecondaryAction { phase: Some("secondaryDown"), consume: true }
        );
        state.on_pointer_end("up");
        assert_eq!(
            state.on_right_down(false),
            SecondaryAction { phase: None, consume: false }
        );
        assert_eq!(
            state.on_right_up(),
            SecondaryAction { phase: None, consume: false }
        );

        // Polling fallback mirrors right-button transitions while held dictation is active.
        assert_eq!(state.on_poll(false, true), None);
        assert_eq!(state.on_poll(true, true), Some("secondaryDown"));
        assert_eq!(state.on_poll(true, true), None);
        assert_eq!(state.on_poll(true, false), Some("secondaryUp"));
        assert_eq!(state.on_poll(true, false), None);

        // Cancel clears any active suppression.
        assert_eq!(state.on_poll(true, true), Some("secondaryDown"));
        state.on_pointer_end("cancel");
        assert_eq!(
            state.on_right_up(),
            SecondaryAction { phase: None, consume: false }
        );
    }
}
