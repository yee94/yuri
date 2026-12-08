use std::{process::Stdio, time::Duration};

use tokio::{io::AsyncReadExt, process::Command, time::timeout};

pub(crate) async fn request(write: bool) -> &'static str {
    let mut command = Command::new(if cfg!(windows) { "gh.exe" } else { "gh" });
    command
        .args([
            "api",
            "--hostname",
            "github.com",
            "--method",
            if write { "PUT" } else { "GET" },
            "user/starred/yee94/yuri",
            "--silent",
        ])
        .env("PATH", crate::local_server::resolve_login_path())
        .env("GH_PROMPT_DISABLED", "1")
        .env_remove("GH_DEBUG")
        .env_remove("GH_FORCE_TTY")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(home) = std::env::home_dir() {
        command.current_dir(home);
    }
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    let run = async {
        let mut child = command.spawn()?;
        let mut stderr = Vec::new();
        child
            .stderr
            .take()
            .expect("piped stderr")
            .take(64 * 1024)
            .read_to_end(&mut stderr)
            .await?;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>(classify(write, status.success(), &stderr))
    };
    match timeout(Duration::from_secs(8), run).await {
        Ok(Ok(result)) => result,
        _ => "browser",
    }
}

fn classify(write: bool, success: bool, stderr: &[u8]) -> &'static str {
    if success {
        "starred"
    } else if !write && String::from_utf8_lossy(stderr).contains("(HTTP 404)") {
        "cli"
    } else {
        "browser"
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn idle_ms() -> Option<u64> {
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event: u32) -> f64;
    }
    // Combined session state and any input event, as declared in CGEventTypes.h.
    let seconds = unsafe { CGEventSourceSecondsSinceLastEventType(0, u32::MAX) };
    (seconds.is_finite() && seconds >= 0.0).then_some((seconds * 1000.0) as u64)
}

#[cfg(target_os = "macos")]
pub(crate) async fn foreground() -> bool {
    let (send, receive) = tokio::sync::oneshot::channel();
    dispatch2::DispatchQueue::main().exec_async(move || {
        let active = objc2::MainThreadMarker::new()
            .is_some_and(|mtm| objc2_app_kit::NSApplication::sharedApplication(mtm).isActive());
        let _ = send.send(active);
    });
    receive.await.unwrap_or(false)
}

#[cfg(windows)]
#[repr(C)]
struct LastInputInfo {
    size: u32,
    tick: u32,
}

#[cfg(windows)]
#[link(name = "user32")]
unsafe extern "system" {
    fn GetLastInputInfo(info: *mut LastInputInfo) -> i32;
    fn GetForegroundWindow() -> *mut std::ffi::c_void;
    fn GetWindowThreadProcessId(window: *mut std::ffi::c_void, pid: *mut u32) -> u32;
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetTickCount() -> u32;
}

#[cfg(windows)]
pub(crate) fn idle_ms() -> Option<u64> {
    let mut info = LastInputInfo {
        size: std::mem::size_of::<LastInputInfo>() as u32,
        tick: 0,
    };
    if unsafe { GetLastInputInfo(&mut info) } == 0 {
        return None;
    }
    Some(u64::from(unsafe { GetTickCount() }.wrapping_sub(info.tick)))
}

#[cfg(windows)]
pub(crate) async fn foreground() -> bool {
    let window = unsafe { GetForegroundWindow() };
    if window.is_null() {
        return false;
    }
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, &mut pid) };
    pid == std::process::id()
}

#[cfg(test)]
mod tests {
    use super::classify;

    #[test]
    fn detects_existing_star_and_falls_back_after_cli_failure() {
        assert_eq!(classify(false, true, b""), "starred");
        assert_eq!(classify(false, false, b"gh: Not Found (HTTP 404)"), "cli");
        assert_eq!(classify(false, false, b"HTTP 401"), "browser");
        assert_eq!(classify(true, false, b"(HTTP 404)"), "browser");
        assert_eq!(classify(true, true, b""), "starred");
    }
}
