use std::collections::{BTreeMap, HashSet};
use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Number, Value};

use crate::auth::{PublicJwk, b64url_exact, encode_b64url, parse_public_jwk};
use crate::limits::{LimitsError, MAX_SAFE_INTEGER};

pub const JSON_BODY_BYTES: usize = 16 * 1024;
pub const APNS_PAYLOAD_BYTES: usize = 4096;
pub const MAX_TOKENS_PER_REQUEST: usize = 100;
pub const MAX_TITLE_BYTES: usize = 256;
pub const MAX_BODY_BYTES: usize = 1024;
pub const MAX_COLLAPSE_ID_BYTES: usize = 64;
pub const MAX_DATA_ENTRIES: usize = 16;
pub const MAX_DATA_KEY_BYTES: usize = 64;
pub const MAX_DATA_VALUE_BYTES: usize = 256;
pub const MAX_DATA_TOTAL_BYTES: usize = 2048;
pub const LIVE_ACTIVITY_KIND: &str = "liveactivity";
pub const MAX_LIVE_ACTIVITY_ITEMS: usize = 4;
pub const MAX_LIVE_ACTIVITY_ITEM_TITLE: usize = 80;
pub const MAX_LIVE_ACTIVITY_ITEM_SESSION: usize = 128;
pub const MAX_BUNDLE_ID_LEN: usize = 255;

pub const LIVE_ACTIVITY_STATUSES: &[&str] = &[
    "working",
    "tool",
    "retry",
    "input",
    "permission",
    "stale",
    "complete",
    "error",
];

pub const LIVE_ACTIVITY_CONTENT_KEYS: &[&str] = &[
    "status",
    "eventVersion",
    "updatedAt",
    "endedAt",
    "title",
    "workingCount",
    "items",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PushLimits {
    pub timestamp_skew_ms: u64,
    pub replay_ms: u64,
    pub max_replay_entries: usize,
    pub register_limit_per_minute: usize,
    pub send_limit_per_minute: usize,
    pub server_send_limit_per_minute: usize,
    pub max_tokens: usize,
    pub max_in_flight: usize,
    pub max_rate_limit_entries: usize,
    pub json_body_bytes: usize,
}

impl Default for PushLimits {
    fn default() -> Self {
        Self {
            timestamp_skew_ms: 300_000,
            replay_ms: 600_000,
            max_replay_entries: 10_000,
            register_limit_per_minute: 60,
            send_limit_per_minute: 60,
            server_send_limit_per_minute: 120,
            max_tokens: 100_000,
            max_in_flight: 64,
            max_rate_limit_entries: 10_000,
            json_body_bytes: JSON_BODY_BYTES,
        }
    }
}

impl PushLimits {
    pub fn validate(&self) -> Result<(), LimitsError> {
        let min_replay = match self.timestamp_skew_ms.checked_mul(2) {
            Some(v) => v,
            None => return Err(LimitsError::InvalidReplayLimits),
        };
        if self.timestamp_skew_ms < 1
            || self.replay_ms < min_replay
            || self.max_replay_entries < 1
        {
            return Err(LimitsError::InvalidReplayLimits);
        }
        let checks: [(&'static str, usize); 7] = [
            ("maxTokens", self.max_tokens),
            ("maxInFlight", self.max_in_flight),
            ("registerLimitPerMinute", self.register_limit_per_minute),
            ("sendLimitPerMinute", self.send_limit_per_minute),
            ("serverSendLimitPerMinute", self.server_send_limit_per_minute),
            ("maxRateLimitEntries", self.max_rate_limit_entries),
            ("jsonBodyBytes", self.json_body_bytes),
        ];
        for (key, value) in checks {
            if value < 1 {
                return Err(LimitsError::InvalidLimitValue { key });
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushValidationError {
    InvalidRequest,
    UnsupportedPlatform,
}

impl PushValidationError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::InvalidRequest => "invalid_request",
            Self::UnsupportedPlatform => "unsupported_platform",
        }
    }
}

impl fmt::Display for PushValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for PushValidationError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PushEnv {
    Sandbox,
    Production,
}

impl PushEnv {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Sandbox => "sandbox",
            Self::Production => "production",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LiveActivityEvent {
    Update,
    End,
}

impl LiveActivityEvent {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Update => "update",
            Self::End => "end",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "update" => Some(Self::Update),
            "end" => Some(Self::End),
            _ => None,
        }
    }
}

impl fmt::Display for LiveActivityEvent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Finite JSON number that preserves integer formatting without trailing `.0`
/// to match JavaScript `String(n)` and `JSON.stringify(n)` identically.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum JsNumber {
    Int(i64),
    Float(f64),
}

impl JsNumber {
    pub fn from_json(value: &Value) -> Option<Self> {
        let num = value.as_number()?;
        if let Some(i) = num.as_i64() {
            return Some(Self::Int(i));
        }
        let f = num.as_f64()?;
        if !f.is_finite() {
            return None;
        }
        if f.fract() == 0.0
            && f >= -(MAX_SAFE_INTEGER as f64)
            && f <= (MAX_SAFE_INTEGER as f64)
        {
            return Some(Self::Int(f as i64));
        }
        Some(Self::Float(f))
    }

    pub fn to_json_value(self) -> Value {
        match self {
            Self::Int(i) => Value::Number(Number::from(i)),
            Self::Float(f) => Number::from_f64(f)
                .map(Value::Number)
                .unwrap_or(Value::Null),
        }
    }
}

impl fmt::Display for JsNumber {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Int(i) => write!(f, "{i}"),
            Self::Float(v) => write!(f, "{v}"),
        }
    }
}

impl Serialize for JsNumber {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Int(i) => serializer.serialize_i64(*i),
            Self::Float(v) => serializer.serialize_f64(*v),
        }
    }
}

impl<'de> Deserialize<'de> for JsNumber {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let val = Value::deserialize(deserializer)?;
        Self::from_json(&val).ok_or_else(|| serde::de::Error::custom("expected finite number"))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LiveActivityItem {
    #[serde(rename = "sessionID")]
    pub session_id: String,
    pub title: String,
    pub status: String,
    #[serde(rename = "startedAt")]
    pub started_at: JsNumber,
    #[serde(rename = "endedAt", skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<JsNumber>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LiveActivityContentState {
    pub status: String,
    #[serde(rename = "eventVersion")]
    pub event_version: i64,
    #[serde(rename = "updatedAt")]
    pub updated_at: JsNumber,
    #[serde(rename = "endedAt", skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<JsNumber>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(rename = "workingCount", skip_serializing_if = "Option::is_none")]
    pub working_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub items: Option<Vec<LiveActivityItem>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedRegister {
    pub token: String,
    pub platform: &'static str,
    pub public_key_jwk: PublicJwk,
    pub ts: i64,
    pub sig: [u8; 64],
    pub sig_b64url: String,
    pub bundle_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedLiveActivityRegister {
    pub token: String,
    pub platform: &'static str,
    pub kind: &'static str,
    pub public_key_jwk: PublicJwk,
    pub ts: i64,
    pub sig: [u8; 64],
    pub sig_b64url: String,
    pub bundle_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ValidatedSend {
    pub tokens: Vec<String>,
    pub unique_tokens: Vec<String>,
    pub title: String,
    pub body: String,
    pub badge: Option<i64>,
    pub collapse_id: Option<String>,
    pub env: PushEnv,
    pub public_key_jwk: PublicJwk,
    pub ts: i64,
    pub sig: [u8; 64],
    pub sig_b64url: String,
    pub data: BTreeMap<String, String>,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ValidatedLiveActivity {
    pub tokens: Vec<String>,
    pub unique_tokens: Vec<String>,
    pub event: LiveActivityEvent,
    pub content_state: LiveActivityContentState,
    pub dismissal_date: Option<i64>,
    pub stale_date: Option<i64>,
    pub env: PushEnv,
    pub public_key_jwk: PublicJwk,
    pub ts: i64,
    pub sig: [u8; 64],
    pub sig_b64url: String,
    pub payload: Value,
}

pub fn is_ios_token(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn is_push_bundle_id(value: &str) -> bool {
    if value.is_empty() || value.len() > MAX_BUNDLE_ID_LEN {
        return false;
    }
    let mut segment_count = 0usize;
    for segment in value.split('.') {
        if segment.is_empty()
            || !segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return false;
        }
        segment_count += 1;
    }
    segment_count >= 2
}

fn parse_safe_int(value: &Value) -> Option<i64> {
    let num = value.as_number()?;
    let limit = MAX_SAFE_INTEGER as i64;
    if let Some(i) = num.as_i64() {
        return ((-limit)..=limit).contains(&i).then_some(i);
    }
    if let Some(u) = num.as_u64() {
        return (u <= MAX_SAFE_INTEGER).then_some(u as i64);
    }
    let f = num.as_f64()?;
    if f.is_finite() && f.fract() == 0.0 && f >= -(limit as f64) && f <= (limit as f64) {
        return Some(f as i64);
    }
    None
}

fn parse_sig_64(value: &Value) -> Option<([u8; 64], String)> {
    let s = value.as_str()?;
    let bytes = b64url_exact(s, 64)?;
    let arr: [u8; 64] = bytes.try_into().ok()?;
    let b64 = encode_b64url(&arr);
    Some((arr, b64))
}

fn unique_tokens(tokens: &[String]) -> Vec<String> {
    let mut seen = HashSet::with_capacity(tokens.len());
    let mut unique = Vec::with_capacity(tokens.len());
    for token in tokens {
        if seen.insert(token.as_str()) {
            unique.push(token.clone());
        }
    }
    unique
}

fn truncate_utf16(s: &str, max_units: usize) -> String {
    let mut units = 0usize;
    let mut end = 0usize;
    for (idx, ch) in s.char_indices() {
        let len = ch.len_utf16();
        if units + len > max_units {
            break;
        }
        units += len;
        end = idx + ch.len_utf8();
    }
    s[..end].to_string()
}

fn parse_data(value: Option<&Value>) -> Option<BTreeMap<String, String>> {
    let Some(val) = value else {
        return Some(BTreeMap::new());
    };
    let obj = val.as_object()?;
    if obj.len() > MAX_DATA_ENTRIES {
        return None;
    }
    let mut total = 0usize;
    let mut data = BTreeMap::new();
    for (key, entry) in obj {
        if key.is_empty() || key == "aps" {
            return None;
        }
        let val_str = entry.as_str()?;
        let key_bytes = key.len();
        let val_bytes = val_str.len();
        if key_bytes > MAX_DATA_KEY_BYTES || val_bytes > MAX_DATA_VALUE_BYTES {
            return None;
        }
        total += key_bytes + val_bytes;
        if total > MAX_DATA_TOTAL_BYTES {
            return None;
        }
        data.insert(key.clone(), val_str.to_string());
    }
    Some(data)
}

fn parse_live_activity_items(value: Option<&Value>) -> Option<Option<Vec<LiveActivityItem>>> {
    let Some(val) = value else {
        return Some(None);
    };
    let arr = val.as_array()?;
    if arr.len() > MAX_LIVE_ACTIVITY_ITEMS {
        return None;
    }
    let mut items = Vec::with_capacity(arr.len());
    for raw in arr {
        let obj = raw.as_object()?;
        let session_id = match obj.get("sessionID").and_then(Value::as_str) {
            Some(s) => s,
            None => obj.get("sessionId").and_then(Value::as_str).unwrap_or(""),
        };
        if session_id.is_empty() || session_id.encode_utf16().count() > MAX_LIVE_ACTIVITY_ITEM_SESSION
        {
            return None;
        }
        let status = obj.get("status").and_then(Value::as_str)?;
        if !LIVE_ACTIVITY_STATUSES.contains(&status) {
            return None;
        }
        let started_at = JsNumber::from_json(obj.get("startedAt")?)?;
        let title = match obj.get("title").and_then(Value::as_str) {
            Some(t) => truncate_utf16(t, MAX_LIVE_ACTIVITY_ITEM_TITLE),
            None => String::new(),
        };
        let ended_at = match obj.get("endedAt") {
            Some(v) => Some(JsNumber::from_json(v)?),
            None => None,
        };
        items.push(LiveActivityItem {
            session_id: session_id.to_string(),
            title,
            status: status.to_string(),
            started_at,
            ended_at,
        });
    }
    Some(Some(items))
}

fn parse_content_state(value: &Value, event: LiveActivityEvent) -> Option<LiveActivityContentState> {
    let obj = value.as_object()?;
    if obj.is_empty()
        || obj
            .keys()
            .any(|k| !LIVE_ACTIVITY_CONTENT_KEYS.contains(&k.as_str()))
    {
        return None;
    }
    let status = obj.get("status")?.as_str()?;
    if !LIVE_ACTIVITY_STATUSES.contains(&status) {
        return None;
    }
    let event_version = parse_safe_int(obj.get("eventVersion")?)?;
    let updated_at = JsNumber::from_json(obj.get("updatedAt")?)?;

    let ended_at = match obj.get("endedAt") {
        Some(v) => Some(JsNumber::from_json(v)?),
        None => {
            if event == LiveActivityEvent::End {
                return None;
            }
            None
        }
    };

    let title = match obj.get("title") {
        Some(v) => {
            let s = v.as_str()?;
            if s.encode_utf16().count() > MAX_LIVE_ACTIVITY_ITEM_TITLE {
                return None;
            }
            Some(s.to_string())
        }
        None => None,
    };

    let working_count = match obj.get("workingCount") {
        Some(v) => {
            let n = parse_safe_int(v)?;
            if n < 0 {
                return None;
            }
            Some(n)
        }
        None => None,
    };

    let items = parse_live_activity_items(obj.get("items"))?;

    Some(LiveActivityContentState {
        status: status.to_string(),
        event_version,
        updated_at,
        ended_at,
        title,
        working_count,
        items,
    })
}

pub fn build_apns_payload(
    title: &str,
    body: &str,
    badge: Option<i64>,
    collapse_id: Option<&str>,
    data: &BTreeMap<String, String>,
) -> Value {
    let mut alert = Map::new();
    alert.insert("title".to_string(), Value::String(title.to_string()));
    if !body.is_empty() {
        alert.insert("body".to_string(), Value::String(body.to_string()));
    }

    let mut aps = Map::new();
    aps.insert("alert".to_string(), Value::Object(alert));
    aps.insert("sound".to_string(), Value::String("default".to_string()));
    aps.insert("mutable-content".to_string(), Value::Number(Number::from(1)));
    if let Some(b) = badge {
        aps.insert("badge".to_string(), Value::Number(Number::from(b)));
    }
    if let Some(cid) = collapse_id
        && !cid.is_empty()
    {
        aps.insert("thread-id".to_string(), Value::String(cid.to_string()));
    }

    let mut root = Map::new();
    root.insert("aps".to_string(), Value::Object(aps));
    for (k, v) in data {
        root.insert(k.clone(), Value::String(v.clone()));
    }
    Value::Object(root)
}

pub fn build_live_activity_payload(
    event: LiveActivityEvent,
    content_state: &LiveActivityContentState,
    dismissal_date: Option<i64>,
    stale_date: Option<i64>,
    timestamp: i64,
) -> Value {
    let mut aps = Map::new();
    aps.insert(
        "timestamp".to_string(),
        Value::Number(Number::from(timestamp)),
    );
    aps.insert(
        "event".to_string(),
        Value::String(event.as_str().to_string()),
    );
    aps.insert(
        "content-state".to_string(),
        serde_json::to_value(content_state).unwrap_or(Value::Null),
    );
    if event == LiveActivityEvent::End
        && let Some(d) = dismissal_date
    {
        aps.insert(
            "dismissal-date".to_string(),
            Value::Number(Number::from(d)),
        );
    }
    if event == LiveActivityEvent::Update
        && let Some(s) = stale_date
    {
        aps.insert("stale-date".to_string(), Value::Number(Number::from(s)));
    }

    let mut root = Map::new();
    root.insert("aps".to_string(), Value::Object(aps));
    Value::Object(root)
}

pub fn validate_register_body(body: &Value) -> Result<ValidatedRegister, PushValidationError> {
    let obj = body
        .as_object()
        .ok_or(PushValidationError::InvalidRequest)?;
    match obj.get("platform").and_then(Value::as_str) {
        Some("android") => return Err(PushValidationError::UnsupportedPlatform),
        Some("ios") => {}
        _ => return Err(PushValidationError::InvalidRequest),
    }
    let token = obj
        .get("token")
        .and_then(Value::as_str)
        .filter(|t| is_ios_token(t))
        .ok_or(PushValidationError::InvalidRequest)?;

    let bundle_id = match obj.get("bundleId") {
        Some(v) => {
            let s = v.as_str().ok_or(PushValidationError::InvalidRequest)?;
            if !is_push_bundle_id(s) {
                return Err(PushValidationError::InvalidRequest);
            }
            Some(s.to_string())
        }
        None => None,
    };

    let jwk = obj
        .get("publicKeyJwk")
        .and_then(parse_public_jwk)
        .ok_or(PushValidationError::InvalidRequest)?;
    let ts = obj
        .get("ts")
        .and_then(parse_safe_int)
        .ok_or(PushValidationError::InvalidRequest)?;
    let (sig, sig_b64url) = obj
        .get("sig")
        .and_then(parse_sig_64)
        .ok_or(PushValidationError::InvalidRequest)?;

    Ok(ValidatedRegister {
        token: token.to_string(),
        platform: "ios",
        public_key_jwk: jwk,
        ts,
        sig,
        sig_b64url,
        bundle_id,
    })
}

pub fn validate_live_activity_register_body(
    body: &Value,
) -> Result<ValidatedLiveActivityRegister, PushValidationError> {
    let reg = validate_register_body(body)?;
    let kind = body
        .as_object()
        .and_then(|o| o.get("kind"))
        .and_then(Value::as_str);
    if kind != Some(LIVE_ACTIVITY_KIND) {
        return Err(PushValidationError::InvalidRequest);
    }
    Ok(ValidatedLiveActivityRegister {
        token: reg.token,
        platform: reg.platform,
        kind: LIVE_ACTIVITY_KIND,
        public_key_jwk: reg.public_key_jwk,
        ts: reg.ts,
        sig: reg.sig,
        sig_b64url: reg.sig_b64url,
        bundle_id: reg.bundle_id,
    })
}

pub fn validate_send_body(body: &Value) -> Result<ValidatedSend, PushValidationError> {
    let obj = body
        .as_object()
        .ok_or(PushValidationError::InvalidRequest)?;

    let raw_tokens = obj
        .get("tokens")
        .and_then(Value::as_array)
        .ok_or(PushValidationError::InvalidRequest)?;
    if raw_tokens.is_empty() || raw_tokens.len() > MAX_TOKENS_PER_REQUEST {
        return Err(PushValidationError::InvalidRequest);
    }
    let mut tokens = Vec::with_capacity(raw_tokens.len());
    for item in raw_tokens {
        let s = item.as_str().ok_or(PushValidationError::InvalidRequest)?;
        if !is_ios_token(s) {
            return Err(PushValidationError::InvalidRequest);
        }
        tokens.push(s.to_string());
    }

    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .ok_or(PushValidationError::InvalidRequest)?;
    if title.is_empty() || title.len() > MAX_TITLE_BYTES {
        return Err(PushValidationError::InvalidRequest);
    }

    let body_text = match obj.get("body") {
        Some(v) => {
            let s = v.as_str().ok_or(PushValidationError::InvalidRequest)?;
            if s.len() > MAX_BODY_BYTES {
                return Err(PushValidationError::InvalidRequest);
            }
            s.to_string()
        }
        None => String::new(),
    };

    let badge = match obj.get("badge") {
        Some(v) => {
            let n = parse_safe_int(v).ok_or(PushValidationError::InvalidRequest)?;
            if n < 0 {
                return Err(PushValidationError::InvalidRequest);
            }
            Some(n)
        }
        None => None,
    };

    let collapse_id = match obj.get("collapseId") {
        Some(v) => {
            let s = v.as_str().ok_or(PushValidationError::InvalidRequest)?;
            if s.len() > MAX_COLLAPSE_ID_BYTES {
                return Err(PushValidationError::InvalidRequest);
            }
            if s.is_empty() {
                None
            } else {
                Some(s.to_string())
            }
        }
        None => None,
    };

    let env = match obj.get("env") {
        Some(v) => match v.as_str() {
            Some("production") => PushEnv::Production,
            Some("sandbox") => PushEnv::Sandbox,
            _ => return Err(PushValidationError::InvalidRequest),
        },
        None => PushEnv::Sandbox,
    };

    let jwk = obj
        .get("publicKeyJwk")
        .and_then(parse_public_jwk)
        .ok_or(PushValidationError::InvalidRequest)?;
    let ts = obj
        .get("ts")
        .and_then(parse_safe_int)
        .ok_or(PushValidationError::InvalidRequest)?;
    let (sig, sig_b64url) = obj
        .get("sig")
        .and_then(parse_sig_64)
        .ok_or(PushValidationError::InvalidRequest)?;
    let data = parse_data(obj.get("data")).ok_or(PushValidationError::InvalidRequest)?;

    let payload = build_apns_payload(title, &body_text, badge, collapse_id.as_deref(), &data);
    let encoded_len = serde_json::to_string(&payload)
        .map_err(|_| PushValidationError::InvalidRequest)?
        .len();
    if encoded_len > APNS_PAYLOAD_BYTES {
        return Err(PushValidationError::InvalidRequest);
    }

    let unique = unique_tokens(&tokens);
    Ok(ValidatedSend {
        tokens,
        unique_tokens: unique,
        title: title.to_string(),
        body: body_text,
        badge,
        collapse_id,
        env,
        public_key_jwk: jwk,
        ts,
        sig,
        sig_b64url,
        data,
        payload,
    })
}

pub fn validate_live_activity_body(
    body: &Value,
) -> Result<ValidatedLiveActivity, PushValidationError> {
    let obj = body
        .as_object()
        .ok_or(PushValidationError::InvalidRequest)?;

    let raw_tokens = obj
        .get("tokens")
        .and_then(Value::as_array)
        .ok_or(PushValidationError::InvalidRequest)?;
    if raw_tokens.is_empty() || raw_tokens.len() > MAX_TOKENS_PER_REQUEST {
        return Err(PushValidationError::InvalidRequest);
    }
    let mut tokens = Vec::with_capacity(raw_tokens.len());
    for item in raw_tokens {
        let s = item.as_str().ok_or(PushValidationError::InvalidRequest)?;
        if !is_ios_token(s) {
            return Err(PushValidationError::InvalidRequest);
        }
        tokens.push(s.to_string());
    }

    let event = obj
        .get("event")
        .and_then(Value::as_str)
        .and_then(LiveActivityEvent::parse)
        .ok_or(PushValidationError::InvalidRequest)?;

    let content_state = obj
        .get("contentState")
        .and_then(|v| parse_content_state(v, event))
        .ok_or(PushValidationError::InvalidRequest)?;

    let dismissal_date = match obj.get("dismissalDate") {
        Some(v) => Some(parse_safe_int(v).ok_or(PushValidationError::InvalidRequest)?),
        None => None,
    };
    let stale_date = match obj.get("staleDate") {
        Some(v) => Some(parse_safe_int(v).ok_or(PushValidationError::InvalidRequest)?),
        None => None,
    };

    let env = match obj.get("env") {
        Some(v) => match v.as_str() {
            Some("production") => PushEnv::Production,
            Some("sandbox") => PushEnv::Sandbox,
            _ => return Err(PushValidationError::InvalidRequest),
        },
        None => PushEnv::Sandbox,
    };

    let jwk = obj
        .get("publicKeyJwk")
        .and_then(parse_public_jwk)
        .ok_or(PushValidationError::InvalidRequest)?;
    let ts = obj
        .get("ts")
        .and_then(parse_safe_int)
        .ok_or(PushValidationError::InvalidRequest)?;
    let (sig, sig_b64url) = obj
        .get("sig")
        .and_then(parse_sig_64)
        .ok_or(PushValidationError::InvalidRequest)?;

    let payload = build_live_activity_payload(
        event,
        &content_state,
        dismissal_date,
        stale_date,
        1_000_000_000,
    );
    let encoded_len = serde_json::to_string(&payload)
        .map_err(|_| PushValidationError::InvalidRequest)?
        .len();
    if encoded_len > APNS_PAYLOAD_BYTES {
        return Err(PushValidationError::InvalidRequest);
    }

    let unique = unique_tokens(&tokens);
    Ok(ValidatedLiveActivity {
        tokens,
        unique_tokens: unique,
        event,
        content_state,
        dismissal_date,
        stale_date,
        env,
        public_key_jwk: jwk,
        ts,
        sig,
        sig_b64url,
        payload,
    })
}

pub fn register_sign_message(
    ts: i64,
    token: &str,
    platform: &str,
    kind: Option<&str>,
    bundle_id: Option<&str>,
) -> String {
    let mut message = match kind {
        Some(k) => format!("{ts}.{token}.{platform}.{k}"),
        None => format!("{ts}.{token}.{platform}"),
    };
    if let Some(bid) = bundle_id {
        message.push('.');
        message.push_str(bid);
    }
    message
}

pub fn unregister_live_activity_sign_message(
    ts: i64,
    token: &str,
    platform: &str,
    kind: &str,
) -> String {
    format!("{ts}.{token}.{platform}.{kind}")
}

pub fn send_sign_message(ts: i64, tokens: &[String], title: &str) -> String {
    let mut sorted: Vec<&str> = tokens.iter().map(String::as_str).collect();
    sorted.sort_unstable();
    format!("{ts}.{}.{title}", sorted.join(","))
}

pub fn live_activity_sign_message(
    ts: i64,
    tokens: &[String],
    event: LiveActivityEvent,
    content_state: &LiveActivityContentState,
    dismissal_date: Option<i64>,
    stale_date: Option<i64>,
) -> String {
    let mut sorted: Vec<&str> = tokens.iter().map(String::as_str).collect();
    sorted.sort_unstable();
    let ended_at = content_state
        .ended_at
        .map(|v| v.to_string())
        .unwrap_or_default();
    let dismissal = dismissal_date.map(|v| v.to_string()).unwrap_or_default();
    let stale = stale_date.map(|v| v.to_string()).unwrap_or_default();

    let mut message = format!(
        "{ts}.{}.{}.{}.{}.{}.{ended_at}.{dismissal}.{stale}",
        sorted.join(","),
        event.as_str(),
        content_state.status,
        content_state.event_version,
        content_state.updated_at,
    );

    if content_state.title.is_some()
        || content_state.working_count.is_some()
        || content_state.items.is_some()
    {
        let title = content_state.title.as_deref().unwrap_or("");
        let working_count = content_state
            .working_count
            .map(|v| v.to_string())
            .unwrap_or_default();
        let items_json = match &content_state.items {
            Some(items) => serde_json::to_string(items).unwrap_or_else(|_| "[]".to_string()),
            None => "[]".to_string(),
        };
        message.push('.');
        message.push_str(title);
        message.push('.');
        message.push_str(&working_count);
        message.push('.');
        message.push_str(&items_json);
    }

    message
}
