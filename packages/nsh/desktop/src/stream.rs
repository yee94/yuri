use std::collections::HashMap;
use std::io::Read;
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use nsh_engine::HostChannel;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use crate::relay::{
    RelayTunnel, RelayWsMessage, TunnelInner, release_relay_ws, send_relay_ws_binary,
    send_relay_ws_text,
};
use crate::resources::remote_headers_and_prefix;
use crate::store::SavedConnection;

pub struct SseParser {
    line: Vec<u8>,
    event_lines: Vec<String>,
    prev_cr: bool,
    first_line: bool,
}

impl SseParser {
    pub fn new() -> Self {
        Self {
            line: Vec::new(),
            event_lines: Vec::new(),
            prev_cr: false,
            first_line: true,
        }
    }

    pub fn push(&mut self, bytes: &[u8], mut emit: impl FnMut(String)) {
        for &b in bytes {
            if self.prev_cr && b == b'\n' {
                self.prev_cr = false;
                continue;
            }
            self.prev_cr = false;
            if b == b'\n' || b == b'\r' {
                self.prev_cr = b == b'\r';
                let mut text = String::from_utf8_lossy(&self.line).into_owned();
                self.line.clear();
                if self.first_line {
                    self.first_line = false;
                    if let Some(stripped) = text.strip_prefix('\u{feff}') {
                        text = stripped.to_owned();
                    }
                }
                if text.is_empty() {
                    if !self.event_lines.is_empty() {
                        let data = self.event_lines.join("\n");
                        self.event_lines.clear();
                        if !data.is_empty() {
                            emit(data);
                        }
                    }
                } else if let Some(rest) = text.strip_prefix("data:") {
                    let content = rest.strip_prefix(' ').unwrap_or(rest);
                    self.event_lines.push(content.to_owned());
                }
            } else if self.line.len() < 2_000_000 {
                self.line.push(b);
            }
        }
    }
}

const SSE_REMOTE_READ_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

fn build_sse_agent() -> Arc<ureq::Agent> {
    let config = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_connect(Some(Duration::from_secs(10)))
        .build();
    Arc::new(config.into())
}

fn sse_agent_slot() -> &'static RwLock<Arc<ureq::Agent>> {
    static AGENT: OnceLock<RwLock<Arc<ureq::Agent>>> = OnceLock::new();
    AGENT.get_or_init(|| RwLock::new(build_sse_agent()))
}

fn shared_sse_agent() -> Arc<ureq::Agent> {
    sse_agent_slot()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

pub fn reset_shared_sse_agent() {
    let mut guard = sse_agent_slot()
        .write()
        .unwrap_or_else(|e| e.into_inner());
    *guard = build_sse_agent();
}

fn is_urgent_sse_payload(data: &str) -> bool {
    data.contains("\"session.error\"")
        || data.contains("\"permission.")
        || data.contains("\"question.")
        || data.contains("\"form.")
}

fn coalesce_tip_kind(data: &str) -> Option<&'static str> {
    if data.contains("\"yuri:session-index-changed\"") {
        Some("session-index")
    } else if data.contains("\"yuri:session-unread-changed\"") {
        Some("session-unread")
    } else {
        None
    }
}

fn push_coalesced_sse(batch: &mut Vec<String>, data: String) {
    if let Some(kind) = coalesce_tip_kind(&data)
        && let Some(pos) = batch.iter().rposition(|item| coalesce_tip_kind(item) == Some(kind))
    {
        batch[pos] = data;
        return;
    }
    batch.push(data);
}

pub fn spawn_event_stream(
    rt: tokio::runtime::Handle,
    host: HostChannel,
    connection: SavedConnection,
    relay: Option<RelayTunnel>,
    path: String,
    key: String,
    expected_host: Value,
    owner_id: Option<String>,
) -> tokio::task::JoinHandle<()> {
    rt.spawn(async move {
        let mut backoff_ms: u64 = 400;
        loop {
            let send_reconnected = || {
                let mut msg = json!({
                    "type": "reconnected",
                    "key": key,
                    "expectedHost": expected_host,
                });
                if let Some(ref oid) = owner_id
                    && let Some(obj) = msg.as_object_mut()
                {
                    obj.insert("ownerID".into(), json!(oid));
                }
                let _ = host.send("runtime.event", msg);
            };
            let flush_batch = |batch: &mut Vec<String>| {
                if batch.is_empty() {
                    return;
                }
                if batch.len() == 1 {
                    let data = batch.pop().unwrap_or_default();
                    let mut msg = json!({
                        "data": data,
                        "key": key,
                        "expectedHost": expected_host,
                    });
                    if let Some(ref oid) = owner_id
                        && let Some(obj) = msg.as_object_mut()
                    {
                        obj.insert("ownerID".into(), json!(oid));
                    }
                    let _ = host.send("runtime.event", msg);
                } else {
                    let items: Vec<String> = std::mem::take(batch);
                    let mut msg = json!({
                        "items": items,
                        "key": key,
                        "expectedHost": expected_host,
                    });
                    if let Some(ref oid) = owner_id
                        && let Some(obj) = msg.as_object_mut()
                    {
                        obj.insert("ownerID".into(), json!(oid));
                    }
                    let _ = host.send("runtime.events", msg);
                }
            };

            let result: Result<(), &'static str> = if let Some(ref tunnel) = relay {
                let mut headers = HashMap::new();
                headers.insert("accept".into(), "text/event-stream".into());
                if !connection.token.is_empty() {
                    headers.insert(
                        "authorization".into(),
                        format!("Bearer {}", connection.token),
                    );
                }
                match tunnel.open_sse(&path, headers).await {
                    Ok((head_rx, mut chunks, done_rx, _lease)) => {
                        match tokio::time::timeout(Duration::from_secs(15), head_rx).await {
                            Ok(Ok(200)) => {
                                send_reconnected();
                                backoff_ms = 400;
                                let mut parser = SseParser::new();
                                let is_global_stream = key.starts_with("global");
                                let max_batch = if is_global_stream { 128 } else { 64 };
                                let flush_interval = Duration::from_millis(if is_global_stream { 50 } else { 24 });
                                let mut batch: Vec<String> = Vec::with_capacity(max_batch);
                                let mut flush_tick = tokio::time::interval(flush_interval);
                                flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                                loop {
                                    tokio::select! {
                                        maybe_chunk = chunks.recv() => {
                                            let Some(chunk) = maybe_chunk else { break; };
                                            let mut urgent = false;
                                            parser.push(&chunk, |data| {
                                                if is_urgent_sse_payload(&data) {
                                                    urgent = true;
                                                }
                                                push_coalesced_sse(&mut batch, data);
                                            });
                                            if urgent || batch.len() >= max_batch {
                                                flush_batch(&mut batch);
                                            }
                                        }
                                        _ = flush_tick.tick(), if !batch.is_empty() => {
                                            flush_batch(&mut batch);
                                        }
                                    }
                                }
                                flush_batch(&mut batch);
                                match done_rx.await {
                                    Ok(Ok(resp)) if resp.status == 401 || resp.status == 403 => {
                                        Err("unauthorized")
                                    }
                                    _ => Ok(()),
                                }
                            }
                            Ok(Ok(401 | 403)) => Err("unauthorized"),
                            _ => Ok(()),
                        }
                    }
                    Err(err) if err.contains("relay_auth_failed") => Err("relay_auth"),
                    Err(_) => Ok(()),
                }
            } else {
                let full_url = format!("{}{}", connection.url.trim_end_matches('/'), path);
                let token = connection.token.clone();
                let (chunk_tx, mut chunk_rx) = mpsc::channel::<Vec<u8>>(256);
                let (status_tx, status_rx) = tokio::sync::oneshot::channel::<Result<u16, String>>();

                let reader_handle = tokio::task::spawn_blocking(move || {
                    let agent = shared_sse_agent();
                    let mut req = agent.get(&full_url).header("Accept", "text/event-stream");
                    if !token.is_empty() {
                        req = req.header("Authorization", &format!("Bearer {token}"));
                    }
                    match req.call() {
                        Ok(mut resp) => {
                            let code = resp.status().as_u16();
                            let _ = status_tx.send(Ok(code));
                            if code != 200 {
                                return;
                            }
                            let mut reader = resp.body_mut().as_reader();
                            let mut buf = [0u8; 8192];
                            while let Ok(n) = reader.read(&mut buf) {
                                if n == 0 {
                                    break;
                                }
                                if chunk_tx.blocking_send(buf[..n].to_vec()).is_err() {
                                    break;
                                }
                            }
                        }
                        Err(err) => {
                            let _ = status_tx.send(Err(err.to_string()));
                        }
                    }
                });

                match status_rx.await {
                    Ok(Ok(200)) => {
                        send_reconnected();
                        backoff_ms = 400;
                        let mut parser = SseParser::new();
                        let is_global_stream = key.starts_with("global");
                        let max_batch = if is_global_stream { 128 } else { 64 };
                        let flush_interval = Duration::from_millis(if is_global_stream { 50 } else { 24 });
                        let mut batch: Vec<String> = Vec::with_capacity(max_batch);
                        let mut flush_tick = tokio::time::interval(flush_interval);
                        flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                        let is_remote = connection.id != "local";
                        let mut idle_deadline = tokio::time::Instant::now() + SSE_REMOTE_READ_IDLE_TIMEOUT;
                        loop {
                            tokio::select! {
                                maybe_chunk = chunk_rx.recv() => {
                                    let Some(chunk) = maybe_chunk else { break; };
                                    idle_deadline = tokio::time::Instant::now() + SSE_REMOTE_READ_IDLE_TIMEOUT;
                                    let mut urgent = false;
                                    parser.push(&chunk, |data| {
                                        if is_urgent_sse_payload(&data) {
                                            urgent = true;
                                        }
                                        push_coalesced_sse(&mut batch, data);
                                    });
                                    if urgent || batch.len() >= max_batch {
                                        flush_batch(&mut batch);
                                    }
                                }
                                _ = flush_tick.tick(), if !batch.is_empty() => {
                                    flush_batch(&mut batch);
                                }
                                _ = tokio::time::sleep_until(idle_deadline), if is_remote => {
                                    // Half-open TCP after sleep/wake or network switch: gateway sends
                                    // `: heartbeat` every 15s, so 60s of silence means the socket is dead.
                                    break;
                                }
                            }
                        }
                        flush_batch(&mut batch);
                        reader_handle.abort();
                        Ok(())
                    }
                    Ok(Ok(401 | 403)) => {
                        reader_handle.abort();
                        Err("unauthorized")
                    }
                    _ => {
                        reader_handle.abort();
                        Ok(())
                    }
                }
            };

            let mut disc = json!({
                "key": key,
                "expectedHost": expected_host,
            });
            if let Some(ref oid) = owner_id
                && let Some(obj) = disc.as_object_mut()
            {
                obj.insert("ownerID".into(), json!(oid));
            }
            match result {
                Err(reason) => {
                    if let Some(obj) = disc.as_object_mut() {
                        obj.insert("reason".into(), json!(reason));
                    }
                    let _ = host.send("runtime.disconnected", disc);
                    break;
                }
                Ok(()) => {
                    let _ = host.send("runtime.disconnected", disc);
                }
            }

            tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
            backoff_ms = (backoff_ms * 2).min(8_000);
        }
    })
}

fn encode_terminal_control(payload: Value) -> Vec<u8> {
    let json_bytes = payload.to_string().into_bytes();
    let mut out = Vec::with_capacity(1 + json_bytes.len());
    out.push(0x01);
    out.extend_from_slice(&json_bytes);
    out
}

enum TerminalControlFrame {
    Data(String, Option<u64>),
    Event(Value),
    Ignore,
}

fn decode_terminal_control(bytes: &[u8]) -> Option<TerminalControlFrame> {
    if bytes.first().copied() != Some(0x01) {
        return None;
    }
    let parsed = serde_json::from_slice::<Value>(&bytes[1..]).ok()?;
    let tag = parsed.get("t").and_then(Value::as_str)?;
    match tag {
        "d" => {
            let chunk = parsed.get("d").and_then(Value::as_str).unwrap_or("");
            if chunk.is_empty() {
                Some(TerminalControlFrame::Ignore)
            } else {
                Some(TerminalControlFrame::Data(
                    chunk.to_owned(),
                    parsed.get("i").and_then(Value::as_u64),
                ))
            }
        }
        "ok" | "po" => Some(TerminalControlFrame::Ignore),
        "r" | "bok" => Some(TerminalControlFrame::Event(json!({
            "type": "ready",
            "runtime": parsed.get("runtime").and_then(Value::as_str),
            "ptyBackend": parsed.get("ptyBackend").and_then(Value::as_str),
        }))),
        "x" => Some(TerminalControlFrame::Event(json!({
            "type": "exit",
            "exitCode": parsed
                .get("exitCode")
                .or_else(|| parsed.get("c"))
                .and_then(Value::as_i64),
            "signal": parsed.get("signal"),
        }))),
        "e" => Some(TerminalControlFrame::Event(json!({
            "type": "error",
            "code": parsed.get("c").and_then(Value::as_str).unwrap_or("TERMINAL_ERROR"),
            "fatal": parsed.get("f").and_then(Value::as_bool).unwrap_or(false),
            "message": parsed
                .get("m")
                .or_else(|| parsed.get("c"))
                .and_then(Value::as_str)
                .unwrap_or("terminal_error"),
        }))),
        _ => None,
    }
}

pub struct TerminalSession {
    pub tx: mpsc::UnboundedSender<String>,
    pub expected_host_id: String,
    pub task: tokio::task::JoinHandle<()>,
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub(crate) async fn socket_url_token(
    connection: &SavedConnection,
    relay: Option<RelayTunnel>,
    scope: &str,
) -> Result<Option<String>, String> {
    if connection.token.is_empty() {
        return Ok(None);
    }
    let (status, _, _, bytes) = crate::bridge::perform_http_raw(
        connection,
        relay,
        "/auth/url-token",
        "POST",
        Some(json!({"scope": scope}).to_string().into_bytes()),
        HashMap::from([("content-type".to_owned(), "application/json".to_owned())]),
        10,
    )
    .await?;
    match status {
        200 => Ok(serde_json::from_slice::<Value>(&bytes).ok().and_then(|value| {
            value.get("token").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(str::to_owned)
        })),
        401 | 403 => Err(format!("{scope}_url_token_unauthorized")),
        _ => Err(format!("{scope}_url_token_failed")),
    }
}

struct RelayTerminalSocket {
    id: u32,
    inner: Arc<TunnelInner>,
    messages: mpsc::UnboundedReceiver<RelayWsMessage>,
}

impl Drop for RelayTerminalSocket {
    fn drop(&mut self) {
        release_relay_ws(&self.inner, self.id);
    }
}

async fn bind_relay_terminal(
    connection: &SavedConnection,
    tunnel: &RelayTunnel,
    session_id: &str,
    cursor: u64,
    ws_path: &str,
    remote_headers: &HashMap<String, String>,
) -> Result<RelayTerminalSocket, String> {
    let token = socket_url_token(connection, Some(tunnel.clone()), "terminal")
        .await?
        .ok_or_else(|| "terminal_url_token_required".to_owned())?;
    let query = format!("yuri_url_token={token}");
    let (id, inner, messages) = tunnel
        .open_ws_with_headers(ws_path, &query, remote_headers.clone())
        .await?;
    let socket = RelayTerminalSocket {
        id,
        inner,
        messages,
    };
    let bind = encode_terminal_control(json!({ "t": "b", "s": session_id, "r": cursor, "v": 2 }));
    send_relay_ws_binary(&socket.inner, socket.id, &bind)?;
    Ok(socket)
}

fn flush_terminal_output(out: &mut String, mut emit: impl FnMut(Value)) {
    if !out.is_empty() {
        emit(json!({ "type": "data", "data": std::mem::take(out) }));
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_relay_terminal(
    connection: SavedConnection,
    tunnel: RelayTunnel,
    session_id: String,
    ws_path: String,
    remote_headers: HashMap<String, String>,
    initial_socket: RelayTerminalSocket,
    mut input: mpsc::UnboundedReceiver<String>,
    mut emit: impl FnMut(Value),
) {
    let ping = encode_terminal_control(json!({ "t": "p", "v": 2 }));
    let mut cursor = 0;
    let mut retry_delay = Duration::from_millis(400);
    let mut socket = initial_socket;
    let mut out = String::new();
    let mut flush_tick = tokio::time::interval(Duration::from_millis(12));

    loop {
        let mut bound_since = None;
        let bind_timeout = tokio::time::sleep(Duration::from_secs(10));
        tokio::pin!(bind_timeout);
        let mut heartbeat = tokio::time::interval_at(
            tokio::time::Instant::now() + Duration::from_secs(20),
            Duration::from_secs(20),
        );
        let end = loop {
            tokio::select! {
                _ = flush_tick.tick(), if !out.is_empty() => flush_terminal_output(&mut out, &mut emit),
                _ = &mut bind_timeout, if bound_since.is_none() => break None,
                _ = heartbeat.tick() => {
                    if send_relay_ws_binary(&socket.inner, socket.id, &ping).is_err() {
                        break None;
                    }
                }
                item = input.recv(), if bound_since.is_some() => {
                    let Some(data) = item else { return; };
                    if send_relay_ws_text(&socket.inner, socket.id, &data).is_err() {
                        break None;
                    }
                }
                message = socket.messages.recv() => {
                    let data = match message {
                        Some(RelayWsMessage::Text(text)) => text,
                        Some(RelayWsMessage::Binary(bytes)) => match decode_terminal_control(&bytes) {
                            Some(TerminalControlFrame::Data(text, id)) => {
                                if let Some(id) = id {
                                    if id <= cursor { continue; }
                                    cursor = id;
                                }
                                text
                            }
                            Some(TerminalControlFrame::Event(event)) => {
                                match event["type"].as_str() {
                                    Some("ready") => bound_since = Some(tokio::time::Instant::now()),
                                    Some("exit") => break Some(event),
                                    Some("error") if event["code"] == "SESSION_NOT_FOUND" => {
                                        break Some(json!({ "type": "closed" }));
                                    }
                                    Some("error") if event["fatal"] == true => {
                                        break Some(json!({ "type": "error", "fatal": true }));
                                    }
                                    _ => {}
                                }
                                flush_terminal_output(&mut out, &mut emit);
                                emit(event);
                                continue;
                            }
                            _ => continue,
                        },
                        Some(RelayWsMessage::Closed(1008 | 1009)) => {
                            break Some(json!({ "type": "error", "fatal": true }));
                        }
                        Some(RelayWsMessage::Closed(_)) | None => break None,
                    };
                    out.push_str(&data);
                    if out.len() >= 64 * 1024 {
                        flush_terminal_output(&mut out, &mut emit);
                    }
                }
            }
        };
        drop(socket);
        flush_terminal_output(&mut out, &mut emit);
        if let Some(event) = end {
            emit(event);
            return;
        }
        if bound_since.is_some_and(|since| since.elapsed() >= Duration::from_secs(5)) {
            retry_delay = Duration::from_millis(400);
        }

        emit(json!({ "type": "reconnecting" }));
        loop {
            tokio::time::sleep(retry_delay).await;
            retry_delay = (retry_delay * 2).min(Duration::from_secs(30));
            match bind_relay_terminal(
                &connection,
                &tunnel,
                &session_id,
                cursor,
                &ws_path,
                &remote_headers,
            )
            .await
            {
                Ok(next) => {
                    // Keystrokes queued during the interruption must not run after reconnect.
                    while input.try_recv().is_ok() {}
                    socket = next;
                    break;
                }
                Err(error)
                    if matches!(
                        error.as_str(),
                        "terminal_url_token_unauthorized" | "terminal_url_token_required"
                    ) =>
                {
                    emit(json!({ "type": "error", "fatal": true }));
                    return;
                }
                Err(_) => {}
            }
        }
    }
}

pub async fn open_terminal_socket(
    host: HostChannel,
    connection: SavedConnection,
    relay: Option<RelayTunnel>,
    session_id: String,
    expected_host: Value,
    remote_target: Option<Value>,
) -> Result<TerminalSession, String> {
    let (ws_path, remote_headers) = match remote_target.as_ref().filter(|v| !v.is_null()) {
        Some(target) => {
            let (prefix, headers) = remote_headers_and_prefix(target)?;
            (format!("{prefix}/api/terminal/ws"), headers)
        }
        None => ("/api/terminal/ws".to_owned(), HashMap::new()),
    };
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let emit_scope = expected_host;
    let host_id = connection.id.clone();
    let sid = session_id.clone();
    if let Some(tunnel) = relay {
        let socket = bind_relay_terminal(
            &connection,
            &tunnel,
            &session_id,
            0,
            &ws_path,
            &remote_headers,
        )
        .await?;
        let expected_host_id = host_id.clone();
        let task = tokio::spawn(run_relay_terminal(
            connection,
            tunnel,
            session_id,
            ws_path,
            remote_headers,
            socket,
            rx,
            move |event| {
                let _ = host.send(
                    "terminal.event",
                    json!({ "hostID": host_id, "sessionId": sid, "expectedHost": emit_scope, "event": event }),
                );
            },
        ));
        return Ok(TerminalSession {
            tx,
            expected_host_id,
            task,
        });
    }

    let url_token = socket_url_token(&connection, None, "terminal").await.unwrap_or(None);
    let bind_frame = encode_terminal_control(json!({
        "t": "b",
        "s": session_id,
        "r": 0,
        "v": 2,
    }));
    let ping_frame = encode_terminal_control(json!({ "t": "p", "v": 2 }));

    let base = connection.url.trim_end_matches('/');
    let ws_base = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return Err("invalid_terminal_url".to_owned());
    };
    let ws_url = match url_token {
        Some(tok) if !tok.is_empty() => format!("{ws_base}{ws_path}?yuri_url_token={tok}"),
        _ => format!("{ws_base}{ws_path}"),
    };
    let mut req = ws_url
        .into_client_request()
        .map_err(|e| format!("terminal_ws_req: {e}"))?;
    if let Ok(origin_hv) = base.parse() {
        req.headers_mut().insert("Origin", origin_hv);
    }
    if !connection.token.is_empty()
        && let Ok(hv) = format!("Bearer {}", connection.token).parse()
    {
        req.headers_mut().insert("Authorization", hv);
    }
    for (k, v) in &remote_headers {
        if let (Ok(name), Ok(val)) = (
            tokio_tungstenite::tungstenite::http::HeaderName::from_bytes(k.as_bytes()),
            tokio_tungstenite::tungstenite::http::HeaderValue::from_str(v),
        ) {
            req.headers_mut().insert(name, val);
        }
    }

    let (ws, _) = connect_async(req)
        .await
        .map_err(|e| format!("terminal_ws_connect: {e}"))?;
    let (mut sink, mut stream) = ws.split();
    sink.send(Message::Binary(bind_frame.into()))
        .await
        .map_err(|e| format!("terminal_ws_bind: {e}"))?;

    let task = tokio::spawn(async move {
        let writer = tokio::spawn(async move {
            let mut hb = tokio::time::interval_at(
                tokio::time::Instant::now() + Duration::from_secs(20),
                Duration::from_secs(20),
            );
            loop {
                tokio::select! {
                    _ = hb.tick() => {
                        if sink.send(Message::Binary(ping_frame.clone().into())).await.is_err() {
                            break;
                        }
                    }
                    item = rx.recv() => {
                        let Some(raw_stdin) = item else { break; };
                        if sink.send(Message::Text(raw_stdin.into())).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        let mut out_buf = String::new();
        let mut flush_tick = tokio::time::interval(Duration::from_millis(12));
        loop {
            tokio::select! {
                _ = flush_tick.tick(), if !out_buf.is_empty() => {
                    let chunk = std::mem::take(&mut out_buf);
                    let _ = host.send(
                        "terminal.event",
                        json!({
                            "hostID": host_id,
                            "sessionId": sid,
                            "expectedHost": emit_scope,
                            "event": { "type": "data", "data": chunk },
                        }),
                    );
                }
                next_msg = stream.next() => {
                    let Some(Ok(msg)) = next_msg else { break; };
                    match msg {
                        Message::Text(text) => {
                            out_buf.push_str(&text);
                            if out_buf.len() >= 64 * 1024 {
                                let chunk = std::mem::take(&mut out_buf);
                                let _ = host.send(
                                    "terminal.event",
                                    json!({
                                        "hostID": host_id,
                                        "sessionId": sid,
                                        "expectedHost": emit_scope,
                                        "event": { "type": "data", "data": chunk },
                                    }),
                                );
                            }
                        }
                        Message::Binary(bytes) => {
                            match decode_terminal_control(&bytes) {
                                Some(TerminalControlFrame::Data(text, _)) => {
                                    out_buf.push_str(&text);
                                    if out_buf.len() >= 64 * 1024 {
                                        let chunk = std::mem::take(&mut out_buf);
                                        let _ = host.send(
                                            "terminal.event",
                                            json!({
                                                "hostID": host_id,
                                                "sessionId": sid,
                                                "expectedHost": emit_scope,
                                                "event": { "type": "data", "data": chunk },
                                            }),
                                        );
                                    }
                                }
                                Some(TerminalControlFrame::Event(ev)) => {
                                    if !out_buf.is_empty() {
                                        let chunk = std::mem::take(&mut out_buf);
                                        let _ = host.send(
                                            "terminal.event",
                                            json!({
                                                "hostID": host_id,
                                                "sessionId": sid,
                                                "expectedHost": emit_scope,
                                                "event": { "type": "data", "data": chunk },
                                            }),
                                        );
                                    }
                                    let _ = host.send(
                                        "terminal.event",
                                        json!({
                                            "hostID": host_id,
                                            "sessionId": sid,
                                            "expectedHost": emit_scope,
                                            "event": ev,
                                        }),
                                    );
                                }
                                Some(TerminalControlFrame::Ignore) | None => {}
                            }
                        }
                        Message::Close(_) => break,
                        _ => {}
                    }
                }
            }
        }
        if !out_buf.is_empty() {
            let _ = host.send(
                "terminal.event",
                json!({
                    "hostID": host_id,
                    "sessionId": sid,
                    "expectedHost": emit_scope,
                    "event": { "type": "data", "data": out_buf },
                }),
            );
        }
        writer.abort();
        let _ = host.send(
            "terminal.event",
            json!({
                "hostID": host_id,
                "sessionId": sid,
                "expectedHost": emit_scope,
                "event": { "type": "closed" },
            }),
        );
    });

    Ok(TerminalSession {
        tx,
        expected_host_id: connection.id,
        task,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesces_duplicate_session_tips_within_batch() {
        let mut batch = Vec::new();
        push_coalesced_sse(&mut batch, r#"{"type":"session.status","id":"s1"}"#.into());
        push_coalesced_sse(
            &mut batch,
            r#"{"type":"yuri:session-index-changed","properties":{"revision":1}}"#.into(),
        );
        push_coalesced_sse(
            &mut batch,
            r#"{"type":"yuri:session-unread-changed","properties":{"revision":1}}"#.into(),
        );
        push_coalesced_sse(
            &mut batch,
            r#"{"type":"yuri:session-index-changed","properties":{"revision":2}}"#.into(),
        );
        push_coalesced_sse(
            &mut batch,
            r#"{"type":"yuri:session-unread-changed","properties":{"revision":3}}"#.into(),
        );
        assert_eq!(batch.len(), 3);
        assert!(batch[0].contains("session.status"));
        assert!(batch[1].contains("\"revision\":2"));
        assert!(batch[2].contains("\"revision\":3"));
    }

    #[test]
    fn treats_only_errors_and_interactive_prompts_as_urgent() {
        assert!(!is_urgent_sse_payload(r#"{"type":"session.status"}"#));
        assert!(!is_urgent_sse_payload(r#"{"type":"session.idle"}"#));
        assert!(is_urgent_sse_payload(r#"{"type":"session.error"}"#));
        assert!(is_urgent_sse_payload(r#"{"type":"permission.asked"}"#));
        assert!(is_urgent_sse_payload(r#"{"type":"question.asked"}"#));
        assert!(is_urgent_sse_payload(r#"{"type":"form.asked"}"#));
    }
}
