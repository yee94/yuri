use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use nsh_engine::HostChannel;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::runtime::Handle;

use crate::os::{app_data_dir, random_uuid, write_atomic_private};

const MAX_LOG_LINES: usize = 200;
const DEFAULT_SSH_PORT: u16 = 22;
const DEFAULT_REMOTE_PORT: u16 = 3456;

fn now_millis() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SshHostConfig {
    pub id: String,
    pub label: String,
    pub host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_jump: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_config_alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_upgrade: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_mode: Option<String>,
    pub created_at: f64,
    pub updated_at: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SshConnectionPhase {
    Disconnected,
    Connecting,
    Bootstrapping,
    Tunneling,
    Probing,
    Connected,
    Error,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SshBackgroundUpdateState {
    Checking,
    Running,
    Restarting,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SshBackgroundUpdate {
    pub state: SshBackgroundUpdateState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SshHostStatus {
    pub id: String,
    pub phase: SshConnectionPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_available: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_update: Option<SshBackgroundUpdate>,
    pub updated_at: f64,
}

impl SshHostStatus {
    pub fn disconnected(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            phase: SshConnectionPhase::Disconnected,
            local_port: None,
            local_url: None,
            connection_id: None,
            error: None,
            remote_version: None,
            target_version: None,
            update_available: None,
            background_update: None,
            updated_at: now_millis(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigDiscoveryEntry {
    pub alias: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_jump: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedHostUpdateCheck {
    pub remote_version: Option<String>,
    pub target_version: Option<String>,
    pub update_available: bool,
    pub method: String,
    pub supported: bool,
    pub reason: Option<String>,
    pub channel: Option<String>,
    pub plan_id: Option<String>,
    pub endpoint: Option<String>,
    pub remote_operation: Option<SshBackgroundUpdate>,
}

#[derive(Debug, Clone)]
pub struct SshUpdateCheckOutcome {
    pub status: SshHostStatus,
    pub check: ParsedHostUpdateCheck,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshHostsFile {
    #[serde(default)]
    hosts: Vec<SshHostConfig>,
    #[serde(default)]
    legacy_migrated: bool,
}

struct ActiveTunnel {
    run_id: String,
    local_port: u16,
    remote_port: u16,
    local_url: String,
    child: Arc<Mutex<Child>>,
    intentional_stop: Arc<std::sync::atomic::AtomicBool>,
}

struct UpgradeMemory {
    channel: Option<String>,
    target_version: Option<String>,
    endpoint: Option<String>,
}

struct SshInner {
    hosts: Vec<SshHostConfig>,
    statuses: HashMap<String, SshHostStatus>,
    logs: HashMap<String, VecDeque<String>>,
    tunnels: HashMap<String, ActiveTunnel>,
    upgrade_meta: HashMap<String, UpgradeMemory>,
}

type CredentialsRefreshCallback = Arc<dyn Fn(&SshHostConfig, &str, &str) + Send + Sync>;
type UnexpectedExitCallback = Arc<dyn Fn(String) + Send + Sync>;

pub struct SshManager {
    path: PathBuf,
    host_channel: Option<HostChannel>,
    on_credentials_refreshed: Mutex<Option<CredentialsRefreshCallback>>,
    on_unexpected_exit: Mutex<Option<UnexpectedExitCallback>>,
    inner: Mutex<SshInner>,
}

fn validate_ssh_token(value: &str, err_code: &str, allow_spaces: bool) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(err_code.to_owned());
    }
    if trimmed.starts_with('-') {
        return Err(format!("{err_code}_option_injection"));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(err_code.to_owned());
    }
    if !allow_spaces && trimmed.chars().any(|c| c.is_whitespace()) {
        return Err(err_code.to_owned());
    }
    Ok(trimmed.to_owned())
}

pub fn validate_ssh_host_config(cfg: &SshHostConfig) -> Result<(), String> {
    validate_ssh_token(&cfg.host, "invalid_ssh_host", false)?;
    if let Some(ref user) = cfg.user
        && !user.trim().is_empty()
    {
        validate_ssh_token(user, "invalid_ssh_user", false)?;
    }
    if let Some(port) = cfg.port
        && port == 0
    {
        return Err("invalid_ssh_port".to_owned());
    }
    if let Some(remote_port) = cfg.remote_port
        && remote_port == 0
    {
        return Err("invalid_remote_port".to_owned());
    }
    if let Some(ref id_file) = cfg.identity_file
        && !id_file.trim().is_empty()
    {
        validate_ssh_token(id_file, "invalid_identity_file", true)?;
    }
    if let Some(ref pj) = cfg.proxy_jump
        && !pj.trim().is_empty()
    {
        for hop in pj.split(',') {
            validate_ssh_token(hop, "invalid_proxy_jump", false)?;
        }
    }
    Ok(())
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

fn expand_tilde(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/")
        && let Some(home) = home_dir()
    {
        return home.join(rest).to_string_lossy().into_owned();
    }
    path.to_owned()
}

#[cfg(test)]
pub fn build_ssh_args(cfg: &SshHostConfig, local_port: u16) -> Result<Vec<String>, String> {
    let remote_port = cfg.remote_port.unwrap_or(DEFAULT_REMOTE_PORT);
    build_ssh_args_with_remote_port(cfg, local_port, remote_port)
}

pub fn build_ssh_args_with_remote_port(
    cfg: &SshHostConfig,
    local_port: u16,
    remote_port: u16,
) -> Result<Vec<String>, String> {
    validate_ssh_host_config(cfg)?;
    let mut args = vec![
        "-N".to_owned(),
        "-T".to_owned(),
        "-o".to_owned(),
        "ExitOnForwardFailure=yes".to_owned(),
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        "ServerAliveInterval=15".to_owned(),
        "-o".to_owned(),
        "ServerAliveCountMax=3".to_owned(),
        "-L".to_owned(),
        format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}"),
    ];
    if let Some(port) = cfg.port {
        args.push("-p".to_owned());
        args.push(port.to_string());
    }
    if let Some(ref identity) = cfg.identity_file {
        let trimmed = identity.trim();
        if !trimmed.is_empty() {
            args.push("-i".to_owned());
            args.push(expand_tilde(trimmed));
        }
    }
    if let Some(ref proxy_jump) = cfg.proxy_jump {
        let trimmed = proxy_jump.trim();
        if !trimmed.is_empty() {
            args.push("-J".to_owned());
            args.push(trimmed.to_owned());
        }
    }
    args.push("--".to_owned());
    let target = match cfg.user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        Some(user) => format!("{user}@{}", cfg.host.trim()),
        None => cfg.host.trim().to_owned(),
    };
    args.push(target);
    Ok(args)
}

const REMOTE_SHELL_PATH_SETUP: &str = r#"if [ -n "${ZSH_VERSION:-}" ]; then setopt nonomatch nullglob 2>/dev/null || true; fi
export PATH="$HOME/.npm/node_modules/bin:$HOME/.npm-global/bin:$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
for _yuri_root in /codev/opt/nodejs /opt/codev/nodejs "$HOME/.nvm/versions/node" "$HOME/.local/share/mise/installs/node"; do
  if [ -d "$_yuri_root" ]; then
    for _yuri_ver in "$_yuri_root"/*; do
      if [ -d "$_yuri_ver/bin" ]; then PATH="$_yuri_ver/bin:$PATH"; fi
    done
  fi
done
for _yuri_root in "$HOME/.fnm/node-versions" "$HOME/.local/share/fnm/node-versions"; do
  if [ -d "$_yuri_root" ]; then
    for _yuri_ver in "$_yuri_root"/*; do
      if [ -d "$_yuri_ver/installation/bin" ]; then PATH="$_yuri_ver/installation/bin:$PATH"; fi
    done
  fi
done
if [ -d "$HOME/.volta/bin" ]; then PATH="$HOME/.volta/bin:$PATH"; fi
if command -v npm >/dev/null 2>&1; then
  _yuri_npm_prefix="$(npm prefix -g 2>/dev/null || true)"
  if [ -n "$_yuri_npm_prefix" ] && [ -d "$_yuri_npm_prefix/bin" ]; then
    PATH="$_yuri_npm_prefix/bin:$PATH"
  fi
fi
PATH="$HOME/.bun/bin:$PATH"
if [ -n "${BUN_INSTALL:-}" ] && [ -d "$BUN_INSTALL/bin" ]; then
  PATH="$BUN_INSTALL/bin:$PATH"
fi
PATH="$HOME/.local/share/yuri/current:$PATH"
export PATH"#;

fn extract_ssh_error_detail(stderr: &str, stdout: &str, exit_code: Option<i32>) -> String {
    let meaningful_stderr: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|line| {
            !line.is_empty()
                && !line.starts_with("Warning: Permanently added ")
                && !line.starts_with("npm warn ")
                && !line.starts_with("npm WARN ")
                && !line.starts_with("npm notice")
        })
        .collect();
    let priority_errors: Vec<&str> = meaningful_stderr
        .iter()
        .copied()
        .filter(|line| {
            let lower = line.to_ascii_lowercase();
            lower.contains("notarget")
                || lower.contains("err!")
                || lower.starts_with("npm error ")
                || lower.starts_with("ssh_upgrade_")
                || lower.starts_with("ssh_bootstrap_")
        })
        .collect();
    let raw = if !priority_errors.is_empty() {
        priority_errors.join(" | ")
    } else if !meaningful_stderr.is_empty() {
        meaningful_stderr.join(" | ")
    } else if !stdout.trim().is_empty() {
        stdout.trim().to_owned()
    } else if !stderr.trim().is_empty() {
        stderr.trim().to_owned()
    } else {
        format!("ssh_exit_{}", exit_code.unwrap_or(-1))
    };
    sanitize_log_line(&raw)
}

/// Probes the remote host for an already-running Yuri server port.
/// Returns `Ok(Some(port))` when a live process is detected, `Ok(None)` when SSH succeeded
/// but no managed Yuri daemon is running yet, and `Err(reason)` when SSH itself failed.
/// Only reads PID files (never JSON state files containing passwords).
fn detect_live_remote_yuri_port(
    cfg: &SshHostConfig,
    preferred_port: Option<u16>,
) -> Result<Option<u16>, String> {
    let probe_cmd = match preferred_port.filter(|&p| p > 0) {
        Some(port) => format!(
            r#"if [ -n "${{ZSH_VERSION:-}}" ]; then setopt nonomatch nullglob 2>/dev/null || true; fi
for d in "${{XDG_CONFIG_HOME:-$HOME/.config}}/yuri/run" "$HOME/.config/yuri/run"; do [ -r "$d/yuri-{port}.pid" ] || continue; p=$(cat "$d/yuri-{port}.pid" 2>/dev/null); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then printf '%s\n' "{port}"; exit 0; fi; done
if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 2 "http://127.0.0.1:{port}/health" >/dev/null 2>&1; then printf '%s\n' "{port}"; exit 0; fi
exit 0"#
        ),
        None => r#"if [ -n "${ZSH_VERSION:-}" ]; then setopt nonomatch nullglob 2>/dev/null || true; fi
for d in "${XDG_CONFIG_HOME:-$HOME/.config}/yuri/run" "$HOME/.config/yuri/run"; do [ -d "$d" ] || continue; for f in $(ls -t "$d"/yuri-*.pid 2>/dev/null); do [ -r "$f" ] || continue; p=$(cat "$f" 2>/dev/null); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then basename "$f" | sed -n 's/^yuri-\([0-9][0-9]*\)\.pid$/\1/p'; exit 0; fi; done; done; exit 0"#.to_owned(),
    };
    let args = build_ssh_exec_args(cfg, &probe_cmd)?;
    let mut cmd = Command::new("ssh");
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd
        .output()
        .map_err(|e| format!("ssh_spawn_failed: {}", sanitize_log_line(&e.to_string())))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        return Err(extract_ssh_error_detail(
            &stderr,
            &stdout,
            output.status.code(),
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(stdout
        .lines()
        .map(str::trim)
        .find_map(|line| line.parse::<u16>().ok().filter(|&p| p > 0)))
}

fn parse_managed_ui_password_json(raw: &[u8]) -> Option<String> {
    let val = serde_json::from_slice::<Value>(raw).ok()?;
    val.get("uiPassword")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn parse_managed_launch_mode_json(raw: &[u8]) -> Option<String> {
    let val = serde_json::from_slice::<Value>(raw).ok()?;
    val.get("launchMode")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn read_remote_managed_meta_raw(cfg: &SshHostConfig, remote_port: u16) -> Option<Vec<u8>> {
    if remote_port == 0 {
        return None;
    }
    let remote_cmd = format!(
        r#"f="${{XDG_CONFIG_HOME:-$HOME/.config}}/yuri/run/yuri-{remote_port}.json"; if [ -r "$f" ]; then cat "$f"; elif [ -r "$HOME/.config/yuri/run/yuri-{remote_port}.json" ]; then cat "$HOME/.config/yuri/run/yuri-{remote_port}.json"; fi"#
    );
    let args = build_ssh_exec_args(cfg, &remote_cmd).ok()?;
    let mut cmd = Command::new("ssh");
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() || output.stdout.is_empty() {
        return None;
    }
    Some(output.stdout)
}

/// Reads the ephemeral `uiPassword` from the remote managed Yuri daemon's
/// owner-only (0600) run metadata file (`yuri-<port>.json`) over the already
/// authorized SSH channel. Used purely in memory to mint a long-lived
/// `clientToken` over the local tunnel when stored tokens are missing or stale;
/// never logged or persisted.
fn read_remote_managed_ui_password(cfg: &SshHostConfig, remote_port: u16) -> Option<String> {
    let raw = read_remote_managed_meta_raw(cfg, remote_port)?;
    parse_managed_ui_password_json(&raw)
}

fn read_remote_managed_launch_mode(cfg: &SshHostConfig, remote_port: u16) -> Option<String> {
    let raw = read_remote_managed_meta_raw(cfg, remote_port)?;
    parse_managed_launch_mode_json(&raw)
}

fn should_promote_managed_remote_for_relay(
    is_external: bool,
    relay_status: Option<&Value>,
    system_info: Option<&Value>,
    launch_mode: Option<&str>,
) -> bool {
    if is_external {
        return false;
    }
    if relay_status.and_then(|v| v.get("hostAllowed")).and_then(Value::as_bool) != Some(false) {
        return false;
    }
    if system_info.and_then(|v| v.get("runtime")).and_then(Value::as_str) != Some("web") {
        return false;
    }
    !matches!(launch_mode, Some("foreground"))
}

fn should_promote_managed_remote_to_bun(
    is_external: bool,
    health: Option<&Value>,
    launch_mode: Option<&str>,
) -> bool {
    if is_external || matches!(launch_mode, Some("foreground")) {
        return false;
    }
    let Some(h) = health else {
        return false;
    };
    match h.get("jsRuntime").and_then(Value::as_str) {
        Some("bun") => false,
        Some("node") => true,
        _ => h.get("nativeEngineMode").and_then(Value::as_str) == Some("ts-fallback"),
    }
}

pub fn build_ssh_exec_args(cfg: &SshHostConfig, remote_cmd: &str) -> Result<Vec<String>, String> {
    validate_ssh_host_config(cfg)?;
    let mut args = vec![
        "-T".to_owned(),
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        "ConnectTimeout=8".to_owned(),
    ];
    if let Some(port) = cfg.port {
        args.push("-p".to_owned());
        args.push(port.to_string());
    }
    if let Some(ref identity) = cfg.identity_file {
        let trimmed = identity.trim();
        if !trimmed.is_empty() {
            args.push("-i".to_owned());
            args.push(expand_tilde(trimmed));
        }
    }
    if let Some(ref proxy_jump) = cfg.proxy_jump {
        let trimmed = proxy_jump.trim();
        if !trimmed.is_empty() {
            args.push("-J".to_owned());
            args.push(trimmed.to_owned());
        }
    }
    args.push("--".to_owned());
    let target = match cfg.user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        Some(user) => format!("{user}@{}", cfg.host.trim()),
        None => cfg.host.trim().to_owned(),
    };
    args.push(target);
    args.push(remote_cmd.to_owned());
    Ok(args)
}

pub fn sanitize_log_line(raw: &str) -> String {
    let trimmed = raw.trim_end_matches(['\r', '\n']);
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("-----begin ") && lower.contains("private key-----") {
        return "[REDACTED PRIVATE KEY]".to_owned();
    }

    let mut result = trimmed.to_owned();

    // Redact Bearer tokens (case-insensitive)
    result = redact_after_keyword(&result, "bearer ");
    // Redact common secret key=value / JSON key:value fields
    for key in [
        "password",
        "passphrase",
        "clienttoken",
        "client_token",
        "access_token",
        "token",
        "secret",
    ] {
        result = redact_key_assignment(&result, key);
    }

    if result.len() > 1000 {
        result.truncate(1000);
        result.push_str("...");
    }
    result
}

fn redact_after_keyword(input: &str, needle_lower: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    while let Some(rel) = lower[cursor..].find(needle_lower) {
        let start = cursor + rel;
        let val_start = start + needle_lower.len();
        out.push_str(&input[cursor..val_start]);
        out.push_str("[REDACTED]");
        let mut end = val_start;
        let bytes = input.as_bytes();
        while end < bytes.len()
            && !bytes[end].is_ascii_whitespace()
            && bytes[end] != b'"'
            && bytes[end] != b'\''
            && bytes[end] != b','
            && bytes[end] != b';'
            && bytes[end] != b'}'
        {
            end += 1;
        }
        cursor = end;
    }
    out.push_str(&input[cursor..]);
    out
}

fn redact_key_assignment(input: &str, key_lower: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    while let Some(rel) = lower[cursor..].find(key_lower) {
        let start = cursor + rel;
        let before_ok = start == 0
            || !bytes[start - 1].is_ascii_alphanumeric() && bytes[start - 1] != b'_';
        let after_key = start + key_lower.len();
        if !before_ok {
            out.push_str(&input[cursor..after_key]);
            cursor = after_key;
            continue;
        }
        let mut sep = after_key;
        if sep < bytes.len() && (bytes[sep] == b'"' || bytes[sep] == b'\'') {
            sep += 1;
        }
        while sep < bytes.len() && bytes[sep] == b' ' {
            sep += 1;
        }
        if sep < bytes.len() && (bytes[sep] == b'=' || bytes[sep] == b':') {
            sep += 1;
            while sep < bytes.len() && bytes[sep] == b' ' {
                sep += 1;
            }
            let quote = if sep < bytes.len() && (bytes[sep] == b'"' || bytes[sep] == b'\'') {
                let q = bytes[sep];
                sep += 1;
                Some(q)
            } else {
                None
            };
            out.push_str(&input[cursor..sep]);
            out.push_str("[REDACTED]");
            let mut end = sep;
            if let Some(q) = quote {
                while end < bytes.len() && bytes[end] != q {
                    end += 1;
                }
            } else {
                while end < bytes.len()
                    && !bytes[end].is_ascii_whitespace()
                    && bytes[end] != b','
                    && bytes[end] != b';'
                    && bytes[end] != b'}'
                    && bytes[end] != b'&'
                {
                    end += 1;
                }
            }
            cursor = end;
        } else {
            out.push_str(&input[cursor..after_key]);
            cursor = after_key;
        }
    }
    out.push_str(&input[cursor..]);
    out
}

pub fn parse_ssh_config(content: &str) -> Vec<SshConfigDiscoveryEntry> {
    let mut entries: Vec<SshConfigDiscoveryEntry> = Vec::new();
    let mut alias_index: HashMap<String, usize> = HashMap::new();
    let mut active_indices: Vec<usize> = Vec::new();

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, raw_val)) = split_ssh_config_kv(line) else {
            continue;
        };
        let key_lower = key.to_ascii_lowercase();
        let val = strip_quotes(raw_val.trim());

        if key_lower == "match" {
            active_indices.clear();
            continue;
        }
        if key_lower == "host" {
            active_indices.clear();
            for token in raw_val.split_whitespace() {
                let alias = strip_quotes(token);
                if alias.is_empty()
                    || alias.contains('*')
                    || alias.contains('?')
                    || alias.starts_with('!')
                    || alias.starts_with('-')
                    || alias.chars().any(|c| c.is_control())
                {
                    continue;
                }
                let idx = if let Some(&existing) = alias_index.get(alias) {
                    existing
                } else {
                    let next_idx = entries.len();
                    entries.push(SshConfigDiscoveryEntry {
                        alias: alias.to_owned(),
                        host_name: None,
                        user: None,
                        port: None,
                        identity_file: None,
                        proxy_jump: None,
                    });
                    alias_index.insert(alias.to_owned(), next_idx);
                    next_idx
                };
                if !active_indices.contains(&idx) {
                    active_indices.push(idx);
                }
            }
            continue;
        }

        if active_indices.is_empty() || val.is_empty() {
            continue;
        }

        for &idx in &active_indices {
            let entry = &mut entries[idx];
            match key_lower.as_str() {
                "hostname" => {
                    if entry.host_name.is_none() {
                        entry.host_name = Some(val.to_owned());
                    }
                }
                "user" => {
                    if entry.user.is_none() {
                        entry.user = Some(val.to_owned());
                    }
                }
                "port" => {
                    if entry.port.is_none()
                        && let Ok(p) = val.parse::<u16>()
                        && p > 0
                    {
                        entry.port = Some(p);
                    }
                }
                "identityfile" => {
                    if entry.identity_file.is_none() {
                        entry.identity_file = Some(val.to_owned());
                    }
                }
                "proxyjump" => {
                    if entry.proxy_jump.is_none() && !val.eq_ignore_ascii_case("none") {
                        entry.proxy_jump = Some(val.to_owned());
                    }
                }
                _ => {}
            }
        }
    }

    entries
}

fn split_ssh_config_kv(line: &str) -> Option<(&str, &str)> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'=' {
        i += 1;
    }
    if i == 0 || i >= bytes.len() {
        return None;
    }
    let key = &line[..i];
    let mut j = i;
    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
        j += 1;
    }
    if j < bytes.len() && bytes[j] == b'=' {
        j += 1;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
    }
    if j >= bytes.len() {
        return None;
    }
    Some((key, &line[j..]))
}

fn strip_quotes(s: &str) -> &str {
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        &s[1..s.len() - 1]
    } else {
        s
    }
}

pub fn discover_ssh_config() -> Vec<SshConfigDiscoveryEntry> {
    let Some(home) = home_dir() else {
        return Vec::new();
    };
    let path = home.join(".ssh").join("config");
    let Ok(content) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    parse_ssh_config(&content)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Semver {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<String>,
}

fn parse_semver(raw: &str) -> Option<Semver> {
    let cleaned = raw.trim().trim_start_matches(['v', 'V']);
    let without_build = cleaned.split('+').next()?;
    let (core, pre_part) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    let mut nums = core.split('.');
    let major = nums.next()?.parse::<u64>().ok()?;
    let minor = nums.next()?.parse::<u64>().ok()?;
    let patch = nums.next()?.parse::<u64>().ok()?;
    if nums.next().is_some() {
        return None;
    }
    let pre = pre_part
        .filter(|p| !p.is_empty())
        .map(|p| p.split('.').map(str::to_owned).collect())
        .unwrap_or_default();
    Some(Semver {
        major,
        minor,
        patch,
        pre,
    })
}

pub fn compare_semver(a: &str, b: &str) -> Option<std::cmp::Ordering> {
    use std::cmp::Ordering;
    let va = parse_semver(a)?;
    let vb = parse_semver(b)?;
    let core_ord = (va.major, va.minor, va.patch).cmp(&(vb.major, vb.minor, vb.patch));
    if core_ord != Ordering::Equal {
        return Some(core_ord);
    }
    match (va.pre.is_empty(), vb.pre.is_empty()) {
        (true, true) => Some(Ordering::Equal),
        (true, false) => Some(Ordering::Greater),
        (false, true) => Some(Ordering::Less),
        (false, false) => {
            for (pa, pb) in va.pre.iter().zip(vb.pre.iter()) {
                let ord = match (pa.parse::<u64>(), pb.parse::<u64>()) {
                    (Ok(na), Ok(nb)) => na.cmp(&nb),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    (Err(_), Err(_)) => pa.cmp(pb),
                };
                if ord != Ordering::Equal {
                    return Some(ord);
                }
            }
            Some(va.pre.len().cmp(&vb.pre.len()))
        }
    }
}

fn map_remote_operation_state(status: &str) -> Option<SshBackgroundUpdateState> {
    match status.trim().to_ascii_lowercase().as_str() {
        "checking" => Some(SshBackgroundUpdateState::Checking),
        "running" | "downloading" | "installing" | "preparing" => {
            Some(SshBackgroundUpdateState::Running)
        }
        "restarting" => Some(SshBackgroundUpdateState::Restarting),
        "succeeded" | "completed" | "done" => Some(SshBackgroundUpdateState::Succeeded),
        "failed" | "error" => Some(SshBackgroundUpdateState::Failed),
        _ => None,
    }
}

fn classify_update_method(update_body: Option<&Value>, supported: bool) -> String {
    if let Some(body) = update_body {
        let candidates = [
            body.get("method").and_then(Value::as_str),
            body.get("installMethod").and_then(Value::as_str),
            body.get("update")
                .and_then(|u| u.get("method").or_else(|| u.get("kind")))
                .and_then(Value::as_str),
            body.get("operation")
                .and_then(|o| o.get("method").or_else(|| o.get("kind")))
                .and_then(Value::as_str),
            body.get("host").and_then(Value::as_str),
        ];
        for cand in candidates.into_iter().flatten() {
            let lower = cand.trim().to_ascii_lowercase();
            if lower.contains("portable")
                || lower.contains("self-contained")
                || lower.contains("download_release")
            {
                return "portable".to_owned();
            }
            if lower == "npm" || lower.contains("npm") {
                return "npm".to_owned();
            }
            if lower == "host-update" {
                return "host-update".to_owned();
            }
        }
        if supported {
            return "host-update".to_owned();
        }
    }
    if supported {
        "host-update".to_owned()
    } else {
        "none".to_owned()
    }
}

pub fn parse_host_update_check(
    health_body: Option<&Value>,
    update_body: Option<&Value>,
    endpoint: Option<&str>,
) -> ParsedHostUpdateCheck {
    let is_placeholder_version = |v: &str| {
        let trimmed = v.trim().trim_start_matches(['v', 'V']);
        trimmed.is_empty() || trimmed == "0.0.0"
    };
    let remote_version = update_body
        .and_then(|b| {
            b.get("currentVersion")
                .or_else(|| b.get("remoteVersion"))
                .or_else(|| b.get("version"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !is_placeholder_version(s))
        .or_else(|| {
            health_body.and_then(|h| {
                h.get("version")
                    .or_else(|| h.get("yuriVersion"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !is_placeholder_version(s))
            })
        })
        .map(str::to_owned);

    let update_obj = update_body.and_then(|b| b.get("update")).filter(|v| v.is_object());
    let plan_id = update_obj
        .and_then(|u| u.get("planId").and_then(Value::as_str))
        .or_else(|| update_body.and_then(|b| b.get("planId").and_then(Value::as_str)))
        .map(str::to_owned);

    let target_version = update_obj
        .and_then(|u| u.get("version").and_then(Value::as_str))
        .or_else(|| {
            update_body.and_then(|b| {
                b.get("targetVersion")
                    .or_else(|| b.get("latestVersion"))
                    .and_then(Value::as_str)
            })
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let channel = update_body
        .and_then(|b| b.get("channel").and_then(Value::as_str))
        .map(str::to_owned)
        .or_else(|| {
            remote_version.as_deref().map(|v| {
                if v.contains('-') {
                    "beta".to_owned()
                } else {
                    "stable".to_owned()
                }
            })
        });

    let explicit_supported = update_body.and_then(|b| b.get("supported").and_then(Value::as_bool));
    let hinted_method = classify_update_method(update_body, true);
    let supported = match explicit_supported {
        Some(v) => v,
        None => {
            update_body.is_some()
                && (update_obj.is_some()
                    || matches!(hinted_method.as_str(), "portable" | "npm" | "host-update"))
        }
    };
    let method = classify_update_method(update_body, supported);

    let reason = update_body
        .and_then(|b| {
            b.get("reason")
                .or_else(|| b.get("checkError"))
                .and_then(Value::as_str)
        })
        .map(sanitize_log_line)
        .filter(|s| !s.is_empty());

    let explicit_available = update_body.and_then(|b| {
        b.get("updateAvailable")
            .or_else(|| b.get("available"))
            .and_then(Value::as_bool)
    });

    let update_available = match (remote_version.as_deref(), target_version.as_deref()) {
        (Some(rem), Some(tgt)) => match compare_semver(tgt, rem) {
            Some(std::cmp::Ordering::Greater) => true,
            Some(_) => false,
            None => tgt != rem && explicit_available.unwrap_or(true),
        },
        (None, Some(_)) => explicit_available.unwrap_or(true),
        _ => explicit_available.unwrap_or(false),
    };

    let remote_operation = update_body
        .and_then(|b| b.get("operation"))
        .and_then(|op| {
            let state = op
                .get("status")
                .or_else(|| op.get("state"))
                .and_then(Value::as_str)
                .and_then(map_remote_operation_state)?;
            let to = op
                .get("version")
                .or_else(|| op.get("to"))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| target_version.clone());
            let progress = op.get("progress").and_then(Value::as_f64);
            let err = op
                .get("error")
                .and_then(Value::as_str)
                .map(sanitize_log_line)
                .filter(|s| !s.is_empty());
            let op_method = if method == "none" {
                None
            } else {
                Some(method.clone())
            };
            Some(SshBackgroundUpdate {
                state,
                from: remote_version.clone(),
                to,
                method: op_method,
                progress,
                error: err,
            })
        });

    ParsedHostUpdateCheck {
        remote_version,
        target_version,
        update_available,
        method,
        supported,
        reason,
        channel,
        plan_id,
        endpoint: endpoint.map(str::to_owned),
        remote_operation,
    }
}

fn allocate_loopback_port() -> Result<u16, String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("allocate_port_failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("allocate_port_failed: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

fn make_ssh_agent(timeout_secs: u64) -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_connect(Some(Duration::from_secs(timeout_secs.min(5))))
        .timeout_global(Some(Duration::from_secs(timeout_secs)))
        .build()
        .into()
}

fn http_get_json(url: &str, token: &str, timeout_secs: u64) -> Result<(u16, Option<Value>), String> {
    let agent = make_ssh_agent(timeout_secs);
    let mut req = agent.get(url).header("accept", "application/json");
    if !token.is_empty() {
        req = req.header("authorization", &format!("Bearer {token}"));
    }
    let mut resp = req.call().map_err(|e| sanitize_log_line(&e.to_string()))?;
    let status = resp.status().as_u16();
    let text = resp.body_mut().read_to_string().unwrap_or_default();
    let body = serde_json::from_str::<Value>(&text).ok();
    Ok((status, body))
}

fn latest_host_release<'a>(versions: impl Iterator<Item = &'a str>, channel: &str) -> Option<&'a str> {
    versions
        .filter(|v| is_valid_release_version(v) && compare_semver(v, v).is_some())
        .filter(|v| channel == "beta" || !v.contains('-'))
        .max_by(|a, b| compare_semver(a, b).expect("validated release versions"))
}

fn portable_release_version<'a>(release: &'a Value, arch: &str) -> Option<&'a str> {
    if release.get("draft").and_then(Value::as_bool) != Some(false) {
        return None;
    }
    let version = release.get("tag_name")?.as_str()?.strip_prefix('v')?;
    let archive = format!("yuri-{version}-linux-{arch}.tar.gz");
    let checksum = format!("{archive}.sha256");
    let assets = release.get("assets")?.as_array()?;
    let uploaded = |name: &str| {
        assets.iter().any(|asset| {
            asset.get("name").and_then(Value::as_str) == Some(name)
                && asset.get("state").and_then(Value::as_str) == Some("uploaded")
        })
    };
    (uploaded(&archive) && uploaded(&checksum)).then_some(version)
}

fn read_host_release_metadata(url: &str) -> Result<Value, String> {
    match http_get_json(url, "", 8) {
        Ok((200, Some(body))) => Ok(body),
        _ => Err("ssh_host_release_check_failed".to_owned()),
    }
}

fn discover_ssh_host_release(
    config: &SshHostConfig,
    channel: &str,
    read_metadata: impl Fn(&str) -> Result<Value, String>,
) -> Result<(&'static str, Option<String>), String> {
    let platform = match config.install_method.as_deref() {
        Some("npm" | "bun") => "npm".to_owned(),
        _ => run_ssh_exec_script(
            config,
            r#"
if [ -x "$HOME/.local/share/yuri/current/yuri" ]; then
  printf '%s:%s\n' "$(uname -s)" "$(uname -m)"
else
  printf 'npm\n'
fi
"#,
        )?,
    };
    if platform == "npm" {
        let tags = read_metadata("https://registry.npmjs.org/-/package/@yuriai/web/dist-tags")?;
        let keys: &[&str] = if channel == "beta" {
            &["latest", "beta"]
        } else {
            &["latest"]
        };
        let versions = keys.iter().filter_map(|&key| tags.get(key)?.as_str());
        let version = latest_host_release(versions, channel)
            .ok_or_else(|| "ssh_host_release_check_failed".to_owned())?;
        return Ok(("npm", Some(version.to_owned())));
    }
    let arch = match platform.as_str() {
        "Linux:x86_64" => "x64",
        "Linux:aarch64" | "Linux:arm64" => "arm64",
        _ => return Err("ssh_host_portable_platform_unsupported".to_owned()),
    };
    Ok((
        "portable",
        discover_portable_host_release(arch, channel, read_metadata)?,
    ))
}

fn discover_portable_host_release(
    arch: &str,
    channel: &str,
    read_metadata: impl Fn(&str) -> Result<Value, String>,
) -> Result<Option<String>, String> {
    const PAGE_SIZE: usize = 100;
    let mut page = 1;
    loop {
        let metadata = read_metadata(&format!(
            "https://api.github.com/repos/yee94/yuri/releases?per_page={PAGE_SIZE}&page={page}"
        ))?;
        let releases = metadata
            .as_array()
            .ok_or_else(|| "ssh_host_release_check_failed".to_owned())?;
        let versions = releases
            .iter()
            .filter_map(|release| portable_release_version(release, arch));
        if let Some(version) = latest_host_release(versions, channel) {
            return Ok(Some(version.to_owned()));
        }
        if releases.len() < PAGE_SIZE {
            return Ok(None);
        }
        page += 1;
    }
}

fn http_post_json(
    url: &str,
    token: &str,
    payload: &Value,
    timeout_secs: u64,
) -> Result<(u16, Option<Value>), String> {
    let agent = make_ssh_agent(timeout_secs);
    let mut req = agent
        .post(url)
        .header("accept", "application/json")
        .header("content-type", "application/json");
    if !token.is_empty() {
        req = req.header("authorization", &format!("Bearer {token}"));
    }
    let bytes = serde_json::to_vec(payload).map_err(|e| format!("encode_failed: {e}"))?;
    let mut resp = req
        .send(bytes.as_slice())
        .map_err(|e| sanitize_log_line(&e.to_string()))?;
    let status = resp.status().as_u16();
    let text = resp.body_mut().read_to_string().unwrap_or_default();
    let body = serde_json::from_str::<Value>(&text).ok();
    Ok((status, body))
}

fn exchange_password_for_token(probe_url: &str, pwd: &str, managed_ssh: bool) -> Result<String, String> {
    let login_payload = json!({
        "password": pwd,
        "issueClientToken": true,
        "trustDevice": true,
        "managedSsh": managed_ssh,
        "clientKind": "desktop",
        "clientLabel": format!("Yuri Native {}", crate::os::platform_name()),
        "devicePlatform": crate::os::platform_name(),
        "dedupeKey": format!("yuri-nsh-desktop-{}", crate::os::platform_name()),
        "appVersion": env!("CARGO_PKG_VERSION"),
    });
    for auth_path in ["/auth/session", "/auth/login"] {
        match http_post_json(&format!("{probe_url}{auth_path}"), "", &login_payload, 10) {
            Ok((200, Some(body))) => {
                if let Some(cred) = body
                    .get("clientToken")
                    .or_else(|| body.get("token"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Ok(cred.to_owned());
                }
            }
            Ok((404, _)) => continue,
            Ok((401 | 403, _)) => return Err("unlock_failed".to_owned()),
            _ => {}
        }
    }
    Err("unlock_failed".to_owned())
}

fn probe_and_authenticate_tunnel<F>(
    probe_url: &str,
    password: Option<&str>,
    candidate_tokens: &[String],
    fetch_managed_password: F,
) -> Result<(String, Option<String>), String>
where
    F: FnOnce() -> Option<String>,
{
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut health_body: Option<Value> = None;
    let mut last_err = "ssh_health_probe_failed".to_owned();
    while Instant::now() < deadline {
        match http_get_json(&format!("{probe_url}/health"), "", 3) {
            Ok((200, body)) => {
                health_body = body;
                break;
            }
            Ok((status, _)) => {
                last_err = format!("health_http_{status}");
            }
            Err(e) => {
                last_err = e;
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    if health_body.is_none() {
        return Err(last_err);
    }
    let remote_version = health_body
        .as_ref()
        .and_then(|b| {
            b.get("version")
                .or_else(|| b.get("yuriVersion"))
                .and_then(Value::as_str)
        })
        .map(str::to_owned);

    if let Some(pwd) = password.filter(|p| !p.is_empty()) {
        let token = exchange_password_for_token(probe_url, pwd, false)?;
        return match http_get_json(&format!("{probe_url}/api/config/settings"), &token, 8) {
            Ok((200, _)) => Ok((token, remote_version)),
            Ok((401 | 403, _)) => Err("auth_required".to_owned()),
            Ok((status, _)) => Err(format!("probe_http_{status}")),
            Err(e) => Err(e),
        };
    }

    let mut tokens_to_try: Vec<&str> = Vec::new();
    for tok in candidate_tokens {
        let trimmed = tok.trim();
        if !trimmed.is_empty() && !tokens_to_try.contains(&trimmed) {
            tokens_to_try.push(trimmed);
        }
    }
    if tokens_to_try.is_empty() {
        tokens_to_try.push("");
    }

    let mut saw_auth_error = false;
    for tok in tokens_to_try {
        match http_get_json(&format!("{probe_url}/api/config/settings"), tok, 8) {
            Ok((200, _)) => return Ok((tok.to_owned(), remote_version)),
            Ok((401 | 403, _)) => {
                saw_auth_error = true;
            }
            Ok((status, _)) => return Err(format!("probe_http_{status}")),
            Err(e) => return Err(e),
        }
    }

    if saw_auth_error
        && let Some(managed_pwd) = fetch_managed_password().filter(|p| !p.is_empty())
        && let Ok(minted) = exchange_password_for_token(probe_url, &managed_pwd, true)
    {
        return match http_get_json(&format!("{probe_url}/api/config/settings"), &minted, 8) {
            Ok((200, _)) => Ok((minted, remote_version)),
            Ok((401 | 403, _)) => Err("auth_required".to_owned()),
            Ok((status, _)) => Err(format!("probe_http_{status}")),
            Err(e) => Err(e),
        };
    }

    Err("auth_required".to_owned())
}

fn fetch_remote_health_and_update(
    local_url: &str,
    token: &str,
    channel: Option<&str>,
    preferred_endpoint: Option<&str>,
) -> Result<(Option<Value>, Option<Value>, Option<String>), String> {
    let base = local_url.trim_end_matches('/');
    let (health_status, health_body) = http_get_json(&format!("{base}/health"), token, 6)?;
    if health_status != 200 {
        return Err(format!("health_http_{health_status}"));
    }

    let query = match channel.map(str::trim).filter(|c| *c == "stable" || *c == "beta") {
        Some(ch) => format!("?channel={ch}"),
        None => String::new(),
    };

    let mut endpoints = Vec::new();
    if let Some(pref) = preferred_endpoint {
        endpoints.push(pref);
    }
    for ep in ["/api/yuri/host-update", "/api/system/update"] {
        if !endpoints.contains(&ep) {
            endpoints.push(ep);
        }
    }

    for ep in endpoints {
        let url = format!("{base}{ep}{query}");
        match http_get_json(&url, token, 10) {
            Ok((200 | 502, Some(body))) => {
                return Ok((health_body, Some(body), Some(ep.to_owned())));
            }
            Ok((404 | 405, _)) => continue,
            Ok((501, body)) => {
                return Ok((health_body, body, Some(ep.to_owned())));
            }
            Ok((status, body)) => {
                if body.is_some() {
                    return Ok((health_body, body, Some(ep.to_owned())));
                }
                return Err(format!("update_check_http_{status}"));
            }
            Err(_) => continue,
        }
    }

    Ok((health_body, None, None))
}

fn spawn_ssh_process(args: &[String]) -> Result<Child, String> {
    let mut cmd = Command::new("ssh");
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn().map_err(|e| format!("ssh_spawn_failed: {e}"))
}

fn run_ssh_exec_script_with_stdin(
    cfg: &SshHostConfig,
    remote_cmd: &str,
    stdin_payload: Option<&str>,
) -> Result<String, String> {
    let args = build_ssh_exec_args(cfg, remote_cmd)?;
    let mut cmd = Command::new("ssh");
    cmd.args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if stdin_payload.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("ssh_exec_failed: {}", sanitize_log_line(&e.to_string())))?;
    if let Some(payload) = stdin_payload
        && let Some(mut stdin) = child.stdin.take()
    {
        use std::io::Write;
        let _ = stdin.write_all(payload.as_bytes());
        let _ = stdin.write_all(b"\n");
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("ssh_exec_failed: {}", sanitize_log_line(&e.to_string())))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if !output.status.success() {
        return Err(extract_ssh_error_detail(
            &stderr,
            &stdout,
            output.status.code(),
        ));
    }
    Ok(sanitize_log_line(&stdout))
}

fn run_ssh_exec_script(cfg: &SshHostConfig, remote_cmd: &str) -> Result<String, String> {
    run_ssh_exec_script_with_stdin(cfg, remote_cmd, None)
}

pub fn is_valid_release_version(version: &str) -> bool {
    let trimmed = version.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return false;
    }
    let Some((core, pre)) = trimmed
        .split_once('-')
        .map(|(c, p)| (c, Some(p)))
        .or(Some((trimmed, None)))
    else {
        return false;
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 || parts.iter().any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    if let Some(pre) = pre {
        if pre.is_empty() {
            return false;
        }
        if !pre
            .split('.')
            .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
        {
            return false;
        }
    }
    true
}

const REMOTE_BUN_HELPERS: &str = r#"find_bun_bin() {
  if [ -x "$HOME/.local/share/yuri/current/runtime/bun" ]; then
    printf '%s\n' "$HOME/.local/share/yuri/current/runtime/bun"
    return 0
  fi
  if [ -n "${BUN_INSTALL:-}" ] && [ -x "$BUN_INSTALL/bin/bun" ]; then
    printf '%s\n' "$BUN_INSTALL/bin/bun"
    return 0
  fi
  if [ -x "$HOME/.bun/bin/bun" ]; then
    printf '%s\n' "$HOME/.bun/bin/bun"
    return 0
  fi
  command -v bun 2>/dev/null || true
}

ensure_bun_bin() {
  _eb_bun="$(find_bun_bin)"
  if [ -n "$_eb_bun" ] && [ -x "$_eb_bun" ]; then
    printf '%s\n' "$_eb_bun"
    return 0
  fi
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 180 https://bun.sh/install | bash >/dev/null 2>&1 || true
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --https-only --timeout=180 https://bun.sh/install | bash >/dev/null 2>&1 || true
  fi
  export PATH="$HOME/.bun/bin:$PATH"
  if [ -n "${BUN_INSTALL:-}" ] && [ -d "$BUN_INSTALL/bin" ]; then
    export PATH="$BUN_INSTALL/bin:$PATH"
  fi
  _eb_bun="$(find_bun_bin)"
  if [ -n "$_eb_bun" ] && [ -x "$_eb_bun" ]; then
    printf '%s\n' "$_eb_bun"
    return 0
  fi
  return 1
}

find_portable_yuri_bin() {
  if [ -x "$HOME/.local/share/yuri/current/yuri" ]; then
    printf '%s\n' "$HOME/.local/share/yuri/current/yuri"
    return 0
  fi
  return 1
}

find_bun_yuri_bin() {
  _fby_bun="${YURI_BUN_BINARY:-$(find_bun_bin)}"
  if [ -n "$_fby_bun" ] && [ -x "$_fby_bun" ]; then
    _fby_dir="$("$_fby_bun" pm bin -g 2>/dev/null | head -n 1 | tr -d '\r\n' || true)"
    if [ -n "$_fby_dir" ] && [ -x "$_fby_dir/yuri" ]; then
      printf '%s\n' "$_fby_dir/yuri"
      return 0
    fi
  fi
  if [ -n "${BUN_INSTALL:-}" ] && [ -x "$BUN_INSTALL/bin/yuri" ]; then
    printf '%s\n' "$BUN_INSTALL/bin/yuri"
    return 0
  fi
  if [ -x "$HOME/.bun/bin/yuri" ]; then
    printf '%s\n' "$HOME/.bun/bin/yuri"
    return 0
  fi
  return 1
}

find_npm_yuri_bin() {
  if command -v npm >/dev/null 2>&1; then
    _fny_prefix="$(npm prefix -g 2>/dev/null | head -n 1 | tr -d '\r\n' || true)"
    if [ -n "$_fny_prefix" ] && [ -x "$_fny_prefix/bin/yuri" ]; then
      printf '%s\n' "$_fny_prefix/bin/yuri"
      return 0
    fi
  fi
  for _fny_dir in "$HOME/.npm/node_modules/bin" "$HOME/.npm-global/bin" "$HOME/.volta/bin"; do
    if [ -x "$_fny_dir/yuri" ]; then
      printf '%s\n' "$_fny_dir/yuri"
      return 0
    fi
  done
  return 1
}

resolve_yuri_bin() {
  _ryb_pref="${1:-auto}"
  _ryb_strict="${2:-}"
  hash -r 2>/dev/null || true
  _ryb_found=""
  case "$_ryb_pref" in
    portable) _ryb_found="$(find_portable_yuri_bin || true)" ;;
    bun)      _ryb_found="$(find_bun_yuri_bin || true)" ;;
    npm)      _ryb_found="$(find_npm_yuri_bin || true)" ;;
  esac
  if [ -n "$_ryb_found" ] && [ -x "$_ryb_found" ]; then
    printf '%s\n' "$_ryb_found"
    return 0
  fi
  if [ "$_ryb_strict" = "strict" ] && [ "$_ryb_pref" != "auto" ]; then
    return 0
  fi
  _ryb_found="$(find_portable_yuri_bin || true)"
  if [ -n "$_ryb_found" ] && [ -x "$_ryb_found" ]; then
    printf '%s\n' "$_ryb_found"
    return 0
  fi
  _ryb_found="$(find_bun_yuri_bin || true)"
  if [ -n "$_ryb_found" ] && [ -x "$_ryb_found" ]; then
    printf '%s\n' "$_ryb_found"
    return 0
  fi
  _ryb_found="$(find_npm_yuri_bin || true)"
  if [ -n "$_ryb_found" ] && [ -x "$_ryb_found" ]; then
    printf '%s\n' "$_ryb_found"
    return 0
  fi
  command -v yuri 2>/dev/null || true
}

run_yuri_cmd() {
  _ryc_bin="$1"
  shift
  if [ "$_ryc_bin" = "$HOME/.local/share/yuri/current/yuri" ]; then
    "$_ryc_bin" "$@"
    return $?
  fi
  _ryc_use_bun=0
  case "$_ryc_bin" in
    *.js|*.mjs|*.cjs) _ryc_use_bun=1 ;;
    *)
      _ryc_shebang="$(LC_ALL=C dd if="$_ryc_bin" bs=128 count=1 2>/dev/null | tr -d '\0' | head -n 1 || true)"
      case "$_ryc_shebang" in
        '#!'*node*|'#!'*bun*) _ryc_use_bun=1 ;;
      esac
      ;;
  esac
  if [ "$_ryc_use_bun" = "1" ]; then
    _ryc_bun="${YURI_BUN_BINARY:-$(find_bun_bin)}"
    if [ -n "$_ryc_bun" ] && [ -x "$_ryc_bun" ]; then
      YURI_BUN_BINARY="$_ryc_bun" "$_ryc_bun" "$_ryc_bin" "$@"
      return $?
    fi
  fi
  "$_ryc_bin" "$@"
}"#;

fn normalize_ssh_install_pref(preferred_method: Option<&str>) -> &'static str {
    match preferred_method
        .map(|s| s.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("download_release" | "portable") => "portable",
        Some("bun") => "bun",
        Some("npm") => "npm",
        _ => "auto",
    }
}

fn parse_ssh_install_output(stdout: &str) -> (Option<String>, Option<String>) {
    let mut version: Option<String> = None;
    let mut method: Option<String> = None;
    let mut fallback_line: Option<String> = None;
    for raw in stdout.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("yuri_installed_method:") {
            let m = rest.trim();
            if matches!(m, "portable" | "bun" | "npm") {
                method = Some(m.to_owned());
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("yuri_installed_version:") {
            let v = rest.trim();
            if !v.is_empty() {
                version = Some(v.to_owned());
            }
            continue;
        }
        fallback_line = Some(line.to_owned());
    }
    (version.or(fallback_line), method)
}

/// Builds a remote shell script that installs/upgrades Yuri while the existing daemon stays live.
/// Supports portable Linux releases (Bun + Rust, atomic `current` symlink switch) as well as `bun`
/// (preferred) and `npm` global installs.
pub fn build_ssh_install_script(
    target_version: Option<&str>,
    preferred_method: Option<&str>,
) -> Result<String, String> {
    let version = match target_version.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => {
            let clean = v.strip_prefix('v').unwrap_or(v);
            if !is_valid_release_version(clean) {
                return Err("invalid_target_version".to_owned());
            }
            Some(clean.to_owned())
        }
        None => None,
    };
    let pref = normalize_ssh_install_pref(preferred_method);
    let pkg_spec = match version.as_deref() {
        Some(v) => format!("@yuriai/web@{v}"),
        None => "@yuriai/web@latest".to_owned(),
    };
    let ver_literal = version.as_deref().unwrap_or("");
    let script = format!(
        r#"set -eu
{REMOTE_SHELL_PATH_SETUP}
{REMOTE_BUN_HELPERS}
TARGET_VERSION='{ver_literal}'
PREF='{pref}'
PKG_SPEC='{pkg_spec}'
PORTABLE_DIR="$HOME/.local/share/yuri"

install_portable() {{
  _installer=""
  _tmp_installer=""
  if [ -x "$PORTABLE_DIR/current/install.sh" ]; then
    _installer="$PORTABLE_DIR/current/install.sh"
  elif [ "$(uname -s 2>/dev/null || true)" = "Linux" ]; then
    _tmp_installer="$(mktemp)"
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 60 \
        https://raw.githubusercontent.com/yee94/yuri/main/packages/web/bin/install-portable.sh -o "$_tmp_installer" 2>/dev/null || {{ rm -f "$_tmp_installer"; _tmp_installer=""; }}
    elif command -v wget >/dev/null 2>&1; then
      wget -q --https-only --timeout=60 \
        https://raw.githubusercontent.com/yee94/yuri/main/packages/web/bin/install-portable.sh -O "$_tmp_installer" 2>/dev/null || {{ rm -f "$_tmp_installer"; _tmp_installer=""; }}
    else
      rm -f "$_tmp_installer"
      _tmp_installer=""
    fi
    _installer="$_tmp_installer"
  fi
  [ -n "$_installer" ] || return 1
  if [ -n "$TARGET_VERSION" ]; then
    bash "$_installer" --version "$TARGET_VERSION" --install-dir "$PORTABLE_DIR" --no-link >&2
  else
    bash "$_installer" --install-dir "$PORTABLE_DIR" --no-link >&2
  fi
  _rc=$?
  [ -z "$_tmp_installer" ] || rm -f "$_tmp_installer"
  return $_rc
}}

install_bun() {{
  _bun="$(ensure_bun_bin || true)"
  [ -n "$_bun" ] && [ -x "$_bun" ] || return 1
  export YURI_BUN_BINARY="$_bun"
  ("$_bun" add -g "$PKG_SPEC" --trust || "$_bun" add -g "$PKG_SPEC" --trust --registry https://registry.npmjs.org/) >&2
}}

install_npm() {{
  command -v npm >/dev/null 2>&1 || return 1
  (npm install -g "$PKG_SPEC" --force || npm install -g "$PKG_SPEC" --force --registry=https://registry.npmjs.org/) >&2
}}

INSTALLED_METHOD=""
if [ "$PREF" = "portable" ]; then
  install_portable || exit 1
  INSTALLED_METHOD="portable"
elif [ "$PREF" = "auto" ] && [ -x "$PORTABLE_DIR/current/yuri" ]; then
  install_portable || exit 1
  INSTALLED_METHOD="portable"
elif [ "$PREF" = "auto" ] && [ "$(uname -s 2>/dev/null || true)" = "Linux" ]; then
  if install_portable; then INSTALLED_METHOD="portable"; fi
fi
if [ -z "$INSTALLED_METHOD" ]; then
  if [ "$PREF" = "npm" ]; then
    if install_npm; then
      INSTALLED_METHOD="npm"
    elif install_bun; then
      INSTALLED_METHOD="bun"
    fi
  else
    if install_bun; then
      INSTALLED_METHOD="bun"
    elif install_npm; then
      INSTALLED_METHOD="npm"
    fi
  fi
fi
if [ -z "$INSTALLED_METHOD" ]; then
  echo "ssh_upgrade_no_supported_installer" >&2
  exit 1
fi

YURI_BIN="$(resolve_yuri_bin "$INSTALLED_METHOD" strict)"
if [ -z "$YURI_BIN" ] || [ ! -x "$YURI_BIN" ]; then
  echo "ssh_upgrade_yuri_binary_missing:$INSTALLED_METHOD" >&2
  exit 1
fi
NEW_VER="$(run_yuri_cmd "$YURI_BIN" --version 2>/dev/null | head -n 1 | tr -d '\r\n' || true)"
if [ -n "$TARGET_VERSION" ] && [ "${{NEW_VER#v}}" != "$TARGET_VERSION" ]; then
  echo "ssh_upgrade_version_mismatch:${{NEW_VER:-unknown}} (expected=$TARGET_VERSION, method=$INSTALLED_METHOD, bin=$YURI_BIN)" >&2
  exit 1
fi
printf 'yuri_installed_method:%s\n' "$INSTALLED_METHOD"
printf 'yuri_installed_version:%s\n' "$NEW_VER"
printf '%s\n' "$NEW_VER"
"#
    );
    Ok(script)
}

/// Builds a remote shell script that gracefully restarts the managed Yuri daemon on the exact
/// same port, preserving `YURI_DATA_DIR`, `YURI_RUNTIME=ssh-remote`, bind host, and `uiPassword`
/// without printing any secrets to stdout/stderr. Prefers Bun over Node so PTY and Rust FFI stay active.
pub fn build_ssh_restart_script(
    remote_port: u16,
    preferred_method: Option<&str>,
) -> Result<String, String> {
    build_ssh_restart_script_with_mode(remote_port, false, preferred_method)
}

fn build_ssh_restart_script_with_mode(
    remote_port: u16,
    require_bun: bool,
    preferred_method: Option<&str>,
) -> Result<String, String> {
    if remote_port == 0 {
        return Err("invalid_remote_port".to_owned());
    }
    let require_bun_flag = if require_bun { "1" } else { "0" };
    let pref = normalize_ssh_install_pref(preferred_method);
    let script = format!(
        r#"set -eu
{REMOTE_SHELL_PATH_SETUP}
{REMOTE_BUN_HELPERS}
PORT='{remote_port}'
REQUIRE_BUN='{require_bun_flag}'
PREF='{pref}'
DATA_DIR="${{XDG_CONFIG_HOME:-$HOME/.config}}/yuri"
if [ ! -r "$DATA_DIR/run/yuri-$PORT.json" ] && [ -r "$HOME/.config/yuri/run/yuri-$PORT.json" ]; then
  DATA_DIR="$HOME/.config/yuri"
fi
export YURI_DATA_DIR="$DATA_DIR"
export YURI_RUNTIME="ssh-remote"

BUN_BIN="$(ensure_bun_bin || true)"
if [ -n "$BUN_BIN" ] && [ -x "$BUN_BIN" ]; then
  export YURI_BUN_BINARY="$BUN_BIN"
fi

YURI_BIN="$(resolve_yuri_bin "$PREF")"
if [ -z "$YURI_BIN" ] || [ ! -x "$YURI_BIN" ]; then
  echo "ssh_restart_yuri_binary_missing" >&2
  exit 1
fi

if [ -z "${{YURI_BUN_BINARY:-}}" ] && [ "$REQUIRE_BUN" = "1" ] && [ "$YURI_BIN" != "$HOME/.local/share/yuri/current/yuri" ]; then
  printf 'skipped:no_bun\n'
  exit 0
fi

BIND_HOST="127.0.0.1"
UI_PASS=""
API_ONLY=""
META_FILE="$DATA_DIR/run/yuri-$PORT.json"
run_js() {{
  if [ -n "${{YURI_BUN_BINARY:-}}" ] && [ -x "${{YURI_BUN_BINARY:-}}" ]; then
    "$YURI_BUN_BINARY" "$@"
  elif [ -x "$HOME/.local/share/yuri/current/runtime/bun" ]; then
    "$HOME/.local/share/yuri/current/runtime/bun" "$@"
  elif command -v bun >/dev/null 2>&1; then
    bun "$@"
  elif command -v node >/dev/null 2>&1; then
    node "$@"
  elif [ -x "$HOME/.local/share/yuri/current/runtime/node" ]; then
    LD_LIBRARY_PATH="$HOME/.local/share/yuri/current/runtime/lib${{LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}}" "$HOME/.local/share/yuri/current/runtime/node" "$@"
  else
    return 1
  fi
}}
if [ -r "$META_FILE" ]; then
  BIND_HOST="$(run_js -e 'const f=process.argv[1];try{{const d=JSON.parse(require("fs").readFileSync(f,"utf8"));if(typeof d.host==="string"&&d.host.trim())process.stdout.write(d.host.trim());}}catch{{}}' "$META_FILE" 2>/dev/null || true)"
  UI_PASS="$(run_js -e 'const f=process.argv[1];try{{const d=JSON.parse(require("fs").readFileSync(f,"utf8"));if(typeof d.uiPassword==="string"&&d.uiPassword.trim())process.stdout.write(d.uiPassword.trim());}}catch{{}}' "$META_FILE" 2>/dev/null || true)"
  API_ONLY="$(run_js -e 'const f=process.argv[1];try{{const d=JSON.parse(require("fs").readFileSync(f,"utf8"));if(d.apiOnly===true)process.stdout.write("1");}}catch{{}}' "$META_FILE" 2>/dev/null || true)"
fi
[ -n "$BIND_HOST" ] || BIND_HOST="127.0.0.1"

run_yuri_cmd "$YURI_BIN" stop --port "$PORT" --json >/dev/null 2>&1 || true

if [ -n "$UI_PASS" ]; then
  export YURI_UI_PASSWORD="$UI_PASS"
fi
if [ "$API_ONLY" = "1" ]; then
  run_yuri_cmd "$YURI_BIN" serve --port "$PORT" --host "$BIND_HOST" --api-only --json >/dev/null
else
  run_yuri_cmd "$YURI_BIN" serve --port "$PORT" --host "$BIND_HOST" --json >/dev/null
fi
printf 'restarted:%s\n' "$PORT"
"#
    );
    Ok(script)
}

/// Builds a remote shell script that ensures a managed Yuri daemon is installed and running
/// on the target SSH host using Bun + Rust (`gateway-native`), reading any ephemeral fallback
/// `uiPassword` from stdin (never CLI args). Outputs `started:<port>` on stdout without secrets.
pub fn build_ssh_bootstrap_start_script(
    preferred_port: Option<u16>,
    preferred_method: Option<&str>,
) -> String {
    let pref = normalize_ssh_install_pref(preferred_method);
    let port_literal = preferred_port
        .filter(|&p| p > 0)
        .map(|p| p.to_string())
        .unwrap_or_default();
    format!(
        r#"set -eu
IFS= read -r BOOTSTRAP_PASS || true
{REMOTE_SHELL_PATH_SETUP}
{REMOTE_BUN_HELPERS}
PREF='{pref}'
PKG_SPEC='@yuriai/web@latest'
PREFERRED_PORT='{port_literal}'
PORTABLE_DIR="$HOME/.local/share/yuri"
DATA_DIR="${{XDG_CONFIG_HOME:-$HOME/.config}}/yuri"
if [ ! -d "$DATA_DIR/run" ] && [ -d "$HOME/.config/yuri/run" ]; then
  DATA_DIR="$HOME/.config/yuri"
fi
export YURI_DATA_DIR="$DATA_DIR"
export YURI_RUNTIME="ssh-remote"

for d in "$DATA_DIR/run" "$HOME/.config/yuri/run"; do
  [ -d "$d" ] || continue
  if [ -n "$PREFERRED_PORT" ]; then
    if [ -r "$d/yuri-$PREFERRED_PORT.pid" ]; then
      p=$(cat "$d/yuri-$PREFERRED_PORT.pid" 2>/dev/null || true)
      if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
        printf 'started:%s\n' "$PREFERRED_PORT"
        exit 0
      fi
    fi
  else
    for f in $(ls -t "$d"/yuri-*.pid 2>/dev/null); do
      p=$(cat "$f" 2>/dev/null || true)
      if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
        existing_port=$(basename "$f" | sed -n 's/^yuri-\([0-9][0-9]*\)\.pid$/\1/p')
        if [ -n "$existing_port" ]; then
          printf 'started:%s\n' "$existing_port"
          exit 0
        fi
      fi
    done
  fi
done

YURI_BIN="$(resolve_yuri_bin "$PREF")"
if [ -z "$YURI_BIN" ] || [ ! -x "$YURI_BIN" ]; then
  INSTALLED_METHOD=""
  if [ "$PREF" = "portable" ] || [ "$PREF" = "auto" ]; then
    if [ -x "$PORTABLE_DIR/current/install.sh" ]; then
      if bash "$PORTABLE_DIR/current/install.sh" --install-dir "$PORTABLE_DIR" --no-link >&2; then
        INSTALLED_METHOD="portable"
      fi
    elif [ "$(uname -s 2>/dev/null || true)" = "Linux" ]; then
      _tmp_installer="$(mktemp)"
      if command -v curl >/dev/null 2>&1; then
        if curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 60 \
          https://raw.githubusercontent.com/yee94/yuri/main/packages/web/bin/install-portable.sh -o "$_tmp_installer" 2>/dev/null \
          && bash "$_tmp_installer" --install-dir "$PORTABLE_DIR" --no-link >&2; then
          INSTALLED_METHOD="portable"
        fi
      elif command -v wget >/dev/null 2>&1; then
        if wget -q --https-only --timeout=60 \
          https://raw.githubusercontent.com/yee94/yuri/main/packages/web/bin/install-portable.sh -O "$_tmp_installer" 2>/dev/null \
          && bash "$_tmp_installer" --install-dir "$PORTABLE_DIR" --no-link >&2; then
          INSTALLED_METHOD="portable"
        fi
      fi
      rm -f "$_tmp_installer"
    fi
  fi
  if [ -z "$INSTALLED_METHOD" ]; then
    _bun="$(ensure_bun_bin || true)"
    if [ -n "$_bun" ] && [ -x "$_bun" ]; then
      export YURI_BUN_BINARY="$_bun"
    fi
    if [ "$PREF" = "npm" ]; then
      if command -v npm >/dev/null 2>&1 && (npm install -g "$PKG_SPEC" --force || npm install -g "$PKG_SPEC" --force --registry=https://registry.npmjs.org/) >&2; then
        INSTALLED_METHOD="npm"
      elif [ -n "$_bun" ] && [ -x "$_bun" ] && ("$_bun" add -g "$PKG_SPEC" --trust || "$_bun" add -g "$PKG_SPEC" --trust --registry https://registry.npmjs.org/) >&2; then
        INSTALLED_METHOD="bun"
      fi
    else
      if [ -n "$_bun" ] && [ -x "$_bun" ] && ("$_bun" add -g "$PKG_SPEC" --trust || "$_bun" add -g "$PKG_SPEC" --trust --registry https://registry.npmjs.org/) >&2; then
        INSTALLED_METHOD="bun"
      elif command -v npm >/dev/null 2>&1 && (npm install -g "$PKG_SPEC" --force || npm install -g "$PKG_SPEC" --force --registry=https://registry.npmjs.org/) >&2; then
        INSTALLED_METHOD="npm"
      fi
    fi
  fi
  YURI_BIN="$(resolve_yuri_bin "${{INSTALLED_METHOD:-$PREF}}")"
fi

if [ -z "$YURI_BIN" ] || [ ! -x "$YURI_BIN" ]; then
  echo "ssh_bootstrap_yuri_binary_missing" >&2
  exit 1
fi

BUN_BIN="$(ensure_bun_bin || true)"
if [ -n "$BUN_BIN" ] && [ -x "$BUN_BIN" ]; then
  export YURI_BUN_BINARY="$BUN_BIN"
fi

PORT="$PREFERRED_PORT"
if [ -z "$PORT" ]; then
  for d in "$DATA_DIR/run" "$HOME/.config/yuri/run"; do
    [ -d "$d" ] || continue
    for f in $(ls -t "$d"/yuri-*.json 2>/dev/null); do
      cand=$(basename "$f" | sed -n 's/^yuri-\([0-9][0-9]*\)\.json$/\1/p')
      if [ -n "$cand" ]; then
        PORT="$cand"
        break
      fi
    done
    [ -n "$PORT" ] && break
  done
fi
[ -n "$PORT" ] || PORT='{DEFAULT_REMOTE_PORT}'

UI_PASS=""
META_FILE="$DATA_DIR/run/yuri-$PORT.json"
run_js() {{
  if [ -n "${{YURI_BUN_BINARY:-}}" ] && [ -x "${{YURI_BUN_BINARY:-}}" ]; then
    "$YURI_BUN_BINARY" "$@"
  elif [ -x "$PORTABLE_DIR/current/runtime/bun" ]; then
    "$PORTABLE_DIR/current/runtime/bun" "$@"
  elif command -v bun >/dev/null 2>&1; then
    bun "$@"
  elif command -v node >/dev/null 2>&1; then
    node "$@"
  elif [ -x "$PORTABLE_DIR/current/runtime/node" ]; then
    LD_LIBRARY_PATH="$PORTABLE_DIR/current/runtime/lib${{LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}}" "$PORTABLE_DIR/current/runtime/node" "$@"
  else
    return 1
  fi
}}
if [ -r "$META_FILE" ]; then
  UI_PASS="$(run_js -e 'const f=process.argv[1];try{{const d=JSON.parse(require("fs").readFileSync(f,"utf8"));if(typeof d.uiPassword==="string"&&d.uiPassword.trim())process.stdout.write(d.uiPassword.trim());}}catch{{}}' "$META_FILE" 2>/dev/null || true)"
fi
if [ -z "$UI_PASS" ] && [ -n "$BOOTSTRAP_PASS" ]; then
  UI_PASS="$BOOTSTRAP_PASS"
fi
if [ -n "$UI_PASS" ]; then
  export YURI_UI_PASSWORD="$UI_PASS"
fi

run_yuri_cmd "$YURI_BIN" serve --port "$PORT" --host 127.0.0.1 --json >/dev/null
printf 'started:%s\n' "$PORT"
"#
    )
}

fn parse_bootstrap_started_port(stdout: &str) -> Option<u16> {
    stdout.lines().rev().find_map(|line| {
        let trimmed = line.trim();
        let rest = trimmed.strip_prefix("started:").unwrap_or(trimmed);
        rest.parse::<u16>().ok().filter(|&p| p > 0)
    })
}

pub(crate) fn legacy_settings_paths(app_data: &std::path::Path) -> Vec<PathBuf> {
    let mut paths = vec![
        app_data.join("yuri").join("settings.json"),
        app_data.join("settings.json"),
    ];
    let mut push_unique = |candidate: PathBuf| {
        if !paths.contains(&candidate) {
            paths.push(candidate);
        }
    };
    if let Some(home) = home_dir() {
        #[cfg(target_os = "macos")]
        {
            let app_support = home.join("Library").join("Application Support");
            for dir_name in ["Yuri", "Yuri Preview"] {
                push_unique(app_support.join(dir_name).join("yuri-data").join("settings.json"));
                push_unique(app_support.join(dir_name).join("settings.json"));
            }
        }
        #[cfg(target_os = "windows")]
        {
            if let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) {
                for dir_name in ["Yuri", "Yuri Preview"] {
                    push_unique(appdata.join(dir_name).join("yuri-data").join("settings.json"));
                    push_unique(appdata.join(dir_name).join("settings.json"));
                }
            }
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let xdg_data = std::env::var_os("XDG_DATA_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".local").join("share"));
            push_unique(xdg_data.join("yuri").join("settings.json"));
        }
        push_unique(home.join(".config").join("yuri").join("settings.json"));
    }
    paths
}

pub fn parse_legacy_electron_ssh_instances(raw: &Value) -> Vec<SshHostConfig> {
    let Some(items) = raw.get("desktopSshInstances").and_then(Value::as_array) else {
        return Vec::new();
    };
    let now = now_millis();
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for entry in items {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("");
        if id.is_empty() || !seen.insert(id.to_owned()) {
            continue;
        }
        let parsed = obj.get("sshParsed").and_then(Value::as_object);
        let destination = parsed
            .and_then(|p| p.get("destination"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("");
        if destination.is_empty() {
            continue;
        }
        let (user, host) = match destination.rsplit_once('@') {
            Some((u, h)) if !u.trim().is_empty() && !h.trim().is_empty() => {
                (Some(u.trim().to_owned()), h.trim().to_owned())
            }
            _ => (None, destination.to_owned()),
        };

        let mut port: Option<u16> = None;
        let mut identity_file: Option<String> = None;
        let mut proxy_jump: Option<String> = None;
        if let Some(args) = parsed
            .and_then(|p| p.get("args"))
            .and_then(Value::as_array)
        {
            let tokens: Vec<&str> = args
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            let mut idx = 0usize;
            while idx < tokens.len() {
                let tok = tokens[idx];
                if tok == "-p" && idx + 1 < tokens.len() {
                    if let Ok(p) = tokens[idx + 1].parse::<u16>()
                        && p > 0
                    {
                        port = Some(p);
                    }
                    idx += 2;
                } else if let Some(rest) = tok.strip_prefix("-p")
                    && !rest.is_empty()
                {
                    if let Ok(p) = rest.parse::<u16>()
                        && p > 0
                    {
                        port = Some(p);
                    }
                    idx += 1;
                } else if tok == "-i" && idx + 1 < tokens.len() {
                    identity_file = Some(tokens[idx + 1].to_owned());
                    idx += 2;
                } else if let Some(rest) = tok.strip_prefix("-i")
                    && !rest.is_empty()
                {
                    identity_file = Some(rest.to_owned());
                    idx += 1;
                } else if tok == "-J" && idx + 1 < tokens.len() {
                    proxy_jump = Some(tokens[idx + 1].to_owned());
                    idx += 2;
                } else if let Some(rest) = tok.strip_prefix("-J")
                    && !rest.is_empty()
                {
                    proxy_jump = Some(rest.to_owned());
                    idx += 1;
                } else {
                    idx += 1;
                }
            }
        }

        let remote_yuri = obj.get("remoteYuri").and_then(Value::as_object);
        let remote_port = obj
            .get("preferredRemotePort")
            .or_else(|| remote_yuri.and_then(|ry| ry.get("preferredPort")))
            .or_else(|| obj.get("remotePort"))
            .and_then(Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
            .filter(|&v| v > 0);
        let auto_upgrade = obj.get("autoUpgrade").and_then(Value::as_bool);
        let install_method = remote_yuri
            .and_then(|ry| ry.get("installMethod"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| matches!(*s, "download_release" | "portable" | "bun" | "npm"))
            .map(str::to_owned);
        let remote_mode = remote_yuri
            .and_then(|ry| ry.get("mode"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| matches!(*s, "managed" | "external"))
            .map(str::to_owned);
        let label = obj
            .get("nickname")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(destination)
            .to_owned();

        let cfg = SshHostConfig {
            id: id.to_owned(),
            label,
            host,
            user,
            port,
            identity_file,
            proxy_jump,
            remote_port,
            ssh_config_alias: None,
            auto_upgrade,
            install_method,
            remote_mode,
            created_at: now,
            updated_at: now,
        };
        if validate_ssh_host_config(&cfg).is_ok() {
            out.push(cfg);
        }
    }
    out
}

pub fn lookup_legacy_ssh_tokens_from_paths(id: &str, paths: &[PathBuf]) -> Vec<String> {
    let target = id.trim();
    if target.is_empty() {
        return Vec::new();
    }
    let mut entries: Vec<(std::time::SystemTime, usize, String)> = Vec::new();
    for (idx, path) in paths.iter().enumerate() {
        let Ok(raw) = std::fs::read_to_string(path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(hosts) = val.get("desktopHosts").and_then(Value::as_array) else {
            continue;
        };
        let mtime = std::fs::metadata(path)
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        for host in hosts {
            if host.get("id").and_then(Value::as_str).map(str::trim) != Some(target) {
                continue;
            }
            if let Some(tok) = host
                .get("clientToken")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                entries.push((mtime, idx, tok.to_owned()));
            }
        }
    }
    // Prefer tokens from the most recently updated settings file first while
    // keeping deterministic path order for equal timestamps.
    entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let mut deduped = Vec::new();
    for (_, _, tok) in entries {
        if !deduped.contains(&tok) {
            deduped.push(tok);
        }
    }
    deduped
}

pub fn lookup_legacy_ssh_tokens(id: &str) -> Vec<String> {
    lookup_legacy_ssh_tokens_from_paths(id, &legacy_settings_paths(&app_data_dir()))
}

#[cfg(test)]
pub fn lookup_legacy_ssh_token_from_paths(id: &str, paths: &[PathBuf]) -> Option<String> {
    lookup_legacy_ssh_tokens_from_paths(id, paths)
        .into_iter()
        .next()
}

impl SshManager {
    pub fn new(host_channel: HostChannel) -> Arc<Self> {
        let data_dir = app_data_dir();
        Self::new_with_legacy_import(
            Some(host_channel),
            data_dir.join("ssh-hosts.json"),
            &legacy_settings_paths(&data_dir),
        )
    }

    #[cfg(test)]
    pub fn new_with_path(host_channel: Option<HostChannel>, path: PathBuf) -> Arc<Self> {
        Self::new_with_legacy_import(host_channel, path, &[])
    }

    pub fn new_with_legacy_import(
        host_channel: Option<HostChannel>,
        path: PathBuf,
        legacy_paths: &[PathBuf],
    ) -> Arc<Self> {
        let file_existed = path.exists();
        let mut loaded = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<SshHostsFile>(&raw).ok())
            .unwrap_or_default();
        if !loaded.legacy_migrated && !legacy_paths.is_empty() {
            let mut seen_ids: std::collections::HashSet<String> =
                loaded.hosts.iter().map(|h| h.id.clone()).collect();
            let mut merged_any = false;
            let mut backfilled_meta = false;
            for candidate in legacy_paths {
                let Ok(raw) = std::fs::read_to_string(candidate) else {
                    continue;
                };
                let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                let migrated = parse_legacy_electron_ssh_instances(&val);
                for item in migrated {
                    if seen_ids.insert(item.id.clone()) {
                        loaded.hosts.push(item);
                        merged_any = true;
                    } else if let Some(existing) = loaded.hosts.iter_mut().find(|h| h.id == item.id) {
                        if existing.install_method.is_none() && item.install_method.is_some() {
                            existing.install_method = item.install_method;
                            backfilled_meta = true;
                        }
                        if existing.remote_mode.is_none() && item.remote_mode.is_some() {
                            existing.remote_mode = item.remote_mode;
                            backfilled_meta = true;
                        }
                    }
                }
            }
            if merged_any || backfilled_meta || file_existed {
                loaded.legacy_migrated = true;
                if let Ok(bytes) = serde_json::to_vec_pretty(&loaded) {
                    let _ = write_atomic_private(&path, &bytes);
                }
            }
        }
        let mut statuses = HashMap::new();
        for h in &loaded.hosts {
            statuses.insert(h.id.clone(), SshHostStatus::disconnected(&h.id));
        }
        Arc::new(Self {
            path,
            host_channel,
            on_credentials_refreshed: Mutex::new(None),
            on_unexpected_exit: Mutex::new(None),
            inner: Mutex::new(SshInner {
                hosts: loaded.hosts,
                statuses,
                logs: HashMap::new(),
                tunnels: HashMap::new(),
                upgrade_meta: HashMap::new(),
            }),
        })
    }

    pub fn set_credentials_refreshed_handler(&self, handler: CredentialsRefreshCallback) {
        let mut guard = self
            .on_credentials_refreshed
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(handler);
    }

    pub fn set_unexpected_exit_handler(&self, handler: UnexpectedExitCallback) {
        let mut guard = self
            .on_unexpected_exit
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(handler);
    }

    fn notify_unexpected_exit(&self, host_id: &str) {
        let handler = self
            .on_unexpected_exit
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(cb) = handler {
            cb(host_id.to_owned());
        }
    }

    pub fn is_disconnected(&self, id: &str) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .statuses
            .get(id)
            .is_none_or(|st| st.phase == SshConnectionPhase::Disconnected)
    }

    pub fn active_or_errored_host_ids(&self) -> Vec<String> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .statuses
            .iter()
            .filter(|(_, st)| st.phase != SshConnectionPhase::Disconnected)
            .map(|(id, _)| id.clone())
            .collect()
    }

    fn notify_credentials_refreshed(&self, cfg: &SshHostConfig, local_url: &str, token: &str) {
        let handler = self
            .on_credentials_refreshed
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(cb) = handler {
            cb(cfg, local_url, token);
        }
    }

    fn persist_hosts(&self, hosts: &[SshHostConfig]) -> Result<(), String> {
        let file = SshHostsFile {
            hosts: hosts.to_vec(),
            legacy_migrated: true,
        };
        let bytes =
            serde_json::to_vec_pretty(&file).map_err(|e| format!("serialize_failed: {e}"))?;
        write_atomic_private(&self.path, &bytes)
    }

    fn emit_status(&self, status: &SshHostStatus) {
        if let Some(ref ch) = self.host_channel
            && let Ok(val) = serde_json::to_value(status)
        {
            let _ = ch.send("desktop.ssh.status", val);
        }
    }

    fn append_log(&self, id: &str, line: &str) {
        let clean = sanitize_log_line(line);
        if clean.is_empty() {
            return;
        }
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let buf = guard.logs.entry(id.to_owned()).or_default();
        buf.push_back(clean);
        while buf.len() > MAX_LOG_LINES {
            buf.pop_front();
        }
    }

    fn update_status<F>(&self, id: &str, f: F) -> SshHostStatus
    where
        F: FnOnce(&mut SshHostStatus),
    {
        let status = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let entry = guard
                .statuses
                .entry(id.to_owned())
                .or_insert_with(|| SshHostStatus::disconnected(id));
            f(entry);
            entry.updated_at = now_millis();
            entry.clone()
        };
        self.emit_status(&status);
        status
    }

    pub fn list(&self) -> (Vec<SshHostConfig>, HashMap<String, SshHostStatus>) {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut statuses = HashMap::new();
        for h in &guard.hosts {
            let st = guard
                .statuses
                .get(&h.id)
                .cloned()
                .unwrap_or_else(|| SshHostStatus::disconnected(&h.id));
            statuses.insert(h.id.clone(), st);
        }
        (guard.hosts.clone(), statuses)
    }

    pub fn status(&self, id: Option<&str>) -> HashMap<String, SshHostStatus> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(target) = id.map(str::trim).filter(|s| !s.is_empty()) {
            let mut map = HashMap::new();
            let st = guard
                .statuses
                .get(target)
                .cloned()
                .unwrap_or_else(|| SshHostStatus::disconnected(target));
            map.insert(target.to_owned(), st);
            return map;
        }
        let mut map = HashMap::new();
        for h in &guard.hosts {
            let st = guard
                .statuses
                .get(&h.id)
                .cloned()
                .unwrap_or_else(|| SshHostStatus::disconnected(&h.id));
            map.insert(h.id.clone(), st);
        }
        map
    }

    pub fn logs(&self, id: &str) -> Vec<String> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .logs
            .get(id)
            .map(|q| q.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn get_host(&self, id: &str) -> Option<SshHostConfig> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.hosts.iter().find(|h| h.id == id).cloned()
    }

    /// Returns the loopback URL of an already-running, connected SSH tunnel for `id`,
    /// avoiding tearing down an active tunnel shared with open windows.
    pub fn active_connected_url(&self, id: &str) -> Option<String> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let st = guard.statuses.get(id)?;
        if st.phase != SshConnectionPhase::Connected {
            return None;
        }
        let tunnel = guard.tunnels.get(id)?;
        let alive = tunnel
            .child
            .lock()
            .ok()
            .and_then(|mut c| c.try_wait().ok())
            .is_some_and(|exit| exit.is_none());
        if !alive {
            return None;
        }
        st.local_url.clone().or_else(|| Some(tunnel.local_url.clone()))
    }

    /// Checks whether `id` has an active SSH tunnel whose local forwarded `/health`
    /// endpoint currently responds HTTP 200, returning `(host_config, status, local_url)`.
    pub async fn healthy_active_tunnel(
        self: &Arc<Self>,
        id: &str,
    ) -> Option<(SshHostConfig, SshHostStatus, String)> {
        let local_url = self.active_connected_url(id)?;
        let cfg = self.get_host(id)?;
        let probe_url = format!("{}/health", local_url.trim_end_matches('/'));
        let ok = tokio::task::spawn_blocking(move || {
            matches!(http_get_json(&probe_url, "", 2), Ok((200, _)))
        })
        .await
        .unwrap_or(false);
        if !ok {
            return None;
        }
        let status = self.status(Some(id)).remove(id)?;
        if status.phase != SshConnectionPhase::Connected {
            return None;
        }
        Some((cfg, status, local_url))
    }

    pub fn save_from_value(
        &self,
        raw: &Value,
    ) -> Result<(SshHostConfig, Vec<SshHostConfig>), String> {
        // Security invariant: SSH hosts must never carry relay configuration.
        for forbidden in ["relay", "relayUrl", "relayConfig"] {
            if raw.get(forbidden).is_some_and(|v| !v.is_null()) {
                return Err("ssh_relay_forbidden".to_owned());
            }
        }

        let host_raw = raw
            .get("host")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let req_id = raw
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let label_raw = raw
            .get("label")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let user = raw
            .get("user")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let port = match raw.get("port") {
            Some(Value::Number(n)) => {
                let p = n.as_u64().ok_or_else(|| "invalid_ssh_port".to_owned())?;
                if p == 0 || p > u16::MAX as u64 {
                    return Err("invalid_ssh_port".to_owned());
                }
                Some(p as u16)
            }
            Some(Value::Null) | None => None,
            _ => return Err("invalid_ssh_port".to_owned()),
        };
        let remote_port = match raw.get("remotePort") {
            Some(Value::Number(n)) => {
                let p = n.as_u64().ok_or_else(|| "invalid_remote_port".to_owned())?;
                if p == 0 || p > u16::MAX as u64 {
                    return Err("invalid_remote_port".to_owned());
                }
                Some(p as u16)
            }
            Some(Value::Null) | None => None,
            _ => return Err("invalid_remote_port".to_owned()),
        };
        let identity_file = raw
            .get("identityFile")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let proxy_jump = raw
            .get("proxyJump")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let ssh_config_alias = raw
            .get("sshConfigAlias")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let auto_upgrade = raw.get("autoUpgrade").and_then(Value::as_bool);

        let now = now_millis();
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let existing = req_id
            .as_deref()
            .and_then(|id| guard.hosts.iter().find(|h| h.id == id))
            .cloned();

        let id = existing
            .as_ref()
            .map(|e| e.id.clone())
            .or(req_id)
            .unwrap_or_else(random_uuid);
        let created_at = existing.as_ref().map(|e| e.created_at).unwrap_or(now);
        let label = label_raw
            .or_else(|| ssh_config_alias.clone())
            .unwrap_or_else(|| host_raw.clone());

        let cfg = SshHostConfig {
            id: id.clone(),
            label,
            host: host_raw,
            user,
            port: port.or(Some(DEFAULT_SSH_PORT)),
            identity_file,
            proxy_jump,
            remote_port: remote_port.or(Some(DEFAULT_REMOTE_PORT)),
            ssh_config_alias,
            auto_upgrade: auto_upgrade.or_else(|| existing.as_ref().and_then(|e| e.auto_upgrade)),
            install_method: existing.as_ref().and_then(|e| e.install_method.clone()),
            remote_mode: existing.as_ref().and_then(|e| e.remote_mode.clone()),
            created_at,
            updated_at: now,
        };
        validate_ssh_host_config(&cfg)?;

        if let Some(slot) = guard.hosts.iter_mut().find(|h| h.id == id) {
            *slot = cfg.clone();
        } else {
            guard.hosts.push(cfg.clone());
        }
        guard
            .statuses
            .entry(id.clone())
            .or_insert_with(|| SshHostStatus::disconnected(&id));
        let hosts_snapshot = guard.hosts.clone();
        self.persist_hosts(&hosts_snapshot)?;
        Ok((cfg, hosts_snapshot))
    }

    pub fn remove_host(&self, id: &str) -> Result<Vec<SshHostConfig>, String> {
        let _ = self.stop_tunnel_internal(id, true);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.hosts.retain(|h| h.id != id);
        guard.statuses.remove(id);
        guard.logs.remove(id);
        guard.upgrade_meta.remove(id);
        let hosts_snapshot = guard.hosts.clone();
        self.persist_hosts(&hosts_snapshot)?;
        Ok(hosts_snapshot)
    }

    fn stop_tunnel_internal(&self, id: &str, emit_disconnected: bool) -> SshHostStatus {
        let removed = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.tunnels.remove(id)
        };
        if let Some(tunnel) = removed {
            tunnel
                .intentional_stop
                .store(true, std::sync::atomic::Ordering::SeqCst);
            if let Ok(mut child) = tunnel.child.lock() {
                let _ = child.kill();
                let _ = child.wait();
            }
            self.append_log(
                id,
                &format!("SSH tunnel on 127.0.0.1:{} stopped", tunnel.local_port),
            );
        }
        if emit_disconnected {
            self.update_status(id, |st| {
                st.phase = SshConnectionPhase::Disconnected;
                st.local_port = None;
                st.local_url = None;
                st.connection_id = None;
                st.error = None;
            })
        } else {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .statuses
                .get(id)
                .cloned()
                .unwrap_or_else(|| SshHostStatus::disconnected(id))
        }
    }

    pub fn disconnect(&self, id: &str) -> SshHostStatus {
        self.stop_tunnel_internal(id, true)
    }

    pub fn shutdown_all(&self) {
        let tunnels: Vec<(String, ActiveTunnel)> = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.tunnels.drain().collect()
        };
        for (_, tunnel) in tunnels {
            tunnel
                .intentional_stop
                .store(true, std::sync::atomic::Ordering::SeqCst);
            if let Ok(mut child) = tunnel.child.lock() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    pub async fn establish_tunnel(
        self: &Arc<Self>,
        id: &str,
        password: Option<&str>,
        candidate_tokens: &[String],
    ) -> Result<(SshHostConfig, String, String, Option<String>), String> {
        let cfg = self
            .get_host(id)
            .ok_or_else(|| "ssh_host_not_found".to_owned())?;
        validate_ssh_host_config(&cfg)?;

        // Stop any previous tunnel for this host without touching other hosts.
        let _ = self.stop_tunnel_internal(id, false);

        self.update_status(id, |st| {
            st.phase = SshConnectionPhase::Connecting;
            st.error = None;
            st.local_port = None;
            st.local_url = None;
        });

        let is_external = cfg.remote_mode.as_deref() == Some("external");
        let mut bootstrap_password: Option<String> = None;
        let effective_remote_port = if is_external {
            cfg.remote_port.unwrap_or(DEFAULT_REMOTE_PORT)
        } else {
            let probe_cfg = cfg.clone();
            let preferred_port = cfg.remote_port;
            let detected = tokio::task::spawn_blocking(move || {
                detect_live_remote_yuri_port(&probe_cfg, preferred_port)
            })
            .await
            .map_err(|e| format!("ssh_probe_join: {e}"))
            .and_then(|r| r);

            match detected {
                Ok(Some(live_port)) => {
                    self.append_log(
                        id,
                        &format!("Detected running remote Yuri server on 127.0.0.1:{live_port}"),
                    );
                    live_port
                }
                Ok(None) => {
                    self.update_status(id, |st| {
                        st.phase = SshConnectionPhase::Bootstrapping;
                    });
                    self.append_log(
                        id,
                        "No live remote Yuri daemon found; initializing managed Yuri over SSH",
                    );
                    let script = build_ssh_bootstrap_start_script(
                        cfg.remote_port,
                        cfg.install_method.as_deref(),
                    );
                    let ephemeral_pass = format!(
                        "{}{}",
                        random_uuid().replace('-', ""),
                        random_uuid().replace('-', "")
                    );
                    let boot_cfg = cfg.clone();
                    let pass_for_stdin = ephemeral_pass.clone();
                    let boot_res = tokio::task::spawn_blocking(move || {
                        run_ssh_exec_script_with_stdin(&boot_cfg, &script, Some(&pass_for_stdin))
                    })
                    .await
                    .map_err(|e| format!("ssh_bootstrap_join: {e}"))
                    .and_then(|r| r);

                    match boot_res {
                        Ok(stdout) => {
                            let started_port = parse_bootstrap_started_port(&stdout)
                                .or(cfg.remote_port)
                                .unwrap_or(DEFAULT_REMOTE_PORT);
                            self.append_log(
                                id,
                                &format!("Remote managed Yuri started on 127.0.0.1:{started_port}"),
                            );
                            bootstrap_password = Some(ephemeral_pass);
                            started_port
                        }
                        Err(err) => {
                            self.append_log(id, &format!("Remote Yuri bootstrap failed: {err}"));
                            self.set_error_status(id, &err);
                            return Err(err);
                        }
                    }
                }
                Err(err) => {
                    self.append_log(id, &format!("SSH connection probe failed: {err}"));
                    self.set_error_status(id, &err);
                    return Err(err);
                }
            }
        };

        let local_port = allocate_loopback_port().inspect_err(|e| {
            self.set_error_status(id, e);
        })?;
        let local_url = format!("http://127.0.0.1:{local_port}");
        let args =
            build_ssh_args_with_remote_port(&cfg, local_port, effective_remote_port).inspect_err(
                |e| {
                    self.set_error_status(id, e);
                },
            )?;

        self.append_log(
            id,
            &format!(
                "Starting SSH tunnel to {} (127.0.0.1:{local_port} -> 127.0.0.1:{effective_remote_port})",
                cfg.host
            ),
        );

        let mut child = spawn_ssh_process(&args).inspect_err(|e| {
            self.append_log(id, e);
            self.set_error_status(id, e);
        })?;
        let stderr = child.stderr.take();
        let child_arc = Arc::new(Mutex::new(child));
        let intentional_stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let run_id = random_uuid();

        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.tunnels.insert(
                id.to_owned(),
                ActiveTunnel {
                    run_id: run_id.clone(),
                    local_port,
                    remote_port: effective_remote_port,
                    local_url: local_url.clone(),
                    child: Arc::clone(&child_arc),
                    intentional_stop: Arc::clone(&intentional_stop),
                },
            );
        }

        // Background stderr reader (sanitized) & unexpected exit watcher.
        if let Some(stderr_pipe) = stderr {
            let mgr = Arc::clone(self);
            let host_id = id.to_owned();
            let watched_run_id = run_id.clone();
            let watched_stop = Arc::clone(&intentional_stop);
            std::thread::Builder::new()
                .name(format!("ssh-stderr-{host_id}"))
                .spawn(move || {
                    let reader = BufReader::new(stderr_pipe);
                    for line in reader.lines().map_while(Result::ok) {
                        mgr.append_log(&host_id, &line);
                    }
                    // When stderr closes, check if this run is still active and stopped unexpectedly.
                    if watched_stop.load(std::sync::atomic::Ordering::SeqCst) {
                        return;
                    }
                    let still_same_run = {
                        let mut guard = mgr.inner.lock().unwrap_or_else(|e| e.into_inner());
                        if guard
                            .tunnels
                            .get(&host_id)
                            .is_some_and(|t| t.run_id == watched_run_id)
                        {
                            let tunnel = guard.tunnels.remove(&host_id);
                            if let Some(t) = tunnel
                                && let Ok(mut c) = t.child.lock()
                            {
                                let _ = c.wait();
                            }
                            true
                        } else {
                            false
                        }
                    };
                    if still_same_run {
                        let last_err = mgr
                            .logs(&host_id)
                            .last()
                            .cloned()
                            .unwrap_or_else(|| "ssh_tunnel_closed".to_owned());
                        mgr.update_status(&host_id, |st| {
                            if st.phase == SshConnectionPhase::Connected {
                                st.phase = SshConnectionPhase::Error;
                                st.error = Some(last_err);
                            }
                        });
                        mgr.notify_unexpected_exit(&host_id);
                    }
                })
                .ok();
        }

        self.update_status(id, |st| {
            st.phase = SshConnectionPhase::Tunneling;
            st.local_port = Some(local_port);
            st.local_url = Some(local_url.clone());
        });

        // Wait for local loopback port to accept TCP connections (up to 12s).
        let wait_child = Arc::clone(&child_arc);
        let wait_res = tokio::task::spawn_blocking(move || {
            let deadline = Instant::now() + Duration::from_secs(12);
            while Instant::now() < deadline {
                if let Ok(mut c) = wait_child.lock()
                    && let Ok(Some(exit_status)) = c.try_wait()
                {
                    return Err(format!("ssh_process_exited_{}", exit_status.code().unwrap_or(-1)));
                }
                if TcpStream::connect_timeout(
                    &std::net::SocketAddr::from(([127, 0, 0, 1], local_port)),
                    Duration::from_millis(200),
                )
                .is_ok()
                {
                    return Ok(());
                }
                std::thread::sleep(Duration::from_millis(150));
            }
            Err("ssh_tunnel_timeout".to_owned())
        })
        .await
        .map_err(|e| format!("ssh_wait_join: {e}"))
        .and_then(|r| r);

        if let Err(err) = wait_res {
            let _ = self.stop_tunnel_internal(id, false);
            let detail = self
                .logs(id)
                .last()
                .filter(|l| !l.starts_with("Starting SSH tunnel") && !l.starts_with("SSH tunnel"))
                .cloned()
                .unwrap_or(err);
            self.set_error_status(id, &detail);
            return Err(detail);
        }

        self.update_status(id, |st| {
            st.phase = SshConnectionPhase::Probing;
        });

        // Probe /health and optional login over the local forwarded port.
        let probe_url = local_url.clone();
        let password_owned = password.map(str::to_owned);
        let candidate_tokens_owned = candidate_tokens.to_vec();
        let managed_pwd_cfg = cfg.clone();
        let probe_res = tokio::task::spawn_blocking(move || {
            probe_and_authenticate_tunnel(
                &probe_url,
                password_owned.as_deref(),
                &candidate_tokens_owned,
                || {
                    read_remote_managed_ui_password(&managed_pwd_cfg, effective_remote_port)
                        .or(bootstrap_password)
                },
            )
        })
        .await
        .map_err(|e| format!("ssh_probe_join: {e}"))
        .and_then(|r| r);

        match probe_res {
            Ok((mut token, mut remote_version)) => {
                if !is_external {
                    let check_url = local_url.clone();
                    let check_token = token.clone();
                    let check_cfg = cfg.clone();
                    let (promote_for_relay, promote_for_bun) = tokio::task::spawn_blocking(move || {
                        let health = http_get_json(&format!("{check_url}/health"), "", 4)
                            .ok()
                            .and_then(|(status, body)| if status == 200 { body } else { None });
                        let relay_status = http_get_json(
                            &format!("{check_url}/api/yuri/relay/status"),
                            &check_token,
                            4,
                        )
                        .ok()
                        .and_then(|(status, body)| if status == 200 { body } else { None });
                        let relay_needs_check = relay_status
                            .as_ref()
                            .and_then(|v| v.get("hostAllowed"))
                            .and_then(Value::as_bool)
                            == Some(false);
                        let bun_candidate =
                            should_promote_managed_remote_to_bun(false, health.as_ref(), None);
                        if !relay_needs_check && !bun_candidate {
                            return (false, false);
                        }
                        let launch_mode =
                            read_remote_managed_launch_mode(&check_cfg, effective_remote_port);
                        let for_bun = should_promote_managed_remote_to_bun(
                            false,
                            health.as_ref(),
                            launch_mode.as_deref(),
                        );
                        let for_relay = if relay_needs_check {
                            let sys_info = http_get_json(
                                &format!("{check_url}/api/system/info"),
                                &check_token,
                                4,
                            )
                            .ok()
                            .and_then(|(status, body)| if status == 200 { body } else { None });
                            should_promote_managed_remote_for_relay(
                                false,
                                relay_status.as_ref(),
                                sys_info.as_ref(),
                                launch_mode.as_deref(),
                            )
                        } else {
                            false
                        };
                        (for_relay, for_bun)
                    })
                    .await
                    .unwrap_or((false, false));

                    if promote_for_relay || promote_for_bun {
                        let reason = match (promote_for_relay, promote_for_bun) {
                            (true, true) => {
                                "Managed remote Yuri is running on Node in web runtime; restarting with Bun as ssh-remote"
                            }
                            (true, false) => {
                                "Managed remote Yuri is running in web runtime without relay support; restarting as ssh-remote"
                            }
                            (false, true) => {
                                "Managed remote Yuri is running on Node; promoting daemon to Bun + Rust runtime"
                            }
                            (false, false) => unreachable!(),
                        };
                        self.append_log(id, reason);
                        let require_bun = promote_for_bun && !promote_for_relay;
                        if let Ok(restart_script) = build_ssh_restart_script_with_mode(
                            effective_remote_port,
                            require_bun,
                            cfg.install_method.as_deref(),
                        ) {
                            let restart_cfg = cfg.clone();
                            let restart_res = tokio::task::spawn_blocking(move || {
                                run_ssh_exec_script(&restart_cfg, &restart_script)
                            })
                            .await
                            .map_err(|e| format!("ssh_restart_join: {e}"))
                            .and_then(|r| r);

                            match restart_res {
                                Ok(stdout) if stdout.lines().any(|l| l.trim() == "skipped:no_bun") => {
                                    self.append_log(
                                        id,
                                        "Bun runtime unavailable on remote host; keeping existing daemon",
                                    );
                                }
                                Ok(_) => {
                                    let reprobe_url = local_url.clone();
                                    let reprobe_pwd = password.map(str::to_owned);
                                    let mut reprobe_tokens = vec![token.clone()];
                                    for tok in candidate_tokens {
                                        if !reprobe_tokens.contains(tok) {
                                            reprobe_tokens.push(tok.clone());
                                        }
                                    }
                                    let reprobe_cfg = cfg.clone();
                                    let reprobe_res = tokio::task::spawn_blocking(move || {
                                        probe_and_authenticate_tunnel(
                                            &reprobe_url,
                                            reprobe_pwd.as_deref(),
                                            &reprobe_tokens,
                                            || {
                                                read_remote_managed_ui_password(
                                                    &reprobe_cfg,
                                                    effective_remote_port,
                                                )
                                            },
                                        )
                                    })
                                    .await
                                    .map_err(|e| format!("ssh_reprobe_join: {e}"))
                                    .and_then(|r| r);

                                    match reprobe_res {
                                        Ok((new_token, new_ver)) => {
                                            token = new_token;
                                            if new_ver.is_some() {
                                                remote_version = new_ver;
                                            }
                                            self.append_log(
                                                id,
                                                if promote_for_bun {
                                                    "Promoted managed remote Yuri to Bun + Rust ssh-remote runtime"
                                                } else {
                                                    "Promoted managed remote Yuri to ssh-remote runtime (relay host enabled)"
                                                },
                                            );
                                        }
                                        Err(err) => {
                                            let _ = self.stop_tunnel_internal(id, false);
                                            self.set_error_status(id, &err);
                                            return Err(err);
                                        }
                                    }
                                }
                                Err(err) => {
                                    self.append_log(
                                        id,
                                        &format!(
                                            "Could not promote managed remote Yuri runtime: {err}"
                                        ),
                                    );
                                }
                            }
                        }
                    }
                }
                self.append_log(
                    id,
                    &format!(
                        "SSH remote Yuri ready on 127.0.0.1:{local_port} (version={})",
                        remote_version.as_deref().unwrap_or("unknown")
                    ),
                );
                Ok((cfg, local_url, token, remote_version))
            }
            Err(err) => {
                let _ = self.stop_tunnel_internal(id, false);
                self.set_error_status(id, &err);
                Err(err)
            }
        }
    }

    pub fn mark_connected(
        &self,
        id: &str,
        local_url: &str,
        connection_id: &str,
        remote_version: Option<String>,
    ) -> SshHostStatus {
        let local_port = local_url
            .rsplit(':')
            .next()
            .and_then(|p| p.parse::<u16>().ok());
        self.update_status(id, |st| {
            st.phase = SshConnectionPhase::Connected;
            st.local_port = local_port.or(st.local_port);
            st.local_url = Some(local_url.to_owned());
            st.connection_id = Some(connection_id.to_owned());
            st.error = None;
            if remote_version.is_some() {
                st.remote_version = remote_version;
            }
        })
    }

    fn set_error_status(&self, id: &str, err: &str) -> SshHostStatus {
        let clean = sanitize_log_line(err);
        self.update_status(id, |st| {
            st.phase = SshConnectionPhase::Error;
            st.error = Some(clean);
        })
    }

    fn active_tunnel_info(&self, id: &str) -> Option<(String, String, u16)> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .tunnels
            .get(id)
            .map(|t| (t.local_url.clone(), t.run_id.clone(), t.remote_port))
    }

    fn verify_or_refresh_remote_auth(
        local_url: &str,
        current_token: &str,
        cfg: &SshHostConfig,
        remote_port: u16,
    ) -> Result<(String, bool), String> {
        let base = local_url.trim_end_matches('/');
        match http_get_json(&format!("{base}/api/config/settings"), current_token, 6) {
            Ok((200, _)) => Ok((current_token.to_owned(), false)),
            Ok((401 | 403, _)) => {
                let Some(pwd) = read_remote_managed_ui_password(cfg, remote_port)
                    .filter(|p| !p.is_empty())
                else {
                    return Err("auth_required".to_owned());
                };
                let minted = exchange_password_for_token(base, &pwd, true)?;
                match http_get_json(&format!("{base}/api/config/settings"), &minted, 6) {
                    Ok((200, _)) => Ok((minted, true)),
                    Ok((status, _)) => Err(format!("post_upgrade_auth_http_{status}")),
                    Err(e) => Err(e),
                }
            }
            Ok((status, _)) => Err(format!("post_upgrade_probe_http_{status}")),
            Err(e) => Err(e),
        }
    }

    pub async fn check_update(
        self: &Arc<Self>,
        id: &str,
        channel: Option<String>,
        token: String,
    ) -> Result<SshUpdateCheckOutcome, String> {
        self.check_update_with(id, channel, token, read_host_release_metadata)
            .await
    }

    async fn check_update_with(
        self: &Arc<Self>,
        id: &str,
        channel: Option<String>,
        token: String,
        read_metadata: impl Fn(&str) -> Result<Value, String> + Send + 'static,
    ) -> Result<SshUpdateCheckOutcome, String> {
        let (local_url, _, _) = self
            .active_tunnel_info(id)
            .ok_or_else(|| "ssh_not_connected".to_owned())?;
        let cfg = self.get_host(id);
        let preferred_endpoint = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .upgrade_meta
                .get(id)
                .and_then(|m| m.endpoint.clone())
        };

        let ch_clone = channel.clone();
        let (health_body, update_body, endpoint) = tokio::task::spawn_blocking(move || {
            fetch_remote_health_and_update(
                &local_url,
                &token,
                ch_clone.as_deref(),
                preferred_endpoint.as_deref(),
            )
        })
        .await
        .map_err(|e| format!("check_update_join: {e}"))??;

        let mut parsed = parse_host_update_check(
            health_body.as_ref(),
            update_body.as_ref(),
            endpoint.as_deref(),
        );

        // When the remote HTTP host-update API is unavailable (e.g. CLI/bun/npm/portable managed
        // over SSH without a server-side update adapter), fall back to SSH-managed seamless upgrade
        // unless the host is explicitly marked as an externally managed server.
        let is_external = cfg
            .as_ref()
            .and_then(|c| c.remote_mode.as_deref())
            == Some("external");
        if !parsed.supported && !is_external {
            let cfg = cfg.ok_or_else(|| "ssh_host_not_found".to_owned())?;
            let remote = parsed
                .remote_version
                .as_deref()
                .filter(|version| parse_semver(version).is_some())
                .ok_or_else(|| "ssh_host_version_unavailable".to_owned())?;
            let release_channel = match channel.as_deref().or(parsed.channel.as_deref()) {
                Some("beta") => "beta",
                _ => "stable",
            };
            let (method, latest) = tokio::task::spawn_blocking(move || {
                discover_ssh_host_release(&cfg, release_channel, read_metadata)
            })
            .await
            .map_err(|e| format!("check_update_join: {e}"))??;
            parsed.target_version = latest.filter(|version| {
                compare_semver(version, remote) == Some(std::cmp::Ordering::Greater)
            });
            parsed.update_available = parsed.target_version.is_some();
            parsed.channel = Some(release_channel.to_owned());
            parsed.supported = true;
            parsed.reason = None;
            parsed.endpoint = None;
            parsed.plan_id = None;
            parsed.method = method.to_owned();
        }

        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.upgrade_meta.insert(
                id.to_owned(),
                UpgradeMemory {
                    channel: channel.or_else(|| parsed.channel.clone()),
                    target_version: parsed.target_version.clone(),
                    endpoint: parsed.endpoint.clone(),
                },
            );
        }

        let status = self.update_status(id, |st| {
            if parsed.remote_version.is_some() {
                st.remote_version = parsed.remote_version.clone();
            }
            st.target_version = parsed.target_version.clone();
            st.update_available = Some(parsed.update_available);
            if let Some(ref remote_op) = parsed.remote_operation {
                st.background_update = Some(remote_op.clone());
            }
        });

        self.append_log(
            id,
            &format!(
                "Version check: remote={} target={} available={} method={} supported={}",
                parsed.remote_version.as_deref().unwrap_or("unknown"),
                parsed.target_version.as_deref().unwrap_or("none"),
                parsed.update_available,
                parsed.method,
                parsed.supported
            ),
        );

        Ok(SshUpdateCheckOutcome {
            status,
            check: parsed,
        })
    }

    pub fn spawn_auto_check_if_enabled(
        self: &Arc<Self>,
        id: String,
        token: String,
        rt: Handle,
    ) {
        let Some(cfg) = self.get_host(&id) else {
            return;
        };
        if cfg.auto_upgrade == Some(false) {
            return;
        }
        let mgr = Arc::clone(self);
        let rt_for_upgrade = rt.clone();
        rt.spawn(async move {
            match mgr.check_update(&id, None, token.clone()).await {
                Ok(outcome) if outcome.check.update_available && outcome.check.supported => {
                    let _ = mgr.start_upgrade(
                        &id,
                        outcome.check.target_version,
                        outcome.check.channel,
                        token,
                        rt_for_upgrade,
                    );
                }
                Ok(_) => {}
                Err(err) => {
                    mgr.append_log(&id, &format!("Auto version check skipped: {err}"));
                }
            }
        });
    }

    pub fn start_upgrade(
        self: &Arc<Self>,
        id: &str,
        target_version: Option<String>,
        channel: Option<String>,
        token: String,
        rt: Handle,
    ) -> Result<SshHostStatus, String> {
        let (local_url, run_id, remote_port) = self
            .active_tunnel_info(id)
            .ok_or_else(|| "ssh_not_connected".to_owned())?;
        let cfg = self
            .get_host(id)
            .ok_or_else(|| "ssh_host_not_found".to_owned())?;

        // Idempotent guard if already active.
        {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(st) = guard.statuses.get(id)
                && let Some(ref bg) = st.background_update
                && matches!(
                    bg.state,
                    SshBackgroundUpdateState::Checking
                        | SshBackgroundUpdateState::Running
                        | SshBackgroundUpdateState::Restarting
                )
            {
                return Ok(st.clone());
            }
        }

        let status = self.update_status(id, |st| {
            let from = st.remote_version.clone();
            let to = target_version.clone().or_else(|| st.target_version.clone());
            st.background_update = Some(SshBackgroundUpdate {
                state: SshBackgroundUpdateState::Checking,
                from,
                to,
                method: None,
                progress: None,
                error: None,
            });
        });

        let mgr = Arc::clone(self);
        let host_id = id.to_owned();
        rt.spawn(async move {
            mgr.run_background_upgrade(
                host_id,
                cfg,
                local_url,
                run_id,
                remote_port,
                target_version,
                channel,
                token,
            )
            .await;
        });

        Ok(status)
    }

    pub fn retry_update(
        self: &Arc<Self>,
        id: &str,
        token: String,
        rt: Handle,
    ) -> Result<SshHostStatus, String> {
        let (target_version, channel) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            // Reset failed state so start_upgrade can proceed cleanly.
            if let Some(st) = guard.statuses.get_mut(id)
                && let Some(ref mut bg) = st.background_update
                && bg.state == SshBackgroundUpdateState::Failed
            {
                bg.error = None;
            }
            let meta = guard.upgrade_meta.get(id);
            let tv = meta
                .and_then(|m| m.target_version.clone())
                .or_else(|| guard.statuses.get(id).and_then(|s| s.target_version.clone()));
            let ch = meta.and_then(|m| m.channel.clone());
            (tv, ch)
        };
        self.start_upgrade(id, target_version, channel, token, rt)
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_background_upgrade(
        self: Arc<Self>,
        id: String,
        cfg: SshHostConfig,
        local_url: String,
        run_id: String,
        remote_port: u16,
        requested_target: Option<String>,
        requested_channel: Option<String>,
        token: String,
    ) {
        let check = match self.check_update(&id, requested_channel.clone(), token.clone()).await {
            Ok(outcome) => outcome.check,
            Err(err) => {
                self.set_bg_failed(&id, None, requested_target, None, &err);
                return;
            }
        };

        let from_ver = check.remote_version.clone();
        let target_ver = requested_target.or_else(|| check.target_version.clone());
        let method_opt = if check.method == "none" {
            None
        } else {
            Some(check.method.clone())
        };

        if let (Some(rem), Some(tgt)) = (from_ver.as_deref(), target_ver.as_deref())
            && compare_semver(tgt, rem) == Some(std::cmp::Ordering::Equal)
        {
            self.update_status(&id, |st| {
                st.remote_version = Some(rem.to_owned());
                st.update_available = Some(false);
                st.background_update = Some(SshBackgroundUpdate {
                    state: SshBackgroundUpdateState::Succeeded,
                    from: from_ver.clone(),
                    to: target_ver.clone(),
                    method: method_opt.clone(),
                    progress: Some(100.0),
                    error: None,
                });
            });
            return;
        }

        let eff_channel = requested_channel
            .or_else(|| check.channel.clone())
            .unwrap_or_else(|| "stable".to_owned());

        let http_endpoint = check.endpoint.clone().filter(|_| check.supported);
        let mut saw_restart = false;

        if let Some(ref endpoint) = http_endpoint {
            self.update_status(&id, |st| {
                st.background_update = Some(SshBackgroundUpdate {
                    state: SshBackgroundUpdateState::Running,
                    from: from_ver.clone(),
                    to: target_ver.clone(),
                    method: method_opt.clone(),
                    progress: Some(0.0),
                    error: None,
                });
            });

            let mut post_body = serde_json::Map::new();
            if let Some(ref v) = target_ver {
                post_body.insert("version".into(), json!(v));
            }
            post_body.insert("channel".into(), json!(eff_channel));
            if let Some(ref pid) = check.plan_id {
                post_body.insert("planId".into(), json!(pid));
            }

            let post_url = format!("{}{}", local_url.trim_end_matches('/'), endpoint);
            let post_token = token.clone();
            let post_payload = Value::Object(post_body);
            let post_res = tokio::task::spawn_blocking(move || {
                http_post_json(&post_url, &post_token, &post_payload, 15)
            })
            .await
            .map_err(|e| format!("upgrade_post_join: {e}"))
            .and_then(|r| r);

            match post_res {
                Ok((200 | 202, _)) => {
                    self.append_log(&id, &format!("Triggered remote upgrade via {endpoint}"));
                }
                Ok((status, body)) => {
                    let code = body
                        .as_ref()
                        .and_then(|b| b.get("error").and_then(Value::as_str))
                        .map(sanitize_log_line)
                        .unwrap_or_else(|| format!("upgrade_http_{status}"));
                    self.append_log(&id, &format!("Remote upgrade rejected: {code}"));
                    self.set_bg_failed(&id, from_ver, target_ver, method_opt, &code);
                    return;
                }
                Err(err) => {
                    self.append_log(&id, &format!("Remote upgrade request failed: {err}"));
                    self.set_bg_failed(&id, from_ver, target_ver, method_opt, &err);
                    return;
                }
            }
        } else {
            // Managed SSH seamless upgrade: install while old daemon keeps serving, then restart
            // on the exact same port preserving YURI_DATA_DIR, YURI_RUNTIME, and uiPassword.
            if cfg.remote_mode.as_deref() == Some("external") {
                let reason = check
                    .reason
                    .unwrap_or_else(|| "host_update_unsupported".to_owned());
                self.append_log(&id, &format!("External SSH host does not support auto-upgrade: {reason}"));
                self.set_bg_failed(&id, from_ver, target_ver, method_opt, &reason);
                return;
            }

            if !check.update_available || target_ver != check.target_version {
                self.set_bg_failed(
                    &id,
                    from_ver,
                    target_ver,
                    method_opt,
                    "ssh_host_update_target_changed",
                );
                return;
            }

            let installer = match (check.method.as_str(), cfg.install_method.as_deref()) {
                ("portable", _) => "portable",
                (_, Some("npm")) => "npm",
                _ => "bun",
            };
            let install_script = match build_ssh_install_script(
                target_ver.as_deref(),
                Some(installer),
            ) {
                Ok(s) => s,
                Err(err) => {
                    self.set_bg_failed(&id, from_ver, target_ver, method_opt, &err);
                    return;
                }
            };

            self.update_status(&id, |st| {
                st.background_update = Some(SshBackgroundUpdate {
                    state: SshBackgroundUpdateState::Running,
                    from: from_ver.clone(),
                    to: target_ver.clone(),
                    method: method_opt.clone(),
                    progress: Some(15.0),
                    error: None,
                });
            });
            self.append_log(
                &id,
                &format!(
                    "Installing Yuri {} over SSH while existing daemon stays online",
                    target_ver.as_deref().unwrap_or("latest")
                ),
            );

            let cfg_install = cfg.clone();
            let install_res = tokio::task::spawn_blocking(move || {
                run_ssh_exec_script(&cfg_install, &install_script)
            })
            .await
            .map_err(|e| format!("ssh_install_join: {e}"))
            .and_then(|r| r);

            let installed_method = match install_res {
                Ok(stdout) => {
                    let (parsed_ver, parsed_method) = parse_ssh_install_output(&stdout);
                    let display_ver = parsed_ver
                        .as_deref()
                        .or(target_ver.as_deref())
                        .unwrap_or("latest");
                    let display_method = parsed_method.as_deref().unwrap_or(installer);
                    self.append_log(
                        &id,
                        &format!(
                            "Installed remote Yuri ({display_ver}, method={display_method}); restarting daemon on port {remote_port}"
                        ),
                    );
                    parsed_method
                }
                Err(err) => {
                    self.append_log(&id, &format!("Remote SSH install failed (old daemon kept running): {err}"));
                    self.set_bg_failed(&id, from_ver, target_ver, method_opt, &err);
                    return;
                }
            };

            let restart_script = match build_ssh_restart_script(
                remote_port,
                installed_method.as_deref().or(Some(installer)),
            ) {
                Ok(s) => s,
                Err(err) => {
                    self.set_bg_failed(&id, from_ver, target_ver, method_opt, &err);
                    return;
                }
            };

            if self.active_tunnel_info(&id).map(|(_, r, _)| r) != Some(run_id.clone()) {
                return;
            }

            saw_restart = true;
            self.update_status(&id, |st| {
                st.background_update = Some(SshBackgroundUpdate {
                    state: SshBackgroundUpdateState::Restarting,
                    from: from_ver.clone(),
                    to: target_ver.clone(),
                    method: method_opt.clone(),
                    progress: Some(70.0),
                    error: None,
                });
            });

            let cfg_restart = cfg.clone();
            let restart_res = tokio::task::spawn_blocking(move || {
                run_ssh_exec_script(&cfg_restart, &restart_script)
            })
            .await
            .map_err(|e| format!("ssh_restart_join: {e}"))
            .and_then(|r| r);

            if let Err(err) = restart_res {
                self.append_log(&id, &format!("Remote daemon restart reported error: {err}"));
                self.set_bg_failed(&id, from_ver, target_ver, method_opt, &err);
                return;
            }
        }

        // Poll /health + auth (and optional host-update endpoint) until restart completes and
        // credentials are confirmed valid (silently re-minting token via managed password if needed).
        let deadline = Instant::now() + Duration::from_secs(180);
        let mut active_token = token;
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            if self.active_tunnel_info(&id).map(|(_, r, _)| r) != Some(run_id.clone()) {
                return;
            }

            let poll_url = local_url.clone();
            let poll_tok = active_token.clone();
            let poll_ep = http_endpoint.clone();
            let poll_ch = eff_channel.clone();
            let poll_res = tokio::task::spawn_blocking(move || {
                fetch_remote_health_and_update(
                    &poll_url,
                    &poll_tok,
                    Some(&poll_ch),
                    poll_ep.as_deref(),
                )
            })
            .await;

            match poll_res {
                Ok(Ok((health_body, update_body, ep))) => {
                    let parsed = parse_host_update_check(
                        health_body.as_ref(),
                        update_body.as_ref(),
                        ep.as_deref(),
                    );
                    let current_ver = parsed.remote_version.clone();
                    let reached_target = match (current_ver.as_deref(), target_ver.as_deref()) {
                        (Some(cur), Some(tgt)) => {
                            compare_semver(cur, tgt)
                                .is_some_and(|o| o != std::cmp::Ordering::Less)
                                || cur == tgt
                        }
                        _ => false,
                    };

                    if let Some(op) = parsed.remote_operation
                        && http_endpoint.is_some()
                    {
                        match op.state {
                            SshBackgroundUpdateState::Succeeded => {
                                let auth_url = local_url.clone();
                                let auth_tok = active_token.clone();
                                let auth_cfg = cfg.clone();
                                if let Ok(Ok((next_tok, changed))) = tokio::task::spawn_blocking(move || {
                                    Self::verify_or_refresh_remote_auth(&auth_url, &auth_tok, &auth_cfg, remote_port)
                                })
                                .await
                                    && changed
                                {
                                    active_token = next_tok;
                                    self.notify_credentials_refreshed(&cfg, &local_url, &active_token);
                                }
                                self.update_status(&id, |st| {
                                    if current_ver.is_some() {
                                        st.remote_version = current_ver.clone();
                                    }
                                    st.update_available = Some(false);
                                    st.background_update = Some(SshBackgroundUpdate {
                                        state: SshBackgroundUpdateState::Succeeded,
                                        from: from_ver.clone(),
                                        to: target_ver.clone().or(current_ver.clone()),
                                        method: method_opt.clone(),
                                        progress: Some(100.0),
                                        error: None,
                                    });
                                });
                                self.append_log(&id, "Remote Yuri upgrade succeeded");
                                return;
                            }
                            SshBackgroundUpdateState::Failed => {
                                let err = op
                                    .error
                                    .unwrap_or_else(|| "remote_upgrade_failed".to_owned());
                                self.append_log(&id, &format!("Remote Yuri upgrade failed: {err}"));
                                self.set_bg_failed(&id, from_ver, target_ver, method_opt, &err);
                                return;
                            }
                            SshBackgroundUpdateState::Restarting => {
                                saw_restart = true;
                                self.update_status(&id, |st| {
                                    st.background_update = Some(SshBackgroundUpdate {
                                        state: SshBackgroundUpdateState::Restarting,
                                        from: from_ver.clone(),
                                        to: target_ver.clone(),
                                        method: method_opt.clone(),
                                        progress: op.progress,
                                        error: None,
                                    });
                                });
                            }
                            SshBackgroundUpdateState::Running
                            | SshBackgroundUpdateState::Checking => {
                                self.update_status(&id, |st| {
                                    st.background_update = Some(SshBackgroundUpdate {
                                        state: SshBackgroundUpdateState::Running,
                                        from: from_ver.clone(),
                                        to: target_ver.clone(),
                                        method: method_opt.clone(),
                                        progress: op.progress,
                                        error: None,
                                    });
                                });
                            }
                        }
                    } else if reached_target || (saw_restart && current_ver.is_some()) {
                        let auth_url = local_url.clone();
                        let auth_tok = active_token.clone();
                        let auth_cfg = cfg.clone();
                        let auth_res = tokio::task::spawn_blocking(move || {
                            Self::verify_or_refresh_remote_auth(&auth_url, &auth_tok, &auth_cfg, remote_port)
                        })
                        .await;
                        match auth_res {
                            Ok(Ok((next_tok, changed))) => {
                                if changed {
                                    active_token = next_tok;
                                    self.notify_credentials_refreshed(&cfg, &local_url, &active_token);
                                }
                            }
                            Ok(Err(err)) if err == "auth_required" => {
                                self.append_log(&id, "Remote upgraded, re-authentication required");
                                self.set_bg_failed(&id, from_ver, target_ver, method_opt, "auth_required");
                                return;
                            }
                            _ => {
                                // Remote is still finishing startup; retry on next poll tick.
                                continue;
                            }
                        }

                        self.update_status(&id, |st| {
                            if current_ver.is_some() {
                                st.remote_version = current_ver.clone();
                            }
                            st.update_available = Some(if target_ver.is_some() { !reached_target } else { false });
                            st.background_update = Some(SshBackgroundUpdate {
                                state: SshBackgroundUpdateState::Succeeded,
                                from: from_ver.clone(),
                                to: target_ver.clone().or(current_ver.clone()),
                                method: method_opt.clone(),
                                progress: Some(100.0),
                                error: None,
                            });
                        });
                        self.append_log(&id, "Remote Yuri upgrade completed after restart");
                        return;
                    }
                }
                _ => {
                    // Transient disconnect while remote Yuri restarts; stay in Restarting state.
                    saw_restart = true;
                    self.update_status(&id, |st| {
                        st.background_update = Some(SshBackgroundUpdate {
                            state: SshBackgroundUpdateState::Restarting,
                            from: from_ver.clone(),
                            to: target_ver.clone(),
                            method: method_opt.clone(),
                            progress: None,
                            error: None,
                        });
                    });
                }
            }
        }

        self.set_bg_failed(&id, from_ver, target_ver, method_opt, "upgrade_timeout");
    }

    fn set_bg_failed(
        &self,
        id: &str,
        from: Option<String>,
        to: Option<String>,
        method: Option<String>,
        err: &str,
    ) {
        let clean = sanitize_log_line(err);
        self.update_status(id, |st| {
            st.background_update = Some(SshBackgroundUpdate {
                state: SshBackgroundUpdateState::Failed,
                from: from.or_else(|| st.remote_version.clone()),
                to: to.or_else(|| st.target_version.clone()),
                method,
                progress: None,
                error: Some(clean),
            });
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_cfg(host: &str) -> SshHostConfig {
        SshHostConfig {
            id: "h1".to_owned(),
            label: "Prod".to_owned(),
            host: host.to_owned(),
            user: Some("ubuntu".to_owned()),
            port: Some(2222),
            identity_file: Some("~/.ssh/id_ed25519".to_owned()),
            proxy_jump: Some("bastion.internal".to_owned()),
            remote_port: Some(3456),
            ssh_config_alias: Some("prod".to_owned()),
            auto_upgrade: Some(true),
            install_method: None,
            remote_mode: None,
            created_at: 1.0,
            updated_at: 1.0,
        }
    }

    #[test]
    fn parses_ssh_config_ignoring_wildcards_and_match_blocks() {
        let content = r#"
# Global defaults
Host *
    ServerAliveInterval 60
    User ignored_global

Host devbox staging-? !excluded
    HostName 10.0.0.10
    User alice
    Port 2202
    IdentityFile "~/.ssh/id_dev"
    ProxyJump jump.example.com

Match host *.internal
    User match_ignored

Host prod=alias
    HostName=10.0.0.20
    User=bob
    Port=2222
    ProxyJump=none

Host devbox
    HostName 10.0.0.99
    User should_not_override_first_match
"#;
        let entries = parse_ssh_config(content);
        assert_eq!(entries.len(), 2);

        assert_eq!(entries[0].alias, "devbox");
        assert_eq!(entries[0].host_name.as_deref(), Some("10.0.0.10"));
        assert_eq!(entries[0].user.as_deref(), Some("alice"));
        assert_eq!(entries[0].port, Some(2202));
        assert_eq!(entries[0].identity_file.as_deref(), Some("~/.ssh/id_dev"));
        assert_eq!(entries[0].proxy_jump.as_deref(), Some("jump.example.com"));

        assert_eq!(entries[1].alias, "prod=alias");
        assert_eq!(entries[1].host_name.as_deref(), Some("10.0.0.20"));
        assert_eq!(entries[1].user.as_deref(), Some("bob"));
        assert_eq!(entries[1].port, Some(2222));
        assert_eq!(entries[1].proxy_jump, None);
    }

    #[test]
    fn prevents_ssh_option_injection_and_builds_safe_args() {
        let bad_host = sample_cfg("-oProxyCommand=id");
        assert!(build_ssh_args(&bad_host, 45000).is_err());

        let mut bad_user = sample_cfg("10.0.0.5");
        bad_user.user = Some("-oEvil=yes".to_owned());
        assert!(build_ssh_args(&bad_user, 45000).is_err());

        let mut bad_jump = sample_cfg("10.0.0.5");
        bad_jump.proxy_jump = Some("jump1,-oProxyCommand=evil".to_owned());
        assert!(build_ssh_args(&bad_jump, 45000).is_err());

        let mut space_host = sample_cfg("10.0.0.5 extra");
        space_host.user = None;
        assert!(build_ssh_args(&space_host, 45000).is_err());

        let good = sample_cfg("10.0.0.5");
        let args = build_ssh_args(&good, 45000).expect("valid args");
        assert!(args.contains(&"-N".to_owned()));
        assert!(args.contains(&"-T".to_owned()));
        assert!(args.contains(&"ExitOnForwardFailure=yes".to_owned()));
        assert!(args.contains(&"BatchMode=yes".to_owned()));
        assert!(args.contains(&"ServerAliveInterval=15".to_owned()));
        assert!(args.contains(&"ServerAliveCountMax=3".to_owned()));
        assert!(args.contains(&"127.0.0.1:45000:127.0.0.1:3456".to_owned()));
        let dd_pos = args.iter().position(|a| a == "--").expect("has -- separator");
        assert_eq!(args[dd_pos + 1], "ubuntu@10.0.0.5");
    }

    #[test]
    fn save_rejects_relay_fields_and_persists_atomically() {
        let dir = std::env::temp_dir().join(format!("yuri-ssh-test-{}", random_uuid()));
        let path = dir.join("ssh-hosts.json");
        let mgr = SshManager::new_with_path(None, path.clone());

        let err = mgr
            .save_from_value(&json!({
                "host": "10.0.0.8",
                "relay": { "relayUrl": "wss://relay.example.com" }
            }))
            .unwrap_err();
        assert_eq!(err, "ssh_relay_forbidden");

        let (saved, hosts) = mgr
            .save_from_value(&json!({
                "label": "Dev Box",
                "host": "10.0.0.8",
                "user": "dev",
                "port": 2222,
                "remotePort": 3456,
                "autoUpgrade": false
            }))
            .expect("save valid ssh host");
        assert_eq!(hosts.len(), 1);
        assert_eq!(saved.auto_upgrade, Some(false));

        // Reload from disk and verify persistence.
        let reloaded = SshManager::new_with_path(None, path);
        let (reloaded_hosts, _) = reloaded.list();
        assert_eq!(reloaded_hosts.len(), 1);
        assert_eq!(reloaded_hosts[0].id, saved.id);
        assert_eq!(reloaded_hosts[0].auto_upgrade, Some(false));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn sanitizes_sensitive_credentials_in_logs() {
        assert_eq!(
            sanitize_log_line("Authorization: Bearer secret_abc_123 failed"),
            "Authorization: Bearer [REDACTED] failed"
        );
        assert_eq!(
            sanitize_log_line("Header bearer tok999, next=ok"),
            "Header bearer [REDACTED], next=ok"
        );
        assert_eq!(
            sanitize_log_line(r#"{"password":"my-super-secret","clientToken":"tok-xyz"}"#),
            r#"{"password":"[REDACTED]","clientToken":"[REDACTED]"}"#
        );
        assert_eq!(
            sanitize_log_line("-----BEGIN OPENSSH PRIVATE KEY-----"),
            "[REDACTED PRIVATE KEY]"
        );
        assert_eq!(
            sanitize_log_line("debug1: Local forwarding listening on 127.0.0.1 port 45000."),
            "debug1: Local forwarding listening on 127.0.0.1 port 45000."
        );
    }

    #[test]
    fn compares_semver_including_prerelease_and_v_prefix() {
        use std::cmp::Ordering;
        assert_eq!(compare_semver("1.2.3", "1.2.4"), Some(Ordering::Less));
        assert_eq!(compare_semver("v1.10.0", "1.2.9"), Some(Ordering::Greater));
        assert_eq!(
            compare_semver("1.2.0-beta.2", "1.2.0-beta.10"),
            Some(Ordering::Less)
        );
        assert_eq!(
            compare_semver("1.2.0-beta.10", "1.2.0"),
            Some(Ordering::Less)
        );
        assert_eq!(compare_semver("1.2.0", "1.2.0"), Some(Ordering::Equal));
    }

    #[test]
    fn portable_discovery_skips_ota_releases_and_requires_both_assets_for_the_host_architecture() {
        let release = |version: &str, arch: &str, checksum: bool| {
            let filename = format!("yuri-{version}-linux-{arch}.tar.gz");
            let mut assets = vec![json!({ "name": filename, "state": "uploaded" })];
            if checksum {
                assets.push(json!({ "name": format!("{filename}.sha256"), "state": "uploaded" }));
            }
            json!({ "tag_name": format!("v{version}"), "draft": false, "assets": assets })
        };
        let read = |url: &str| {
            if url.ends_with("&page=1") {
                return Ok(json!(vec![
                    json!({ "tag_name": "nsh-ota-1200", "draft": false });
                    100
                ]));
            }
            assert!(url.ends_with("&page=2"));
            Ok(json!([
                release("0.5.0", "x64", true),
                release("0.4.2", "arm64", false),
                release("0.4.1-beta.2", "arm64", true),
                release("0.4.0", "arm64", true),
            ]))
        };
        assert_eq!(
            discover_portable_host_release("arm64", "beta", read).unwrap().as_deref(),
            Some("0.4.1-beta.2")
        );
        assert_eq!(
            discover_portable_host_release("arm64", "stable", read).unwrap().as_deref(),
            Some("0.4.0")
        );
    }

    #[test]
    fn parses_portable_container_and_npm_host_update_responses() {
        let health = json!({ "status": "ok", "version": "1.18.0" });

        // 1. Portable self-contained installation (including inside container).
        let portable_resp = json!({
            "currentVersion": "1.18.0",
            "supported": true,
            "method": "portable",
            "channel": "stable",
            "available": true,
            "update": {
                "version": "1.19.0",
                "kind": "portable",
                "planId": "plan-portable-1"
            }
        });
        let p = parse_host_update_check(
            Some(&health),
            Some(&portable_resp),
            Some("/api/yuri/host-update"),
        );
        assert_eq!(p.remote_version.as_deref(), Some("1.18.0"));
        assert_eq!(p.target_version.as_deref(), Some("1.19.0"));
        assert!(p.update_available);
        assert!(p.supported);
        assert_eq!(p.method, "portable");
        assert_eq!(p.plan_id.as_deref(), Some("plan-portable-1"));

        // 2. npm global installation via /api/system/update.
        let npm_resp = json!({
            "currentVersion": "1.18.0",
            "supported": true,
            "installMethod": "npm",
            "channel": "beta",
            "update": {
                "version": "1.19.0-beta.2",
                "kind": "npm",
                "planId": "plan-npm-1"
            }
        });
        let n = parse_host_update_check(
            Some(&health),
            Some(&npm_resp),
            Some("/api/system/update"),
        );
        assert!(n.update_available);
        assert!(n.supported);
        assert_eq!(n.method, "npm");
        assert_eq!(n.channel.as_deref(), Some("beta"));

        // 3. Up-to-date remote returns updateAvailable = false.
        let up_to_date = json!({
            "currentVersion": "1.19.0",
            "supported": true,
            "method": "portable",
            "update": { "version": "1.19.0" }
        });
        let u = parse_host_update_check(Some(&health), Some(&up_to_date), None);
        assert!(!u.update_available);
        assert!(u.supported);

        // 3b. Placeholder 0.0.0 currentVersion from older remote gateways falls back to /health yuriVersion.
        let health_yuri = json!({ "status": "ok", "yuriVersion": "0.4.0-beta.41" });
        let placeholder_update = json!({
            "currentVersion": "0.0.0",
            "supported": false,
            "available": false,
            "reason": "host_update_unsupported"
        });
        let fb = parse_host_update_check(
            Some(&health_yuri),
            Some(&placeholder_update),
            Some("/api/system/update"),
        );
        assert_eq!(fb.remote_version.as_deref(), Some("0.4.0-beta.41"));
        assert_eq!(fb.target_version, None);
        assert!(!fb.update_available);

        // 4. Operation state mapping (downloading -> running, restarting -> restarting).
        let active_resp = json!({
            "currentVersion": "1.18.0",
            "supported": true,
            "method": "portable",
            "operation": {
                "status": "downloading",
                "version": "1.19.0",
                "progress": 42.5
            }
        });
        let a = parse_host_update_check(Some(&health), Some(&active_resp), None);
        let op = a.remote_operation.expect("parsed operation");
        assert_eq!(op.state, SshBackgroundUpdateState::Running);
        assert_eq!(op.progress, Some(42.5));
        assert_eq!(op.to.as_deref(), Some("1.19.0"));
    }

    #[test]
    fn background_update_state_transitions_and_retry_reset() {
        let dir = std::env::temp_dir().join(format!("yuri-ssh-state-test-{}", random_uuid()));
        let mgr = SshManager::new_with_path(None, dir.join("ssh-hosts.json"));
        let (saved, _) = mgr
            .save_from_value(&json!({ "host": "10.0.0.9" }))
            .expect("save host");

        // checking -> running -> restarting -> succeeded
        let s1 = mgr.update_status(&saved.id, |st| {
            st.remote_version = Some("1.0.0".to_owned());
            st.target_version = Some("1.1.0".to_owned());
            st.update_available = Some(true);
            st.background_update = Some(SshBackgroundUpdate {
                state: SshBackgroundUpdateState::Checking,
                from: Some("1.0.0".to_owned()),
                to: Some("1.1.0".to_owned()),
                method: Some("portable".to_owned()),
                progress: None,
                error: None,
            });
        });
        assert_eq!(
            s1.background_update.as_ref().map(|b| b.state),
            Some(SshBackgroundUpdateState::Checking)
        );

        let s2 = mgr.update_status(&saved.id, |st| {
            if let Some(ref mut bg) = st.background_update {
                bg.state = SshBackgroundUpdateState::Running;
                bg.progress = Some(50.0);
            }
        });
        assert_eq!(
            s2.background_update.as_ref().map(|b| b.state),
            Some(SshBackgroundUpdateState::Running)
        );

        let s3 = mgr.update_status(&saved.id, |st| {
            if let Some(ref mut bg) = st.background_update {
                bg.state = SshBackgroundUpdateState::Restarting;
            }
        });
        assert_eq!(
            s3.background_update.as_ref().map(|b| b.state),
            Some(SshBackgroundUpdateState::Restarting)
        );

        // Simulate failure then retry error reset.
        mgr.set_bg_failed(
            &saved.id,
            Some("1.0.0".to_owned()),
            Some("1.1.0".to_owned()),
            Some("portable".to_owned()),
            "Bearer secret-tok network_error",
        );
        let failed = mgr.status(Some(&saved.id)).remove(&saved.id).unwrap();
        let bg = failed.background_update.unwrap();
        assert_eq!(bg.state, SshBackgroundUpdateState::Failed);
        assert_eq!(bg.error.as_deref(), Some("Bearer [REDACTED] network_error"));

        // Retry when not connected resets old error and rejects cleanly with ssh_not_connected.
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let err = mgr
            .retry_update(&saved.id, String::new(), rt.handle().clone())
            .unwrap_err();
        assert_eq!(err, "ssh_not_connected");
        let after_retry = mgr.status(Some(&saved.id)).remove(&saved.id).unwrap();
        assert_eq!(after_retry.background_update.unwrap().error, None);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn fetch_remote_health_and_update_falls_back_to_system_update_endpoint() {
        use std::io::{Read, Write};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let port = listener.local_addr().unwrap().port();

        let server = std::thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let (status, body) = if first_line.starts_with("GET /health") {
                    ("200 OK", r#"{"status":"ok","version":"1.18.0"}"#)
                } else if first_line.starts_with("GET /api/yuri/host-update") {
                    ("404 Not Found", r#"{"error":"not_found"}"#)
                } else if first_line.starts_with("GET /api/system/update") {
                    (
                        "200 OK",
                        r#"{"currentVersion":"1.18.0","supported":true,"method":"portable","channel":"stable","available":true,"update":{"version":"1.19.1","kind":"portable","planId":"p-99"}}"#,
                    )
                } else {
                    ("404 Not Found", "{}")
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let (health, update, ep) = fetch_remote_health_and_update(
            &format!("http://127.0.0.1:{port}"),
            "tok-test",
            Some("stable"),
            None,
        )
        .expect("fetch fallback");
        server.join().expect("server thread");

        assert_eq!(ep.as_deref(), Some("/api/system/update"));
        let parsed = parse_host_update_check(health.as_ref(), update.as_ref(), ep.as_deref());
        assert_eq!(parsed.remote_version.as_deref(), Some("1.18.0"));
        assert_eq!(parsed.target_version.as_deref(), Some("1.19.1"));
        assert!(parsed.update_available);
        assert!(parsed.supported);
        assert_eq!(parsed.method, "portable");
        assert_eq!(parsed.plan_id.as_deref(), Some("p-99"));
    }

    #[test]
    fn migrates_legacy_electron_ssh_instances_once_and_reads_legacy_token() {
        let dir = std::env::temp_dir().join(format!("yuri-ssh-legacy-migrate-{}", random_uuid()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let legacy_settings = dir.join("settings.json");
        let ssh_hosts_path = dir.join("ssh-hosts.json");
        std::fs::write(
            &legacy_settings,
            serde_json::to_vec_pretty(&json!({
                "desktopSshInstances": [
                    {
                        "id": "ssh-legacy-1",
                        "nickname": "Dev Box",
                        "sshParsed": {
                            "destination": "alice@dev.example.com",
                            "args": ["-p", "36000", "-i", "~/.ssh/id_ed25519", "-J", "bastion.example.com"]
                        },
                        "preferredRemotePort": 4567,
                        "autoUpgrade": false
                    }
                ],
                "desktopHosts": [
                    {
                        "id": "ssh-legacy-1",
                        "label": "Dev Box",
                        "clientToken": "legacy-tok-fixture"
                    }
                ]
            }))
            .unwrap(),
        )
        .expect("write legacy settings");

        let mgr = SshManager::new_with_legacy_import(
            None,
            ssh_hosts_path.clone(),
            std::slice::from_ref(&legacy_settings),
        );
        let (hosts, _) = mgr.list();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].id, "ssh-legacy-1");
        assert_eq!(hosts[0].label, "Dev Box");
        assert_eq!(hosts[0].user.as_deref(), Some("alice"));
        assert_eq!(hosts[0].host, "dev.example.com");
        assert_eq!(hosts[0].port, Some(36000));
        assert_eq!(hosts[0].identity_file.as_deref(), Some("~/.ssh/id_ed25519"));
        assert_eq!(hosts[0].proxy_jump.as_deref(), Some("bastion.example.com"));
        assert_eq!(hosts[0].remote_port, Some(4567));
        assert_eq!(hosts[0].auto_upgrade, Some(false));
        assert!(ssh_hosts_path.exists());
        assert_eq!(
            lookup_legacy_ssh_token_from_paths("ssh-legacy-1", std::slice::from_ref(&legacy_settings))
                .as_deref(),
            Some("legacy-tok-fixture")
        );

        // Removing the host persists an empty ssh-hosts.json; reloading must NOT resurrect it.
        mgr.remove_host("ssh-legacy-1").expect("remove host");
        let mgr2 = SshManager::new_with_legacy_import(
            None,
            ssh_hosts_path,
            std::slice::from_ref(&legacy_settings),
        );
        assert!(mgr2.list().0.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn lookup_legacy_ssh_tokens_prefers_newer_settings_and_returns_all_unique_candidates() {
        let dir = std::env::temp_dir().join(format!("yuri-ssh-tokens-order-{}", random_uuid()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let older = dir.join("old-settings.json");
        let newer = dir.join("new-settings.json");
        std::fs::write(
            &older,
            serde_json::to_vec(&json!({
                "desktopHosts": [{ "id": "ssh-1", "clientToken": "stale-token" }]
            }))
            .unwrap(),
        )
        .unwrap();
        // Ensure a strictly newer mtime on the second file.
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(
            &newer,
            serde_json::to_vec(&json!({
                "desktopHosts": [{ "id": "ssh-1", "clientToken": "fresh-token" }]
            }))
            .unwrap(),
        )
        .unwrap();

        let tokens = lookup_legacy_ssh_tokens_from_paths("ssh-1", &[older, newer]);
        assert_eq!(tokens, vec!["fresh-token".to_owned(), "stale-token".to_owned()]);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parse_managed_ui_password_json_extracts_non_empty_password() {
        assert_eq!(
            parse_managed_ui_password_json(br#"{"port":48250,"uiPassword":"  ephemeral-pw  "}"#)
                .as_deref(),
            Some("ephemeral-pw")
        );
        assert_eq!(
            parse_managed_ui_password_json(br#"{"port":48250,"uiPassword":"   "}"#),
            None
        );
        assert_eq!(parse_managed_ui_password_json(b"not-json"), None);
    }

    #[test]
    fn probe_and_authenticate_tunnel_falls_back_to_second_valid_candidate_token() {
        use std::io::{Read, Write};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let port = listener.local_addr().unwrap().port();

        let server = std::thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let (status, body) = if first_line.starts_with("GET /health") {
                    ("200 OK", r#"{"status":"ok","yuriVersion":"0.4.0-beta.25"}"#)
                } else if first_line.starts_with("GET /api/config/settings") {
                    if req.contains("Bearer fresh-token") {
                        ("200 OK", r#"{"ok":true}"#)
                    } else {
                        ("401 Unauthorized", r#"{"error":"UI authentication required","locked":true}"#)
                    }
                } else {
                    ("404 Not Found", "{}")
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let (token, version) = probe_and_authenticate_tunnel(
            &format!("http://127.0.0.1:{port}"),
            None,
            &["stale-token".to_owned(), "fresh-token".to_owned()],
            || panic!("managed password fallback should not run when a candidate token succeeds"),
        )
        .expect("should authenticate with second token");
        server.join().expect("server thread");

        assert_eq!(token, "fresh-token");
        assert_eq!(version.as_deref(), Some("0.4.0-beta.25"));
    }

    #[test]
    fn probe_and_authenticate_tunnel_mints_token_via_managed_password_when_tokens_are_stale() {
        use std::io::{BufRead, BufReader, Read, Write};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let port = listener.local_addr().unwrap().port();

        let server = std::thread::spawn(move || {
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut reader = BufReader::new(&stream);
                let mut req = String::new();
                while !req.ends_with("\r\n\r\n") {
                    assert!(reader.read_line(&mut req).unwrap() > 0);
                }
                let first_line = req.lines().next().unwrap_or("");
                let (status, body) = if first_line.starts_with("GET /health") {
                    ("200 OK", r#"{"status":"ok","yuriVersion":"0.4.0-beta.25"}"#)
                } else if first_line.starts_with("POST /auth/session") {
                    let size = req.lines().filter_map(|line| line.split_once(':'))
                        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                        .unwrap().1.trim().parse::<usize>().unwrap();
                    let mut bytes = vec![0; size];
                    reader.read_exact(&mut bytes).unwrap();
                    let login: Value = serde_json::from_slice(&bytes).unwrap();
                    if login["password"] == "managed-secret-32" && login["managedSsh"] == true
                    {
                        ("200 OK", r#"{"authenticated":true,"clientToken":"minted-client-token"}"#)
                    } else {
                        ("401 Unauthorized", r#"{"error":"invalid"}"#)
                    }
                } else if first_line.starts_with("GET /api/config/settings") {
                    if req.contains("Bearer minted-client-token") {
                        ("200 OK", r#"{"ok":true}"#)
                    } else {
                        ("401 Unauthorized", r#"{"error":"UI authentication required","locked":true}"#)
                    }
                } else {
                    ("404 Not Found", "{}")
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let (token, version) = probe_and_authenticate_tunnel(
            &format!("http://127.0.0.1:{port}"),
            None,
            &["stale-token".to_owned()],
            || Some("managed-secret-32".to_owned()),
        )
        .expect("should mint token using managed password");
        server.join().expect("server thread");

        assert_eq!(token, "minted-client-token");
        assert_eq!(version.as_deref(), Some("0.4.0-beta.25"));
    }

    #[test]
    fn probe_and_authenticate_tunnel_returns_auth_required_without_managed_password_and_unlock_failed_on_bad_password() {
        use std::io::{Read, Write};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let port = listener.local_addr().unwrap().port();

        let server = std::thread::spawn(move || {
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let (status, body) = if first_line.starts_with("GET /health") {
                    ("200 OK", r#"{"status":"ok","version":"0.5.0"}"#)
                } else if first_line.starts_with("POST /auth/session") {
                    ("401 Unauthorized", r#"{"error":"bad_password"}"#)
                } else if first_line.starts_with("GET /api/config/settings") {
                    ("401 Unauthorized", r#"{"error":"UI authentication required","locked":true}"#)
                } else {
                    ("404 Not Found", "{}")
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let url = format!("http://127.0.0.1:{port}");
        let err1 = probe_and_authenticate_tunnel(&url, None, &[], || None).unwrap_err();
        assert_eq!(err1, "auth_required");

        let err2 = probe_and_authenticate_tunnel(&url, Some("wrong-pw"), &[], || {
            panic!("explicit password failure must not fall back to managed password")
        })
        .unwrap_err();
        assert_eq!(err2, "unlock_failed");

        server.join().expect("server thread");
    }

    #[test]
    fn build_ssh_install_and_restart_scripts_validate_inputs_and_preserve_runtime_data() {
        assert!(is_valid_release_version("0.4.0-beta.42"));
        assert!(is_valid_release_version("1.2.3"));
        assert!(!is_valid_release_version(""));
        assert!(!is_valid_release_version("0.4.0; id"));
        assert!(!is_valid_release_version("-oProxyCommand=id"));

        assert_eq!(
            build_ssh_install_script(Some("0.4.0; rm -rf /"), Some("bun")).unwrap_err(),
            "invalid_target_version"
        );
        let bun_script = build_ssh_install_script(Some("v0.4.0-beta.42"), Some("bun"))
            .expect("valid bun script");
        assert!(bun_script.contains("TARGET_VERSION='0.4.0-beta.42'"));
        assert!(bun_script.contains("PREF='bun'"));
        assert!(bun_script.contains("@yuriai/web@0.4.0-beta.42"));
        assert!(bun_script.contains("\"_bun\" add -g \"$PKG_SPEC\" --trust") || bun_script.contains("\"$_bun\" add -g \"$PKG_SPEC\" --trust"));

        let portable_script =
            build_ssh_install_script(Some("0.4.0-beta.42"), Some("download_release"))
                .expect("valid portable script");
        assert!(portable_script.contains("PREF='portable'"));
        assert!(portable_script.contains("install.sh"));

        assert_eq!(build_ssh_restart_script(0, None).unwrap_err(), "invalid_remote_port");
        let restart_script = build_ssh_restart_script(48250, None).expect("valid restart script");
        assert!(restart_script.contains("PORT='48250'"));
        assert!(restart_script.contains("export YURI_DATA_DIR=\"$DATA_DIR\""));
        assert!(restart_script.contains("export YURI_RUNTIME=\"ssh-remote\""));
        assert!(restart_script.contains("export YURI_UI_PASSWORD=\"$UI_PASS\""));
        assert!(restart_script.contains("current/runtime/bun"));
        assert!(restart_script.contains("current/runtime/node"));
        assert!(restart_script.contains("run_yuri_cmd \"$YURI_BIN\" serve --port \"$PORT\""));
        assert!(!restart_script.contains("echo \"$UI_PASS\""));
        assert!(restart_script.contains("setopt nonomatch nullglob"));
        assert!(restart_script.contains("/codev/opt/nodejs"));
        assert!(restart_script.contains("$HOME/.npm/node_modules/bin"));

        let boot_script = build_ssh_bootstrap_start_script(Some(48250), Some("bun"));
        assert!(boot_script.contains("PKG_SPEC='@yuriai/web@latest'"));
        assert!(boot_script.contains("IFS= read -r BOOTSTRAP_PASS || true"));
        assert!(boot_script.contains("PREFERRED_PORT='48250'"));
        assert!(boot_script.contains("export YURI_DATA_DIR=\"$DATA_DIR\""));
        assert!(boot_script.contains("export YURI_RUNTIME=\"ssh-remote\""));
        assert!(boot_script.contains("export YURI_UI_PASSWORD=\"$UI_PASS\""));
        assert!(boot_script.contains("current/runtime/bun"));
        assert!(boot_script.contains("current/runtime/node"));
        assert!(boot_script.contains("run_yuri_cmd \"$YURI_BIN\" serve --port \"$PORT\" --host 127.0.0.1 --json"));

        // Managed SSH promotes a Node-backed daemon to Bun + Rust, while leaving Bun, external, and foreground hosts untouched.
        assert!(should_promote_managed_remote_to_bun(
            false,
            Some(&json!({ "status": "ok", "jsRuntime": "node", "nativeEngineMode": "ts-fallback" })),
            Some("daemon"),
        ));
        assert!(should_promote_managed_remote_to_bun(
            false,
            Some(&json!({ "status": "ok", "nativeEngineMode": "ts-fallback" })),
            None,
        ));
        assert!(!should_promote_managed_remote_to_bun(
            false,
            Some(&json!({ "status": "ok", "jsRuntime": "bun", "nativeEngineMode": "rust-ffi" })),
            Some("daemon"),
        ));
        assert!(!should_promote_managed_remote_to_bun(
            true,
            Some(&json!({ "status": "ok", "jsRuntime": "node" })),
            Some("daemon"),
        ));
        assert!(!should_promote_managed_remote_to_bun(
            false,
            Some(&json!({ "status": "ok", "jsRuntime": "node" })),
            Some("foreground"),
        ));

        // Managed SSH promotes an already-running web daemon lacking relay support,
        // while leaving external hosts, already-allowed hosts, and foreground services untouched.
        let relay_disallowed = json!({ "hostAllowed": false, "state": "unavailable" });
        let relay_allowed = json!({ "hostAllowed": true, "state": "disabled" });
        let web_info = json!({ "runtime": "web" });
        let ssh_info = json!({ "runtime": "ssh-remote" });
        assert!(should_promote_managed_remote_for_relay(
            false,
            Some(&relay_disallowed),
            Some(&web_info),
            Some("daemon"),
        ));
        assert!(should_promote_managed_remote_for_relay(
            false,
            Some(&relay_disallowed),
            Some(&web_info),
            None,
        ));
        assert!(!should_promote_managed_remote_for_relay(
            true,
            Some(&relay_disallowed),
            Some(&web_info),
            Some("daemon"),
        ));
        assert!(!should_promote_managed_remote_for_relay(
            false,
            Some(&relay_allowed),
            Some(&web_info),
            Some("daemon"),
        ));
        assert!(!should_promote_managed_remote_for_relay(
            false,
            Some(&relay_disallowed),
            Some(&ssh_info),
            Some("daemon"),
        ));
        assert!(!should_promote_managed_remote_for_relay(
            false,
            Some(&relay_disallowed),
            Some(&web_info),
            Some("foreground"),
        ));
        assert!(boot_script.contains("setopt nonomatch nullglob"));
        assert!(boot_script.contains("/codev/opt/nodejs"));
        assert!(boot_script.contains("npm prefix -g"));
        assert!(!boot_script.contains("echo \"$UI_PASS\""));

        assert_eq!(
            extract_ssh_error_detail(
                "Warning: Permanently added '[host]:36000' (ED25519) to the list of known hosts.\nnpm warn using --force Recommended protections disabled.\nnpm error code ETARGET\nnpm error notarget No matching version found for @yuriai/web@0.4.0-beta.45.\n",
                "",
                Some(1),
            ),
            "npm error code ETARGET | npm error notarget No matching version found for @yuriai/web@0.4.0-beta.45."
        );

        assert_eq!(parse_bootstrap_started_port("started:48250"), Some(48250));
        assert_eq!(parse_bootstrap_started_port("noise\nstarted:3456\n"), Some(3456));
        assert_eq!(parse_bootstrap_started_port("invalid"), None);
    }

    #[test]
    fn legacy_import_merges_multiple_sources_and_preserves_install_method_and_mode() {
        let dir = std::env::temp_dir().join(format!("yuri-ssh-merge-legacy-{}", random_uuid()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let electron_settings = dir.join("electron-settings.json");
        let cli_settings = dir.join("cli-settings.json");
        let ssh_hosts_path = dir.join("ssh-hosts.json");

        std::fs::write(
            &electron_settings,
            serde_json::to_vec_pretty(&json!({
                "desktopSshInstances": [{
                    "id": "ssh-electron-1",
                    "nickname": "Electron Box",
                    "sshParsed": { "destination": "alice@10.0.0.10", "args": ["-p", "2222"] },
                    "remoteYuri": { "mode": "managed", "installMethod": "bun", "preferredPort": 4123 }
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            &cli_settings,
            serde_json::to_vec_pretty(&json!({
                "desktopSshInstances": [{
                    "id": "ssh-cli-2",
                    "nickname": "CLI Box",
                    "sshParsed": { "destination": "bob@10.0.0.11", "args": [] },
                    "remoteYuri": { "mode": "external", "preferredPort": 3456 }
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let mgr = SshManager::new_with_legacy_import(
            None,
            ssh_hosts_path.clone(),
            &[electron_settings.clone(), cli_settings.clone()],
        );
        let (hosts, _) = mgr.list();
        assert_eq!(hosts.len(), 2);
        let h1 = hosts.iter().find(|h| h.id == "ssh-electron-1").unwrap();
        assert_eq!(h1.install_method.as_deref(), Some("bun"));
        assert_eq!(h1.remote_mode.as_deref(), Some("managed"));
        assert_eq!(h1.remote_port, Some(4123));

        let h2 = hosts.iter().find(|h| h.id == "ssh-cli-2").unwrap();
        assert_eq!(h2.remote_mode.as_deref(), Some("external"));
        assert_eq!(h2.remote_port, Some(3456));

        // Removing h1 must persist legacy_migrated=true and never resurrect h1 on reload.
        mgr.remove_host("ssh-electron-1").unwrap();
        let mgr2 = SshManager::new_with_legacy_import(
            None,
            ssh_hosts_path,
            &[electron_settings, cli_settings],
        );
        assert_eq!(mgr2.list().0.len(), 1);
        assert_eq!(mgr2.list().0[0].id, "ssh-cli-2");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn check_update_discovers_a_published_release_only_for_managed_hosts() {
        use std::io::{Read, Write};

        let dir = std::env::temp_dir().join(format!("yuri-ssh-check-fallback-{}", random_uuid()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let ssh_hosts_path = dir.join("ssh-hosts.json");
        let legacy_settings = dir.join("settings.json");
        std::fs::write(
            &legacy_settings,
            serde_json::to_vec_pretty(&json!({
                "desktopSshInstances": [
                    {
                        "id": "managed-1",
                        "nickname": "Managed",
                        "sshParsed": { "destination": "alice@10.0.0.10", "args": [] },
                        "remoteYuri": { "mode": "managed", "installMethod": "bun" }
                    },
                    {
                        "id": "external-1",
                        "nickname": "External",
                        "sshParsed": { "destination": "bob@10.0.0.11", "args": [] },
                        "remoteYuri": { "mode": "external" }
                    }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            for _ in 0..9 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let (status, body) = if first_line.starts_with("GET /health") {
                    ("200 OK", r#"{"status":"ok","version":"0.4.0-beta.20"}"#)
                } else if first_line.starts_with("GET /api/system/update") {
                    (
                        "200 OK",
                        r#"{"currentVersion":"0.4.0-beta.20","supported":false,"reason":"host_update_unsupported"}"#,
                    )
                } else {
                    ("404 Not Found", r#"{"error":"not_found"}"#)
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let mgr = SshManager::new_with_legacy_import(
            None,
            ssh_hosts_path,
            std::slice::from_ref(&legacy_settings),
        );
        let dummy_child = || {
            #[cfg(target_os = "windows")]
            {
                Command::new("cmd").args(["/C", "exit", "0"]).spawn().unwrap()
            }
            #[cfg(not(target_os = "windows"))]
            {
                Command::new("true").spawn().unwrap()
            }
        };
        {
            let mut guard = mgr.inner.lock().unwrap();
            for host_id in ["managed-1", "external-1"] {
                guard.tunnels.insert(
                    host_id.to_owned(),
                    ActiveTunnel {
                        run_id: random_uuid(),
                        local_port: port,
                        remote_port: 3456,
                        local_url: format!("http://127.0.0.1:{port}"),
                        child: Arc::new(Mutex::new(dummy_child())),
                        intentional_stop: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                    },
                );
            }
        }

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let managed = rt
            .block_on(mgr.check_update_with(
                "managed-1",
                None,
                "tok".to_owned(),
                |url| {
                    assert!(url.starts_with("https://registry.npmjs.org/"));
                    Ok(json!({ "latest": "0.3.11", "beta": "0.4.0-beta.38" }))
                },
            ))
            .expect("managed check");
        assert!(managed.check.supported);
        assert!(managed.check.update_available);
        assert_eq!(managed.check.target_version.as_deref(), Some("0.4.0-beta.38"));
        assert_eq!(managed.check.method, "npm");
        assert_eq!(managed.check.endpoint, None);

        let stable = rt
            .block_on(mgr.check_update_with(
                "managed-1",
                Some("stable".to_owned()),
                "tok".to_owned(),
                |_| Ok(json!({ "latest": "0.3.11", "beta": "0.4.0-beta.38" })),
            ))
            .expect("stable check");
        assert!(!stable.check.update_available);
        assert_eq!(stable.check.target_version, None);

        let external = rt
            .block_on(mgr.check_update("external-1", None, "tok".to_owned()))
            .expect("external check");
        assert!(!external.check.supported);
        assert!(!external.check.update_available);
        assert_eq!(external.check.target_version, None);

        server.join().expect("server thread");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parse_ssh_install_output_extracts_method_and_version_markers() {
        assert_eq!(
            parse_ssh_install_output(
                "yuri_installed_method:bun\nyuri_installed_version:0.4.5-beta.2\n0.4.5-beta.2\n"
            ),
            (Some("0.4.5-beta.2".to_owned()), Some("bun".to_owned()))
        );
        assert_eq!(
            parse_ssh_install_output("0.4.5-beta.2\n"),
            (Some("0.4.5-beta.2".to_owned()), None)
        );
        assert_eq!(
            parse_ssh_install_output("yuri_installed_method:unknown\nyuri_installed_version:1.0.0\n"),
            (Some("1.0.0".to_owned()), None)
        );
        assert_eq!(parse_ssh_install_output("   \n"), (None, None));
    }

    #[cfg(unix)]
    #[test]
    fn ssh_install_and_restart_scripts_resolve_exact_installer_binary_across_shells() {
        use std::os::unix::fs::PermissionsExt;

        fn write_exec(path: &std::path::Path, content: &str) {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).expect("create parent dirs");
            }
            std::fs::write(path, content).expect("write script");
            let mut perms = std::fs::metadata(path).expect("metadata").permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(path, perms).expect("chmod");
        }

        fn make_fake_yuri_js(version: &str, tag: &str, log_file: &std::path::Path) -> String {
            format!(
                "#!/usr/bin/env node\n\
                 if [ \"${{1:-}}\" = \"--version\" ]; then printf '%s\\n' '{version}'; exit 0; fi\n\
                 printf '%s|%s|%s|%s\\n' '{tag}' '{version}' \"${{1:-}}\" \"${{YURI_BUN_BINARY:-}}\" >> '{}'\n",
                log_file.display()
            )
        }

        fn make_fake_portable_yuri(version: &str, log_file: &std::path::Path) -> String {
            format!(
                "#!/bin/sh\n\
                 if [ \"${{1:-}}\" = \"--version\" ]; then printf '%s\\n' '{version}'; exit 0; fi\n\
                 printf 'portable|%s|%s|%s\\n' '{version}' \"${{1:-}}\" \"${{FAKE_INVOKED_BY_BUN:-}}\" >> '{}'\n",
                log_file.display()
            )
        }

        let shells: Vec<&str> = ["/bin/sh", "/bin/bash", "/bin/zsh"]
            .into_iter()
            .filter(|s| std::path::Path::new(s).is_file())
            .collect();
        assert!(!shells.is_empty(), "expected at least one POSIX shell");

        for shell in shells {
            let root = std::env::temp_dir().join(format!(
                "yuri-ssh-script-test-{}-{}",
                std::path::Path::new(shell)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("sh"),
                random_uuid()
            ));
            let home = root.join("home");
            let bun_bin_dir = home.join(".bun/bin");
            let npm_prefix = home.join(".npm/node_modules");
            let npm_bin_dir = npm_prefix.join("bin");
            let nvm_bin_dir = home.join(".nvm/versions/node/v22.0.0/bin");
            let portable_yuri = home.join(".local/share/yuri/current/yuri");
            let restart_log = root.join("restart.log");

            // Populate stale binaries across npm, nvm, and portable to verify shadowing cannot break resolution.
            write_exec(
                &npm_bin_dir.join("yuri"),
                &make_fake_yuri_js("0.4.4-beta.16", "npm-stale", &restart_log),
            );
            write_exec(
                &nvm_bin_dir.join("yuri"),
                &make_fake_yuri_js("0.4.4-beta.10", "nvm-stale", &restart_log),
            );
            write_exec(
                &portable_yuri,
                &make_fake_portable_yuri("0.4.3", &restart_log),
            );

            // Fake bun supporting `pm bin -g`, `add -g`, and executing JS yuri scripts.
            write_exec(
                &bun_bin_dir.join("bun"),
                &format!(
                    r#"#!/bin/sh
set -eu
if [ "${{1:-}}" = "pm" ] && [ "${{2:-}}" = "bin" ] && [ "${{3:-}}" = "-g" ]; then
  printf '%s\n' "{bun_bin}"
  exit 0
fi
if [ "${{1:-}}" = "add" ] && [ "${{2:-}}" = "-g" ]; then
  if [ "${{FAKE_BUN_ADD_FAIL:-0}}" = "1" ]; then
    echo "simulated bun registry failure" >&2
    exit 1
  fi
  i=0
  while [ "$i" -lt 40 ]; do
    printf 'bun-install-progress-line-%s-0123456789abcdefghijklmnopqrstuvwxyz\n' "$i"
    i=$((i + 1))
  done
  spec="${{3:-@yuriai/web@0.4.5-beta.2}}"
  ver="${{FAKE_BUN_ADD_STALE_VER:-${{spec##*@}}}}"
  cat > "{bun_bin}/yuri" <<EOF
#!/usr/bin/env node
if [ "\${{1:-}}" = "--version" ]; then printf '%s\n' "$ver"; exit 0; fi
printf 'bun|%s|%s|%s\n' "$ver" "\${{1:-}}" "\${{YURI_BUN_BINARY:-}}" >> "{log}"
EOF
  chmod +x "{bun_bin}/yuri"
  exit 0
fi
script="$1"
shift
FAKE_INVOKED_BY_BUN=1 exec /bin/sh "$script" "$@"
"#,
                    bun_bin = bun_bin_dir.display(),
                    log = restart_log.display(),
                ),
            );

            // Fake npm installed inside nvm dir so REMOTE_SHELL_PATH_SETUP discovers it and runs `npm prefix -g`.
            write_exec(
                &nvm_bin_dir.join("npm"),
                &format!(
                    r#"#!/bin/sh
set -eu
if [ "${{1:-}}" = "prefix" ] && [ "${{2:-}}" = "-g" ]; then
  printf '%s\n' "{npm_prefix}"
  exit 0
fi
if [ "${{1:-}}" = "install" ] && [ "${{2:-}}" = "-g" ]; then
  spec="${{3:-@yuriai/web@0.4.5-beta.2}}"
  ver="${{spec##*@}}"
  printf 'added 123 packages in 1s\n'
  cat > "{npm_bin}/yuri" <<EOF
#!/usr/bin/env node
if [ "\${{1:-}}" = "--version" ]; then printf '%s\n' "$ver"; exit 0; fi
printf 'npm|%s|%s|%s\n' "$ver" "\${{1:-}}" "\${{YURI_BUN_BINARY:-}}" >> "{log}"
EOF
  chmod +x "{npm_bin}/yuri"
  exit 0
fi
exit 0
"#,
                    npm_prefix = npm_prefix.display(),
                    npm_bin = npm_bin_dir.display(),
                    log = restart_log.display(),
                ),
            );

            let run_script = |script: &str, envs: &[(&str, &str)]| {
                let mut cmd = Command::new(shell);
                cmd.arg("-c")
                    .arg(script)
                    .env_clear()
                    .env("HOME", &home)
                    .env("PATH", "/usr/bin:/bin");
                for (k, v) in envs {
                    cmd.env(k, v);
                }
                cmd.output().expect("execute shell script")
            };

            // Case 1: Bun upgrade succeeds despite stale npm/nvm/portable binaries and noisy >1KB stdout.
            let install_bun =
                build_ssh_install_script(Some("0.4.5-beta.2"), Some("bun")).expect("bun script");
            let out = run_script(&install_bun, &[]);
            assert!(
                out.status.success(),
                "[{shell}] bun install failed: stdout={}, stderr={}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            let sanitized_stdout = sanitize_log_line(&String::from_utf8_lossy(&out.stdout));
            assert_eq!(
                parse_ssh_install_output(&sanitized_stdout),
                (Some("0.4.5-beta.2".to_owned()), Some("bun".to_owned())),
                "[{shell}] stdout={sanitized_stdout}"
            );

            // Restart with method=bun must launch the upgraded bun binary via bun (not stale npm/portable).
            let _ = std::fs::remove_file(&restart_log);
            let restart_bun =
                build_ssh_restart_script_with_mode(48250, false, Some("bun")).expect("restart");
            let out = run_script(&restart_bun, &[]);
            assert!(
                out.status.success(),
                "[{shell}] bun restart failed: stderr={}",
                String::from_utf8_lossy(&out.stderr)
            );
            let log = std::fs::read_to_string(&restart_log).expect("read bun restart log");
            assert!(
                log.contains("bun|0.4.5-beta.2|serve|") && log.contains(&bun_bin_dir.join("bun").display().to_string()),
                "[{shell}] unexpected bun restart log: {log}"
            );

            // Case 2: Npm upgrade succeeds despite newer bun and stale portable binaries, and restarts npm binary.
            let install_npm =
                build_ssh_install_script(Some("0.4.6-beta.1"), Some("npm")).expect("npm script");
            let out = run_script(&install_npm, &[]);
            assert!(
                out.status.success(),
                "[{shell}] npm install failed: stderr={}",
                String::from_utf8_lossy(&out.stderr)
            );
            assert_eq!(
                parse_ssh_install_output(&String::from_utf8_lossy(&out.stdout)),
                (Some("0.4.6-beta.1".to_owned()), Some("npm".to_owned()))
            );
            let _ = std::fs::remove_file(&restart_log);
            let restart_npm =
                build_ssh_restart_script_with_mode(48250, false, Some("npm")).expect("restart");
            let out = run_script(&restart_npm, &[]);
            assert!(
                out.status.success(),
                "[{shell}] npm restart failed: stderr={}",
                String::from_utf8_lossy(&out.stderr)
            );
            let log = std::fs::read_to_string(&restart_log).expect("read npm restart log");
            assert!(
                log.contains("npm|0.4.6-beta.1|serve|"),
                "[{shell}] unexpected npm restart log: {log}"
            );

            // Case 3: Bun install failure falls back to npm and reports actual method=npm.
            let install_fallback =
                build_ssh_install_script(Some("0.4.7-beta.1"), Some("bun")).expect("fallback");
            let out = run_script(&install_fallback, &[("FAKE_BUN_ADD_FAIL", "1")]);
            assert!(
                out.status.success(),
                "[{shell}] bun->npm fallback failed: stderr={}",
                String::from_utf8_lossy(&out.stderr)
            );
            assert_eq!(
                parse_ssh_install_output(&String::from_utf8_lossy(&out.stdout)),
                (Some("0.4.7-beta.1".to_owned()), Some("npm".to_owned()))
            );

            // Case 4: Real version mismatch reports clear diagnostic including expected version and method.
            let out = run_script(&install_bun, &[("FAKE_BUN_ADD_STALE_VER", "0.4.4-beta.16")]);
            assert!(!out.status.success(), "[{shell}] mismatch must fail");
            let detail = extract_ssh_error_detail(
                &String::from_utf8_lossy(&out.stderr),
                &String::from_utf8_lossy(&out.stdout),
                out.status.code(),
            );
            assert!(
                detail.contains("ssh_upgrade_version_mismatch:0.4.4-beta.16")
                    && detail.contains("expected=0.4.5-beta.2")
                    && detail.contains("method=bun"),
                "[{shell}] unexpected mismatch detail: {detail}"
            );

            // Case 5: Portable shell wrapper runs directly without being fed into bun.
            let _ = std::fs::remove_file(&restart_log);
            let restart_portable =
                build_ssh_restart_script_with_mode(48250, false, Some("portable"))
                    .expect("portable restart");
            let out = run_script(&restart_portable, &[]);
            assert!(
                out.status.success(),
                "[{shell}] portable restart failed: stderr={}",
                String::from_utf8_lossy(&out.stderr)
            );
            let log = std::fs::read_to_string(&restart_log).expect("read portable restart log");
            assert!(
                log.contains("portable|0.4.3|serve|\n"),
                "[{shell}] portable wrapper should run directly, not via bun: {log}"
            );

            let _ = std::fs::remove_dir_all(root);
        }
    }
}
