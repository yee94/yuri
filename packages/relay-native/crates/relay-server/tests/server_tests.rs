use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use http::HeaderMap;
use http::header::HeaderValue;
use p256::SecretKey;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use p256::elliptic_curve::sec1::ToSec1Point;
use p256::pkcs8::EncodePrivateKey;
use rusqlite::Connection;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use yuri_relay_core::{PushEnv, PushLimits, encode_b64url};
use yuri_relay_server::config::{
    ApnsAppConfig, ApnsConfig, PushRelayConfig, build_relay_config, parse_relay_args,
};
use yuri_relay_server::http_util::resolve_client_ip;
use yuri_relay_server::now_ms;
use yuri_relay_server::push::BoundPushServer;
use yuri_relay_server::push::apns::{ApnsProvider, ApnsSendInput};
use yuri_relay_server::push::store::{TokenRecord, TokenStore};

fn generate_p256_pem_and_key() -> (String, SigningKey, serde_json::Value) {
    let mut scalar = [0u8; 32];
    getrandom::fill(&mut scalar).expect("getrandom");
    scalar[0] &= 0x7f;
    scalar[31] |= 0x01;
    let secret = SecretKey::from_slice(&scalar).expect("valid p256 secret");
    let pem = secret
        .to_pkcs8_pem(p256::pkcs8::LineEnding::LF)
        .expect("pkcs8 pem")
        .to_string();
    let signing = SigningKey::from(&secret);
    let point = secret.public_key().to_sec1_point(false);
    let x = encode_b64url(point.x().expect("x"));
    let y = encode_b64url(point.y().expect("y"));
    let jwk = json!({
        "crv": "P-256",
        "kty": "EC",
        "x": x,
        "y": y,
    });
    (pem, signing, jwk)
}

#[test]
fn resolve_client_ip_enforces_strict_single_ip_when_trust_proxy() {
    let peer: IpAddr = "127.0.0.1".parse().unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.7"));

    assert_eq!(resolve_client_ip(&headers, peer, false), "127.0.0.1");
    assert_eq!(resolve_client_ip(&headers, peer, true), "203.0.113.7");

    // Comma-separated chain must be rejected in favor of peer IP.
    headers.insert(
        "x-forwarded-for",
        HeaderValue::from_static("203.0.113.7, 10.0.0.1"),
    );
    assert_eq!(resolve_client_ip(&headers, peer, true), "127.0.0.1");

    // Duplicate X-Forwarded-For headers must be rejected in favor of peer IP.
    headers.clear();
    headers.append("x-forwarded-for", HeaderValue::from_static("203.0.113.7"));
    headers.append("x-forwarded-for", HeaderValue::from_static("198.51.100.4"));
    assert_eq!(resolve_client_ip(&headers, peer, true), "127.0.0.1");

    // Non-IP garbage must be rejected.
    headers.clear();
    headers.insert("x-forwarded-for", HeaderValue::from_static("not-an-ip"));
    assert_eq!(resolve_client_ip(&headers, peer, true), "127.0.0.1");
}

#[test]
fn relay_cli_and_env_validation_matches_contract() {
    let args = parse_relay_args(&[
        "--host".into(),
        "0.0.0.0".into(),
        "--port".into(),
        "8789".into(),
        "--path".into(),
        "/custom".into(),
        "--public-url".into(),
        "wss://relay.example.com:443/custom".into(),
        "--trust-proxy".into(),
    ])
    .expect("valid args");

    let mut env = HashMap::new();
    env.insert("YURI_RELAY_SERVER_MAX_HOSTS".into(), "42".into());
    env.insert("YURI_RELAY_SERVER_GRACE_MS".into(), "15000".into());
    let cfg = build_relay_config(&args, &env).expect("valid config");
    assert_eq!(cfg.host, "0.0.0.0");
    assert_eq!(cfg.port, 8789);
    assert_eq!(cfg.path, "/custom");
    assert_eq!(
        cfg.public_url.as_deref(),
        Some("wss://relay.example.com/custom")
    );
    assert!(cfg.trust_proxy);
    assert_eq!(cfg.limits.max_hosts, 42);
    assert_eq!(cfg.limits.grace_ms, 15_000);

    // Port 0 must be rejected to match legacy cli.js contract.
    let zero_port = parse_relay_args(&["--port".into(), "0".into()]).unwrap();
    assert_eq!(
        build_relay_config(&zero_port, &HashMap::new()).unwrap_err(),
        "Invalid --port"
    );

    // Cross-field replay error must report the exact env var name.
    let mut bad_replay_env = HashMap::new();
    bad_replay_env.insert("YURI_RELAY_SERVER_TIMESTAMP_SKEW_MS".into(), "10000".into());
    bad_replay_env.insert("YURI_RELAY_SERVER_REPLAY_MS".into(), "15000".into());
    assert_eq!(
        build_relay_config(&parse_relay_args(&[]).unwrap(), &bad_replay_env).unwrap_err(),
        "Invalid YURI_RELAY_SERVER_REPLAY_MS"
    );

    // Public URL path mismatch must fail.
    let bad_args = parse_relay_args(&[
        "--path".into(),
        "/ws".into(),
        "--public-url".into(),
        "wss://relay.example.com/other".into(),
    ])
    .unwrap();
    assert!(build_relay_config(&bad_args, &HashMap::new()).is_err());

    // Empty YURI_PUSH_RELAY_APNS_APPS_JSON must be ignored (docker-compose default),
    // while non-loopback APNS_ENDPOINT_OVERRIDE must be rejected.
    let (pem, _, _) = generate_p256_pem_and_key();
    let mut push_env = HashMap::new();
    push_env.insert("YURI_PUSH_RELAY_APNS_KEY_ID".into(), "KEYID12345".into());
    push_env.insert("YURI_PUSH_RELAY_APNS_TEAM_ID".into(), "TEAMID1234".into());
    push_env.insert("YURI_PUSH_RELAY_APNS_P8".into(), pem);
    push_env.insert("YURI_PUSH_RELAY_APNS_APPS_JSON".into(), "".into());
    assert!(
        yuri_relay_server::config::build_push_config(
            &yuri_relay_server::config::ParsedPushArgs::default(),
            &push_env,
            false
        )
        .is_ok()
    );
    push_env.insert(
        "YURI_PUSH_RELAY_APNS_ENDPOINT_OVERRIDE".into(),
        "https://evil.example.com".into(),
    );
    assert_eq!(
        yuri_relay_server::config::build_push_config(
            &yuri_relay_server::config::ParsedPushArgs::default(),
            &push_env,
            false
        )
        .unwrap_err(),
        "Invalid YURI_PUSH_RELAY_APNS_ENDPOINT_OVERRIDE"
    );
}

#[tokio::test]
async fn sqlite_store_migrates_legacy_schema_without_bundle_id() {
    let dir = std::env::temp_dir().join(format!("yuri-relay-store-test-{}", now_ms()));
    let _ = std::fs::create_dir_all(&dir);
    let db_path = dir.join("legacy.sqlite");
    let db_str = db_path.to_str().unwrap();

    // Seed a legacy database without the bundle_id column.
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE push_tokens (
               token TEXT PRIMARY KEY,
               server_id TEXT NOT NULL,
               platform TEXT NOT NULL,
               updated_at INTEGER NOT NULL
             ) STRICT;
             INSERT INTO push_tokens (token, server_id, platform, updated_at)
             VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'srv1', 'ios', 1000);",
        )
        .unwrap();
    }

    let store = TokenStore::open(db_str, 100).expect("open migrated store");
    assert_eq!(store.count(), 1);
    let legacy = store
        .get("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        .expect("legacy row loaded");
    assert_eq!(legacy.server_id, "srv1");
    assert_eq!(legacy.bundle_id, None);

    store
        .upsert(
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".into(),
            TokenRecord {
                server_id: "srv2".into(),
                platform: "ios".into(),
                updated_at: 2000,
                bundle_id: Some("com.example.app".into()),
            },
        )
        .await
        .expect("upsert with bundle_id");
    store.close().await;

    let reopened = TokenStore::open(db_str, 100).expect("reopen store");
    assert_eq!(reopened.count(), 2);
    assert_eq!(
        reopened
            .get("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
            .unwrap()
            .bundle_id
            .as_deref(),
        Some("com.example.app")
    );
    reopened.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn apns_retries_once_on_expired_provider_token() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);

    let mock_task = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let n = hits_clone.fetch_add(1, Ordering::SeqCst);
            let resp = if n == 0 {
                let body = r#"{"reason":"ExpiredProviderToken"}"#;
                format!(
                    "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
            } else {
                "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
            };
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let (pem, _, _) = generate_p256_pem_and_key();
    let cfg = ApnsConfig {
        primary: ApnsAppConfig {
            bundle_id: "com.example.retry".into(),
            key_id: "KID1234567".into(),
            team_id: "TEAM123456".into(),
            p8: pem,
        },
        apps: vec![],
        endpoint_override: Some(format!("http://127.0.0.1:{port}")),
    };
    let provider = ApnsProvider::new(&cfg).expect("provider");
    let payload = json!({ "aps": { "alert": { "title": "hi" } } });
    let outcome = provider
        .send(ApnsSendInput {
            token: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            bundle_id: "com.example.retry",
            env: PushEnv::Sandbox,
            payload: &payload,
            collapse_id: None,
            is_live_activity: false,
        })
        .await;

    assert!(outcome.ok);
    assert!(!outcome.drop);
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    let _ = mock_task.await;
}

#[tokio::test]
async fn push_server_rejects_timestamp_beyond_300s_skew() {
    let (apns_pem, _, _) = generate_p256_pem_and_key();
    let (_, host_key, host_jwk) = generate_p256_pem_and_key();

    let cfg = PushRelayConfig {
        host: "127.0.0.1".into(),
        port: 0,
        database_path: ":memory:".into(),
        trust_proxy: false,
        limits: PushLimits::default(),
        apns: ApnsConfig {
            primary: ApnsAppConfig {
                bundle_id: "com.yee94.yuri".into(),
                key_id: "KEYID12345".into(),
                team_id: "TEAMID1234".into(),
                p8: apns_pem,
            },
            apps: vec![],
            endpoint_override: Some("http://127.0.0.1:1".into()),
        },
    };

    let bound = BoundPushServer::bind(&cfg).await.expect("bind");
    let port = bound.local_addr.port();
    let (tx, rx) = oneshot::channel();
    let server_task = tokio::spawn(bound.serve(rx));

    let token = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    let stale_ts = (now_ms() as i64) - 400_000;
    let msg = format!("{stale_ts}.{token}.ios");
    let sig: Signature = host_key.sign(msg.as_bytes());
    let body = json!({
        "token": token,
        "platform": "ios",
        "publicKeyJwk": host_jwk,
        "ts": stale_ts,
        "sig": encode_b64url(sig.to_bytes().as_slice()),
    });

    let client = reqwest::Client::new();
    let resp = client
        .post(format!("http://127.0.0.1:{port}/v1/push/register-token"))
        .json(&body)
        .send()
        .await
        .expect("http post");
    assert_eq!(resp.status().as_u16(), 401);
    let json_body: serde_json::Value = resp.json().await.expect("json");
    assert_eq!(json_body, json!({ "error": "timestamp" }));

    let _ = tx.send(());
    let _ = server_task.await;
}
