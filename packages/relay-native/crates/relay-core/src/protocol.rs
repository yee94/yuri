use std::collections::HashMap;
use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::auth::b64url_exact;
use crate::limits::Limits;

pub const SERVER_ID_BYTES: usize = 32;
pub const CONNECTION_ID_BYTES: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u16)]
pub enum CloseCode {
    Normal = 1000,
    Malformed = 1008,
    TooBig = 1009,
    Away = 1012,
    Replaced = 4001,
    Duplicate = 4002,
    Stuck = 4003,
    Unavailable = 4008,
    Auth = 4010,
    Limit = 4029,
}

impl CloseCode {
    pub const fn as_u16(self) -> u16 {
        self as u16
    }

    pub const fn from_u16(code: u16) -> Option<Self> {
        match code {
            1000 => Some(Self::Normal),
            1008 => Some(Self::Malformed),
            1009 => Some(Self::TooBig),
            1012 => Some(Self::Away),
            4001 => Some(Self::Replaced),
            4002 => Some(Self::Duplicate),
            4003 => Some(Self::Stuck),
            4008 => Some(Self::Unavailable),
            4010 => Some(Self::Auth),
            4029 => Some(Self::Limit),
            _ => None,
        }
    }

    pub const fn default_reason(self) -> &'static str {
        match self {
            Self::Normal => "",
            Self::Malformed => "malformed",
            Self::TooBig => "message too big",
            Self::Away => "away",
            Self::Replaced => "control replaced",
            Self::Duplicate => "data attach",
            Self::Stuck => "heartbeat",
            Self::Unavailable => "host unavailable",
            Self::Auth => "auth rejected",
            Self::Limit => "limit exceeded",
        }
    }
}

impl fmt::Display for CloseCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.as_u16())
    }
}

impl Serialize for CloseCode {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u16(self.as_u16())
    }
}

impl<'de> Deserialize<'de> for CloseCode {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let code = u16::deserialize(deserializer)?;
        Self::from_u16(code)
            .ok_or_else(|| serde::de::Error::custom(format!("unknown close code: {code}")))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Role {
    #[serde(rename = "client")]
    Client,
    #[serde(rename = "host-control")]
    HostControl,
    #[serde(rename = "host-data")]
    HostData,
}

impl Role {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Client => "client",
            Self::HostControl => "host-control",
            Self::HostData => "host-data",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "client" => Some(Self::Client),
            "host-control" => Some(Self::HostControl),
            "host-data" => Some(Self::HostData),
            _ => None,
        }
    }

    fn allowed_fields(self) -> &'static [&'static str] {
        match self {
            Self::Client => &["v", "role", "serverId", "grant"],
            Self::HostControl => &["v", "role", "serverId", "ts", "sig", "pk"],
            Self::HostData => &["v", "role", "serverId", "connectionId", "ts", "sig", "pk"],
        }
    }
}

impl fmt::Display for Role {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedRequest {
    pub role: Role,
    pub server_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ts: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sig: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pk: Option<String>,
}

/// Validates a configured relay path matching `cli.js`:
/// must start with `/`, must not start with `//`, must not contain `?` or `#`,
/// and must round-trip unchanged through WHATWG URL pathname normalization.
pub fn validate_relay_path(path: &str) -> bool {
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.contains('?')
        || path.contains('#')
    {
        return false;
    }
    match parse_url_pathname_and_query(path) {
        Some((normalized_path, None)) => normalized_path == path,
        _ => false,
    }
}

/// Strictly parses an incoming WebSocket upgrade URL against `relay_path` and `limits`,
/// matching `new URL(requestUrl, 'http://relay')` and `URLSearchParams` semantics.
pub fn parse_request_url(
    request_url: &str,
    relay_path: &str,
    limits: &Limits,
) -> Option<ParsedRequest> {
    if request_url.is_empty() || request_url.len() > limits.max_url_bytes {
        return None;
    }

    let (pathname, query) = parse_url_pathname_and_query(request_url)?;
    if pathname != relay_path {
        return None;
    }

    let query = query?;
    let mut params: HashMap<String, String> = HashMap::new();
    for segment in query.split('&') {
        if segment.is_empty() {
            continue;
        }
        let (raw_key, raw_val) = match segment.split_once('=') {
            Some((k, v)) => (k, v),
            None => (segment, ""),
        };
        let key = decode_form_component(raw_key);
        let value = decode_form_component(raw_val);
        if value.len() > limits.max_field_bytes {
            return None;
        }
        // Reject duplicate keys strictly.
        if params.insert(key, value).is_some() {
            return None;
        }
    }

    let role = Role::parse(params.get("role")?.as_str())?;
    if params.get("v").map(String::as_str) != Some("1") {
        return None;
    }

    let allowed = role.allowed_fields();
    for key in params.keys() {
        if !allowed.contains(&key.as_str()) {
            return None;
        }
    }
    for &required in allowed {
        if required != "grant" && !params.contains_key(required) {
            return None;
        }
    }

    let server_id = params.remove("serverId")?;
    b64url_exact(&server_id, SERVER_ID_BYTES)?;

    let connection_id = params.remove("connectionId");
    if let Some(ref cid) = connection_id {
        b64url_exact(cid, CONNECTION_ID_BYTES)?;
    }

    let grant = params.remove("grant");
    let ts = params.remove("ts");
    let sig = params.remove("sig");
    let pk = params.remove("pk");

    Some(ParsedRequest {
        role,
        server_id,
        connection_id,
        grant,
        ts,
        sig,
        pk,
    })
}

fn parse_url_pathname_and_query(input: &str) -> Option<(String, Option<&str>)> {
    // Strip leading/trailing C0 control and space per WHATWG URL parser.
    let trimmed = input.trim_matches(|c: char| (c as u32) <= 0x20);
    // Reject embedded raw tab/CR/LF control bytes in WebSocket request targets.
    if trimmed.bytes().any(|b| b == b'\t' || b == b'\n' || b == b'\r') {
        return None;
    }

    // Strip fragment starting at first '#'.
    let before_fragment = match trimmed.split_once('#') {
        Some((head, _)) => head,
        None => trimmed,
    };

    // Split query at first '?'.
    let (before_query, query) = match before_fragment.split_once('?') {
        Some((head, q)) => (head, Some(q)),
        None => (before_fragment, None),
    };

    let raw_path = if let Some(after_scheme_rel) = before_query.strip_prefix("//") {
        // Scheme-relative URL with base `http://relay`: must have non-empty valid authority.
        extract_path_after_authority(after_scheme_rel)?
    } else if let Some((scheme, rest)) = split_scheme(before_query) {
        let lower = scheme.to_ascii_lowercase();
        let is_special = matches!(
            lower.as_str(),
            "http" | "https" | "ws" | "wss" | "ftp" | "file"
        );
        if is_special {
            if lower == "file" {
                rest
            } else {
                // Special schemes ignore leading '/' and '\' before authority.
                let after_slashes = rest.trim_start_matches(['/', '\\']);
                extract_path_after_authority(after_slashes)?
            }
        } else if let Some(after_auth) = rest.strip_prefix("//") {
            extract_path_after_authority_opaque(after_auth)?
        } else {
            // Non-special opaque path (e.g. `foo:/ws`)
            return Some((percent_encode_path(rest), query));
        }
    } else {
        before_query
    };

    let normalized = normalize_http_path(raw_path);
    Some((normalized, query))
}

fn split_scheme(s: &str) -> Option<(&str, &str)> {
    let bytes = s.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return None;
    }
    for (i, &b) in bytes.iter().enumerate().skip(1) {
        if b == b':' {
            return Some((&s[..i], &s[i + 1..]));
        }
        if !(b.is_ascii_alphanumeric() || b == b'+' || b == b'-' || b == b'.') {
            return None;
        }
    }
    None
}

fn extract_path_after_authority(after_slashes: &str) -> Option<&str> {
    let (authority, path) = match after_slashes.find(['/', '\\']) {
        Some(idx) => (&after_slashes[..idx], &after_slashes[idx..]),
        None => (after_slashes, "/"),
    };
    validate_special_authority(authority)?;
    Some(path)
}

fn extract_path_after_authority_opaque(after_slashes: &str) -> Option<&str> {
    let (authority, path) = match after_slashes.find('/') {
        Some(idx) => (&after_slashes[..idx], &after_slashes[idx..]),
        None => (after_slashes, ""),
    };
    if !authority.is_empty() {
        validate_host_port(authority.rsplit_once('@').map_or(authority, |(_, h)| h))?;
    }
    Some(path)
}

fn validate_special_authority(authority: &str) -> Option<()> {
    if authority.is_empty() {
        return None;
    }
    let host_port = match authority.rsplit_once('@') {
        Some((_, hp)) => hp,
        None => authority,
    };
    if host_port.is_empty() {
        return None;
    }
    validate_host_port(host_port)
}

fn validate_host_port(host_port: &str) -> Option<()> {
    if let Some(rest) = host_port.strip_prefix('[') {
        let (ipv6, after_bracket) = rest.split_once(']')?;
        if ipv6.is_empty() || !ipv6.bytes().all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.') {
            return None;
        }
        if !after_bracket.is_empty() {
            let port_str = after_bracket.strip_prefix(':')?;
            validate_port(port_str)?;
        }
        return Some(());
    }

    let (host, port) = match host_port.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (host_port, None),
    };
    if host.is_empty() || host.contains(['[', ']', ' ', '<', '>', '"']) {
        return None;
    }
    if let Some(port_str) = port {
        validate_port(port_str)?;
    }
    Some(())
}

fn validate_port(port_str: &str) -> Option<()> {
    if port_str.is_empty() {
        return Some(());
    }
    if !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u32 = port_str.parse().ok()?;
    (port <= 65535).then_some(())
}

fn normalize_http_path(raw: &str) -> String {
    if raw.is_empty() {
        return "/".to_string();
    }
    // Replace '\' with '/' for special schemes (http/https/ws/wss).
    let replaced: String = raw.chars().map(|c| if c == '\\' { '/' } else { c }).collect();
    let trimmed = replaced.strip_prefix('/').unwrap_or(&replaced);
    let mut segments: Vec<String> = Vec::new();
    let parts: Vec<&str> = trimmed.split('/').collect();
    let last_idx = parts.len().saturating_sub(1);

    for (idx, part) in parts.into_iter().enumerate() {
        if is_double_dot_segment(part) {
            segments.pop();
            if idx == last_idx {
                segments.push(String::new());
            }
        } else if is_single_dot_segment(part) {
            if idx == last_idx {
                segments.push(String::new());
            }
        } else {
            segments.push(percent_encode_path(part));
        }
    }

    let mut out = String::with_capacity(replaced.len() + 1);
    for seg in segments {
        out.push('/');
        out.push_str(&seg);
    }
    if out.is_empty() {
        out.push('/');
    }
    out
}

fn is_single_dot_segment(s: &str) -> bool {
    s == "." || s.eq_ignore_ascii_case("%2e")
}

fn is_double_dot_segment(s: &str) -> bool {
    s == ".."
        || s.eq_ignore_ascii_case(".%2e")
        || s.eq_ignore_ascii_case("%2e.")
        || s.eq_ignore_ascii_case("%2e%2e")
}

fn percent_encode_path(s: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        let must_encode = b <= 0x20
            || b >= 0x7F
            || matches!(b, b'"' | b'#' | b'<' | b'>' | b'?' | b'`' | b'{' | b'}');
        if must_encode {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0F) as usize] as char);
        } else {
            out.push(b as char);
        }
    }
    out
}

fn decode_form_component(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
