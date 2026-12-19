//! Fallback icon for the standalone macOS development host. Packaged apps
//! leave the bundle icon to AppKit so it can apply the system appearance.

#[cfg(target_os = "macos")]
mod macos {
    use std::path::PathBuf;

    use dispatch2::DispatchQueue;
    use objc2::{AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::NSString;

    fn bundle_icon_path() -> Option<PathBuf> {
        let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
        let contents = exe.parent()?.parent()?;
        if contents.join("Info.plist").is_file() {
            return None;
        }
        let icon = contents.join("Resources").join("icon.icns");
        icon.is_file().then_some(icon)
    }

    fn apply() {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let Some(path) = bundle_icon_path() else {
            log::debug!("using the system-provided app icon");
            return;
        };
        let image = NSImage::initWithContentsOfFile(
            NSImage::alloc(),
            &NSString::from_str(&path.to_string_lossy()),
        );
        let Some(image) = image else {
            log::warn!("app icon skipped: failed to decode {}", path.display());
            return;
        };
        // SAFETY: called on the main thread with a valid, retained NSImage.
        unsafe { NSApplication::sharedApplication(mtm).setApplicationIconImage(Some(&image)) };
    }

    pub fn install() {
        DispatchQueue::main().exec_async(apply);
    }
}

#[cfg(target_os = "macos")]
pub fn install() {
    macos::install();
}

#[cfg(not(target_os = "macos"))]
pub fn install() {}
