use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::Notify;

use crate::os::app_data_dir;

const EVENT_PREFIX: &str = "__YURI_LOCAL_SERVER__ ";
const MAX_LOG_LINES: usize = 80;

#[derive(Debug, Clone)]
pub struct LocalServerReady {
    pub url: String,
    pub port: u16,
    pub client_token: String,
    pub open_code_ready: bool,
    pub open_code_running: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalServerPhase {
    Stopped,
    Starting,
    Ready,
    Error,
}

impl LocalServerPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Starting => "starting",
            Self::Ready => "ready",
            Self::Error => "error",
        }
    }
}

struct Inner {
    phase: LocalServerPhase,
    ready: Option<LocalServerReady>,
    error: Option<String>,
    logs: VecDeque<String>,
    child: Option<Child>,
    child_stdin: Option<ChildStdin>,
    generation: u64,
}

impl Inner {
    fn new() -> Self {
        Self {
            phase: LocalServerPhase::Stopped,
            ready: None,
            error: None,
            logs: VecDeque::with_capacity(MAX_LOG_LINES),
            child: None,
            child_stdin: None,
            generation: 0,
        }
    }

    fn push_log(&mut self, line: String) {
        if self.logs.len() >= MAX_LOG_LINES {
            self.logs.pop_front();
        }
        // Never retain bearer tokens or client tokens in diagnostic logs.
        let safe = if line.contains("clientToken") || line.contains("Bearer ") {
            "[redacted]".to_owned()
        } else {
            line
        };
        self.logs.push_back(safe);
    }

    fn status_json(&self) -> Value {
        json!({
            "state": self.phase.as_str(),
            "url": self.ready.as_ref().map(|r| r.url.as_str()),
            "port": self.ready.as_ref().map(|r| r.port),
            "openCodeReady": self.ready.as_ref().map(|r| r.open_code_ready).unwrap_or(false),
            "openCodeRunning": self.ready.as_ref().map(|r| r.open_code_running).unwrap_or(false),
            "error": self.error,
            "logs": self.logs.iter().cloned().collect::<Vec<_>>(),
        })
    }

    fn child_is_alive(&mut self) -> bool {
        let Some(child) = self.child.as_mut() else {
            return false;
        };
        match child.try_wait() {
            Ok(None) => true,
            _ => {
                self.child = None;
                self.child_stdin = None;
                false
            }
        }
    }
}

pub struct LocalServerManager {
    inner: Arc<Mutex<Inner>>,
    notify: Arc<Notify>,
}

impl LocalServerManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Arc::new(Mutex::new(Inner::new())),
            notify: Arc::new(Notify::new()),
        })
    }

    pub fn is_disabled() -> bool {
        matches!(
            std::env::var("YURI_NSH_NO_LOCAL_SERVER")
                .ok()
                .as_deref()
                .map(str::trim),
            Some("1" | "true" | "TRUE" | "yes")
        )
    }

    pub fn status(&self) -> Value {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.phase == LocalServerPhase::Ready && !guard.child_is_alive() {
            guard.phase = LocalServerPhase::Stopped;
            guard.ready = None;
        }
        guard.status_json()
    }

    pub fn ready_info(&self) -> Option<LocalServerReady> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.phase == LocalServerPhase::Ready && guard.child_is_alive() {
            return guard.ready.clone();
        }
        None
    }

    pub fn update_opencode_health(&self, running: bool, ready: bool) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(info) = guard.ready.as_mut() {
            info.open_code_running = running;
            info.open_code_ready = ready || running;
        }
    }

    pub fn start_in_background(self: &Arc<Self>) {
        if Self::is_disabled() {
            return;
        }
        let _ = self.spawn_if_needed();
    }

    fn spawn_if_needed(self: &Arc<Self>) -> Result<(), String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.phase == LocalServerPhase::Ready && guard.child_is_alive() {
            return Ok(());
        }
        if guard.phase == LocalServerPhase::Starting && guard.child_is_alive() {
            return Ok(());
        }

        let node_bin = match find_node_binary() {
            Ok(p) => p,
            Err(err) => {
                guard.phase = LocalServerPhase::Error;
                guard.error = Some(err.clone());
                self.notify.notify_waiters();
                return Err(err);
            }
        };
        let entry = match find_local_server_entry() {
            Ok(p) => p,
            Err(err) => {
                guard.phase = LocalServerPhase::Error;
                guard.error = Some(err.clone());
                self.notify.notify_waiters();
                return Err(err);
            }
        };

        guard.generation += 1;
        let gen_id = guard.generation;
        guard.phase = LocalServerPhase::Starting;
        guard.ready = None;
        guard.error = None;
        guard.logs.clear();

        let mut cmd = Command::new(&node_bin);
        cmd.arg(&entry)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("PATH", resolve_login_path())
            .env("YURI_NSH_DESKTOP_APP_DATA", app_data_dir())
            .env("NO_PROXY", "localhost,127.0.0.1")
            .env("no_proxy", "localhost,127.0.0.1");

        if let Some(parent) = entry.parent() {
            cmd.current_dir(parent);
        }

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                let msg = format!("Failed to spawn local Node.js server ({}): {err}", node_bin.display());
                guard.phase = LocalServerPhase::Error;
                guard.error = Some(msg.clone());
                self.notify.notify_waiters();
                return Err(msg);
            }
        };

        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        guard.child = Some(child);
        guard.child_stdin = stdin;
        drop(guard);

        if let Some(out) = stdout {
            let inner = Arc::clone(&self.inner);
            let notify = Arc::clone(&self.notify);
            std::thread::Builder::new()
                .name("yuri-local-server-stdout".into())
                .spawn(move || {
                    let reader = BufReader::new(out);
                    for line in reader.lines().map_while(Result::ok) {
                        if let Some(raw_json) = line.strip_prefix(EVENT_PREFIX) {
                            if let Ok(val) = serde_json::from_str::<Value>(raw_json) {
                                match val.get("type").and_then(Value::as_str) {
                                    Some("ready") => {
                                        let url = val.get("url").and_then(Value::as_str).unwrap_or("").to_owned();
                                        let port = val.get("port").and_then(Value::as_u64).unwrap_or(0) as u16;
                                        let client_token = val
                                            .get("clientToken")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .to_owned();
                                        let open_code_ready = val
                                            .get("openCodeReady")
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false);
                                        let open_code_running = val
                                            .get("openCodeRunning")
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false);
                                        if !url.is_empty() && port > 0 {
                                            let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                                            if g.generation == gen_id {
                                                g.ready = Some(LocalServerReady {
                                                    url,
                                                    port,
                                                    client_token,
                                                    open_code_ready,
                                                    open_code_running,
                                                });
                                                g.phase = LocalServerPhase::Ready;
                                                g.error = None;
                                                notify.notify_waiters();
                                            }
                                        }
                                    }
                                    Some("error") => {
                                        let msg = val
                                            .get("message")
                                            .and_then(Value::as_str)
                                            .unwrap_or("Local server startup failed")
                                            .to_owned();
                                        let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                                        if g.generation == gen_id {
                                            g.phase = LocalServerPhase::Error;
                                            g.error = Some(msg);
                                            notify.notify_waiters();
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        } else if !line.trim().is_empty() {
                            let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                            if g.generation == gen_id {
                                g.push_log(line);
                            }
                        }
                    }

                    // Stdout closed: if server never reached ready, report unexpected exit.
                    let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                    if g.generation == gen_id {
                        if g.phase == LocalServerPhase::Starting {
                            g.phase = LocalServerPhase::Error;
                            if g.error.is_none() {
                                let tail = g.logs.back().cloned().unwrap_or_else(|| {
                                    "Local Yuri server exited before becoming ready".to_owned()
                                });
                                g.error = Some(tail);
                            }
                        } else if g.phase == LocalServerPhase::Ready {
                            g.phase = LocalServerPhase::Stopped;
                            g.ready = None;
                        }
                        notify.notify_waiters();
                    }
                })
                .ok();
        }

        if let Some(err_stream) = stderr {
            let inner = Arc::clone(&self.inner);
            std::thread::Builder::new()
                .name("yuri-local-server-stderr".into())
                .spawn(move || {
                    let reader = BufReader::new(err_stream);
                    for line in reader.lines().map_while(Result::ok) {
                        if !line.trim().is_empty() {
                            let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                            if g.generation == gen_id {
                                g.push_log(line);
                            }
                        }
                    }
                })
                .ok();
        }

        Ok(())
    }

    pub async fn ensure_ready(self: &Arc<Self>, timeout_secs: u64) -> Result<LocalServerReady, String> {
        if Self::is_disabled() {
            return Err("local_server_disabled".to_owned());
        }
        self.spawn_if_needed()?;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);
        loop {
            let notified = self.notify.notified();
            {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                match g.phase {
                    LocalServerPhase::Ready => {
                        if g.child_is_alive()
                            && let Some(info) = g.ready.clone()
                        {
                            return Ok(info);
                        }
                        g.phase = LocalServerPhase::Stopped;
                        g.ready = None;
                        drop(g);
                        self.spawn_if_needed()?;
                        continue;
                    }
                    LocalServerPhase::Error => {
                        return Err(g
                            .error
                            .clone()
                            .unwrap_or_else(|| "local_server_failed".to_owned()));
                    }
                    LocalServerPhase::Stopped => {
                        drop(g);
                        self.spawn_if_needed()?;
                        continue;
                    }
                    LocalServerPhase::Starting => {}
                }
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return Err("local_server_start_timeout".to_owned());
            }
        }
    }

    pub async fn restart(self: &Arc<Self>) -> Result<LocalServerReady, String> {
        self.shutdown();
        tokio::time::sleep(Duration::from_millis(150)).await;
        self.ensure_ready(30).await
    }

    pub fn shutdown(&self) {
        let (stdin, mut child) = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.generation += 1;
            g.phase = LocalServerPhase::Stopped;
            g.ready = None;
            (g.child_stdin.take(), g.child.take())
        };
        // Closing stdin signals local-server.mjs to call handle.stop() cleanly.
        drop(stdin);
        if let Some(ref mut proc) = child {
            for _ in 0..15 {
                if matches!(proc.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = proc.kill();
            let _ = proc.wait();
        }
    }
}

impl Drop for LocalServerManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn resolve_login_path() -> &'static str {
    static PATH_CACHE: OnceLock<String> = OnceLock::new();
    PATH_CACHE
        .get_or_init(|| {
            let current = std::env::var("PATH").unwrap_or_default();
            #[cfg(not(target_os = "windows"))]
            {
                augment_unix_path(&current)
            }
            #[cfg(target_os = "windows")]
            {
                let mut parts: Vec<String> = current
                    .split(';')
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
                    .collect();
                for extra in [
                    r"C:\Program Files\nodejs".to_owned(),
                    std::env::var("USERPROFILE")
                        .map(|h| format!(r"{h}\.opencode\bin"))
                        .unwrap_or_default(),
                    std::env::var("APPDATA")
                        .map(|a| format!(r"{a}\npm"))
                        .unwrap_or_default(),
                ] {
                    if !extra.is_empty() && !parts.iter().any(|p| p.eq_ignore_ascii_case(&extra)) {
                        parts.push(extra);
                    }
                }
                parts.join(";")
            }
        })
        .as_str()
}

#[cfg(not(target_os = "windows"))]
fn parse_semver_dir(name: &str) -> (u32, u32, u32) {
    let trimmed = name.trim_start_matches('v');
    let mut it = trimmed.split('.');
    let major = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let minor = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let patch = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    (major, minor, patch)
}

#[cfg(not(target_os = "windows"))]
fn collect_versioned_node_bins(root: &Path, sub: &[&str]) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut found: Vec<((u32, u32, u32), PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let ver_name = entry.file_name().to_string_lossy().to_string();
        let mut bin_dir = entry.path();
        for seg in sub {
            bin_dir = bin_dir.join(seg);
        }
        if bin_dir.join("node").is_file() {
            found.push((parse_semver_dir(&ver_name), bin_dir));
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found
        .into_iter()
        .map(|(_, p)| p.to_string_lossy().to_string())
        .collect()
}

#[cfg(not(target_os = "windows"))]
fn augment_unix_path(base: &str) -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut parts: Vec<String> = base
        .split(':')
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .collect();
    let mut extras: Vec<String> = Vec::new();
    if !home.is_empty() {
        let home_path = Path::new(&home);
        // Prefer Node 24+ from version managers (fnm, nvm, mise, volta, asdf) without spawning a blocking login shell.
        extras.extend(collect_versioned_node_bins(
            &home_path.join(".local/share/fnm/node-versions"),
            &["installation", "bin"],
        ));
        extras.extend(collect_versioned_node_bins(
            &home_path.join("Library/Application Support/fnm/node-versions"),
            &["installation", "bin"],
        ));
        extras.extend(collect_versioned_node_bins(
            &home_path.join(".nvm/versions/node"),
            &["bin"],
        ));
        extras.extend(collect_versioned_node_bins(
            &home_path.join(".local/share/mise/installs/node"),
            &["bin"],
        ));
        extras.push(format!("{home}/.opencode/bin"));
        extras.push(format!("{home}/.bun/bin"));
        extras.push(format!("{home}/.volta/bin"));
        extras.push(format!("{home}/.asdf/shims"));
        extras.push(format!("{home}/.local/bin"));
    }
    extras.push("/opt/homebrew/bin".to_owned());
    extras.push("/usr/local/bin".to_owned());

    for extra in extras {
        if !extra.is_empty() && !parts.iter().any(|p| p == &extra) {
            parts.push(extra);
        }
    }
    parts.join(":")
}

fn find_node_binary() -> Result<PathBuf, String> {
    if let Ok(custom) = std::env::var("YURI_NODE_BIN") {
        let p = PathBuf::from(custom.trim());
        if p.is_file() {
            return Ok(p);
        }
    }

    let exe_name = if cfg!(target_os = "windows") { "node.exe" } else { "node" };

    if let Ok(exe) = std::env::current_exe().and_then(|p| p.canonicalize()) {
        #[cfg(target_os = "macos")]
        if let Some(contents) = exe.parent().and_then(Path::parent) {
            let bundled = contents.join("Resources").join("node").join("bin").join(exe_name);
            if bundled.is_file() {
                return Ok(bundled);
            }
        }
        #[cfg(target_os = "windows")]
        if let Some(parent) = exe.parent() {
            let bundled = parent.join("node").join(exe_name);
            if bundled.is_file() {
                return Ok(bundled);
            }
        }
    }

    let sep = if cfg!(target_os = "windows") { ';' } else { ':' };
    for dir in resolve_login_path().split(sep) {
        if dir.trim().is_empty() {
            continue;
        }
        let candidate = Path::new(dir).join(exe_name);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }

    Err("Node.js 24+ was not found on PATH (set YURI_NODE_BIN or install Node.js)".to_owned())
}

fn find_local_server_entry() -> Result<PathBuf, String> {
    if let Ok(custom) = std::env::var("YURI_LOCAL_SERVER_ENTRY") {
        let p = PathBuf::from(custom.trim());
        if p.is_file() {
            return Ok(p);
        }
    }

    if let Ok(exe) = std::env::current_exe().and_then(|p| p.canonicalize()) {
        #[cfg(target_os = "macos")]
        if let Some(contents) = exe.parent().and_then(Path::parent) {
            let bundled = contents.join("Resources").join("server").join("local-server.mjs");
            if bundled.is_file() {
                return Ok(bundled);
            }
        }
        #[cfg(target_os = "windows")]
        if let Some(parent) = exe.parent() {
            let bundled = parent.join("server").join("local-server.mjs");
            if bundled.is_file() {
                return Ok(bundled);
            }
        }

        // Dev / workspace build: walk upward from target/debug/yuri-nsh-desktop or .nsh/out/desktop/YuriNative.app.
        let mut cursor = exe.parent();
        for _ in 0..8 {
            let Some(dir) = cursor else { break };
            for rel in [
                "local-server.mjs",
                "desktop/local-server.mjs",
                "packages/nsh/desktop/local-server.mjs",
            ] {
                let cand = dir.join(rel);
                if cand.is_file() {
                    return Ok(cand);
                }
            }
            cursor = dir.parent();
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        for rel in [
            "local-server.mjs",
            "desktop/local-server.mjs",
            "packages/nsh/desktop/local-server.mjs",
        ] {
            let cand = cwd.join(rel);
            if cand.is_file() {
                return Ok(cand);
            }
        }
    }

    Err("Local Yuri server entrypoint (local-server.mjs) not found".to_owned())
}
