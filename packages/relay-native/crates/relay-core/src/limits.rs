use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub const LIMIT_KEYS: &[&str] = &[
    "maxUrlBytes",
    "maxFieldBytes",
    "maxHosts",
    "maxSockets",
    "maxConnections",
    "maxClientsPerHost",
    "maxClientsPerIp",
    "maxPendingClients",
    "pendingMs",
    "maxRawSockets",
    "maxRawSocketsPerIp",
    "graceMs",
    "timestampSkewMs",
    "replayMs",
    "maxReplayEntries",
    "maxFrameBytes",
    "maxQueuedBytesPerConnection",
    "maxGlobalQueuedBytes",
    "maxBufferedAmount",
    "maxControlQueueEntries",
    "maxControlQueuedBytes",
    "pumpRetryMs",
    "heartbeatMs",
    "handshakeMs",
    "closeDeadlineMs",
    "admissionWindowMs",
    "maxAdmissionsPerIp",
    "maxHostControlAdmissionsPerIp",
    "maxHostControlAdmissionsPerServer",
    "maxAdmissionEntries",
    "idAttempts",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LimitsError {
    InvalidJson(String),
    NotAnObject,
    UnknownKey(String),
    InvalidValue { key: String },
    InvalidReplayLimits,
    InvalidConnectionLimits { key: &'static str },
    InvalidLimitValue { key: &'static str },
}

impl fmt::Display for LimitsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidJson(msg) => write!(f, "invalid limits json: {msg}"),
            Self::NotAnObject => write!(f, "limits json must be an object"),
            Self::UnknownKey(key) => write!(f, "unknown relay limit key: {key}"),
            Self::InvalidValue { key } => write!(f, "invalid relay limit value for {key}"),
            Self::InvalidReplayLimits => write!(f, "invalid replay limits"),
            Self::InvalidConnectionLimits { key } => {
                write!(f, "invalid connection limit: {key} exceeds maxConnections")
            }
            Self::InvalidLimitValue { key } => write!(f, "invalid limit value: {key} must be >= 1"),
        }
    }
}

impl std::error::Error for LimitsError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Limits {
    pub max_url_bytes: usize,
    pub max_field_bytes: usize,
    pub max_hosts: usize,
    pub max_sockets: usize,
    pub max_connections: usize,
    pub max_clients_per_host: usize,
    pub max_clients_per_ip: usize,
    pub max_pending_clients: usize,
    pub pending_ms: u64,
    pub max_raw_sockets: usize,
    pub max_raw_sockets_per_ip: usize,
    pub grace_ms: u64,
    pub timestamp_skew_ms: u64,
    pub replay_ms: u64,
    pub max_replay_entries: usize,
    pub max_frame_bytes: usize,
    pub max_queued_bytes_per_connection: usize,
    pub max_global_queued_bytes: usize,
    pub max_buffered_amount: usize,
    pub max_control_queue_entries: usize,
    pub max_control_queued_bytes: usize,
    pub pump_retry_ms: u64,
    pub heartbeat_ms: u64,
    pub handshake_ms: u64,
    pub close_deadline_ms: u64,
    pub admission_window_ms: u64,
    pub max_admissions_per_ip: usize,
    pub max_host_control_admissions_per_ip: usize,
    pub max_host_control_admissions_per_server: usize,
    pub max_admission_entries: usize,
    pub id_attempts: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_url_bytes: 4096,
            max_field_bytes: 512,
            max_hosts: 256,
            max_sockets: 2048,
            max_connections: 1000,
            max_clients_per_host: 100,
            max_clients_per_ip: 30,
            max_pending_clients: 30,
            pending_ms: 15_000,
            max_raw_sockets: 4096,
            max_raw_sockets_per_ip: 128,
            grace_ms: 30_000,
            timestamp_skew_ms: 60_000,
            replay_ms: 120_000,
            max_replay_entries: 10_000,
            max_frame_bytes: 128 * 1024,
            max_queued_bytes_per_connection: 2 * 1024 * 1024,
            max_global_queued_bytes: 32 * 1024 * 1024,
            max_buffered_amount: 2 * 1024 * 1024,
            max_control_queue_entries: 256,
            max_control_queued_bytes: 2 * 1024 * 1024,
            pump_retry_ms: 25,
            heartbeat_ms: 30_000,
            handshake_ms: 10_000,
            close_deadline_ms: 5_000,
            admission_window_ms: 60_000,
            max_admissions_per_ip: 120,
            max_host_control_admissions_per_ip: 30,
            max_host_control_admissions_per_server: 12,
            max_admission_entries: 10_000,
            id_attempts: 4,
        }
    }
}

impl Limits {
    fn validate_base(&self) -> Result<(), LimitsError> {
        let nonzero_usize: [(&'static str, usize); 22] = [
            ("maxUrlBytes", self.max_url_bytes),
            ("maxFieldBytes", self.max_field_bytes),
            ("maxHosts", self.max_hosts),
            ("maxSockets", self.max_sockets),
            ("maxConnections", self.max_connections),
            ("maxClientsPerHost", self.max_clients_per_host),
            ("maxClientsPerIp", self.max_clients_per_ip),
            ("maxPendingClients", self.max_pending_clients),
            ("maxRawSockets", self.max_raw_sockets),
            ("maxRawSocketsPerIp", self.max_raw_sockets_per_ip),
            ("maxReplayEntries", self.max_replay_entries),
            ("maxFrameBytes", self.max_frame_bytes),
            (
                "maxQueuedBytesPerConnection",
                self.max_queued_bytes_per_connection,
            ),
            ("maxGlobalQueuedBytes", self.max_global_queued_bytes),
            ("maxBufferedAmount", self.max_buffered_amount),
            ("maxControlQueueEntries", self.max_control_queue_entries),
            ("maxControlQueuedBytes", self.max_control_queued_bytes),
            ("maxAdmissionsPerIp", self.max_admissions_per_ip),
            (
                "maxHostControlAdmissionsPerIp",
                self.max_host_control_admissions_per_ip,
            ),
            (
                "maxHostControlAdmissionsPerServer",
                self.max_host_control_admissions_per_server,
            ),
            ("maxAdmissionEntries", self.max_admission_entries),
            ("idAttempts", self.id_attempts),
        ];
        for (key, value) in nonzero_usize {
            if value < 1 {
                if key == "maxReplayEntries" {
                    return Err(LimitsError::InvalidReplayLimits);
                }
                return Err(LimitsError::InvalidLimitValue { key });
            }
        }

        let nonzero_u64: [(&'static str, u64); 9] = [
            ("pendingMs", self.pending_ms),
            ("graceMs", self.grace_ms),
            ("timestampSkewMs", self.timestamp_skew_ms),
            ("replayMs", self.replay_ms),
            ("pumpRetryMs", self.pump_retry_ms),
            ("heartbeatMs", self.heartbeat_ms),
            ("handshakeMs", self.handshake_ms),
            ("closeDeadlineMs", self.close_deadline_ms),
            ("admissionWindowMs", self.admission_window_ms),
        ];
        for (key, value) in nonzero_u64 {
            if value < 1 {
                if key == "replayMs" || key == "timestampSkewMs" {
                    return Err(LimitsError::InvalidReplayLimits);
                }
                return Err(LimitsError::InvalidLimitValue { key });
            }
        }

        let min_replay = match self.timestamp_skew_ms.checked_mul(2) {
            Some(v) => v,
            None => return Err(LimitsError::InvalidReplayLimits),
        };
        if self.replay_ms < min_replay || self.max_replay_entries < 1 {
            return Err(LimitsError::InvalidReplayLimits);
        }
        Ok(())
    }

    /// Core/Workers validation matching `core.js` and `worker.js` (does not cross-check
    /// `maxPendingClients`/`maxClientsPerHost` against `maxConnections`).
    pub fn validate_core(&self) -> Result<(), LimitsError> {
        self.validate_base()
    }

    /// Strict CLI validation matching `packages/relay-server/src/cli.js`.
    pub fn validate(&self) -> Result<(), LimitsError> {
        self.validate_base()?;
        if self.max_pending_clients > self.max_connections {
            return Err(LimitsError::InvalidConnectionLimits {
                key: "maxPendingClients",
            });
        }
        if self.max_clients_per_host > self.max_connections {
            return Err(LimitsError::InvalidConnectionLimits {
                key: "maxClientsPerHost",
            });
        }

        Ok(())
    }

    pub fn pause_high(&self) -> usize {
        self.max_queued_bytes_per_connection
            .saturating_sub(1)
            .min(self.max_queued_bytes_per_connection / 2)
            .max(1)
    }

    pub fn pause_low(&self) -> usize {
        self.pause_high()
            .min(self.max_queued_bytes_per_connection / 4)
    }

    pub fn apply_override(&mut self, key: &str, value: u64) -> Result<(), LimitsError> {
        if !(1..=MAX_SAFE_INTEGER).contains(&value) {
            return Err(LimitsError::InvalidValue {
                key: key.to_string(),
            });
        }
        let to_usize = || {
            usize::try_from(value).map_err(|_| LimitsError::InvalidValue {
                key: key.to_string(),
            })
        };
        match key {
            "maxUrlBytes" => self.max_url_bytes = to_usize()?,
            "maxFieldBytes" => self.max_field_bytes = to_usize()?,
            "maxHosts" => self.max_hosts = to_usize()?,
            "maxSockets" => self.max_sockets = to_usize()?,
            "maxConnections" => self.max_connections = to_usize()?,
            "maxClientsPerHost" => self.max_clients_per_host = to_usize()?,
            "maxClientsPerIp" => self.max_clients_per_ip = to_usize()?,
            "maxPendingClients" => self.max_pending_clients = to_usize()?,
            "pendingMs" => self.pending_ms = value,
            "maxRawSockets" => self.max_raw_sockets = to_usize()?,
            "maxRawSocketsPerIp" => self.max_raw_sockets_per_ip = to_usize()?,
            "graceMs" => self.grace_ms = value,
            "timestampSkewMs" => self.timestamp_skew_ms = value,
            "replayMs" => self.replay_ms = value,
            "maxReplayEntries" => self.max_replay_entries = to_usize()?,
            "maxFrameBytes" => self.max_frame_bytes = to_usize()?,
            "maxQueuedBytesPerConnection" => self.max_queued_bytes_per_connection = to_usize()?,
            "maxGlobalQueuedBytes" => self.max_global_queued_bytes = to_usize()?,
            "maxBufferedAmount" => self.max_buffered_amount = to_usize()?,
            "maxControlQueueEntries" => self.max_control_queue_entries = to_usize()?,
            "maxControlQueuedBytes" => self.max_control_queued_bytes = to_usize()?,
            "pumpRetryMs" => self.pump_retry_ms = value,
            "heartbeatMs" => self.heartbeat_ms = value,
            "handshakeMs" => self.handshake_ms = value,
            "closeDeadlineMs" => self.close_deadline_ms = value,
            "admissionWindowMs" => self.admission_window_ms = value,
            "maxAdmissionsPerIp" => self.max_admissions_per_ip = to_usize()?,
            "maxHostControlAdmissionsPerIp" => self.max_host_control_admissions_per_ip = to_usize()?,
            "maxHostControlAdmissionsPerServer" => {
                self.max_host_control_admissions_per_server = to_usize()?
            }
            "maxAdmissionEntries" => self.max_admission_entries = to_usize()?,
            "idAttempts" => self.id_attempts = to_usize()?,
            _ => return Err(LimitsError::UnknownKey(key.to_string())),
        }
        Ok(())
    }

    pub fn apply_json_value(&mut self, value: &Value) -> Result<(), LimitsError> {
        let Some(map) = value.as_object() else {
            return Err(LimitsError::NotAnObject);
        };
        let mut next = self.clone();
        for (key, raw) in map {
            let num = parse_positive_safe_int(raw).ok_or_else(|| {
                if LIMIT_KEYS.contains(&key.as_str()) {
                    LimitsError::InvalidValue { key: key.clone() }
                } else {
                    LimitsError::UnknownKey(key.clone())
                }
            })?;
            next.apply_override(key, num)?;
        }
        next.validate()?;
        *self = next;
        Ok(())
    }

    pub fn apply_json_overrides(&mut self, json: &str) -> Result<(), LimitsError> {
        let value: Value =
            serde_json::from_str(json).map_err(|err| LimitsError::InvalidJson(err.to_string()))?;
        self.apply_json_value(&value)
    }
}

fn parse_positive_safe_int(value: &Value) -> Option<u64> {
    let number = value.as_number()?;
    if let Some(u) = number.as_u64() {
        return (1..=MAX_SAFE_INTEGER).contains(&u).then_some(u);
    }
    if let Some(f) = number.as_f64()
        && f.is_finite()
        && f.fract() == 0.0
        && f >= 1.0
        && f <= MAX_SAFE_INTEGER as f64
    {
        return Some(f as u64);
    }
    None
}
