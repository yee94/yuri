use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use nsh_engine::HostChannel;
use serde_json::{Value, json};
use tokio::runtime::Handle as TokioHandle;
use tokio::sync::Notify;

use crate::os::app_data_dir;

const EVENT_PREFIX: &str = "__YURI_LOCAL_SERVER__ ";
const MAX_LOG_LINES: usize = 80;

pub type HostRpcFuture = Pin<Box<dyn Future<Output = Result<Value, (String, u16)>> + Send>>;
pub type HostRpcHandler = Arc<dyn Fn(String, Value) -> HostRpcFuture + Send + Sync + 'static>;
pub type RelayStreamOpenResult = (
    u16,
    tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
    tokio::sync::oneshot::Receiver<Result<crate::relay::RelayHttpResponse, String>>,
    crate::relay::SseLease,
);
pub type RelayStreamFuture = Pin<Box<dyn Future<Output = Result<RelayStreamOpenResult, (String, u16)>> + Send>>;
pub type RelayStreamHandler = Arc<dyn Fn(String, Value) -> RelayStreamFuture + Send + Sync + 'static>;
pub type OpenRemoteDesktopHandler =
    Arc<dyn Fn() -> Result<crate::remote_desktop::RemoteDesktopTicket, (String, u16)> + Send + Sync + 'static>;
pub type DesktopNotificationHandler = Arc<dyn Fn(Value) + Send + Sync + 'static>;

#[derive(Debug, Clone)]
pub struct LocalServerReady {
    pub url: String,
    pub port: u16,
    pub client_token: String,
    pub open_code_ready: bool,
    pub open_code_running: bool,
    pub runtime_kind: String,
    pub native_engine_mode: String,
    pub open_code_mode: String,
    pub terminal_available: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalServerPhase {
    Stopped,
    Starting,
    Ready,
    Error,
}

impl LocalServerPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Starting => "starting",
            Self::Ready => "ready",
            Self::Error => "error",
        }
    }
}

struct Inner {
    phase: LocalServerPhase,
    ready: Option<LocalServerReady>,
    error: Option<String>,
    logs: VecDeque<String>,
    child: Option<Child>,
    child_stdin: Option<ChildStdin>,
    generation: u64,
    shutting_down: bool,
}

impl Inner {
    fn new() -> Self {
        Self {
            phase: LocalServerPhase::Stopped,
            ready: None,
            error: None,
            logs: VecDeque::with_capacity(MAX_LOG_LINES),
            child: None,
            child_stdin: None,
            generation: 0,
            shutting_down: false,
        }
    }

    fn push_log(&mut self, line: String) {
        if self.logs.len() >= MAX_LOG_LINES {
            self.logs.pop_front();
        }
        // Never retain bearer tokens or client tokens in diagnostic logs.
        let safe = if line.contains("clientToken") || line.contains("Bearer ") || line.contains("\"ticket\"") {
            "[redacted]".to_owned()
        } else {
            line
        };
        self.logs.push_back(safe);
    }

    fn status_json(&self) -> Value {
        json!({
            "state": self.phase.as_str(),
            "url": self.ready.as_ref().map(|r| r.url.as_str()),
            "port": self.ready.as_ref().map(|r| r.port),
            "openCodeReady": self.ready.as_ref().map(|r| r.open_code_ready).unwrap_or(false),
            "openCodeRunning": self.ready.as_ref().map(|r| r.open_code_running).unwrap_or(false),
            "runtimeKind": self.ready.as_ref().map(|r| r.runtime_kind.as_str()),
            "nativeEngineMode": self.ready.as_ref().map(|r| r.native_engine_mode.as_str()),
            "openCodeMode": self.ready.as_ref().map(|r| r.open_code_mode.as_str()),
            "error": self.error,
            "logs": self.logs.iter().cloned().collect::<Vec<_>>(),
        })
    }

    fn child_is_alive(&mut self) -> bool {
        let Some(child) = self.child.as_mut() else {
            return false;
        };
        match child.try_wait() {
            Ok(None) => true,
            _ => {
                self.child = None;
                self.child_stdin = None;
                false
            }
        }
    }
}

pub struct LocalServerManager {
    inner: Arc<Mutex<Inner>>,
    startup: tokio::sync::Mutex<()>,
    notify: Arc<Notify>,
    rpc_handler: Arc<Mutex<Option<(TokioHandle, HostRpcHandler)>>>,
    relay_stream_handler: Arc<Mutex<Option<(TokioHandle, RelayStreamHandler)>>>,
    remote_desktop_handler: Arc<Mutex<Option<OpenRemoteDesktopHandler>>>,
    remote_desktop_state: Arc<Mutex<(bool, bool)>>,
    notification_handler: Arc<Mutex<Option<DesktopNotificationHandler>>>,
    desktop_updater: OnceLock<(HostChannel, Value)>,
}

fn write_stdin_json(inner: &Mutex<Inner>, expected_gen: Option<u64>, payload: &Value) -> bool {
    let Ok(mut line) = serde_json::to_string(payload) else {
        return false;
    };
    line.push('\n');
    let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(gen_id) = expected_gen
        && guard.generation != gen_id
    {
        return false;
    }
    guard.child_stdin.as_mut().is_some_and(|stdin| {
        stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()).is_ok()
    })
}

impl LocalServerManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Arc::new(Mutex::new(Inner::new())),
            startup: tokio::sync::Mutex::new(()),
            notify: Arc::new(Notify::new()),
            rpc_handler: Arc::new(Mutex::new(None)),
            relay_stream_handler: Arc::new(Mutex::new(None)),
            remote_desktop_handler: Arc::new(Mutex::new(None)),
            remote_desktop_state: Arc::new(Mutex::new((false, false))),
            notification_handler: Arc::new(Mutex::new(None)),
            desktop_updater: OnceLock::new(),
        })
    }

    pub fn register_desktop_updater(&self, host: &HostChannel, metadata: Value) {
        let _ = self.desktop_updater.set((host.clone(), metadata));
        let inner = Arc::clone(&self.inner);
        host.handle("desktop.hostUpdate.reply", move |call| {
            let data = call.data();
            let Some(generation) = data.get("generation").and_then(Value::as_u64) else {
                return call.reject("invalid_update_reply");
            };
            let frame = if let Some(progress) = data.get("progress").and_then(Value::as_f64) {
                json!({ "type": "rpcProgress", "id": data["id"], "progress": progress })
            } else {
                json!({ "type": "rpcResponse", "id": data["id"], "ok": data["ok"], "release": data["release"] })
            };
            if write_stdin_json(&inner, Some(generation), &frame) {
                call.resolve(Value::Null);
            } else {
                call.reject("desktop_update_gateway_retired");
            }
        });
    }

    pub fn set_host_rpc_handler(
        &self,
        rt: TokioHandle,
        handler: HostRpcHandler,
    ) {
        let mut guard = self.rpc_handler.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some((rt, handler));
    }

    pub fn set_relay_stream_handler(
        &self,
        rt: TokioHandle,
        handler: RelayStreamHandler,
    ) {
        let mut guard = self.relay_stream_handler.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some((rt, handler));
    }

    pub fn set_open_remote_desktop_handler(&self, handler: OpenRemoteDesktopHandler) {
        let mut guard = self
            .remote_desktop_handler
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(handler);
    }

    pub fn notify_remote_desktop_state(&self, supported: bool, enabled: bool) {
        {
            let mut guard = self
                .remote_desktop_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *guard = (supported, enabled);
        }
        write_stdin_json(
            &self.inner,
            None,
            &json!({
                "type": "remoteDesktopState",
                "supported": supported,
                "enabled": enabled,
                "platform": crate::os::platform_name(),
                "protocolVersion": 2,
                "codecs": ["h264", "jpeg"],
                "virtualDisplay": true,
            }),
        );
    }

    pub fn set_notification_handler(&self, handler: DesktopNotificationHandler) {
        let mut guard = self
            .notification_handler
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(handler);
    }

    pub fn notify_hosts_changed(&self) {
        write_stdin_json(&self.inner, None, &json!({ "type": "hostsChanged" }));
    }

    pub fn is_disabled() -> bool {
        matches!(
            std::env::var("YURI_NSH_NO_LOCAL_SERVER")
                .ok()
                .as_deref()
                .map(str::trim),
            Some("1" | "true" | "TRUE" | "yes")
        )
    }

    pub fn status(&self) -> Value {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.phase == LocalServerPhase::Ready && !guard.child_is_alive() {
            guard.phase = LocalServerPhase::Stopped;
            guard.ready = None;
        }
        guard.status_json()
    }

    pub fn ready_info(&self) -> Option<LocalServerReady> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.phase == LocalServerPhase::Ready && guard.child_is_alive() {
            return guard.ready.clone();
        }
        None
    }

    pub fn update_opencode_health(&self, running: bool, ready: bool) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(info) = guard.ready.as_mut() {
            info.open_code_running = running;
            info.open_code_ready = ready || running;
        }
    }

    pub fn start_in_background(self: &Arc<Self>) {
        if Self::is_disabled() {
            return;
        }
        let _ = self.spawn_if_needed();
    }

    fn spawn_if_needed(self: &Arc<Self>) -> Result<(), String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.shutting_down {
            return Err("local_server_stopped".to_owned());
        }
        if guard.phase == LocalServerPhase::Ready && guard.child_is_alive() {
            return Ok(());
        }
        if guard.phase == LocalServerPhase::Starting && guard.child_is_alive() {
            return Ok(());
        }

        let (runtime_bin, runtime_kind) = match find_gateway_runtime() {
            Ok(p) => p,
            Err(err) => {
                guard.phase = LocalServerPhase::Error;
                guard.error = Some(err.clone());
                self.notify.notify_waiters();
                return Err(err);
            }
        };
        let entry = match find_local_server_entry() {
            Ok(p) => p,
            Err(err) => {
                guard.phase = LocalServerPhase::Error;
                guard.error = Some(err.clone());
                self.notify.notify_waiters();
                return Err(err);
            }
        };

        guard.generation += 1;
        let gen_id = guard.generation;
        guard.phase = LocalServerPhase::Starting;
        guard.ready = None;
        guard.error = None;
        guard.logs.clear();

        let mut cmd = Command::new(&runtime_bin);
        if runtime_kind == "bun"
            && std::env::var("YURI_GATEWAY_NO_SMOL").ok().as_deref() != Some("1")
        {
            cmd.arg("--smol");
        }
        cmd.arg(&entry)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("PATH", resolve_login_path())
            .env("YURI_NSH_DESKTOP_APP_DATA", app_data_dir())
            .env("YURI_GATEWAY_RUNTIME_KIND", runtime_kind)
            .env("NO_PROXY", "localhost,127.0.0.1")
            .env("no_proxy", "localhost,127.0.0.1");
        if let Some((_, metadata)) = self.desktop_updater.get() {
            cmd.env("YURI_NSH_DESKTOP_UPDATER", metadata.to_string());
        } else {
            cmd.env_remove("YURI_NSH_DESKTOP_UPDATER");
        }

        if let Some(parent) = entry.parent() {
            cmd.current_dir(parent);
        }

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                let msg = format!(
                    "Failed to spawn local Yuri Gateway ({runtime_kind} at {}): {err}",
                    runtime_bin.display()
                );
                guard.phase = LocalServerPhase::Error;
                guard.error = Some(msg.clone());
                self.notify.notify_waiters();
                return Err(msg);
            }
        };

        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        guard.child = Some(child);
        guard.child_stdin = stdin;
        drop(guard);

        // Push current remote desktop host state immediately so newly spawned gateways know capability flags.
        {
            let (supported, enabled) = *self
                .remote_desktop_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            write_stdin_json(
                &self.inner,
                Some(gen_id),
                &json!({
                    "type": "remoteDesktopState",
                    "supported": supported,
                    "enabled": enabled,
                    "platform": crate::os::platform_name(),
                    "protocolVersion": 2,
                    "codecs": ["h264", "jpeg"],
                    "virtualDisplay": true,
                }),
            );
        }

        if let Some(out) = stdout {
            let inner = Arc::clone(&self.inner);
            let notify = Arc::clone(&self.notify);
            let rpc_handler = Arc::clone(&self.rpc_handler);
            let relay_stream_handler = Arc::clone(&self.relay_stream_handler);
            let remote_desktop_handler = Arc::clone(&self.remote_desktop_handler);
            let notification_handler = Arc::clone(&self.notification_handler);
            let updater_host = self.desktop_updater.get().map(|(host, _)| host.clone());
            std::thread::Builder::new()
                .name("yuri-local-server-stdout".into())
                .spawn(move || {
                    let active_relay_streams: Arc<Mutex<HashMap<String, tokio::task::JoinHandle<()>>>> =
                        Arc::new(Mutex::new(HashMap::new()));
                    let reader = BufReader::new(out);
                    for line in reader.lines().map_while(Result::ok) {
                        if let Some(raw_json) = line.strip_prefix(EVENT_PREFIX) {
                            if let Ok(val) = serde_json::from_str::<Value>(raw_json) {
                                match val.get("type").and_then(Value::as_str) {
                                    Some("ready") => {
                                        let url = val.get("url").and_then(Value::as_str).unwrap_or("").to_owned();
                                        let port = val.get("port").and_then(Value::as_u64).unwrap_or(0) as u16;
                                        let client_token = val
                                            .get("clientToken")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .to_owned();
                                        let open_code_ready = val
                                            .get("openCodeReady")
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false);
                                        let open_code_running = val
                                            .get("openCodeRunning")
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false);
                                        let ready_runtime_kind = val
                                            .get("runtimeKind")
                                            .and_then(Value::as_str)
                                            .unwrap_or(runtime_kind)
                                            .to_owned();
                                        let native_engine_mode = val
                                            .get("nativeEngineMode")
                                            .and_then(Value::as_str)
                                            .unwrap_or("ts-fallback")
                                            .to_owned();
                                        let open_code_mode = val
                                            .get("openCodeMode")
                                            .and_then(Value::as_str)
                                            .unwrap_or("shared-service")
                                            .to_owned();
                                        if !url.is_empty() && port > 0 {
                                            let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                                            if g.generation == gen_id {
                                                g.ready = Some(LocalServerReady {
                                                    url,
                                                    port,
                                                    client_token,
                                                    open_code_ready,
                                                    open_code_running,
                                                    runtime_kind: ready_runtime_kind,
                                                    native_engine_mode,
                                                    open_code_mode,
                                                    terminal_available: val["terminalAvailable"].as_bool().unwrap_or(!cfg!(windows)),
                                                });
                                                g.phase = LocalServerPhase::Ready;
                                                g.error = None;
                                                notify.notify_waiters();
                                            }
                                        }
                                    }
                                    Some("error") => {
                                        let msg = val
                                            .get("message")
                                            .and_then(Value::as_str)
                                            .unwrap_or("Local server startup failed")
                                            .to_owned();
                                        let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                                        if g.generation == gen_id {
                                            g.phase = LocalServerPhase::Error;
                                            g.error = Some(msg);
                                            notify.notify_waiters();
                                        }
                                    }
                                    Some("notification") => {
                                        let is_current = {
                                            let g = inner.lock().unwrap_or_else(|e| e.into_inner());
                                            g.generation == gen_id
                                        };
                                        if is_current
                                            && let Some(payload) = val.get("payload")
                                            && payload.is_object()
                                        {
                                            let handler = notification_handler
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner())
                                                .clone();
                                            if let Some(cb) = handler {
                                                cb(payload.clone());
                                            }
                                        }
                                    }
                                    Some("rpc") => {
                                        let req_id = val
                                            .get("id")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .to_owned();
                                        let method = val
                                            .get("method")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .to_owned();
                                        let host_id = val
                                            .get("hostId")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .trim()
                                            .to_owned();
                                        if !req_id.is_empty() && matches!(method.as_str(), "prepareSshHost" | "relayRequest") {
                                            let registered = rpc_handler
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner())
                                                .clone();
                                            if let Some((rt_handle, handler)) = registered {
                                                let inner_reply = Arc::clone(&inner);
                                                rt_handle.spawn(async move {
                                                    let resp = match handler(host_id, val).await {
                                                        Ok(mut result) => {
                                                            result["type"] = json!("rpcResponse");
                                                            result["id"] = json!(req_id);
                                                            result["ok"] = json!(true);
                                                            result
                                                        }
                                                        Err((code, status)) => json!({
                                                            "type": "rpcResponse",
                                                            "id": req_id,
                                                            "ok": false,
                                                            "code": code,
                                                            "status": status,
                                                        }),
                                                    };
                                                    write_stdin_json(&inner_reply, Some(gen_id), &resp);
                                                });
                                            } else {
                                                write_stdin_json(
                                                    &inner,
                                                    Some(gen_id),
                                                    &json!({
                                                        "type": "rpcResponse",
                                                        "id": req_id,
                                                        "ok": false,
                                                        "code": "host_unavailable",
                                                        "status": 503,
                                                    }),
                                                );
                                            }
                                        } else if !req_id.is_empty() && method == "relayStreamOpen" {
                                            let registered = relay_stream_handler
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner())
                                                .clone();
                                            if let Some((rt_handle, handler)) = registered {
                                                let inner_reply = Arc::clone(&inner);
                                                let streams_map = Arc::clone(&active_relay_streams);
                                                let stream_id = req_id.clone();
                                                let stream_id_task = req_id.clone();
                                                let handle = rt_handle.spawn(async move {
                                                    match handler(host_id, val).await {
                                                        Ok((status, mut chunk_rx, mut done_rx, _lease)) => {
                                                            let ok_write = write_stdin_json(
                                                                &inner_reply,
                                                                Some(gen_id),
                                                                &json!({
                                                                    "type": "rpcResponse",
                                                                    "id": stream_id_task,
                                                                    "ok": true,
                                                                    "status": status,
                                                                    "contentType": "text/event-stream",
                                                                }),
                                                            );
                                                            if !ok_write {
                                                                streams_map
                                                                    .lock()
                                                                    .unwrap_or_else(|e| e.into_inner())
                                                                    .remove(&stream_id_task);
                                                                return;
                                                            }
                                                            if (200..300).contains(&status) {
                                                                loop {
                                                                    tokio::select! {
                                                                        chunk = chunk_rx.recv() => {
                                                                            let Some(bytes) = chunk else { break; };
                                                                            if bytes.is_empty() { continue; }
                                                                            if !write_stdin_json(
                                                                                &inner_reply,
                                                                                Some(gen_id),
                                                                                &json!({
                                                                                    "type": "relayStreamChunk",
                                                                                    "id": stream_id_task,
                                                                                    "chunk": STANDARD.encode(&bytes),
                                                                                }),
                                                                            ) {
                                                                                break;
                                                                            }
                                                                        }
                                                                        _ = &mut done_rx => {
                                                                            while let Ok(bytes) = chunk_rx.try_recv() {
                                                                                if !bytes.is_empty() {
                                                                                    let _ = write_stdin_json(
                                                                                        &inner_reply,
                                                                                        Some(gen_id),
                                                                                        &json!({
                                                                                            "type": "relayStreamChunk",
                                                                                            "id": stream_id_task,
                                                                                            "chunk": STANDARD.encode(&bytes),
                                                                                        }),
                                                                                    );
                                                                                }
                                                                            }
                                                                            break;
                                                                        }
                                                                    }
                                                                }
                                                            }
                                                            let _ = write_stdin_json(
                                                                &inner_reply,
                                                                Some(gen_id),
                                                                &json!({
                                                                    "type": "relayStreamEnd",
                                                                    "id": stream_id_task,
                                                                }),
                                                            );
                                                        }
                                                        Err((code, status)) => {
                                                            write_stdin_json(
                                                                &inner_reply,
                                                                Some(gen_id),
                                                                &json!({
                                                                    "type": "rpcResponse",
                                                                    "id": stream_id_task,
                                                                    "ok": false,
                                                                    "code": code,
                                                                    "status": status,
                                                                }),
                                                            );
                                                        }
                                                    }
                                                    streams_map
                                                        .lock()
                                                        .unwrap_or_else(|e| e.into_inner())
                                                        .remove(&stream_id_task);
                                                });
                                                active_relay_streams
                                                    .lock()
                                                    .unwrap_or_else(|e| e.into_inner())
                                                    .insert(stream_id, handle);
                                            } else {
                                                write_stdin_json(
                                                    &inner,
                                                    Some(gen_id),
                                                    &json!({
                                                        "type": "rpcResponse",
                                                        "id": req_id,
                                                        "ok": false,
                                                        "code": "host_unavailable",
                                                        "status": 503,
                                                    }),
                                                );
                                            }
                                        } else if method == "relayStreamClose" {
                                            let stream_id = val
                                                .get("streamId")
                                                .and_then(Value::as_str)
                                                .unwrap_or(&req_id);
                                            if let Some(handle) = active_relay_streams
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner())
                                                .remove(stream_id)
                                            {
                                                handle.abort();
                                            }
                                        } else if !req_id.is_empty() && method == "openRemoteDesktop" {
                                            let handler = remote_desktop_handler
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner())
                                                .clone();
                                            let resp = match handler {
                                                Some(cb) => match cb() {
                                                    Ok(ticket) => json!({
                                                        "type": "rpcResponse",
                                                        "id": req_id,
                                                        "ok": true,
                                                        "port": ticket.port,
                                                        "ticket": ticket.ticket,
                                                    }),
                                                    Err((code, status)) => json!({
                                                        "type": "rpcResponse",
                                                        "id": req_id,
                                                        "ok": false,
                                                        "code": code,
                                                        "status": status,
                                                    }),
                                                },
                                                None => json!({
                                                    "type": "rpcResponse",
                                                    "id": req_id,
                                                    "ok": false,
                                                    "code": "unsupported",
                                                    "status": 501,
                                                }),
                                            };
                                            write_stdin_json(&inner, Some(gen_id), &resp);
                                        } else if !req_id.is_empty() && matches!(method.as_str(),
                                            "desktopUpdateInspect" | "desktopUpdateDownload" | "desktopUpdateRestart" | "desktopUpdateCancel") {
                                            let mut request = val;
                                            request["generation"] = json!(gen_id);
                                            if updater_host.as_ref().is_none_or(|host| host.send("desktop.hostUpdate.request", request).is_err()) {
                                                write_stdin_json(&inner, Some(gen_id), &json!({
                                                    "type": "rpcResponse", "id": req_id, "ok": false,
                                                }));
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        } else if !line.trim().is_empty() {
                            let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                            if g.generation == gen_id {
                                g.push_log(line);
                            }
                        }
                    }

                    // Stdout closed: abort any active relay SSE streams owned by this child generation.
                    for (_, handle) in active_relay_streams
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .drain()
                    {
                        handle.abort();
                    }

                    // Stdout closed: if server never reached ready, report unexpected exit.
                    let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                    if g.generation == gen_id {
                        if g.phase == LocalServerPhase::Starting {
                            g.phase = LocalServerPhase::Error;
                            if g.error.is_none() {
                                let tail = g.logs.back().cloned().unwrap_or_else(|| {
                                    "Local Yuri server exited before becoming ready".to_owned()
                                });
                                g.error = Some(tail);
                            }
                        } else if g.phase == LocalServerPhase::Ready {
                            g.phase = LocalServerPhase::Stopped;
                            g.ready = None;
                        }
                        notify.notify_waiters();
                    }
                })
                .ok();
        }

        if let Some(err_stream) = stderr {
            let inner = Arc::clone(&self.inner);
            std::thread::Builder::new()
                .name("yuri-local-server-stderr".into())
                .spawn(move || {
                    let reader = BufReader::new(err_stream);
                    for line in reader.lines().map_while(Result::ok) {
                        if !line.trim().is_empty() {
                            let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                            if g.generation == gen_id {
                                g.push_log(line);
                            }
                        }
                    }
                })
                .ok();
        }

        Ok(())
    }

    pub async fn ensure_ready(self: &Arc<Self>, timeout_secs: u64) -> Result<LocalServerReady, String> {
        let _startup = self.startup.lock().await;
        self.ensure_healthy(timeout_secs, true).await
    }

    async fn ensure_healthy(self: &Arc<Self>, timeout_secs: u64, recover: bool) -> Result<LocalServerReady, String> {
        let attempts = if recover { 2 } else { 1 };
        for attempt in 0..attempts {
            match self.wait_for_child(timeout_secs).await {
                Ok(info) => {
                    for probe in 0..2 {
                        if probe != 0 {
                            tokio::time::sleep(Duration::from_millis(250)).await;
                        }
                        if let Some((running, ready)) = crate::bridge::probe_local_gateway(&info.url).await {
                            self.update_opencode_health(running, ready);
                            return self.ready_info().ok_or_else(|| "local_server_stopped".to_owned());
                        }
                    }
                }
                Err(err) if err == "local_server_start_timeout" => {}
                Err(err) => return Err(err),
            }
            // Reap only our own child. The independent OpenCode service may be shared.
            self.stop_child(false);
            if attempt + 1 < attempts {
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        }
        Err("local_server_unresponsive".to_owned())
    }

    async fn wait_for_child(self: &Arc<Self>, timeout_secs: u64) -> Result<LocalServerReady, String> {
        if Self::is_disabled() {
            return Err("local_server_disabled".to_owned());
        }
        self.spawn_if_needed()?;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);
        loop {
            let notified = self.notify.notified();
            {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                match g.phase {
                    LocalServerPhase::Ready => {
                        if g.child_is_alive()
                            && let Some(info) = g.ready.clone()
                        {
                            return Ok(info);
                        }
                        g.phase = LocalServerPhase::Stopped;
                        g.ready = None;
                        drop(g);
                        self.spawn_if_needed()?;
                        continue;
                    }
                    LocalServerPhase::Error => {
                        return Err(g
                            .error
                            .clone()
                            .unwrap_or_else(|| "local_server_failed".to_owned()));
                    }
                    LocalServerPhase::Stopped => {
                        drop(g);
                        self.spawn_if_needed()?;
                        continue;
                    }
                    LocalServerPhase::Starting => {}
                }
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return Err("local_server_start_timeout".to_owned());
            }
        }
    }

    pub async fn restart(self: &Arc<Self>) -> Result<LocalServerReady, String> {
        let _startup = self.startup.lock().await;
        self.stop_child(false);
        tokio::time::sleep(Duration::from_millis(150)).await;
        self.ensure_healthy(30, false).await
    }

    pub fn shutdown(&self) {
        self.stop_child(true);
    }

    fn stop_child(&self, permanent: bool) {
        let (stdin, mut child) = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.shutting_down |= permanent;
            g.generation += 1;
            g.phase = LocalServerPhase::Stopped;
            g.ready = None;
            (g.child_stdin.take(), g.child.take())
        };
        self.notify.notify_waiters();
        // Closing stdin signals local-server.mjs to call handle.stop() cleanly.
        drop(stdin);
        if let Some(ref mut proc) = child {
            for _ in 0..15 {
                if matches!(proc.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = proc.kill();
            let _ = proc.wait();
        }
    }
}

impl Drop for LocalServerManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub(crate) fn resolve_login_path() -> &'static str {
    static PATH_CACHE: OnceLock<String> = OnceLock::new();
    PATH_CACHE
        .get_or_init(|| {
            let current = std::env::var("PATH").unwrap_or_default();
            #[cfg(not(target_os = "windows"))]
            {
                augment_unix_path(&current)
            }
            #[cfg(target_os = "windows")]
            {
                let mut parts: Vec<String> = current
                    .split(';')
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
                    .collect();
                for extra in [
                    std::env::var("USERPROFILE")
                        .map(|h| format!(r"{h}\.bun\bin"))
                        .unwrap_or_default(),
                    r"C:\Program Files\nodejs".to_owned(),
                    std::env::var("USERPROFILE")
                        .map(|h| format!(r"{h}\.opencode\bin"))
                        .unwrap_or_default(),
                    std::env::var("APPDATA")
                        .map(|a| format!(r"{a}\npm"))
                        .unwrap_or_default(),
                ] {
                    if !extra.is_empty() && !parts.iter().any(|p| p.eq_ignore_ascii_case(&extra)) {
                        parts.push(extra);
                    }
                }
                parts.join(";")
            }
        })
        .as_str()
}

#[cfg(not(target_os = "windows"))]
fn parse_semver_dir(name: &str) -> (u32, u32, u32) {
    let trimmed = name.trim_start_matches('v');
    let mut it = trimmed.split('.');
    let major = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let minor = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let patch = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    (major, minor, patch)
}

#[cfg(not(target_os = "windows"))]
fn collect_versioned_node_bins(root: &Path, sub: &[&str]) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut found: Vec<((u32, u32, u32), PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let ver_name = entry.file_name().to_string_lossy().to_string();
        let mut bin_dir = entry.path();
        for seg in sub {
            bin_dir = bin_dir.join(seg);
        }
        if bin_dir.join("node").is_file() {
            found.push((parse_semver_dir(&ver_name), bin_dir));
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found
        .into_iter()
        .map(|(_, p)| p.to_string_lossy().to_string())
        .collect()
}

#[cfg(not(target_os = "windows"))]
fn augment_unix_path(base: &str) -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut parts: Vec<String> = base
        .split(':')
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .collect();
    let mut extras: Vec<String> = Vec::new();
    if !home.is_empty() {
        let home_path = Path::new(&home);
        // Prefer Node 24+ from version managers (fnm, nvm, mise, volta, asdf) without spawning a blocking login shell.
        extras.extend(collect_versioned_node_bins(
            &home_path.join(".local/share/fnm/node-versions"),
            &["installation", "bin"],
        ));
        extras.extend(collect_versioned_node_bins(
            &home_path.join("Library/Application Support/fnm/node-versions"),
            &["installation", "bin"],
        ));
        extras.extend(collect_versioned_node_bins(
            &home_path.join(".nvm/versions/node"),
            &["bin"],
        ));
        extras.extend(collect_versioned_node_bins(
            &home_path.join(".local/share/mise/installs/node"),
            &["bin"],
        ));
        extras.push(format!("{home}/.opencode/bin"));
        extras.push(format!("{home}/.bun/bin"));
        extras.push(format!("{home}/.volta/bin"));
        extras.push(format!("{home}/.asdf/shims"));
        extras.push(format!("{home}/.local/bin"));
    }
    extras.push("/opt/homebrew/bin".to_owned());
    extras.push("/usr/local/bin".to_owned());

    for extra in extras {
        if !extra.is_empty() && !parts.iter().any(|p| p == &extra) {
            parts.push(extra);
        }
    }
    parts.join(":")
}

fn find_binary_on_path(exe_name: &str) -> Option<PathBuf> {
    let sep = if cfg!(target_os = "windows") { ';' } else { ':' };
    for dir in resolve_login_path().split(sep) {
        if dir.trim().is_empty() {
            continue;
        }
        let candidate = Path::new(dir).join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn find_bundled_runtime(folder: &str, exe_name: &str) -> Option<PathBuf> {
    let exe = std::env::current_exe().and_then(|p| p.canonicalize()).ok()?;
    #[cfg(target_os = "macos")]
    if let Some(contents) = exe.parent().and_then(Path::parent) {
        let bundled = contents.join("Resources").join(folder).join("bin").join(exe_name);
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    #[cfg(target_os = "windows")]
    if let Some(parent) = exe.parent() {
        let bundled = parent.join(folder).join(exe_name);
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    None
}

/// Prefer Bun for the Effect v4 + Rust FFI Yuri Gateway (`Bun.serve`, `bun:sqlite`, `bun:ffi`),
/// and fall back cleanly to Node.js >= 22.13 (`http.createServer`, `node:sqlite`, Rust sidecar).
fn find_gateway_runtime() -> Result<(PathBuf, &'static str), String> {
    if let Ok(custom) = std::env::var("YURI_GATEWAY_RUNTIME_BIN") {
        let p = PathBuf::from(custom.trim());
        if p.is_file() {
            let kind = p
                .file_stem()
                .and_then(|s| s.to_str())
                .map(|s| if s.eq_ignore_ascii_case("bun") { "bun" } else { "node" })
                .unwrap_or("bun");
            return Ok((p, kind));
        }
    }

    // 1. Bun (primary runtime for Yuri Gateway + Rust FFI)
    if let Ok(custom) = std::env::var("YURI_BUN_BIN") {
        let p = PathBuf::from(custom.trim());
        if p.is_file() {
            return Ok((p, "bun"));
        }
    }
    let bun_exe = if cfg!(target_os = "windows") { "bun.exe" } else { "bun" };
    if let Some(bundled) = find_bundled_runtime("bun", bun_exe) {
        return Ok((bundled, "bun"));
    }
    if let Some(found) = find_binary_on_path(bun_exe) {
        return Ok((found, "bun"));
    }

    // 2. Node.js >= 22.13 (dual-runtime fallback)
    if let Ok(custom) = std::env::var("YURI_NODE_BIN") {
        let p = PathBuf::from(custom.trim());
        if p.is_file() {
            return Ok((p, "node"));
        }
    }
    let node_exe = if cfg!(target_os = "windows") { "node.exe" } else { "node" };
    if let Some(bundled) = find_bundled_runtime("node", node_exe) {
        return Ok((bundled, "node"));
    }
    if let Some(found) = find_binary_on_path(node_exe) {
        return Ok((found, "node"));
    }

    Err(
        "Neither Bun nor Node.js 22.13+ was found on PATH (set YURI_BUN_BIN / YURI_NODE_BIN or install Bun)"
            .to_owned(),
    )
}

pub(crate) async fn install_opencode(progress: impl Fn(Value)) -> Result<String, Value> {
    use tokio::io::AsyncBufReadExt;
    static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _lock = INSTALL.lock().await;
    let prepare_failed = || json!({ "installFailure": "prepare" });
    let (runtime, _) = find_gateway_runtime().map_err(|_| prepare_failed())?;
    let entry = find_local_server_entry().map_err(|_| prepare_failed())?;
    let mut cmd = tokio::process::Command::new(runtime);
    if let Some((proxy, bypass)) = crate::system_proxy::download_proxy() {
        cmd.env("HTTPS_PROXY", proxy)
            .env("NO_PROXY", &bypass)
            .env("no_proxy", bypass);
    }
    cmd.arg(entry)
        .arg("--install-opencode")
        .arg("--progress")
        .env("YURI_NSH_DESKTOP_APP_DATA", app_data_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = cmd.spawn().map_err(|_| prepare_failed())?;
    let stderr = child.stderr.take().ok_or_else(prepare_failed)?;
    let read_progress = async {
        let mut lines = tokio::io::BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Some(frame) = line.strip_prefix(EVENT_PREFIX) else { continue };
            let Ok(event) = serde_json::from_str::<Value>(frame) else { continue };
            match event["stage"].as_str() {
                Some("download") => progress(json!({
                    "stage": "download", "received": event["received"].as_u64(), "total": event["total"].as_u64()
                })),
                Some("retry") => progress(json!({ "stage": "retry", "attempt": event["attempt"].as_u64() })),
                Some(stage @ ("integrity" | "extract" | "write" | "probe")) => progress(json!({ "stage": stage })),
                _ => {}
            }
        }
    };
    let (output, ()) = tokio::join!(child.wait_with_output(), read_progress);
    let output = output.map_err(|_| prepare_failed())?;
    if !output.status.success() {
        let failure = serde_json::from_slice::<Value>(&output.stdout).unwrap_or_default();
        let stage = failure["stage"].as_str().filter(|s| matches!(*s,
            "download" | "integrity" | "extract" | "write" | "probe"
        )).unwrap_or("prepare");
        let code = failure["code"].as_str().filter(|s| matches!(*s,
            "EPERM" | "EACCES" | "EBUSY" | "ETIMEDOUT" | "ENOENT" | "ENOSPC"
        ));
        return Err(json!({ "installFailure": stage, "code": code, "attempts": failure["attempts"].as_u64() }));
    }
    let binary: String = serde_json::from_slice(&output.stdout).map_err(|_| prepare_failed())?;
    if !Path::new(&binary).is_absolute() || !Path::new(&binary).is_file() {
        return Err(prepare_failed());
    }
    Ok(binary)
}

fn find_local_server_entry() -> Result<PathBuf, String> {
    if let Ok(custom) = std::env::var("YURI_LOCAL_SERVER_ENTRY") {
        let p = PathBuf::from(custom.trim());
        if p.is_file() {
            return Ok(p);
        }
    }

    if let Ok(exe) = std::env::current_exe().and_then(|p| p.canonicalize()) {
        #[cfg(target_os = "macos")]
        if let Some(contents) = exe.parent().and_then(Path::parent) {
            let bundled = contents.join("Resources").join("server").join("local-server.mjs");
            if bundled.is_file() {
                return Ok(bundled);
            }
        }
        #[cfg(target_os = "windows")]
        if let Some(parent) = exe.parent() {
            let bundled = parent.join("server").join("local-server.mjs");
            if bundled.is_file() {
                return Ok(bundled);
            }
        }

        // Dev / workspace build: walk upward from target/debug/yuri-nsh-desktop or .nsh/out/desktop/YuriNative.app.
        let mut cursor = exe.parent();
        for _ in 0..8 {
            let Some(dir) = cursor else { break };
            for rel in [
                "local-server.mjs",
                "desktop/local-server.mjs",
                "packages/nsh/desktop/local-server.mjs",
            ] {
                let cand = dir.join(rel);
                if cand.is_file() {
                    return Ok(cand);
                }
            }
            cursor = dir.parent();
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        for rel in [
            "local-server.mjs",
            "desktop/local-server.mjs",
            "packages/nsh/desktop/local-server.mjs",
        ] {
            let cand = cwd.join(rel);
            if cand.is_file() {
                return Ok(cand);
            }
        }
    }

    Err("Local Yuri server entrypoint (local-server.mjs) not found".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boots_vnext_gateway_end_to_end_and_shuts_down_cleanly() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");

        let unique = format!(
            "yuri-nsh-rust-gw-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        );
        let tmp_dir = std::env::temp_dir().join(unique);
        let data_dir = tmp_dir.join("yuri");
        std::fs::create_dir_all(&data_dir).expect("create temp data dir");

        let entry = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("local-server.mjs");
        assert!(entry.is_file(), "local-server.mjs must exist");

        // SAFETY: isolated single test configuring child env before spawning LocalServerManager.
        unsafe {
            std::env::set_var("YURI_LOCAL_SERVER_ENTRY", &entry);
            std::env::set_var("YURI_NSH_DATA_DIR", &tmp_dir);
            std::env::set_var("YURI_DATA_DIR", &data_dir);
            std::env::set_var("YURI_DEV", "1");
            std::env::set_var("YURI_OPENCODE_MODE", "builtin");
        }

        let mgr = LocalServerManager::new();
        let ready = rt
            .block_on(mgr.ensure_ready(20))
            .expect("LocalServerManager should boot vNext Gateway");

        assert!(ready.port > 0, "gateway port should be bound");
        assert!(ready.url.starts_with("http://127.0.0.1:"));
        assert!(!ready.client_token.is_empty(), "desktop-local client token should be minted");
        assert!(ready.open_code_ready, "built-in OpenCode should be ready");
        assert!(ready.open_code_running, "built-in OpenCode should be running");
        assert_eq!(ready.open_code_mode, "builtin");
        assert!(
            ready.runtime_kind == "bun" || ready.runtime_kind == "node",
            "unexpected runtime_kind: {}",
            ready.runtime_kind
        );

        let status = mgr.status();
        assert_eq!(status.get("state").and_then(Value::as_str), Some("ready"));
        assert_eq!(status.get("openCodeMode").and_then(Value::as_str), Some("builtin"));

        // Dev mode must never claim the production relay-host.lock.
        assert!(!data_dir.join("relay-host.lock").exists());

        // Simulate a still-running child with a stale endpoint. Concurrent callers
        // must converge on a single replacement, not publish the old Ready record.
        let stale = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let stale_url = format!("http://{}", stale.local_addr().unwrap());
        let generation = {
            let mut state = mgr.inner.lock().unwrap();
            state.ready.as_mut().unwrap().url = stale_url.clone();
            state.generation
        };
        let (first, second) = rt.block_on(async {
            tokio::join!(mgr.ensure_ready(20), mgr.ensure_ready(20))
        });
        let recovered = first.unwrap();
        let other = second.unwrap();
        let new_generation = mgr.inner.lock().unwrap().generation;
        mgr.shutdown();
        assert_eq!(rt.block_on(mgr.ensure_ready(1)).unwrap_err(), "local_server_stopped");
        assert_ne!(recovered.url, stale_url);
        assert_eq!(recovered.url, other.url);
        assert_eq!(new_generation, generation + 2);
        let after = mgr.status();
        assert_eq!(after.get("state").and_then(Value::as_str), Some("stopped"));

        // SAFETY: restore env before exiting test.
        unsafe {
            std::env::remove_var("YURI_LOCAL_SERVER_ENTRY");
            std::env::remove_var("YURI_NSH_DATA_DIR");
            std::env::remove_var("YURI_DATA_DIR");
            std::env::remove_var("YURI_DEV");
            std::env::remove_var("YURI_OPENCODE_MODE");
        }
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
