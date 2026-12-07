use std::collections::BTreeMap;

use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use serde_json::{Value, json};

use yuri_relay_core::auth::{
    PublicJwk, b64url_exact, canonical_jwk_string, decode_jwk_b64url, derive_server_id,
    encode_b64url, parse_layer1_timestamp, parse_public_jwk, verify_p1363,
};
use yuri_relay_core::guard::{AdmissionGuard, PushReplayGuard, ReplayGuard, SlidingWindowLimiter};
use yuri_relay_core::limits::{LIMIT_KEYS, Limits, LimitsError, MAX_SAFE_INTEGER};
use yuri_relay_core::protocol::{
    CloseCode, Role, parse_request_url, validate_relay_path,
};
use yuri_relay_core::push::{
    APNS_PAYLOAD_BYTES, JsNumber, LIVE_ACTIVITY_KIND, LiveActivityEvent, PushEnv, PushLimits,
    PushValidationError, build_apns_payload, build_live_activity_payload, is_ios_token,
    is_push_bundle_id, live_activity_sign_message, register_sign_message, send_sign_message,
    unregister_live_activity_sign_message, validate_live_activity_body,
    validate_live_activity_register_body, validate_register_body, validate_send_body,
};
use yuri_relay_core::router::{
    Action, ControlMessage, Direction, FrameDecision, RelayEngine, SocketAttachment, SocketId,
    TimerKind,
};

struct TestIdentity {
    signing_key: SigningKey,
    jwk: PublicJwk,
    pk_b64: String,
    server_id: String,
}

impl TestIdentity {
    fn from_seed(seed: u8) -> Self {
        let mut scalar = [0u8; 32];
        scalar[31] = seed.max(1);
        scalar[0] = seed.wrapping_mul(37).wrapping_add(11);
        let signing_key = SigningKey::from_slice(&scalar).expect("valid P-256 scalar");
        let verifying_key = signing_key.verifying_key();
        let point = verifying_key.to_sec1_point(false);
        let x = encode_b64url(point.x().expect("x coordinate"));
        let y = encode_b64url(point.y().expect("y coordinate"));
        let jwk = PublicJwk {
            crv: "P-256".to_string(),
            kty: "EC".to_string(),
            x,
            y,
        };
        let canonical = canonical_jwk_string(&jwk);
        let pk_b64 = encode_b64url(canonical.as_bytes());
        let server_id = derive_server_id(&jwk);
        Self {
            signing_key,
            jwk,
            pk_b64,
            server_id,
        }
    }

    fn sign_p1363(&self, msg: &str) -> Vec<u8> {
        let sig: Signature = self.signing_key.sign(msg.as_bytes());
        sig.to_bytes().to_vec()
    }

    fn host_url(&self, role: Role, ts: u64, connection_id: Option<&str>) -> String {
        let cid = connection_id.unwrap_or("");
        let msg = format!("{ts}.{}.{}.{}", self.server_id, role.as_str(), cid);
        let sig_b64 = encode_b64url(&self.sign_p1363(&msg));
        let mut url = format!(
            "/ws?v=1&role={}&serverId={}&ts={ts}&sig={sig_b64}&pk={}",
            role.as_str(),
            self.server_id,
            self.pk_b64
        );
        if let Some(id) = connection_id {
            url.push_str(&format!("&connectionId={id}"));
        }
        url
    }

    fn client_url(&self) -> String {
        format!("/ws?v=1&role=client&serverId={}", self.server_id)
    }
}

fn seq_id_gen(start: u8) -> impl FnMut() -> [u8; 16] {
    let mut n = start;
    move || {
        let mut bytes = [0u8; 16];
        bytes[15] = n;
        n = n.wrapping_add(1);
        bytes
    }
}

fn extract_connected_id(actions: &[Action]) -> Option<String> {
    actions.iter().find_map(|action| match action {
        Action::SendControl { json, .. } => {
            let msg: ControlMessage = serde_json::from_str(json).ok()?;
            match msg {
                ControlMessage::Connected { connection_id } => Some(connection_id),
                _ => None,
            }
        }
        _ => None,
    })
}

fn extract_sync_ids(actions: &[Action]) -> Option<Vec<String>> {
    actions.iter().find_map(|action| match action {
        Action::SendControl { json, .. } => {
            let msg: ControlMessage = serde_json::from_str(json).ok()?;
            match msg {
                ControlMessage::Sync { connection_ids } => Some(connection_ids),
                _ => None,
            }
        }
        _ => None,
    })
}

fn extract_disconnected_id(actions: &[Action]) -> Option<String> {
    actions.iter().find_map(|action| match action {
        Action::SendControl { json, .. } => {
            let msg: ControlMessage = serde_json::from_str(json).ok()?;
            match msg {
                ControlMessage::Disconnected { connection_id } => Some(connection_id),
                _ => None,
            }
        }
        _ => None,
    })
}

// =============================================================================
// 1. Limits Tests
// =============================================================================

#[test]
fn limits_defaults_match_legacy_31_values() {
    assert_eq!(LIMIT_KEYS.len(), 31);
    let d = Limits::default();
    assert_eq!(d.max_url_bytes, 4096);
    assert_eq!(d.max_field_bytes, 512);
    assert_eq!(d.max_hosts, 256);
    assert_eq!(d.max_sockets, 2048);
    assert_eq!(d.max_connections, 1000);
    assert_eq!(d.max_clients_per_host, 100);
    assert_eq!(d.max_clients_per_ip, 30);
    assert_eq!(d.max_pending_clients, 30);
    assert_eq!(d.pending_ms, 15_000);
    assert_eq!(d.max_raw_sockets, 4096);
    assert_eq!(d.max_raw_sockets_per_ip, 128);
    assert_eq!(d.grace_ms, 30_000);
    assert_eq!(d.timestamp_skew_ms, 60_000);
    assert_eq!(d.replay_ms, 120_000);
    assert_eq!(d.max_replay_entries, 10_000);
    assert_eq!(d.max_frame_bytes, 131_072);
    assert_eq!(d.max_queued_bytes_per_connection, 2_097_152);
    assert_eq!(d.max_global_queued_bytes, 33_554_432);
    assert_eq!(d.max_buffered_amount, 2_097_152);
    assert_eq!(d.max_control_queue_entries, 256);
    assert_eq!(d.max_control_queued_bytes, 2_097_152);
    assert_eq!(d.pump_retry_ms, 25);
    assert_eq!(d.heartbeat_ms, 30_000);
    assert_eq!(d.handshake_ms, 10_000);
    assert_eq!(d.close_deadline_ms, 5_000);
    assert_eq!(d.admission_window_ms, 60_000);
    assert_eq!(d.max_admissions_per_ip, 120);
    assert_eq!(d.max_host_control_admissions_per_ip, 30);
    assert_eq!(d.max_host_control_admissions_per_server, 12);
    assert_eq!(d.max_admission_entries, 10_000);
    assert_eq!(d.id_attempts, 4);
    assert!(d.validate().is_ok());
    assert_eq!(d.pause_high(), 1_048_576);
    assert_eq!(d.pause_low(), 524_288);
}

#[test]
fn limits_validation_and_json_overrides() {
    let mut bad_replay = Limits::default();
    bad_replay.replay_ms = bad_replay.timestamp_skew_ms * 2 - 1;
    assert_eq!(bad_replay.validate(), Err(LimitsError::InvalidReplayLimits));

    let overflow_skew = Limits {
        timestamp_skew_ms: u64::MAX,
        ..Default::default()
    };
    assert_eq!(
        overflow_skew.validate(),
        Err(LimitsError::InvalidReplayLimits)
    );

    let zero_replay = Limits {
        max_replay_entries: 0,
        ..Default::default()
    };
    assert_eq!(
        zero_replay.validate(),
        Err(LimitsError::InvalidReplayLimits)
    );

    let mut bad_pending = Limits::default();
    bad_pending.max_pending_clients = bad_pending.max_connections + 1;
    assert_eq!(
        bad_pending.validate(),
        Err(LimitsError::InvalidConnectionLimits {
            key: "maxPendingClients"
        })
    );

    let mut bad_per_host = Limits::default();
    bad_per_host.max_clients_per_host = bad_per_host.max_connections + 1;
    assert_eq!(
        bad_per_host.validate(),
        Err(LimitsError::InvalidConnectionLimits {
            key: "maxClientsPerHost"
        })
    );

    let mut limits = Limits::default();
    limits
        .apply_json_overrides(r#"{"graceMs":1000,"maxClientsPerHost":5,"maxConnections":10,"maxPendingClients":4}"#)
        .expect("valid override");
    assert_eq!(limits.grace_ms, 1000);
    assert_eq!(limits.max_clients_per_host, 5);
    assert_eq!(limits.max_connections, 10);
    assert_eq!(limits.max_pending_clients, 4);

    // Atomic rollback on invalid override.
    let before = limits.clone();
    assert!(limits.apply_json_overrides(r#"{"graceMs":50,"unknownKey":1}"#).is_err());
    assert!(limits.apply_json_overrides(r#"{"graceMs":0}"#).is_err());
    assert!(limits.apply_json_overrides(r#"{"graceMs":1.5}"#).is_err());
    assert!(limits.apply_json_overrides(r#"{"graceMs":"10"}"#).is_err());
    assert!(limits.apply_json_overrides(r#"[1,2,3]"#).is_err());
    assert!(limits.apply_json_overrides(r#"{"replayMs":10,"timestampSkewMs":60000}"#).is_err());
    assert_eq!(limits, before);

    // Edge watermark calculation when maxQueuedBytesPerConnection == 1.
    let small = Limits {
        max_queued_bytes_per_connection: 1,
        ..Limits::default()
    };
    assert_eq!(small.pause_high(), 1);
    assert_eq!(small.pause_low(), 0);
}

// =============================================================================
// 2. Protocol & URL Parsing Tests
// =============================================================================

#[test]
fn protocol_path_and_url_parsing_edge_cases() {
    assert!(validate_relay_path("/ws"));
    assert!(validate_relay_path("/relay/v1"));
    assert!(!validate_relay_path("ws"));
    assert!(!validate_relay_path("//ws"));
    assert!(!validate_relay_path("/ws?a=1"));
    assert!(!validate_relay_path("/ws#frag"));
    assert!(!validate_relay_path("/a/../ws"));
    assert!(!validate_relay_path("/./ws"));
    assert!(!validate_relay_path("/ws with space"));
    assert!(!validate_relay_path("/ws\\bad"));

    let host = TestIdentity::from_seed(1);
    let limits = Limits::default();

    // Valid client URL (with optional grant and percent-encoding / '+' as space).
    let parsed = parse_request_url(
        &format!("/ws?v=1&role=client&serverId={}&grant=hello+world%21#ignored", host.server_id),
        "/ws",
        &limits,
    )
    .expect("valid client URL");
    assert_eq!(parsed.role, Role::Client);
    assert_eq!(parsed.server_id, host.server_id);
    assert_eq!(parsed.grant.as_deref(), Some("hello world!"));

    // Equivalent URL forms resolved like `new URL(req, 'http://relay')`.
    assert!(
        parse_request_url(
            &format!("wss://relay.example:8443/ws?v=1&role=client&serverId={}", host.server_id),
            "/ws",
            &limits
        )
        .is_some()
    );
    assert!(
        parse_request_url(
            &format!("/a/../ws?v=1&role=client&serverId={}", host.server_id),
            "/ws",
            &limits
        )
        .is_some()
    );

    // Wrong path.
    assert!(
        parse_request_url(
            &format!("/bad?v=1&role=client&serverId={}", host.server_id),
            "/ws",
            &limits
        )
        .is_none()
    );

    // Duplicate keys rejected.
    assert!(
        parse_request_url(
            &format!("/ws?v=1&v=1&role=client&serverId={}", host.server_id),
            "/ws",
            &limits
        )
        .is_none()
    );
    assert!(
        parse_request_url(
            &format!("/ws?v=1&role=client&serverId={}&grant=a&grant=b", host.server_id),
            "/ws",
            &limits
        )
        .is_none()
    );

    // Unknown keys rejected.
    assert!(
        parse_request_url(
            &format!("/ws?v=1&role=client&serverId={}&extra=1", host.server_id),
            "/ws",
            &limits
        )
        .is_none()
    );

    // Prototype pollution role names rejected.
    for proto_role in ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"] {
        assert!(
            parse_request_url(
                &format!("/ws?v=1&role={proto_role}&serverId={}", host.server_id),
                "/ws",
                &limits
            )
            .is_none()
        );
    }

    // URL length and field length limits.
    let tight = Limits {
        max_url_bytes: 80,
        max_field_bytes: 16,
        ..Limits::default()
    };
    assert!(
        parse_request_url(
            &format!("/ws?v=1&role=client&serverId={}&grant={}", host.server_id, "a".repeat(20)),
            "/ws",
            &Limits {
                max_field_bytes: 16,
                ..Limits::default()
            }
        )
        .is_none()
    );
    assert!(
        parse_request_url(
            &format!("/ws?v=1&role=client&serverId={}&grant={}", host.server_id, "a".repeat(50)),
            "/ws",
            &tight
        )
        .is_none()
    );

    // Non-canonical base64url (trailing non-zero bits or padding or '+'/'/').
    // 32 bytes -> 43 base64url chars; last char only uses top 4 bits (must be in {A,E,I,M,Q,U,Y,c,g,k,o,s,w,0,4,8}).
    let non_canonical_32b = format!("{}B", "A".repeat(42));
    assert!(b64url_exact(&non_canonical_32b, 32).is_none());
    assert!(
        parse_request_url(
            &format!("/ws?v=1&role=client&serverId={non_canonical_32b}"),
            "/ws",
            &limits
        )
        .is_none()
    );
    let padded_32b = format!("{}=", host.server_id);
    assert!(b64url_exact(&padded_32b, 32).is_none());

    // Host-data requires strict 16-byte connectionId.
    let valid_cid = encode_b64url(&[7u8; 16]);
    let hd_url = host.host_url(Role::HostData, 1_000_000, Some(&valid_cid));
    let hd_parsed = parse_request_url(&hd_url, "/ws", &limits).expect("valid host-data");
    assert_eq!(hd_parsed.role, Role::HostData);
    assert_eq!(hd_parsed.connection_id.as_deref(), Some(valid_cid.as_str()));

    let bad_cid_url = host.host_url(Role::HostData, 1_000_000, Some("short"));
    assert!(parse_request_url(&bad_cid_url, "/ws", &limits).is_none());

    // CloseCode JSON serialization as numeric u16.
    assert_eq!(serde_json::to_string(&CloseCode::Replaced).unwrap(), "4001");
    assert_eq!(
        serde_json::from_str::<CloseCode>("4029").unwrap(),
        CloseCode::Limit
    );
}

// =============================================================================
// 3. P-256 Cryptography, High-S, Timestamps & Replay Tests
// =============================================================================

#[test]
fn auth_p256_verify_tamper_and_high_s_compatibility() {
    let host = TestIdentity::from_seed(7);
    let other = TestIdentity::from_seed(9);
    let msg = "1700000000000.test-message";
    let sig = host.sign_p1363(msg);
    assert_eq!(sig.len(), 64);

    assert!(verify_p1363(msg.as_bytes(), &host.jwk, &sig));
    assert!(!verify_p1363(b"tampered", &host.jwk, &sig));
    assert!(!verify_p1363(msg.as_bytes(), &other.jwk, &sig));

    let mut bad_sig = sig.clone();
    bad_sig[0] ^= 0x01;
    assert!(!verify_p1363(msg.as_bytes(), &host.jwk, &bad_sig));

    // Construct complementary S = n - S to test BOTH low-S and high-S acceptance
    // (critical for Node.js OpenSSL / WebCrypto IEEE-P1363 interop!).
    let p256_order: [u8; 32] = [
        0xFF, 0xFF, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
        0xFF, 0xBC, 0xE6, 0xFA, 0xAD, 0xA7, 0x17, 0x9E, 0x84, 0xF3, 0xB9, 0xCA, 0xC2, 0xFC, 0x63,
        0x25, 0x51,
    ];
    let mut flipped_sig = sig.clone();
    let mut borrow: u16 = 0;
    for i in (0..32).rev() {
        let a = p256_order[i] as u16;
        let b = sig[32 + i] as u16 + borrow;
        if a >= b {
            flipped_sig[32 + i] = (a - b) as u8;
            borrow = 0;
        } else {
            flipped_sig[32 + i] = (a + 256 - b) as u8;
            borrow = 1;
        }
    }
    assert_ne!(flipped_sig, sig);
    assert!(
        verify_p1363(msg.as_bytes(), &host.jwk, &flipped_sig),
        "verify_p1363 must accept both low-S and high-S IEEE-P1363 signatures"
    );

    // Off-curve / malformed JWK must never panic and must return false.
    let zero_coord = encode_b64url(&[0u8; 32]);
    let off_curve_jwk = PublicJwk {
        crv: "P-256".to_string(),
        kty: "EC".to_string(),
        x: zero_coord.clone(),
        y: zero_coord,
    };
    assert!(!verify_p1363(msg.as_bytes(), &off_curve_jwk, &sig));
    assert!(!verify_p1363(msg.as_bytes(), &host.jwk, &[0u8; 63]));

    // Canonical JWK strict check (rejects reordered keys or whitespace).
    assert!(decode_jwk_b64url(&host.pk_b64).is_some());
    let wrong_order = format!(
        r#"{{"kty":"EC","crv":"P-256","x":"{}","y":"{}"}}"#,
        host.jwk.x, host.jwk.y
    );
    assert!(decode_jwk_b64url(&encode_b64url(wrong_order.as_bytes())).is_none());
    assert!(parse_public_jwk(&serde_json::from_str::<Value>(&wrong_order).unwrap()).is_some());

    // Timestamp parser edge cases.
    assert_eq!(parse_layer1_timestamp("0"), Some(0));
    assert_eq!(parse_layer1_timestamp("1700000000000"), Some(1_700_000_000_000));
    assert_eq!(parse_layer1_timestamp(&MAX_SAFE_INTEGER.to_string()), Some(MAX_SAFE_INTEGER));
    assert_eq!(parse_layer1_timestamp(&(MAX_SAFE_INTEGER + 1).to_string()), None);
    assert_eq!(parse_layer1_timestamp("01"), None);
    assert_eq!(parse_layer1_timestamp("-1"), None);
    assert_eq!(parse_layer1_timestamp(""), None);
}

#[test]
fn guards_replay_admission_and_sliding_window() {
    let mut replay: PushReplayGuard = ReplayGuard::new(100, 2);
    assert!(!replay.has("k1", 1000));
    assert!(replay.remember("k1".into(), 1000));
    assert!(replay.has("k1", 1050));
    assert!(replay.remember("k2".into(), 1050));
    assert!(!replay.remember("k3".into(), 1050)); // at max_entries=2
    assert!(!replay.has("k1", 1100)); // k1 expired at 1100
    assert!(replay.remember("k3".into(), 1100));
    replay.forget("k3");
    assert_eq!(replay.len(), 1);

    let mut admission = AdmissionGuard::new(60_000, 2);
    assert!(admission.admit("ip1", 2, 100));
    assert!(admission.admit("ip1", 2, 101));
    assert!(!admission.admit("ip1", 2, 102));
    assert!(admission.admit("ip2", 1, 102));
    assert!(!admission.admit("ip3", 1, 102)); // max_entries=2
    assert!(admission.admit("ip1", 2, 60_100)); // window expired

    // SlidingWindowLimiter must handle now_ms < window_ms without underflow.
    let mut limiter = SlidingWindowLimiter::new(60_000, 2, 2);
    assert!(limiter.allow("a", 0));
    assert!(limiter.allow("a", 10));
    assert!(!limiter.allow("a", 20));
    assert!(limiter.allow("b", 20));
    assert!(!limiter.allow("c", 20)); // max_entries=2
    assert!(limiter.allow("a", 60_000)); // t=0 expired, t=10 still inside window
    assert!(!limiter.allow("a", 60_005));
    assert!(limiter.allow("a", 60_010)); // t=10 expired
}

// =============================================================================
// 4. RelayEngine State Machine, Backpressure, Limits & Hibernation Tests
// =============================================================================

#[test]
fn engine_auth_skew_and_replay_rejection() {
    let mut engine = RelayEngine::with_defaults();
    let host = TestIdentity::from_seed(3);
    let now = 1_000_000;

    // Skew boundary: exactly 60_000 ok, 60_001 rejected.
    let stale_url = host.host_url(Role::HostControl, now - 60_001, None);
    assert_eq!(
        engine.admit_connection(&stale_url, "1.1.1.1", now),
        Err(CloseCode::Auth)
    );
    let future_url = host.host_url(Role::HostControl, now + 60_001, None);
    assert_eq!(
        engine.admit_connection(&future_url, "1.1.1.1", now),
        Err(CloseCode::Auth)
    );

    // Valid host-control admitted once, replayed URL rejected with 4010 and replayRejected++.
    let valid_url = host.host_url(Role::HostControl, now, None);
    assert!(engine.admit_connection(&valid_url, "1.1.1.1", now).is_ok());
    assert_eq!(
        engine.admit_connection(&valid_url, "1.1.1.1", now + 1),
        Err(CloseCode::Auth)
    );
    let snap = engine.snapshot();
    assert_eq!(snap.reasons.replay_rejected, 1);
    assert_eq!(snap.reasons.auth_rejected, 3);
}

#[test]
fn engine_host_replacement_grace_recovery_and_expiry() {
    let limits = Limits {
        grace_ms: 30_000,
        pending_ms: 15_000,
        ..Limits::default()
    };
    let mut engine = RelayEngine::new("/ws", limits).unwrap();
    let host = TestIdentity::from_seed(10);
    let mut ids = seq_id_gen(1);
    let mut now = 100_000;

    // Unknown host rejects client with 4008.
    let parsed_c0 = engine
        .admit_connection(&host.client_url(), "10.0.0.1", now)
        .unwrap();
    let c0_actions = engine.accept_socket(SocketId(99), parsed_c0, "10.0.0.1", now, &mut ids);
    assert!(c0_actions.iter().any(|a| matches!(
        a,
        Action::CloseSocket {
            socket_id: SocketId(99),
            code: CloseCode::Unavailable,
            ..
        }
    )));
    engine.on_socket_closed(SocketId(99), now);

    // Connect control #1 -> sync [].
    let p_ctrl1 = engine
        .admit_connection(&host.host_url(Role::HostControl, now, None), "1.1.1.1", now)
        .unwrap();
    let a_ctrl1 = engine.accept_socket(SocketId(1), p_ctrl1, "1.1.1.1", now, &mut ids);
    assert_eq!(extract_sync_ids(&a_ctrl1), Some(vec![]));

    // Connect client #1 -> connected + pending timer.
    let p_c1 = engine
        .admit_connection(&host.client_url(), "2.2.2.2", now)
        .unwrap();
    let a_c1 = engine.accept_socket(SocketId(2), p_c1, "2.2.2.2", now, &mut ids);
    let cid1 = extract_connected_id(&a_c1).expect("connected id");

    // Client sends a frame BEFORE host-data attaches -> BufferBeforeAttach.
    assert_eq!(
        engine.on_frame_meta(SocketId(2), 128, now),
        FrameDecision::BufferBeforeAttach {
            direction: Direction::ToData,
            pause_source: None
        }
    );

    // Attach host-data #1 -> FlushBufferedToData & CancelTimer(Pending).
    now += 10;
    let p_d1 = engine
        .admit_connection(&host.host_url(Role::HostData, now, Some(&cid1)), "1.1.1.1", now)
        .unwrap();
    let a_d1 = engine.accept_socket(SocketId(3), p_d1, "1.1.1.1", now, &mut ids);
    assert!(a_d1.iter().any(|a| matches!(
        a,
        Action::FlushBufferedToData {
            client_socket_id: SocketId(2),
            data_socket_id: SocketId(3),
            ..
        }
    )));
    assert!(a_d1
        .iter()
        .any(|a| matches!(a, Action::CancelTimer { timer: TimerKind::Pending { .. } })));
    engine.on_frame_flushed(SocketId(2), Direction::ToData, 128);

    // Duplicate host-data attach -> 4002.
    now += 10;
    let p_dup = engine
        .admit_connection(&host.host_url(Role::HostData, now, Some(&cid1)), "1.1.1.1", now)
        .unwrap();
    let a_dup = engine.accept_socket(SocketId(4), p_dup, "1.1.1.1", now, &mut ids);
    assert!(a_dup.iter().any(|a| matches!(
        a,
        Action::CloseSocket {
            socket_id: SocketId(4),
            code: CloseCode::Duplicate,
            ..
        }
    )));
    engine.on_socket_closed(SocketId(4), now);

    // Control #1 closes -> enters 30s grace; pair stays alive and forwards!
    now += 100;
    let a_grace = engine.on_socket_closed(SocketId(1), now);
    assert!(a_grace.iter().any(|a| matches!(
        a,
        Action::ScheduleTimer {
            deadline_ms,
            timer: TimerKind::Grace { .. }
        } if *deadline_ms == now + 30_000
    )));
    assert_eq!(engine.next_deadline_ms(), Some(now + 30_000));
    assert_eq!(
        engine.on_frame_meta(SocketId(3), 64, now + 50),
        FrameDecision::Forward {
            target_socket_id: SocketId(2),
            direction: Direction::ToClient,
            pause_source: None
        }
    );
    engine.on_frame_flushed(SocketId(3), Direction::ToClient, 64);

    // Recovery control #2 connects during grace -> cancels grace and syncs [cid1].
    now += 5_000;
    let p_ctrl2 = engine
        .admit_connection(&host.host_url(Role::HostControl, now, None), "1.1.1.1", now)
        .unwrap();
    let a_ctrl2 = engine.accept_socket(SocketId(5), p_ctrl2, "1.1.1.1", now, &mut ids);
    assert!(a_ctrl2
        .iter()
        .any(|a| matches!(a, Action::CancelTimer { timer: TimerKind::Grace { .. } })));
    assert_eq!(extract_sync_ids(&a_ctrl2), Some(vec![cid1.clone()]));

    // Active replacement by control #3 -> closes control #2 and client/data #1 with 4001!
    now += 10;
    let p_ctrl3 = engine
        .admit_connection(&host.host_url(Role::HostControl, now, None), "1.1.1.1", now)
        .unwrap();
    let a_ctrl3 = engine.accept_socket(SocketId(6), p_ctrl3, "1.1.1.1", now, &mut ids);
    for expected_closed in [SocketId(2), SocketId(3), SocketId(5)] {
        assert!(
            a_ctrl3.iter().any(|a| matches!(
                a,
                Action::CloseSocket {
                    socket_id,
                    code: CloseCode::Replaced,
                    ..
                } if *socket_id == expected_closed
            )),
            "expected socket {expected_closed:?} closed with 4001"
        );
    }
    assert_eq!(extract_sync_ids(&a_ctrl3), Some(vec![]));
    engine.on_socket_closed(SocketId(2), now);
    engine.on_socket_closed(SocketId(3), now);
    engine.on_socket_closed(SocketId(5), now);

    // Pending client timeout -> 4029 + disconnected.
    now += 10;
    let p_c2 = engine
        .admit_connection(&host.client_url(), "2.2.2.2", now)
        .unwrap();
    let a_c2 = engine.accept_socket(SocketId(7), p_c2, "2.2.2.2", now, &mut ids);
    let cid2 = extract_connected_id(&a_c2).unwrap();
    assert_eq!(engine.next_deadline_ms(), Some(now + 15_000));
    let a_timeout = engine.poll_expired_timers(now + 15_000);
    assert!(a_timeout.iter().any(|a| matches!(
        a,
        Action::CloseSocket {
            socket_id: SocketId(7),
            code: CloseCode::Limit,
            ..
        }
    )));
    assert_eq!(extract_disconnected_id(&a_timeout), Some(cid2));
    engine.on_socket_closed(SocketId(7), now + 15_000);

    // Control #3 closes while pair #3 is attached, then grace expires -> host cleaned up and both pair sockets closed with 1012.
    now += 16_000;
    let p_c3 = engine
        .admit_connection(&host.client_url(), "2.2.2.2", now)
        .unwrap();
    let a_c3 = engine.accept_socket(SocketId(8), p_c3, "2.2.2.2", now, &mut ids);
    let cid3 = extract_connected_id(&a_c3).unwrap();
    let p_d3 = engine
        .admit_connection(
            &host.host_url(Role::HostData, now + 1, Some(&cid3)),
            "1.1.1.1",
            now + 1,
        )
        .unwrap();
    engine.accept_socket(SocketId(9), p_d3, "1.1.1.1", now + 1, &mut ids);
    engine.on_socket_closed(SocketId(6), now + 2);
    let a_expire = engine.poll_expired_timers(now + 2 + 30_000);
    for expected in [SocketId(8), SocketId(9)] {
        assert!(a_expire.iter().any(|a| matches!(
            a,
            Action::CloseSocket {
                socket_id,
                code: CloseCode::Away,
                ..
            } if *socket_id == expected
        )));
    }
    engine.on_socket_closed(SocketId(8), now + 2 + 30_000);
    engine.on_socket_closed(SocketId(9), now + 2 + 30_000);

    let snap = engine.snapshot();
    assert_eq!(snap.hosts, 0);
    assert_eq!(snap.controls, 0);
    assert_eq!(snap.clients, 0);
    assert_eq!(snap.pairs, 0);
    assert_eq!(snap.pending, 0);
    assert_eq!(snap.sockets, 0);
}

#[test]
fn engine_frame_limits_global_queue_and_backpressure_hysteresis() {
    let limits = Limits {
        max_frame_bytes: 100,
        max_queued_bytes_per_connection: 120,
        max_global_queued_bytes: 180,
        ..Limits::default()
    };
    // pause_high = min(119, 60) = 60, pause_low = min(60, 30) = 30
    assert_eq!(limits.pause_high(), 60);
    assert_eq!(limits.pause_low(), 30);

    let mut engine = RelayEngine::new("/ws", limits).unwrap();
    let host = TestIdentity::from_seed(20);
    let mut ids = seq_id_gen(10);
    let now = 500_000;

    let p_ctrl = engine
        .admit_connection(&host.host_url(Role::HostControl, now, None), "1.1.1.1", now)
        .unwrap();
    let a_ctrl = engine.accept_socket(SocketId(1), p_ctrl, "1.1.1.1", now, &mut ids);
    if let Action::SendControl { json, .. } = &a_ctrl[0] {
        engine.on_control_sent(SocketId(1), json.len());
    }

    // Create pair #1 (sockets 2 & 3).
    let p_c1 = engine
        .admit_connection(&host.client_url(), "2.2.2.1", now)
        .unwrap();
    let a_c1 = engine.accept_socket(SocketId(2), p_c1, "2.2.2.1", now, &mut ids);
    let cid1 = extract_connected_id(&a_c1).unwrap();
    for a in &a_c1 {
        if let Action::SendControl { json, .. } = a {
            engine.on_control_sent(SocketId(1), json.len());
        }
    }
    let p_d1 = engine
        .admit_connection(&host.host_url(Role::HostData, now + 1, Some(&cid1)), "1.1.1.1", now + 1)
        .unwrap();
    engine.accept_socket(SocketId(3), p_d1, "1.1.1.1", now + 1, &mut ids);

    // Create pair #2 (sockets 4 & 5).
    let p_c2 = engine
        .admit_connection(&host.client_url(), "2.2.2.2", now + 2)
        .unwrap();
    let a_c2 = engine.accept_socket(SocketId(4), p_c2, "2.2.2.2", now + 2, &mut ids);
    let cid2 = extract_connected_id(&a_c2).unwrap();
    for a in &a_c2 {
        if let Action::SendControl { json, .. } = a {
            engine.on_control_sent(SocketId(1), json.len());
        }
    }
    let p_d2 = engine
        .admit_connection(&host.host_url(Role::HostData, now + 3, Some(&cid2)), "1.1.1.1", now + 3)
        .unwrap();
    engine.accept_socket(SocketId(5), p_d2, "1.1.1.1", now + 3, &mut ids);

    // Backpressure hysteresis on pair #1:
    // 50 < 60 -> no pause
    assert_eq!(
        engine.on_frame_meta(SocketId(2), 50, now + 4),
        FrameDecision::Forward {
            target_socket_id: SocketId(3),
            direction: Direction::ToData,
            pause_source: None
        }
    );
    // +10 => 60 >= 60 -> pause_source: Some(true)
    assert_eq!(
        engine.on_frame_meta(SocketId(2), 10, now + 5),
        FrameDecision::Forward {
            target_socket_id: SocketId(3),
            direction: Direction::ToData,
            pause_source: Some(true)
        }
    );
    // +10 => 70 (still paused, no duplicate signal)
    assert_eq!(
        engine.on_frame_meta(SocketId(2), 10, now + 6),
        FrameDecision::Forward {
            target_socket_id: SocketId(3),
            direction: Direction::ToData,
            pause_source: None
        }
    );
    // Flush 30 => 40 > 30 -> stays paused
    assert!(engine.on_frame_flushed(SocketId(2), Direction::ToData, 30).is_empty());
    // Flush 10 => 30 <= 30 -> resumes source!
    assert_eq!(
        engine.on_frame_flushed(SocketId(2), Direction::ToData, 10),
        vec![Action::SetSourcePaused {
            socket_id: SocketId(2),
            paused: false
        }]
    );
    // Flush remaining 30 => 0 -> no duplicate resume
    assert!(engine.on_frame_flushed(SocketId(2), Direction::ToData, 30).is_empty());

    // Queue 100 on pair #1 (global = 100).
    assert!(matches!(
        engine.on_frame_meta(SocketId(2), 100, now + 7),
        FrameDecision::Forward { .. }
    ));
    // Sending 90 on pair #2 exceeds global 180 -> Reject pair #2 (100 + 63B disconnected <= 180), pair #1 remains intact!
    match engine.on_frame_meta(SocketId(4), 90, now + 8) {
        FrameDecision::Reject { actions } => {
            assert!(actions.iter().any(|a| matches!(
                a,
                Action::CloseSocket {
                    socket_id: SocketId(4),
                    code: CloseCode::Limit,
                    ..
                }
            )));
            assert!(actions.iter().any(|a| matches!(
                a,
                Action::CloseSocket {
                    socket_id: SocketId(5),
                    code: CloseCode::Limit,
                    ..
                }
            )));
            assert_eq!(extract_disconnected_id(&actions), Some(cid2));
            for a in &actions {
                if let Action::SendControl { socket_id, json } = a {
                    engine.on_control_sent(*socket_id, json.len());
                }
            }
        }
        other => panic!("expected Reject for global queue overflow, got {other:?}"),
    }
    engine.on_socket_closed(SocketId(4), now + 8);
    engine.on_socket_closed(SocketId(5), now + 8);

    // Per-connection queue limit on pair #1: 100 already queued + 21 > 120 -> Reject pair #1.
    match engine.on_frame_meta(SocketId(2), 21, now + 9) {
        FrameDecision::Reject { actions } => {
            for a in &actions {
                if let Action::SendControl { socket_id, json } = a {
                    engine.on_control_sent(*socket_id, json.len());
                }
            }
        }
        other => panic!("expected Reject for per-connection queue overflow, got {other:?}"),
    }
    engine.on_socket_closed(SocketId(2), now + 9);
    engine.on_socket_closed(SocketId(3), now + 9);

    // Oversized single frame (101 > 100) on a fresh pair #3 -> Reject.
    let p_c3 = engine
        .admit_connection(&host.client_url(), "2.2.2.3", now + 10)
        .unwrap();
    let a_c3 = engine.accept_socket(SocketId(6), p_c3, "2.2.2.3", now + 10, &mut ids);
    let cid3 = extract_connected_id(&a_c3).unwrap();
    let p_d3 = engine
        .admit_connection(
            &host.host_url(Role::HostData, now + 11, Some(&cid3)),
            "1.1.1.1",
            now + 11,
        )
        .unwrap();
    engine.accept_socket(SocketId(7), p_d3, "1.1.1.1", now + 11, &mut ids);
    assert!(matches!(
        engine.on_frame_meta(SocketId(6), 101, now + 12),
        FrameDecision::Reject { .. }
    ));
    engine.on_socket_closed(SocketId(6), now + 12);
    engine.on_socket_closed(SocketId(7), now + 12);
    assert_eq!(engine.snapshot().pairs, 0);
}

#[test]
fn engine_control_queue_limit_and_hibernation_restore() {
    let limits = Limits {
        max_control_queue_entries: 1,
        grace_ms: 20_000,
        pending_ms: 10_000,
        ..Limits::default()
    };
    let mut engine = RelayEngine::new("/ws", limits.clone()).unwrap();
    let host = TestIdentity::from_seed(33);
    let mut ids = seq_id_gen(1);
    let now = 2_000_000;

    // Connect control (1 message queued: sync, NOT yet acked with on_control_sent).
    let p_ctrl = engine
        .admit_connection(&host.host_url(Role::HostControl, now, None), "1.1.1.1", now)
        .unwrap();
    let _ = engine.accept_socket(SocketId(1), p_ctrl, "1.1.1.1", now, &mut ids);

    // Connecting a client triggers a 2nd control message -> exceeds max_control_queue_entries=1 -> detaches control with 4029 + starts grace!
    let p_c1 = engine
        .admit_connection(&host.client_url(), "2.2.2.2", now + 1)
        .unwrap();
    let a_c1 = engine.accept_socket(SocketId(2), p_c1, "2.2.2.2", now + 1, &mut ids);
    assert!(a_c1.iter().any(|a| matches!(
        a,
        Action::CloseSocket {
            socket_id: SocketId(1),
            code: CloseCode::Limit,
            ..
        }
    )));
    assert!(a_c1
        .iter()
        .any(|a| matches!(a, Action::ScheduleTimer { timer: TimerKind::Grace { .. }, .. })));
    assert_eq!(engine.snapshot().controls, 0);

    // Hibernation export & restore test with full active topology.
    let mut live = RelayEngine::new("/ws", Limits::default()).unwrap();
    let p_ctrl2 = live
        .admit_connection(&host.host_url(Role::HostControl, now, None), "1.1.1.1", now)
        .unwrap();
    live.accept_socket(SocketId(10), p_ctrl2, "1.1.1.1", now, &mut ids);

    let p_ca = live
        .admit_connection(&host.client_url(), "3.3.3.1", now)
        .unwrap();
    let a_ca = live.accept_socket(SocketId(11), p_ca, "3.3.3.1", now, &mut ids);
    let cid_a = extract_connected_id(&a_ca).unwrap();

    let p_da = live
        .admit_connection(
            &host.host_url(Role::HostData, now + 1, Some(&cid_a)),
            "1.1.1.1",
            now + 1,
        )
        .unwrap();
    live.accept_socket(SocketId(12), p_da, "1.1.1.1", now + 1, &mut ids);

    let p_cb = live
        .admit_connection(&host.client_url(), "3.3.3.2", now + 2)
        .unwrap();
    let a_cb = live.accept_socket(SocketId(13), p_cb, "3.3.3.2", now + 2, &mut ids);
    let cid_b = extract_connected_id(&a_cb).unwrap();

    // Export attachments in scrambled order (data before client before control) and round-trip through JSON.
    let exported: Vec<SocketAttachment> = [SocketId(12), SocketId(13), SocketId(11), SocketId(10)]
        .into_iter()
        .map(|sid| live.export_attachment(sid).expect("attachment exists"))
        .collect();
    let json = serde_json::to_string(&exported).unwrap();
    let decoded: Vec<SocketAttachment> = serde_json::from_str(&json).unwrap();

    let mut restored = RelayEngine::new("/ws", Limits::default()).unwrap();
    let restore_actions = restored.restore_attachments(decoded, now + 100);
    assert!(restore_actions.iter().any(|a| matches!(
        a,
        Action::ScheduleTimer {
            timer: TimerKind::Pending { connection_id, .. },
            ..
        } if connection_id == &cid_b
    )));

    let snap = restored.snapshot();
    assert_eq!(snap.hosts, 1);
    assert_eq!(snap.controls, 1);
    assert_eq!(snap.clients, 2);
    assert_eq!(snap.pairs, 1);
    assert_eq!(snap.pending, 1);
    assert_eq!(snap.sockets, 4);

    // Restored pair forwards frames seamlessly.
    assert_eq!(
        restored.on_frame_meta(SocketId(11), 32, now + 200),
        FrameDecision::Forward {
            target_socket_id: SocketId(12),
            direction: Direction::ToData,
            pause_source: None
        }
    );

    // Restored pending client expires at original deadline.
    let expired = restored.poll_expired_timers(now + 2 + 15_000);
    assert!(expired.iter().any(|a| matches!(
        a,
        Action::CloseSocket {
            socket_id: SocketId(13),
            code: CloseCode::Limit,
            ..
        }
    )));

    // Dispose cleans everything.
    let disposed = restored.dispose();
    assert!(!disposed.is_empty());
    assert_eq!(restored.snapshot().sockets, 0);
    assert_eq!(restored.snapshot().hosts, 0);
}

// =============================================================================
// 5. Push Schema, Signing Messages & APNs Payload Tests
// =============================================================================

#[test]
fn push_limits_and_register_validation() {
    let defaults = PushLimits::default();
    assert!(defaults.validate().is_ok());
    assert_eq!(defaults.timestamp_skew_ms, 300_000);
    assert_eq!(defaults.replay_ms, 600_000);

    let mut invalid = defaults.clone();
    invalid.replay_ms = 599_999;
    assert_eq!(invalid.validate(), Err(LimitsError::InvalidReplayLimits));

    let host = TestIdentity::from_seed(42);
    let token = "a".repeat(64);
    assert!(is_ios_token(&token));
    assert!(!is_ios_token(&"g".repeat(64)));
    assert!(!is_ios_token(&"a".repeat(63)));
    assert!(is_push_bundle_id("com.example.yuri"));
    assert!(!is_push_bundle_id("single"));
    assert!(!is_push_bundle_id("com..yuri"));

    let ts = 1_700_000_000_000i64;
    let reg_msg = register_sign_message(ts, &token, "ios", None, Some("com.example.yuri"));
    assert_eq!(reg_msg, format!("{ts}.{token}.ios.com.example.yuri"));
    let sig_b64 = encode_b64url(&host.sign_p1363(&reg_msg));

    let reg_body = json!({
        "token": token,
        "platform": "ios",
        "bundleId": "com.example.yuri",
        "publicKeyJwk": host.jwk,
        "ts": ts,
        "sig": sig_b64,
    });
    let validated = validate_register_body(&reg_body).expect("valid register");
    assert_eq!(validated.bundle_id.as_deref(), Some("com.example.yuri"));
    assert!(verify_p1363(
        reg_msg.as_bytes(),
        &validated.public_key_jwk,
        &validated.sig
    ));

    // Android returns unsupported_platform.
    let android_body = json!({
        "token": token,
        "platform": "android",
        "publicKeyJwk": host.jwk,
        "ts": ts,
        "sig": sig_b64,
    });
    assert_eq!(
        validate_register_body(&android_body),
        Err(PushValidationError::UnsupportedPlatform)
    );

    // Live activity register requires kind == "liveactivity".
    assert_eq!(
        validate_live_activity_register_body(&reg_body),
        Err(PushValidationError::InvalidRequest)
    );
    let la_reg_msg = register_sign_message(
        ts,
        &token,
        "ios",
        Some(LIVE_ACTIVITY_KIND),
        Some("com.example.yuri"),
    );
    assert_eq!(
        la_reg_msg,
        format!("{ts}.{token}.ios.liveactivity.com.example.yuri")
    );
    assert_eq!(
        unregister_live_activity_sign_message(ts, &token, "ios", LIVE_ACTIVITY_KIND),
        format!("{ts}.{token}.ios.liveactivity")
    );
    let la_reg_body = json!({
        "token": token,
        "platform": "ios",
        "kind": "liveactivity",
        "bundleId": "com.example.yuri",
        "publicKeyJwk": host.jwk,
        "ts": ts,
        "sig": encode_b64url(&host.sign_p1363(&la_reg_msg)),
    });
    let validated_la =
        validate_live_activity_register_body(&la_reg_body).expect("valid live activity register");
    assert_eq!(validated_la.kind, "liveactivity");
}

#[test]
fn push_send_and_live_activity_validation_payloads_and_signing() {
    let host = TestIdentity::from_seed(55);
    let tok_b = "b".repeat(64);
    let tok_a = "a".repeat(64);
    let ts = 1_700_000_000_000i64;

    // Send validation + deduplication + sorted sign message + APNs payload.
    let send_msg = send_sign_message(ts, &[tok_b.clone(), tok_a.clone(), tok_b.clone()], "Hello");
    assert_eq!(send_msg, format!("{ts}.{tok_a},{tok_b},{tok_b}.Hello"));
    let send_sig = encode_b64url(&host.sign_p1363(&send_msg));

    let send_body = json!({
        "tokens": [tok_b, tok_a, tok_b],
        "title": "Hello",
        "body": "World",
        "badge": 3,
        "collapseId": "thread-1",
        "env": "production",
        "data": { "sessionId": "s1" },
        "publicKeyJwk": host.jwk,
        "ts": ts,
        "sig": send_sig,
    });
    let validated_send = validate_send_body(&send_body).expect("valid send");
    assert_eq!(validated_send.unique_tokens, vec![tok_b.clone(), tok_a.clone()]);
    assert_eq!(validated_send.env, PushEnv::Production);
    assert_eq!(
        validated_send.payload,
        json!({
            "aps": {
                "alert": { "title": "Hello", "body": "World" },
                "sound": "default",
                "mutable-content": 1,
                "badge": 3,
                "thread-id": "thread-1",
            },
            "sessionId": "s1",
        })
    );
    assert!(verify_p1363(
        send_msg.as_bytes(),
        &validated_send.public_key_jwk,
        &validated_send.sig
    ));

    // Reject reserved `aps` data key and >4096B APNs payload.
    let bad_data = json!({
        "tokens": [tok_a],
        "title": "Hi",
        "data": { "aps": "nope" },
        "publicKeyJwk": host.jwk,
        "ts": ts,
        "sig": send_sig,
    });
    assert_eq!(
        validate_send_body(&bad_data),
        Err(PushValidationError::InvalidRequest)
    );

    // Direct build_apns_payload check for optional omissions.
    let minimal = build_apns_payload("T", "", None, Some(""), &BTreeMap::new());
    assert_eq!(
        minimal,
        json!({ "aps": { "alert": { "title": "T" }, "sound": "default", "mutable-content": 1 } })
    );

    // Live Activity validation with items, sessionId fallback, title truncation, and JS-exact sign string.
    let long_title = "x".repeat(95);
    let la_body = json!({
        "tokens": [tok_b, tok_a],
        "event": "update",
        "staleDate": 1700003600,
        "contentState": {
            "status": "working",
            "eventVersion": 4,
            "updatedAt": 1700000000,
            "title": "Running",
            "workingCount": 2,
            "items": [
                {
                    "sessionId": "ses_1",
                    "title": long_title,
                    "status": "tool",
                    "startedAt": 1699999000
                }
            ]
        },
        "publicKeyJwk": host.jwk,
        "ts": ts,
        "sig": send_sig,
    });
    let validated_la = validate_live_activity_body(&la_body).expect("valid live activity");
    assert_eq!(validated_la.event, LiveActivityEvent::Update);
    assert_eq!(validated_la.env, PushEnv::Sandbox);
    let items = validated_la.content_state.items.as_ref().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].session_id, "ses_1");
    assert_eq!(items[0].title.len(), 80);
    assert_eq!(items[0].started_at, JsNumber::Int(1_699_999_000));

    let la_msg = live_activity_sign_message(
        ts,
        &validated_la.tokens,
        validated_la.event,
        &validated_la.content_state,
        validated_la.dismissal_date,
        validated_la.stale_date,
    );
    let expected_items_json = format!(
        r#"[{{"sessionID":"ses_1","title":"{}","status":"tool","startedAt":1699999000}}]"#,
        "x".repeat(80)
    );
    assert_eq!(
        la_msg,
        format!(
            "{ts}.{tok_a},{tok_b}.update.working.4.1700000000...1700003600.Running.2.{expected_items_json}"
        )
    );

    // Payload construction for update vs end.
    let update_payload = build_live_activity_payload(
        LiveActivityEvent::Update,
        &validated_la.content_state,
        Some(1700005000),
        Some(1700003600),
        1700000123,
    );
    assert!(update_payload["aps"].get("stale-date").is_some());
    assert!(update_payload["aps"].get("dismissal-date").is_none());

    // `end` event requires `endedAt` inside `contentState`.
    let bad_end = json!({
        "tokens": [tok_a],
        "event": "end",
        "contentState": {
            "status": "complete",
            "eventVersion": 5,
            "updatedAt": 1700000100
        },
        "publicKeyJwk": host.jwk,
        "ts": ts,
        "sig": send_sig,
    });
    assert_eq!(
        validate_live_activity_body(&bad_end),
        Err(PushValidationError::InvalidRequest)
    );

    // Reject >2048B total data and >4096B JSON-serialized APNs payload.
    assert_eq!(APNS_PAYLOAD_BYTES, 4096);
    let mut big_data = serde_json::Map::new();
    for i in 0..16 {
        big_data.insert(format!("k{i:02}"), Value::String("v".repeat(250)));
    }
    let over_data = json!({
        "tokens": [tok_a],
        "title": "Hi",
        "data": Value::Object(big_data),
        "publicKeyJwk": host.jwk,
        "ts": ts,
        "sig": send_sig,
    });
    assert_eq!(
        validate_send_body(&over_data),
        Err(PushValidationError::InvalidRequest)
    );

    // Control char '\u0001' is 1 UTF-8 byte but 6 bytes ("\u0001") in JSON,
    // staying under body/data UTF-8 limits while exceeding 4096B APNs JSON payload limit.
    let over_apns_payload = json!({
        "tokens": [tok_a],
        "title": "Hi",
        "body": "\u{0001}".repeat(700),
        "publicKeyJwk": host.jwk,
        "ts": ts,
        "sig": send_sig,
    });
    assert_eq!(
        validate_send_body(&over_apns_payload),
        Err(PushValidationError::InvalidRequest)
    );
}

#[test]
fn engine_heartbeat_admission_limits_and_grace_hibernation() {
    let limits = Limits {
        max_hosts: 1,
        max_clients_per_ip: 1,
        max_admissions_per_ip: 2,
        grace_ms: 10_000,
        ..Limits::default()
    };
    let mut engine = RelayEngine::new("/ws", limits.clone()).unwrap();
    let host1 = TestIdentity::from_seed(71);
    let host2 = TestIdentity::from_seed(72);
    let mut ids = seq_id_gen(50);
    let now = 3_000_000;

    // Host #1 accepted; host #2 rejected with 4029 (max_hosts=1).
    let p_h1 = engine
        .admit_connection(&host1.host_url(Role::HostControl, now, None), "1.1.1.1", now)
        .unwrap();
    engine.accept_socket(SocketId(1), p_h1, "1.1.1.1", now, &mut ids);

    let p_h2 = engine
        .admit_connection(&host2.host_url(Role::HostControl, now, None), "1.1.1.2", now)
        .unwrap();
    let a_h2 = engine.accept_socket(SocketId(2), p_h2, "1.1.1.2", now, &mut ids);
    assert!(a_h2.iter().any(|a| matches!(
        a,
        Action::CloseSocket {
            socket_id: SocketId(2),
            code: CloseCode::Limit,
            ..
        }
    )));
    engine.on_socket_closed(SocketId(2), now);

    // Malformed rate limit: 2 malformed -> 1008, 3rd -> 4029 (max_admissions_per_ip=2).
    assert_eq!(
        engine.admit_connection("/bad", "9.9.9.9", now),
        Err(CloseCode::Malformed)
    );
    assert_eq!(
        engine.admit_connection("/bad", "9.9.9.9", now),
        Err(CloseCode::Malformed)
    );
    assert_eq!(
        engine.admit_connection("/bad", "9.9.9.9", now),
        Err(CloseCode::Limit)
    );

    // Client #1 + host-data #1 paired; 2nd client from same IP rejected with 4029.
    let p_c1 = engine
        .admit_connection(&host1.client_url(), "4.4.4.4", now)
        .unwrap();
    let a_c1 = engine.accept_socket(SocketId(3), p_c1, "4.4.4.4", now, &mut ids);
    let cid1 = extract_connected_id(&a_c1).unwrap();
    let p_c2 = engine
        .admit_connection(&host1.client_url(), "4.4.4.4", now)
        .unwrap();
    let a_c2 = engine.accept_socket(SocketId(4), p_c2, "4.4.4.4", now, &mut ids);
    assert!(a_c2.iter().any(|a| matches!(
        a,
        Action::CloseSocket {
            socket_id: SocketId(4),
            code: CloseCode::Limit,
            ..
        }
    )));
    engine.on_socket_closed(SocketId(4), now);

    let p_d1 = engine
        .admit_connection(
            &host1.host_url(Role::HostData, now + 1, Some(&cid1)),
            "1.1.1.1",
            now + 1,
        )
        .unwrap();
    engine.accept_socket(SocketId(5), p_d1, "1.1.1.1", now + 1, &mut ids);

    // Heartbeat timeout on host-control -> 4003 (Stuck) + starts grace.
    let a_hb = engine.on_heartbeat_timeout(SocketId(1), now + 100);
    assert!(a_hb.iter().any(|a| matches!(
        a,
        Action::CloseSocket {
            socket_id: SocketId(1),
            code: CloseCode::Stuck,
            ..
        }
    )));
    assert!(a_hb
        .iter()
        .any(|a| matches!(a, Action::ScheduleTimer { timer: TimerKind::Grace { .. }, .. })));
    assert_eq!(engine.snapshot().reasons.heartbeat_reaped, 1);

    // Hibernate while in grace (only client SocketId(3) and data SocketId(5) alive).
    let grace_atts: Vec<SocketAttachment> = [SocketId(3), SocketId(5)]
        .into_iter()
        .map(|sid| engine.export_socket_attachment(sid).expect("attachment"))
        .collect();
    assert_eq!(grace_atts[0].grace_deadline_ms, Some(now + 100 + 10_000));

    let mut restored = RelayEngine::new("/ws", limits).unwrap();
    let r_actions = restored.restore_from_attachments(grace_atts, now + 500);
    assert!(r_actions.iter().any(|a| matches!(
        a,
        Action::ScheduleTimer {
            deadline_ms,
            timer: TimerKind::Grace { .. }
        } if *deadline_ms == now + 100 + 10_000
    )));
    assert_eq!(restored.snapshot().pairs, 1);
    assert_eq!(restored.snapshot().controls, 0);

    // Grace expires at exact preserved deadline -> closes both sockets with 1012.
    let expired = restored.poll_expired_timers(now + 100 + 10_000);
    for sid in [SocketId(3), SocketId(5)] {
        assert!(expired.iter().any(|a| matches!(
            a,
            Action::CloseSocket {
                socket_id,
                code: CloseCode::Away,
                ..
            } if *socket_id == sid
        )));
    }
    assert_eq!(restored.snapshot().hosts, 0);
}
