use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::auth::{
    PublicJwk, b64url_exact, decode_jwk_b64url, derive_server_id, encode_b64url,
    host_auth_replay_key, host_auth_sign_message, parse_layer1_timestamp, verify_p1363,
};
use crate::guard::{AdmissionGuard, ReplayGuard};
use crate::limits::{Limits, LimitsError};
use crate::protocol::{CloseCode, ParsedRequest, Role, parse_request_url, validate_relay_path};

/// Prepared host authentication payload that can be verified via P-256 outside any mutex.
#[derive(Debug, Clone)]
pub struct PendingHostAuth {
    parsed: ParsedRequest,
    jwk: PublicJwk,
    sig: Vec<u8>,
    message: String,
    replay_key: String,
}

impl PendingHostAuth {
    /// Runs pure-CPU P-256 IEEE-P1363 verification without holding engine locks.
    pub fn verify(&self) -> bool {
        verify_p1363(self.message.as_bytes(), &self.jwk, &self.sig)
    }
}

/// Output of stage 1 (`RelayEngine::admit_prepare`) of lock-free connection admission.
#[derive(Debug, Clone)]
pub enum AdmitPrepareOutcome {
    Ready(ParsedRequest),
    NeedsVerify(PendingHostAuth),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SocketId(pub u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
    ToData,
    ToClient,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TimerKind {
    Grace {
        #[serde(rename = "serverId")]
        server_id: String,
        epoch: u64,
    },
    Pending {
        #[serde(rename = "serverId")]
        server_id: String,
        #[serde(rename = "connectionId")]
        connection_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ControlMessage {
    Sync {
        #[serde(rename = "connectionIds")]
        connection_ids: Vec<String>,
    },
    Connected {
        #[serde(rename = "connectionId")]
        connection_id: String,
    },
    Disconnected {
        #[serde(rename = "connectionId")]
        connection_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Action {
    CloseSocket {
        #[serde(rename = "socketId")]
        socket_id: SocketId,
        code: CloseCode,
        reason: String,
    },
    SendControl {
        #[serde(rename = "socketId")]
        socket_id: SocketId,
        json: String,
    },
    FlushBufferedToData {
        #[serde(rename = "clientSocketId")]
        client_socket_id: SocketId,
        #[serde(rename = "dataSocketId")]
        data_socket_id: SocketId,
        #[serde(rename = "connectionId")]
        connection_id: String,
    },
    SetSourcePaused {
        #[serde(rename = "socketId")]
        socket_id: SocketId,
        paused: bool,
    },
    ScheduleTimer {
        #[serde(rename = "deadlineMs")]
        deadline_ms: u64,
        timer: TimerKind,
    },
    CancelTimer {
        timer: TimerKind,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "camelCase")]
pub enum FrameDecision {
    Forward {
        #[serde(rename = "targetSocketId")]
        target_socket_id: SocketId,
        direction: Direction,
        #[serde(rename = "pauseSource")]
        pause_source: Option<bool>,
    },
    BufferBeforeAttach {
        direction: Direction,
        #[serde(rename = "pauseSource")]
        pause_source: Option<bool>,
    },
    Reject {
        actions: Vec<Action>,
    },
    Ignore,
}

pub type FrameRouteOutcome = FrameDecision;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineReasons {
    pub auth_rejected: u64,
    pub policy_rejected: u64,
    pub limited: u64,
    pub heartbeat_reaped: u64,
    pub replay_rejected: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineSnapshot {
    pub hosts: usize,
    pub sockets: usize,
    pub controls: usize,
    pub clients: usize,
    pub pairs: usize,
    pub pending: usize,
    pub queued_bytes: usize,
    pub reasons: EngineReasons,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SocketAttachment {
    pub socket_id: SocketId,
    pub role: Role,
    pub server_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    pub ip: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub epoch: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_deadline_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grace_deadline_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineConfigError {
    InvalidPath(String),
    Limits(LimitsError),
}

impl std::fmt::Display for EngineConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidPath(p) => write!(f, "invalid relay path: {p}"),
            Self::Limits(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for EngineConfigError {}

impl From<LimitsError> for EngineConfigError {
    fn from(value: LimitsError) -> Self {
        Self::Limits(value)
    }
}

#[derive(Debug, Clone)]
struct ControlState {
    socket_id: SocketId,
    ip: String,
    epoch: u64,
    queue_entries: usize,
    queued_bytes: usize,
}

#[derive(Debug, Clone, Default)]
struct ChannelState {
    bytes: usize,
    source_paused: bool,
    buffered_before_attach: usize,
}

#[derive(Debug, Clone)]
struct ClientEntry {
    id: String,
    ip: String,
    client: SocketId,
    data: Option<SocketId>,
    data_ip: Option<String>,
    queued_bytes: usize,
    to_data: ChannelState,
    to_client: ChannelState,
    pending_deadline_ms: Option<u64>,
}

#[derive(Debug, Clone)]
struct HostState {
    server_id: String,
    clients: HashMap<String, ClientEntry>,
    client_order: Vec<String>,
    control: Option<ControlState>,
    epoch: u64,
    grace_deadline_ms: Option<u64>,
}

#[derive(Debug, Clone)]
enum SocketBinding {
    HostControl {
        server_id: String,
        epoch: u64,
    },
    Client {
        server_id: String,
        connection_id: String,
    },
    HostData {
        server_id: String,
        connection_id: String,
    },
}

#[derive(Debug, Clone, Default)]
struct EngineCounts {
    hosts: usize,
    sockets: usize,
    controls: usize,
    clients: usize,
    pairs: usize,
    pending: usize,
    queued_bytes: usize,
}

/// Pure Sans-I/O Layer 1 relay state machine.
/// All time-dependent operations take explicit `now_ms: u64`.
#[derive(Debug, Clone)]
pub struct RelayEngine {
    relay_path: String,
    limits: Limits,
    pause_high: usize,
    pause_low: usize,
    hosts: HashMap<String, HostState>,
    socket_index: HashMap<SocketId, SocketBinding>,
    accepted_sockets: HashSet<SocketId>,
    replay: ReplayGuard,
    admissions: AdmissionGuard,
    client_ip_counts: HashMap<String, usize>,
    counts: EngineCounts,
    reasons: EngineReasons,
}

impl RelayEngine {
    pub fn new(relay_path: impl Into<String>, limits: Limits) -> Result<Self, EngineConfigError> {
        let relay_path = relay_path.into();
        if !validate_relay_path(&relay_path) {
            return Err(EngineConfigError::InvalidPath(relay_path));
        }
        limits.validate_core()?;
        let pause_high = limits.pause_high();
        let pause_low = limits.pause_low();
        let replay = ReplayGuard::new(limits.replay_ms, limits.max_replay_entries);
        let admissions =
            AdmissionGuard::new(limits.admission_window_ms, limits.max_admission_entries);
        Ok(Self {
            relay_path,
            limits,
            pause_high,
            pause_low,
            hosts: HashMap::new(),
            socket_index: HashMap::new(),
            accepted_sockets: HashSet::new(),
            replay,
            admissions,
            client_ip_counts: HashMap::new(),
            counts: EngineCounts::default(),
            reasons: EngineReasons::default(),
        })
    }

    pub fn with_defaults() -> Self {
        Self::new("/ws", Limits::default()).expect("default relay config must be valid")
    }

    pub fn limits(&self) -> &Limits {
        &self.limits
    }

    pub fn relay_path(&self) -> &str {
        &self.relay_path
    }

    pub fn pause_high(&self) -> usize {
        self.pause_high
    }

    pub fn pause_low(&self) -> usize {
        self.pause_low
    }

    pub fn record_limit(&mut self) {
        self.reasons.limited += 1;
    }

    pub fn record_heartbeat_reaped(&mut self) {
        self.reasons.heartbeat_reaped += 1;
    }

    pub fn snapshot(&self) -> EngineSnapshot {
        EngineSnapshot {
            hosts: self.counts.hosts,
            sockets: self.counts.sockets,
            controls: self.counts.controls,
            clients: self.counts.clients,
            pairs: self.counts.pairs,
            pending: self.counts.pending,
            queued_bytes: self.counts.queued_bytes,
            reasons: self.reasons.clone(),
        }
    }

    pub fn purge_guards(&mut self, now_ms: u64) {
        self.replay.purge(now_ms);
        self.admissions.purge(now_ms);
    }

    /// Exports non-expired `(replay_key, expires_at_ms)` entries for DO hibernation persistence.
    pub fn export_replay_entries(&mut self, now_ms: u64) -> Vec<(String, u64)> {
        self.replay.export_entries(now_ms)
    }

    /// Restores persisted replay entries after DO hibernation wakeup.
    pub fn restore_replay_entries(&mut self, entries: Vec<(String, u64)>, now_ms: u64) {
        self.replay.restore_entries(entries, now_ms);
    }

    /// Computes the `(replay_key, expires_at_ms)` for an admitted host request (for incremental persistence).
    pub fn replay_entry_for(&self, parsed: &ParsedRequest, now_ms: u64) -> Option<(String, u64)> {
        if parsed.role == Role::Client {
            return None;
        }
        let ts = parse_layer1_timestamp(parsed.ts.as_deref()?)?;
        Some((
            host_auth_replay_key(parsed, ts),
            now_ms.saturating_add(self.limits.replay_ms),
        ))
    }

    fn admit_key(&mut self, key: &str, cap: usize, now_ms: u64) -> bool {
        self.purge_guards(now_ms);
        if !self.admissions.admit(key, cap, now_ms) {
            self.reasons.limited += 1;
            return false;
        }
        true
    }

    fn admit_upgrade(&mut self, ip: &str, parsed: &ParsedRequest, now_ms: u64) -> bool {
        if parsed.role == Role::HostControl {
            return self.admit_key(
                &format!("host-control:{ip}"),
                self.limits.max_host_control_admissions_per_ip,
                now_ms,
            ) && self.admit_key(
                &format!("host-control-server:{}", parsed.server_id),
                self.limits.max_host_control_admissions_per_server,
                now_ms,
            );
        }
        self.admit_key(
            &format!("{}:{ip}", parsed.role.as_str()),
            self.limits.max_admissions_per_ip,
            now_ms,
        )
    }

    /// Stage 1 of lock-free signature verification: parses URL, enforces admission
    /// rate limits, validates timestamp skew / JWK / `serverId` / pre-checks replay,
    /// and returns a pure CPU `PendingHostAuth` so callers can verify P-256 outside locks.
    pub fn admit_prepare(
        &mut self,
        request_url: &str,
        ip: &str,
        now_ms: u64,
    ) -> Result<AdmitPrepareOutcome, CloseCode> {
        let Some(parsed) = parse_request_url(request_url, &self.relay_path, &self.limits) else {
            if !self.admit_key(
                &format!("malformed:{ip}"),
                self.limits.max_admissions_per_ip,
                now_ms,
            ) {
                return Err(CloseCode::Limit);
            }
            self.reasons.policy_rejected += 1;
            return Err(CloseCode::Malformed);
        };

        if !self.admit_upgrade(ip, &parsed, now_ms) {
            return Err(CloseCode::Limit);
        }

        if parsed.role == Role::Client {
            if self.counts.sockets >= self.limits.max_sockets {
                self.reasons.limited += 1;
                return Err(CloseCode::Limit);
            }
            return Ok(AdmitPrepareOutcome::Ready(parsed));
        }

        let Some(ts_str) = parsed.ts.as_deref() else {
            self.reasons.auth_rejected += 1;
            return Err(CloseCode::Auth);
        };
        let Some(ts) = parse_layer1_timestamp(ts_str) else {
            self.reasons.auth_rejected += 1;
            return Err(CloseCode::Auth);
        };
        if now_ms.abs_diff(ts) > self.limits.timestamp_skew_ms {
            self.reasons.auth_rejected += 1;
            return Err(CloseCode::Auth);
        }
        let Some(sig_str) = parsed.sig.as_deref() else {
            self.reasons.auth_rejected += 1;
            return Err(CloseCode::Auth);
        };
        let Some(pk_str) = parsed.pk.as_deref() else {
            self.reasons.auth_rejected += 1;
            return Err(CloseCode::Auth);
        };
        let Some(sig) = b64url_exact(sig_str, 64) else {
            self.reasons.auth_rejected += 1;
            return Err(CloseCode::Auth);
        };
        let Some(jwk) = decode_jwk_b64url(pk_str) else {
            self.reasons.auth_rejected += 1;
            return Err(CloseCode::Auth);
        };
        if derive_server_id(&jwk) != parsed.server_id {
            self.reasons.auth_rejected += 1;
            return Err(CloseCode::Auth);
        }

        let replay_key = host_auth_replay_key(&parsed, ts);
        self.purge_guards(now_ms);
        if self.replay.is_full_or_contains(&replay_key, now_ms) {
            self.reasons.replay_rejected += 1;
            self.reasons.auth_rejected += 1;
            return Err(CloseCode::Auth);
        }

        let message = host_auth_sign_message(&parsed, ts);
        Ok(AdmitPrepareOutcome::NeedsVerify(PendingHostAuth {
            parsed,
            jwk,
            sig,
            message,
            replay_key,
        }))
    }

    /// Stage 2 of lock-free signature verification: commits replay record and enforces
    /// `max_sockets` after `PendingHostAuth::verify()` succeeds outside the lock.
    pub fn admit_commit(
        &mut self,
        pending: PendingHostAuth,
        signature_valid: bool,
        now_ms: u64,
    ) -> Result<ParsedRequest, CloseCode> {
        if !signature_valid {
            self.reasons.auth_rejected += 1;
            return Err(CloseCode::Auth);
        }
        self.purge_guards(now_ms);
        if self.replay.is_full_or_contains(&pending.replay_key, now_ms) {
            self.reasons.replay_rejected += 1;
            self.reasons.auth_rejected += 1;
            return Err(CloseCode::Auth);
        }
        self.replay.insert_unchecked(pending.replay_key, now_ms);
        if self.counts.sockets >= self.limits.max_sockets {
            self.reasons.limited += 1;
            return Err(CloseCode::Limit);
        }
        Ok(pending.parsed)
    }

    /// Validates URL, rate limits, host authentication, and global socket limit.
    pub fn admit_connection(
        &mut self,
        request_url: &str,
        ip: &str,
        now_ms: u64,
    ) -> Result<ParsedRequest, CloseCode> {
        match self.admit_prepare(request_url, ip, now_ms)? {
            AdmitPrepareOutcome::Ready(parsed) => Ok(parsed),
            AdmitPrepareOutcome::NeedsVerify(pending) => {
                let valid = pending.verify();
                self.admit_commit(pending, valid, now_ms)
            }
        }
    }

    /// Accepts an admitted socket into the routing table and returns resulting actions.
    pub fn accept_socket(
        &mut self,
        socket_id: SocketId,
        parsed: ParsedRequest,
        ip: &str,
        now_ms: u64,
        random_id: &mut dyn FnMut() -> [u8; 16],
    ) -> Vec<Action> {
        self.accepted_sockets.insert(socket_id);
        self.counts.sockets = self.accepted_sockets.len();

        let mut actions = Vec::new();
        match parsed.role {
            Role::HostControl => {
                if !self.hosts.contains_key(&parsed.server_id) {
                    if self.counts.hosts >= self.limits.max_hosts {
                        self.reasons.limited += 1;
                        actions.push(Action::CloseSocket {
                            socket_id,
                            code: CloseCode::Limit,
                            reason: "host limit".to_string(),
                        });
                        return actions;
                    }
                    self.hosts.insert(
                        parsed.server_id.clone(),
                        HostState {
                            server_id: parsed.server_id.clone(),
                            clients: HashMap::new(),
                            client_order: Vec::new(),
                            control: None,
                            epoch: 0,
                            grace_deadline_ms: None,
                        },
                    );
                    self.counts.hosts += 1;
                }

                let has_active_control = self
                    .hosts
                    .get(&parsed.server_id)
                    .is_some_and(|h| h.control.is_some());
                if has_active_control {
                    let client_ids = self
                        .hosts
                        .get(&parsed.server_id)
                        .map(|h| h.client_order.clone())
                        .unwrap_or_default();
                    for cid in client_ids {
                        self.remove_client(
                            &parsed.server_id,
                            &cid,
                            CloseCode::Replaced,
                            "control replaced",
                            false,
                            None,
                            now_ms,
                            &mut actions,
                        );
                    }
                    self.detach_control(
                        &parsed.server_id,
                        None,
                        CloseCode::Replaced,
                        "control replaced",
                        false,
                        None,
                        now_ms,
                        &mut actions,
                    );
                }

                if let Some(host) = self.hosts.get_mut(&parsed.server_id) {
                    if host.grace_deadline_ms.take().is_some() {
                        actions.push(Action::CancelTimer {
                            timer: TimerKind::Grace {
                                server_id: parsed.server_id.clone(),
                                epoch: host.epoch,
                            },
                        });
                    }
                    host.epoch += 1;
                    let epoch = host.epoch;
                    host.control = Some(ControlState {
                        socket_id,
                        ip: ip.to_string(),
                        epoch,
                        queue_entries: 0,
                        queued_bytes: 0,
                    });
                    self.counts.controls += 1;
                    self.socket_index.insert(
                        socket_id,
                        SocketBinding::HostControl {
                            server_id: parsed.server_id.clone(),
                            epoch,
                        },
                    );
                    let connection_ids = host.client_order.clone();
                    self.enqueue_control(
                        &parsed.server_id,
                        ControlMessage::Sync { connection_ids },
                        now_ms,
                        &mut actions,
                    );
                }
            }
            Role::Client => {
                let Some(host_clients_len) = self
                    .hosts
                    .get(&parsed.server_id)
                    .map(|h| h.clients.len())
                else {
                    actions.push(Action::CloseSocket {
                        socket_id,
                        code: CloseCode::Unavailable,
                        reason: "host unavailable".to_string(),
                    });
                    return actions;
                };

                let ip_count = self.client_ip_counts.get(ip).copied().unwrap_or(0);
                if self.counts.clients >= self.limits.max_connections
                    || host_clients_len >= self.limits.max_clients_per_host
                    || self.counts.pending >= self.limits.max_pending_clients
                    || ip_count >= self.limits.max_clients_per_ip
                {
                    self.reasons.limited += 1;
                    actions.push(Action::CloseSocket {
                        socket_id,
                        code: CloseCode::Limit,
                        reason: "client limit".to_string(),
                    });
                    return actions;
                }

                let mut generated_id = None;
                if let Some(host) = self.hosts.get(&parsed.server_id) {
                    for _ in 0..self.limits.id_attempts {
                        let candidate = encode_b64url(&random_id());
                        if candidate.len() == 22 && !host.clients.contains_key(&candidate) {
                            generated_id = Some(candidate);
                            break;
                        }
                    }
                }
                let Some(connection_id) = generated_id else {
                    self.reasons.limited += 1;
                    actions.push(Action::CloseSocket {
                        socket_id,
                        code: CloseCode::Limit,
                        reason: "id collision".to_string(),
                    });
                    return actions;
                };

                let deadline_ms = now_ms.saturating_add(self.limits.pending_ms);
                let entry = ClientEntry {
                    id: connection_id.clone(),
                    ip: ip.to_string(),
                    client: socket_id,
                    data: None,
                    data_ip: None,
                    queued_bytes: 0,
                    to_data: ChannelState::default(),
                    to_client: ChannelState::default(),
                    pending_deadline_ms: Some(deadline_ms),
                };

                if let Some(host) = self.hosts.get_mut(&parsed.server_id) {
                    host.clients.insert(connection_id.clone(), entry);
                    host.client_order.push(connection_id.clone());
                }
                self.counts.clients += 1;
                self.counts.pending += 1;
                *self.client_ip_counts.entry(ip.to_string()).or_insert(0) += 1;
                self.socket_index.insert(
                    socket_id,
                    SocketBinding::Client {
                        server_id: parsed.server_id.clone(),
                        connection_id: connection_id.clone(),
                    },
                );

                actions.push(Action::ScheduleTimer {
                    deadline_ms,
                    timer: TimerKind::Pending {
                        server_id: parsed.server_id.clone(),
                        connection_id: connection_id.clone(),
                    },
                });
                self.enqueue_control(
                    &parsed.server_id,
                    ControlMessage::Connected { connection_id },
                    now_ms,
                    &mut actions,
                );
            }
            Role::HostData => {
                let Some(connection_id) = parsed.connection_id else {
                    actions.push(Action::CloseSocket {
                        socket_id,
                        code: CloseCode::Duplicate,
                        reason: "data attach".to_string(),
                    });
                    return actions;
                };

                let Some(host) = self.hosts.get_mut(&parsed.server_id) else {
                    actions.push(Action::CloseSocket {
                        socket_id,
                        code: CloseCode::Duplicate,
                        reason: "data attach".to_string(),
                    });
                    return actions;
                };

                let Some(entry) = host.clients.get_mut(&connection_id) else {
                    actions.push(Action::CloseSocket {
                        socket_id,
                        code: CloseCode::Duplicate,
                        reason: "data attach".to_string(),
                    });
                    return actions;
                };

                if entry.data.is_some() {
                    actions.push(Action::CloseSocket {
                        socket_id,
                        code: CloseCode::Duplicate,
                        reason: "data attach".to_string(),
                    });
                    return actions;
                }

                entry.data = Some(socket_id);
                entry.data_ip = Some(ip.to_string());
                self.counts.pending = self.counts.pending.saturating_sub(1);
                self.counts.pairs += 1;

                let had_pending_timer = entry.pending_deadline_ms.take().is_some();
                let had_buffered = entry.to_data.buffered_before_attach > 0;
                entry.to_data.buffered_before_attach = 0;
                let client_socket_id = entry.client;

                self.socket_index.insert(
                    socket_id,
                    SocketBinding::HostData {
                        server_id: parsed.server_id.clone(),
                        connection_id: connection_id.clone(),
                    },
                );

                if had_pending_timer {
                    actions.push(Action::CancelTimer {
                        timer: TimerKind::Pending {
                            server_id: parsed.server_id,
                            connection_id: connection_id.clone(),
                        },
                    });
                }
                if had_buffered {
                    actions.push(Action::FlushBufferedToData {
                        client_socket_id,
                        data_socket_id: socket_id,
                        connection_id,
                    });
                }
            }
        }

        actions
    }

    /// Zero-copy frame routing & accounting decision.
    pub fn on_frame_meta(
        &mut self,
        socket_id: SocketId,
        payload_len: usize,
        now_ms: u64,
    ) -> FrameDecision {
        let (server_id, connection_id, direction) = match self.socket_index.get(&socket_id) {
            Some(SocketBinding::Client {
                server_id,
                connection_id,
            }) => (server_id.clone(), connection_id.clone(), Direction::ToData),
            Some(SocketBinding::HostData {
                server_id,
                connection_id,
            }) => (
                server_id.clone(),
                connection_id.clone(),
                Direction::ToClient,
            ),
            Some(SocketBinding::HostControl { .. }) | None => return FrameDecision::Ignore,
        };

        let exceeded = {
            let Some(host) = self.hosts.get(&server_id) else {
                return FrameDecision::Ignore;
            };
            let Some(entry) = host.clients.get(&connection_id) else {
                return FrameDecision::Ignore;
            };
            payload_len > self.limits.max_frame_bytes
                || entry.queued_bytes.saturating_add(payload_len)
                    > self.limits.max_queued_bytes_per_connection
                || self.counts.queued_bytes.saturating_add(payload_len)
                    > self.limits.max_global_queued_bytes
        };

        if exceeded {
            self.reasons.limited += 1;
            let mut actions = Vec::new();
            self.remove_client(
                &server_id,
                &connection_id,
                CloseCode::Limit,
                "queue limit",
                true,
                None,
                now_ms,
                &mut actions,
            );
            return FrameDecision::Reject { actions };
        }

        let Some(host) = self.hosts.get_mut(&server_id) else {
            return FrameDecision::Ignore;
        };
        let Some(entry) = host.clients.get_mut(&connection_id) else {
            return FrameDecision::Ignore;
        };

        entry.queued_bytes += payload_len;
        self.counts.queued_bytes += payload_len;

        let channel = match direction {
            Direction::ToData => &mut entry.to_data,
            Direction::ToClient => &mut entry.to_client,
        };
        channel.bytes += payload_len;

        let pause_source = if channel.bytes >= self.pause_high && !channel.source_paused {
            channel.source_paused = true;
            Some(true)
        } else if channel.bytes <= self.pause_low && channel.source_paused {
            channel.source_paused = false;
            Some(false)
        } else {
            None
        };

        match direction {
            Direction::ToData => match entry.data {
                Some(target_socket_id) => FrameDecision::Forward {
                    target_socket_id,
                    direction,
                    pause_source,
                },
                None => {
                    entry.to_data.buffered_before_attach += 1;
                    FrameDecision::BufferBeforeAttach {
                        direction,
                        pause_source,
                    }
                }
            },
            Direction::ToClient => FrameDecision::Forward {
                target_socket_id: entry.client,
                direction,
                pause_source,
            },
        }
    }

    /// Deducts flushed payload bytes for a data channel and resumes the source when below `pause_low`.
    pub fn on_frame_flushed(
        &mut self,
        socket_id: SocketId,
        direction: Direction,
        payload_len: usize,
    ) -> Vec<Action> {
        let (server_id, connection_id) = match self.socket_index.get(&socket_id) {
            Some(SocketBinding::Client {
                server_id,
                connection_id,
            })
            | Some(SocketBinding::HostData {
                server_id,
                connection_id,
            }) => (server_id.clone(), connection_id.clone()),
            _ => return Vec::new(),
        };

        let Some(host) = self.hosts.get_mut(&server_id) else {
            return Vec::new();
        };
        let Some(entry) = host.clients.get_mut(&connection_id) else {
            return Vec::new();
        };

        let (channel, source_socket) = match direction {
            Direction::ToData => (&mut entry.to_data, Some(entry.client)),
            Direction::ToClient => (&mut entry.to_client, entry.data),
        };

        let delta = payload_len.min(channel.bytes);
        channel.bytes -= delta;
        entry.queued_bytes = entry.queued_bytes.saturating_sub(delta);
        self.counts.queued_bytes = self.counts.queued_bytes.saturating_sub(delta);

        let mut actions = Vec::new();
        if channel.bytes <= self.pause_low && channel.source_paused {
            channel.source_paused = false;
            if let Some(source) = source_socket {
                actions.push(Action::SetSourcePaused {
                    socket_id: source,
                    paused: false,
                });
            }
        }
        actions
    }

    /// Reports a completed control frame write so control queue counters and global queued bytes are released.
    pub fn on_control_sent(&mut self, socket_id: SocketId, byte_len: usize) {
        let Some(SocketBinding::HostControl { server_id, epoch }) =
            self.socket_index.get(&socket_id).cloned()
        else {
            return;
        };
        let Some(host) = self.hosts.get_mut(&server_id) else {
            return;
        };
        let Some(control) = host.control.as_mut() else {
            return;
        };
        if control.socket_id != socket_id || control.epoch != epoch || host.epoch != epoch {
            return;
        }
        control.queue_entries = control.queue_entries.saturating_sub(1);
        let delta = byte_len.min(control.queued_bytes);
        control.queued_bytes -= delta;
        self.counts.queued_bytes = self.counts.queued_bytes.saturating_sub(delta);
    }

    /// Reports a failed control frame write, detaching the control socket and starting grace.
    pub fn on_control_send_failure(&mut self, socket_id: SocketId, now_ms: u64) -> Vec<Action> {
        let Some(SocketBinding::HostControl { server_id, epoch }) =
            self.socket_index.get(&socket_id).cloned()
        else {
            return Vec::new();
        };
        let mut actions = Vec::new();
        self.detach_control(
            &server_id,
            Some((socket_id, epoch)),
            CloseCode::Away,
            "control send failure",
            true,
            None,
            now_ms,
            &mut actions,
        );
        actions
    }

    /// Reports a failed data frame write, closing both endpoints and notifying control.
    pub fn on_send_failure(&mut self, socket_id: SocketId, now_ms: u64) -> Vec<Action> {
        let (server_id, connection_id) = match self.socket_index.get(&socket_id) {
            Some(SocketBinding::Client {
                server_id,
                connection_id,
            })
            | Some(SocketBinding::HostData {
                server_id,
                connection_id,
            }) => (server_id.clone(), connection_id.clone()),
            _ => return Vec::new(),
        };
        let mut actions = Vec::new();
        self.remove_client(
            &server_id,
            &connection_id,
            CloseCode::Limit,
            "send failure",
            true,
            None,
            now_ms,
            &mut actions,
        );
        actions
    }

    /// Handles heartbeat timeout for an accepted socket (`4003` for `host-control`, `1012` otherwise).
    pub fn on_heartbeat_timeout(&mut self, socket_id: SocketId, now_ms: u64) -> Vec<Action> {
        if !self.accepted_sockets.contains(&socket_id) {
            return Vec::new();
        }
        self.reasons.heartbeat_reaped += 1;
        let mut actions = Vec::new();
        match self.socket_index.get(&socket_id).cloned() {
            Some(SocketBinding::HostControl { server_id, epoch }) => {
                self.detach_control(
                    &server_id,
                    Some((socket_id, epoch)),
                    CloseCode::Stuck,
                    "heartbeat",
                    true,
                    None,
                    now_ms,
                    &mut actions,
                );
            }
            Some(SocketBinding::Client {
                server_id,
                connection_id,
            })
            | Some(SocketBinding::HostData {
                server_id,
                connection_id,
            }) => {
                self.remove_client(
                    &server_id,
                    &connection_id,
                    CloseCode::Away,
                    "heartbeat",
                    true,
                    None,
                    now_ms,
                    &mut actions,
                );
            }
            None => {
                actions.push(Action::CloseSocket {
                    socket_id,
                    code: CloseCode::Away,
                    reason: "heartbeat".to_string(),
                });
            }
        }
        actions
    }

    /// Handles an underlying socket close event.
    pub fn on_socket_closed(&mut self, socket_id: SocketId, now_ms: u64) -> Vec<Action> {
        self.accepted_sockets.remove(&socket_id);
        self.counts.sockets = self.accepted_sockets.len();

        let Some(binding) = self.socket_index.remove(&socket_id) else {
            return Vec::new();
        };

        let mut actions = Vec::new();
        match binding {
            SocketBinding::HostControl { server_id, epoch } => {
                self.detach_control(
                    &server_id,
                    Some((socket_id, epoch)),
                    CloseCode::Away,
                    "control closed",
                    true,
                    Some(socket_id),
                    now_ms,
                    &mut actions,
                );
            }
            SocketBinding::Client {
                server_id,
                connection_id,
            } => {
                self.remove_client(
                    &server_id,
                    &connection_id,
                    CloseCode::Normal,
                    "",
                    true,
                    Some(socket_id),
                    now_ms,
                    &mut actions,
                );
            }
            SocketBinding::HostData {
                server_id,
                connection_id,
            } => {
                let matches = self
                    .hosts
                    .get(&server_id)
                    .and_then(|h| h.clients.get(&connection_id))
                    .is_some_and(|e| e.data == Some(socket_id));
                if matches {
                    self.remove_client(
                        &server_id,
                        &connection_id,
                        CloseCode::Away,
                        "host data closed",
                        true,
                        Some(socket_id),
                        now_ms,
                        &mut actions,
                    );
                }
            }
        }
        actions
    }

    /// Handles a specific timer firing (grace expiry or pending client timeout).
    pub fn on_timer_fired(&mut self, timer: TimerKind, now_ms: u64) -> Vec<Action> {
        let mut actions = Vec::new();
        match timer {
            TimerKind::Grace { server_id, epoch } => {
                let should_expire = self.hosts.get(&server_id).is_some_and(|h| {
                    h.epoch == epoch && h.control.is_none() && h.grace_deadline_ms.is_some()
                });
                if !should_expire {
                    return actions;
                }
                if let Some(host) = self.hosts.get_mut(&server_id) {
                    host.grace_deadline_ms = None;
                }
                let client_ids = self
                    .hosts
                    .get(&server_id)
                    .map(|h| h.client_order.clone())
                    .unwrap_or_default();
                for cid in client_ids {
                    self.remove_client(
                        &server_id,
                        &cid,
                        CloseCode::Away,
                        "host went away",
                        false,
                        None,
                        now_ms,
                        &mut actions,
                    );
                }
                if self.hosts.remove(&server_id).is_some() {
                    self.counts.hosts = self.counts.hosts.saturating_sub(1);
                }
            }
            TimerKind::Pending {
                server_id,
                connection_id,
            } => {
                let should_timeout = self
                    .hosts
                    .get_mut(&server_id)
                    .and_then(|h| h.clients.get_mut(&connection_id))
                    .is_some_and(|entry| {
                        if entry.data.is_none() && entry.pending_deadline_ms.is_some() {
                            entry.pending_deadline_ms = None;
                            true
                        } else {
                            false
                        }
                    });
                if should_timeout {
                    self.remove_client(
                        &server_id,
                        &connection_id,
                        CloseCode::Limit,
                        "pending timeout",
                        true,
                        None,
                        now_ms,
                        &mut actions,
                    );
                }
            }
        }
        actions
    }

    /// Returns the earliest active timer deadline across all hosts and pending clients.
    pub fn next_deadline_ms(&self) -> Option<u64> {
        let mut earliest: Option<u64> = None;
        for host in self.hosts.values() {
            if let Some(d) = host.grace_deadline_ms {
                earliest = Some(earliest.map_or(d, |cur| cur.min(d)));
            }
            for entry in host.clients.values() {
                if let Some(d) = entry.pending_deadline_ms {
                    earliest = Some(earliest.map_or(d, |cur| cur.min(d)));
                }
            }
        }
        earliest
    }

    /// Polls all timers with `deadline_ms <= now_ms` and purges expired guard entries.
    pub fn poll_expired_timers(&mut self, now_ms: u64) -> Vec<Action> {
        self.purge_guards(now_ms);
        let mut due: Vec<(u64, u8, String, String, u64)> = Vec::new();
        for host in self.hosts.values() {
            if let Some(deadline) = host.grace_deadline_ms
                && deadline <= now_ms
            {
                due.push((deadline, 0, host.server_id.clone(), String::new(), host.epoch));
            }
            for cid in &host.client_order {
                if let Some(entry) = host.clients.get(cid)
                    && let Some(deadline) = entry.pending_deadline_ms
                    && deadline <= now_ms
                {
                    due.push((deadline, 1, host.server_id.clone(), entry.id.clone(), 0));
                }
            }
        }
        due.sort();

        let mut actions = Vec::new();
        for (_, kind_tag, server_id, connection_id, epoch) in due {
            let timer = if kind_tag == 0 {
                TimerKind::Grace { server_id, epoch }
            } else {
                TimerKind::Pending {
                    server_id,
                    connection_id,
                }
            };
            actions.extend(self.on_timer_fired(timer, now_ms));
        }
        actions
    }

    /// Tears down all hosts, controls, clients, timers, and guards.
    pub fn dispose(&mut self) -> Vec<Action> {
        let mut actions = Vec::new();
        let mut closed_sockets = HashSet::new();
        let mut server_ids: Vec<String> = self.hosts.keys().cloned().collect();
        server_ids.sort();

        for server_id in server_ids {
            if let Some(host) = self.hosts.get_mut(&server_id)
                && host.grace_deadline_ms.take().is_some()
            {
                actions.push(Action::CancelTimer {
                    timer: TimerKind::Grace {
                        server_id: server_id.clone(),
                        epoch: host.epoch,
                    },
                });
            }
            if let Some(control) = self.hosts.get(&server_id).and_then(|h| h.control.as_ref()) {
                closed_sockets.insert(control.socket_id);
            }
            self.detach_control(
                &server_id,
                None,
                CloseCode::Away,
                "server stopping",
                false,
                None,
                0,
                &mut actions,
            );
            let client_ids = self
                .hosts
                .get(&server_id)
                .map(|h| h.client_order.clone())
                .unwrap_or_default();
            for cid in client_ids {
                if let Some(entry) = self
                    .hosts
                    .get(&server_id)
                    .and_then(|h| h.clients.get(&cid))
                {
                    closed_sockets.insert(entry.client);
                    if let Some(data_id) = entry.data {
                        closed_sockets.insert(data_id);
                    }
                }
                self.remove_client(
                    &server_id,
                    &cid,
                    CloseCode::Away,
                    "server stopping",
                    false,
                    None,
                    0,
                    &mut actions,
                );
            }
        }

        let mut remaining: Vec<SocketId> = self
            .accepted_sockets
            .iter()
            .copied()
            .filter(|id| !closed_sockets.contains(id))
            .collect();
        remaining.sort();
        for socket_id in remaining {
            actions.push(Action::CloseSocket {
                socket_id,
                code: CloseCode::Away,
                reason: "server stopping".to_string(),
            });
        }

        self.hosts.clear();
        self.socket_index.clear();
        self.accepted_sockets.clear();
        self.replay.clear();
        self.admissions.clear();
        self.client_ip_counts.clear();
        self.counts = EngineCounts::default();

        actions
    }

    /// Exports serializable attachment metadata for Cloudflare Durable Object Hibernation.
    pub fn export_attachment(&self, socket_id: SocketId) -> Option<SocketAttachment> {
        let binding = self.socket_index.get(&socket_id)?;
        match binding {
            SocketBinding::HostControl { server_id, epoch } => {
                let host = self.hosts.get(server_id)?;
                let control = host.control.as_ref()?;
                if control.socket_id != socket_id {
                    return None;
                }
                Some(SocketAttachment {
                    socket_id,
                    role: Role::HostControl,
                    server_id: server_id.clone(),
                    connection_id: None,
                    ip: control.ip.clone(),
                    epoch: Some(*epoch),
                    pending_deadline_ms: None,
                    grace_deadline_ms: None,
                })
            }
            SocketBinding::Client {
                server_id,
                connection_id,
            } => {
                let host = self.hosts.get(server_id)?;
                let entry = host.clients.get(connection_id)?;
                Some(SocketAttachment {
                    socket_id,
                    role: Role::Client,
                    server_id: server_id.clone(),
                    connection_id: Some(connection_id.clone()),
                    ip: entry.ip.clone(),
                    epoch: Some(host.epoch),
                    pending_deadline_ms: entry.pending_deadline_ms,
                    grace_deadline_ms: host.grace_deadline_ms,
                })
            }
            SocketBinding::HostData {
                server_id,
                connection_id,
            } => {
                let host = self.hosts.get(server_id)?;
                let entry = host.clients.get(connection_id)?;
                Some(SocketAttachment {
                    socket_id,
                    role: Role::HostData,
                    server_id: server_id.clone(),
                    connection_id: Some(connection_id.clone()),
                    ip: entry.data_ip.clone().unwrap_or_default(),
                    epoch: Some(host.epoch),
                    pending_deadline_ms: None,
                    grace_deadline_ms: host.grace_deadline_ms,
                })
            }
        }
    }

    /// Alias for `export_attachment` matching the specification naming.
    pub fn export_socket_attachment(&self, socket_id: SocketId) -> Option<SocketAttachment> {
        self.export_attachment(socket_id)
    }

    /// Restores live routing state and timers from hibernated WebSocket attachments.
    pub fn restore_attachments(
        &mut self,
        attachments: Vec<SocketAttachment>,
        now_ms: u64,
    ) -> Vec<Action> {
        self.hosts.clear();
        self.socket_index.clear();
        self.accepted_sockets.clear();
        self.client_ip_counts.clear();
        self.counts = EngineCounts::default();

        let mut actions = Vec::new();
        let mut controls = Vec::new();
        let mut clients = Vec::new();
        let mut data_sockets = Vec::new();

        for att in attachments {
            match att.role {
                Role::HostControl => controls.push(att),
                Role::Client => clients.push(att),
                Role::HostData => data_sockets.push(att),
            }
        }

        // Pass 1: Restore active host-control sockets.
        for att in controls {
            let epoch = att.epoch.unwrap_or(1).max(1);
            if let Some(existing) = self.hosts.get_mut(&att.server_id) {
                if let Some(prev) = existing.control.take() {
                    self.socket_index.remove(&prev.socket_id);
                    self.counts.controls = self.counts.controls.saturating_sub(1);
                    actions.push(Action::CloseSocket {
                        socket_id: prev.socket_id,
                        code: CloseCode::Replaced,
                        reason: "control replaced".to_string(),
                    });
                }
                existing.epoch = existing.epoch.max(epoch);
                let final_epoch = existing.epoch;
                existing.grace_deadline_ms = None;
                existing.control = Some(ControlState {
                    socket_id: att.socket_id,
                    ip: att.ip,
                    epoch: final_epoch,
                    queue_entries: 0,
                    queued_bytes: 0,
                });
                self.counts.controls += 1;
                self.accepted_sockets.insert(att.socket_id);
                self.socket_index.insert(
                    att.socket_id,
                    SocketBinding::HostControl {
                        server_id: att.server_id,
                        epoch: final_epoch,
                    },
                );
            } else {
                self.hosts.insert(
                    att.server_id.clone(),
                    HostState {
                        server_id: att.server_id.clone(),
                        clients: HashMap::new(),
                        client_order: Vec::new(),
                        control: Some(ControlState {
                            socket_id: att.socket_id,
                            ip: att.ip,
                            epoch,
                            queue_entries: 0,
                            queued_bytes: 0,
                        }),
                        epoch,
                        grace_deadline_ms: None,
                    },
                );
                self.counts.hosts += 1;
                self.counts.controls += 1;
                self.accepted_sockets.insert(att.socket_id);
                self.socket_index.insert(
                    att.socket_id,
                    SocketBinding::HostControl {
                        server_id: att.server_id,
                        epoch,
                    },
                );
            }
        }

        // Pass 2: Restore client sockets (creating grace-mode host shells if control is absent).
        for att in clients {
            self.accepted_sockets.insert(att.socket_id);
            let Some(connection_id) = att.connection_id else {
                actions.push(Action::CloseSocket {
                    socket_id: att.socket_id,
                    code: CloseCode::Malformed,
                    reason: "missing connectionId".to_string(),
                });
                continue;
            };

            let host = self.hosts.entry(att.server_id.clone()).or_insert_with(|| {
                self.counts.hosts += 1;
                let epoch = att.epoch.unwrap_or(1).max(1);
                let grace_deadline = att
                    .grace_deadline_ms
                    .unwrap_or_else(|| now_ms.saturating_add(self.limits.grace_ms));
                HostState {
                    server_id: att.server_id.clone(),
                    clients: HashMap::new(),
                    client_order: Vec::new(),
                    control: None,
                    epoch,
                    grace_deadline_ms: Some(grace_deadline),
                }
            });

            if host.clients.contains_key(&connection_id) {
                actions.push(Action::CloseSocket {
                    socket_id: att.socket_id,
                    code: CloseCode::Duplicate,
                    reason: "duplicate client".to_string(),
                });
                continue;
            }

            let entry = ClientEntry {
                id: connection_id.clone(),
                ip: att.ip.clone(),
                client: att.socket_id,
                data: None,
                data_ip: None,
                queued_bytes: 0,
                to_data: ChannelState::default(),
                to_client: ChannelState::default(),
                pending_deadline_ms: att.pending_deadline_ms,
            };
            host.clients.insert(connection_id.clone(), entry);
            host.client_order.push(connection_id.clone());
            self.counts.clients += 1;
            self.counts.pending += 1;
            *self.client_ip_counts.entry(att.ip).or_insert(0) += 1;
            self.socket_index.insert(
                att.socket_id,
                SocketBinding::Client {
                    server_id: att.server_id,
                    connection_id,
                },
            );
        }

        // Pass 3: Attach host-data sockets to restored clients.
        for att in data_sockets {
            self.accepted_sockets.insert(att.socket_id);
            let Some(connection_id) = att.connection_id else {
                actions.push(Action::CloseSocket {
                    socket_id: att.socket_id,
                    code: CloseCode::Duplicate,
                    reason: "data attach".to_string(),
                });
                continue;
            };
            let attached = if let Some(host) = self.hosts.get_mut(&att.server_id)
                && let Some(entry) = host.clients.get_mut(&connection_id)
                && entry.data.is_none()
            {
                entry.data = Some(att.socket_id);
                entry.data_ip = Some(att.ip);
                entry.pending_deadline_ms = None;
                self.counts.pending = self.counts.pending.saturating_sub(1);
                self.counts.pairs += 1;
                self.socket_index.insert(
                    att.socket_id,
                    SocketBinding::HostData {
                        server_id: att.server_id,
                        connection_id,
                    },
                );
                true
            } else {
                false
            };

            if !attached {
                actions.push(Action::CloseSocket {
                    socket_id: att.socket_id,
                    code: CloseCode::Duplicate,
                    reason: "data attach".to_string(),
                });
            }
        }

        // Pass 4: Ensure timers are scheduled for active grace hosts and pending clients.
        for host in self.hosts.values_mut() {
            if let Some(deadline_ms) = host.grace_deadline_ms
                && deadline_ms > now_ms
            {
                actions.push(Action::ScheduleTimer {
                    deadline_ms,
                    timer: TimerKind::Grace {
                        server_id: host.server_id.clone(),
                        epoch: host.epoch,
                    },
                });
            }
            for cid in &host.client_order {
                if let Some(entry) = host.clients.get_mut(cid)
                    && entry.data.is_none()
                {
                    let deadline_ms = entry
                        .pending_deadline_ms
                        .get_or_insert_with(|| now_ms.saturating_add(self.limits.pending_ms));
                    if *deadline_ms > now_ms {
                        actions.push(Action::ScheduleTimer {
                            deadline_ms: *deadline_ms,
                            timer: TimerKind::Pending {
                                server_id: host.server_id.clone(),
                                connection_id: entry.id.clone(),
                            },
                        });
                    }
                }
            }
        }

        self.counts.sockets = self.accepted_sockets.len();
        actions.extend(self.poll_expired_timers(now_ms));
        actions
    }

    /// Alias for `restore_attachments` matching the specification naming.
    pub fn restore_from_attachments(
        &mut self,
        attachments: Vec<SocketAttachment>,
        now_ms: u64,
    ) -> Vec<Action> {
        self.restore_attachments(attachments, now_ms)
    }

    fn enqueue_control(
        &mut self,
        server_id: &str,
        message: ControlMessage,
        now_ms: u64,
        actions: &mut Vec<Action>,
    ) {
        let json = serde_json::to_string(&message).unwrap_or_default();
        let byte_len = json.len();

        enum ControlCheck {
            None,
            Overflow(SocketId, u64),
            Send(SocketId),
        }

        let check = match self.hosts.get_mut(server_id) {
            Some(host) => match host.control.as_mut() {
                Some(control) if control.epoch == host.epoch => {
                    if control.queue_entries >= self.limits.max_control_queue_entries
                        || control.queued_bytes.saturating_add(byte_len)
                            > self.limits.max_control_queued_bytes
                        || self.counts.queued_bytes.saturating_add(byte_len)
                            > self.limits.max_global_queued_bytes
                    {
                        ControlCheck::Overflow(control.socket_id, control.epoch)
                    } else {
                        control.queue_entries += 1;
                        control.queued_bytes += byte_len;
                        self.counts.queued_bytes += byte_len;
                        ControlCheck::Send(control.socket_id)
                    }
                }
                _ => ControlCheck::None,
            },
            None => ControlCheck::None,
        };

        match check {
            ControlCheck::None => {}
            ControlCheck::Send(socket_id) => {
                actions.push(Action::SendControl { socket_id, json });
            }
            ControlCheck::Overflow(socket_id, epoch) => {
                self.reasons.limited += 1;
                self.detach_control(
                    server_id,
                    Some((socket_id, epoch)),
                    CloseCode::Limit,
                    "control queue limit",
                    true,
                    None,
                    now_ms,
                    actions,
                );
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn detach_control(
        &mut self,
        server_id: &str,
        expected: Option<(SocketId, u64)>,
        code: CloseCode,
        reason: &str,
        grace: bool,
        already_closed: Option<SocketId>,
        now_ms: u64,
        actions: &mut Vec<Action>,
    ) {
        let Some(host) = self.hosts.get_mut(server_id) else {
            return;
        };
        let should_detach = match (host.control.as_ref(), expected) {
            (Some(control), Some((expected_id, expected_epoch))) => {
                control.socket_id == expected_id
                    && control.epoch == expected_epoch
                    && control.epoch == host.epoch
            }
            (Some(control), None) => control.epoch == host.epoch,
            (None, _) => false,
        };
        if !should_detach {
            return;
        }
        let Some(control) = host.control.take() else {
            return;
        };

        self.counts.controls = self.counts.controls.saturating_sub(1);
        self.counts.queued_bytes = self.counts.queued_bytes.saturating_sub(control.queued_bytes);
        self.socket_index.remove(&control.socket_id);

        if already_closed != Some(control.socket_id) {
            actions.push(Action::CloseSocket {
                socket_id: control.socket_id,
                code,
                reason: reason.to_string(),
            });
        }

        if grace && host.grace_deadline_ms.is_none() {
            let deadline_ms = now_ms.saturating_add(self.limits.grace_ms);
            host.grace_deadline_ms = Some(deadline_ms);
            actions.push(Action::ScheduleTimer {
                deadline_ms,
                timer: TimerKind::Grace {
                    server_id: host.server_id.clone(),
                    epoch: control.epoch,
                },
            });
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn remove_client(
        &mut self,
        server_id: &str,
        connection_id: &str,
        code: CloseCode,
        reason: &str,
        notify: bool,
        already_closed: Option<SocketId>,
        now_ms: u64,
        actions: &mut Vec<Action>,
    ) {
        let entry = {
            let Some(host) = self.hosts.get_mut(server_id) else {
                return;
            };
            let Some(entry) = host.clients.remove(connection_id) else {
                return;
            };
            host.client_order.retain(|id| id != connection_id);
            entry
        };

        self.counts.clients = self.counts.clients.saturating_sub(1);
        decrement_map(&mut self.client_ip_counts, &entry.ip);
        if entry.data.is_some() {
            self.counts.pairs = self.counts.pairs.saturating_sub(1);
        } else {
            self.counts.pending = self.counts.pending.saturating_sub(1);
        }

        if entry.pending_deadline_ms.is_some() {
            actions.push(Action::CancelTimer {
                timer: TimerKind::Pending {
                    server_id: server_id.to_string(),
                    connection_id: entry.id.clone(),
                },
            });
        }

        let total_released = entry.to_data.bytes + entry.to_client.bytes;
        self.counts.queued_bytes = self.counts.queued_bytes.saturating_sub(total_released);

        self.socket_index.remove(&entry.client);
        if let Some(data_id) = entry.data {
            self.socket_index.remove(&data_id);
        }

        if entry.to_data.source_paused && already_closed != Some(entry.client) {
            actions.push(Action::SetSourcePaused {
                socket_id: entry.client,
                paused: false,
            });
        }
        if entry.to_client.source_paused
            && let Some(data_id) = entry.data
            && already_closed != Some(data_id)
        {
            actions.push(Action::SetSourcePaused {
                socket_id: data_id,
                paused: false,
            });
        }

        if already_closed != Some(entry.client) {
            actions.push(Action::CloseSocket {
                socket_id: entry.client,
                code,
                reason: reason.to_string(),
            });
        }
        if let Some(data_id) = entry.data
            && already_closed != Some(data_id)
        {
            actions.push(Action::CloseSocket {
                socket_id: data_id,
                code,
                reason: reason.to_string(),
            });
        }

        if notify {
            self.enqueue_control(
                server_id,
                ControlMessage::Disconnected {
                    connection_id: entry.id,
                },
                now_ms,
                actions,
            );
        }

        let should_delete_host = self.hosts.get(server_id).is_some_and(|h| {
            h.control.is_none() && h.clients.is_empty() && h.grace_deadline_ms.is_none()
        });
        if should_delete_host && self.hosts.remove(server_id).is_some() {
            self.counts.hosts = self.counts.hosts.saturating_sub(1);
        }
    }
}

fn decrement_map(map: &mut HashMap<String, usize>, key: &str) {
    let remove = match map.get_mut(key) {
        Some(count) if *count <= 1 => true,
        Some(count) => {
            *count -= 1;
            false
        }
        None => false,
    };
    if remove {
        map.remove(key);
    }
}
