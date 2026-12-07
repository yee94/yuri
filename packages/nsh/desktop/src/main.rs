#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

mod bridge;
mod gui_plugin_server;
mod local_server;
mod modifiers;
mod os;
mod relay;
mod store;
mod stream;
mod voice;

use std::path::PathBuf;
use std::process::ExitCode;

use nsh_engine::{HostChannel, JsonValue};

#[cfg(target_os = "macos")]
use nsh_platform_macos as platform;
#[cfg(target_os = "windows")]
use nsh_platform_windows as platform;

fn parse_arg(flag: &str) -> Option<String> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == flag {
            return args.next();
        }
        if let Some(rest) = arg.strip_prefix(&format!("{flag}=")) {
            return Some(rest.to_owned());
        }
    }
    None
}

fn resolve_bundle_dir() -> PathBuf {
    if let Some(dir) = parse_arg("--bundle") {
        return PathBuf::from(dir);
    }
    if let Ok(env_dir) = std::env::var("YURI_NSH_BUNDLE_DIR")
        && !env_dir.trim().is_empty()
    {
        return PathBuf::from(env_dir);
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(exe) = std::env::current_exe().and_then(|p| p.canonicalize())
            && let Some(contents) = exe.parent().and_then(|p| p.parent())
        {
            let res = contents.join("Resources").join("nsh");
            if res.join("bundle.nshc").is_file() {
                return res;
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(exe) = std::env::current_exe()
            && let Some(parent) = exe.parent()
        {
            let res = parent.join("nsh");
            if res.join("bundle.nshc").is_file() {
                return res;
            }
        }
    }

    PathBuf::from(".nsh/bundle")
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn main() -> ExitCode {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn")).init();

    let _ = rustls::crypto::ring::default_provider().install_default();

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_name("yuri-desktop-io")
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("Failed to start async runtime: {err}");
            return ExitCode::FAILURE;
        }
    };

    platform::set_ui_sets(vec![nsh_base::registry()]);

    let host = HostChannel::new();
    let mut params = serde_json::Map::new();
    params.insert("desktop".into(), JsonValue::Bool(true));
    params.insert("draftStorage".into(), JsonValue::Bool(true));
    params.insert(
        "platform".into(),
        JsonValue::String(os::platform_name().to_owned()),
    );
    host.set_params(params);

    let local_server = local_server::LocalServerManager::new();
    {
        let mgr = std::sync::Arc::clone(&local_server);
        rt.spawn(async move {
            mgr.start_in_background();
        });
    }

    bridge::register(&host, rt.handle().clone(), std::sync::Arc::clone(&local_server));
    modifiers::install(&host);

    let dev_server = parse_arg("--dev-server").or_else(|| {
        std::env::var("YURI_NSH_DEV_SERVER")
            .ok()
            .filter(|v| !v.trim().is_empty())
    });

    let mut options = platform::AppOptions {
        app_id: os::APP_ID.to_owned(),
        title: "Yuri".to_owned(),
        size: (1280, 800),
        limits: platform::Limits::standalone(),
        notifications: true,
        host,
        ..Default::default()
    };

    #[cfg(feature = "dev")]
    if let Some(ws_url) = dev_server {
        let code = platform::run_app(platform::AppSource::DevServer(ws_url), options);
        local_server.shutdown();
        return code;
    }
    #[cfg(not(feature = "dev"))]
    let _ = dev_server;

    let bundle_dir = resolve_bundle_dir();
    let bundle_path = bundle_dir.join("bundle.nshc");
    // SAFETY: bundle.nshc is produced by our own NSH build pipeline or app bundle.
    let bundle = match unsafe { platform::Bundle::read_trusted(&bundle_path) } {
        Ok(b) => b,
        Err(err) => {
            eprintln!(
                "Cannot read NSH desktop bundle at {}: {err}",
                bundle_path.display()
            );
            local_server.shutdown();
            return ExitCode::FAILURE;
        }
    };
    options.asset_base = Some(platform::AssetBase::Directory(bundle_dir.join("assets")));

    let code = platform::run_app(platform::AppSource::Bundle(bundle), options);
    local_server.shutdown();
    code
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn main() -> ExitCode {
    eprintln!("yuri-nsh-desktop targets macOS (AppKit) and Windows (Win32)");
    ExitCode::FAILURE
}
