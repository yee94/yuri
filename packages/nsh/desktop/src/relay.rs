use std::collections::HashMap;
use std::io::Read;
use std::sync::Arc;
use std::time::Duration;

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
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use url::Url;

use crate::store::RelayConfiguration;

const MAX_PAYLOAD: usize = 65_526;

struct KeyLen64;
impl KeyType for KeyLen64 {
    fn len(&self) -> usize {
        64
    }
}

struct RelayCrypto {
    hello: String,
    outgoing: LessSafeKey,
    incoming: LessSafeKey,
    prefix: [u8; 4],
    sent: u64,
    received: u64,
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
            outgoing,
            incoming,
            prefix,
            sent: 0,
            received: 0,
        })
    }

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

pub struct RelayHttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

#[derive(Debug)]
pub enum RelayWsMessage {
    Text(String),
    Binary(Vec<u8>),
    #[allow(dead_code)]
    Closed(u16),
}

const MAX_RELAY_BODY_BYTES: usize = 32 * 1024 * 1024;

fn split_path_and_query(raw: &str) -> (&str, &str) {
    match raw.split_once('?') {
        Some((p, q)) => (p, q),
        None => (raw, ""),
    }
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
    task: tokio::task::JoinHandle<()>,
}

impl Drop for TunnelInner {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Clone)]
pub struct RelayTunnel {
    config: RelayConfiguration,
    inner: Arc<Mutex<Option<Arc<TunnelInner>>>>,
}

impl RelayTunnel {
    pub fn new(config: RelayConfiguration) -> Self {
        Self {
            config,
            inner: Arc::new(Mutex::new(None)),
        }
    }

    pub async fn close(&self) {
        let mut guard = self.inner.lock().await;
        if let Some(active) = guard.take() {
            active.task.abort();
        }
    }

    async fn ensure_connected(&self) -> Result<Arc<TunnelInner>, String> {
        // Fast check without holding mutex across multi-second network handshakes.
        {
            let guard = self.inner.lock().await;
            if let Some(active) = guard.as_ref()
                && !active.task.is_finished()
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

        let (mut ws, _) = tokio::time::timeout(Duration::from_secs(15), connect_async(url.as_str()))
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
        let crypto = Arc::new(Mutex::new(crypto));
        let crypto_send = crypto.clone();

        let task = tokio::spawn(async move {
            let writer = tokio::spawn(async move {
                let mut ping_interval = tokio::time::interval_at(
                    tokio::time::Instant::now() + Duration::from_secs(30),
                    Duration::from_secs(30),
                );
                loop {
                    tokio::select! {
                        item = out_rx.recv() => {
                            let Some((frame_type, stream_id, payload)) = item else { break; };
                            let mut raw = Vec::with_capacity(5 + payload.len());
                            raw.push(frame_type);
                            raw.extend_from_slice(&stream_id.to_be_bytes());
                            raw.extend_from_slice(&payload);
                            let encrypted = {
                                let mut c = crypto_send.lock().await;
                                c.encrypt(&raw)
                            };
                            match encrypted {
                                Ok(bytes) => {
                                    if sink.send(Message::Binary(bytes.into())).await.is_err() {
                                        break;
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                        _ = ping_interval.tick() => {
                            let raw = [11u8, 0, 0, 0, 0];
                            let encrypted = {
                                let mut c = crypto_send.lock().await;
                                c.encrypt(&raw)
                            };
                            if let Ok(bytes) = encrypted {
                                if sink.send(Message::Binary(bytes.into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                }
            });

            while let Some(msg) = stream.next().await {
                match msg {
                    Ok(Message::Binary(bytes)) => {
                        let decrypted = {
                            let mut c = crypto.lock().await;
                            c.decrypt(&bytes)
                        };
                        let Ok(frame) = decrypted else { break };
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
                        let mut pending_http_finish: Option<(
                            u16,
                            HashMap<String, String>,
                            bool,
                            Vec<u8>,
                            oneshot::Sender<Result<RelayHttpResponse, String>>,
                        )> = None;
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
                                            pending_http_finish = Some((
                                                status.unwrap_or(502),
                                                std::mem::take(headers),
                                                *gzip,
                                                std::mem::take(body),
                                                tx,
                                            ));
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
                        if let Some((resp_status, resp_headers, is_gzip, raw_body, tx)) = pending_http_finish {
                            let final_body = if is_gzip && !raw_body.is_empty() {
                                let mut dec = GzDecoder::new(raw_body.as_slice())
                                    .take(MAX_RELAY_BODY_BYTES as u64);
                                let mut out = Vec::new();
                                if dec.read_to_end(&mut out).is_ok() {
                                    out
                                } else {
                                    raw_body
                                }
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
                    Ok(Message::Text(_)) | Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => {}
                    _ => break,
                }
            }

            writer.abort();
            let mut map = streams_bg.lock().await;
            for (_, entry) in map.drain() {
                match entry {
                    StreamEntry::Http { done, .. } => {
                        if let Some(tx) = done {
                            let _ = tx.send(Err("relay_disconnected".to_owned()));
                        }
                    }
                    StreamEntry::Ws { open, tx, .. } => {
                        if let Some(o) = open {
                            let _ = o.send(Err("relay_disconnected".to_owned()));
                        }
                        let _ = tx.send(RelayWsMessage::Closed(1006));
                    }
                }
            }
        });

        let inner = Arc::new(TunnelInner {
            outbound: out_tx,
            streams,
            next_id: Mutex::new(1),
            task,
        });
        let mut guard = self.inner.lock().await;
        if let Some(existing) = guard.as_ref()
            && !existing.task.is_finished()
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

        inner
            .outbound
            .send((1, id, head))
            .map_err(|_| "relay_closed".to_owned())?;
        if let Some(data) = body {
            for chunk in data.chunks(MAX_PAYLOAD) {
                inner
                    .outbound
                    .send((2, id, chunk.to_vec()))
                    .map_err(|_| "relay_closed".to_owned())?;
            }
        }
        inner
            .outbound
            .send((4, id, Vec::new()))
            .map_err(|_| "relay_closed".to_owned())?;

        match tokio::time::timeout(Duration::from_secs(timeout_secs), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => {
                inner.streams.lock().await.remove(&id);
                Err("relay_cancelled".to_owned())
            }
            Err(_) => {
                inner.streams.lock().await.remove(&id);
                let _ = inner.outbound.send((5, id, Vec::new()));
                Err("relay_timeout".to_owned())
            }
        }
    }

    pub async fn open_sse(
        &self,
        path: &str,
        headers: HashMap<String, String>,
    ) -> Result<(oneshot::Receiver<u16>, mpsc::UnboundedReceiver<Vec<u8>>, oneshot::Receiver<Result<RelayHttpResponse, String>>), String> {
        let inner = self.ensure_connected().await?;
        let id = {
            let mut n = inner.next_id.lock().await;
            let cur = *n;
            *n = cur.wrapping_add(2);
            cur
        };
        let (head_tx, head_rx) = oneshot::channel();
        let (chunk_tx, chunk_rx) = mpsc::unbounded_channel();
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
        Ok((head_rx, chunk_rx, done_rx))
    }

    pub(crate) async fn open_ws(
        &self,
        path: &str,
        query: &str,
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
        let head = json!({
            "path": path,
            "query": query,
        })
        .to_string()
        .into_bytes();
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
    let last = chunks.len().saturating_sub(1);
    for (idx, chunk) in chunks.into_iter().enumerate() {
        let mut payload = Vec::with_capacity(1 + chunk.len());
        payload.push(if idx < last { 1 } else { 0 });
        payload.extend_from_slice(chunk);
        inner
            .outbound
            .send((9, id, payload))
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
