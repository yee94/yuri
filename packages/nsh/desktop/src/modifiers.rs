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
    use objc2::{msg_send, sel};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, ProtocolObject};
    use objc2_app_kit::{
        NSApplicationDidResignActiveNotification, NSEvent, NSEventMask, NSEventModifierFlags,
        NSEventType,
    };
    use objc2_foundation::{
        NSNotification, NSNotificationCenter, NSObjectProtocol, NSOperationQueue, NSPoint, NSRect,
    };
    use serde_json::json;

    static INSTALLED: AtomicBool = AtomicBool::new(false);

    const BIT_PRIMARY: u8 = 1 << 0;
    const BIT_COMMAND: u8 = 1 << 1;
    const BIT_CONTROL: u8 = 1 << 2;
    const BIT_ALT: u8 = 1 << 3;
    const BIT_SHIFT: u8 = 1 << 4;
    const DRAG_EMIT_INTERVAL: Duration = Duration::from_millis(12);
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

    /// Convert an AppKit `NSEvent`'s `locationInWindow` into top-left window content
    /// coordinates matching NSH's `pagePosition`.
    fn event_top_left_point(e: &NSEvent) -> Option<(f64, f64)> {
        let loc = e.locationInWindow();
        // SAFETY: `window` and `contentView` are standard AppKit accessors on `NSEvent`/`NSWindow`,
        // always called on the main thread inside the local event monitor.
        unsafe {
            let win: *mut AnyObject = msg_send![e, window];
            if win.is_null() {
                return None;
            }
            let content_view: *mut AnyObject = msg_send![win, contentView];
            if content_view.is_null() {
                return None;
            }
            let pt: NSPoint =
                msg_send![content_view, convertPoint: loc, fromView: ptr::null::<AnyObject>()];
            let flipped: Bool = msg_send![content_view, isFlipped];
            let bounds: NSRect = msg_send![content_view, bounds];
            let y = if flipped.as_bool() {
                pt.y
            } else {
                bounds.size.height - pt.y
            };
            if pt.x.is_finite() && y.is_finite() {
                Some((pt.x, y))
            } else {
                None
            }
        }
    }

    fn install_on_main(host: HostChannel) {
        let last_bits = Rc::new(Cell::new(0u8));
        let left_down = Rc::new(Cell::new(false));
        let last_drag_emit = Rc::new(Cell::new(None::<Instant>));
        let last_quit_press = Rc::new(Cell::new(None::<Instant>));

        let monitor_host = host.clone();
        let monitor_bits = Rc::clone(&last_bits);
        let monitor_left_down = Rc::clone(&left_down);
        let monitor_drag_emit = Rc::clone(&last_drag_emit);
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
                    if monitor_left_down.get() {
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
                    if let Some((x, y)) = event_top_left_point(e) {
                        let flags = e.modifierFlags();
                        let click_count = e.clickCount();
                        monitor_left_down.set(true);
                        monitor_drag_emit.set(None);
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
                NSEventType::LeftMouseDragged => {
                    if monitor_left_down.get() {
                        let now = Instant::now();
                        let should_emit = monitor_drag_emit
                            .get()
                            .is_none_or(|prev| now.duration_since(prev) >= DRAG_EMIT_INTERVAL);
                        if should_emit && let Some((x, y)) = event_top_left_point(e) {
                            monitor_drag_emit.set(Some(now));
                            let _ = monitor_host.send(
                                "desktop.pointer",
                                json!({
                                    "phase": "move",
                                    "x": x,
                                    "y": y,
                                }),
                            );
                        }
                    }
                }
                NSEventType::LeftMouseUp => {
                    if monitor_left_down.replace(false) {
                        monitor_drag_emit.set(None);
                        if let Some((x, y)) = event_top_left_point(e) {
                            let _ = monitor_host.send(
                                "desktop.pointer",
                                json!({
                                    "phase": "up",
                                    "x": x,
                                    "y": y,
                                }),
                            );
                        } else {
                            let _ = monitor_host.send("desktop.pointer", json!({ "phase": "up" }));
                        }
                    }
                }
                _ => {}
            }
            event.as_ptr()
        });

        let mask = NSEventMask::FlagsChanged
            | NSEventMask::KeyDown
            | NSEventMask::LeftMouseDown
            | NSEventMask::LeftMouseDragged
            | NSEventMask::LeftMouseUp;
        // SAFETY: The handler returns either the incoming event unchanged or null when consuming
        // pure Cmd+Q for double-press quit confirmation (AppKit's documented local-monitor contract).
        let monitor =
            unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &event_block) };
        EVENT_MONITOR.with(|slot| {
            *slot.borrow_mut() = monitor;
        });

        let resign_host = host;
        let resign_bits = last_bits;
        let resign_left_down = left_down;
        let resign_quit_press = last_quit_press;
        let resign_block = RcBlock::new(move |_: NonNull<NSNotification>| {
            emit_if_changed(&resign_host, &resign_bits, 0);
            if resign_left_down.replace(false) {
                let _ = resign_host.send("desktop.pointer", json!({ "phase": "cancel" }));
            }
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
    use super::macos::matches_macos_quit_shortcut_key;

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
}
