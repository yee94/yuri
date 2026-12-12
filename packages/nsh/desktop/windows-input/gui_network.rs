use std::cell::{Cell, RefCell};
use std::collections::HashMap;

thread_local! {
    static USERS: RefCell<HashMap<String, usize>> = RefCell::default();
    static GENERATION: Cell<u64> = const { Cell::new(0) };
}

pub(super) fn retain(folder: &str) {
    USERS.with(|users| *users.borrow_mut().entry(folder.to_owned()).or_default() += 1);
}

pub(super) fn release(folder: &str) -> bool {
    USERS.try_with(|users| {
        let mut users = users.borrow_mut();
        if let Some(count) = users.get_mut(folder) {
            *count -= 1;
            if *count == 0 {
                users.remove(folder);
                return true;
            }
        }
        false
    }).unwrap_or(false)
}

// Only the native GUI asset server's own entry page can opt into a proxy.
pub(super) fn profile(base: &str, src: Option<&str>, server: Option<u16>) -> Option<String> {
    let server = server?;
    let query = src?.strip_prefix(&format!("http://127.0.0.1:{server}/index.html?"))?;
    let port = query.split('&').find_map(|q| q.strip_prefix("yuriSocks="))?.parse::<u16>().ok()?;
    if port == 0 || port == server { return None; }
    let suffix = format!("-Gui-{server}-{port}");
    if let Some(folder) = USERS.with(|users| users.borrow().keys().find(|key| key.ends_with(&suffix)).cloned()) {
        return Some(folder);
    }
    // Never reuse a directory while the previous WebView2 browser is still exiting.
    let generation = GENERATION.get() + 1;
    GENERATION.set(generation);
    Some(format!("{base}-{}-{generation}{suffix}", std::process::id()))
}

#[cfg(windows)]
pub(super) fn discard(folder: String) {
    // WebView2 can hold files briefly after its last controller closes. Keep disk I/O off the UI thread.
    let _ = std::thread::Builder::new().name("gui-profile-cleanup".into()).spawn(move || {
        for delay in [250, 1000, 3000] {
            std::thread::sleep(std::time::Duration::from_millis(delay));
            match std::fs::remove_dir_all(&folder) {
                Ok(()) => return,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
                Err(_) => {}
            }
        }
    });
}

pub(super) fn arguments(folder: &str) -> Option<String> {
    let (server, port) = folder.rsplit_once("-Gui-")?.1.split_once('-')?;
    let server = server.parse::<u16>().ok()?;
    let port = port.parse::<u16>().ok()?;
    Some(format!("--proxy-server=socks5://127.0.0.1:{port} --proxy-bypass-list=<-loopback>;127.0.0.1:{server}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn yuri_gui_routes_only_the_plugin_profile() {
        let src = Some("http://127.0.0.1:4444/index.html?surface=1&yuriSocks=5555");
        assert!(profile("WebView2", src, Some(4445)).is_none());
        assert!(arguments("WebView2").is_none());
        let folder = profile("WebView2", src, Some(4444)).unwrap();
        let args = arguments(&folder).unwrap();
        assert!(args.contains("socks5://127.0.0.1:5555"));
        assert!(args.contains("<-loopback>;127.0.0.1:4444"));
        retain(&folder);
        assert_eq!(profile("WebView2", src, Some(4444)).as_ref(), Some(&folder));
        retain(&folder);
        assert!(!release(&folder));
        assert!(release(&folder));
        assert_ne!(profile("WebView2", src, Some(4444)).as_ref(), Some(&folder));
    }
}
