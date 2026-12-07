use nsh_engine::HostChannel;

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::{Cell, RefCell};
    use std::ptr::NonNull;
    use std::rc::Rc;
    use std::sync::atomic::{AtomicBool, Ordering};

    use block2::RcBlock;
    use dispatch2::DispatchQueue;
    use nsh_engine::HostChannel;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, ProtocolObject};
    use objc2_app_kit::{
        NSApplicationDidResignActiveNotification, NSEvent, NSEventMask, NSEventModifierFlags,
        NSEventType,
    };
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSObjectProtocol, NSOperationQueue};
    use serde_json::json;

    static INSTALLED: AtomicBool = AtomicBool::new(false);

    const BIT_PRIMARY: u8 = 1 << 0;
    const BIT_COMMAND: u8 = 1 << 1;
    const BIT_CONTROL: u8 = 1 << 2;
    const BIT_ALT: u8 = 1 << 3;
    const BIT_SHIFT: u8 = 1 << 4;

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

    fn install_on_main(host: HostChannel) {
        let last_bits = Rc::new(Cell::new(0u8));

        let monitor_host = host.clone();
        let monitor_bits = Rc::clone(&last_bits);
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
                }
                _ => {}
            }
            event.as_ptr()
        });

        let mask = NSEventMask::FlagsChanged | NSEventMask::KeyDown;
        // SAFETY: The handler always returns the incoming event unchanged and never consumes it.
        let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &event_block) };
        EVENT_MONITOR.with(|slot| {
            *slot.borrow_mut() = monitor;
        });

        let resign_host = host;
        let resign_bits = last_bits;
        let resign_block = RcBlock::new(move |_: NonNull<NSNotification>| {
            emit_if_changed(&resign_host, &resign_bits, 0);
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
