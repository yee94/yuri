#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

mod app_icon;
mod asr_direct;
mod bridge;
mod browser_proxy;
mod composer_inline_chip_icons;
mod composer_inline_chips;
#[cfg(feature = "dev")]
mod dev_proxy;
#[cfg(all(test, not(windows)))]
#[path = "../windows-input/gui_network.rs"]
mod windows_gui_network;
mod github_star;
mod gui_plugin_server;
mod local_server;
mod modifiers;
mod os;
mod ota;
mod popup_panel_frame;
mod relay;
mod remote_desktop;
mod remote_desktop_client;
mod remote_desktop_surface;
mod resources;
mod ssh;
mod store;
mod stream;
mod swarm_attachment;
mod system_proxy;
mod system_resume;
mod text_field_alignment;
mod tts_media;
mod view_export;
mod voice;
mod volcengine_voice;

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
    let app_id = os::active_app_id();
    #[cfg(windows)]
    if platform::yuri_forward_launch(&app_id) {
        return ExitCode::SUCCESS;
    }
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn")).init();

    let _ = rustls::crypto::ring::default_provider().install_default();

    #[cfg(windows)]
    system_proxy::init_engine_network();

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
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

    let is_dev = os::is_dev_mode();
    let dev_server = parse_arg("--dev-server").or_else(|| {
        std::env::var("YURI_NSH_DEV_SERVER")
            .ok()
            .filter(|v| !v.trim().is_empty())
    });

    let bundle_dir = resolve_bundle_dir();
    let mut client_metadata = if is_dev || dev_server.is_some() {
        ota::DesktopClientMetadata::default()
    } else {
        ota::read_shipped_updater_metadata(&bundle_dir)
    };
    let installed_version = client_metadata.version.clone();
    let mut update_trial_dir = None;

    let host = HostChannel::new();
    let mut params = serde_json::Map::new();
    params.insert("desktop".into(), JsonValue::Bool(true));
    #[cfg(windows)]
    params.insert("guiSocks".into(), JsonValue::Bool(true));
    params.insert("remoteGui".into(), JsonValue::Bool(true));
    #[cfg(target_os = "windows")]
    params.insert(
        "inWindowOverlays".into(),
        JsonValue::Bool(platform::YURI_IN_WINDOW_OVERLAYS),
    );
    params.insert("devMode".into(), JsonValue::Bool(is_dev));
    params.insert(
        "scaledOverlayAnchors".into(),
        JsonValue::Bool(cfg!(yuri_scaled_overlay_anchors)),
    );
    params.insert("draftStorage".into(), JsonValue::Bool(true));
    params.insert("openCodeInstaller".into(), JsonValue::Bool(true));
    params.insert(
        "platform".into(),
        JsonValue::String(os::platform_name().to_owned()),
    );
    if !client_metadata.channels.is_empty() {
        params.insert(
            "updaterChannels".into(),
            JsonValue::Object(client_metadata.channels.clone()),
        );
    }
    host.set_params(params);

    let local_server = local_server::LocalServerManager::new();
    let remote_desktop_host = remote_desktop::RemoteDesktopHost::new(rt.handle().clone());
    {
        let srv = std::sync::Arc::clone(&local_server);
        remote_desktop_host.set_state_listener(std::sync::Arc::new(move |supported, enabled| {
            srv.notify_remote_desktop_state(supported, enabled);
        }));
    }
    {
        let rd = std::sync::Arc::clone(&remote_desktop_host);
        local_server.set_open_remote_desktop_handler(std::sync::Arc::new(move || {
            rd.issue_session_ticket()
        }));
    }

    let packaged_launch = if dev_server.is_some() {
        None
    } else {
        let bundle_path = bundle_dir.join("bundle.nshc");
        // Load trusted bytecode WITHOUT pinning the 20+ MB `bundle.js.map` in RAM:
        // `Bundle::read_trusted` eagerly reads `bundle.js.map` into an Arc<str> that lives forever.
        let mut bundle = match load_trusted_desktop_bundle(&bundle_path) {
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
        if is_dev {
            bundle.app_id = Some(app_id.clone());
            Some((bundle, bundle_dir.join("assets"), false))
        } else {
            let support_dir = nsh_engine::support_dir();
            let launch = nsh_engine::updates::launch(
                bundle,
                &bundle_dir,
                support_dir.as_deref(),
                &platform::host_profile(),
            );
            if launch.bundle.trial.is_some() {
                update_trial_dir = support_dir
                    .as_ref()
                    .zip(launch.bundle.app_id.as_deref())
                    .map(|(dir, id)| nsh_engine::updates::updates_dir(dir, id));
            }
            let running_ota = if let Some(pkg) = launch.package {
                client_metadata = client_metadata.with_running_package(pkg.version, pkg.build);
                true
            } else {
                false
            };
            Some((launch.bundle, launch.assets, running_ota))
        }
    };

    if client_metadata.updates_supported {
        local_server.register_desktop_updater(
            &host,
            serde_json::json!({
                "shellVersion": installed_version,
                "runningVersion": client_metadata.version,
                "runningBuild": client_metadata.build,
                "trialPath": update_trial_dir.as_ref().map(|dir| dir.join(nsh_engine::updates::TRYING)),
                "currentPath": update_trial_dir.as_ref().map(|dir| dir.join(nsh_engine::updates::CURRENT)),
            }),
        );
    }

    bridge::register(
        &host,
        rt.handle().clone(),
        std::sync::Arc::clone(&local_server),
        std::sync::Arc::clone(&remote_desktop_host),
        client_metadata,
    );
    {
        let mgr = std::sync::Arc::clone(&local_server);
        rt.spawn(async move {
            mgr.start_in_background();
        });
    }
    modifiers::install(&host);
    app_icon::install();
    text_field_alignment::install();
    popup_panel_frame::install();
    #[cfg(yuri_terminal_cell_press)]
    {
        let cell_press_host = host.clone();
        nsh_base::set_terminal_cell_press_handler(std::sync::Arc::new(move |ev| {
            let _ = cell_press_host.send(
                "desktop.terminal.cellPress",
                serde_json::json!({
                    "termId": ev.term_id,
                    "row": ev.row,
                    "col": ev.col,
                    "lineText": ev.line_text,
                    "cellWidth": ev.cell_width,
                    "lineHeight": ev.line_height,
                    "positionX": ev.position_x,
                    "positionY": ev.position_y,
                    "pageX": ev.page_x,
                    "pageY": ev.page_y,
                    "clicks": ev.clicks,
                    "platformMod": ev.platform_mod,
                    "controlMod": ev.control_mod,
                    "altMod": ev.alt_mod,
                    "shiftMod": ev.shift_mod,
                    "alternateScreen": ev.alternate_screen,
                    "osc7Cwd": ev.osc7_cwd,
                }),
            );
        }));
        let cell_hover_host = host.clone();
        nsh_base::set_terminal_cell_hover_handler(std::sync::Arc::new(move |ev| {
            let _ = cell_hover_host.send(
                "desktop.terminal.cellHover",
                serde_json::json!({
                    "termId": ev.term_id,
                    "active": ev.active,
                    "row": ev.row,
                    "col": ev.col,
                    "lineText": ev.line_text,
                    "alternateScreen": ev.alternate_screen,
                    "osc7Cwd": ev.osc7_cwd,
                }),
            );
        }));
        host.handle("desktop.terminal.setHoverLink", |call| {
            let data = call.data();
            let term_id = data.get("termId").and_then(JsonValue::as_u64).unwrap_or(0);
            let span = data.get("span").and_then(|s| {
                let row = s.get("row")?.as_u64()? as usize;
                let start_col = s.get("startCol")?.as_u64()? as usize;
                let end_col = s.get("endCol")?.as_u64()? as usize;
                (end_col > start_col).then_some((row, start_col, end_col))
            });
            if term_id > 0 {
                nsh_base::set_terminal_hover_link(term_id, span);
            }
            call.resolve(JsonValue::Bool(true));
        });
        host.handle("desktop.terminal.hoverModifier", |call| {
            let active = call
                .data()
                .get("active")
                .and_then(JsonValue::as_bool)
                .unwrap_or(false);
            nsh_base::trigger_terminal_hover_modifier(active);
            call.resolve(JsonValue::Bool(true));
        });
    }

    let mut options = platform::AppOptions {
        app_id: app_id.clone(),
        data_dir: Some(os::app_data_dir()),
        title: if is_dev { "Yuri Dev" } else { "Yuri" }.to_owned(),
        #[cfg(windows)]
        single_instance: true,
        #[cfg(target_os = "windows")]
        icon: if dev_server.is_some() {
            Some(PathBuf::from("scripts/windows-installer.ico"))
        } else {
            Some(bundle_dir.join("icon.ico"))
        },
        size: (1280, 800),
        limits: platform::Limits::standalone(),
        notifications: true,
        host,
        ..Default::default()
    };
    composer_inline_chips::register(&options.components);
    remote_desktop_surface::register(&options.components);

    #[cfg(feature = "dev")]
    if let Some(ws_url) = dev_server {
        // In NSH v0.8.0's window model v2, closing the hidden host container window (e.g. if an
        // uncaught runtime error unhides it) should hide that host window instead of quitting the
        // entire app and closing the real Yuri workspace window underneath.
        #[cfg(target_os = "macos")]
        {
            options.keep_alive_on_close = true;
        }
        let effective_ws_url = match dev_proxy::start(rt.handle(), &ws_url) {
            Ok(proxy_url) => proxy_url,
            Err(err) => {
                eprintln!("[desktop:dev] dev proxy unavailable ({err}); connecting directly");
                ws_url
            }
        };
        let code = platform::run_app(platform::AppSource::DevServer(effective_ws_url), options);
        remote_desktop_host.stop_active_session();
        local_server.shutdown();
        return code;
    }
    #[cfg(not(feature = "dev"))]
    let _ = dev_server;

    let Some((bundle, assets_dir, running_ota)) = packaged_launch else {
        local_server.shutdown();
        return ExitCode::FAILURE;
    };
    options.asset_base = Some(platform::AssetBase::Directory(assets_dir));
    #[cfg(target_os = "macos")]
    if !running_ota {
        options.chunks = Some(bundle_dir.clone());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = running_ota;
    #[cfg(target_os = "windows")]
    if !is_dev {
        options.schemes = bundle.links.schemes().to_vec();
    }

    #[cfg(target_os = "windows")]
    {
        let server = std::sync::Arc::clone(&local_server);
        let _ = platform::YURI_BEFORE_UPDATE.set(Box::new(move || server.shutdown()));
    }
    let code = platform::run_app(platform::AppSource::Bundle(bundle), options);
    remote_desktop_host.stop_active_session();
    local_server.shutdown();
    code
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn load_trusted_desktop_bundle(path: &std::path::Path) -> std::io::Result<platform::Bundle> {
    let bytes = std::fs::read(path)?;
    // SAFETY: bundle.nshc is produced by our own NSH build pipeline or signed app bundle.
    let mut bundle = unsafe { platform::Bundle::bytecode(bytes) };
    if let Ok(json) = std::fs::read_to_string(path.with_file_name("capabilities.json"))
        && let Ok(val) = serde_json::from_str::<serde_json::Value>(&json)
    {
        bundle.policy.declared =
            Some(nsh_engine::Capabilities::from_json(&val).map_err(std::io::Error::other)?);
    }
    if let Ok(raw) = std::fs::read_to_string(path.with_file_name("app.json"))
        && let Ok(info) = serde_json::from_str::<serde_json::Value>(&raw)
    {
        bundle.app_id = info.get("id").and_then(|v| v.as_str()).map(str::to_owned);
        if let Some(window) = info.get("window") {
            bundle.main_window = Some(
                nsh_core::desktop::MainWindowOptions::from_json(window)
                    .map_err(|e| std::io::Error::other(format!("app.json: {e}")))?,
            );
        }
        if let Some(application) = info.get("application") {
            bundle.application = Some(
                nsh_core::desktop::ApplicationOptions::from_json(application)
                    .map_err(|e| std::io::Error::other(format!("app.json: {e}")))?,
            );
        }
        let (links, ignored) = nsh_core::url_scheme::AppLinks::from_json_lenient(&info);
        for what in ignored {
            log::warn!("app.json: {what}, ignored");
        }
        bundle.links = links;
        if nsh_core::file_type::declares_file_types(&info) {
            let schemes = bundle.links.schemes().to_vec();
            bundle.links.set_schemes(
                schemes
                    .into_iter()
                    .chain([nsh_core::file_type::FILE_SCHEME.to_owned()]),
            );
        }
    }
    let dir = nsh_core::access::canonicalize(path)?
        .parent()
        .map(std::path::Path::to_path_buf);
    bundle.system_paths.plugin_dir = dir.clone();

    // Load only the static startup chunks (from `startup-chunks.json` if written by build-desktop.mjs,
    // or discovered by tracing static `from "./*.js"` imports from `bundle.js`). All lazy `import()`
    // chunks remain on disk and are loaded on demand via `options.chunks` (macOS) or attached on Windows.
    if let Some(dir) = dir {
        let startup_names = discover_startup_chunks(&dir);
        let mut chunks = Vec::new();
        for name in &startup_names {
            let nshc_name = name.strip_suffix(".js").map(|s| format!("{s}.nshc"));
            if let Some(nshc) = nshc_name
                && let Ok(bytes) = std::fs::read(dir.join(&nshc))
            {
                // SAFETY: precompiled split bytecode generated alongside bundle.nshc.
                chunks.push(unsafe { nsh_engine::Chunk::bytecode(name.clone(), bytes) });
            } else if let Ok(code) = std::fs::read_to_string(dir.join(name)) {
                chunks.push(nsh_engine::Chunk::source(name.clone(), code));
            }
        }
        #[cfg(target_os = "windows")]
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if name.ends_with(".js")
                    && name != "bundle.js"
                    && !startup_names.iter().any(|s| s == name)
                    && let Ok(code) = std::fs::read_to_string(&p)
                {
                    chunks.push(nsh_engine::Chunk::source(name, code));
                }
            }
        }
        if !chunks.is_empty() {
            bundle = bundle.with_chunks(chunks);
        }
    }

    Ok(bundle)
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn discover_startup_chunks(dir: &std::path::Path) -> Vec<String> {
    if let Ok(raw) = std::fs::read_to_string(dir.join("startup-chunks.json"))
        && let Ok(list) = serde_json::from_str::<Vec<String>>(&raw)
    {
        return list;
    }
    let mut visited = Vec::<String>::new();
    let mut queue = std::collections::VecDeque::from(["bundle.js".to_owned()]);
    while let Some(file) = queue.pop_front() {
        let Ok(src) = std::fs::read_to_string(dir.join(&file)) else {
            continue;
        };
        let bytes = src.as_bytes();
        let mut i = 0;
        while i + 8 < bytes.len() {
            let matched = if &bytes[i..i + 4] == b"from" {
                Some(i + 4)
            } else if i + 10 < bytes.len() && &bytes[i..i + 6] == b"import" {
                Some(i + 6)
            } else {
                None
            };
            if let Some(mut j) = matched {
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j + 3 < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                    let quote = bytes[j];
                    if &bytes[j + 1..j + 3] == b"./" {
                        let start = j + 3;
                        let mut end = start;
                        while end < bytes.len() && bytes[end] != quote {
                            end += 1;
                        }
                        if end < bytes.len() {
                            let spec = &src[start..end];
                            if spec.ends_with(".js")
                                && !spec.contains('/')
                                && !visited.iter().any(|v| v == spec)
                            {
                                visited.push(spec.to_owned());
                                queue.push_back(spec.to_owned());
                            }
                        }
                        i = end;
                    }
                }
            }
            i += 1;
        }
    }
    visited
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn main() -> ExitCode {
    eprintln!("yuri-nsh-desktop targets macOS (AppKit) and Windows (Win32)");
    ExitCode::FAILURE
}

#[cfg(test)]
mod tests {
    #[test]
    fn app_links_accepts_verbatim_yuri_login_deep_link_for_cold_and_warm_launch() {
        let info = serde_json::json!({
            "schemes": ["yuri"]
        });
        let (links, ignored) = nsh_core::url_scheme::AppLinks::from_json_lenient(&info);
        assert!(ignored.is_empty());
        assert!(links.schemes().iter().any(|scheme| scheme == "yuri"));

        let issuer = "0123456789abcdef".repeat(4);
        let ticket = "fedcba9876543210".repeat(4);
        let login_url = format!("yuri://login?issuer={issuer}&ticket={ticket}");
        assert!(links.check(&login_url).is_ok());
        assert!(links.check("https://example.invalid/login").is_err());
    }
}
