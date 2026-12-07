use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::{IpAddr, Ipv6Addr};

use serde::Deserialize;
use yuri_relay_core::{
    LIMIT_KEYS, Limits, MAX_SAFE_INTEGER, PushLimits, is_push_bundle_id, validate_relay_path,
};

pub const DEFAULT_RELAY_HOST: &str = "127.0.0.1";
pub const DEFAULT_RELAY_PORT: u16 = 8787;
pub const DEFAULT_RELAY_PATH: &str = "/ws";

pub const DEFAULT_PUSH_HOST: &str = "127.0.0.1";
pub const DEFAULT_PUSH_PORT: u16 = 8788;
pub const DEFAULT_PUSH_DATABASE_PATH: &str = "./data/push-relay.sqlite";
pub const DEFAULT_PUSH_BUNDLE_ID: &str = "com.yee94.yuri";

pub const RELAY_ENV_PREFIX: &str = "YURI_RELAY_SERVER_";
pub const PUSH_ENV_PREFIX: &str = "YURI_PUSH_RELAY_";
pub const PUSH_APNS_ENV_PREFIX: &str = "YURI_PUSH_RELAY_APNS_";

pub const RELAY_HELP_TEXT: &str = "Usage: yuri-relay [--host HOST] [--port PORT] [--path PATH] [--public-url WS_URL] [--trust-proxy] [--json] [--quiet] [--healthcheck]\nEnable --trust-proxy only when public ingress reaches this relay through a trusted reverse proxy.";
pub const PUSH_HELP_TEXT: &str = "Usage: yuri-push-relay [--host HOST] [--port PORT] [--trust-proxy] [--json] [--quiet] [--healthcheck]\nEnable --trust-proxy only when public ingress reaches this relay through a trusted reverse proxy.";

const PUSH_LIMIT_KEYS: &[&str] = &[
    "timestampSkewMs",
    "replayMs",
    "maxReplayEntries",
    "registerLimitPerMinute",
    "sendLimitPerMinute",
    "serverSendLimitPerMinute",
    "maxTokens",
    "maxInFlight",
];

#[derive(Debug, Default, Clone)]
pub struct ParsedRelayArgs {
    pub host: Option<String>,
    pub port: Option<String>,
    pub path: Option<String>,
    pub public_url: Option<String>,
    pub trust_proxy: Option<bool>,
    pub json: bool,
    pub quiet: bool,
    pub help: bool,
    pub version: bool,
    pub healthcheck: bool,
}

#[derive(Debug, Default, Clone)]
pub struct ParsedPushArgs {
    pub host: Option<String>,
    pub port: Option<String>,
    pub trust_proxy: Option<bool>,
    pub json: bool,
    pub quiet: bool,
    pub help: bool,
    pub version: bool,
    pub healthcheck: bool,
}

#[derive(Debug, Clone)]
pub struct RelayConfig {
    pub host: String,
    pub port: u16,
    pub path: String,
    pub public_url: Option<String>,
    pub trust_proxy: bool,
    pub limits: Limits,
}

#[derive(Debug, Clone)]
pub struct ApnsAppConfig {
    pub bundle_id: String,
    pub key_id: String,
    pub team_id: String,
    pub p8: String,
}

#[derive(Debug, Clone)]
pub struct ApnsConfig {
    pub primary: ApnsAppConfig,
    pub apps: Vec<ApnsAppConfig>,
    pub endpoint_override: Option<String>,
}

impl ApnsConfig {
    pub fn all_apps(&self) -> impl Iterator<Item = &ApnsAppConfig> {
        std::iter::once(&self.primary).chain(self.apps.iter())
    }

    pub fn allowed_bundle_ids(&self) -> HashSet<String> {
        self.all_apps().map(|a| a.bundle_id.clone()).collect()
    }
}

#[derive(Debug, Clone)]
pub struct PushRelayConfig {
    pub host: String,
    pub port: u16,
    pub database_path: String,
    pub trust_proxy: bool,
    pub limits: PushLimits,
    pub apns: ApnsConfig,
}

fn fail(name: &str) -> String {
    format!("Invalid {name}")
}

fn upper_snake(key: &str) -> String {
    let mut out = String::with_capacity(key.len() + 4);
    for ch in key.chars() {
        if ch.is_ascii_uppercase() {
            out.push('_');
            out.push(ch);
        } else {
            out.push(ch.to_ascii_uppercase());
        }
    }
    out
}

fn relay_env_name(key: &str) -> String {
    format!("{RELAY_ENV_PREFIX}{}", upper_snake(key))
}

fn push_env_name(key: &str) -> String {
    format!("{PUSH_ENV_PREFIX}{}", upper_snake(key))
}

fn env_non_empty<'a>(env: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    env.get(key)
        .map(String::as_str)
        .filter(|v| !v.trim().is_empty())
}

pub fn has_push_apns_env(env: &HashMap<String, String>) -> bool {
    env.iter()
        .any(|(k, v)| k.starts_with(PUSH_APNS_ENV_PREFIX) && !v.trim().is_empty())
}

pub fn normalize_pem(raw: &str) -> String {
    raw.replace("\\n", "\n").trim().to_string()
}

pub fn format_ws_url(host: &str, port: u16, path: &str) -> String {
    if host.parse::<Ipv6Addr>().is_ok() {
        format!("ws://[{host}]:{port}{path}")
    } else {
        format!("ws://{host}:{port}{path}")
    }
}

pub fn format_http_url(host: &str, port: u16) -> String {
    if host.parse::<Ipv6Addr>().is_ok() {
        format!("http://[{host}]:{port}")
    } else {
        format!("http://{host}:{port}")
    }
}

pub fn parse_relay_args(argv: &[String]) -> Result<ParsedRelayArgs, String> {
    let mut parsed = ParsedRelayArgs::default();
    let mut idx = 0;
    while idx < argv.len() {
        let arg = argv[idx].as_str();
        match arg {
            "--host" | "--port" | "--path" | "--public-url" => {
                idx += 1;
                let value = argv.get(idx).ok_or_else(|| fail(arg))?;
                if value.is_empty() || value.starts_with("--") {
                    return Err(fail(arg));
                }
                match arg {
                    "--host" => parsed.host = Some(value.clone()),
                    "--port" => parsed.port = Some(value.clone()),
                    "--path" => parsed.path = Some(value.clone()),
                    "--public-url" => parsed.public_url = Some(value.clone()),
                    _ => unreachable!(),
                }
            }
            "--trust-proxy" => parsed.trust_proxy = Some(true),
            "--no-trust-proxy" => parsed.trust_proxy = Some(false),
            "--json" => parsed.json = true,
            "--quiet" | "-q" => parsed.quiet = true,
            "--help" | "-h" => parsed.help = true,
            "--version" | "-v" => parsed.version = true,
            "--healthcheck" => parsed.healthcheck = true,
            _ => return Err(fail(arg)),
        }
        idx += 1;
    }
    Ok(parsed)
}

pub fn parse_push_args(argv: &[String]) -> Result<ParsedPushArgs, String> {
    let mut parsed = ParsedPushArgs::default();
    let mut idx = 0;
    while idx < argv.len() {
        let arg = argv[idx].as_str();
        match arg {
            "--host" | "--port" => {
                idx += 1;
                let value = argv.get(idx).ok_or_else(|| fail(arg))?;
                if value.is_empty() || value.starts_with("--") {
                    return Err(fail(arg));
                }
                match arg {
                    "--host" => parsed.host = Some(value.clone()),
                    "--port" => parsed.port = Some(value.clone()),
                    _ => unreachable!(),
                }
            }
            "--trust-proxy" => parsed.trust_proxy = Some(true),
            "--no-trust-proxy" => parsed.trust_proxy = Some(false),
            "--json" => parsed.json = true,
            "--quiet" | "-q" => parsed.quiet = true,
            "--help" | "-h" => parsed.help = true,
            "--version" | "-v" => parsed.version = true,
            "--healthcheck" => parsed.healthcheck = true,
            _ => return Err(fail(arg)),
        }
        idx += 1;
    }
    Ok(parsed)
}

fn parse_positive_safe_int(name: &str, value: &str) -> Result<u64, String> {
    let bytes = value.as_bytes();
    if bytes.is_empty()
        || !(b'1'..=b'9').contains(&bytes[0])
        || !bytes[1..].iter().all(u8::is_ascii_digit)
    {
        return Err(fail(name));
    }
    let num: u64 = value.parse().map_err(|_| fail(name))?;
    if num > MAX_SAFE_INTEGER {
        return Err(fail(name));
    }
    Ok(num)
}

fn parse_port(name: &str, value: &str) -> Result<u16, String> {
    let num = parse_positive_safe_int(name, value)?;
    if num > 65535 {
        return Err(fail(name));
    }
    Ok(num as u16)
}

fn parse_bool(name: &str, value: Option<&str>) -> Result<bool, String> {
    match value {
        None => Ok(false),
        Some("true" | "1") => Ok(true),
        Some("false" | "0") => Ok(false),
        Some(_) => Err(fail(name)),
    }
}

pub fn validate_host(name: &str, value: &str) -> Result<String, String> {
    if value.is_empty()
        || value.trim() != value
        || value.contains('/')
        || value.contains('\\')
        || value.contains('@')
    {
        return Err(fail(name));
    }
    if value.parse::<IpAddr>().is_ok() {
        return Ok(value.to_string());
    }
    if value.contains(':') || value.len() > 253 {
        return Err(fail(name));
    }
    for label in value.split('.') {
        let bytes = label.as_bytes();
        if bytes.is_empty() || bytes.len() > 63 {
            return Err(fail(name));
        }
        if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
            return Err(fail(name));
        }
        if !bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-') {
            return Err(fail(name));
        }
    }
    Ok(value.to_string())
}

fn validate_path(name: &str, value: &str) -> Result<String, String> {
    if !validate_relay_path(value) {
        return Err(fail(name));
    }
    Ok(value.to_string())
}

fn validate_public_url(name: &str, value: &str, expected_path: &str) -> Result<String, String> {
    if value.contains('?') || value.contains('#') || value.trim() != value {
        return Err(fail(name));
    }
    let (scheme, rest) = if let Some(r) = value.strip_prefix("ws://") {
        ("ws", r)
    } else if let Some(r) = value.strip_prefix("wss://") {
        ("wss", r)
    } else {
        return Err(fail(name));
    };

    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    if authority.is_empty() || authority.contains('@') {
        return Err(fail(name));
    }
    let (host, port_opt) = if let Some(after_open) = authority.strip_prefix('[') {
        let (ipv6, after_close) = after_open.split_once(']').ok_or_else(|| fail(name))?;
        if ipv6.parse::<Ipv6Addr>().is_err() {
            return Err(fail(name));
        }
        let port = if after_close.is_empty() {
            None
        } else {
            let p = after_close.strip_prefix(':').ok_or_else(|| fail(name))?;
            Some(parse_port_str_in_url(name, p)?)
        };
        (format!("[{ipv6}]"), port)
    } else {
        match authority.split_once(':') {
            Some((h, p)) => {
                validate_host(name, h)?;
                (h.to_ascii_lowercase(), Some(parse_port_str_in_url(name, p)?))
            }
            None => {
                validate_host(name, authority)?;
                (authority.to_ascii_lowercase(), None)
            }
        }
    };

    if !validate_relay_path(path) || path != expected_path {
        return Err(fail(name));
    }

    let default_port = if scheme == "wss" { 443 } else { 80 };
    let port_suffix = match port_opt {
        Some(Some(p)) if p != default_port => format!(":{p}"),
        _ => String::new(),
    };
    Ok(format!("{scheme}://{host}{port_suffix}{path}"))
}

fn parse_port_str_in_url(name: &str, p: &str) -> Result<Option<u16>, String> {
    if p.is_empty() {
        return Ok(None);
    }
    if !p.bytes().all(|b| b.is_ascii_digit()) {
        return Err(fail(name));
    }
    let num: u32 = p.parse().map_err(|_| fail(name))?;
    if num > 65535 {
        return Err(fail(name));
    }
    Ok(Some(num as u16))
}

fn validate_database_path(name: &str, value: &str) -> Result<String, String> {
    if value.is_empty() || value.trim() != value || value.contains('\0') {
        return Err(fail(name));
    }
    Ok(value.to_string())
}

pub fn resolve_relay_healthcheck_target(
    parsed: &ParsedRelayArgs,
    env: &HashMap<String, String>,
) -> Result<(String, u16), String> {
    let host_src = if parsed.host.is_some() {
        "--host".to_string()
    } else {
        relay_env_name("host")
    };
    let host_raw = parsed
        .host
        .as_deref()
        .or_else(|| env_non_empty(env, &relay_env_name("host")))
        .unwrap_or(DEFAULT_RELAY_HOST);
    let host = validate_host(&host_src, host_raw)?;

    let port_src = if parsed.port.is_some() {
        "--port".to_string()
    } else {
        relay_env_name("port")
    };
    let port_raw = parsed
        .port
        .as_deref()
        .or_else(|| env_non_empty(env, &relay_env_name("port")));
    let port = match port_raw {
        Some(raw) => parse_port(&port_src, raw)?,
        None => DEFAULT_RELAY_PORT,
    };
    Ok((host, port))
}

pub fn resolve_push_healthcheck_target(
    parsed: &ParsedPushArgs,
    env: &HashMap<String, String>,
) -> Result<(String, u16), String> {
    let host_src = if parsed.host.is_some() {
        "--host".to_string()
    } else {
        push_env_name("host")
    };
    let host_raw = parsed
        .host
        .as_deref()
        .or_else(|| env_non_empty(env, &push_env_name("host")))
        .unwrap_or(DEFAULT_PUSH_HOST);
    let host = validate_host(&host_src, host_raw)?;

    let port_src = if parsed.port.is_some() {
        "--port".to_string()
    } else {
        push_env_name("port")
    };
    let port_raw = parsed
        .port
        .as_deref()
        .or_else(|| env_non_empty(env, &push_env_name("port")));
    let port = match port_raw {
        Some(raw) => parse_port(&port_src, raw)?,
        None => DEFAULT_PUSH_PORT,
    };
    Ok((host, port))
}

pub fn build_relay_config(
    parsed: &ParsedRelayArgs,
    env: &HashMap<String, String>,
) -> Result<RelayConfig, String> {
    let port_src = if parsed.port.is_some() {
        "--port".to_string()
    } else {
        relay_env_name("port")
    };
    let port = match parsed
        .port
        .as_deref()
        .or_else(|| env_non_empty(env, &relay_env_name("port")))
    {
        Some(raw) => parse_port(&port_src, raw)?,
        None => DEFAULT_RELAY_PORT,
    };

    let path_src = if parsed.path.is_some() {
        "--path".to_string()
    } else {
        relay_env_name("path")
    };
    let path_raw = parsed
        .path
        .as_deref()
        .or_else(|| env_non_empty(env, &relay_env_name("path")))
        .unwrap_or(DEFAULT_RELAY_PATH);
    let path = validate_path(&path_src, path_raw)?;

    let host_src = if parsed.host.is_some() {
        "--host".to_string()
    } else {
        relay_env_name("host")
    };
    let host_raw = parsed
        .host
        .as_deref()
        .or_else(|| env_non_empty(env, &relay_env_name("host")))
        .unwrap_or(DEFAULT_RELAY_HOST);
    let host = validate_host(&host_src, host_raw)?;

    let pub_src = if parsed.public_url.is_some() {
        "--public-url".to_string()
    } else {
        relay_env_name("publicUrl")
    };
    let public_url = match parsed
        .public_url
        .as_deref()
        .or_else(|| env_non_empty(env, &relay_env_name("publicUrl")))
    {
        Some(raw) => Some(validate_public_url(&pub_src, raw, &path)?),
        None => None,
    };

    let trust_proxy = match parsed.trust_proxy {
        Some(v) => v,
        None => parse_bool(
            &relay_env_name("trustProxy"),
            env_non_empty(env, &relay_env_name("trustProxy")),
        )?,
    };

    let mut limits = Limits::default();
    for &key in LIMIT_KEYS {
        let env_key = relay_env_name(key);
        if let Some(raw) = env_non_empty(env, &env_key) {
            let value = parse_positive_safe_int(&env_key, raw)?;
            limits.apply_override(key, value).map_err(|_| fail(&env_key))?;
        }
    }
    if let Err(err) = limits.validate() {
        let field = match err {
            yuri_relay_core::LimitsError::InvalidReplayLimits => relay_env_name("replayMs"),
            yuri_relay_core::LimitsError::InvalidConnectionLimits { key } => relay_env_name(key),
            yuri_relay_core::LimitsError::InvalidLimitValue { key } => relay_env_name(key),
            yuri_relay_core::LimitsError::InvalidValue { ref key } => relay_env_name(key),
            yuri_relay_core::LimitsError::UnknownKey(ref key) => relay_env_name(key),
            yuri_relay_core::LimitsError::InvalidJson(_)
            | yuri_relay_core::LimitsError::NotAnObject => relay_env_name("limits"),
        };
        return Err(fail(&field));
    }

    Ok(RelayConfig {
        host,
        port,
        path,
        public_url,
        trust_proxy,
        limits,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAppEntry {
    bundle_id: Option<String>,
    key_id: Option<serde_json::Value>,
    team_id: Option<serde_json::Value>,
    p8: Option<serde_json::Value>,
    p8_path: Option<serde_json::Value>,
}

fn load_p8(inline: Option<&str>, path_opt: Option<&str>) -> Result<String, String> {
    if let Some(raw) = inline
        && !raw.trim().is_empty()
    {
        let normalized = normalize_pem(raw);
        if !normalized.is_empty() {
            return Ok(normalized);
        }
    }
    if let Some(path) = path_opt
        && !path.trim().is_empty()
    {
        let content = fs::read_to_string(path.trim())
            .map_err(|_| fail(&format!("{PUSH_ENV_PREFIX}APNS_P8_PATH")))?;
        let normalized = normalize_pem(&content);
        if !normalized.is_empty() {
            return Ok(normalized);
        }
        return Err(fail(&format!("{PUSH_ENV_PREFIX}APNS_P8_PATH")));
    }
    Err(fail(&format!("{PUSH_ENV_PREFIX}APNS_P8")))
}

pub fn build_push_config(
    parsed: &ParsedPushArgs,
    env: &HashMap<String, String>,
    ignore_listen_addr: bool,
) -> Result<PushRelayConfig, String> {
    let (host, port) = if ignore_listen_addr {
        (DEFAULT_PUSH_HOST.to_string(), DEFAULT_PUSH_PORT)
    } else {
        let port_src = if parsed.port.is_some() {
            "--port".to_string()
        } else {
            push_env_name("port")
        };
        let port = match parsed
            .port
            .as_deref()
            .or_else(|| env_non_empty(env, &push_env_name("port")))
        {
            Some(raw) => parse_port(&port_src, raw)?,
            None => DEFAULT_PUSH_PORT,
        };
        let host_src = if parsed.host.is_some() {
            "--host".to_string()
        } else {
            push_env_name("host")
        };
        let host_raw = parsed
            .host
            .as_deref()
            .or_else(|| env_non_empty(env, &push_env_name("host")))
            .unwrap_or(DEFAULT_PUSH_HOST);
        let host = validate_host(&host_src, host_raw)?;
        (host, port)
    };

    let db_raw = env_non_empty(env, &push_env_name("databasePath"))
        .unwrap_or(DEFAULT_PUSH_DATABASE_PATH);
    let database_path = validate_database_path(&push_env_name("databasePath"), db_raw)?;

    let trust_proxy = match parsed.trust_proxy {
        Some(v) => v,
        None => parse_bool(
            &push_env_name("trustProxy"),
            env_non_empty(env, &push_env_name("trustProxy")),
        )?,
    };

    let mut limits = PushLimits::default();
    for &key in PUSH_LIMIT_KEYS {
        let env_key = push_env_name(key);
        if let Some(raw) = env_non_empty(env, &env_key) {
            let num = parse_positive_safe_int(&env_key, raw)?;
            let to_usize = || usize::try_from(num).map_err(|_| fail(&env_key));
            match key {
                "timestampSkewMs" => limits.timestamp_skew_ms = num,
                "replayMs" => limits.replay_ms = num,
                "maxReplayEntries" => limits.max_replay_entries = to_usize()?,
                "registerLimitPerMinute" => limits.register_limit_per_minute = to_usize()?,
                "sendLimitPerMinute" => limits.send_limit_per_minute = to_usize()?,
                "serverSendLimitPerMinute" => limits.server_send_limit_per_minute = to_usize()?,
                "maxTokens" => limits.max_tokens = to_usize()?,
                "maxInFlight" => limits.max_in_flight = to_usize()?,
                _ => {}
            }
        }
    }
    if limits.replay_ms < limits.timestamp_skew_ms.saturating_mul(2) {
        return Err(fail(&push_env_name("replayMs")));
    }
    limits
        .validate()
        .map_err(|_| fail(&push_env_name("replayMs")))?;

    let key_id_env = format!("{PUSH_ENV_PREFIX}APNS_KEY_ID");
    let team_id_env = format!("{PUSH_ENV_PREFIX}APNS_TEAM_ID");
    let bundle_id_env = format!("{PUSH_ENV_PREFIX}APNS_BUNDLE_ID");
    let apps_json_env = format!("{PUSH_ENV_PREFIX}APNS_APPS_JSON");

    let key_id = env_non_empty(env, &key_id_env)
        .ok_or_else(|| fail(&key_id_env))?
        .trim()
        .to_string();
    let team_id = env_non_empty(env, &team_id_env)
        .ok_or_else(|| fail(&team_id_env))?
        .trim()
        .to_string();
    let bundle_id = env_non_empty(env, &bundle_id_env)
        .unwrap_or(DEFAULT_PUSH_BUNDLE_ID)
        .trim()
        .to_string();
    if !is_push_bundle_id(&bundle_id) {
        return Err(fail(&bundle_id_env));
    }

    let p8 = load_p8(
        env.get(&format!("{PUSH_ENV_PREFIX}APNS_P8")).map(String::as_str),
        env.get(&format!("{PUSH_ENV_PREFIX}APNS_P8_PATH"))
            .map(String::as_str),
    )?;

    let mut apps = Vec::new();
    if let Some(raw_apps) = env_non_empty(env, &apps_json_env) {
        let entries: Vec<RawAppEntry> =
            serde_json::from_str(raw_apps).map_err(|_| fail(&apps_json_env))?;
        if entries.len() > 32 {
            return Err(fail(&apps_json_env));
        }
        let mut seen = HashSet::new();
        seen.insert(bundle_id.clone());
        for entry in entries {
            let app_bundle = entry
                .bundle_id
                .as_deref()
                .ok_or_else(|| fail(&apps_json_env))?;
            if !is_push_bundle_id(app_bundle) || !seen.insert(app_bundle.to_string()) {
                return Err(fail(&apps_json_env));
            }
            let own_key = entry.key_id.is_some()
                || entry.team_id.is_some()
                || entry.p8.is_some()
                || entry.p8_path.is_some();
            if own_key {
                let app_key_id = entry
                    .key_id
                    .as_ref()
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| fail(&apps_json_env))?;
                let app_team_id = entry
                    .team_id
                    .as_ref()
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| fail(&apps_json_env))?;
                let app_p8 = load_p8(
                    entry.p8.as_ref().and_then(|v| v.as_str()),
                    entry.p8_path.as_ref().and_then(|v| v.as_str()),
                )?;
                apps.push(ApnsAppConfig {
                    bundle_id: app_bundle.to_string(),
                    key_id: app_key_id.to_string(),
                    team_id: app_team_id.to_string(),
                    p8: app_p8,
                });
            } else {
                apps.push(ApnsAppConfig {
                    bundle_id: app_bundle.to_string(),
                    key_id: key_id.clone(),
                    team_id: team_id.clone(),
                    p8: p8.clone(),
                });
            }
        }
    }

    let override_env = format!("{PUSH_ENV_PREFIX}APNS_ENDPOINT_OVERRIDE");
    let endpoint_override = match env_non_empty(env, &override_env) {
        Some(raw) => {
            let trimmed = raw.trim().trim_end_matches('/');
            let allowed_loopback = trimmed.starts_with("http://127.0.0.1:")
                || trimmed == "http://127.0.0.1"
                || trimmed.starts_with("http://[::1]:")
                || trimmed == "http://[::1]"
                || trimmed.starts_with("http://localhost:")
                || trimmed == "http://localhost";
            if !allowed_loopback {
                return Err(fail(&override_env));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };

    Ok(PushRelayConfig {
        host,
        port,
        database_path,
        trust_proxy,
        limits,
        apns: ApnsConfig {
            primary: ApnsAppConfig {
                bundle_id,
                key_id,
                team_id,
                p8,
            },
            apps,
            endpoint_override,
        },
    })
}

pub fn collect_env() -> HashMap<String, String> {
    std::env::vars().collect()
}
