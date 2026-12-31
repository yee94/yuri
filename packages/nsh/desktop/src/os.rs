use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};

pub const APP_ID: &str = "com.yee94.yuri.nsh";
pub const DEV_APP_ID: &str = "com.yee94.yuri.nsh.dev";

fn resolve_is_dev_mode(
    yuri_dev: Option<&str>,
    dev_server_env: Option<&str>,
    args: &[String],
) -> bool {
    if let Some(raw) = yuri_dev
        && matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes"
        )
    {
        return true;
    }
    if dev_server_env.is_some_and(|v| !v.trim().is_empty()) {
        return true;
    }
    args.iter()
        .any(|arg| arg == "--dev-server" || arg.starts_with("--dev-server="))
}

fn resolve_app_id(custom_app_id: Option<&str>, is_dev: bool) -> String {
    if let Some(custom) = custom_app_id
        && !custom.trim().is_empty()
    {
        return custom.trim().to_owned();
    }
    if is_dev {
        DEV_APP_ID.to_owned()
    } else {
        APP_ID.to_owned()
    }
}

pub fn is_dev_mode() -> bool {
    let yuri_dev = std::env::var("YURI_DEV").ok();
    let dev_server_env = std::env::var("YURI_NSH_DEV_SERVER").ok();
    let args: Vec<String> = std::env::args().skip(1).collect();
    resolve_is_dev_mode(yuri_dev.as_deref(), dev_server_env.as_deref(), &args)
}

pub fn active_app_id() -> String {
    let custom = std::env::var("YURI_NSH_APP_ID").ok();
    resolve_app_id(custom.as_deref(), is_dev_mode())
}

pub fn platform_name() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        "linux"
    }
}

pub fn app_data_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("YURI_NSH_DATA_DIR")
        && !custom.trim().is_empty()
    {
        return PathBuf::from(custom);
    }

    let app_id = active_app_id();

    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join(&app_id);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join(&app_id);
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            return PathBuf::from(xdg).join(&app_id);
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join(".local")
                .join("share")
                .join(&app_id);
        }
    }

    std::env::temp_dir().join(&app_id)
}

pub fn random_uuid() -> String {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 16];
    let _ = rng.fill(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15],
    )
}

pub fn write_atomic_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create_dir_failed: {e}"))?;
    }
    let tmp = path.with_extension(format!("tmp-{}", random_uuid()));
    std::fs::write(&tmp, bytes).map_err(|e| format!("write_failed: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }

    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("rename_failed: {e}")
    })
}

#[cfg(any(target_os = "macos", test))]
fn is_macos_package_bundle(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some(
            "app"
                | "bundle"
                | "framework"
                | "kext"
                | "plugin"
                | "pkg"
                | "mpkg"
                | "xcodeproj"
                | "xcworkspace"
                | "playground"
                | "rtfd"
                | "pages"
                | "numbers"
                | "key"
        )
    )
}

pub fn reveal_in_file_manager(target: &str) -> Result<(), String> {
    let path = Path::new(target);
    if !path.exists() {
        return Err("path_not_found".to_owned());
    }

    #[cfg(target_os = "macos")]
    {
        let status = if path.is_dir() && !is_macos_package_bundle(path) {
            Command::new("open").arg(path).status()
        } else {
            Command::new("open").arg("-R").arg(path).status()
        }
        .map_err(|e| format!("open_failed: {e}"))?;
        if status.success() {
            Ok(())
        } else {
            Err("open_failed".to_owned())
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = Command::new("explorer");
        cmd.creation_flags(CREATE_NO_WINDOW);
        if path.is_dir() {
            cmd.arg(path);
        } else {
            cmd.arg(format!("/select,{}", path.display()));
        }
        // Explorer routinely returns exit code 1 even when opening succeeds.
        cmd.spawn().map_err(|e| format!("explorer_failed: {e}"))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let dir = if path.is_dir() {
            path
        } else {
            path.parent().unwrap_or(path)
        };
        Command::new("xdg-open")
            .arg(dir)
            .status()
            .map_err(|e| format!("xdg_open_failed: {e}"))?;
        Ok(())
    }
}

pub fn open_notification_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        for uri in [
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
            "x-apple.systempreferences:com.apple.preference.notifications",
        ] {
            if Command::new("open")
                .arg(uri)
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
            {
                return Ok(());
            }
        }
        Err("notification_unavailable".to_owned())
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let status = Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:notifications"])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|_| "notification_unavailable".to_owned())?;
        if status.success() {
            Ok(())
        } else {
            Err("notification_unavailable".to_owned())
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Err("notification_unavailable".to_owned())
    }
}

pub(crate) fn open_external_url(url: &url::Url) -> bool {
    #[cfg(target_os = "windows")]
    {
        use nsh_platform_windows::windows::{
            Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
            core::{HSTRING, PCWSTR, w},
        };
        // SAFETY: the validated URL and verb remain valid UTF-16 strings for the call.
        let result = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                &HSTRING::from(url.as_str()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        result.0 as isize > 32
    }
    #[cfg(not(target_os = "windows"))]
    {
        let opener = if cfg!(target_os = "macos") { "/usr/bin/open" } else { "xdg-open" };
        Command::new(opener)
            .arg(url.as_str())
            .status()
            .is_ok_and(|status| status.success())
    }
}

pub fn open_in_external_app(
    directory: &str,
    app: Option<&str>,
    app_id: Option<&str>,
) -> Result<(), String> {
    let path = Path::new(directory);
    if !path.exists() {
        return Err("path_not_found".to_owned());
    }

    #[cfg(target_os = "macos")]
    {
        let normalized_id = app_id.unwrap_or("").trim().to_ascii_lowercase();
        let app_name = app.unwrap_or("").trim();
        let mut cmd = Command::new("open");
        if normalized_id == "finder" || app_name.eq_ignore_ascii_case("finder") {
            cmd.arg(path);
        } else if !app_name.is_empty() {
            cmd.arg("-a").arg(app_name).arg(path);
        } else {
            cmd.arg(path);
        }
        let status = cmd
            .status()
            .map_err(|e| format!("open_app_failed: {e}"))?;
        if status.success() {
            Ok(())
        } else {
            Err("open_app_failed".to_owned())
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let normalized_id = app_id.unwrap_or("").trim().to_ascii_lowercase();
        let target_app = if !normalized_id.is_empty() {
            normalized_id
        } else {
            app.unwrap_or("").trim().to_ascii_lowercase()
        };
        let mut cmd = match target_app.as_str() {
            "" | "finder" | "explorer" | "file explorer" => {
                let mut c = Command::new("explorer");
                c.arg(path);
                c
            }
            "vscode" | "code" | "visual studio code" => {
                let mut c = Command::new("cmd");
                c.args(["/C", "code"]).arg(path);
                c
            }
            "vscode-insiders" | "code-insiders" | "visual studio code - insiders" => {
                let mut c = Command::new("cmd");
                c.args(["/C", "code-insiders"]).arg(path);
                c
            }
            "cursor" => {
                let mut c = Command::new("cmd");
                c.args(["/C", "cursor"]).arg(path);
                c
            }
            "windsurf" => {
                let mut c = Command::new("cmd");
                c.args(["/C", "windsurf"]).arg(path);
                c
            }
            "zed" => {
                let mut c = Command::new("cmd");
                c.args(["/C", "zed"]).arg(path);
                c
            }
            "terminal" | "wt" => {
                let mut c = Command::new("wt");
                c.args(["-d"]).arg(path);
                c
            }
            other => {
                let mut c = Command::new(other);
                c.arg(path);
                c
            }
        };
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.spawn().map_err(|e| format!("open_app_failed: {e}"))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, app_id);
        Command::new("xdg-open")
            .arg(path)
            .status()
            .map_err(|e| format!("xdg_open_failed: {e}"))?;
        Ok(())
    }
}

const INSTALLED_APPS_CACHE_TTL_SECS: u64 = 24 * 60 * 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledAppInfo {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledAppsCache {
    updated_at: u64,
    apps: Vec<InstalledAppInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledAppsResponse {
    pub apps: Vec<InstalledAppInfo>,
    pub has_cache: bool,
    pub is_cache_stale: bool,
}

fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(target_os = "macos")]
fn resolve_macos_app_bundle(app_name: &str) -> Option<PathBuf> {
    if app_name.eq_ignore_ascii_case("Finder") {
        let p = PathBuf::from("/System/Library/CoreServices/Finder.app");
        if p.exists() {
            return Some(p);
        }
    }
    if app_name.eq_ignore_ascii_case("Terminal") {
        let p = PathBuf::from("/System/Applications/Utilities/Terminal.app");
        if p.exists() {
            return Some(p);
        }
    }
    let bundle_name = if app_name.ends_with(".app") {
        app_name.to_owned()
    } else {
        format!("{app_name}.app")
    };
    let mut dirs = vec![
        PathBuf::from("/Applications"),
        PathBuf::from("/System/Applications"),
        PathBuf::from("/System/Applications/Utilities"),
    ];
    if let Ok(home) = std::env::var("HOME") {
        dirs.push(PathBuf::from(home).join("Applications"));
    }
    for dir in dirs {
        let candidate = dir.join(&bundle_name);
        if candidate.exists() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn resolve_macos_app_icon_icns(bundle_path: &Path) -> Option<PathBuf> {
    let plist_path = bundle_path.join("Contents/Info.plist");
    let resources_dir = bundle_path.join("Contents/Resources");
    for key in ["CFBundleIconFile", "CFBundleIconName"] {
        if let Ok(output) = Command::new("/usr/libexec/PlistBuddy")
            .args(["-c", &format!("Print :{key}")])
            .arg(&plist_path)
            .output()
            && output.status.success()
        {
            let raw = String::from_utf8_lossy(&output.stdout).trim().to_owned();
            if !raw.is_empty() {
                let candidate = if raw.ends_with(".icns") {
                    resources_dir.join(&raw)
                } else {
                    resources_dir.join(format!("{raw}.icns"))
                };
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    let stem = bundle_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut icons: Vec<PathBuf> = std::fs::read_dir(&resources_dir)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|p| {
            p.extension()
                .and_then(|e| e.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("icns"))
        })
        .collect();
    if icons.is_empty() {
        return None;
    }
    icons.sort();
    if let Some(exact) = icons.iter().find(|p| {
        p.file_stem()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case(&stem))
    }) {
        return Some(exact.clone());
    }
    if let Some(non_doc) = icons.iter().find(|p| {
        p.file_name()
            .and_then(|s| s.to_str())
            .is_none_or(|s| !s.eq_ignore_ascii_case("document.icns"))
    }) {
        return Some(non_doc.clone());
    }
    icons.into_iter().next()
}

#[cfg(target_os = "macos")]
fn macos_icns_to_data_url(icns_path: &Path) -> Option<String> {
    let tmp_png = std::env::temp_dir().join(format!("yuri-app-icon-{}.png", random_uuid()));
    let status = Command::new("/usr/bin/sips")
        .args(["-s", "format", "png", "-Z", "32"])
        .arg(icns_path)
        .arg("--out")
        .arg(&tmp_png)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .ok()?;
    let bytes = if status.success() {
        std::fs::read(&tmp_png).ok()
    } else {
        None
    };
    let _ = std::fs::remove_file(&tmp_png);
    let data = bytes?;
    if data.is_empty() {
        return None;
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(data);
    Some(format!("data:image/png;base64,{encoded}"))
}

#[cfg(target_os = "macos")]
fn resolve_macos_default_terminal() -> Option<(String, String)> {
    let script = r#"
      ObjC.import('AppKit');
      const url = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.fileURLWithPath('/bin/zsh'));
      const bundle = $.NSBundle.bundleWithURL(url);
      JSON.stringify({
        appName: ObjC.unwrap(url.path),
        label: ObjC.unwrap(bundle.objectForInfoDictionaryKey('CFBundleDisplayName'))
          || ObjC.unwrap(bundle.objectForInfoDictionaryKey('CFBundleName'))
      });
    "#;
    let output = Command::new("/usr/bin/osascript")
        .args(["-l", "JavaScript", "-e", script])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let app_path = parsed.get("appName").and_then(|v| v.as_str())?.trim();
    if !app_path.starts_with('/') || !app_path.ends_with(".app") || !Path::new(app_path).exists() {
        return None;
    }
    let label = parsed
        .get("label")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            Path::new(app_path)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Terminal")
                .to_owned()
        });
    Some((app_path.to_owned(), label))
}

#[cfg(target_os = "macos")]
fn with_macos_default_terminal(mut apps: Vec<InstalledAppInfo>) -> Vec<InstalledAppInfo> {
    let Some((term_path, term_label)) = resolve_macos_default_terminal() else {
        return apps;
    };
    let prev = apps.iter().find(|a| a.name == "Terminal");
    let icon_data_url = prev
        .filter(|p| p.app_name.as_deref() == Some(term_path.as_str()))
        .and_then(|p| p.icon_data_url.clone())
        .or_else(|| {
            resolve_macos_app_icon_icns(Path::new(&term_path))
                .and_then(|icns| macos_icns_to_data_url(&icns))
        });
    let replacement = InstalledAppInfo {
        name: "Terminal".to_owned(),
        app_name: Some(term_path),
        label: Some(term_label),
        icon_data_url,
    };
    if let Some(slot) = apps.iter_mut().find(|a| a.name == "Terminal") {
        *slot = replacement;
    } else {
        apps.push(replacement);
    }
    apps
}

#[cfg(target_os = "macos")]
fn scan_installed_apps_native(app_names: &[String]) -> Vec<InstalledAppInfo> {
    let mut found = Vec::new();
    for name in app_names {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some(bundle_path) = resolve_macos_app_bundle(trimmed) else {
            continue;
        };
        let icon_data_url = resolve_macos_app_icon_icns(&bundle_path)
            .and_then(|icns| macos_icns_to_data_url(&icns));
        found.push(InstalledAppInfo {
            name: trimmed.to_owned(),
            app_name: None,
            label: None,
            icon_data_url,
        });
    }
    with_macos_default_terminal(found)
}

#[cfg(target_os = "windows")]
fn scan_installed_apps_native(app_names: &[String]) -> Vec<InstalledAppInfo> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let has_cmd = |bin: &str| -> bool {
        Command::new("where")
            .arg(bin)
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    };
    let mut found = Vec::new();
    for name in app_names {
        let trimmed = name.trim();
        let installed = match trimmed.to_ascii_lowercase().as_str() {
            "finder" | "file explorer" | "terminal" => true,
            "visual studio code" => has_cmd("code"),
            "visual studio code - insiders" => has_cmd("code-insiders"),
            "cursor" => has_cmd("cursor"),
            "windsurf" => has_cmd("windsurf"),
            "zed" => has_cmd("zed"),
            "sublime text" => has_cmd("subl"),
            _ => false,
        };
        if installed {
            found.push(InstalledAppInfo {
                name: trimmed.to_owned(),
                app_name: None,
                label: None,
                icon_data_url: None,
            });
        }
    }
    found
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn scan_installed_apps_native(_app_names: &[String]) -> Vec<InstalledAppInfo> {
    Vec::new()
}

pub fn get_installed_apps(app_names: &[String], force: bool) -> InstalledAppsResponse {
    let cache_path = app_data_dir().join("installed-apps-cache.json");
    let now = unix_now_secs();
    let cached = std::fs::read_to_string(&cache_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<InstalledAppsCache>(&raw).ok());

    if !force
        && let Some(cache) = cached.as_ref()
    {
        let stale = now.saturating_sub(cache.updated_at) > INSTALLED_APPS_CACHE_TTL_SECS;
        if !stale && !cache.apps.is_empty() {
            #[cfg(target_os = "macos")]
            let apps = with_macos_default_terminal(cache.apps.clone());
            #[cfg(not(target_os = "macos"))]
            let apps = cache.apps.clone();
            return InstalledAppsResponse {
                apps,
                has_cache: true,
                is_cache_stale: false,
            };
        }
    }

    let scanned = scan_installed_apps_native(app_names);
    let cache_payload = InstalledAppsCache {
        updated_at: now,
        apps: scanned.clone(),
    };
    if let Ok(bytes) = serde_json::to_vec(&cache_payload) {
        let _ = write_atomic_private(&cache_path, &bytes);
    }

    InstalledAppsResponse {
        apps: scanned,
        has_cache: true,
        is_cache_stale: false,
    }
}

pub fn pick_local_files(images_only: bool) -> Result<Vec<PathBuf>, String> {
    #[cfg(target_os = "macos")]
    {
        let script = if images_only {
            "set chosen to choose file of type {\"public.image\"} with multiple selections allowed\nset out to \"\"\nrepeat with f in chosen\nset out to out & POSIX path of f & linefeed\nend repeat\nreturn out"
        } else {
            "set chosen to choose file with multiple selections allowed\nset out to \"\"\nrepeat with f in chosen\nset out to out & POSIX path of f & linefeed\nend repeat\nreturn out"
        };
        let output = Command::new("osascript")
            .arg("-e")
            .arg(script)
            .output()
            .map_err(|e| format!("picker_failed: {e}"))?;
        if !output.status.success() {
            return Ok(Vec::new());
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        Ok(stdout
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(PathBuf::from)
            .collect())
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let filter = if images_only {
            "Images|*.png;*.jpg;*.jpeg;*.gif;*.webp;*.bmp"
        } else {
            "All Files|*.*"
        };
        let script = format!(
            "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Multiselect = $true; $d.Filter = '{filter}'; if ($d.ShowDialog() -eq 'OK') {{ $d.FileNames -join \"`n\" }}"
        );
        let output = Command::new("powershell")
            .args(["-STA", "-NoProfile", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("picker_failed: {e}"))?;
        if !output.status.success() {
            return Ok(Vec::new());
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        Ok(stdout
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(PathBuf::from)
            .collect())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = images_only;
        Ok(Vec::new())
    }
}

pub fn pick_local_directory() -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "macos")]
    {
        let output = Command::new("osascript")
            .arg("-e")
            .arg("POSIX path of (choose folder)")
            .output()
            .map_err(|e| format!("picker_failed: {e}"))?;
        if !output.status.success() {
            return Ok(None);
        }
        let chosen = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if chosen.is_empty() {
            return Ok(None);
        }
        let trimmed = if chosen == "/" {
            chosen
        } else {
            chosen.trim_end_matches('/').to_owned()
        };
        if trimmed.is_empty() {
            return Ok(Some(PathBuf::from("/")));
        }
        Ok(Some(PathBuf::from(trimmed)))
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let script = "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }";
        let output = Command::new("powershell")
            .args(["-STA", "-NoProfile", "-Command", script])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("picker_failed: {e}"))?;
        if !output.status.success() {
            return Ok(None);
        }
        let chosen = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if chosen.is_empty() {
            return Ok(None);
        }
        Ok(Some(PathBuf::from(chosen)))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(None)
    }
}

pub fn save_text_file(default_name: &str, content: &str) -> Result<Option<PathBuf>, String> {
    save_bytes_file(default_name, content.as_bytes())
}

pub fn save_bytes_file(default_name: &str, content: &[u8]) -> Result<Option<PathBuf>, String> {
    let never = std::sync::atomic::AtomicBool::new(false);
    save_bytes_file_cancellable(default_name, content, &never)
}

pub fn choose_save_file_path(
    default_name: &str,
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<Option<PathBuf>, String> {
    use std::sync::atomic::Ordering;
    if cancelled.load(Ordering::SeqCst) {
        return Ok(None);
    }
    let safe_name = default_name
        .trim()
        .trim_matches(|c| c == '/' || c == '\\')
        .replace(['/', '\\', '\0'], "-");
    let file_name = if safe_name.is_empty() {
        "file.bin".to_owned()
    } else {
        safe_name
    };

    #[cfg(target_os = "macos")]
    {
        let script = "on run argv\nset chosen to choose file name default name (item 1 of argv)\nreturn POSIX path of chosen\nend run";
        let output = Command::new("osascript")
            .arg("-e")
            .arg(script)
            .arg("--")
            .arg(&file_name)
            .output()
            .map_err(|e| format!("save_dialog_failed: {e}"))?;
        if cancelled.load(Ordering::SeqCst) || !output.status.success() {
            return Ok(None);
        }
        let chosen = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if chosen.is_empty() {
            return Ok(None);
        }
        Ok(Some(PathBuf::from(chosen)))
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let escaped_name = file_name.replace('\'', "''");
        let script = format!(
            "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.SaveFileDialog; $d.FileName = '{escaped_name}'; $d.Filter = 'All Files (*.*)|*.*'; if ($d.ShowDialog() -eq 'OK') {{ $d.FileName }}"
        );
        let output = Command::new("powershell")
            .args(["-STA", "-NoProfile", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("save_dialog_failed: {e}"))?;
        if cancelled.load(Ordering::SeqCst) || !output.status.success() {
            return Ok(None);
        }
        let chosen = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if chosen.is_empty() {
            return Ok(None);
        }
        Ok(Some(PathBuf::from(chosen)))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = file_name;
        Err("save_dialog_unsupported".to_owned())
    }
}

pub fn save_bytes_file_cancellable(
    default_name: &str,
    content: &[u8],
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<Option<PathBuf>, String> {
    let Some(path) = choose_save_file_path(default_name, cancelled)? else {
        return Ok(None);
    };
    std::fs::write(&path, content).map_err(|e| format!("save_write_failed: {e}"))?;
    Ok(Some(path))
}

pub fn guess_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("bmp") => "image/bmp",
        Some("heic") => "image/heic",
        Some("heif") => "image/heif",
        Some("tif" | "tiff") => "image/tiff",
        Some("svg") => "image/svg+xml",
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("m4a") => "audio/mp4",
        Some("pdf") => "application/pdf",
        Some("json") => "application/json",
        Some("md" | "markdown") => "text/markdown",
        Some("ts" | "tsx" | "js" | "jsx" | "rs" | "py" | "swift" | "go" | "txt" | "css" | "html") => {
            "text/plain"
        }
        _ => "application/octet-stream",
    }
}

#[cfg(any(target_os = "windows", test))]
fn windows_tz_id_to_iana(windows_id: &str) -> Option<&'static str> {
    let trimmed = windows_id.trim().trim_end_matches("_dstoff");
    // Canonical CLDR Windows-to-IANA territory="001" mappings.
    match trimmed {
        "Dateline Standard Time" => Some("Etc/GMT+12"),
        "UTC-11" => Some("Etc/GMT+11"),
        "Aleutian Standard Time" => Some("America/Adak"),
        "Hawaiian Standard Time" => Some("Pacific/Honolulu"),
        "Marquesas Standard Time" => Some("Pacific/Marquesas"),
        "Alaskan Standard Time" => Some("America/Anchorage"),
        "UTC-09" => Some("Etc/GMT+9"),
        "Pacific Standard Time (Mexico)" => Some("America/Tijuana"),
        "UTC-08" => Some("Etc/GMT+8"),
        "Pacific Standard Time" => Some("America/Los_Angeles"),
        "US Mountain Standard Time" => Some("America/Phoenix"),
        "Mountain Standard Time (Mexico)" => Some("America/Mazatlan"),
        "Mountain Standard Time" => Some("America/Denver"),
        "Yukon Standard Time" => Some("America/Whitehorse"),
        "Central America Standard Time" => Some("America/Guatemala"),
        "Central Standard Time" => Some("America/Chicago"),
        "Easter Island Standard Time" => Some("Pacific/Easter"),
        "Central Standard Time (Mexico)" => Some("America/Mexico_City"),
        "Canada Central Standard Time" => Some("America/Regina"),
        "SA Pacific Standard Time" => Some("America/Bogota"),
        "Eastern Standard Time (Mexico)" => Some("America/Cancun"),
        "Eastern Standard Time" => Some("America/New_York"),
        "Haiti Standard Time" => Some("America/Port-au-Prince"),
        "Cuba Standard Time" => Some("America/Havana"),
        "US Eastern Standard Time" => Some("America/Indianapolis"),
        "Turks And Caicos Standard Time" => Some("America/Grand_Turk"),
        "Paraguay Standard Time" => Some("America/Asuncion"),
        "Atlantic Standard Time" => Some("America/Halifax"),
        "Venezuela Standard Time" => Some("America/Caracas"),
        "Central Brazilian Standard Time" => Some("America/Cuiaba"),
        "SA Western Standard Time" => Some("America/La_Paz"),
        "Pacific SA Standard Time" => Some("America/Santiago"),
        "Newfoundland Standard Time" => Some("America/St_Johns"),
        "Tocantins Standard Time" => Some("America/Araguaina"),
        "E. South America Standard Time" => Some("America/Sao_Paulo"),
        "SA Eastern Standard Time" => Some("America/Cayenne"),
        "Argentina Standard Time" => Some("America/Buenos_Aires"),
        "Greenland Standard Time" => Some("America/Godthab"),
        "Montevideo Standard Time" => Some("America/Montevideo"),
        "Magallanes Standard Time" => Some("America/Punta_Arenas"),
        "Saint Pierre Standard Time" => Some("America/Miquelon"),
        "Bahia Standard Time" => Some("America/Bahia"),
        "UTC-02" => Some("Etc/GMT+2"),
        "Azores Standard Time" => Some("Atlantic/Azores"),
        "Cape Verde Standard Time" => Some("Atlantic/Cape_Verde"),
        "UTC" => Some("Etc/UTC"),
        "GMT Standard Time" => Some("Europe/London"),
        "Greenwich Standard Time" => Some("Atlantic/Reykjavik"),
        "Sao Tome Standard Time" => Some("Africa/Sao_Tome"),
        "Morocco Standard Time" => Some("Africa/Casablanca"),
        "W. Europe Standard Time" => Some("Europe/Berlin"),
        "Central Europe Standard Time" => Some("Europe/Budapest"),
        "Romance Standard Time" => Some("Europe/Paris"),
        "Central European Standard Time" => Some("Europe/Warsaw"),
        "W. Central Africa Standard Time" => Some("Africa/Lagos"),
        "Jordan Standard Time" => Some("Asia/Amman"),
        "GTB Standard Time" => Some("Europe/Bucharest"),
        "Middle East Standard Time" => Some("Asia/Beirut"),
        "Egypt Standard Time" => Some("Africa/Cairo"),
        "E. Europe Standard Time" => Some("Europe/Chisinau"),
        "Syria Standard Time" => Some("Asia/Damascus"),
        "West Bank Standard Time" => Some("Asia/Hebron"),
        "South Africa Standard Time" => Some("Africa/Johannesburg"),
        "FLE Standard Time" => Some("Europe/Kiev"),
        "Israel Standard Time" => Some("Asia/Jerusalem"),
        "South Sudan Standard Time" => Some("Africa/Juba"),
        "Kaliningrad Standard Time" => Some("Europe/Kaliningrad"),
        "Sudan Standard Time" => Some("Africa/Khartoum"),
        "Libya Standard Time" => Some("Africa/Tripoli"),
        "Namibia Standard Time" => Some("Africa/Windhoek"),
        "Arabic Standard Time" => Some("Asia/Baghdad"),
        "Turkey Standard Time" => Some("Europe/Istanbul"),
        "Arab Standard Time" => Some("Asia/Riyadh"),
        "Belarus Standard Time" => Some("Europe/Minsk"),
        "Russian Standard Time" => Some("Europe/Moscow"),
        "E. Africa Standard Time" => Some("Africa/Nairobi"),
        "Volgograd Standard Time" => Some("Europe/Volgograd"),
        "Iran Standard Time" => Some("Asia/Tehran"),
        "Arabian Standard Time" => Some("Asia/Dubai"),
        "Astrakhan Standard Time" => Some("Europe/Astrakhan"),
        "Azerbaijan Standard Time" => Some("Asia/Baku"),
        "Russia Time Zone 3" => Some("Europe/Samara"),
        "Mauritius Standard Time" => Some("Indian/Mauritius"),
        "Saratov Standard Time" => Some("Europe/Saratov"),
        "Georgian Standard Time" => Some("Asia/Tbilisi"),
        "Caucasus Standard Time" => Some("Asia/Yerevan"),
        "Afghanistan Standard Time" => Some("Asia/Kabul"),
        "West Asia Standard Time" => Some("Asia/Tashkent"),
        "Ekaterinburg Standard Time" => Some("Asia/Yekaterinburg"),
        "Pakistan Standard Time" => Some("Asia/Karachi"),
        "Qyzylorda Standard Time" => Some("Asia/Qyzylorda"),
        "India Standard Time" => Some("Asia/Calcutta"),
        "Sri Lanka Standard Time" => Some("Asia/Colombo"),
        "Nepal Standard Time" => Some("Asia/Katmandu"),
        "Central Asia Standard Time" => Some("Asia/Almaty"),
        "Bangladesh Standard Time" => Some("Asia/Dhaka"),
        "Omsk Standard Time" => Some("Asia/Omsk"),
        "Myanmar Standard Time" => Some("Asia/Rangoon"),
        "SE Asia Standard Time" => Some("Asia/Bangkok"),
        "Altai Standard Time" => Some("Asia/Barnaul"),
        "W. Mongolia Standard Time" => Some("Asia/Hovd"),
        "North Asia Standard Time" => Some("Asia/Krasnoyarsk"),
        "N. Central Asia Standard Time" => Some("Asia/Novosibirsk"),
        "Tomsk Standard Time" => Some("Asia/Tomsk"),
        "China Standard Time" => Some("Asia/Shanghai"),
        "North Asia East Standard Time" => Some("Asia/Irkutsk"),
        "Singapore Standard Time" => Some("Asia/Singapore"),
        "W. Australia Standard Time" => Some("Australia/Perth"),
        "Taipei Standard Time" => Some("Asia/Taipei"),
        "Ulaanbaatar Standard Time" => Some("Asia/Ulaanbaatar"),
        "Aus Central W. Standard Time" => Some("Australia/Eucla"),
        "Transbaikal Standard Time" => Some("Asia/Chita"),
        "Tokyo Standard Time" => Some("Asia/Tokyo"),
        "North Korea Standard Time" => Some("Asia/Pyongyang"),
        "Korea Standard Time" => Some("Asia/Seoul"),
        "Yakutsk Standard Time" => Some("Asia/Yakutsk"),
        "Cen. Australia Standard Time" => Some("Australia/Adelaide"),
        "AUS Central Standard Time" => Some("Australia/Darwin"),
        "E. Australia Standard Time" => Some("Australia/Brisbane"),
        "AUS Eastern Standard Time" => Some("Australia/Sydney"),
        "West Pacific Standard Time" => Some("Pacific/Port_Moresby"),
        "Tasmania Standard Time" => Some("Australia/Hobart"),
        "Vladivostok Standard Time" => Some("Asia/Vladivostok"),
        "Lord Howe Standard Time" => Some("Australia/Lord_Howe"),
        "Bougainville Standard Time" => Some("Pacific/Bougainville"),
        "Russia Time Zone 10" => Some("Asia/Srednekolymsk"),
        "Magadan Standard Time" => Some("Asia/Magadan"),
        "Norfolk Standard Time" => Some("Pacific/Norfolk"),
        "Sakhalin Standard Time" => Some("Asia/Sakhalin"),
        "Central Pacific Standard Time" => Some("Pacific/Guadalcanal"),
        "Russia Time Zone 11" => Some("Asia/Kamchatka"),
        "New Zealand Standard Time" => Some("Pacific/Auckland"),
        "UTC+12" => Some("Etc/GMT-12"),
        "Fiji Standard Time" => Some("Pacific/Fiji"),
        "Chatham Islands Standard Time" => Some("Pacific/Chatham"),
        "UTC+13" => Some("Etc/GMT-13"),
        "Tonga Standard Time" => Some("Pacific/Tongatapu"),
        "Samoa Standard Time" => Some("Pacific/Apia"),
        "Line Islands Standard Time" => Some("Pacific/Kiritimati"),
        _ => None,
    }
}

#[cfg(any(target_os = "windows", test))]
fn offset_seconds_to_etc_iana(offset_secs: i32) -> Option<String> {
    if offset_secs == 0 {
        return Some("Etc/UTC".to_owned());
    }
    if offset_secs % 3600 != 0 {
        return None;
    }
    let hours = offset_secs / 3600;
    if (-12..=14).contains(&hours) {
        // POSIX/IANA Etc/GMT signs are inverted relative to UTC offsets (UTC+8 => Etc/GMT-8).
        if hours > 0 {
            Some(format!("Etc/GMT-{hours}"))
        } else {
            Some(format!("Etc/GMT+{}", -hours))
        }
    } else {
        None
    }
}

pub fn local_timezone_name() -> String {
    if let Ok(tz) = std::env::var("TZ")
        && !tz.trim().is_empty()
    {
        return tz;
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(target) = std::fs::read_link("/etc/localtime") {
            let text = target.to_string_lossy();
            if let Some(pos) = text.find("zoneinfo/") {
                return text[pos + "zoneinfo/".len()..].to_owned();
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if let Ok(output) = Command::new("tzutil")
            .arg("/g")
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            && output.status.success()
        {
            let win_id = String::from_utf8_lossy(&output.stdout).trim().to_owned();
            if let Some(iana) = windows_tz_id_to_iana(&win_id) {
                return iana.to_owned();
            }
        }
        let offset = chrono::Local::now().offset().local_minus_utc();
        if let Some(etc) = offset_seconds_to_etc_iana(offset) {
            return etc;
        }
    }

    "UTC".to_owned()
}

#[cfg(test)]
mod tests {
    use super::{
        APP_ID, DEV_APP_ID, is_macos_package_bundle, offset_seconds_to_etc_iana, resolve_app_id,
        resolve_is_dev_mode, windows_tz_id_to_iana,
    };
    use std::path::Path;

    #[test]
    fn resolves_dev_mode_and_distinct_app_id() {
        assert!(!resolve_is_dev_mode(None, None, &[]));
        assert!(resolve_is_dev_mode(Some("1"), None, &[]));
        assert!(resolve_is_dev_mode(Some("true"), None, &[]));
        assert!(resolve_is_dev_mode(None, Some("ws://127.0.0.1:8791/ws"), &[]));
        assert!(resolve_is_dev_mode(
            None,
            None,
            &["--dev-server".to_owned(), "ws://127.0.0.1:8791/ws".to_owned()]
        ));
        assert!(resolve_is_dev_mode(
            None,
            None,
            &["--dev-server=ws://127.0.0.1:8791/ws".to_owned()]
        ));

        assert_eq!(resolve_app_id(None, false), APP_ID);
        assert_eq!(resolve_app_id(None, true), DEV_APP_ID);
        assert_eq!(resolve_app_id(Some("com.example.custom"), true), "com.example.custom");
    }

    #[test]
    fn maps_common_windows_timezone_ids_to_iana() {
        assert_eq!(windows_tz_id_to_iana("China Standard Time"), Some("Asia/Shanghai"));
        assert_eq!(windows_tz_id_to_iana("Pacific Standard Time"), Some("America/Los_Angeles"));
        assert_eq!(windows_tz_id_to_iana("Eastern Standard Time_dstoff"), Some("America/New_York"));
        assert_eq!(windows_tz_id_to_iana("Tokyo Standard Time"), Some("Asia/Tokyo"));
        assert_eq!(windows_tz_id_to_iana("GMT Standard Time"), Some("Europe/London"));
        assert_eq!(windows_tz_id_to_iana("India Standard Time"), Some("Asia/Calcutta"));
        assert_eq!(windows_tz_id_to_iana("Unknown Custom Zone"), None);
    }

    #[test]
    fn converts_whole_hour_offsets_to_etc_gmt_iana() {
        assert_eq!(offset_seconds_to_etc_iana(0).as_deref(), Some("Etc/UTC"));
        assert_eq!(offset_seconds_to_etc_iana(8 * 3600).as_deref(), Some("Etc/GMT-8"));
        assert_eq!(offset_seconds_to_etc_iana(-5 * 3600).as_deref(), Some("Etc/GMT+5"));
        assert_eq!(offset_seconds_to_etc_iana(5 * 3600 + 1800), None);
    }

    #[test]
    fn detects_macos_package_bundles_for_reveal() {
        assert!(is_macos_package_bundle(Path::new("/Applications/YuriNative.app")));
        assert!(is_macos_package_bundle(Path::new("/tmp/Build/YuriNative.APP")));
        assert!(is_macos_package_bundle(Path::new("/tmp/Installer.pkg")));
        assert!(is_macos_package_bundle(Path::new("/tmp/Demo.xcodeproj")));
        assert!(!is_macos_package_bundle(Path::new("/Users/dev/project")));
        assert!(!is_macos_package_bundle(Path::new("/Users/dev/Yuri.dmg")));
    }
}
