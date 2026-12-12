//! Desktop HTTPS downloads. macOS updates already use the system URL session.
use std::env;

pub fn download_proxy() -> Option<(String, String)> {
    if [
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ]
    .iter()
    .any(|key| env::var_os(key).is_some())
    {
        return None;
    }
    let (server, exceptions) = settings()?;
    let bypass = bypass_list(
        &exceptions,
        &env::var("NO_PROXY").unwrap_or_default(),
        &env::var("no_proxy").unwrap_or_default(),
    );
    Some((endpoint(&server)?, bypass))
}

fn endpoint(server: &str) -> Option<String> {
    let server = server.trim();
    let raw = if server.contains("://") {
        server.to_owned()
    } else {
        format!("http://{server}")
    };
    let url = url::Url::parse(&raw).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

fn bypass_list(system: &str, upper: &str, lower: &str) -> String {
    let mut hosts = vec!["localhost", "127.0.0.1", "::1", "[::1]"];
    for host in [system, upper, lower]
        .into_iter()
        .flat_map(|s| s.split([';', ',']))
        .map(str::trim)
    {
        if !host.is_empty() && !host.starts_with('<') && !hosts.contains(&host) {
            hosts.push(host);
        }
    }
    hosts.join(",")
}

#[cfg(target_os = "macos")]
fn settings() -> Option<(String, String)> {
    let output = std::process::Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    mac_settings(&String::from_utf8(output.stdout).ok()?)
}

#[cfg(any(target_os = "macos", test))]
fn mac_settings(text: &str) -> Option<(String, String)> {
    let field = |key: &str| {
        text.lines()
            .filter_map(|line| line.trim().split_once(" : "))
            .find_map(|(name, value)| (name == key).then_some(value.trim()))
    };
    if field("HTTPSEnable") != Some("1") {
        return None;
    }
    let host = field("HTTPSProxy")?;
    let port = field("HTTPSPort")?.parse::<std::num::NonZeroU16>().ok()?;
    let server = match host.parse::<std::net::Ipv6Addr>() {
        Ok(ip) => format!("[{ip}]:{port}"),
        Err(_) => format!("{host}:{port}"),
    };
    let exceptions = text
        .lines()
        .skip_while(|line| !line.trim().starts_with("ExceptionsList :"))
        .skip(1)
        .take_while(|line| line.trim() != "}")
        .filter_map(|line| line.split_once(" : ").map(|(_, value)| value.trim()))
        .collect::<Vec<_>>()
        .join(",");
    Some((server, exceptions))
}

#[cfg(any(windows, test))]
fn windows_server(list: &str) -> Option<&str> {
    let entries = list
        .split([';', ' '])
        .map(str::trim)
        .filter(|s| !s.is_empty());
    entries
        .clone()
        .filter_map(|s| s.split_once('='))
        .find_map(|(scheme, host)| scheme.eq_ignore_ascii_case("https").then_some(host))
        .or_else(|| entries.into_iter().find(|s| !s.contains('=')))
}

#[cfg(windows)]
fn settings() -> Option<(String, String)> {
    use std::ptr::null_mut;
    #[repr(C)]
    struct Config {
        auto_detect: i32,
        script: *mut u16,
        proxy: *mut u16,
        bypass: *mut u16,
    }
    #[link(name = "winhttp")]
    unsafe extern "system" {
        fn WinHttpGetIEProxyConfigForCurrentUser(config: *mut Config) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalFree(ptr: *mut u16) -> *mut u16;
    }
    let mut config = Config {
        auto_detect: 0,
        script: null_mut(),
        proxy: null_mut(),
        bypass: null_mut(),
    };
    // WinHTTP returns independently allocated, null-terminated UTF-16 strings.
    unsafe {
        if WinHttpGetIEProxyConfigForCurrentUser(&mut config) == 0 {
            return None;
        }
        let take = |ptr: *mut u16| {
            if ptr.is_null() {
                return String::new();
            }
            let mut len = 0;
            while *ptr.add(len) != 0 {
                len += 1;
            }
            let value = String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len));
            GlobalFree(ptr);
            value
        };
        let _ = take(config.script);
        let list = take(config.proxy);
        let bypass = take(config.bypass);
        Some((windows_server(&list)?.to_owned(), bypass))
    }
}

#[cfg(windows)]
pub fn init_engine_network() {
    let Some((proxy, bypass)) = download_proxy() else {
        return;
    };
    // NSH snapshots ureq configuration into its shared pool on first use. Scope
    // the environment to pool creation so gateway, terminals and tools don't inherit it.
    let previous = env::var_os("NO_PROXY");
    // SAFETY: Windows only, before worker threads or child processes start.
    unsafe {
        env::set_var("HTTPS_PROXY", proxy);
        env::set_var("NO_PROXY", bypass);
        let _ = nsh_engine::net::network();
        env::remove_var("HTTPS_PROXY");
        if let Some(value) = previous {
            env::set_var("NO_PROXY", value);
        } else {
            env::remove_var("NO_PROXY");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mac_https_and_exceptions() {
        let text = "ExceptionsList : <array> {\n  0 : *.local\n  1 : example.org\n}\nHTTPSEnable : 1\nHTTPSProxy : ::1\nHTTPSPort : 7890";
        let (server, exceptions) = mac_settings(text).unwrap();
        assert_eq!(endpoint(&server).unwrap(), "http://[::1]:7890");
        assert_eq!(exceptions, "*.local,example.org");
        assert!(mac_settings(&text.replace("Enable : 1", "Enable : 0")).is_none());
    }

    #[test]
    fn windows_https_selection_and_bypass() {
        assert_eq!(windows_server("http=a:80;https=b:81"), Some("b:81"));
        assert_eq!(windows_server("localhost:7890"), Some("localhost:7890"));
        assert_eq!(windows_server("http=a:80;socks=b:81"), None);
        assert_eq!(
            bypass_list("<local>;*.local;localhost", "example.org", "foo.test"),
            "localhost,127.0.0.1,::1,[::1],*.local,example.org,foo.test"
        );
        assert!(endpoint("user@localhost:7890").is_none());
        assert!(endpoint("localhost:99999").is_none());
    }
}
