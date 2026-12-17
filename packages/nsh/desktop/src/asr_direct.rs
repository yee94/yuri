//! Native direct ASR plugin driver runtime for Yuri NSH Desktop (macOS & Windows).
//!
//! Mirrors iOS `AsrDirectBridge.swift` and Android `AsrDirectBridge.java` so Desktop
//! and Mobile execute the exact same `asrDirect.*` contract and shared `asr-direct-runner.ts`
//! orchestrator: Host mints short-lived tickets and serves cacheable client drivers, while
//! the client compiles each driver once per `driverHash` inside an isolated persistent
//! QuickJS runtime (`nsh_engine::Engine` with `Policy::development()`) and connects directly
//! to allowlisted public `wss://` upstream ASR endpoints without proxying audio over SSH
//! or Relay.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use nsh_engine::{Bundle, Engine as NshEngine, EngineConfig, HostChannel, MountSink, Policy};
use serde_json::{Value, json};
use tokio::runtime::Handle;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderName, HeaderValue};
use url::Url;

use crate::bridge::handle_async;

const MAX_DRIVER_CODE_BYTES: usize = 256 * 1024;
const MAX_ACTIVE_SOCKETS: usize = 8;
const AUDIO_LEVEL_EMIT_INTERVAL_MS: u128 = 50;
const CAPTURE_READY_FALLBACK_MS: u64 = 1200;
const OPUS_FRAME_BYTES: usize = 640; // 20ms @ 16kHz mono PCM16LE
const OPUS_BATCH_FRAMES: usize = 5; // 100ms per batched push
const PCM_BATCH_BYTES: usize = 3200; // 100ms @ 16kHz mono PCM16LE

const FORBIDDEN_WS_HEADERS: [&str; 6] = [
    "host",
    "upgrade",
    "connection",
    "sec-websocket-key",
    "sec-websocket-version",
    "content-length",
];

// ============================================================================
// Public `wss://` Origin Allowlist Policy (parity with iOS & Android)
// ============================================================================

fn is_forbidden_host(raw_host: &str) -> bool {
    let host = raw_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
    {
        return true;
    }
    if host == "::1"
        || host == "::"
        || host.starts_with("fe80:")
        || host.starts_with("fc")
        || host.starts_with("fd")
    {
        return true;
    }
    if let Some(mapped) = host.strip_prefix("::ffff:") {
        return is_forbidden_host(mapped);
    }
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        let [a, b, _, _] = ip.octets();
        if a == 0 || a == 10 || a == 127 {
            return true;
        }
        if a == 169 && b == 254 {
            return true;
        }
        if a == 172 && (16..=31).contains(&b) {
            return true;
        }
        if a == 192 && b == 168 {
            return true;
        }
        if a == 100 && (64..=127).contains(&b) {
            return true;
        }
    }
    false
}

pub(crate) fn normalized_wss_origin(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "wss" || !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if is_forbidden_host(&host) {
        return None;
    }
    match parsed.port() {
        Some(port) if port != 443 => Some(format!("wss://{host}:{port}")),
        _ => Some(format!("wss://{host}")),
    }
}

pub(crate) fn validate_wss_url(raw: &str, allowed_origins: &[String]) -> Result<Url, String> {
    let trimmed = raw.trim();
    let target_origin =
        normalized_wss_origin(trimmed).ok_or_else(|| "asr_direct_origin_not_allowed".to_owned())?;
    let allowed: HashSet<String> = allowed_origins
        .iter()
        .filter_map(|origin| normalized_wss_origin(origin))
        .collect();
    if allowed.is_empty() || !allowed.contains(&target_origin) {
        return Err("asr_direct_origin_not_allowed".to_owned());
    }
    Url::parse(trimmed).map_err(|_| "asr_direct_origin_not_allowed".to_owned())
}

// ============================================================================
// Persistent Isolated JS Driver Runtime (nsh_engine QuickJS VM)
// ============================================================================

struct NoopMountSink;

impl MountSink for NoopMountSink {
    fn submit(&self, _batch: nsh_core::MountBatch) {}
    fn report_error(&self, message: &str) {
        log::error!("asrDirect VM error: {message}");
        #[cfg(test)]
        eprintln!("asrDirect VM error: {message}");
    }
}

enum WsOutMsg {
    Text(String),
    Binary(Vec<u8>),
    Close(u16, String),
}

struct ActiveSocket {
    session_id: String,
    tx: mpsc::UnboundedSender<WsOutMsg>,
    task: tokio::task::JoinHandle<()>,
}

struct RuntimeState {
    allowed_origins_by_session: HashMap<String, Vec<String>>,
    sockets: HashMap<String, ActiveSocket>,
    pending_load: HashMap<u64, oneshot::Sender<Result<bool, String>>>,
    pending_start: HashMap<u64, oneshot::Sender<Result<(), String>>>,
    pending_finish: HashMap<u64, oneshot::Sender<Result<String, String>>>,
}

impl RuntimeState {
    fn new() -> Self {
        Self {
            allowed_origins_by_session: HashMap::new(),
            sockets: HashMap::new(),
            pending_load: HashMap::new(),
            pending_start: HashMap::new(),
            pending_finish: HashMap::new(),
        }
    }
}

struct VmInstance {
    _engine: NshEngine,
    vm_host: HostChannel,
}

pub(crate) struct DesktopDriverRuntime {
    rt: Handle,
    app_host: HostChannel,
    state: Arc<Mutex<RuntimeState>>,
    vm: Mutex<Option<VmInstance>>,
    next_req_id: AtomicU64,
}

impl DesktopDriverRuntime {
    pub(crate) fn new(rt: Handle, app_host: HostChannel) -> Self {
        Self {
            rt,
            app_host,
            state: Arc::new(Mutex::new(RuntimeState::new())),
            vm: Mutex::new(None),
            next_req_id: AtomicU64::new(1),
        }
    }

    fn ensure_vm(&self) -> Result<HostChannel, String> {
        let mut guard = self.vm.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref existing) = *guard {
            return Ok(existing.vm_host.clone());
        }

        let vm_host = HostChannel::new();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<()>();
        let ready_tx = Mutex::new(Some(ready_tx));
        vm_host.handle("vm.ready", move |call| {
            if let Some(tx) = ready_tx.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = tx.send(());
            }
            call.resolve(Value::Bool(true));
        });

        // Load / Start / Finish results from the isolated VM
        {
            let state = Arc::clone(&self.state);
            vm_host.handle("vm.loadResult", move |mut call| {
                let data = call.take_data();
                let req_id = data.get("reqId").and_then(Value::as_u64).unwrap_or(0);
                let ok = data.get("ok").and_then(Value::as_bool).unwrap_or(false);
                let compiled = data.get("compiled").and_then(Value::as_bool).unwrap_or(false);
                let error = data
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("asr_direct_driver_compile_failed")
                    .to_owned();
                let sender = {
                    let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
                    st.pending_load.remove(&req_id)
                };
                if let Some(tx) = sender {
                    let _ = tx.send(if ok { Ok(compiled) } else { Err(error) });
                }
                call.resolve(Value::Null);
            });
        }
        {
            let state = Arc::clone(&self.state);
            vm_host.handle("vm.startResult", move |mut call| {
                let data = call.take_data();
                let req_id = data.get("reqId").and_then(Value::as_u64).unwrap_or(0);
                let ok = data.get("ok").and_then(Value::as_bool).unwrap_or(false);
                let error = data
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("asr_direct_start_failed")
                    .to_owned();
                let sender = {
                    let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
                    st.pending_start.remove(&req_id)
                };
                if let Some(tx) = sender {
                    let _ = tx.send(if ok { Ok(()) } else { Err(error) });
                }
                call.resolve(Value::Null);
            });
        }
        {
            let state = Arc::clone(&self.state);
            vm_host.handle("vm.finishResult", move |mut call| {
                let data = call.take_data();
                let req_id = data.get("reqId").and_then(Value::as_u64).unwrap_or(0);
                let ok = data.get("ok").and_then(Value::as_bool).unwrap_or(false);
                let text = data
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let error = data
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("asr_direct_finish_failed")
                    .to_owned();
                let sender = {
                    let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
                    st.pending_finish.remove(&req_id)
                };
                if let Some(tx) = sender {
                    let _ = tx.send(if ok { Ok(text) } else { Err(error) });
                }
                call.resolve(Value::Null);
            });
        }

        // Partial & error events forwarded to main app HostChannel
        {
            let app_host = self.app_host.clone();
            vm_host.handle("vm.partial", move |mut call| {
                let data = call.take_data();
                if let (Some(session_id), Some(text)) = (
                    data.get("sessionId").and_then(Value::as_str),
                    data.get("text").and_then(Value::as_str),
                ) {
                    let _ = app_host.send(
                        "asrDirect.partial",
                        json!({ "sessionId": session_id, "text": text }),
                    );
                }
                call.resolve(Value::Null);
            });
        }
        {
            let app_host = self.app_host.clone();
            vm_host.handle("vm.error", move |mut call| {
                let data = call.take_data();
                if let Some(session_id) = data.get("sessionId").and_then(Value::as_str) {
                    let message = data
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("asr_direct_error");
                    let ticket_expired = data
                        .get("ticketExpired")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let _ = app_host.send(
                        "asrDirect.error",
                        json!({
                            "sessionId": session_id,
                            "message": message,
                            "ticketExpired": ticket_expired,
                        }),
                    );
                }
                call.resolve(Value::Null);
            });
        }

        // Allowlisted public wss:// socket bridge
        {
            let state = Arc::clone(&self.state);
            let rt = self.rt.clone();
            let vm_host_ev = vm_host.clone();
            vm_host.handle("vm.wsOpen", move |mut call| {
                let data = call.take_data();
                let req_id = data.get("reqId").and_then(Value::as_u64).unwrap_or(0);
                let session_id = data
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let socket_id = data
                    .get("socketId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let url_str = data
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let headers = data
                    .get("headers")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let protocols: Vec<String> = data
                    .get("protocols")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                call.resolve(Value::Null);

                let state = Arc::clone(&state);
                let vm_host_ev = vm_host_ev.clone();
                rt.spawn(async move {
                    let (allowed, socket_count) = {
                        let st = state.lock().unwrap_or_else(|e| e.into_inner());
                        (
                            st.allowed_origins_by_session
                                .get(&session_id)
                                .cloned()
                                .unwrap_or_default(),
                            st.sockets.len(),
                        )
                    };
                    if socket_count >= MAX_ACTIVE_SOCKETS {
                        let _ = vm_host_ev.send(
                            "asrDirectVm.cmd",
                            json!({
                                "op": "wsOpenResult",
                                "reqId": req_id,
                                "ok": false,
                                "error": "asr_direct_busy",
                            }),
                        );
                        return;
                    }
                    let validated_url = match validate_wss_url(&url_str, &allowed) {
                        Ok(u) => u,
                        Err(err) => {
                            let _ = vm_host_ev.send(
                                "asrDirectVm.cmd",
                                json!({
                                    "op": "wsOpenResult",
                                    "reqId": req_id,
                                    "ok": false,
                                    "error": err,
                                }),
                            );
                            return;
                        }
                    };

                    let mut request = match validated_url.as_str().into_client_request() {
                        Ok(r) => r,
                        Err(err) => {
                            let _ = vm_host_ev.send(
                                "asrDirectVm.cmd",
                                json!({
                                    "op": "wsOpenResult",
                                    "reqId": req_id,
                                    "ok": false,
                                    "error": format!("ws_request_invalid: {err}"),
                                }),
                            );
                            return;
                        }
                    };
                    for (k, v) in headers {
                        let lower = k.to_ascii_lowercase();
                        if FORBIDDEN_WS_HEADERS.contains(&lower.as_str()) {
                            continue;
                        }
                        if let Some(val_str) = v.as_str()
                            && let (Ok(name), Ok(val)) = (
                                HeaderName::from_bytes(k.as_bytes()),
                                HeaderValue::from_str(val_str),
                            )
                        {
                            request.headers_mut().insert(name, val);
                        }
                    }
                    if !protocols.is_empty()
                        && let Ok(val) = HeaderValue::from_str(&protocols.join(", "))
                    {
                        request
                            .headers_mut()
                            .insert("sec-websocket-protocol", val);
                    }

                    let connect_res = tokio::time::timeout(
                        Duration::from_secs(15),
                        tokio_tungstenite::connect_async(request),
                    )
                    .await;
                    let (ws_stream, _) = match connect_res {
                        Ok(Ok(pair)) => pair,
                        Ok(Err(err)) => {
                            let _ = vm_host_ev.send(
                                "asrDirectVm.cmd",
                                json!({
                                    "op": "wsOpenResult",
                                    "reqId": req_id,
                                    "ok": false,
                                    "error": format!("ws_connect_failed: {err}"),
                                }),
                            );
                            return;
                        }
                        Err(_) => {
                            let _ = vm_host_ev.send(
                                "asrDirectVm.cmd",
                                json!({
                                    "op": "wsOpenResult",
                                    "reqId": req_id,
                                    "ok": false,
                                    "error": "ws_connect_timeout",
                                }),
                            );
                            return;
                        }
                    };

                    // Re-verify session wasn't cancelled while connecting
                    let session_still_allowed = {
                        let st = state.lock().unwrap_or_else(|e| e.into_inner());
                        st.allowed_origins_by_session.contains_key(&session_id)
                    };
                    if !session_still_allowed {
                        let _ = vm_host_ev.send(
                            "asrDirectVm.cmd",
                            json!({
                                "op": "wsOpenResult",
                                "reqId": req_id,
                                "ok": false,
                                "error": "asr_direct_cancelled",
                            }),
                        );
                        return;
                    }

                    let (mut ws_sink, mut ws_rx) = ws_stream.split();
                    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<WsOutMsg>();
                    let state_io = Arc::clone(&state);
                    let vm_host_io = vm_host_ev.clone();
                    let sid_io = socket_id.clone();

                    let io_task = tokio::spawn(async move {
                        let mut close_code: u16 = 1000;
                        let mut close_reason = String::new();
                        let mut error_msg: Option<String> = None;

                        loop {
                            tokio::select! {
                                outbound = out_rx.recv() => {
                                    match outbound {
                                        Some(WsOutMsg::Text(t)) => {
                                            if let Err(err) = ws_sink.send(Message::Text(t.into())).await {
                                                error_msg = Some(err.to_string());
                                                break;
                                            }
                                        }
                                        Some(WsOutMsg::Binary(b)) => {
                                            if let Err(err) = ws_sink.send(Message::Binary(b.into())).await {
                                                error_msg = Some(err.to_string());
                                                break;
                                            }
                                        }
                                        Some(WsOutMsg::Close(code, reason)) => {
                                            let frame = tokio_tungstenite::tungstenite::protocol::CloseFrame {
                                                code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::from(code),
                                                reason: reason.into(),
                                            };
                                            let _ = ws_sink.send(Message::Close(Some(frame))).await;
                                            let _ = ws_sink.close().await;
                                            return;
                                        }
                                        None => {
                                            let _ = ws_sink.close().await;
                                            return;
                                        }
                                    }
                                }
                                inbound = ws_rx.next() => {
                                    match inbound {
                                        Some(Ok(Message::Text(text))) => {
                                            let _ = vm_host_io.send(
                                                "asrDirectVm.cmd",
                                                json!({
                                                    "op": "wsMessage",
                                                    "socketId": sid_io,
                                                    "kind": "text",
                                                    "data": text.as_str(),
                                                }),
                                            );
                                        }
                                        Some(Ok(Message::Binary(bytes))) => {
                                            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                                            let _ = vm_host_io.send(
                                                "asrDirectVm.cmd",
                                                json!({
                                                    "op": "wsMessage",
                                                    "socketId": sid_io,
                                                    "kind": "binary",
                                                    "data": b64,
                                                }),
                                            );
                                        }
                                        Some(Ok(Message::Ping(payload))) => {
                                            let _ = ws_sink.send(Message::Pong(payload)).await;
                                        }
                                        Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                                        Some(Ok(Message::Close(frame))) => {
                                            if let Some(f) = frame {
                                                close_code = u16::from(f.code);
                                                close_reason = f.reason.to_string();
                                            }
                                            break;
                                        }
                                        Some(Err(err)) => {
                                            error_msg = Some(err.to_string());
                                            break;
                                        }
                                        None => {
                                            break;
                                        }
                                    }
                                }
                            }
                        }

                        {
                            let mut st = state_io.lock().unwrap_or_else(|e| e.into_inner());
                            st.sockets.remove(&sid_io);
                        }
                        if let Some(msg) = error_msg {
                            let _ = vm_host_io.send(
                                "asrDirectVm.cmd",
                                json!({
                                    "op": "wsError",
                                    "socketId": sid_io,
                                    "message": msg,
                                }),
                            );
                        } else {
                            let _ = vm_host_io.send(
                                "asrDirectVm.cmd",
                                json!({
                                    "op": "wsClose",
                                    "socketId": sid_io,
                                    "code": close_code,
                                    "reason": close_reason,
                                }),
                            );
                        }
                    });

                    {
                        let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
                        st.sockets.insert(
                            socket_id,
                            ActiveSocket {
                                session_id,
                                tx: out_tx,
                                task: io_task,
                            },
                        );
                    }
                    let _ = vm_host_ev.send(
                        "asrDirectVm.cmd",
                        json!({
                            "op": "wsOpenResult",
                            "reqId": req_id,
                            "ok": true,
                            "error": "",
                        }),
                    );
                });
            });
        }
        {
            let state = Arc::clone(&self.state);
            vm_host.handle("vm.wsSend", move |mut call| {
                let data = call.take_data();
                let socket_id = data.get("socketId").and_then(Value::as_str).unwrap_or("");
                let kind = data.get("kind").and_then(Value::as_str).unwrap_or("text");
                let payload = data.get("data").and_then(Value::as_str).unwrap_or("");
                let tx = {
                    let st = state.lock().unwrap_or_else(|e| e.into_inner());
                    st.sockets.get(socket_id).map(|s| s.tx.clone())
                };
                if let Some(tx) = tx {
                    if kind == "binary" {
                        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(payload)
                        {
                            let _ = tx.send(WsOutMsg::Binary(bytes));
                        }
                    } else {
                        let _ = tx.send(WsOutMsg::Text(payload.to_owned()));
                    }
                }
                call.resolve(Value::Null);
            });
        }
        {
            let state = Arc::clone(&self.state);
            vm_host.handle("vm.wsClose", move |mut call| {
                let data = call.take_data();
                let socket_id = data.get("socketId").and_then(Value::as_str).unwrap_or("");
                let code = data.get("code").and_then(Value::as_u64).unwrap_or(1000) as u16;
                let reason = data
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let removed = {
                    let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
                    st.sockets.remove(socket_id)
                };
                if let Some(sock) = removed {
                    let _ = sock.tx.send(WsOutMsg::Close(code, reason));
                    sock.task.abort();
                }
                call.resolve(Value::Null);
            });
        }

        let mut bundle = Bundle::source(DESKTOP_ASR_BOOTSTRAP_JS.to_owned());
        // Isolated driver VM requires `new Function` even in Release desktop builds,
        // while locking capabilities strictly to our internal `vm.*` host callbacks.
        bundle.policy = Policy::development();
        let vm_caps = nsh_engine::Capabilities::from_json(&json!({
            "host": [
                "vm.ready",
                "vm.loadResult",
                "vm.startResult",
                "vm.finishResult",
                "vm.partial",
                "vm.error",
                "vm.wsOpen",
                "vm.wsSend",
                "vm.wsClose",
            ]
        }))
        .map_err(|err| format!("asr_direct_vm_caps_failed: {err}"))?;
        bundle.policy.declared = Some(vm_caps.clone());
        bundle.policy.granted = Some(vm_caps);
        let mut config = EngineConfig::new(bundle);
        config.host = vm_host.clone();
        let engine = NshEngine::start(config, || nsh_core::ApproxTextEngine, NoopMountSink)
            .map_err(|err| format!("asr_direct_vm_start_failed: {err}"))?;

        ready_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "asr_direct_vm_bootstrap_timeout".to_owned())?;

        *guard = Some(VmInstance {
            _engine: engine,
            vm_host: vm_host.clone(),
        });
        Ok(vm_host)
    }

    fn current_vm_host(&self) -> Option<HostChannel> {
        self.vm
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|vm| vm.vm_host.clone())
    }

    pub(crate) async fn load_driver(&self, hash: &str, code: &str) -> Result<bool, String> {
        let vm_host = self.ensure_vm()?;
        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.pending_load.insert(req_id, tx);
        }
        vm_host
            .send(
                "asrDirectVm.cmd",
                json!({
                    "op": "loadDriver",
                    "reqId": req_id,
                    "hash": hash,
                    "code": code,
                }),
            )
            .map_err(|_| "asr_direct_vm_closed".to_owned())?;
        match tokio::time::timeout(Duration::from_secs(10), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("asr_direct_vm_cancelled".to_owned()),
            Err(_) => {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                st.pending_load.remove(&req_id);
                Err("asr_direct_driver_load_timeout".to_owned())
            }
        }
    }

    pub(crate) async fn start_session(
        &self,
        session_id: &str,
        hash: &str,
        ticket_json: &str,
        allowed_origins: Vec<String>,
        replay_all: bool,
    ) -> Result<(), String> {
        let vm_host = self.ensure_vm()?;
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.allowed_origins_by_session
                .insert(session_id.to_owned(), allowed_origins);
        }
        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.pending_start.insert(req_id, tx);
        }
        if vm_host
            .send(
                "asrDirectVm.cmd",
                json!({
                    "op": "startSession",
                    "reqId": req_id,
                    "sessionId": session_id,
                    "hash": hash,
                    "ticketJson": ticket_json,
                    "replayAll": replay_all,
                }),
            )
            .is_err()
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.pending_start.remove(&req_id);
            if !replay_all {
                st.allowed_origins_by_session.remove(session_id);
            }
            return Err("asr_direct_vm_closed".to_owned());
        }
        let outcome = match tokio::time::timeout(Duration::from_secs(20), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("asr_direct_cancelled".to_owned()),
            Err(_) => {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                st.pending_start.remove(&req_id);
                Err("asr_direct_start_timeout".to_owned())
            }
        };
        if outcome.is_err() && !replay_all {
            self.cancel_session(session_id);
        }
        outcome
    }

    pub(crate) fn push_audio(&self, session_id: &str, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        let Some(vm_host) = self.current_vm_host() else {
            return;
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(data);
        let _ = vm_host.send(
            "asrDirectVm.cmd",
            json!({
                "op": "pushAudio",
                "sessionId": session_id,
                "data": b64,
            }),
        );
    }

    pub(crate) async fn finish_session(
        &self,
        session_id: &str,
        tail: &[u8],
    ) -> Result<String, String> {
        let Some(vm_host) = self.current_vm_host() else {
            return Err("asr_direct_session_missing".to_owned());
        };
        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.pending_finish.insert(req_id, tx);
        }
        let tail_b64 = if tail.is_empty() {
            String::new()
        } else {
            base64::engine::general_purpose::STANDARD.encode(tail)
        };
        if vm_host
            .send(
                "asrDirectVm.cmd",
                json!({
                    "op": "finishSession",
                    "reqId": req_id,
                    "sessionId": session_id,
                    "tail": tail_b64,
                }),
            )
            .is_err()
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.pending_finish.remove(&req_id);
            return Err("asr_direct_vm_closed".to_owned());
        }
        match tokio::time::timeout(Duration::from_secs(20), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("asr_direct_cancelled".to_owned()),
            Err(_) => {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                st.pending_finish.remove(&req_id);
                Err("asr_direct_finish_timeout".to_owned())
            }
        }
    }

    pub(crate) fn cancel_session(&self, session_id: &str) {
        let sockets_to_close: Vec<ActiveSocket> = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.allowed_origins_by_session.remove(session_id);
            let matching_ids: Vec<String> = st
                .sockets
                .iter()
                .filter(|(_, s)| s.session_id == session_id)
                .map(|(k, _)| k.clone())
                .collect();
            matching_ids
                .into_iter()
                .filter_map(|id| st.sockets.remove(&id))
                .collect()
        };
        for sock in sockets_to_close {
            let _ = sock.tx.send(WsOutMsg::Close(1000, String::new()));
            sock.task.abort();
        }
        if let Some(vm_host) = self.current_vm_host() {
            let _ = vm_host.send(
                "asrDirectVm.cmd",
                json!({
                    "op": "cancelSession",
                    "sessionId": session_id,
                }),
            );
        }
    }

    pub(crate) fn invalidate_all(&self) {
        let sockets_to_close: Vec<ActiveSocket> = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.allowed_origins_by_session.clear();
            let starts: Vec<_> = st.pending_start.drain().collect();
            for (_, tx) in starts {
                let _ = tx.send(Err("asr_direct_invalidated".to_owned()));
            }
            let finishes: Vec<_> = st.pending_finish.drain().collect();
            for (_, tx) in finishes {
                let _ = tx.send(Err("asr_direct_invalidated".to_owned()));
            }
            st.sockets.drain().map(|(_, s)| s).collect()
        };
        for sock in sockets_to_close {
            let _ = sock.tx.send(WsOutMsg::Close(1000, String::new()));
            sock.task.abort();
        }
        if let Some(vm_host) = self.current_vm_host() {
            let _ = vm_host.send("asrDirectVm.cmd", json!({ "op": "cancelAll" }));
        }
    }
}

// ============================================================================
// Native Capture & `asrDirect.*` Host Bridge Registration
// ============================================================================

#[cfg(any(target_os = "macos", target_os = "windows"))]
struct ActiveDirectCapture {
    session_id: String,
    capture: Option<crate::voice::DesktopAudioCapture>,
    pump_task: Option<tokio::task::JoinHandle<Vec<u8>>>,
    cancelled: Arc<AtomicBool>,
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
impl ActiveDirectCapture {
    fn abort_sync(mut self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(mut cap) = self.capture.take() {
            cap.stop_and_dispose(false);
        }
        if let Some(task) = self.pump_task.take() {
            task.abort();
        }
    }
}

pub(crate) struct DesktopAsrDirectManager {
    app_host: HostChannel,
    driver_runtime: Arc<DesktopDriverRuntime>,
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    active_capture: Mutex<Option<ActiveDirectCapture>>,
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    cancelled_before_start: Mutex<HashSet<String>>,
}

impl DesktopAsrDirectManager {
    pub(crate) fn invalidate(&self) {
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        let active_session_id = {
            let mut cancelled = self
                .cancelled_before_start
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            cancelled.clear();
            let taken = self
                .active_capture
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            if let Some(cap) = taken {
                let sid = cap.session_id.clone();
                std::thread::spawn(move || cap.abort_sync());
                Some(sid)
            } else {
                None
            }
        };
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let active_session_id: Option<String> = None;

        self.driver_runtime.invalidate_all();
        if let Some(session_id) = active_session_id {
            let _ = self
                .app_host
                .send("asrDirect.invalidated", json!({ "sessionId": session_id }));
        }
    }
}

pub(crate) fn register(
    host: &HostChannel,
    rt: Handle,
    before_capture: Arc<dyn Fn() + Send + Sync>,
) -> Arc<DesktopAsrDirectManager> {
    let driver_runtime = Arc::new(DesktopDriverRuntime::new(rt.clone(), host.clone()));
    let manager = Arc::new(DesktopAsrDirectManager {
        app_host: host.clone(),
        driver_runtime: Arc::clone(&driver_runtime),
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        active_capture: Mutex::new(None),
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        cancelled_before_start: Mutex::new(HashSet::new()),
    });

    // 1. asrDirect.capabilities
    host.handle("asrDirect.capabilities", |call| {
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        {
            let mut formats: Vec<&'static str> = Vec::new();
            if crate::voice::can_encode_opus() {
                formats.push("opus-20ms");
            }
            formats.push("pcm16-16k");
            call.resolve(json!({
                "audioFormats": formats,
                "driverRuntime": "native",
            }));
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            call.resolve(json!({
                "audioFormats": [],
                "driverRuntime": "unsupported",
            }));
        }
    });

    // 2. asrDirect.driverLoad
    {
        let driver_runtime = Arc::clone(&driver_runtime);
        handle_async(host, "asrDirect.driverLoad", rt.clone(), move |call| {
            let driver_runtime = Arc::clone(&driver_runtime);
            async move {
                let hash = call
                    .data()
                    .get("hash")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                let code = call
                    .data()
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if hash.is_empty()
                    || hash.len() > 128
                    || code.trim().is_empty()
                    || code.len() > MAX_DRIVER_CODE_BYTES
                {
                    call.reject("asr_direct_invalid");
                    return;
                }
                match driver_runtime.load_driver(&hash, &code).await {
                    Ok(compiled) => call.resolve(json!({ "compiled": compiled })),
                    Err(err) => call.reject(err),
                }
            }
        });
    }

    // 3. asrDirect.sessionStart
    {
        let manager = Arc::clone(&manager);
        let before_capture = Arc::clone(&before_capture);
        handle_async(host, "asrDirect.sessionStart", rt.clone(), move |call| {
            let manager = Arc::clone(&manager);
            let before_capture = Arc::clone(&before_capture);
            async move {
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                {
                    let _ = (manager, before_capture);
                    call.reject("asr_direct_unsupported");
                    return;
                }
                #[cfg(any(target_os = "macos", target_os = "windows"))]
                {
                    let session_id = call
                        .data()
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_owned();
                    let driver_hash = call
                        .data()
                        .get("hash")
                        .or_else(|| call.data().get("driverHash"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_owned();
                    let audio_format = call
                        .data()
                        .get("format")
                        .or_else(|| call.data().get("audioFormat"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_owned();
                    let allowed_origins: Vec<String> = call
                        .data()
                        .get("allowedOrigins")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_owned)
                                .collect()
                        })
                        .unwrap_or_default();
                    let Some(ticket_val) = call.data().get("ticket") else {
                        call.reject("asr_direct_invalid");
                        return;
                    };
                    if session_id.is_empty()
                        || driver_hash.is_empty()
                        || allowed_origins.is_empty()
                        || (audio_format != "opus-20ms" && audio_format != "pcm16-16k")
                        || !ticket_val.is_object()
                    {
                        call.reject("asr_direct_invalid");
                        return;
                    }
                    let ticket_json = match serde_json::to_string(ticket_val) {
                        Ok(s) => s,
                        Err(_) => {
                            call.reject("asr_direct_invalid");
                            return;
                        }
                    };
                    let use_opus = audio_format == "opus-20ms";
                    if use_opus && !crate::voice::can_encode_opus() {
                        call.reject("asr_direct_unsupported_audio_format");
                        return;
                    }

                    // Check if cancelled before start
                    {
                        let mut cancelled_set = manager
                            .cancelled_before_start
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        if cancelled_set.remove(&session_id) {
                            call.reject("asr_direct_cancelled");
                            return;
                        }
                    }

                    // Stop any active TTS before acquiring microphone
                    (before_capture)();

                    // Clean up any previous active capture
                    let prev_capture = {
                        manager
                            .active_capture
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .take()
                    };
                    if let Some(prev) = prev_capture {
                        manager.driver_runtime.cancel_session(&prev.session_id);
                        let _ = tokio::task::spawn_blocking(move || prev.abort_sync()).await;
                    }

                    // Start native microphone capture immediately so early audio buffers while WS connects
                    let capture_result =
                        tokio::task::spawn_blocking(crate::voice::start_audio_capture)
                            .await
                            .map_err(|err| format!("capture_join_failed: {err}"))
                            .and_then(|res| res);
                    let crate::voice::StartedDesktopAudioCapture {
                        capture,
                        mut pcm_rx,
                        live_ready_rx,
                        live_audio_seen,
                    } = match capture_result {
                        Ok(v) => v,
                        Err(err) => {
                            call.reject(err);
                            return;
                        }
                    };

                    // Watch for first real non-zero sample (Bluetooth HFP/SCO cold-start gate)
                    {
                        let app_host = manager.app_host.clone();
                        let sid_ready = session_id.clone();
                        let mgr_ready = Arc::clone(&manager);
                        tokio::spawn(async move {
                            let delivered = tokio::time::timeout(
                                Duration::from_millis(CAPTURE_READY_FALLBACK_MS),
                                live_ready_rx,
                            )
                            .await
                            .is_ok();
                            if !delivered {
                                live_audio_seen.store(true, Ordering::Release);
                            }
                            let still_active = mgr_ready
                                .active_capture
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .as_ref()
                                .is_some_and(|c| c.session_id == sid_ready);
                            if still_active {
                                let _ = app_host.send(
                                    "asrDirect.captureReady",
                                    json!({ "sessionId": sid_ready }),
                                );
                            }
                        });
                    }

                    let cancelled = Arc::new(AtomicBool::new(false));
                    let cancelled_pump = Arc::clone(&cancelled);
                    let driver_pump = Arc::clone(&manager.driver_runtime);
                    let app_host_pump = manager.app_host.clone();
                    let sid_pump = session_id.clone();

                    let pump_task = tokio::spawn(async move {
                        let mut opus_encoder = if use_opus {
                            crate::voice::DesktopOpusEncoder::new(20_000).ok()
                        } else {
                            None
                        };
                        let mut pcm_carry: Vec<u8> = Vec::with_capacity(PCM_BATCH_BYTES * 2);
                        let mut opus_batch: Vec<u8> = Vec::with_capacity(1024);
                        let mut opus_frames_in_batch: usize = 0;
                        let mut last_level_at = Instant::now()
                            .checked_sub(Duration::from_millis(AUDIO_LEVEL_EMIT_INTERVAL_MS as u64))
                            .unwrap_or_else(Instant::now);

                        while let Some(chunk) = pcm_rx.recv().await {
                            if cancelled_pump.load(Ordering::Relaxed) {
                                return Vec::new();
                            }
                            if chunk.is_empty() {
                                continue;
                            }
                            if last_level_at.elapsed().as_millis() >= AUDIO_LEVEL_EMIT_INTERVAL_MS {
                                last_level_at = Instant::now();
                                let level = crate::voice::pcm_rms_level(&chunk);
                                let _ = app_host_pump.send(
                                    "asrDirect.level",
                                    json!({ "sessionId": sid_pump, "level": level }),
                                );
                            }
                            if use_opus {
                                pcm_carry.extend_from_slice(&chunk);
                                if let Some(ref mut enc) = opus_encoder {
                                    while pcm_carry.len() >= OPUS_FRAME_BYTES {
                                        let frame: Vec<u8> =
                                            pcm_carry.drain(..OPUS_FRAME_BYTES).collect();
                                        if let Some(pkt) = enc.encode_frame_20ms(&frame)
                                            && !pkt.is_empty()
                                            && pkt.len() <= u16::MAX as usize
                                        {
                                            let len_bytes = (pkt.len() as u16).to_le_bytes();
                                            opus_batch.extend_from_slice(&len_bytes);
                                            opus_batch.extend_from_slice(&pkt);
                                            opus_frames_in_batch += 1;
                                            if opus_frames_in_batch >= OPUS_BATCH_FRAMES {
                                                driver_pump.push_audio(&sid_pump, &opus_batch);
                                                opus_batch.clear();
                                                opus_frames_in_batch = 0;
                                            }
                                        }
                                    }
                                }
                            } else {
                                pcm_carry.extend_from_slice(&chunk);
                                if pcm_carry.len() >= PCM_BATCH_BYTES {
                                    driver_pump.push_audio(&sid_pump, &pcm_carry);
                                    pcm_carry.clear();
                                }
                            }
                        }

                        if cancelled_pump.load(Ordering::Relaxed) {
                            return Vec::new();
                        }

                        // Flush remaining tail bytes on capture stop
                        if use_opus {
                            if !pcm_carry.is_empty()
                                && let Some(ref mut enc) = opus_encoder
                            {
                                pcm_carry.resize(OPUS_FRAME_BYTES, 0);
                                if let Some(pkt) = enc.encode_frame_20ms(&pcm_carry)
                                    && !pkt.is_empty()
                                    && pkt.len() <= u16::MAX as usize
                                {
                                    let len_bytes = (pkt.len() as u16).to_le_bytes();
                                    opus_batch.extend_from_slice(&len_bytes);
                                    opus_batch.extend_from_slice(&pkt);
                                }
                            }
                            opus_batch
                        } else {
                            pcm_carry
                        }
                    });

                    {
                        let mut active = manager
                            .active_capture
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        *active = Some(ActiveDirectCapture {
                            session_id: session_id.clone(),
                            capture: Some(capture),
                            pump_task: Some(pump_task),
                            cancelled,
                        });
                    }

                    // Re-check cancellation that may have arrived while starting capture
                    let cancelled_mid_start = {
                        let mut cancelled_set = manager
                            .cancelled_before_start
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        cancelled_set.remove(&session_id)
                    };
                    if cancelled_mid_start {
                        let taken = {
                            manager
                                .active_capture
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .take()
                                .filter(|c| c.session_id == session_id)
                        };
                        if let Some(cap) = taken {
                            let _ = tokio::task::spawn_blocking(move || cap.abort_sync()).await;
                        }
                        call.reject("asr_direct_cancelled");
                        return;
                    }

                    match manager
                        .driver_runtime
                        .start_session(&session_id, &driver_hash, &ticket_json, allowed_origins, false)
                        .await
                    {
                        Ok(()) => call.resolve(json!({ "ok": true })),
                        Err(err) => {
                            let taken = {
                                let mut active = manager
                                    .active_capture
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner());
                                if active.as_ref().is_some_and(|c| c.session_id == session_id) {
                                    active.take()
                                } else {
                                    None
                                }
                            };
                            if let Some(cap) = taken {
                                let _ =
                                    tokio::task::spawn_blocking(move || cap.abort_sync()).await;
                            }
                            call.reject(err);
                        }
                    }
                }
            }
        });
    }

    // 4. asrDirect.sessionReplay
    {
        let driver_runtime = Arc::clone(&driver_runtime);
        handle_async(host, "asrDirect.sessionReplay", rt.clone(), move |call| {
            let driver_runtime = Arc::clone(&driver_runtime);
            async move {
                let session_id = call
                    .data()
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                let driver_hash = call
                    .data()
                    .get("hash")
                    .or_else(|| call.data().get("driverHash"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                let allowed_origins: Vec<String> = call
                    .data()
                    .get("allowedOrigins")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                let Some(ticket_val) = call.data().get("ticket") else {
                    call.reject("asr_direct_invalid");
                    return;
                };
                if session_id.is_empty()
                    || driver_hash.is_empty()
                    || allowed_origins.is_empty()
                    || !ticket_val.is_object()
                {
                    call.reject("asr_direct_invalid");
                    return;
                }
                let ticket_json = match serde_json::to_string(ticket_val) {
                    Ok(s) => s,
                    Err(_) => {
                        call.reject("asr_direct_invalid");
                        return;
                    }
                };
                match driver_runtime
                    .start_session(&session_id, &driver_hash, &ticket_json, allowed_origins, true)
                    .await
                {
                    Ok(()) => call.resolve(json!({ "ok": true })),
                    Err(err) => call.reject(err),
                }
            }
        });
    }

    // 5. asrDirect.sessionFinish
    {
        let manager = Arc::clone(&manager);
        handle_async(host, "asrDirect.sessionFinish", rt.clone(), move |call| {
            let manager = Arc::clone(&manager);
            async move {
                let session_id = call
                    .data()
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                if session_id.is_empty() {
                    call.reject("asr_direct_invalid");
                    return;
                }

                #[cfg(any(target_os = "macos", target_os = "windows"))]
                let tail = {
                    let taken = {
                        let mut active = manager
                            .active_capture
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        if active.as_ref().is_some_and(|c| c.session_id == session_id) {
                            active.take()
                        } else {
                            None
                        }
                    };
                    if let Some(mut cap) = taken {
                        if let Some(mut audio) = cap.capture.take() {
                            let _ = tokio::task::spawn_blocking(move || {
                                audio.stop_and_dispose(true);
                            })
                            .await;
                        }
                        if let Some(task) = cap.pump_task.take() {
                            tokio::time::timeout(Duration::from_secs(3), task)
                                .await
                                .ok()
                                .and_then(Result::ok)
                                .unwrap_or_default()
                        } else {
                            Vec::new()
                        }
                    } else {
                        Vec::new()
                    }
                };
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                let tail: Vec<u8> = Vec::new();

                match manager.driver_runtime.finish_session(&session_id, &tail).await {
                    Ok(text) => call.resolve(json!({ "text": text })),
                    Err(err) => call.reject(err),
                }
            }
        });
    }

    // 6. asrDirect.sessionCancel
    {
        let manager = Arc::clone(&manager);
        handle_async(host, "asrDirect.sessionCancel", rt, move |call| {
            let manager = Arc::clone(&manager);
            async move {
                let session_id = call
                    .data()
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                if !session_id.is_empty() {
                    #[cfg(any(target_os = "macos", target_os = "windows"))]
                    {
                        let taken = {
                            let mut active = manager
                                .active_capture
                                .lock()
                                .unwrap_or_else(|e| e.into_inner());
                            if active.as_ref().is_some_and(|c| c.session_id == session_id) {
                                active.take()
                            } else {
                                manager
                                    .cancelled_before_start
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .insert(session_id.clone());
                                None
                            }
                        };
                        if let Some(cap) = taken {
                            let _ = tokio::task::spawn_blocking(move || cap.abort_sync()).await;
                        }
                    }
                    manager.driver_runtime.cancel_session(&session_id);
                }
                call.resolve(Value::Null);
            }
        });
    }

    manager
}

// ============================================================================
// Bootstrap JS running inside the isolated persistent QuickJS VM
// ============================================================================

const DESKTOP_ASR_BOOTSTRAP_JS: &str = r#"
import { host } from 'nsh';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INV = new Int16Array(128);
B64_INV.fill(-1);
for (let i = 0; i < B64.length; i++) B64_INV[B64.charCodeAt(i)] = i;

function bytesToBase64(bytes) {
  let out = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += B64[(n >> 18) & 63];
    out += B64[(n >> 12) & 63];
    out += i + 1 < len ? B64[(n >> 6) & 63] : '=';
    out += i + 2 < len ? B64[n & 63] : '=';
  }
  return out;
}

function base64ToBytes(str) {
  if (!str) return new Uint8Array(0);
  const out = [];
  let buf = 0;
  let bits = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c === 61) break;
    if (c >= 128) continue;
    const v = B64_INV[c];
    if (v < 0) continue;
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function utf8Encode(text) {
  const str = String(text);
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if ((code & 0xfc00) === 0xd800 && i + 1 < str.length && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      code = 0x10000 + (((code & 0x3ff) << 10) | (str.charCodeAt(++i) & 0x3ff));
      out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

function utf8Decode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const b0 = bytes[i++];
    if (b0 < 0x80) out += String.fromCharCode(b0);
    else if ((b0 & 0xe0) === 0xc0) out += String.fromCharCode(((b0 & 0x1f) << 6) | ((bytes[i++] || 0) & 0x3f));
    else if ((b0 & 0xf0) === 0xe0) out += String.fromCharCode(((b0 & 0x0f) << 12) | (((bytes[i++] || 0) & 0x3f) << 6) | ((bytes[i++] || 0) & 0x3f));
    else {
      const cp = (((b0 & 0x07) << 18) | (((bytes[i++] || 0) & 0x3f) << 12) | (((bytes[i++] || 0) & 0x3f) << 6) | ((bytes[i++] || 0) & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

function toBytes(v) {
  return typeof v === 'string' ? utf8Encode(v) : (v instanceof Uint8Array ? v : new Uint8Array(v));
}

// FIPS-197 AES-256-ECB + PKCS#7 (compiled once per VM, zero cross-thread IPC)
const SBOX = new Uint8Array([
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
]);
const INV_SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]] = i;
const RCON = [0x01,0x02,0x04,0x08,0x10,0x20,0x40];

function xtime(a) { return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff; }
function gmul(a, b) {
  let p = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    a = xtime(a);
    b >>= 1;
  }
  return p;
}

function normalizeAes256Key(keyInput) {
  const raw = toBytes(keyInput);
  if (raw.length === 32) return raw;
  if (raw.length === 64) {
    const hex = utf8Decode(raw);
    if (/^[0-9a-fA-F]{64}$/.test(hex)) {
      const out = new Uint8Array(32);
      for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return out;
    }
  }
  throw new Error('aes256_invalid_key_length');
}

function expandAes256Key(key) {
  const w = new Uint8Array(240);
  w.set(key, 0);
  let rconIdx = 0;
  for (let i = 32; i < 240; i += 4) {
    let t0 = w[i - 4], t1 = w[i - 3], t2 = w[i - 2], t3 = w[i - 1];
    if (i % 32 === 0) {
      const tmp = t0;
      t0 = SBOX[t1] ^ RCON[rconIdx++];
      t1 = SBOX[t2];
      t2 = SBOX[t3];
      t3 = SBOX[tmp];
    } else if (i % 32 === 16) {
      t0 = SBOX[t0]; t1 = SBOX[t1]; t2 = SBOX[t2]; t3 = SBOX[t3];
    }
    w[i]     = w[i - 32] ^ t0;
    w[i + 1] = w[i - 31] ^ t1;
    w[i + 2] = w[i - 30] ^ t2;
    w[i + 3] = w[i - 29] ^ t3;
  }
  return w;
}

function aes256EncryptBlock(rk, block, offset, out, outOffset) {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = block[offset + i] ^ rk[i];
  for (let round = 1; round <= 14; round++) {
    for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];
    // ShiftRows
    let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
    if (round < 14) {
      for (let c = 0; c < 16; c += 4) {
        const a0 = s[c], a1 = s[c + 1], a2 = s[c + 2], a3 = s[c + 3];
        const xr = a0 ^ a1 ^ a2 ^ a3;
        s[c]     ^= xr ^ xtime(a0 ^ a1);
        s[c + 1] ^= xr ^ xtime(a1 ^ a2);
        s[c + 2] ^= xr ^ xtime(a2 ^ a3);
        s[c + 3] ^= xr ^ xtime(a3 ^ a0);
      }
    }
    const ro = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= rk[ro + i];
  }
  out.set(s, outOffset);
}

function aes256DecryptBlock(rk, block, offset, out, outOffset) {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = block[offset + i] ^ rk[224 + i];
  for (let round = 13; round >= 0; round--) {
    // InvShiftRows
    let t = s[13]; s[13] = s[9]; s[9] = s[5]; s[5] = s[1]; s[1] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[3]; s[3] = s[7]; s[7] = s[11]; s[11] = s[15]; s[15] = t;
    for (let i = 0; i < 16; i++) s[i] = INV_SBOX[s[i]];
    const ro = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= rk[ro + i];
    if (round > 0) {
      for (let c = 0; c < 16; c += 4) {
        const a0 = s[c], a1 = s[c + 1], a2 = s[c + 2], a3 = s[c + 3];
        s[c]     = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
        s[c + 1] = gmul(a0, 9)  ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
        s[c + 2] = gmul(a0, 13) ^ gmul(a1, 9)  ^ gmul(a2, 14) ^ gmul(a3, 11);
        s[c + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9)  ^ gmul(a3, 14);
      }
    }
  }
  out.set(s, outOffset);
}

function aes256EcbEncrypt(keyInput, dataInput) {
  const rk = expandAes256Key(normalizeAes256Key(keyInput));
  const data = toBytes(dataInput);
  const pad = 16 - (data.length % 16);
  const padded = new Uint8Array(data.length + pad);
  padded.set(data, 0);
  padded.fill(pad, data.length);
  const out = new Uint8Array(padded.length);
  for (let off = 0; off < padded.length; off += 16) {
    aes256EncryptBlock(rk, padded, off, out, off);
  }
  return out;
}

function aes256EcbDecrypt(keyInput, dataInput) {
  const rk = expandAes256Key(normalizeAes256Key(keyInput));
  const data = toBytes(dataInput);
  if (data.length === 0 || data.length % 16 !== 0) {
    throw new Error('aes256_ecb_invalid_ciphertext_length');
  }
  const out = new Uint8Array(data.length);
  for (let off = 0; off < data.length; off += 16) {
    aes256DecryptBlock(rk, data, off, out, off);
  }
  const pad = out[out.length - 1];
  if (pad < 1 || pad > 16) throw new Error('aes256_ecb_invalid_padding');
  for (let i = out.length - pad; i < out.length; i++) {
    if (out[i] !== pad) throw new Error('aes256_ecb_invalid_padding');
  }
  return out.subarray(0, out.length - pad);
}

const drivers = new Map();
const sessions = new Map();
const earlyChunks = new Map();
const sockets = new Map();
const pendingWsOpen = new Map();
let wsSeq = 0;
let wsReqSeq = 0;
const MAX_DRIVERS = 16;
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const FINAL_TIMEOUT_MS = 15000;

function makeRuntime(getSessionId) {
  return {
    wsConnect(url, options, events) {
      const sessionId = getSessionId();
      if (!sessionId) return Promise.reject(new Error('asr_direct_no_active_session'));
      const socketId = 'desktop-ws-' + (++wsSeq);
      const reqId = ++wsReqSeq;
      const state = { open: false, sessionId, events: events || {} };
      sockets.set(socketId, state);
      const sess = sessions.get(sessionId);
      if (sess) sess.socketIds.add(socketId);
      return new Promise((resolve, reject) => {
        pendingWsOpen.set(reqId, {
          resolve: () => {
            state.open = true;
            resolve({
              send(data) {
                if (!state.open) return;
                if (typeof data === 'string') {
                  host.post('vm.wsSend', { socketId, kind: 'text', data });
                } else {
                  host.post('vm.wsSend', { socketId, kind: 'binary', data: bytesToBase64(toBytes(data)) });
                }
              },
              close(code, reason) {
                if (!state.open) return;
                state.open = false;
                sockets.delete(socketId);
                host.post('vm.wsClose', {
                  socketId,
                  code: typeof code === 'number' ? code : 1000,
                  reason: typeof reason === 'string' ? reason : '',
                });
              },
              isOpen: () => state.open,
            });
          },
          reject: (msg) => {
            sockets.delete(socketId);
            reject(new Error(msg || 'asr_direct_ws_open_failed'));
          },
        });
        host.post('vm.wsOpen', {
          reqId,
          sessionId,
          socketId,
          url: String(url || ''),
          headers: (options && options.headers) || {},
          protocols: (options && options.protocols) || [],
        });
      });
    },
    crypto: {
      md5Hex: (d) => globalThis.crypto.createHash('md5').update(toBytes(d)).digest('hex'),
      sha256Hex: (d) => globalThis.crypto.createHash('sha256').update(toBytes(d)).digest('hex'),
      randomBytes: (n) => new Uint8Array(globalThis.crypto.randomBytes(Math.max(0, Math.min(4096, n | 0)))),
      randomUUID: () => String(globalThis.crypto.randomUUID()),
      aes256EcbEncrypt,
      aes256EcbDecrypt,
    },
    utf8Encode,
    utf8Decode,
    now: () => Date.now(),
  };
}

function closeSessionSockets(sess) {
  if (!sess) return;
  for (const sid of sess.socketIds) {
    const st = sockets.get(sid);
    if (st) st.open = false;
    sockets.delete(sid);
    host.post('vm.wsClose', { socketId: sid, code: 1000, reason: '' });
  }
  sess.socketIds.clear();
}

function cancelSession(sessionId) {
  earlyChunks.delete(sessionId);
  const sess = sessions.get(sessionId);
  if (!sess) return;
  sess.cancelled = true;
  if (sess.finishTimer !== null) {
    clearTimeout(sess.finishTimer);
    sess.finishTimer = null;
  }
  if (sess.finishReqId !== null) {
    const rid = sess.finishReqId;
    sess.finishReqId = null;
    host.post('vm.finishResult', { reqId: rid, ok: false, text: '', error: 'asr_direct_cancelled' });
  }
  try { sess.driverSession && sess.driverSession.close(); } catch (_) {}
  closeSessionSockets(sess);
  sessions.delete(sessionId);
}

function cancelAll() {
  earlyChunks.clear();
  for (const sid of Array.from(sessions.keys())) cancelSession(sid);
  for (const [reqId, pending] of pendingWsOpen) pending.reject('asr_direct_invalidated');
  pendingWsOpen.clear();
}

function pushAudio(sessionId, b64) {
  if (!b64) return;
  const bytes = base64ToBytes(b64);
  if (bytes.length === 0) return;
  const sess = sessions.get(sessionId);
  if (!sess) {
    let list = earlyChunks.get(sessionId);
    if (!list) {
      list = [];
      earlyChunks.set(sessionId, list);
    }
    if (list.length < 32) list.push(bytes);
    return;
  }
  if (sess.cancelled) return;
  if (!sess.replayTruncated) {
    if (sess.recordedBytes + bytes.length <= MAX_BUFFERED_BYTES) {
      sess.recordedChunks.push(bytes);
      sess.recordedBytes += bytes.length;
    } else {
      // A partial replay would silently drop the tail; refuse replays instead.
      sess.replayTruncated = true;
      sess.recordedChunks = [];
      sess.recordedBytes = 0;
      if (!sess.connected) {
        sess.terminalError = 'asr_direct_replay_unavailable';
        host.post('vm.error', { sessionId, message: sess.terminalError, ticketExpired: false });
      }
    }
  }
  if (sess.connected && sess.driverSession) {
    try { sess.driverSession.pushAudio(bytes); } catch (_) {}
  }
}

host.on('asrDirectVm.cmd', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.op) {
    case 'loadDriver': {
      const reqId = msg.reqId;
      try {
        const hash = String(msg.hash || '');
        const code = String(msg.code || '');
        if (drivers.has(hash)) {
          host.post('vm.loadResult', { reqId, ok: true, compiled: false, error: '' });
          return;
        }
        let boundSessionId = null;
        const rt = makeRuntime(() => boundSessionId);
        const factory = new Function('runtime', code);
        const inst = factory(rt);
        if (!inst || typeof inst.createSession !== 'function') {
          throw new Error('asr_direct_invalid_driver_export');
        }
        drivers.set(hash, {
          driver: inst,
          setSessionId(id) { boundSessionId = id; },
        });
        while (drivers.size > MAX_DRIVERS) {
          const oldest = drivers.keys().next().value;
          if (oldest === undefined) break;
          drivers.delete(oldest);
        }
        host.post('vm.loadResult', { reqId, ok: true, compiled: true, error: '' });
      } catch (err) {
        const errMsg = err && err.message ? String(err.message) : String(err || 'asr_direct_driver_compile_failed');
        host.post('vm.loadResult', { reqId, ok: false, compiled: false, error: errMsg });
      }
      return;
    }

    case 'startSession': {
      const reqId = msg.reqId;
      const sessionId = String(msg.sessionId || '');
      const hash = String(msg.hash || '');
      const ticketJson = String(msg.ticketJson || '{}');
      const replayAll = Boolean(msg.replayAll);
      const entry = drivers.get(hash);
      if (!entry) {
        host.post('vm.startResult', { reqId, ok: false, error: 'asr_direct_driver_not_loaded' });
        return;
      }
      let sess = sessions.get(sessionId);
      if (replayAll && (!sess || sess.replayTruncated)) {
        host.post('vm.startResult', { reqId, ok: false, error: sess ? 'asr_direct_replay_unavailable' : 'asr_direct_session_missing' });
        return;
      }
      if (replayAll && sess) {
        try { sess.driverSession && sess.driverSession.close(); } catch (_) {}
        closeSessionSockets(sess);
        sess.connected = false;
        sess.finalText = null;
        sess.terminalError = null;
        sess.ticketExpired = false;
        sess.driverEntry = entry;
      } else {
        if (sess) cancelSession(sessionId);
        const early = earlyChunks.get(sessionId) || [];
        earlyChunks.delete(sessionId);
        let earlyBytes = 0;
        for (let i = 0; i < early.length; i++) earlyBytes += early[i].length;
        sess = {
          sessionId,
          driverEntry: entry,
          driverSession: null,
          socketIds: new Set(),
          recordedChunks: early.slice(),
          recordedBytes: earlyBytes,
          replayTruncated: false,
          connected: false,
          cancelled: false,
          lastPartial: '',
          finalText: null,
          terminalError: null,
          ticketExpired: false,
          finishReqId: null,
          finishTimer: null,
        };
        sessions.set(sessionId, sess);
      }

      try {
        const ticket = JSON.parse(ticketJson);
        entry.setSessionId(sessionId);
        const ds = entry.driver.createSession(ticket);
        sess.driverSession = ds;

        ds.onPartial((text) => {
          if (sess.cancelled || sess.driverSession !== ds) return;
          if (typeof text === 'string') {
            sess.lastPartial = text;
            host.post('vm.partial', { sessionId, text });
          }
        });
        ds.onFinal((text) => {
          if (sess.cancelled || sess.driverSession !== ds) return;
          const resolved = typeof text === 'string' ? text : '';
          sess.finalText = resolved;
          if (sess.finishReqId !== null) {
            const rid = sess.finishReqId;
            sess.finishReqId = null;
            if (sess.finishTimer !== null) { clearTimeout(sess.finishTimer); sess.finishTimer = null; }
            const complete = Boolean(resolved.trim()) || !sess.lastPartial.trim();
            host.post('vm.finishResult', { reqId: rid, ok: complete, text: resolved, error: complete ? '' : 'asr_direct_empty_final' });
            if (complete) cancelSession(sessionId);
          }
        });
        ds.onError((err, meta) => {
          if (sess.cancelled || sess.driverSession !== ds) return;
          const errMsg = err && err.message ? String(err.message) : String(err || 'asr_direct_error');
          const expired = Boolean(meta && meta.ticketExpired);
          sess.terminalError = errMsg;
          sess.ticketExpired = expired;
          if (sess.finishReqId !== null) {
            const rid = sess.finishReqId;
            sess.finishReqId = null;
            if (sess.finishTimer !== null) { clearTimeout(sess.finishTimer); sess.finishTimer = null; }
            host.post('vm.finishResult', {
              reqId: rid,
              ok: false,
              text: '',
              error: expired ? 'asr_direct_ticket_expired' : errMsg,
            });
            return;
          }
          host.post('vm.error', { sessionId, message: errMsg, ticketExpired: expired });
        });

        Promise.resolve(ds.connect()).then(() => {
          if (sess.cancelled || sess.driverSession !== ds) {
            host.post('vm.startResult', { reqId, ok: false, error: 'asr_direct_cancelled' });
            return;
          }
          if (sess.replayTruncated) {
            host.post('vm.startResult', { reqId, ok: false, error: 'asr_direct_replay_unavailable' });
            return;
          }
          sess.connected = true;
          const flush = sess.recordedChunks;
          for (let i = 0; i < flush.length; i++) {
            if (sess.cancelled || sess.driverSession !== ds) break;
            ds.pushAudio(flush[i]);
          }
          host.post('vm.startResult', { reqId, ok: true, error: '' });
        }, (err) => {
          const errMsg = err && err.message ? String(err.message) : String(err || 'asr_direct_connect_failed');
          host.post('vm.startResult', { reqId, ok: false, error: errMsg });
        });
      } catch (err) {
        const errMsg = err && err.message ? String(err.message) : String(err || 'asr_direct_start_failed');
        host.post('vm.startResult', { reqId, ok: false, error: errMsg });
      }
      return;
    }

    case 'pushAudio': {
      pushAudio(String(msg.sessionId || ''), String(msg.data || ''));
      return;
    }

    case 'finishSession': {
      const reqId = msg.reqId;
      const sessionId = String(msg.sessionId || '');
      const tail = String(msg.tail || '');
      const sess = sessions.get(sessionId);
      if (!sess || sess.cancelled) {
        host.post('vm.finishResult', { reqId, ok: false, text: '', error: 'asr_direct_session_missing' });
        return;
      }
      if (tail) pushAudio(sessionId, tail);
      if (sess.finalText !== null) {
        const complete = Boolean(sess.finalText.trim()) || !sess.lastPartial.trim();
        host.post('vm.finishResult', { reqId, ok: complete, text: sess.finalText, error: complete ? '' : 'asr_direct_empty_final' });
        if (complete) cancelSession(sessionId);
        return;
      }
      if (sess.terminalError !== null) {
        // Failed sessions keep recorded audio for a replay; the JS runner owns cancelSession.
        const errCode = sess.ticketExpired ? 'asr_direct_ticket_expired' : sess.terminalError;
        host.post('vm.finishResult', { reqId, ok: false, text: '', error: errCode });
        return;
      }
      sess.finishReqId = reqId;
      sess.finishTimer = setTimeout(() => {
        if (sess.finishReqId !== reqId) return;
        sess.finishReqId = null;
        sess.finishTimer = null;
        host.post('vm.finishResult', { reqId, ok: false, text: '', error: 'asr_direct_final_timeout' });
      }, FINAL_TIMEOUT_MS);
      try {
        sess.driverSession && sess.driverSession.commit();
      } catch (err) {
        if (sess.finishReqId === reqId) {
          sess.finishReqId = null;
          if (sess.finishTimer !== null) { clearTimeout(sess.finishTimer); sess.finishTimer = null; }
          const errMsg = err && err.message ? String(err.message) : String(err || 'asr_direct_commit_failed');
          host.post('vm.finishResult', { reqId, ok: false, text: '', error: errMsg });
        }
      }
      return;
    }

    case 'cancelSession': {
      cancelSession(String(msg.sessionId || ''));
      return;
    }

    case 'cancelAll': {
      cancelAll();
      return;
    }

    case 'wsOpenResult': {
      const pending = pendingWsOpen.get(msg.reqId);
      if (!pending) return;
      pendingWsOpen.delete(msg.reqId);
      if (msg.ok) pending.resolve();
      else pending.reject(String(msg.error || 'asr_direct_ws_open_failed'));
      return;
    }

    case 'wsMessage': {
      const st = sockets.get(String(msg.socketId || ''));
      if (!st || !st.open) return;
      const payload = msg.kind === 'binary' ? base64ToBytes(String(msg.data || '')) : String(msg.data || '');
      try { st.events.onMessage && st.events.onMessage(payload); } catch (_) {}
      return;
    }

    case 'wsClose': {
      const sid = String(msg.socketId || '');
      const st = sockets.get(sid);
      if (!st) return;
      st.open = false;
      sockets.delete(sid);
      try { st.events.onClose && st.events.onClose(Number(msg.code || 1000), String(msg.reason || '')); } catch (_) {}
      return;
    }

    case 'wsError': {
      const sid = String(msg.socketId || '');
      const st = sockets.get(sid);
      if (!st) return;
      st.open = false;
      sockets.delete(sid);
      try { st.events.onError && st.events.onError(new Error(String(msg.message || 'asr_direct_ws_error'))); } catch (_) {}
      return;
    }
  }
});

host.post('vm.ready', {});
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_policy_allows_public_wss_and_rejects_private_or_non_wss() {
        let allowed = vec![
            "wss://wetype.weixin.qq.com".to_owned(),
            "wss://frontier-audio-ime-ws.doubao.com:443".to_owned(),
        ];
        assert!(validate_wss_url("wss://wetype.weixin.qq.com/", &allowed).is_ok());
        assert!(
            validate_wss_url(
                "wss://frontier-audio-ime-ws.doubao.com/ocean/api/v1/ws?aid=685343",
                &allowed
            )
            .is_ok()
        );
        assert!(validate_wss_url("ws://wetype.weixin.qq.com/", &allowed).is_err());
        assert!(validate_wss_url("wss://evil.example.com/", &allowed).is_err());
        assert!(validate_wss_url("wss://127.0.0.1:8443/", &["wss://127.0.0.1:8443".to_owned()]).is_err());
        assert!(validate_wss_url("wss://localhost/", &["wss://localhost".to_owned()]).is_err());
        assert!(validate_wss_url("wss://192.168.1.10/", &["wss://192.168.1.10".to_owned()]).is_err());
        assert!(validate_wss_url("wss://10.0.0.5/", &["wss://10.0.0.5".to_owned()]).is_err());
        assert!(validate_wss_url("wss://[::1]/", &["wss://[::1]".to_owned()]).is_err());
    }

    #[test]
    fn desktop_driver_runtime_compiles_once_verifies_crypto_and_runs_session() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let app_host = HostChannel::new();
        let runtime = DesktopDriverRuntime::new(rt.handle().clone(), app_host);

        // Driver exercising runtime.crypto (MD5, SHA-256, AES-256-ECB round-trip, randomBytes, randomUUID)
        // plus partial/final emission and ticketExpired replay.
        let driver_code = r#"
return {
  createSession(ticket) {
    const partials = [];
    const finals = [];
    const errors = [];
    let chunks = 0;
    return {
      async connect() {
        const md5 = runtime.crypto.md5Hex('hello');
        if (md5 !== '5d41402abc4b2a76b9719d911017c592') throw new Error('md5_mismatch:' + md5);
        const sha = runtime.crypto.sha256Hex('hello');
        if (sha !== '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824') {
          throw new Error('sha256_mismatch:' + sha);
        }
        const key = '0123456789abcdef0123456789abcdef';
        const enc = runtime.crypto.aes256EcbEncrypt(key, 'wetype-direct-desktop-test');
        const dec = runtime.utf8Decode(runtime.crypto.aes256EcbDecrypt(key, enc));
        if (dec !== 'wetype-direct-desktop-test') throw new Error('aes_mismatch:' + dec);
        const rand = runtime.crypto.randomBytes(16);
        if (rand.length !== 16) throw new Error('rand_len_mismatch');
        const uuid = runtime.crypto.randomUUID();
        if (uuid.length < 32) throw new Error('uuid_mismatch:' + uuid);
      },
      pushAudio(bytes) {
        chunks += bytes.length;
        if (chunks === bytes.length) for (const cb of partials) cb(ticket.label + ':' + chunks);
      },
      commit() {
        for (const cb of finals) cb(ticket.emptyFinal ? '' : ticket.label + ':final:' + chunks);
      },
      close() {},
      onPartial(cb) { partials.push(cb); },
      onFinal(cb) { finals.push(cb); },
      onError(cb) { errors.push(cb); },
    };
  },
};
"#;

        rt.block_on(async {
            let first = runtime.load_driver("hash-v1", driver_code).await.unwrap();
            assert!(first, "first load should compile driver");
            let second = runtime.load_driver("hash-v1", driver_code).await.unwrap();
            assert!(!second, "second load with same hash should reuse compiled driver");

            runtime
                .start_session(
                    "sess-1",
                    "hash-v1",
                    r#"{"label":"ok"}"#,
                    vec!["wss://wetype.weixin.qq.com".to_owned()],
                    false,
                )
                .await
                .unwrap();
            runtime.push_audio("sess-1", &[1, 2, 3, 4]);
            let result = runtime.finish_session("sess-1", &[5, 6]).await.unwrap();
            assert_eq!(result, "ok:final:6");

            let origins = vec!["wss://wetype.weixin.qq.com".to_owned()];
            runtime
                .start_session(
                    "long",
                    "hash-v1",
                    r#"{"label":"first","emptyFinal":true}"#,
                    origins.clone(),
                    false,
                )
                .await
                .unwrap();
            // 157.5 seconds of PCM, well past the former 60-second replay buffer.
            let batch = [0; 6_400];
            for _ in 0..787 {
                runtime.push_audio("long", &batch);
            }
            assert_eq!(
                runtime.finish_session("long", &batch[..3200]).await.unwrap_err(),
                "asr_direct_empty_final"
            );
            runtime
                .start_session("long", "hash-v1", r#"{"label":"retry"}"#, origins.clone(), true)
                .await
                .unwrap();
            assert_eq!(
                runtime.finish_session("long", &[]).await.unwrap(),
                "retry:final:5040000"
            );
            assert_eq!(
                runtime
                    .start_session("long", "hash-v1", r#"{"label":"late"}"#, origins.clone(), true)
                    .await
                    .unwrap_err(),
                "asr_direct_session_missing"
            );

            runtime
                .start_session("overflow", "hash-v1", r#"{"label":"live"}"#, origins.clone(), false)
                .await
                .unwrap();
            for _ in 0..1_320 {
                runtime.push_audio("overflow", &batch);
            }
            assert_eq!(
                runtime
                    .start_session("overflow", "hash-v1", r#"{"label":"retry"}"#, origins, true)
                    .await
                    .unwrap_err(),
                "asr_direct_replay_unavailable"
            );
            assert_eq!(
                runtime.finish_session("overflow", &[]).await.unwrap(),
                "live:final:8448000"
            );
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "live network e2e test requiring YURI_LIVE_ASR_E2E_DIR"]
    fn live_desktop_direct_asr_e2e_from_remote_host_ticket() {
        let dir = std::path::PathBuf::from(
            std::env::var("YURI_LIVE_ASR_E2E_DIR").expect("YURI_LIVE_ASR_E2E_DIR must be set"),
        );
        let wav = std::fs::read(dir.join("sample_16k.wav")).expect("read sample_16k.wav");
        // Locate RIFF WAV `data` chunk
        let mut pcm: &[u8] = &[];
        let mut off = 12usize;
        while off + 8 <= wav.len() {
            let id = &wav[off..off + 4];
            let sz = u32::from_le_bytes([wav[off + 4], wav[off + 5], wav[off + 6], wav[off + 7]])
                as usize;
            let start = off + 8;
            if id == b"data" {
                pcm = &wav[start..wav.len().min(start + sz)];
                break;
            }
            off = start + sz + (sz % 2);
        }
        assert!(!pcm.is_empty(), "empty wav data");

        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let app_host = HostChannel::new();
        let runtime = DesktopDriverRuntime::new(rt.handle().clone(), app_host);

        for provider in ["wetype", "doubao"] {
            let meta: Value = serde_json::from_str(
                &std::fs::read_to_string(dir.join(format!("{provider}.json")))
                    .expect("read provider fixture"),
            )
            .expect("parse provider fixture");
            let driver_hash = meta["driverHash"].as_str().unwrap();
            let driver_code = meta["driverCode"].as_str().unwrap();
            let ticket_json = serde_json::to_string(&meta["ticket"]).unwrap();
            let allowed_origins: Vec<String> = meta["allowedOrigins"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();

            // Encode WAV PCM into framed 20ms Opus packets using real MacOpusEncoder
            let mut enc = crate::voice::DesktopOpusEncoder::new(20_000).unwrap();
            let mut opus_batches: Vec<Vec<u8>> = Vec::new();
            let mut batch = Vec::new();
            let mut frame_count = 0usize;
            for frame in pcm.chunks(OPUS_FRAME_BYTES) {
                let mut padded = frame.to_vec();
                if padded.len() < OPUS_FRAME_BYTES {
                    padded.resize(OPUS_FRAME_BYTES, 0);
                }
                if let Some(pkt) = enc.encode_frame_20ms(&padded) {
                    batch.extend_from_slice(&(pkt.len() as u16).to_le_bytes());
                    batch.extend_from_slice(&pkt);
                    frame_count += 1;
                    if frame_count >= OPUS_BATCH_FRAMES {
                        opus_batches.push(std::mem::take(&mut batch));
                        frame_count = 0;
                    }
                }
            }
            if !batch.is_empty() {
                opus_batches.push(batch);
            }

            rt.block_on(async {
                let t0 = Instant::now();
                let compiled_first = runtime.load_driver(driver_hash, driver_code).await.unwrap();
                assert!(compiled_first);
                let compiled_second = runtime.load_driver(driver_hash, driver_code).await.unwrap();
                assert!(!compiled_second);

                let sid = format!("live-{provider}");
                runtime
                    .start_session(&sid, driver_hash, &ticket_json, allowed_origins, false)
                    .await
                    .unwrap();
                let connect_ms = t0.elapsed().as_millis();

                for chunk in &opus_batches {
                    runtime.push_audio(&sid, chunk);
                    tokio::time::sleep(Duration::from_millis(60)).await;
                }
                let final_text = runtime.finish_session(&sid, &[]).await.unwrap();
                let total_ms = t0.elapsed().as_millis();
                eprintln!(
                    "[LIVE E2E] provider={provider} connect_ms={connect_ms} total_ms={total_ms} batches={} final={final_text}",
                    opus_batches.len()
                );
                assert!(
                    !final_text.trim().is_empty(),
                    "expected non-empty live transcript for {provider}"
                );
            });
        }
    }
}
