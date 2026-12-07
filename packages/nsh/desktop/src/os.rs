use std::path::{Path, PathBuf};
use std::process::Command;

use ring::rand::{SecureRandom, SystemRandom};

pub const APP_ID: &str = "com.yee94.yuri.nsh";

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

    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join(APP_ID);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join(APP_ID);
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            return PathBuf::from(xdg).join(APP_ID);
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join(".local")
                .join("share")
                .join(APP_ID);
        }
    }

    std::env::temp_dir().join(APP_ID)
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

pub fn reveal_in_file_manager(target: &str) -> Result<(), String> {
    let path = Path::new(target);
    if !path.exists() {
        return Err("path_not_found".to_owned());
    }

    #[cfg(target_os = "macos")]
    {
        let status = if path.is_dir() {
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

pub fn open_in_external_app(directory: &str, app: Option<&str>) -> Result<(), String> {
    let path = Path::new(directory);
    if !path.exists() {
        return Err("path_not_found".to_owned());
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        if let Some(app_name) = app.filter(|s| !s.trim().is_empty()) {
            cmd.arg("-a").arg(app_name);
        }
        let status = cmd
            .arg(path)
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
        let target_app = app.unwrap_or("").trim();
        let mut cmd = match target_app.to_lowercase().as_str() {
            "" | "explorer" => {
                let mut c = Command::new("explorer");
                c.arg(path);
                c
            }
            "vscode" | "code" => {
                let mut c = Command::new("cmd");
                c.args(["/C", "code"]).arg(path);
                c
            }
            "cursor" => {
                let mut c = Command::new("cmd");
                c.args(["/C", "cursor"]).arg(path);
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
        let _ = app;
        Command::new("xdg-open")
            .arg(path)
            .status()
            .map_err(|e| format!("xdg_open_failed: {e}"))?;
        Ok(())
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
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("json") => "application/json",
        Some("md" | "markdown") => "text/markdown",
        Some("ts" | "tsx" | "js" | "jsx" | "rs" | "py" | "swift" | "go" | "txt" | "css" | "html") => {
            "text/plain"
        }
        _ => "application/octet-stream",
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

    "UTC".to_owned()
}
