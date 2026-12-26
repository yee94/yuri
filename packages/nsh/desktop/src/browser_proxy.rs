use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Handle;
use tokio::sync::{Mutex as AsyncMutex, Notify, mpsc, oneshot};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use url::Url;

use crate::bridge::perform_http_raw;
use crate::relay::{
    RelayTunnel, RelayWsMessage, close_relay_ws, send_relay_ws_binary, send_relay_ws_text,
};
use crate::store::SavedConnection;

const DEFAULT_CHUNK_BYTES: usize = 16 * 1024;
const DEFAULT_WINDOW_BYTES: usize = 128 * 1024;
const CREDIT_FLUSH_THRESHOLD: usize = 32 * 1024;
const MAX_HTTP_HEADER_BYTES: usize = 64 * 1024;
const MAX_HTTP_REQUEST_BODY_BYTES: usize = 64 * 1024 * 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const STREAM_OPEN_TIMEOUT: Duration = Duration::from_secs(15);
const PING_INTERVAL: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct RemoteTarget {
    pub host_id: String,
    pub instance_id: String,
    pub scope_generation: Option<String>,
}

impl RemoteTarget {
    pub(crate) fn from_value(value: Option<&Value>) -> Result<Option<Self>, String> {
        let Some(val) = value else {
            return Ok(None);
        };
        if val.is_null() {
            return Ok(None);
        }
        let Some(obj) = val.as_object() else {
            return Err("invalid_remote_target".to_owned());
        };
        let host_id = obj
            .get("hostId")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let instance_id = obj
            .get("instanceId")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if host_id.is_empty() || instance_id.is_empty() {
            return Err("invalid_remote_target".to_owned());
        }
        let scope_generation = obj
            .get("scopeGeneration")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        Ok(Some(Self {
            host_id: host_id.to_owned(),
            instance_id: instance_id.to_owned(),
            scope_generation,
        }))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedLoopbackTarget {
    pub scheme: String,
    pub dial_host: String,
    pub port: u16,
    pub upstream_authority: String,
    pub target_origin: String,
    pub suffix: String,
    pub normalized_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedBrowserProxy {
    pub mode: &'static str,
    pub proxy_url: String,
    pub proxy_origin: Option<String>,
    pub target_origin: String,
}

fn is_loopback_hostname(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "0.0.0.0" | "::1" | "[::1]" | "::" | "[::]"
    )
}

pub(crate) fn is_loopback_host_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return false;
    };
    matches!(parsed.scheme(), "http" | "https")
        && parsed.host_str().is_some_and(is_loopback_hostname)
}

pub(crate) fn is_local_machine_connection(
    conn: &SavedConnection,
    remote: Option<&RemoteTarget>,
) -> bool {
    if remote.is_some() || conn.relay.is_some() || conn.ssh_host_id.is_some() {
        return false;
    }
    conn.id == "local" || is_loopback_host_url(&conn.url)
}

pub(crate) fn parse_loopback_target(raw: &str) -> Result<ParsedLoopbackTarget, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 8192 || trimmed.chars().any(|c| c.is_control()) {
        return Err("invalid_loopback_url".to_owned());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "invalid_loopback_url".to_owned())?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err("invalid_loopback_url".to_owned());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("invalid_loopback_url".to_owned());
    }
    let raw_host = parsed
        .host_str()
        .ok_or_else(|| "invalid_loopback_url".to_owned())?;
    if !is_loopback_hostname(raw_host) {
        return Err("non_loopback_url".to_owned());
    }
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "invalid_loopback_url".to_owned())?;
    if port == 0 {
        return Err("invalid_loopback_url".to_owned());
    }

    let lower_host = raw_host.to_ascii_lowercase();
    let dial_host = match lower_host.as_str() {
        "0.0.0.0" | "127.0.0.1" => "127.0.0.1".to_owned(),
        "::1" | "[::1]" | "::" | "[::]" => "::1".to_owned(),
        _ => "localhost".to_owned(),
    };
    let display_host = match lower_host.as_str() {
        "0.0.0.0" => "127.0.0.1",
        "::" | "[::]" => "[::1]",
        "::1" => "[::1]",
        other => other,
    };
    let is_default_port = (scheme == "http" && port == 80) || (scheme == "https" && port == 443);
    let upstream_authority = if is_default_port {
        display_host.to_owned()
    } else {
        format!("{display_host}:{port}")
    };
    let target_origin = format!("{scheme}://{upstream_authority}");

    let mut suffix = parsed.path().to_owned();
    if suffix.is_empty() {
        suffix.push('/');
    }
    if let Some(q) = parsed.query() {
        suffix.push('?');
        suffix.push_str(q);
    }
    if let Some(f) = parsed.fragment() {
        suffix.push('#');
        suffix.push_str(f);
    }
    let normalized_url = format!("{target_origin}{suffix}");

    Ok(ParsedLoopbackTarget {
        scheme,
        dial_host,
        port,
        upstream_authority,
        target_origin,
        suffix,
        normalized_url,
    })
}

enum OutboundWsMsg {
    Text(String),
    Binary(Vec<u8>),
    Close,
}

enum InboundWsMsg {
    Text(String),
    Binary(Vec<u8>),
    Closed,
}

struct StreamState {
    opened_tx: Option<oneshot::Sender<Result<usize, String>>>,
    data_tx: mpsc::UnboundedSender<Vec<u8>>,
    send_credit: usize,
    credit_notify: Arc<Notify>,
    closed: bool,
}

struct GuiNetworkSession {
    outbound: mpsc::UnboundedSender<OutboundWsMsg>,
    streams: Arc<AsyncMutex<HashMap<u32, StreamState>>>,
    next_id: AsyncMutex<u32>,
    chunk_bytes: usize,
    window_bytes: usize,
    alive: Arc<std::sync::atomic::AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for GuiNetworkSession {
    fn drop(&mut self) {
        self.alive
            .store(false, std::sync::atomic::Ordering::Release);
        let _ = self.outbound.send(OutboundWsMsg::Close);
        self.task.abort();
    }
}

struct GuiNetworkStream {
    id: u32,
    session: Arc<GuiNetworkSession>,
    data_rx: mpsc::UnboundedReceiver<Vec<u8>>,
    credit_notify: Arc<Notify>,
    pending_credit: usize,
    fin_sent: bool,
    closed_sent: bool,
}

impl Drop for GuiNetworkStream {
    fn drop(&mut self) {
        if !self.closed_sent {
            self.closed_sent = true;
            let _ = self
                .session
                .outbound
                .send(OutboundWsMsg::Text(json!({ "type": "close", "id": self.id }).to_string()));
            let streams = Arc::clone(&self.session.streams);
            let id = self.id;
            tokio::spawn(async move {
                streams.lock().await.remove(&id);
            });
        }
    }
}

impl GuiNetworkStream {
    async fn write_all(&mut self, mut data: &[u8]) -> Result<(), String> {
        let chunk_max = self.session.chunk_bytes.max(1);
        while !data.is_empty() {
            let take = loop {
                if !self.session.is_alive() {
                    return Err("gui_network_closed".to_owned());
                }
                let available = {
                    let mut map = self.session.streams.lock().await;
                    let Some(st) = map.get_mut(&self.id) else {
                        return Err("stream_closed".to_owned());
                    };
                    if st.closed {
                        return Err("stream_closed".to_owned());
                    }
                    let grant = st.send_credit.min(chunk_max).min(data.len());
                    if grant > 0 {
                        st.send_credit -= grant;
                    }
                    grant
                };
                if available > 0 {
                    break available;
                }
                self.credit_notify.notified().await;
            };

            let mut frame = Vec::with_capacity(4 + take);
            frame.extend_from_slice(&self.id.to_be_bytes());
            frame.extend_from_slice(&data[..take]);
            self.session
                .outbound
                .send(OutboundWsMsg::Binary(frame))
                .map_err(|_| "gui_network_closed".to_owned())?;
            data = &data[take..];
        }
        Ok(())
    }

    fn send_fin(&mut self) {
        if !self.fin_sent && !self.closed_sent {
            self.fin_sent = true;
            let _ = self
                .session
                .outbound
                .send(OutboundWsMsg::Text(json!({ "type": "fin", "id": self.id }).to_string()));
        }
    }

    async fn read_chunk(&mut self) -> Option<Vec<u8>> {
        self.flush_credit_if_needed(false);
        let chunk = self.data_rx.recv().await;
        if let Some(ref bytes) = chunk {
            self.pending_credit = self.pending_credit.saturating_add(bytes.len());
            // Flush eagerly once we've consumed a batch or when the channel is momentarily drained.
            let drained = self.data_rx.is_empty();
            self.flush_credit_if_needed(drained);
        }
        chunk
    }

    fn flush_credit_if_needed(&mut self, force: bool) {
        if self.pending_credit == 0 || self.closed_sent {
            return;
        }
        if !force && self.pending_credit < CREDIT_FLUSH_THRESHOLD {
            return;
        }
        let max_credit = self.session.window_bytes.max(1);
        let grant = self.pending_credit.min(max_credit);
        self.pending_credit -= grant;
        let _ = self.session.outbound.send(OutboundWsMsg::Text(
            json!({ "type": "credit", "id": self.id, "bytes": grant }).to_string(),
        ));
    }
}

impl GuiNetworkSession {
    fn is_alive(&self) -> bool {
        self.alive.load(std::sync::atomic::Ordering::Acquire) && !self.task.is_finished()
    }

    async fn connect(
        conn: &SavedConnection,
        tunnel: Option<RelayTunnel>,
        remote: Option<&RemoteTarget>,
    ) -> Result<Arc<Self>, String> {
        let mut url_token_headers = HashMap::new();
        url_token_headers.insert("content-type".to_owned(), "application/json".to_owned());
        let url_token = if !conn.token.is_empty() {
            let body = serde_json::to_vec(&json!({ "scope": "gui-network" }))
                .unwrap_or_else(|_| b"{}".to_vec());
            let (status, _ct, _headers, bytes) = perform_http_raw(
                conn,
                tunnel.clone(),
                "/auth/url-token",
                "POST",
                Some(body),
                url_token_headers,
                10,
            )
            .await?;
            if status != 200 {
                return Err(format!("gui_network_url_token_status_{status}"));
            }
            let parsed: Value =
                serde_json::from_slice(&bytes).map_err(|_| "gui_network_url_token_invalid".to_owned())?;
            parsed
                .get("token")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| "gui_network_url_token_missing".to_owned())?
        } else {
            String::new()
        };

        let ws_path = match remote {
            Some(r) => format!(
                "/api/hosts/{}/api/gui-network/ws",
                utf8_percent_encode(&r.host_id, NON_ALPHANUMERIC)
            ),
            None => "/api/gui-network/ws".to_owned(),
        };
        let mut remote_headers = HashMap::new();
        if let Some(r) = remote {
            remote_headers.insert("x-yuri-target-instance".to_owned(), r.instance_id.clone());
            if let Some(ref sg) = r.scope_generation {
                remote_headers.insert("x-yuri-target-scope-generation".to_owned(), sg.clone());
            }
        }

        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundWsMsg>();
        let (in_tx, in_rx) = mpsc::unbounded_channel::<InboundWsMsg>();

        if let Some(relay_tunnel) = tunnel {
            if url_token.is_empty() {
                return Err("gui_network_url_token_required".to_owned());
            }
            let query = format!("yuri_url_token={url_token}");
            let (ws_id, inner, mut msg_rx) = relay_tunnel
                .open_ws_with_headers(&ws_path, &query, remote_headers)
                .await?;
            let inner_send = Arc::clone(&inner);
            tokio::spawn(async move {
                while let Some(msg) = out_rx.recv().await {
                    match msg {
                        OutboundWsMsg::Text(t) => {
                            if send_relay_ws_text(&inner_send, ws_id, &t).is_err() {
                                break;
                            }
                        }
                        OutboundWsMsg::Binary(b) => {
                            if send_relay_ws_binary(&inner_send, ws_id, &b).is_err() {
                                break;
                            }
                        }
                        OutboundWsMsg::Close => break,
                    }
                }
                close_relay_ws(&inner_send, ws_id);
            });
            tokio::spawn(async move {
                while let Some(msg) = msg_rx.recv().await {
                    match msg {
                        RelayWsMessage::Text(t) => {
                            if in_tx.send(InboundWsMsg::Text(t)).is_err() {
                                break;
                            }
                        }
                        RelayWsMessage::Binary(b) => {
                            if in_tx.send(InboundWsMsg::Binary(b)).is_err() {
                                break;
                            }
                        }
                        RelayWsMessage::Closed(_) => break,
                    }
                }
                let _ = in_tx.send(InboundWsMsg::Closed);
            });
        } else {
            let mut base = Url::parse(conn.url.trim()).map_err(|_| "invalid_host_url".to_owned())?;
            let origin = base.origin().ascii_serialization();
            let ws_scheme = match base.scheme() {
                "https" => "wss",
                "http" => "ws",
                _ => return Err("invalid_host_url".to_owned()),
            };
            let _ = base.set_scheme(ws_scheme);
            base.set_path(&ws_path);
            if !url_token.is_empty() {
                base.set_query(Some(&format!("yuri_url_token={url_token}")));
            } else {
                base.set_query(None);
            }
            let mut req = base
                .as_str()
                .into_client_request()
                .map_err(|e| format!("gui_network_ws_request_failed: {e}"))?;
            if let Ok(origin_val) = HeaderValue::from_str(&origin) {
                req.headers_mut().insert("Origin", origin_val);
            }
            for (k, v) in &remote_headers {
                if let (Ok(name), Ok(val)) = (
                    tokio_tungstenite::tungstenite::http::header::HeaderName::from_bytes(
                        k.as_bytes(),
                    ),
                    HeaderValue::from_str(v),
                ) {
                    req.headers_mut().insert(name, val);
                }
            }
            let (ws_stream, _) = tokio::time::timeout(HANDSHAKE_TIMEOUT, connect_async(req))
                .await
                .map_err(|_| "gui_network_connect_timeout".to_owned())?
                .map_err(|e| format!("gui_network_connect_failed: {e}"))?;
            let (mut sink, mut stream) = ws_stream.split();
            tokio::spawn(async move {
                while let Some(msg) = out_rx.recv().await {
                    let res = match msg {
                        OutboundWsMsg::Text(t) => sink.send(Message::Text(t.into())).await,
                        OutboundWsMsg::Binary(b) => sink.send(Message::Binary(b.into())).await,
                        OutboundWsMsg::Close => {
                            let _ = sink.send(Message::Close(None)).await;
                            break;
                        }
                    };
                    if res.is_err() {
                        break;
                    }
                }
            });
            tokio::spawn(async move {
                while let Some(item) = stream.next().await {
                    match item {
                        Ok(Message::Text(t)) => {
                            if in_tx.send(InboundWsMsg::Text(t.to_string())).is_err() {
                                break;
                            }
                        }
                        Ok(Message::Binary(b)) => {
                            if in_tx.send(InboundWsMsg::Binary(b.to_vec())).is_err() {
                                break;
                            }
                        }
                        Ok(Message::Ping(_)) | Ok(Message::Pong(_)) | Ok(Message::Frame(_)) => {}
                        Ok(Message::Close(_)) | Err(_) => break,
                    }
                }
                let _ = in_tx.send(InboundWsMsg::Closed);
            });
        }

        Self::from_channels(out_tx, in_rx).await
    }

    async fn from_channels(
        outbound: mpsc::UnboundedSender<OutboundWsMsg>,
        mut inbound: mpsc::UnboundedReceiver<InboundWsMsg>,
    ) -> Result<Arc<Self>, String> {
        let ready = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
            while let Some(msg) = inbound.recv().await {
                match msg {
                    InboundWsMsg::Text(text) => {
                        let Ok(val) = serde_json::from_str::<Value>(&text) else {
                            continue;
                        };
                        if val.get("type").and_then(Value::as_str) == Some("ready") {
                            let chunk = val
                                .get("chunk")
                                .and_then(Value::as_u64)
                                .map(|n| n as usize)
                                .filter(|&n| n > 0)
                                .unwrap_or(DEFAULT_CHUNK_BYTES);
                            let window = val
                                .get("window")
                                .and_then(Value::as_u64)
                                .map(|n| n as usize)
                                .filter(|&n| n > 0)
                                .unwrap_or(DEFAULT_WINDOW_BYTES);
                            return Ok((chunk, window));
                        }
                    }
                    InboundWsMsg::Binary(_) => {}
                    InboundWsMsg::Closed => return Err("gui_network_closed_before_ready".to_owned()),
                }
            }
            Err("gui_network_closed_before_ready".to_owned())
        })
        .await
        .map_err(|_| "gui_network_ready_timeout".to_owned())??;

        let (chunk_bytes, window_bytes) = ready;
        let streams: Arc<AsyncMutex<HashMap<u32, StreamState>>> =
            Arc::new(AsyncMutex::new(HashMap::new()));
        let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));

        let streams_bg = Arc::clone(&streams);
        let alive_bg = Arc::clone(&alive);
        let ping_tx = outbound.clone();
        let task = tokio::spawn(async move {
            let mut ping_tick = tokio::time::interval_at(
                tokio::time::Instant::now() + PING_INTERVAL,
                PING_INTERVAL,
            );
            loop {
                tokio::select! {
                    _ = ping_tick.tick() => {
                        if ping_tx.send(OutboundWsMsg::Text(r#"{"type":"ping"}"#.to_owned())).is_err() {
                            break;
                        }
                    }
                    msg = inbound.recv() => {
                        let Some(msg) = msg else { break; };
                        match msg {
                            InboundWsMsg::Text(text) => {
                                let Ok(val) = serde_json::from_str::<Value>(&text) else {
                                    continue;
                                };
                                let Some(kind) = val.get("type").and_then(Value::as_str) else {
                                    continue;
                                };
                                if kind == "pong" {
                                    continue;
                                }
                                let Some(id) = val.get("id").and_then(Value::as_u64).map(|n| n as u32) else {
                                    continue;
                                };
                                let mut map = streams_bg.lock().await;
                                match kind {
                                    "opened" => {
                                        if let Some(st) = map.get_mut(&id) {
                                            let credit = val
                                                .get("credit")
                                                .and_then(Value::as_u64)
                                                .map(|n| n as usize)
                                                .unwrap_or(window_bytes);
                                            st.send_credit = credit;
                                            if let Some(tx) = st.opened_tx.take() {
                                                let _ = tx.send(Ok(credit));
                                            }
                                        }
                                    }
                                    "credit" => {
                                        if let Some(st) = map.get_mut(&id)
                                            && let Some(bytes) = val.get("bytes").and_then(Value::as_u64)
                                        {
                                            st.send_credit = st.send_credit.saturating_add(bytes as usize);
                                            st.credit_notify.notify_waiters();
                                        }
                                    }
                                    "fin" => {
                                        if let Some(st) = map.get_mut(&id) {
                                            // Drop sender by replacing with a closed channel so receiver observes EOF
                                            // while write half can still finish if needed.
                                            let (dead_tx, _) = mpsc::unbounded_channel();
                                            st.data_tx = dead_tx;
                                        }
                                    }
                                    "close" => {
                                        if let Some(mut st) = map.remove(&id) {
                                            st.closed = true;
                                            if let Some(tx) = st.opened_tx.take() {
                                                let _ = tx.send(Err("upstream_closed".to_owned()));
                                            }
                                            st.credit_notify.notify_waiters();
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            InboundWsMsg::Binary(bytes) => {
                                if bytes.len() <= 4 {
                                    continue;
                                }
                                let id = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
                                let map = streams_bg.lock().await;
                                if let Some(st) = map.get(&id) {
                                    let _ = st.data_tx.send(bytes[4..].to_vec());
                                }
                            }
                            InboundWsMsg::Closed => break,
                        }
                    }
                }
            }
            alive_bg.store(false, std::sync::atomic::Ordering::Release);
            let mut map = streams_bg.lock().await;
            for (_, mut st) in map.drain() {
                st.closed = true;
                if let Some(tx) = st.opened_tx.take() {
                    let _ = tx.send(Err("gui_network_disconnected".to_owned()));
                }
                st.credit_notify.notify_waiters();
            }
        });

        Ok(Arc::new(Self {
            outbound,
            streams,
            next_id: AsyncMutex::new(1),
            chunk_bytes,
            window_bytes,
            alive,
            task,
        }))
    }

    async fn open_stream(
        self: &Arc<Self>,
        hostname: &str,
        port: u16,
    ) -> Result<GuiNetworkStream, String> {
        if !self.is_alive() {
            return Err("gui_network_closed".to_owned());
        }
        let id = {
            let mut n = self.next_id.lock().await;
            let cur = *n;
            *n = cur.wrapping_add(1).max(1);
            cur
        };
        let (opened_tx, opened_rx) = oneshot::channel();
        let (data_tx, data_rx) = mpsc::unbounded_channel();
        let credit_notify = Arc::new(Notify::new());
        {
            let mut map = self.streams.lock().await;
            map.insert(
                id,
                StreamState {
                    opened_tx: Some(opened_tx),
                    data_tx,
                    send_credit: 0,
                    credit_notify: Arc::clone(&credit_notify),
                    closed: false,
                },
            );
        }
        let open_msg = json!({
            "type": "open",
            "id": id,
            "hostname": hostname,
            "port": port,
        })
        .to_string();
        if self.outbound.send(OutboundWsMsg::Text(open_msg)).is_err() {
            self.streams.lock().await.remove(&id);
            return Err("gui_network_closed".to_owned());
        }

        match tokio::time::timeout(STREAM_OPEN_TIMEOUT, opened_rx).await {
            Ok(Ok(Ok(_credit))) => Ok(GuiNetworkStream {
                id,
                session: Arc::clone(self),
                data_rx,
                credit_notify,
                pending_credit: 0,
                fin_sent: false,
                closed_sent: false,
            }),
            Ok(Ok(Err(e))) => {
                self.streams.lock().await.remove(&id);
                Err(e)
            }
            Ok(Err(_)) => {
                self.streams.lock().await.remove(&id);
                Err("stream_open_cancelled".to_owned())
            }
            Err(_) => {
                self.streams.lock().await.remove(&id);
                let _ = self
                    .outbound
                    .send(OutboundWsMsg::Text(json!({ "type": "close", "id": id }).to_string()));
                Err("stream_open_timeout".to_owned())
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SessionKey {
    host_id: String,
    remote: Option<RemoteTarget>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ListenerKey {
    session_key: SessionKey,
    scheme: String,
    dial_host: String,
    port: u16,
    upstream_authority: String,
}

struct SessionSlot {
    conn: SavedConnection,
    tunnel: Option<RelayTunnel>,
    remote: Option<RemoteTarget>,
    active: AsyncMutex<Option<Arc<GuiNetworkSession>>>,
}

impl SessionSlot {
    async fn ensure_connected(&self) -> Result<Arc<GuiNetworkSession>, String> {
        let mut guard = self.active.lock().await;
        if let Some(existing) = guard.as_ref()
            && existing.is_alive()
        {
            return Ok(Arc::clone(existing));
        }
        let fresh =
            GuiNetworkSession::connect(&self.conn, self.tunnel.clone(), self.remote.as_ref())
                .await?;
        *guard = Some(Arc::clone(&fresh));
        Ok(fresh)
    }

    async fn close(&self) {
        let mut guard = self.active.lock().await;
        guard.take();
    }
}

struct ActiveListener {
    proxy_origin: String,
    owners: HashSet<String>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for ActiveListener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct ProxyInner {
    sessions: HashMap<SessionKey, Arc<SessionSlot>>,
    listeners: HashMap<ListenerKey, ActiveListener>,
}

pub(crate) struct BrowserProxyManager {
    inner: Arc<AsyncMutex<ProxyInner>>,
}

impl BrowserProxyManager {
    pub(crate) fn new() -> Self {
        Self {
            inner: Arc::new(AsyncMutex::new(ProxyInner {
                sessions: HashMap::new(),
                listeners: HashMap::new(),
            })),
        }
    }

    pub(crate) async fn resolve(
        &self,
        rt: &Handle,
        owner: &str,
        conn: SavedConnection,
        tunnel: Option<RelayTunnel>,
        remote: Option<RemoteTarget>,
        raw_url: &str,
    ) -> Result<ResolvedBrowserProxy, String> {
        let owner = owner.trim();
        if owner.is_empty() || owner.len() > 256 {
            return Err("invalid_owner".to_owned());
        }
        let target = parse_loopback_target(raw_url)?;
        if is_local_machine_connection(&conn, remote.as_ref()) {
            self.release(owner).await;
            return Ok(ResolvedBrowserProxy {
                mode: "direct",
                proxy_url: target.normalized_url,
                proxy_origin: None,
                target_origin: target.target_origin,
            });
        }

        let session_key = SessionKey {
            host_id: conn.id.clone(),
            remote: remote.clone(),
        };
        let listener_key = ListenerKey {
            session_key: session_key.clone(),
            scheme: target.scheme.clone(),
            dial_host: target.dial_host.clone(),
            port: target.port,
            upstream_authority: target.upstream_authority.clone(),
        };

        let slot = {
            let mut guard = self.inner.lock().await;
            // Remove owner from any previous listeners other than this exact target.
            let mut empty_keys = Vec::new();
            for (k, listener) in guard.listeners.iter_mut() {
                if k != &listener_key {
                    listener.owners.remove(owner);
                    if listener.owners.is_empty() {
                        empty_keys.push(k.clone());
                    }
                }
            }
            for k in empty_keys {
                guard.listeners.remove(&k);
            }

            let slot = guard
                .sessions
                .entry(session_key.clone())
                .or_insert_with(|| {
                    Arc::new(SessionSlot {
                        conn: conn.clone(),
                        tunnel: tunnel.clone(),
                        remote: remote.clone(),
                        active: AsyncMutex::new(None),
                    })
                })
                .clone();

            // Clean up sessions no longer referenced by any listener (except current session_key).
            let referenced: HashSet<SessionKey> = guard
                .listeners
                .keys()
                .map(|k| k.session_key.clone())
                .collect();
            let orphan_sessions: Vec<SessionKey> = guard
                .sessions
                .keys()
                .filter(|sk| *sk != &session_key && !referenced.contains(*sk))
                .cloned()
                .collect();
            for sk in orphan_sessions {
                if let Some(old_slot) = guard.sessions.remove(&sk) {
                    rt.spawn(async move { old_slot.close().await });
                }
            }
            slot
        };

        // Ensure the upstream gui-network tunnel is reachable before returning a proxy URL.
        slot.ensure_connected().await?;

        let proxy_origin = {
            let mut guard = self.inner.lock().await;
            if let Some(existing) = guard.listeners.get_mut(&listener_key) {
                existing.owners.insert(owner.to_owned());
                existing.proxy_origin.clone()
            } else {
                let tcp = TcpListener::bind("127.0.0.1:0")
                    .await
                    .map_err(|e| format!("browser_proxy_bind_failed: {e}"))?;
                let local_port = tcp
                    .local_addr()
                    .map_err(|e| format!("browser_proxy_addr_failed: {e}"))?
                    .port();
                let proxy_origin = format!("{}://127.0.0.1:{local_port}", target.scheme);
                let task = spawn_listener_task(
                    rt,
                    tcp,
                    local_port,
                    target.scheme.clone(),
                    target.dial_host.clone(),
                    target.port,
                    target.upstream_authority.clone(),
                    slot,
                );
                let mut owners = HashSet::new();
                owners.insert(owner.to_owned());
                guard.listeners.insert(
                    listener_key,
                    ActiveListener {
                        proxy_origin: proxy_origin.clone(),
                        owners,
                        task,
                    },
                );
                proxy_origin
            }
        };

        Ok(ResolvedBrowserProxy {
            mode: "proxy",
            proxy_url: format!("{proxy_origin}{}", target.suffix),
            proxy_origin: Some(proxy_origin),
            target_origin: target.target_origin,
        })
    }

    pub(crate) async fn release(&self, owner: &str) {
        let mut guard = self.inner.lock().await;
        let mut empty_keys = Vec::new();
        for (k, listener) in guard.listeners.iter_mut() {
            listener.owners.remove(owner);
            if listener.owners.is_empty() {
                empty_keys.push(k.clone());
            }
        }
        for k in empty_keys {
            guard.listeners.remove(&k);
        }
        let referenced: HashSet<SessionKey> = guard
            .listeners
            .keys()
            .map(|k| k.session_key.clone())
            .collect();
        let orphan_sessions: Vec<Arc<SessionSlot>> = guard
            .sessions
            .keys()
            .filter(|sk| !referenced.contains(*sk))
            .cloned()
            .collect::<Vec<_>>()
            .into_iter()
            .filter_map(|sk| guard.sessions.remove(&sk))
            .collect();
        drop(guard);
        for slot in orphan_sessions {
            slot.close().await;
        }
    }

    pub(crate) fn spawn_remove_host(&self, rt: &Handle, host_id: String) {
        let inner = Arc::clone(&self.inner);
        rt.spawn(async move {
            let mut guard = inner.lock().await;
            guard
                .listeners
                .retain(|k, _| k.session_key.host_id != host_id);
            let removed_keys: Vec<SessionKey> = guard
                .sessions
                .keys()
                .filter(|k| k.host_id == host_id)
                .cloned()
                .collect();
            let slots: Vec<Arc<SessionSlot>> = removed_keys
                .into_iter()
                .filter_map(|k| guard.sessions.remove(&k))
                .collect();
            drop(guard);
            for slot in slots {
                slot.close().await;
            }
        });
    }

    pub(crate) fn spawn_clear_all(&self, rt: &Handle) {
        let inner = Arc::clone(&self.inner);
        rt.spawn(async move {
            let mut guard = inner.lock().await;
            guard.listeners.clear();
            let slots: Vec<Arc<SessionSlot>> = guard.sessions.drain().map(|(_, v)| v).collect();
            drop(guard);
            for slot in slots {
                slot.close().await;
            }
        });
    }
}

#[allow(clippy::too_many_arguments)]
fn spawn_listener_task(
    rt: &Handle,
    listener: TcpListener,
    local_port: u16,
    scheme: String,
    dial_host: String,
    target_port: u16,
    upstream_authority: String,
    slot: Arc<SessionSlot>,
) -> tokio::task::JoinHandle<()> {
    rt.spawn(async move {
        loop {
            let Ok((socket, _peer)) = listener.accept().await else {
                break;
            };
            let scheme = scheme.clone();
            let dial_host = dial_host.clone();
            let upstream_authority = upstream_authority.clone();
            let slot = Arc::clone(&slot);
            tokio::spawn(async move {
                let _ = handle_client_connection(
                    socket,
                    local_port,
                    &scheme,
                    &dial_host,
                    target_port,
                    &upstream_authority,
                    &slot,
                )
                .await;
            });
        }
    })
}

async fn open_target_stream(
    slot: &SessionSlot,
    dial_host: &str,
    target_port: u16,
) -> Result<GuiNetworkStream, String> {
    let session = slot.ensure_connected().await?;
    match session.open_stream(dial_host, target_port).await {
        Ok(stream) => Ok(stream),
        Err(first_err) if !session.is_alive() => {
            // Reconnect once if the cached WS dropped mid-flight.
            let fresh = slot.ensure_connected().await?;
            fresh
                .open_stream(dial_host, target_port)
                .await
                .map_err(|_| first_err)
        }
        Err(e) => Err(e),
    }
}

#[cfg(any(windows, test))]
mod gui_socks;
#[cfg(any(windows, test))]
pub(crate) use gui_socks::GuiSocks;
#[cfg(test)]
use gui_socks::serve_gui_socks;

async fn handle_client_connection(
    socket: TcpStream,
    local_port: u16,
    scheme: &str,
    dial_host: &str,
    target_port: u16,
    upstream_authority: &str,
    slot: &SessionSlot,
) -> Result<(), String> {
    let _ = socket.set_nodelay(true);
    if scheme == "https" {
        let upstream = open_target_stream(slot, dial_host, target_port).await?;
        return pump_raw_tcp(socket, upstream, Vec::new()).await;
    }
    handle_http_connection(
        socket,
        local_port,
        dial_host,
        target_port,
        upstream_authority,
        slot,
    )
    .await
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn is_allowed_local_host_header(host: &str, local_port: u16) -> bool {
    let expected_ip = format!("127.0.0.1:{local_port}");
    let expected_local = format!("localhost:{local_port}");
    host.eq_ignore_ascii_case(&expected_ip) || host.eq_ignore_ascii_case(&expected_local)
}

fn is_allowed_local_origin(origin: &str, local_port: u16) -> bool {
    let expected_ip = format!("http://127.0.0.1:{local_port}");
    let expected_local = format!("http://localhost:{local_port}");
    origin.eq_ignore_ascii_case("null")
        || origin.eq_ignore_ascii_case(&expected_ip)
        || origin.eq_ignore_ascii_case(&expected_local)
}

fn rewrite_local_url_prefix(value: &str, local_port: u16, upstream_authority: &str) -> String {
    let prefixes = [
        format!("http://127.0.0.1:{local_port}"),
        format!("http://localhost:{local_port}"),
    ];
    for prefix in prefixes {
        if value.len() >= prefix.len()
            && value[..prefix.len()].eq_ignore_ascii_case(&prefix)
        {
            let rest = &value[prefix.len()..];
            if rest.is_empty()
                || rest.starts_with('/')
                || rest.starts_with('?')
                || rest.starts_with('#')
            {
                return format!("http://{upstream_authority}{rest}");
            }
        }
    }
    value.to_owned()
}

fn rewrite_response_location(location: &str, target_port: u16, local_port: u16) -> String {
    let trimmed = location.trim();
    let Ok(parsed) = Url::parse(trimmed) else {
        return trimmed.to_owned();
    };
    if parsed.scheme().eq_ignore_ascii_case("http")
        && parsed.host_str().is_some_and(is_loopback_hostname)
        && parsed.port_or_known_default() == Some(target_port)
    {
        let mut rewritten = format!("http://127.0.0.1:{local_port}{}", parsed.path());
        if let Some(q) = parsed.query() {
            rewritten.push('?');
            rewritten.push_str(q);
        }
        if let Some(f) = parsed.fragment() {
            rewritten.push('#');
            rewritten.push_str(f);
        }
        return rewritten;
    }
    trimmed.to_owned()
}

fn rewrite_request_head(
    head_str: &str,
    local_port: u16,
    upstream_authority: &str,
) -> Result<(Vec<u8>, bool, Option<usize>, bool), u16> {
    let mut lines = head_str.split("\r\n");
    let request_line = lines.next().ok_or(400u16)?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or(400u16)?;
    let target = parts.next().ok_or(400u16)?;
    let version = parts.next().ok_or(400u16)?;
    if parts.next().is_some()
        || (!version.eq_ignore_ascii_case("HTTP/1.1") && !version.eq_ignore_ascii_case("HTTP/1.0"))
        || !target.starts_with('/')
    {
        return Err(400);
    }

    let mut raw_headers: Vec<(&str, &str)> = Vec::new();
    let mut host_hdr: Option<&str> = None;
    let mut origin_hdr: Option<&str> = None;
    let mut upgrade_ws = false;
    let mut connection_upgrade = false;
    let mut content_length: Option<usize> = None;
    let mut chunked = false;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, val)) = line.split_once(':') else {
            return Err(400);
        };
        let name_t = name.trim();
        let val_t = val.trim();
        if name_t.eq_ignore_ascii_case("host") {
            host_hdr = Some(val_t);
        } else if name_t.eq_ignore_ascii_case("origin") {
            origin_hdr = Some(val_t);
        } else if name_t.eq_ignore_ascii_case("upgrade")
            && val_t.eq_ignore_ascii_case("websocket")
        {
            upgrade_ws = true;
        } else if name_t.eq_ignore_ascii_case("connection")
            && val_t
                .split(',')
                .any(|tok| tok.trim().eq_ignore_ascii_case("upgrade"))
        {
            connection_upgrade = true;
        } else if name_t.eq_ignore_ascii_case("content-length") {
            let parsed = val_t.parse::<usize>().map_err(|_| 400u16)?;
            if parsed > MAX_HTTP_REQUEST_BODY_BYTES {
                return Err(413);
            }
            content_length = Some(parsed);
        } else if name_t.eq_ignore_ascii_case("transfer-encoding")
            && val_t
                .split(',')
                .any(|tok| tok.trim().eq_ignore_ascii_case("chunked"))
        {
            chunked = true;
        }
        raw_headers.push((name_t, val_t));
    }

    let Some(host_val) = host_hdr else {
        return Err(403);
    };
    if !is_allowed_local_host_header(host_val, local_port) {
        return Err(403);
    }
    if let Some(origin_val) = origin_hdr
        && !is_allowed_local_origin(origin_val, local_port)
    {
        return Err(403);
    }

    let is_ws = upgrade_ws && connection_upgrade && method.eq_ignore_ascii_case("GET");
    let mut out = String::with_capacity(head_str.len() + 64);
    out.push_str(method);
    out.push(' ');
    out.push_str(target);
    out.push_str(" HTTP/1.1\r\nHost: ");
    out.push_str(upstream_authority);
    out.push_str("\r\n");

    for (name, val) in raw_headers {
        if name.eq_ignore_ascii_case("host")
            || name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("keep-alive")
            || name.eq_ignore_ascii_case("proxy-connection")
        {
            continue;
        }
        if name.eq_ignore_ascii_case("origin") {
            let rewritten = rewrite_local_url_prefix(val, local_port, upstream_authority);
            out.push_str("Origin: ");
            out.push_str(&rewritten);
            out.push_str("\r\n");
            continue;
        }
        if name.eq_ignore_ascii_case("referer") {
            let rewritten = rewrite_local_url_prefix(val, local_port, upstream_authority);
            out.push_str("Referer: ");
            out.push_str(&rewritten);
            out.push_str("\r\n");
            continue;
        }
        out.push_str(name);
        out.push_str(": ");
        out.push_str(val);
        out.push_str("\r\n");
    }

    if is_ws {
        out.push_str("Connection: Upgrade\r\n");
    } else {
        out.push_str("Connection: close\r\n");
    }
    out.push_str("\r\n");

    Ok((out.into_bytes(), is_ws, content_length, chunked))
}

fn rewrite_response_head(
    head_str: &str,
    target_port: u16,
    local_port: u16,
) -> Result<(Vec<u8>, u16), String> {
    let mut lines = head_str.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| "missing_response_status".to_owned())?;
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| "invalid_response_status".to_owned())?;
    let is_upgrade = status_code == 101;

    let mut out = String::with_capacity(head_str.len() + 64);
    out.push_str(status_line);
    out.push_str("\r\n");

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, val)) = line.split_once(':') else {
            continue;
        };
        let name_t = name.trim();
        let val_t = val.trim();
        if !is_upgrade
            && (name_t.eq_ignore_ascii_case("connection")
                || name_t.eq_ignore_ascii_case("keep-alive"))
        {
            continue;
        }
        if name_t.eq_ignore_ascii_case("location") {
            let rewritten = rewrite_response_location(val_t, target_port, local_port);
            out.push_str("Location: ");
            out.push_str(&rewritten);
            out.push_str("\r\n");
            continue;
        }
        out.push_str(name_t);
        out.push_str(": ");
        out.push_str(val_t);
        out.push_str("\r\n");
    }

    if !is_upgrade {
        out.push_str("Connection: close\r\n");
    }
    out.push_str("\r\n");
    Ok((out.into_bytes(), status_code))
}

async fn write_simple_http_error(socket: &mut TcpStream, status: u16) {
    let reason = match status {
        400 => "Bad Request",
        403 => "Forbidden",
        413 => "Payload Too Large",
        _ => "Bad Gateway",
    };
    let msg = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reason}",
        reason.len()
    );
    let _ = socket.write_all(msg.as_bytes()).await;
    let _ = socket.shutdown().await;
}

async fn forward_chunked_request_body(
    socket: &mut TcpStream,
    upstream: &mut GuiNetworkStream,
    mut buf: Vec<u8>,
) -> Result<(), String> {
    let mut total_bytes: usize = 0;
    let mut temp = [0u8; 16 * 1024];

    loop {
        // Wait for chunk size line (\r\n)
        let line_end = loop {
            if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                break pos;
            }
            if buf.len() > 8192 {
                return Err("chunk_line_too_long".to_owned());
            }
            let n = socket
                .read(&mut temp)
                .await
                .map_err(|_| "client_read_error".to_owned())?;
            if n == 0 {
                return Err("unexpected_eof_chunked".to_owned());
            }
            buf.extend_from_slice(&temp[..n]);
        };

        let size_line = std::str::from_utf8(&buf[..line_end])
            .map_err(|_| "invalid_chunk_size".to_owned())?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(hex_part, 16)
            .map_err(|_| "invalid_chunk_size".to_owned())?;
        total_bytes = total_bytes
            .checked_add(chunk_size)
            .ok_or_else(|| "body_too_large".to_owned())?;
        if total_bytes > MAX_HTTP_REQUEST_BODY_BYTES {
            return Err("body_too_large".to_owned());
        }

        let header_slice = buf[..line_end + 2].to_vec();
        upstream.write_all(&header_slice).await?;
        buf.drain(..line_end + 2);

        if chunk_size == 0 {
            // Drain trailer lines ending in empty \r\n (or immediate \r\n).
            loop {
                if buf.starts_with(b"\r\n") {
                    upstream.write_all(b"\r\n").await?;
                    return Ok(());
                }
                if let Some(end) = find_header_end(&buf) {
                    upstream.write_all(&buf[..end + 4]).await?;
                    return Ok(());
                }
                if buf.len() > MAX_HTTP_HEADER_BYTES {
                    return Err("trailer_too_large".to_owned());
                }
                let n = socket
                    .read(&mut temp)
                    .await
                    .map_err(|_| "client_read_error".to_owned())?;
                if n == 0 {
                    return Ok(());
                }
                buf.extend_from_slice(&temp[..n]);
            }
        }

        let mut remaining = chunk_size + 2; // chunk payload + trailing \r\n
        while remaining > 0 {
            if !buf.is_empty() {
                let send_len = buf.len().min(remaining);
                upstream.write_all(&buf[..send_len]).await?;
                buf.drain(..send_len);
                remaining -= send_len;
                continue;
            }
            let to_read = remaining.min(temp.len());
            let n = socket
                .read(&mut temp[..to_read])
                .await
                .map_err(|_| "client_read_error".to_owned())?;
            if n == 0 {
                return Err("unexpected_eof_chunked".to_owned());
            }
            upstream.write_all(&temp[..n]).await?;
            remaining -= n;
        }
    }
}

async fn handle_http_connection(
    mut socket: TcpStream,
    local_port: u16,
    dial_host: &str,
    target_port: u16,
    upstream_authority: &str,
    slot: &SessionSlot,
) -> Result<(), String> {
    let mut req_buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = find_header_end(&req_buf) {
            break pos;
        }
        if req_buf.len() >= MAX_HTTP_HEADER_BYTES {
            write_simple_http_error(&mut socket, 413).await;
            return Ok(());
        }
        let n = socket
            .read(&mut chunk)
            .await
            .map_err(|_| "client_read_error".to_owned())?;
        if n == 0 {
            return Ok(());
        }
        req_buf.extend_from_slice(&chunk[..n]);
    };

    let Ok(head_str) = std::str::from_utf8(&req_buf[..header_end]) else {
        write_simple_http_error(&mut socket, 400).await;
        return Ok(());
    };
    let (rewritten_head, is_ws, content_length, is_chunked) =
        match rewrite_request_head(head_str, local_port, upstream_authority) {
            Ok(v) => v,
            Err(status) => {
                write_simple_http_error(&mut socket, status).await;
                return Ok(());
            }
        };
    let initial_body = req_buf[header_end + 4..].to_vec();

    // If the upstream local service is unreachable (or relay fails), drop the TCP socket without
    // writing an HTTP response so WKWebView/WebView2 surfaces a real navigation error (onError).
    let mut upstream = open_target_stream(slot, dial_host, target_port).await?;
    upstream.write_all(&rewritten_head).await?;

    if is_ws {
        if !initial_body.is_empty() {
            upstream.write_all(&initial_body).await?;
        }
        // Read upstream handshake response header first.
        let mut resp_buf = Vec::with_capacity(1024);
        let resp_end = loop {
            if let Some(pos) = find_header_end(&resp_buf) {
                break pos;
            }
            if resp_buf.len() >= MAX_HTTP_HEADER_BYTES {
                return Err("ws_response_headers_too_large".to_owned());
            }
            let Some(data) = upstream.read_chunk().await else {
                return Err("ws_upstream_closed".to_owned());
            };
            resp_buf.extend_from_slice(&data);
        };
        let resp_head =
            std::str::from_utf8(&resp_buf[..resp_end]).map_err(|_| "invalid_resp_utf8".to_owned())?;
        let (rewritten_resp, status) = rewrite_response_head(resp_head, target_port, local_port)?;
        socket
            .write_all(&rewritten_resp)
            .await
            .map_err(|_| "client_write_error".to_owned())?;
        let trailing = resp_buf[resp_end + 4..].to_vec();
        if !trailing.is_empty() {
            socket
                .write_all(&trailing)
                .await
                .map_err(|_| "client_write_error".to_owned())?;
        }
        if status == 101 {
            return pump_raw_tcp(socket, upstream, Vec::new()).await;
        }
        while let Some(data) = upstream.read_chunk().await {
            if socket.write_all(&data).await.is_err() {
                break;
            }
        }
        let _ = socket.shutdown().await;
        return Ok(());
    }

    if is_chunked {
        forward_chunked_request_body(&mut socket, &mut upstream, initial_body).await?;
    } else if let Some(expected_len) = content_length
        && expected_len > 0
    {
        let mut remaining = expected_len;
        if !initial_body.is_empty() {
            let take = initial_body.len().min(remaining);
            upstream.write_all(&initial_body[..take]).await?;
            remaining -= take;
        }
        let mut body_buf = [0u8; 16 * 1024];
        while remaining > 0 {
            let to_read = remaining.min(body_buf.len());
            let n = socket
                .read(&mut body_buf[..to_read])
                .await
                .map_err(|_| "client_read_error".to_owned())?;
            if n == 0 {
                return Err("unexpected_eof_body".to_owned());
            }
            upstream.write_all(&body_buf[..n]).await?;
            remaining -= n;
        }
    }

    let mut resp_buf = Vec::with_capacity(4096);
    let resp_end = loop {
        if let Some(pos) = find_header_end(&resp_buf) {
            break pos;
        }
        if resp_buf.len() >= MAX_HTTP_HEADER_BYTES {
            return Err("response_headers_too_large".to_owned());
        }
        let Some(data) = upstream.read_chunk().await else {
            return Err("upstream_eof_before_headers".to_owned());
        };
        resp_buf.extend_from_slice(&data);
    };

    let resp_head =
        std::str::from_utf8(&resp_buf[..resp_end]).map_err(|_| "invalid_resp_utf8".to_owned())?;
    let (rewritten_resp, _status) = rewrite_response_head(resp_head, target_port, local_port)?;
    socket
        .write_all(&rewritten_resp)
        .await
        .map_err(|_| "client_write_error".to_owned())?;
    let trailing = &resp_buf[resp_end + 4..];
    if !trailing.is_empty() {
        socket
            .write_all(trailing)
            .await
            .map_err(|_| "client_write_error".to_owned())?;
    }

    while let Some(data) = upstream.read_chunk().await {
        if socket.write_all(&data).await.is_err() {
            break;
        }
    }
    let _ = socket.shutdown().await;
    Ok(())
}

async fn pump_raw_tcp(
    socket: TcpStream,
    mut upstream: GuiNetworkStream,
    initial_client_bytes: Vec<u8>,
) -> Result<(), String> {
    if !initial_client_bytes.is_empty() {
        upstream.write_all(&initial_client_bytes).await?;
    }
    let (mut client_read, mut client_write) = socket.into_split();
    let mut client_buf = [0u8; 16 * 1024];
    let mut client_eof = false;
    let mut upstream_eof = false;

    while !client_eof || !upstream_eof {
        tokio::select! {
            res = client_read.read(&mut client_buf), if !client_eof => {
                match res {
                    Ok(0) => {
                        client_eof = true;
                        upstream.send_fin();
                    }
                    Ok(n) => {
                        if upstream.write_all(&client_buf[..n]).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            chunk = upstream.read_chunk(), if !upstream_eof => {
                match chunk {
                    Some(bytes) => {
                        if client_write.write_all(&bytes).await.is_err() {
                            break;
                        }
                    }
                    None => {
                        upstream_eof = true;
                        let _ = client_write.shutdown().await;
                    }
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_normalizes_loopback_targets() {
        let ip = parse_loopback_target("http://127.0.0.1:4173/en/?q=1#top").unwrap();
        assert_eq!(ip.scheme, "http");
        assert_eq!(ip.dial_host, "127.0.0.1");
        assert_eq!(ip.port, 4173);
        assert_eq!(ip.upstream_authority, "127.0.0.1:4173");
        assert_eq!(ip.target_origin, "http://127.0.0.1:4173");
        assert_eq!(ip.suffix, "/en/?q=1#top");

        let zero = parse_loopback_target("http://0.0.0.0:3000").unwrap();
        assert_eq!(zero.dial_host, "127.0.0.1");
        assert_eq!(zero.upstream_authority, "127.0.0.1:3000");
        assert_eq!(zero.suffix, "/");

        let v6 = parse_loopback_target("http://[::1]:5173/docs/").unwrap();
        assert_eq!(v6.dial_host, "::1");
        assert_eq!(v6.upstream_authority, "[::1]:5173");

        assert!(parse_loopback_target("https://example.com/").is_err());
        assert!(parse_loopback_target("http://user:pass@127.0.0.1:4173/").is_err());
        assert!(parse_loopback_target("javascript:alert(1)").is_err());
    }

    #[test]
    fn classifies_local_vs_remote_connections() {
        let local = SavedConnection {
            id: "local".to_owned(),
            label: "Local".to_owned(),
            url: "http://127.0.0.1:56651".to_owned(),
            token: String::new(),
            last_used_at: 0.0,
            relay: None,
            ssh_host_id: None,
            editor_version: None,
            authorization_id: None,
            transport_id: None,
        };
        assert!(is_local_machine_connection(&local, None));
        assert!(!is_local_machine_connection(
            &local,
            Some(&RemoteTarget {
                host_id: "h1".to_owned(),
                instance_id: "i1".to_owned(),
                scope_generation: None,
            })
        ));

        let mut ssh = local.clone();
        ssh.id = "ssh:box".to_owned();
        ssh.ssh_host_id = Some("box".to_owned());
        assert!(!is_local_machine_connection(&ssh, None));

        let mut lan = local.clone();
        lan.id = "lan:box".to_owned();
        lan.url = "http://192.168.1.20:3000".to_owned();
        assert!(!is_local_machine_connection(&lan, None));
    }

    #[test]
    fn rewrites_request_headers_and_response_redirects() {
        let raw = "GET /docs/?a=1 HTTP/1.1\r\nHost: 127.0.0.1:54321\r\nOrigin: http://127.0.0.1:54321\r\nReferer: http://127.0.0.1:54321/en/\r\nCookie: sid=abc\r\nConnection: keep-alive";
        let (out, is_ws, cl, chunked) = rewrite_request_head(raw, 54321, "127.0.0.1:4173").unwrap();
        let out_str = String::from_utf8(out).unwrap();
        assert!(!is_ws);
        assert_eq!(cl, None);
        assert!(!chunked);
        assert!(out_str.contains("Host: 127.0.0.1:4173\r\n"));
        assert!(out_str.contains("Origin: http://127.0.0.1:4173\r\n"));
        assert!(out_str.contains("Referer: http://127.0.0.1:4173/en/\r\n"));
        assert!(out_str.contains("Cookie: sid=abc\r\n"));
        assert!(out_str.contains("Connection: close\r\n"));

        // Reject hostile Host or Origin
        assert_eq!(
            rewrite_request_head("GET / HTTP/1.1\r\nHost: evil.example", 54321, "127.0.0.1:4173")
                .unwrap_err(),
            403
        );
        assert_eq!(
            rewrite_request_head(
                "GET / HTTP/1.1\r\nHost: 127.0.0.1:54321\r\nOrigin: https://evil.example",
                54321,
                "127.0.0.1:4173"
            )
            .unwrap_err(),
            403
        );

        let resp_raw = "HTTP/1.1 302 Found\r\nLocation: http://localhost:4173/en/?ok=1\r\nSet-Cookie: theme=dark; Path=/\r\nConnection: keep-alive";
        let (resp_out, code) = rewrite_response_head(resp_raw, 4173, 54321).unwrap();
        assert_eq!(code, 302);
        let resp_str = String::from_utf8(resp_out).unwrap();
        assert!(resp_str.contains("Location: http://127.0.0.1:54321/en/?ok=1\r\n"));
        assert!(resp_str.contains("Set-Cookie: theme=dark; Path=/\r\n"));
        assert!(resp_str.contains("Connection: close\r\n"));
    }

    #[tokio::test]
    async fn end_to_end_http_large_body_and_websocket_over_gui_network_protocol() {
        // 1. Start a mock upstream HTTP + WS server on loopback (simulating remote 127.0.0.1:4173).
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let large_payload = vec![b'Z'; 300 * 1024]; // > 2 * 128 KiB window to prove credit flow control!
        let large_clone = large_payload.clone();
        let upstream_task = tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = upstream_listener.accept().await else {
                    break;
                };
                let large = large_clone.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let Ok(n) = s.read(&mut buf).await else { return };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("GET /large ") {
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            large.len()
                        );
                        let _ = s.write_all(head.as_bytes()).await;
                        let _ = s.write_all(&large).await;
                    } else if req.starts_with("GET /redir ") {
                        let head = format!(
                            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{upstream_port}/en/\r\nSet-Cookie: a=1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        );
                        let _ = s.write_all(head.as_bytes()).await;
                    } else if req.starts_with("GET /ws ") {
                        let head = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: dummy\r\n\r\n";
                        let _ = s.write_all(head.as_bytes()).await;
                        let mut echo = [0u8; 64];
                        if let Ok(m) = s.read(&mut echo).await
                            && m > 0
                        {
                            let _ = s.write_all(&echo[..m]).await;
                        }
                    } else {
                        let body = format!("host={}", req.lines().find(|l| l.starts_with("Host:")).unwrap_or(""));
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = s.write_all(head.as_bytes()).await;
                    }
                });
            }
        });

        // 2. Wire an in-process mock gui-network v1 server enforcing credit window.
        let (c2s_tx, mut c2s_rx) = mpsc::unbounded_channel::<OutboundWsMsg>();
        let (s2c_tx, s2c_rx) = mpsc::unbounded_channel::<InboundWsMsg>();
        let _ = s2c_tx.send(InboundWsMsg::Text(
            json!({ "type": "ready", "version": 1, "chunk": DEFAULT_CHUNK_BYTES, "window": DEFAULT_WINDOW_BYTES, "streams": 32 }).to_string(),
        ));

        let server_task = tokio::spawn(async move {
            struct MockStream {
                write_tx: mpsc::UnboundedSender<Vec<u8>>,
                credit: Arc<AsyncMutex<usize>>,
                credit_notify: Arc<Notify>,
            }
            let mut active: HashMap<u32, MockStream> = HashMap::new();
            while let Some(msg) = c2s_rx.recv().await {
                match msg {
                    OutboundWsMsg::Text(text) => {
                        let val: Value = serde_json::from_str(&text).unwrap();
                        let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
                        if kind == "ping" {
                            let _ = s2c_tx.send(InboundWsMsg::Text(r#"{"type":"pong"}"#.to_owned()));
                            continue;
                        }
                        let id = val.get("id").and_then(Value::as_u64).unwrap_or(0) as u32;
                        match kind {
                            "open" => {
                                let host = val.get("hostname").and_then(Value::as_str).unwrap();
                                let port = val.get("port").and_then(Value::as_u64).unwrap() as u16;
                                let tcp = TcpStream::connect((host, port)).await.unwrap();
                                let (mut rd, mut wr) = tcp.into_split();
                                let (wtx, mut wrx) = mpsc::unbounded_channel::<Vec<u8>>();
                                let credit = Arc::new(AsyncMutex::new(DEFAULT_WINDOW_BYTES));
                                let notify = Arc::new(Notify::new());
                                let s2c_w = s2c_tx.clone();
                                tokio::spawn(async move {
                                    while let Some(bytes) = wrx.recv().await {
                                        if bytes.is_empty() {
                                            let _ = wr.shutdown().await;
                                            break;
                                        }
                                        if wr.write_all(&bytes).await.is_err() {
                                            break;
                                        }
                                        let _ = s2c_w.send(InboundWsMsg::Text(
                                            json!({ "type": "credit", "id": id, "bytes": bytes.len() }).to_string(),
                                        ));
                                    }
                                });
                                let credit_r = Arc::clone(&credit);
                                let notify_r = Arc::clone(&notify);
                                let s2c_r = s2c_tx.clone();
                                tokio::spawn(async move {
                                    let mut rbuf = vec![0u8; DEFAULT_CHUNK_BYTES];
                                    loop {
                                        let avail = loop {
                                            let c = *credit_r.lock().await;
                                            if c > 0 {
                                                break c;
                                            }
                                            notify_r.notified().await;
                                        };
                                        let to_read = avail.min(DEFAULT_CHUNK_BYTES);
                                        match rd.read(&mut rbuf[..to_read]).await {
                                            Ok(0) => {
                                                let _ = s2c_r.send(InboundWsMsg::Text(
                                                    json!({ "type": "fin", "id": id }).to_string(),
                                                ));
                                                break;
                                            }
                                            Ok(n) => {
                                                *credit_r.lock().await -= n;
                                                let mut frame = Vec::with_capacity(4 + n);
                                                frame.extend_from_slice(&id.to_be_bytes());
                                                frame.extend_from_slice(&rbuf[..n]);
                                                let _ = s2c_r.send(InboundWsMsg::Binary(frame));
                                            }
                                            Err(_) => {
                                                let _ = s2c_r.send(InboundWsMsg::Text(
                                                    json!({ "type": "close", "id": id }).to_string(),
                                                ));
                                                break;
                                            }
                                        }
                                    }
                                });
                                active.insert(
                                    id,
                                    MockStream {
                                        write_tx: wtx,
                                        credit,
                                        credit_notify: notify,
                                    },
                                );
                                let _ = s2c_tx.send(InboundWsMsg::Text(
                                    json!({ "type": "opened", "id": id, "credit": DEFAULT_WINDOW_BYTES }).to_string(),
                                ));
                            }
                            "credit" => {
                                if let Some(st) = active.get(&id) {
                                    let b = val.get("bytes").and_then(Value::as_u64).unwrap() as usize;
                                    let mut c = st.credit.lock().await;
                                    assert!(*c + b <= DEFAULT_WINDOW_BYTES);
                                    *c += b;
                                    st.credit_notify.notify_waiters();
                                }
                            }
                            "fin" => {
                                if let Some(st) = active.get(&id) {
                                    let _ = st.write_tx.send(Vec::new());
                                }
                            }
                            "close" => {
                                active.remove(&id);
                            }
                            _ => {}
                        }
                    }
                    OutboundWsMsg::Binary(frame) => {
                        let id = u32::from_be_bytes([frame[0], frame[1], frame[2], frame[3]]);
                        if let Some(st) = active.get(&id) {
                            let _ = st.write_tx.send(frame[4..].to_vec());
                        }
                    }
                    OutboundWsMsg::Close => break,
                }
            }
        });

        let session = GuiNetworkSession::from_channels(c2s_tx, s2c_rx).await.unwrap();
        let slot = Arc::new(SessionSlot {
            conn: SavedConnection {
                id: "relay:test".to_owned(),
                label: "Test".to_owned(),
                url: "wss://relay.invalid".to_owned(),
                token: "tok".to_owned(),
                last_used_at: 0.0,
                relay: None,
                ssh_host_id: None,
                editor_version: None,
                authorization_id: None,
                transport_id: None,
            },
            tunnel: None,
            remote: None,
            active: AsyncMutex::new(Some(session)),
        });

        // WebView2 sends a SOCKS5 CONNECT before HTTP, TLS or WebSocket traffic.
        let socks = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut client = TcpStream::connect(socks.local_addr().unwrap()).await.unwrap();
        let (socket, _) = socks.accept().await.unwrap();
        let target = slot.clone();
        let task = tokio::spawn(async move { serve_gui_socks(socket, &target).await });
        client.write_all(&[5, 1, 0]).await.unwrap();
        let mut choice = [0; 2];
        client.read_exact(&mut choice).await.unwrap();
        assert_eq!(choice, [5, 0]);
        client.write_all(b"\x05\x01\x00\x03\x09127.0.0.1").await.unwrap();
        client.write_all(&upstream_port.to_be_bytes()).await.unwrap();
        let mut reply = [0; 10];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply[..2], &[5, 0]);
        client.write_all(b"GET / HTTP/1.1\r\nHost: plugin.test\r\n\r\n").await.unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).await.unwrap();
        assert!(response.contains("host=Host: plugin.test"));
        drop(client);
        task.await.unwrap().unwrap();

        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_port = proxy_listener.local_addr().unwrap().port();
        let upstream_auth = format!("127.0.0.1:{upstream_port}");
        let proxy_task = spawn_listener_task(
            &Handle::current(),
            proxy_listener,
            proxy_port,
            "http".to_owned(),
            "127.0.0.1".to_owned(),
            upstream_port,
            upstream_auth.clone(),
            slot,
        );

        // Test A: Host header rewrite
        {
            let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
            let req = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\n\r\n");
            client.write_all(req.as_bytes()).await.unwrap();
            let mut resp = Vec::new();
            client.read_to_end(&mut resp).await.unwrap();
            let text = String::from_utf8_lossy(&resp);
            assert!(text.contains(&format!("host=Host: {upstream_auth}")), "{text}");
        }

        // Test B: Redirect Location rewrite + Set-Cookie preservation
        {
            let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
            let req = format!("GET /redir HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\n\r\n");
            client.write_all(req.as_bytes()).await.unwrap();
            let mut resp = Vec::new();
            client.read_to_end(&mut resp).await.unwrap();
            let text = String::from_utf8_lossy(&resp);
            assert!(text.contains(&format!("Location: http://127.0.0.1:{proxy_port}/en/")), "{text}");
            assert!(text.contains("Set-Cookie: a=1"), "{text}");
        }

        // Test C: Large body > 2x credit window (300 KiB)
        {
            let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
            let req = format!("GET /large HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\n\r\n");
            client.write_all(req.as_bytes()).await.unwrap();
            let mut resp = Vec::new();
            client.read_to_end(&mut resp).await.unwrap();
            let split = find_header_end(&resp).unwrap();
            assert_eq!(&resp[split + 4..], large_payload.as_slice());
        }

        // Test D: WebSocket 101 bidirectional echo
        {
            let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
            let req = format!(
                "GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: abc\r\nSec-WebSocket-Version: 13\r\n\r\n"
            );
            client.write_all(req.as_bytes()).await.unwrap();
            let mut head = vec![0u8; 256];
            let n = client.read(&mut head).await.unwrap();
            assert!(String::from_utf8_lossy(&head[..n]).starts_with("HTTP/1.1 101"));
            client.write_all(b"ping-hmr").await.unwrap();
            let mut echoed = [0u8; 8];
            client.read_exact(&mut echoed).await.unwrap();
            assert_eq!(&echoed, b"ping-hmr");
        }

        proxy_task.abort();
        server_task.abort();
        upstream_task.abort();
    }

    #[tokio::test]
    async fn browser_proxy_manager_resolves_direct_for_local_and_proxies_for_remote_ws() {
        let manager = BrowserProxyManager::new();
        let local_conn = SavedConnection {
            id: "local".to_owned(),
            label: "Local".to_owned(),
            url: "http://127.0.0.1:56651".to_owned(),
            token: String::new(),
            last_used_at: 0.0,
            relay: None,
            ssh_host_id: None,
            editor_version: None,
            authorization_id: None,
            transport_id: None,
        };
        let direct = manager
            .resolve(
                &Handle::current(),
                "tab-1",
                local_conn,
                None,
                None,
                "http://127.0.0.1:4173/docs/",
            )
            .await
            .unwrap();
        assert_eq!(direct.mode, "direct");
        assert_eq!(direct.proxy_url, "http://127.0.0.1:4173/docs/");
        assert_eq!(direct.proxy_origin, None);

        // Verify direct-URL remote host (e.g. LAN/SSH) resolves via /auth/url-token + /api/gui-network/ws
        // and releases cleanly when owner disconnects.
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let upstream_task = tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = upstream_listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let _ = s.read(&mut buf).await;
                    let body = b"<h1>Yuri Site Preview</h1>";
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = s.write_all(head.as_bytes()).await;
                    let _ = s.write_all(body).await;
                });
            }
        });

        let gateway_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gateway_port = gateway_listener.local_addr().unwrap().port();
        let gateway_task = tokio::spawn(async move {
            loop {
                let Ok((mut tcp, _)) = gateway_listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut peek_buf = [0u8; 2048];
                    let Ok(n) = tcp.peek(&mut peek_buf).await else { return };
                    let req = String::from_utf8_lossy(&peek_buf[..n]);
                    if req.starts_with("POST /auth/url-token ") {
                        let mut sink_buf = vec![0u8; n];
                        let _ = tcp.read(&mut sink_buf).await;
                        let body = r#"{"token":"yuri_url_test_tok"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = tcp.write_all(resp.as_bytes()).await;
                        return;
                    }
                    if req.starts_with("GET /api/gui-network/ws?yuri_url_token=yuri_url_test_tok ") {
                        let Ok(ws) = tokio_tungstenite::accept_async(tcp).await else { return };
                        let (mut ws_tx, mut ws_rx) = ws.split();
                        let _ = ws_tx
                            .send(Message::Text(
                                json!({ "type": "ready", "version": 1, "chunk": 16384, "window": 131072, "streams": 32 })
                                    .to_string()
                                    .into(),
                            ))
                            .await;
                        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Message>();
                        let writer = tokio::spawn(async move {
                            while let Some(m) = out_rx.recv().await {
                                if ws_tx.send(m).await.is_err() {
                                    break;
                                }
                            }
                        });
                        let mut streams: HashMap<u32, mpsc::UnboundedSender<Vec<u8>>> = HashMap::new();
                        while let Some(Ok(msg)) = ws_rx.next().await {
                            match msg {
                                Message::Text(t) => {
                                    let val: Value = serde_json::from_str(&t).unwrap_or(Value::Null);
                                    let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
                                    let id = val.get("id").and_then(Value::as_u64).unwrap_or(0) as u32;
                                    if kind == "open" {
                                        let host = val.get("hostname").and_then(Value::as_str).unwrap_or("127.0.0.1");
                                        let port = val.get("port").and_then(Value::as_u64).unwrap_or(0) as u16;
                                        if let Ok(up) = TcpStream::connect((host, port)).await {
                                            let (mut rd, mut wr) = up.into_split();
                                            let (wtx, mut wrx) = mpsc::unbounded_channel::<Vec<u8>>();
                                            let out_w = out_tx.clone();
                                            tokio::spawn(async move {
                                                while let Some(b) = wrx.recv().await {
                                                    if wr.write_all(&b).await.is_err() {
                                                        break;
                                                    }
                                                    let _ = out_w.send(Message::Text(
                                                        json!({ "type": "credit", "id": id, "bytes": b.len() }).to_string().into(),
                                                    ));
                                                }
                                            });
                                            let out_r = out_tx.clone();
                                            tokio::spawn(async move {
                                                let mut rbuf = [0u8; 16384];
                                                loop {
                                                    match rd.read(&mut rbuf).await {
                                                        Ok(0) => {
                                                            let _ = out_r.send(Message::Text(json!({ "type": "fin", "id": id }).to_string().into()));
                                                            break;
                                                        }
                                                        Ok(rn) => {
                                                            let mut frame = Vec::with_capacity(4 + rn);
                                                            frame.extend_from_slice(&id.to_be_bytes());
                                                            frame.extend_from_slice(&rbuf[..rn]);
                                                            let _ = out_r.send(Message::Binary(frame.into()));
                                                        }
                                                        Err(_) => break,
                                                    }
                                                }
                                            });
                                            streams.insert(id, wtx);
                                            let _ = out_tx.send(Message::Text(
                                                json!({ "type": "opened", "id": id, "credit": 131072 }).to_string().into(),
                                            ));
                                        }
                                    } else if kind == "close" {
                                        streams.remove(&id);
                                    }
                                }
                                Message::Binary(b) if b.len() > 4 => {
                                    let id = u32::from_be_bytes([b[0], b[1], b[2], b[3]]);
                                    if let Some(tx) = streams.get(&id) {
                                        let _ = tx.send(b[4..].to_vec());
                                    }
                                }
                                _ => {}
                            }
                        }
                        writer.abort();
                    }
                });
            }
        });

        let ssh_conn = SavedConnection {
            id: "ssh:devbox".to_owned(),
            label: "DevBox".to_owned(),
            url: format!("http://127.0.0.1:{gateway_port}"),
            token: "paired_secret".to_owned(),
            last_used_at: 0.0,
            relay: None,
            ssh_host_id: Some("devbox".to_owned()),
            editor_version: None,
            authorization_id: None,
            transport_id: None,
        };
        let socks = GuiSocks::bind(&Handle::current(), ssh_conn.clone(), None, None).unwrap();
        let mut plugin = TcpStream::connect(("127.0.0.1", socks.port)).await.unwrap();
        plugin.write_all(&[5, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1]).await.unwrap();
        plugin.write_all(&upstream_port.to_be_bytes()).await.unwrap();
        let mut handshake = [0; 12];
        plugin.read_exact(&mut handshake).await.unwrap();
        assert_eq!(&handshake[..4], &[5, 0, 5, 0]);
        plugin.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n").await.unwrap();
        let mut page = String::new();
        plugin.read_to_string(&mut page).await.unwrap();
        assert!(page.contains("Yuri Site Preview"));
        let mut incomplete = TcpStream::connect(("127.0.0.1", socks.port)).await.unwrap();
        incomplete.write_all(&[5, 1, 0]).await.unwrap();
        incomplete.read_exact(&mut handshake[..2]).await.unwrap();
        drop(socks);
        assert_eq!(tokio::time::timeout(Duration::from_secs(1), incomplete.read(&mut handshake)).await.unwrap().unwrap(), 0);

        let resolved = manager
            .resolve(
                &Handle::current(),
                "tab-ssh",
                ssh_conn,
                None,
                None,
                &format!("http://127.0.0.1:{upstream_port}/en/"),
            )
            .await
            .unwrap();
        assert_eq!(resolved.mode, "proxy");
        let proxy_origin = resolved.proxy_origin.clone().unwrap();
        assert!(resolved.proxy_url.ends_with("/en/"));
        let parsed = Url::parse(&resolved.proxy_url).unwrap();
        let proxy_port = parsed.port().unwrap();

        let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
        let req = format!("GET /en/ HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\n\r\n");
        client.write_all(req.as_bytes()).await.unwrap();
        let mut resp = Vec::new();
        client.read_to_end(&mut resp).await.unwrap();
        assert!(
            String::from_utf8_lossy(&resp).contains("<h1>Yuri Site Preview</h1>"),
            "unexpected proxy response: {}",
            String::from_utf8_lossy(&resp)
        );
        assert!(proxy_origin.starts_with("http://127.0.0.1:"));

        // Release owner cleans up listener and session.
        manager.release("tab-ssh").await;
        {
            let guard = manager.inner.lock().await;
            assert!(guard.listeners.is_empty());
            assert!(guard.sessions.is_empty());
        }

        gateway_task.abort();
        upstream_task.abort();
    }

    #[tokio::test]
    #[ignore = "Requires live Gateway + Relay fixture via YURI_E2E_RELAY_JSON"]
    async fn real_gateway_e2ee_relay_browser_proxy_e2e() {
        let raw = std::env::var("YURI_E2E_RELAY_JSON").expect("YURI_E2E_RELAY_JSON required");
        let cfg: Value = serde_json::from_str(&raw).expect("valid YURI_E2E_RELAY_JSON");
        let relay_url = cfg["relayUrl"].as_str().unwrap().to_owned();
        let server_id = cfg["serverId"].as_str().unwrap().to_owned();
        let token = cfg["token"].as_str().unwrap().to_owned();
        let target_url = cfg["targetUrl"].as_str().unwrap().to_owned();
        let mut jwk = HashMap::new();
        for (k, v) in cfg["hostEncPubJwk"].as_object().unwrap() {
            if let Some(s) = v.as_str() {
                jwk.insert(k.clone(), s.to_owned());
            }
        }
        let relay_cfg = crate::store::RelayConfiguration {
            relay_url: relay_url.clone(),
            server_id,
            host_enc_pub_jwk: jwk,
        };
        let tunnel = RelayTunnel::new(relay_cfg.clone());
        let conn = SavedConnection {
            id: "relay:e2e".to_owned(),
            label: "Relay E2E".to_owned(),
            url: relay_url,
            token,
            last_used_at: 0.0,
            relay: Some(relay_cfg),
            ssh_host_id: None,
            editor_version: None,
            authorization_id: None,
            transport_id: None,
        };
        let manager = BrowserProxyManager::new();
        let resolved = manager
            .resolve(
                &Handle::current(),
                "e2e-owner",
                conn,
                Some(tunnel.clone()),
                None,
                &target_url,
            )
            .await
            .expect("resolve over real E2EE relay");
        assert_eq!(resolved.mode, "proxy");
        let parsed = Url::parse(&resolved.proxy_url).unwrap();
        let proxy_port = parsed.port().unwrap();

        // 1. Fetch root `/`
        {
            let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
            let req = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\n\r\n");
            client.write_all(req.as_bytes()).await.unwrap();
            let mut resp = Vec::new();
            client.read_to_end(&mut resp).await.unwrap();
            let text = String::from_utf8_lossy(&resp);
            assert!(text.contains("YURI_E2E_ROOT_OK"), "root response: {text}");
        }

        // 2. Fetch `/en/` subpage
        {
            let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
            let req = format!("GET /en/ HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\n\r\n");
            client.write_all(req.as_bytes()).await.unwrap();
            let mut resp = Vec::new();
            client.read_to_end(&mut resp).await.unwrap();
            let text = String::from_utf8_lossy(&resp);
            assert!(text.contains("YURI_E2E_EN_OK"), "en response: {text}");
        }

        // 3. Verify 302 Location rewrite + Set-Cookie preservation
        {
            let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
            let req = format!("GET /redir HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\n\r\n");
            client.write_all(req.as_bytes()).await.unwrap();
            let mut resp = Vec::new();
            client.read_to_end(&mut resp).await.unwrap();
            let text = String::from_utf8_lossy(&resp);
            assert!(
                text.contains(&format!("Location: http://127.0.0.1:{proxy_port}/docs/")),
                "redir response: {text}"
            );
            assert!(
                text.to_ascii_lowercase().contains("set-cookie: lang=zh"),
                "cookie missing: {text}"
            );
        }

        // 4. Verify large body > 256 KiB across real E2EE Relay + real Gateway gui-network credit window
        {
            let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
            let req = format!("GET /large HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\n\r\n");
            client.write_all(req.as_bytes()).await.unwrap();
            let mut resp = Vec::new();
            client.read_to_end(&mut resp).await.unwrap();
            let split = find_header_end(&resp).expect("header end");
            assert_eq!(resp[split + 4..].len(), 300 * 1024);
            assert!(resp[split + 4..].iter().all(|&b| b == b'Q'));
        }

        manager.release("e2e-owner").await;
        tunnel.close().await;
    }
}
