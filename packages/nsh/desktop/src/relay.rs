use std::collections::HashMap;
use std::io::Read;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use flate2::read::GzDecoder;
use futures_util::{SinkExt, StreamExt};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use ring::agreement::{ECDH_P256, EphemeralPrivateKey, UnparsedPublicKey, agree_ephemeral};
use ring::hkdf::{HKDF_SHA256, KeyType, Salt};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Message;
use url::Url;

use crate::store::RelayConfiguration;

const MAX_PAYLOAD: usize = 65_526;
const RELAY_PING_INTERVAL: Duration = Duration::from_secs(20);
const RELAY_READ_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
const RELAY_STALE_TIMEOUT_RESET_MS: u64 = 15_000;

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct KeyLen64;
impl KeyType for KeyLen64 {
    fn len(&self) -> usize {
        64
    }
}

struct RelayEncryptor {
    outgoing: LessSafeKey,
    prefix: [u8; 4],
    sent: u64,
}

impl RelayEncryptor {
    fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        if plaintext.len() > 65_536 {
            return Err("frame_too_large".to_owned());
        }
        self.sent = self.sent.checked_add(1).ok_or("counter_overflow")?;
        let mut iv = [0u8; 12];
        iv[..4].copy_from_slice(&self.prefix);
        iv[4..].copy_from_slice(&self.sent.to_be_bytes());

        let mut in_out = plaintext.to_vec();
        self.outgoing
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(iv),
                Aad::empty(),
                &mut in_out,
            )
            .map_err(|_| "encrypt_failed".to_owned())?;

        let mut frame = Vec::with_capacity(1 + 12 + in_out.len());
        frame.push(1);
        frame.extend_from_slice(&iv);
        frame.extend_from_slice(&in_out);
        Ok(frame)
    }
}

struct RelayDecryptor {
    incoming: LessSafeKey,
    received: u64,
}

impl RelayDecryptor {
    fn decrypt(&mut self, frame: &[u8]) -> Result<Vec<u8>, String> {
        if frame.len() < 29 || frame.len() > 65_565 || frame[0] != 1 {
            return Err("invalid_frame".to_owned());
        }
        let mut counter_bytes = [0u8; 8];
        counter_bytes.copy_from_slice(&frame[5..13]);
        let counter = u64::from_be_bytes(counter_bytes);
        if counter <= self.received {
            return Err("replay_frame".to_owned());
        }
        let mut iv = [0u8; 12];
        iv.copy_from_slice(&frame[1..13]);
        let mut ciphertext = frame[13..].to_vec();
        let plaintext = self
            .incoming
            .open_in_place(
                Nonce::assume_unique_for_key(iv),
                Aad::empty(),
                &mut ciphertext,
            )
            .map_err(|_| "decrypt_failed".to_owned())?;
        self.received = counter;
        Ok(plaintext.to_vec())
    }
}

struct RelayCrypto {
    hello: String,
    encryptor: RelayEncryptor,
    decryptor: RelayDecryptor,
}

impl RelayCrypto {
    fn new(jwk: &HashMap<String, String>) -> Result<Self, String> {
        if jwk.get("kty").map(String::as_str) != Some("EC")
            || jwk.get("crv").map(String::as_str) != Some("P-256")
        {
            return Err("invalid_relay_key".to_owned());
        }
        let x = URL_SAFE_NO_PAD
            .decode(jwk.get("x").ok_or("invalid_relay_key")?)
            .map_err(|_| "invalid_relay_key".to_owned())?;
        let y = URL_SAFE_NO_PAD
            .decode(jwk.get("y").ok_or("invalid_relay_key")?)
            .map_err(|_| "invalid_relay_key".to_owned())?;
        if x.len() != 32 || y.len() != 32 {
            return Err("invalid_relay_key".to_owned());
        }
        let mut peer_point = Vec::with_capacity(65);
        peer_point.push(0x04);
        peer_point.extend_from_slice(&x);
        peer_point.extend_from_slice(&y);

        let rng = SystemRandom::new();
        let ephemeral =
            EphemeralPrivateKey::generate(&ECDH_P256, &rng).map_err(|_| "keygen_failed")?;
        let pub_bytes = ephemeral
            .compute_public_key()
            .map_err(|_| "pubkey_failed")?;
        let pub_slice = pub_bytes.as_ref();
        if pub_slice.len() != 65 || pub_slice[0] != 0x04 {
            return Err("invalid_ephemeral_key".to_owned());
        }

        let mut nonce = [0u8; 16];
        let mut prefix = [0u8; 4];
        rng.fill(&mut nonce).map_err(|_| "rng_failed")?;
        rng.fill(&mut prefix).map_err(|_| "rng_failed")?;

        let peer_pub = UnparsedPublicKey::new(&ECDH_P256, &peer_point);
        let mut material = [0u8; 64];
        agree_ephemeral(ephemeral, &peer_pub, |shared| {
            let salt = Salt::new(HKDF_SHA256, &nonce);
            let prk = salt.extract(shared);
            let info = [b"yuri-relay-v1".as_slice()];
            let okm = prk
                .expand(&info, KeyLen64)
                .map_err(|_| "hkdf_expand_failed")?;
            okm.fill(&mut material).map_err(|_| "hkdf_fill_failed")?;
            Ok::<(), &str>(())
        })
        .map_err(|_| "ecdh_failed".to_owned())?
        .map_err(|e| e.to_owned())?;

        let outgoing = LessSafeKey::new(
            UnboundKey::new(&AES_256_GCM, &material[..32]).map_err(|_| "aes_key_failed")?,
        );
        let incoming = LessSafeKey::new(
            UnboundKey::new(&AES_256_GCM, &material[32..]).map_err(|_| "aes_key_failed")?,
        );

        let hello = json!({
            "t": "hello",
            "v": 1,
            "batch": false,
            "clientPubJwk": {
                "kty": "EC",
                "crv": "P-256",
                "x": URL_SAFE_NO_PAD.encode(&pub_slice[1..33]),
                "y": URL_SAFE_NO_PAD.encode(&pub_slice[33..65]),
            },
            "nonce": URL_SAFE_NO_PAD.encode(nonce),
        })
        .to_string();

        Ok(Self {
            hello,
            encryptor: RelayEncryptor {
                outgoing,
                prefix,
                sent: 0,
            },
            decryptor: RelayDecryptor {
                incoming,
                received: 0,
            },
        })
    }

    fn into_parts(self) -> (RelayEncryptor, RelayDecryptor) {
        (self.encryptor, self.decryptor)
    }
}

fn decompress_gzip_bounded(raw_body: Vec<u8>) -> Vec<u8> {
    let mut dec = GzDecoder::new(raw_body.as_slice()).take(MAX_RELAY_BODY_BYTES as u64);
    let mut out = Vec::new();
    if dec.read_to_end(&mut out).is_ok() {
        out
    } else {
        raw_body
    }
}

pub struct RelayHttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

#[derive(Debug)]
pub enum RelayWsMessage {
    Text(String),
    Binary(Vec<u8>),
    Closed(u16),
}

const MAX_RELAY_BODY_BYTES: usize = 32 * 1024 * 1024;

fn split_path_and_query(raw: &str) -> (&str, &str) {
    match raw.split_once('?') {
        Some((p, q)) => (p, q),
        None => (raw, ""),
    }
}

struct PendingHttpFinish {
    status: u16,
    headers: HashMap<String, String>,
    gzip: bool,
    body: Vec<u8>,
    done: oneshot::Sender<Result<RelayHttpResponse, String>>,
}

enum StreamEntry {
    Http {
        status: Option<u16>,
        headers: HashMap<String, String>,
        gzip: bool,
        body: Vec<u8>,
        on_head: Option<oneshot::Sender<u16>>,
        on_chunk: Option<mpsc::UnboundedSender<Vec<u8>>>,
        done: Option<oneshot::Sender<Result<RelayHttpResponse, String>>>,
    },
    Ws {
        open: Option<oneshot::Sender<Result<(), String>>>,
        tx: mpsc::UnboundedSender<RelayWsMessage>,
        fragments: HashMap<u8, Vec<u8>>,
    },
}

pub(crate) struct TunnelInner {
    outbound: mpsc::UnboundedSender<(u8, u32, Vec<u8>)>,
    streams: Arc<Mutex<HashMap<u32, StreamEntry>>>,
    next_id: Mutex<u32>,
    last_rx_ms: Arc<AtomicU64>,
    dead: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

async fn drain_streams(streams: &Arc<Mutex<HashMap<u32, StreamEntry>>>, reason: &str) {
    let mut map = streams.lock().await;
    for (_, entry) in map.drain() {
        match entry {
            StreamEntry::Http { done, .. } => {
                if let Some(tx) = done {
                    let _ = tx.send(Err(reason.to_owned()));
                }
            }
            StreamEntry::Ws { open, tx, .. } => {
                if let Some(o) = open {
                    let _ = o.send(Err(reason.to_owned()));
                }
                let _ = tx.send(RelayWsMessage::Closed(1006));
            }
        }
    }
}

impl Drop for TunnelInner {
    fn drop(&mut self) {
        self.task.abort();
    }
}

// Aborting the reader task must also retire the HTTP stream on the shared tunnel.
pub(crate) struct SseLease {
    inner: std::sync::Weak<TunnelInner>,
    id: u32,
}

impl Drop for SseLease {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.upgrade() {
            release_stream(&inner, self.id, |tunnel, id| {
                let _ = tunnel.outbound.send((5, id, Vec::new()));
            });
        }
    }
}

#[derive(Clone)]
pub struct RelayTunnel {
    config: RelayConfiguration,
    inner: Arc<Mutex<Option<Arc<TunnelInner>>>>,
    connect_gate: Arc<Mutex<()>>,
}

impl RelayTunnel {
    pub fn new(config: RelayConfiguration) -> Self {
        Self {
            config,
            inner: Arc::new(Mutex::new(None)),
            connect_gate: Arc::new(Mutex::new(())),
        }
    }

    /// Proactively establish the E2EE WebSocket tunnel in the background so the first request
    /// after activating a Relay host does not pay the cold TCP + TLS + ECDH handshake cost.
    pub fn warmup(&self, rt: &tokio::runtime::Handle) {
        let tunnel = self.clone();
        rt.spawn(async move {
            let _ = tunnel.ensure_connected().await;
        });
    }

    pub async fn close(&self) {
        let active = {
            let mut guard = self.inner.lock().await;
            guard.take()
        };
        if let Some(active) = active {
            active.dead.store(true, Ordering::Release);
            active.task.abort();
            drain_streams(&active.streams, "relay_disconnected").await;
        }
    }

    async fn invalidate_inner(&self, target: &Arc<TunnelInner>) {
        let removed = {
            let mut guard = self.inner.lock().await;
            if guard.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, target)) {
                guard.take()
            } else {
                None
            }
        };
        if let Some(active) = removed {
            active.dead.store(true, Ordering::Release);
            active.task.abort();
            drain_streams(&active.streams, "relay_disconnected").await;
        }
    }

    /// Force-close any stale half-open WebSocket tunnel (e.g. after system wake or network change)
    /// and proactively establish a fresh tunnel in the background.
    pub fn reset_and_warmup(&self, rt: &tokio::runtime::Handle) {
        let tunnel = self.clone();
        rt.spawn(async move {
            tunnel.close().await;
            let _ = tunnel.ensure_connected().await;
        });
    }

    async fn ensure_connected(&self) -> Result<Arc<TunnelInner>, String> {
        // Fast check without holding mutex across multi-second network handshakes.
        {
            let guard = self.inner.lock().await;
            if let Some(active) = guard.as_ref()
                && !active.task.is_finished()
                && !active.dead.load(Ordering::Acquire)
            {
                return Ok(active.clone());
            }
        }

        // Singleflight gate: concurrent requests during cold connect or reconnect share
        // one WebSocket + ECDH handshake instead of opening N competing sockets.
        let _connect_guard = self.connect_gate.lock().await;
        {
            let guard = self.inner.lock().await;
            if let Some(active) = guard.as_ref()
                && !active.task.is_finished()
                && !active.dead.load(Ordering::Acquire)
            {
                return Ok(active.clone());
            }
        }

        let mut url =
            Url::parse(&self.config.relay_url).map_err(|_| "invalid_relay_url".to_owned())?;
        url.query_pairs_mut()
            .append_pair("v", "1")
            .append_pair("role", "client")
            .append_pair("serverId", &self.config.server_id);

        let crypto = RelayCrypto::new(&self.config.host_enc_pub_jwk)?;
        let hello = crypto.hello.clone();

        // Disable Nagle's algorithm so back-to-back small tunnel frames (HttpRequest + StreamEnd
        // and concurrent GET bursts) never stall waiting for TCP Delayed ACKs.
        let (mut ws, _) = tokio::time::timeout(
            Duration::from_secs(15),
            connect_async_with_config(url.as_str(), None, true),
        )
        .await
        .map_err(|_| "relay_connect_timeout".to_owned())?
        .map_err(|e| format!("relay_connect_failed: {e}"))?;

        ws.send(Message::Text(hello.clone().into()))
            .await
            .map_err(|e| format!("relay_hello_failed: {e}"))?;

        // Retry hello every 1s until ready arrives (matching ios/RelayTunnel.swift).
        let ready_ok = tokio::time::timeout(Duration::from_secs(15), async {
            let mut hello_tick = tokio::time::interval_at(
                tokio::time::Instant::now() + Duration::from_secs(1),
                Duration::from_secs(1),
            );
            loop {
                tokio::select! {
                    _ = hello_tick.tick() => {
                        let _ = ws.send(Message::Text(hello.clone().into())).await;
                    }
                    msg = ws.next() => {
                        let Some(msg) = msg else { return Err("relay_closed".to_owned()); };
                        match msg {
                            Ok(Message::Text(text)) => {
                                if let Ok(v) = serde_json::from_str::<Value>(&text)
                                    && v.get("t").and_then(Value::as_str) == Some("ready")
                                    && v.get("v").and_then(Value::as_u64) == Some(1)
                                {
                                    return Ok(());
                                }
                            }
                            Ok(Message::Close(frame)) => {
                                if frame.as_ref().map(|f| u16::from(f.code)) == Some(4010) {
                                    return Err("relay_auth_failed".to_owned());
                                }
                                return Err("relay_closed".to_owned());
                            }
                            Ok(Message::Binary(_)) => return Err("relay_unexpected_binary".to_owned()),
                            Ok(_) => {}
                            Err(e) => return Err(format!("relay_handshake_error: {e}")),
                        }
                    }
                }
            }
        })
        .await
        .map_err(|_| "relay_handshake_timeout".to_owned())??;
        let _ = ready_ok;

        let (mut sink, mut stream) = ws.split();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(u8, u32, Vec<u8>)>();
        let streams: Arc<Mutex<HashMap<u32, StreamEntry>>> = Arc::new(Mutex::new(HashMap::new()));
        let streams_bg = streams.clone();
        let out_tx_pong = out_tx.clone();
        let (mut encryptor, mut decryptor) = crypto.into_parts();
        let last_rx_ms = Arc::new(AtomicU64::new(now_epoch_ms()));
        let last_rx_bg = Arc::clone(&last_rx_ms);
        let dead = Arc::new(AtomicBool::new(false));
        let dead_bg = Arc::clone(&dead);

        let task = tokio::spawn(async move {
            let (writer_done_tx, mut writer_done_rx) = oneshot::channel::<()>();
            let writer = tokio::spawn(async move {
                let mut ping_interval = tokio::time::interval_at(
                    tokio::time::Instant::now() + RELAY_PING_INTERVAL,
                    RELAY_PING_INTERVAL,
                );
                loop {
                    tokio::select! {
                        item = out_rx.recv() => {
                            let Some(first) = item else { break; };
                            let mut batch = Vec::with_capacity(8);
                            batch.push(first);
                            // Drain queued outbound frames (e.g. HttpRequest + StreamEnd or concurrent GETs)
                            // and flush once per burst instead of one TLS/TCP write per frame.
                            while batch.len() < 64 {
                                match out_rx.try_recv() {
                                    Ok(next) => batch.push(next),
                                    Err(_) => break,
                                }
                            }
                            let mut write_failed = false;
                            for (frame_type, stream_id, payload) in batch {
                                let mut raw = Vec::with_capacity(5 + payload.len());
                                raw.push(frame_type);
                                raw.extend_from_slice(&stream_id.to_be_bytes());
                                raw.extend_from_slice(&payload);
                                match encryptor.encrypt(&raw) {
                                    Ok(bytes) => {
                                        if sink.feed(Message::Binary(bytes.into())).await.is_err() {
                                            write_failed = true;
                                            break;
                                        }
                                    }
                                    Err(_) => {
                                        write_failed = true;
                                        break;
                                    }
                                }
                            }
                            if write_failed || sink.flush().await.is_err() {
                                break;
                            }
                        }
                        _ = ping_interval.tick() => {
                            let raw = [11u8, 0, 0, 0, 0];
                            if let Ok(bytes) = encryptor.encrypt(&raw) {
                                if sink.send(Message::Binary(bytes.into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                }
                let _ = writer_done_tx.send(());
            });

            loop {
                let msg = tokio::select! {
                    _ = &mut writer_done_rx => break,
                    res = tokio::time::timeout(RELAY_READ_IDLE_TIMEOUT, stream.next()) => {
                        match res {
                            Ok(Some(msg)) => msg,
                            Ok(None) | Err(_) => break,
                        }
                    }
                };
                match msg {
                    Ok(Message::Binary(bytes)) => {
                        last_rx_bg.store(now_epoch_ms(), Ordering::Relaxed);
                        let Ok(frame) = decryptor.decrypt(&bytes) else { break };
                        if frame.len() < 5 {
                            break;
                        }
                        let frame_type = frame[0] & 0x7f;
                        let more = (frame[0] & 0x80) != 0;
                        let id = u32::from_be_bytes([frame[1], frame[2], frame[3], frame[4]]);
                        let payload = &frame[5..];

                        if frame_type == 11 {
                            let _ = out_tx_pong.send((12, id, Vec::new()));
                            continue;
                        }
                        if frame_type == 12 {
                            continue;
                        }

                        let mut map = streams_bg.lock().await;
                        let mut remove_id = false;
                        let mut pending_http_finish: Option<PendingHttpFinish> = None;
                        if let Some(entry) = map.get_mut(&id) {
                            match entry {
                                StreamEntry::Http {
                                    status,
                                    headers,
                                    gzip,
                                    body,
                                    on_head,
                                    on_chunk,
                                    done,
                                } => match frame_type {
                                    3 => {
                                        if let Ok(head) = serde_json::from_slice::<Value>(payload) {
                                            *status = head
                                                .get("status")
                                                .and_then(Value::as_u64)
                                                .map(|n| n as u16);
                                            if let Some(h) =
                                                head.get("headers").and_then(Value::as_object)
                                            {
                                                for (k, v) in h {
                                                    if let Some(s) = v.as_str() {
                                                        headers
                                                            .insert(k.to_ascii_lowercase(), s.to_owned());
                                                    }
                                                }
                                            }
                                            *gzip = head.get("encoding").and_then(Value::as_str)
                                                == Some("gzip");
                                            if let Some(tx) = on_head.take() {
                                                let _ = tx.send(status.unwrap_or(502));
                                            }
                                        }
                                    }
                                    2 => {
                                        if let Some(ch) = on_chunk {
                                            let _ = ch.send(payload.to_vec());
                                        } else if body.len() + payload.len() <= MAX_RELAY_BODY_BYTES {
                                            body.extend_from_slice(payload);
                                        } else {
                                            if let Some(tx) = done.take() {
                                                let _ = tx.send(Err("relay_body_too_large".to_owned()));
                                            }
                                            remove_id = true;
                                        }
                                    }
                                    4 => {
                                        if let Some(tx) = done.take() {
                                            pending_http_finish = Some(PendingHttpFinish {
                                                status: status.unwrap_or(502),
                                                headers: std::mem::take(headers),
                                                gzip: *gzip,
                                                body: std::mem::take(body),
                                                done: tx,
                                            });
                                        }
                                        remove_id = true;
                                    }
                                    5 => {
                                        if let Some(tx) = done.take() {
                                            let _ = tx.send(Err("relay_host_aborted".to_owned()));
                                        }
                                        remove_id = true;
                                    }
                                    _ => {}
                                },
                                StreamEntry::Ws {
                                    open,
                                    tx,
                                    fragments,
                                } => match frame_type {
                                    7 => {
                                        if let Some(o) = open.take() {
                                            let _ = o.send(Ok(()));
                                        }
                                    }
                                    8 | 9 => {
                                        let mut buf =
                                            fragments.remove(&frame_type).unwrap_or_default();
                                        if buf.len() + payload.len() <= MAX_RELAY_BODY_BYTES {
                                            buf.extend_from_slice(payload);
                                            if more {
                                                fragments.insert(frame_type, buf);
                                            } else if frame_type == 8 {
                                                if let Ok(text) = String::from_utf8(buf) {
                                                    let _ = tx.send(RelayWsMessage::Text(text));
                                                }
                                            } else {
                                                let _ = tx.send(RelayWsMessage::Binary(buf));
                                            }
                                        } else {
                                            let _ = tx.send(RelayWsMessage::Closed(1009));
                                            remove_id = true;
                                        }
                                    }
                                    10 => {
                                        let code = serde_json::from_slice::<Value>(payload)
                                            .ok()
                                            .and_then(|v| v.get("code").and_then(Value::as_u64))
                                            .unwrap_or(1000)
                                            as u16;
                                        let _ = tx.send(RelayWsMessage::Closed(code));
                                        remove_id = true;
                                    }
                                    5 => {
                                        if let Some(o) = open.take() {
                                            let _ = o.send(Err("relay_ws_rejected".to_owned()));
                                        }
                                        let _ = tx.send(RelayWsMessage::Closed(1006));
                                        remove_id = true;
                                    }
                                    _ => {}
                                },
                            }
                        }
                        if remove_id {
                            map.remove(&id);
                        }
                        drop(map);

                        // Decompress gzip outside streams lock with bounded decompressed size cap.
                        // Offload larger responses to blocking pool so decompression never stalls
                        // the WebSocket reader loop for SSE or concurrent HTTP streams.
                        if let Some(PendingHttpFinish {
                            status: resp_status,
                            headers: resp_headers,
                            gzip: is_gzip,
                            body: raw_body,
                            done: tx,
                        }) = pending_http_finish
                        {
                            if is_gzip && raw_body.len() >= 16 * 1024 {
                                tokio::task::spawn_blocking(move || {
                                    let final_body = decompress_gzip_bounded(raw_body);
                                    let _ = tx.send(Ok(RelayHttpResponse {
                                        status: resp_status,
                                        headers: resp_headers,
                                        body: final_body,
                                    }));
                                });
                            } else {
                                let final_body = if is_gzip && !raw_body.is_empty() {
                                    decompress_gzip_bounded(raw_body)
                                } else {
                                    raw_body
                                };
                                let _ = tx.send(Ok(RelayHttpResponse {
                                    status: resp_status,
                                    headers: resp_headers,
                                    body: final_body,
                                }));
                            }
                        }
                    }
                    Ok(Message::Text(_)) | Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => {
                        last_rx_bg.store(now_epoch_ms(), Ordering::Relaxed);
                    }
                    _ => break,
                }
            }

            dead_bg.store(true, Ordering::Release);
            writer.abort();
            drain_streams(&streams_bg, "relay_disconnected").await;
        });

        let inner = Arc::new(TunnelInner {
            outbound: out_tx,
            streams,
            next_id: Mutex::new(1),
            last_rx_ms,
            dead,
            task,
        });
        let mut guard = self.inner.lock().await;
        if let Some(existing) = guard.as_ref()
            && !existing.task.is_finished()
            && !existing.dead.load(Ordering::Acquire)
        {
            inner.task.abort();
            return Ok(existing.clone());
        }
        *guard = Some(inner.clone());
        Ok(inner)
    }

    pub async fn request(
        &self,
        path: &str,
        method: &str,
        headers: HashMap<String, String>,
        body: Option<Vec<u8>>,
        timeout_secs: u64,
    ) -> Result<RelayHttpResponse, String> {
        let (pathname, query_str) = split_path_and_query(path);
        let mut head_obj = serde_json::Map::new();
        head_obj.insert("method".into(), json!(method));
        head_obj.insert("path".into(), json!(pathname));
        head_obj.insert("query".into(), json!(query_str));
        head_obj.insert("headers".into(), json!(headers));
        if method.eq_ignore_ascii_case("GET") {
            head_obj.insert("acceptEncoding".into(), json!("gzip"));
        }
        let head = Value::Object(head_obj).to_string().into_bytes();

        // Retry connect once if the cached tunnel died before the first frame entered its queue.
        let (inner, id, rx) = {
            let mut attempt = 0u8;
            loop {
                let inner = self.ensure_connected().await?;
                let id = {
                    let mut n = inner.next_id.lock().await;
                    let cur = *n;
                    *n = cur.wrapping_add(2);
                    cur
                };
                let (tx, rx) = oneshot::channel();
                inner.streams.lock().await.insert(
                    id,
                    StreamEntry::Http {
                        status: None,
                        headers: HashMap::new(),
                        gzip: false,
                        body: Vec::new(),
                        on_head: None,
                        on_chunk: None,
                        done: Some(tx),
                    },
                );
                if inner.outbound.send((1, id, head.clone())).is_err() {
                    inner.streams.lock().await.remove(&id);
                    self.invalidate_inner(&inner).await;
                    if attempt == 0 {
                        attempt += 1;
                        continue;
                    }
                    return Err("relay_closed".to_owned());
                }
                break (inner, id, rx);
            }
        };

        if let Some(data) = body {
            for chunk in data.chunks(MAX_PAYLOAD) {
                if inner.outbound.send((2, id, chunk.to_vec())).is_err() {
                    inner.streams.lock().await.remove(&id);
                    self.invalidate_inner(&inner).await;
                    return Err("relay_closed".to_owned());
                }
            }
        }
        if inner.outbound.send((4, id, Vec::new())).is_err() {
            inner.streams.lock().await.remove(&id);
            self.invalidate_inner(&inner).await;
            return Err("relay_closed".to_owned());
        }

        let result = if timeout_secs == 0 {
            Some(rx.await)
        } else {
            tokio::time::timeout(Duration::from_secs(timeout_secs), rx).await.ok()
        };
        match result {
            Some(Ok(res)) => res,
            Some(Err(_)) => {
                inner.streams.lock().await.remove(&id);
                Err("relay_cancelled".to_owned())
            }
            None => {
                inner.streams.lock().await.remove(&id);
                let _ = inner.outbound.send((5, id, Vec::new()));
                if now_epoch_ms().saturating_sub(inner.last_rx_ms.load(Ordering::Relaxed))
                    >= RELAY_STALE_TIMEOUT_RESET_MS
                {
                    self.invalidate_inner(&inner).await;
                }
                Err("relay_timeout".to_owned())
            }
        }
    }

    pub(crate) async fn open_sse(
        &self,
        path: &str,
        headers: HashMap<String, String>,
    ) -> Result<(oneshot::Receiver<u16>, mpsc::UnboundedReceiver<Vec<u8>>, oneshot::Receiver<Result<RelayHttpResponse, String>>, SseLease), String> {
        let inner = self.ensure_connected().await?;
        let id = {
            let mut n = inner.next_id.lock().await;
            let cur = *n;
            *n = cur.wrapping_add(2);
            cur
        };
        let (head_tx, head_rx) = oneshot::channel();
        let (chunk_tx, chunk_rx) = mpsc::unbounded_channel();
        let lease = SseLease { inner: Arc::downgrade(&inner), id };
        let (done_tx, done_rx) = oneshot::channel();
        inner.streams.lock().await.insert(
            id,
            StreamEntry::Http {
                status: None,
                headers: HashMap::new(),
                gzip: false,
                body: Vec::new(),
                on_head: Some(head_tx),
                on_chunk: Some(chunk_tx),
                done: Some(done_tx),
            },
        );
        let (pathname, query_str) = split_path_and_query(path);
        let head = json!({
            "method": "GET",
            "path": pathname,
            "query": query_str,
            "headers": headers,
        })
        .to_string()
        .into_bytes();
        inner
            .outbound
            .send((1, id, head))
            .map_err(|_| "relay_closed".to_owned())?;
        inner
            .outbound
            .send((4, id, Vec::new()))
            .map_err(|_| "relay_closed".to_owned())?;
        Ok((head_rx, chunk_rx, done_rx, lease))
    }

    pub(crate) async fn open_ws(
        &self,
        path: &str,
        query: &str,
    ) -> Result<(u32, Arc<TunnelInner>, mpsc::UnboundedReceiver<RelayWsMessage>), String> {
        self.open_ws_with_headers(path, query, HashMap::new()).await
    }

    pub(crate) async fn open_ws_with_headers(
        &self,
        path: &str,
        query: &str,
        headers: HashMap<String, String>,
    ) -> Result<(u32, Arc<TunnelInner>, mpsc::UnboundedReceiver<RelayWsMessage>), String> {
        let inner = self.ensure_connected().await?;
        let id = {
            let mut n = inner.next_id.lock().await;
            let cur = *n;
            *n = cur.wrapping_add(2);
            cur
        };
        let (open_tx, open_rx) = oneshot::channel();
        let (msg_tx, msg_rx) = mpsc::unbounded_channel();
        inner.streams.lock().await.insert(
            id,
            StreamEntry::Ws {
                open: Some(open_tx),
                tx: msg_tx,
                fragments: HashMap::new(),
            },
        );
        let mut head_obj = serde_json::Map::new();
        head_obj.insert("path".into(), json!(path));
        head_obj.insert("query".into(), json!(query));
        if !headers.is_empty() {
            head_obj.insert("headers".into(), json!(headers));
        }
        let head = Value::Object(head_obj).to_string().into_bytes();
        inner
            .outbound
            .send((6, id, head))
            .map_err(|_| "relay_closed".to_owned())?;
        match tokio::time::timeout(Duration::from_secs(15), open_rx).await {
            Ok(Ok(Ok(()))) => Ok((id, inner, msg_rx)),
            Ok(Ok(Err(e))) => {
                inner.streams.lock().await.remove(&id);
                Err(e)
            }
            Ok(Err(_)) => {
                inner.streams.lock().await.remove(&id);
                Err("relay_ws_cancelled".to_owned())
            }
            Err(_) => {
                inner.streams.lock().await.remove(&id);
                let _ = inner.outbound.send((5, id, Vec::new()));
                Err("relay_ws_timeout".to_owned())
            }
        }
    }
}

pub(crate) fn send_relay_ws_binary(inner: &TunnelInner, id: u32, bytes: &[u8]) -> Result<(), String> {
    let chunks: Vec<&[u8]> = if bytes.is_empty() {
        vec![&[]]
    } else {
        bytes.chunks(MAX_PAYLOAD).collect()
    };
    for (idx, chunk) in chunks.iter().enumerate() {
        let more = idx + 1 < chunks.len();
        let flag = if more { 9 | 0x80 } else { 9 };
        inner
            .outbound
            .send((flag, id, chunk.to_vec()))
            .map_err(|_| "relay_closed".to_owned())?;
    }
    Ok(())
}

pub(crate) fn send_relay_ws_text(inner: &TunnelInner, id: u32, text: &str) -> Result<(), String> {
    let bytes = text.as_bytes();
    let chunks: Vec<&[u8]> = if bytes.is_empty() {
        vec![&[]]
    } else {
        bytes.chunks(MAX_PAYLOAD).collect()
    };
    for (idx, chunk) in chunks.iter().enumerate() {
        let more = idx + 1 < chunks.len();
        let flag = if more { 8 | 0x80 } else { 8 };
        inner
            .outbound
            .send((flag, id, chunk.to_vec()))
            .map_err(|_| "relay_closed".to_owned())?;
    }
    Ok(())
}

pub(crate) fn close_relay_ws(inner: &TunnelInner, id: u32) {
    let payload = json!({ "code": 1000, "reason": "" }).to_string().into_bytes();
    let _ = inner.outbound.send((10, id, payload));
}

pub(crate) fn release_relay_ws(inner: &Arc<TunnelInner>, id: u32) {
    release_stream(inner, id, close_relay_ws);
}

fn release_stream(inner: &Arc<TunnelInner>, id: u32, close: fn(&TunnelInner, u32)) {
    if let Ok(mut streams) = inner.streams.try_lock() {
        if streams.remove(&id).is_some() {
            close(inner, id);
        }
    } else {
        let inner = inner.clone();
        tokio::spawn(async move {
            if inner.streams.lock().await.remove(&id).is_some() {
                close(&inner, id);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::{WebSocketStream, accept_async};

    fn mock_host_key() -> (EphemeralPrivateKey, HashMap<String, String>) {
        let host_key = EphemeralPrivateKey::generate(&ECDH_P256, &SystemRandom::new()).unwrap();
        let host_public = host_key.compute_public_key().unwrap();
        let public_bytes = host_public.as_ref();
        assert_eq!(public_bytes.len(), 65);
        assert_eq!(public_bytes[0], 0x04);
        let jwk = HashMap::from([
            ("kty".to_owned(), "EC".to_owned()),
            ("crv".to_owned(), "P-256".to_owned()),
            ("x".to_owned(), URL_SAFE_NO_PAD.encode(&public_bytes[1..33])),
            ("y".to_owned(), URL_SAFE_NO_PAD.encode(&public_bytes[33..65])),
        ]);
        (host_key, jwk)
    }

    async fn accept_mock_relay(
        stream: TcpStream,
        host_key: EphemeralPrivateKey,
    ) -> (WebSocketStream<TcpStream>, RelayDecryptor, RelayEncryptor) {
        let mut ws = accept_async(stream).await.unwrap();
        let Message::Text(hello) = ws.next().await.unwrap().unwrap() else {
            panic!("expected Relay hello");
        };
        let hello: Value = serde_json::from_str(&hello).unwrap();
        let jwk = &hello["clientPubJwk"];
        let mut point = vec![0x04];
        point.extend(URL_SAFE_NO_PAD.decode(jwk["x"].as_str().unwrap()).unwrap());
        point.extend(URL_SAFE_NO_PAD.decode(jwk["y"].as_str().unwrap()).unwrap());
        let nonce = URL_SAFE_NO_PAD.decode(hello["nonce"].as_str().unwrap()).unwrap();
        let client_pub = UnparsedPublicKey::new(&ECDH_P256, point);
        let mut material = [0u8; 64];
        agree_ephemeral(host_key, &client_pub, |shared| {
            let salt = Salt::new(HKDF_SHA256, &nonce);
            let prk = salt.extract(shared);
            let info = [b"yuri-relay-v1".as_slice()];
            let okm = prk.expand(&info, KeyLen64).unwrap();
            okm.fill(&mut material).unwrap();
        }).unwrap();

        // Server decrypts with material[..32] (client outgoing) and encrypts with material[32..] (client incoming).
        let decryptor = RelayDecryptor {
            incoming: LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &material[..32]).unwrap()),
            received: 0,
        };
        let encryptor = RelayEncryptor {
            outgoing: LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &material[32..]).unwrap()),
            prefix: [0x11, 0x22, 0x33, 0x44],
            sent: 0,
        };
        ws.send(Message::Text(json!({ "t": "ready", "v": 1, "batch": false }).to_string().into()))
            .await
            .unwrap();
        (ws, decryptor, encryptor)
    }

    async fn send_mock_frame(
        ws: &mut WebSocketStream<TcpStream>,
        encryptor: &mut RelayEncryptor,
        frame_type: u8,
        stream_id: u32,
        payload: &[u8],
    ) {
        let mut frame = Vec::with_capacity(5 + payload.len());
        frame.push(frame_type);
        frame.extend_from_slice(&stream_id.to_be_bytes());
        frame.extend_from_slice(payload);
        ws.send(Message::Binary(encryptor.encrypt(&frame).unwrap().into()))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn send_relay_ws_binary_uses_high_bit_for_more_fragments_without_extra_prefix_byte() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let inner = TunnelInner {
            outbound: tx,
            streams: Arc::new(Mutex::new(HashMap::new())),
            next_id: Mutex::new(1),
            last_rx_ms: Arc::new(AtomicU64::new(now_epoch_ms())),
            dead: Arc::new(AtomicBool::new(false)),
            task: tokio::spawn(async {}),
        };

        send_relay_ws_binary(&inner, 7, b"\x00\x00\x00\x01hello").unwrap();
        let (flag, stream_id, payload) = rx.recv().await.unwrap();
        assert_eq!(flag, 9);
        assert_eq!(stream_id, 7);
        assert_eq!(payload, b"\x00\x00\x00\x01hello");

        let large = vec![0xab; MAX_PAYLOAD + 17];
        send_relay_ws_binary(&inner, 9, &large).unwrap();
        let (flag1, id1, part1) = rx.recv().await.unwrap();
        let (flag2, id2, part2) = rx.recv().await.unwrap();
        assert_eq!(flag1, 9 | 0x80);
        assert_eq!(id1, 9);
        assert_eq!(part1.len(), MAX_PAYLOAD);
        assert_eq!(flag2, 9);
        assert_eq!(id2, 9);
        assert_eq!(part2.len(), 17);
    }

    #[tokio::test]
    async fn releasing_sse_aborts_only_its_stream_on_the_shared_tunnel() {
        let (key, host_enc_pub_jwk) = mock_host_key();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let tunnel = RelayTunnel::new(RelayConfiguration {
            relay_url: format!("ws://{}", listener.local_addr().unwrap()),
            server_id: "fixture".into(), host_enc_pub_jwk,
        });
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let (mut ws, mut rx, mut tx) = accept_mock_relay(socket, key).await;
            let mut ids = Vec::new();
            while let Some(Ok(Message::Binary(bytes))) = ws.next().await {
                let frame = rx.decrypt(&bytes).unwrap();
                let id = u32::from_be_bytes(frame[1..5].try_into().unwrap());
                match frame[0] {
                    1 => ids.push(id),
                    4 => send_mock_frame(&mut ws, &mut tx, 3, id, br#"{"status":200}"#).await,
                    5 => {
                        assert_eq!(id, ids[0]);
                        send_mock_frame(&mut ws, &mut tx, 2, ids[1], b"data: ok\n\n").await;
                        return;
                    }
                    _ => panic!("unexpected frame"),
                }
            }
            panic!("missing stream abort");
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            let (head, _, _, first) = tunnel.open_sse("/api/event?directory=a", HashMap::new()).await.unwrap();
            assert_eq!(head.await.unwrap(), 200);
            let (head, mut chunks, _, _second) = tunnel.open_sse("/api/event?directory=b", HashMap::new()).await.unwrap();
            assert_eq!(head.await.unwrap(), 200);
            drop(first);
            assert_eq!(chunks.recv().await.unwrap(), b"data: ok\n\n");
            server.await.unwrap();
        }).await.unwrap();
        tunnel.close().await;
    }

    #[tokio::test]
    async fn relay_task_preserves_prompt_and_uses_only_saved_authorization() {
        use base64::engine::general_purpose::STANDARD;
        let (key, host_enc_pub_jwk) = mock_host_key();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = RelayConfiguration {
            relay_url: format!("ws://{}", listener.local_addr().unwrap()),
            server_id: "fixture".into(),
            host_enc_pub_jwk,
        };
        let conn = crate::store::SavedConnection {
            id: "fixture".into(), label: "Box".into(), url: String::new(),
            token: "fixture-only".into(), last_used_at: 0.0, relay: Some(config.clone()),
            ssh_host_id: None, editor_version: None, authorization_id: None, transport_id: None,
        };
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (mut ws, mut rx, mut tx) = accept_mock_relay(stream, key).await;
            let mut body = Vec::new();
            while let Some(Ok(Message::Binary(bytes))) = ws.next().await {
                let frame = rx.decrypt(&bytes).unwrap();
                let id = u32::from_be_bytes(frame[1..5].try_into().unwrap());
                match frame[0] {
                    1 => {
                        let head: Value = serde_json::from_slice(&frame[5..]).unwrap();
                        assert_eq!(head["path"], "/api/session/s/prompt");
                        assert_eq!(head["query"], "directory=%2Fwork");
                        assert_eq!(head["method"], "POST");
                        assert_eq!(head["headers"]["authorization"], "Bearer fixture-only");
                    }
                    2 => body.extend_from_slice(&frame[5..]),
                    4 => {
                        assert_eq!(body, br#"{"text":"hello"}"#);
                        send_mock_frame(&mut ws, &mut tx, 3, id, br#"{"status":201}"#).await;
                        send_mock_frame(&mut ws, &mut tx, 2, id, b"{} ").await;
                        send_mock_frame(&mut ws, &mut tx, 4, id, &[]).await;
                        return;
                    }
                    _ => panic!("unexpected frame"),
                }
            }
            panic!("request missing");
        });
        let input = json!({"verb":"POST", "path":"/api/session/s/prompt?directory=%2Fwork",
            "contentType":"application/json", "body":STANDARD.encode(br#"{"text":"hello"}"#),
            "authorization":"ignored"});
        let tunnel = RelayTunnel::new(config);
        let request = crate::bridge::relay_host_request(&conn, tunnel.clone(), &input);
        let reply = tokio::time::timeout(Duration::from_secs(5), request).await.unwrap().unwrap();
        assert_eq!(reply["status"], 201);
        assert_eq!(reply["body"], STANDARD.encode(b"{} "));
        server.await.unwrap();
        tunnel.close().await;
    }

    #[tokio::test]
    async fn close_drains_inflight_request_and_subsequent_request_dials_fresh_socket() {
        let (key, host_enc_pub_jwk) = mock_host_key();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let tunnel = RelayTunnel::new(RelayConfiguration {
            relay_url: format!("ws://{}", listener.local_addr().unwrap()),
            server_id: "fixture".into(),
            host_enc_pub_jwk,
        });
        let (stalled_tx, stalled_rx) = oneshot::channel::<()>();
        let (second_dial_tx, second_dial_rx) = oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            // Connection 1: accept request and intentionally never reply (half-open stall).
            let (socket1, _) = listener.accept().await.unwrap();
            let (mut ws1, mut rx1, _tx1) = accept_mock_relay(socket1, key).await;
            while let Some(Ok(Message::Binary(bytes))) = ws1.next().await {
                let frame = rx1.decrypt(&bytes).unwrap();
                if frame[0] == 4 {
                    let _ = stalled_tx.send(());
                    break;
                }
            }
            // Wait for the client to dial a fresh WebSocket after tunnel.close().
            let (socket2, _) = listener.accept().await.unwrap();
            let mut ws2 = accept_async(socket2).await.unwrap();
            if let Some(Ok(Message::Text(hello))) = ws2.next().await {
                let v: Value = serde_json::from_str(&hello).unwrap();
                assert_eq!(v["t"], "hello");
                let _ = second_dial_tx.send(());
            }
            let _ = ws2.close(None).await;
            drop(ws1);
        });

        let req_tunnel = tunnel.clone();
        let inflight = tokio::spawn(async move {
            req_tunnel
                .request("/api/session/s/prompt", "POST", HashMap::new(), Some(b"{}".to_vec()), 30)
                .await
        });

        tokio::time::timeout(Duration::from_secs(5), stalled_rx)
            .await
            .unwrap()
            .unwrap();

        // System resume closes the stalled tunnel -> in-flight request fails immediately with relay_disconnected.
        tunnel.close().await;
        let res = tokio::time::timeout(Duration::from_secs(3), inflight)
            .await
            .unwrap()
            .unwrap();
        let err = match res {
            Err(e) => e,
            Ok(_) => panic!("expected relay_disconnected error"),
        };
        assert_eq!(err, "relay_disconnected");

        // Next request must dial a brand new WebSocket connection instead of reusing the closed tunnel.
        let _ = tunnel
            .request("/health", "GET", HashMap::new(), None, 3)
            .await;
        tokio::time::timeout(Duration::from_secs(3), second_dial_rx)
            .await
            .unwrap()
            .unwrap();
        server.await.unwrap();
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn relay_dictation_authenticates_before_opening_audio_socket() {
        let (key, host_enc_pub_jwk) = mock_host_key();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = RelayConfiguration {
            relay_url: format!("ws://{}", listener.local_addr().unwrap()),
            server_id: "fixture".into(), host_enc_pub_jwk,
        };
        let conn = crate::store::SavedConnection {
            id: "fixture".into(), label: "Box".into(), url: String::new(),
            token: "fixture-only".into(), last_used_at: 0.0, relay: Some(config.clone()),
            ssh_host_id: None, editor_version: None, authorization_id: None, transport_id: None,
        };
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (mut ws, mut rx, mut tx) = accept_mock_relay(stream, key).await;
            while let Some(Ok(Message::Binary(bytes))) = ws.next().await {
                let frame = rx.decrypt(&bytes).unwrap();
                let id = u32::from_be_bytes(frame[1..5].try_into().unwrap());
                match frame[0] {
                    1 => {
                        let request: Value = serde_json::from_slice(&frame[5..]).unwrap();
                        assert_eq!(request["path"], "/auth/url-token");
                        assert_eq!(request["headers"]["authorization"], "Bearer fixture-only");
                        send_mock_frame(&mut ws, &mut tx, 3, id, br#"{"status":200}"#).await;
                        send_mock_frame(&mut ws, &mut tx, 2, id, br#"{"token":"fixture-asr"}"#).await;
                        send_mock_frame(&mut ws, &mut tx, 4, id, &[]).await;
                    }
                    6 => {
                        let request: Value = serde_json::from_slice(&frame[5..]).unwrap();
                        assert_eq!(request["path"], "/api/dictation/ws");
                        assert_eq!(request["query"], "yuri_url_token=fixture-asr");
                        send_mock_frame(&mut ws, &mut tx, 7, id, b"{}").await;
                        return;
                    }
                    _ => {}
                }
            }
            panic!("missing dictation socket");
        });
        let tunnel = RelayTunnel::new(config);
        tokio::time::timeout(Duration::from_secs(5), crate::voice::test_relay_dictation(&conn, tunnel.clone())).await.unwrap();
        server.await.unwrap();
        tunnel.close().await;
    }

    #[tokio::test]
    async fn terminal_rebinds_same_pty_with_a_fresh_token_and_output_cursor() {
        let (host_key, host_enc_pub_jwk) = mock_host_key();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = RelayConfiguration {
            relay_url: format!("ws://{}", listener.local_addr().unwrap()),
            server_id: "test".to_owned(),
            host_enc_pub_jwk,
        };
        let conn = crate::store::SavedConnection {
            id: "test".to_owned(),
            label: "test".to_owned(),
            url: String::new(),
            token: "test-pairing".to_owned(),
            last_used_at: 0.0,
            relay: Some(config.clone()),
            ssh_host_id: None,
            editor_version: None,
            authorization_id: None,
            transport_id: None,
        };
        let (rebound, wait_rebound) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (mut ws, mut decryptor, mut encryptor) = accept_mock_relay(stream, host_key).await;
            let mut issued = 0;
            let mut opened = 0;
            let mut rebound = Some(rebound);
            while let Some(Ok(Message::Binary(bytes))) = ws.next().await {
                let frame = decryptor.decrypt(&bytes).unwrap();
                let id = u32::from_be_bytes(frame[1..5].try_into().unwrap());
                let payload = &frame[5..];
                match frame[0] {
                    1 => {
                        let request: Value = serde_json::from_slice(payload).unwrap();
                        assert_eq!(request["path"], "/auth/url-token");
                        issued += 1;
                        let token = json!({ "token": format!("fixture-{issued}") }).to_string();
                        send_mock_frame(&mut ws, &mut encryptor, 3, id, br#"{"status":200}"#).await;
                        send_mock_frame(&mut ws, &mut encryptor, 2, id, token.as_bytes()).await;
                        send_mock_frame(&mut ws, &mut encryptor, 4, id, &[]).await;
                    }
                    6 => {
                        let request: Value = serde_json::from_slice(payload).unwrap();
                        opened += 1;
                        assert_eq!(request["path"], "/api/terminal/ws");
                        assert_eq!(issued, opened);
                        assert_eq!(request["query"], format!("yuri_url_token=fixture-{opened}"));
                        send_mock_frame(&mut ws, &mut encryptor, 7, id, b"{}").await;
                    }
                    9 => {
                        assert_eq!(payload[0], 1);
                        let bind: Value = serde_json::from_slice(&payload[1..]).unwrap();
                        assert_eq!(bind, json!({ "t": "b", "s": "pty", "r": if opened == 1 { 0 } else { 7 }, "v": 2 }));
                        send_mock_frame(&mut ws, &mut encryptor, 9, id, b"\x01{\"t\":\"bok\"}").await;
                        if opened == 1 {
                            send_mock_frame(&mut ws, &mut encryptor, 9, id, b"\x01{\"t\":\"d\",\"s\":\"pty\",\"i\":7,\"d\":\"prompt\"}").await;
                            send_mock_frame(&mut ws, &mut encryptor, 10, id, br#"{"code":1012}"#).await;
                        } else {
                            rebound.take().unwrap().send(()).unwrap();
                        }
                    }
                    8 => {
                        assert_eq!(opened, 2);
                        assert_eq!(payload, b"exit\r");
                        send_mock_frame(&mut ws, &mut encryptor, 9, id, b"\x01{\"t\":\"x\",\"exitCode\":0}").await;
                    }
                    10 if opened == 2 => return,
                    _ => {}
                }
            }
            panic!("terminal disconnected before closing the resumed socket");
        });

        let tunnel = RelayTunnel::new(config);
        let mut session = crate::stream::open_terminal_socket(
            nsh_engine::HostChannel::new(), conn, Some(tunnel.clone()), "pty".to_owned(), Value::Null, None,
        ).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), wait_rebound).await.unwrap().unwrap();
        session.tx.send("exit\r".to_owned()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), &mut session.task).await.unwrap().unwrap();
        tokio::time::timeout(Duration::from_secs(2), server).await.unwrap().unwrap();
        tunnel.close().await;
    }

    #[tokio::test]
    async fn ensure_connected_singleflights_concurrent_requests_and_decompresses_large_gzip_responses() {
        use flate2::Compression;
        use flate2::write::GzEncoder;
        use std::io::Write;
        use std::sync::atomic::{AtomicUsize, Ordering};

        // Generate a P-256 host keypair for the mock Relay host.
        let (host_priv, host_jwk) = mock_host_key();

        // Build a pseudo-random payload whose gzip output exceeds 16 KiB to exercise spawn_blocking decompression.
        let mut large_body = Vec::with_capacity(40_000);
        let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
        for _ in 0..40_000 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            large_body.push(b'a' + ((seed >> 32) as u8 % 26));
        }
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(&large_body).unwrap();
        let large_gzip = gz.finish().unwrap();
        assert!(large_gzip.len() >= 16 * 1024);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accept_count = Arc::new(AtomicUsize::new(0));
        let hello_count = Arc::new(AtomicUsize::new(0));
        let accept_counter = accept_count.clone();
        let hello_counter = hello_count.clone();
        let server_large_gzip = large_gzip.clone();

        let server = tokio::spawn(async move {
            let mut host_priv = Some(host_priv);
            while let Ok((stream, _)) = listener.accept().await {
                let n = accept_counter.fetch_add(1, Ordering::SeqCst);
                if n > 0 {
                    // Singleflight failed if a second connection arrives.
                    break;
                }
                let priv_key = host_priv.take().unwrap();
                let hello_counter = hello_counter.clone();
                let large_gzip = server_large_gzip.clone();
                tokio::spawn(async move {
                    let (mut ws, mut srv_dec, mut srv_enc) = accept_mock_relay(stream, priv_key).await;
                    hello_counter.fetch_add(1, Ordering::SeqCst);

                    while let Some(Ok(msg)) = ws.next().await {
                        let Message::Binary(bin) = msg else { continue };
                        let plain = srv_dec.decrypt(&bin).unwrap();
                        let frame_type = plain[0];
                        let stream_id = u32::from_be_bytes([plain[1], plain[2], plain[3], plain[4]]);
                        if frame_type != 1 {
                            continue;
                        }
                        let req: Value = serde_json::from_slice(&plain[5..]).unwrap();
                        let path = req["path"].as_str().unwrap_or("");
                        let (resp_head, resp_body) = if path == "/api/large" {
                            (
                                json!({ "status": 200, "headers": { "content-type": "application/json" }, "encoding": "gzip" })
                                    .to_string()
                                    .into_bytes(),
                                large_gzip.clone(),
                            )
                        } else {
                            (
                                json!({ "status": 200, "headers": { "content-type": "application/json" } })
                                    .to_string()
                                    .into_bytes(),
                                json!({ "path": path }).to_string().into_bytes(),
                            )
                        };
                        send_mock_frame(&mut ws, &mut srv_enc, 3, stream_id, &resp_head).await;
                        for chunk in resp_body.chunks(MAX_PAYLOAD) {
                            send_mock_frame(&mut ws, &mut srv_enc, 2, stream_id, chunk).await;
                        }
                        send_mock_frame(&mut ws, &mut srv_enc, 4, stream_id, &[]).await;
                    }
                });
            }
        });

        let tunnel = RelayTunnel::new(RelayConfiguration {
            relay_url: format!("ws://{addr}"),
            server_id: "srv_test".to_owned(),
            host_enc_pub_jwk: host_jwk,
        });

        // Fire 8 concurrent cold requests: 1 large gzipped + 7 small JSON.
        let mut handles = Vec::new();
        for i in 0..8 {
            let t = tunnel.clone();
            let path = if i == 0 { "/api/large".to_owned() } else { format!("/api/item/{i}") };
            handles.push(tokio::spawn(async move {
                (path.clone(), t.request(&path, "GET", HashMap::new(), None, 10).await)
            }));
        }

        for h in handles {
            let (path, res) = h.await.unwrap();
            let res = res.unwrap_or_else(|e| panic!("request {path} failed: {e}"));
            assert_eq!(res.status, 200);
            if path == "/api/large" {
                assert_eq!(res.body, large_body);
            } else {
                let parsed: Value = serde_json::from_slice(&res.body).unwrap();
                assert_eq!(parsed["path"], path);
            }
        }

        assert_eq!(accept_count.load(Ordering::SeqCst), 1);
        assert_eq!(hello_count.load(Ordering::SeqCst), 1);

        tunnel.close().await;
        server.abort();
    }
}
