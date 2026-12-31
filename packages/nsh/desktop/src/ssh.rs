use crate::os::random_uuid;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;
const DEFAULT_REMOTE_PORT: u16 = 3456;
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SshHostConfig {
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
    if !cfg
        .host
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || ".-_:=%".contains(c))
    {
        return Err("invalid_ssh_host".into());
    }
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

pub fn build_ssh_exec_args(cfg: &SshHostConfig, remote_cmd: &str) -> Result<Vec<String>, String> {
    validate_ssh_host_config(cfg)?;
    let mut args = vec![
        "-T".to_owned(),
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        "ClearAllForwardings=yes".to_owned(),
        "-o".to_owned(),
        "ControlPath=none".to_owned(),
        "-o".to_owned(),
        "StrictHostKeyChecking=yes".to_owned(),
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
fn make_ssh_agent(timeout_secs: u64) -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_connect(Some(Duration::from_secs(timeout_secs.min(5))))
        .timeout_global(Some(Duration::from_secs(timeout_secs)))
        .build()
        .into()
}

fn http_get_json(
    url: &str,
    token: &str,
    timeout_secs: u64,
) -> Result<(u16, Option<Value>), String> {
    let agent = make_ssh_agent(timeout_secs);
    let mut req = agent.get(url).header("accept", "application/json");
    if !token.is_empty() {
        req = req.header("authorization", &format!("Bearer {token}"));
    }
    let mut resp = req.call().map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let text = resp.body_mut().read_to_string().unwrap_or_default();
    let body = serde_json::from_str::<Value>(&text).ok();
    Ok((status, body))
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
    let mut resp = req.send(bytes.as_slice()).map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let text = resp.body_mut().read_to_string().unwrap_or_default();
    let body = serde_json::from_str::<Value>(&text).ok();
    Ok((status, body))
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
        .map_err(|e| format!("ssh_exec_failed: {}", e.to_string()))?;
    if let Some(payload) = stdin_payload
        && let Some(mut stdin) = child.stdin.take()
    {
        use std::io::Write;
        let _ = stdin.write_all(payload.as_bytes());
        let _ = stdin.write_all(b"\n");
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("ssh_exec_failed: {}", e.to_string()))?;
    if !output.status.success() {
        return Err("ssh_exec_failed".into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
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
IFS= read -r DEPLOY_PROFILE || exit 1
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
export YURI_RUNTIME="web"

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

if [ ! -e "$DATA_DIR/tandem-deployment" ]; then
  umask 077
  mkdir -p "$DATA_DIR"
  mkdir -m 700 "$DATA_DIR/tandem-deployment"
  printf '%s\n' "$DEPLOY_PROFILE" > "$DATA_DIR/tandem-deployment/profile.tmp"
  mv "$DATA_DIR/tandem-deployment/profile.tmp" "$DATA_DIR/tandem-deployment/profile.json"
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

fn remote(cfg: &SshHostConfig, port: u16, input: Value) -> Result<Value, String> {
    let script = include_str!("enroll.cjs").replace('\'', "'\\''");
    let command = format!(
        "set -eu\n{REMOTE_SHELL_PATH_SETUP}\n{REMOTE_BUN_HELPERS}\nexec \"$(find_bun_bin)\" -e '{script}' {port}"
    );
    let output = run_ssh_exec_script_with_stdin(cfg, &command, Some(&input.to_string()))?;
    serde_json::from_str(output.lines().last().unwrap_or_default())
        .map_err(|_| "invalid_deployment_response".into())
}

fn verified_request(owner: &Value, pending: &Value, join: &Value, id: &str) -> bool {
    [
        "accountId",
        "appId",
        "networkId",
        "deviceIdentity",
        "instanceId",
    ]
    .iter()
    .all(|k| join[k].as_str().is_some_and(|v| !v.is_empty()))
        && join["requestId"] == id
        && join["status"] == "pending"
        && ["accountId", "appId", "networkId"]
            .iter()
            .all(|k| join[k] == owner[k])
        && pending["requests"]
            .as_array()
            .is_some_and(|requests| requests.contains(join))
}

pub fn deploy(local: crate::local_server::LocalServerReady, input: Value) -> Result<Value, String> {
    let expected_owner = input["owner"].clone();
    let cfg: SshHostConfig = serde_json::from_value(input).map_err(|_| "invalid_ssh_host")?;
    validate_ssh_host_config(&cfg)?;
    let call = |path: &str, body: Option<Value>| {
        let url = format!("http://127.0.0.1:{}/api/yuri/swarm/{path}", local.port);
        match if let Some(body) = body {
            http_post_json(&url, &local.client_token, &body, 20)
        } else {
            http_get_json(&url, &local.client_token, 20)
        } {
            Ok((200, Some(value))) => Ok(value),
            _ => Err("local_enrollment_failed".to_owned()),
        }
    };
    let status = call("status", None)?;
    let owner = &status["self"];
    if status["connected"] != true
        || !owner["deviceId"].is_string()
        || owner["deviceId"] != expected_owner
    {
        return Err("login_required".into());
    }
    let bootstrap = build_ssh_bootstrap_start_script(cfg.remote_port, None);
    let profile = call("account/deploymentProfile", None)?;
    if profile["issuerId"] != owner["issuerId"] {
        return Err("owner_changed".into());
    }
    let output = run_ssh_exec_script_with_stdin(
        &cfg,
        &bootstrap,
        Some(&format!("{}\n{profile}", random_uuid())),
    )?;
    let port = parse_bootstrap_started_port(&output)
        .filter(|p| *p > 0)
        .ok_or("bootstrap_failed")?;
    if call("status", None)?["self"] != *owner {
        return Err("owner_changed".into());
    }
    let ticket = call("account/createLoginTicket", Some(json!({})))?;
    let id = random_uuid();
    let response = remote(
        &cfg,
        port,
        json!({"ticket":ticket["ticket"],"issuerId":ticket["issuerId"],"requestId":id}),
    )?;
    let join = &response["joinRequest"];
    let pending = call("account/pending", None)?;
    let current = call("status", None)?;
    if current["self"] != *owner
        || response["state"] != "pending"
        || !verified_request(owner, &pending, join, &id)
    {
        return Err("unexpected_applicant".into());
    }
    call(
        "account/approve",
        Some(json!({"joinRequestId":id,"expectedEpoch":current["membershipEpoch"]})),
    )?;
    let result = remote(
        &cfg,
        port,
        json!({"joinRequestId":id,"owner":owner,"join":join}),
    )?;
    if result["deviceId"] != join["deviceIdentity"] || result["instanceId"] != join["instanceId"] {
        return Err("claim_failed".into());
    }
    Ok(json!({"deviceId":result["deviceId"],"instanceId":result["instanceId"]}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires a disposable signed-in local gateway and an isolated SSH target"]
    fn deploy_disposable_node() {
        let port = std::env::var("YURI_QA_GATEWAY_PORT")
            .unwrap()
            .parse()
            .unwrap();
        let host = std::env::var("YURI_QA_SSH_HOST").unwrap();
        let url = format!("http://127.0.0.1:{port}");
        let base = format!("{url}/api/yuri/swarm");
        let owner = http_get_json(&format!("{base}/status"), "", 5)
            .unwrap()
            .1
            .unwrap();
        let local = crate::local_server::LocalServerReady {
            url,
            port,
            client_token: String::new(),
            open_code_ready: false,
            open_code_running: false,
            runtime_kind: String::new(),
            native_engine_mode: String::new(),
            open_code_mode: String::new(),
            terminal_available: false,
        };
        let node = deploy(
            local,
            json!({"host":host,"owner":owner["self"]["deviceId"]}),
        )
        .unwrap();
        for _ in 0..20 {
            let (_, reply) = http_post_json(
                &format!("{base}/nodes/check"),
                "",
                &json!({"targets":[node]}),
                30,
            )
            .unwrap();
            let reply = reply.unwrap();
            let result = &reply["nodes"][0];
            if result["state"] != "offline" {
                assert_eq!(result["instanceId"], node["instanceId"]);
                assert!(result["currentVersion"].is_string());
                return;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        panic!("node never advertised the update service");
    }

    #[test]
    fn deployment_is_exec_only_and_checks_the_exact_applicant() {
        let cfg = serde_json::from_value(json!({"host":"build"})).unwrap();
        let args = build_ssh_exec_args(&cfg, "true").unwrap();
        assert!(args.contains(&"ClearAllForwardings=yes".to_string()));
        assert!(!args.iter().any(|a| a == "-L" || a == "-N"));
        assert!(
            build_ssh_exec_args(
                &SshHostConfig {
                    host: "-oProxyCommand=id".into(),
                    ..cfg
                },
                "true"
            )
            .is_err()
        );
        let owner = json!({"accountId":"a","appId":"yuri","networkId":"n"});
        let mut join = json!({"accountId":"a","appId":"yuri","networkId":"n","requestId":"r","instanceId":"i","deviceIdentity":"d","status":"pending"});
        let pending = json!({"requests":[join]});
        assert!(verified_request(&owner, &pending, &join, "r"));
        join["instanceId"] = json!("another");
        assert!(!verified_request(&owner, &pending, &join, "r"));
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
}
