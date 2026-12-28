//! The focused workspace owns the process-wide Dock icon.

#[cfg(target_os = "macos")]
pub(crate) mod macos {
    use std::cell::Cell;

    use dispatch2::DispatchQueue;
    use objc2::{AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::NSString;

    thread_local! {
        static APPLIED: Cell<Option<bool>> = const { Cell::new(None) };
    }

    fn apply(dark: bool) {
        let previous = APPLIED.get();
        if previous == Some(dark) {
            return;
        }
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let Ok(exe) = std::env::current_exe() else {
            return;
        };
        let Some(contents) = exe.parent().and_then(|dir| dir.parent()) else {
            return;
        };
        let app = NSApplication::sharedApplication(mtm);
        if !dark && contents.join("Info.plist").is_file() {
            if previous == Some(true) {
                // SAFETY: on the main thread, nil restores the original bundle icon.
                unsafe { app.setApplicationIconImage(None) };
            }
            APPLIED.set(Some(false));
            return;
        }
        let path =
            contents
                .join("Resources")
                .join(if dark { "icon-dark.icns" } else { "icon.icns" });
        let image = NSImage::initWithContentsOfFile(
            NSImage::alloc(),
            &NSString::from_str(&path.to_string_lossy()),
        );
        let Some(image) = image else {
            log::warn!("app icon skipped: failed to decode {}", path.display());
            return;
        };
        // SAFETY: called on the main thread with a valid, retained NSImage.
        unsafe { app.setApplicationIconImage(Some(&image)) };
        APPLIED.set(Some(dark));
    }

    pub fn set_dark(dark: bool) {
        DispatchQueue::main().exec_async(move || apply(dark));
    }
}

#[cfg(target_os = "macos")]
pub fn install() {
    macos::set_dark(false);
}

#[cfg(not(target_os = "macos"))]
pub fn install() {}
