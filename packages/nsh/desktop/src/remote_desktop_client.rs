//! Desktop NSH Remote Desktop Viewer client (PC-to-PC over Relay, Direct LAN, or SSH).
//!
//! Implements the v2 wire contract in `CONTRACT.md` §2 & §3:
//! - Connects to any saved host by optional `hostId` (or active selected host if omitted).
//! - Probes `GET /api/remote-desktop`, mints fresh scoped `/auth/url-token` for Relay/Direct WS,
//!   and opens `/api/remote-desktop/ws`.
//! - Races a 600ms E2EE LAN Direct TCP upgrade (`ring` AES-256-GCM) when `direct-offer` arrives,
//!   falling back seamlessly to WS if unreachable.
//! - Feeds incoming `"YR"` H.264 / JPEG binary frames directly into `remote_desktop_surface` by
//!   `owner` (zero Base64 / JS bridge roundtrip!), while preserving v1 Base64 `frame` fallback when
//!   no native surface is mounted.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use futures_util::{SinkExt, StreamExt};
use nsh_engine::HostChannel;
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::runtime::Handle;
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use crate::bridge::{BridgeState, perform_http_raw};
use crate::os::platform_name;
use crate::relay::{
    RelayTunnel, RelayWsMessage, TunnelInner, release_relay_ws, send_relay_ws_text,
};
use crate::remote_desktop::{
    DirectCipher, decode_hex_16, read_direct_record, w3c_code_to_macos_keycode,
    write_direct_record,
};
use crate::remote_desktop_surface;
use crate::ssh::SshManager;
use crate::store::SavedConnection;
use crate::stream::socket_url_token;

const MAX_SIGNAL_BYTES: usize = 96 * 1024;
const MAX_FRAME_BYTES: usize = 1024 * 1024;
const FRAME_TYPE_JSON: u8 = 0x01;
const FRAME_TYPE_JPEG: u8 = 0x02;
const FRAME_TYPE_VIDEO: u8 = 0x03;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct YrHeader {
    pub version: u8,
    pub codec: u8,
    pub flags: u8,
    pub width: u32,
    pub height: u32,
    pub seq: u32,
}

pub fn parse_yr_header(bytes: &[u8]) -> Option<YrHeader> {
    if bytes.len() < 16 || bytes[0] != b'Y' || bytes[1] != b'R' {
        return None;
    }
    let version = bytes[2];
    if version != 1 {
        return None;
    }
    let codec = bytes[3];
    let flags = bytes[4];
    let width = u32::from(u16::from_be_bytes([bytes[6], bytes[7]]));
    let height = u32::from(u16::from_be_bytes([bytes[8], bytes[9]]));
    let seq = u32::from_be_bytes([bytes[10], bytes[11], bytes[12], bytes[13]]);
    Some(YrHeader {
        version,
        codec,
        flags,
        width,
        height,
        seq,
    })
}

pub fn parse_jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    let mut i = 2usize;
    while i + 4 < bytes.len() {
        while i < bytes.len() && bytes[i] != 0xFF {
            i += 1;
        }
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = usize::from(u16::from_be_bytes([bytes[i], bytes[i + 1]]));
        if seg_len < 2 || i + seg_len > bytes.len() {
            break;
        }
        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof && seg_len >= 7 {
            let h = u32::from(u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]));
            let w = u32::from(u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]));
            if w > 0 && h > 0 {
                return Some((w, h));
            }
        }
        i += seg_len;
    }
    None
}

fn codec_label(codec: u8) -> &'static str {
    match codec {
        0x01 => "h264",
        0x02 => "hevc",
        0x03 => "jpeg",
        _ => "h264",
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct OpenOptions {
    pub owner: String,
    pub zoomed: bool,
    pub host_id: Option<String>,
    pub viewport: Option<(u32, u32, f64)>,
    pub device_kind: String,
    pub cursor_mode: String,
    pub quality: String,
    pub prefer_video: bool,
}

impl OpenOptions {
    pub fn parse(args: &Value) -> Result<Self, &'static str> {
        let owner = args
            .get("owner")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or("invalid_message")?
            .to_owned();
        let zoomed = args.get("zoomed").and_then(Value::as_bool).unwrap_or(false);
        let host_id = args
            .get("hostId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let viewport = args.get("viewport").and_then(|vp| {
            let w = vp.get("width")?.as_u64()? as u32;
            let h = vp.get("height")?.as_u64()? as u32;
            let scale = vp.get("scale").and_then(Value::as_f64).unwrap_or(1.0);
            if (200..=7680).contains(&w) && (200..=4320).contains(&h) {
                Some((w, h, scale.clamp(1.0, 4.0)))
            } else {
                None
            }
        });
        let device_kind = match args.get("deviceKind").and_then(Value::as_str) {
            Some("tablet") => "tablet",
            Some("phone") => "phone",
            _ => "desktop",
        }
        .to_owned();
        let cursor_mode = match args.get("cursorMode").and_then(Value::as_str) {
            Some("local") => "local",
            _ => "host",
        }
        .to_owned();
        let quality = match args.get("quality").and_then(Value::as_str) {
            Some("high") => "high",
            Some("saver") => "saver",
            _ => "auto",
        }
        .to_owned();
        let prefer_video = args
            .get("preferVideo")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        Ok(Self {
            owner,
            zoomed,
            host_id,
            viewport,
            device_kind,
            cursor_mode,
            quality,
            prefer_video,
        })
    }
}

pub fn validate_input_message(input: &Value) -> Result<Value, &'static str> {
    let msg_type = input
        .get("type")
        .and_then(Value::as_str)
        .ok_or("invalid_message")?;
    match msg_type {
        "release" => Ok(json!({ "type": "release" })),
        "pointer" => {
            let action = input
                .get("action")
                .and_then(Value::as_str)
                .ok_or("invalid_message")?;
            if !matches!(action, "move" | "down" | "up" | "click" | "right") {
                return Err("invalid_message");
            }
            let x = input.get("x").and_then(Value::as_f64).ok_or("invalid_message")?;
            let y = input.get("y").and_then(Value::as_f64).ok_or("invalid_message")?;
            if !x.is_finite() || !y.is_finite() || !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
                return Err("invalid_message");
            }
            let mut out = json!({ "type": "pointer", "action": action, "x": x, "y": y });
            if let Some(obj) = out.as_object_mut() {
                if let Some(btn) = input.get("button").and_then(Value::as_u64)
                    && btn <= 2
                {
                    obj.insert("button".into(), json!(btn));
                }
                if let Some(btns) = input.get("buttons").and_then(Value::as_u64)
                    && btns <= 31
                {
                    obj.insert("buttons".into(), json!(btns));
                }
                if let Some(mods) = input.get("modifiers").and_then(Value::as_u64)
                    && mods <= 31
                {
                    obj.insert("modifiers".into(), json!(mods));
                }
            }
            Ok(out)
        }
        "scroll" => {
            let dx = input.get("dx").and_then(Value::as_f64).ok_or("invalid_message")?;
            let dy = input.get("dy").and_then(Value::as_f64).ok_or("invalid_message")?;
            if !dx.is_finite() || !dy.is_finite() {
                return Err("invalid_message");
            }
            let mut out = json!({
                "type": "scroll",
                "dx": dx.clamp(-1000.0, 1000.0),
                "dy": dy.clamp(-1000.0, 1000.0),
            });
            if let Some(obj) = out.as_object_mut() {
                if let (Some(x), Some(y)) = (
                    input.get("x").and_then(Value::as_f64),
                    input.get("y").and_then(Value::as_f64),
                ) && x.is_finite()
                    && y.is_finite()
                    && (0.0..=1.0).contains(&x)
                    && (0.0..=1.0).contains(&y)
                {
                    obj.insert("x".into(), json!(x));
                    obj.insert("y".into(), json!(y));
                }
                if let Some(mods) = input.get("modifiers").and_then(Value::as_u64)
                    && mods <= 31
                {
                    obj.insert("modifiers".into(), json!(mods));
                }
            }
            Ok(out)
        }
        "text" => {
            let text = input.get("text").and_then(Value::as_str).ok_or("invalid_message")?;
            let utf16_len = text.encode_utf16().count();
            if utf16_len == 0 || utf16_len > 1024 {
                return Err("invalid_message");
            }
            Ok(json!({ "type": "text", "text": text }))
        }
        "key" => {
            let key = input.get("key").and_then(Value::as_str).ok_or("invalid_message")?;
            if !matches!(
                key,
                "Enter"
                    | "Backspace"
                    | "Tab"
                    | "Escape"
                    | "ArrowUp"
                    | "ArrowDown"
                    | "ArrowLeft"
                    | "ArrowRight"
                    | "Delete"
                    | "Home"
                    | "End"
                    | "PageUp"
                    | "PageDown"
            ) {
                return Err("invalid_message");
            }
            Ok(json!({ "type": "key", "key": key }))
        }
        "keyEvent" => {
            let action = input
                .get("action")
                .and_then(Value::as_str)
                .ok_or("invalid_message")?;
            if !matches!(action, "down" | "up") {
                return Err("invalid_message");
            }
            let code = input.get("code").and_then(Value::as_str).ok_or("invalid_message")?;
            // Validate strictly against the CONTRACT.md §2.4 W3C_KEY_CODE allowlist.
            if w3c_code_to_macos_keycode(code).is_none() {
                return Err("invalid_message");
            }
            let mut out = json!({ "type": "keyEvent", "action": action, "code": code });
            if let Some(obj) = out.as_object_mut() {
                if let Some(mods) = input.get("modifiers").and_then(Value::as_u64)
                    && mods <= 31
                {
                    obj.insert("modifiers".into(), json!(mods));
                }
                if let Some(rep) = input.get("repeat").and_then(Value::as_bool) {
                    obj.insert("repeat".into(), json!(rep));
                }
            }
            Ok(out)
        }
        _ => Err("invalid_message"),
    }
}

enum ClientCommand {
    SendJson(Value),
    SetZoom(bool),
    Ack(u64),
}

struct ActiveViewerSession {
    host_id: String,
    cmd_tx: mpsc::UnboundedSender<ClientCommand>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for ActiveViewerSession {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub struct RemoteDesktopClientManager {
    host: HostChannel,
    rt: Handle,
    bridge_state: Arc<Mutex<BridgeState>>,
    ssh_manager: Arc<SshManager>,
    sessions: Mutex<HashMap<String, ActiveViewerSession>>,
}

impl RemoteDesktopClientManager {
    pub fn new(
        host: HostChannel,
        rt: Handle,
        bridge_state: Arc<Mutex<BridgeState>>,
        ssh_manager: Arc<SshManager>,
    ) -> Arc<Self> {
        Arc::new(Self {
            host,
            rt,
            bridge_state,
            ssh_manager,
            sessions: Mutex::new(HashMap::new()),
        })
    }

    fn resolve_target(&self, id: Option<&str>) -> Result<(SavedConnection, Option<RelayTunnel>), String> {
        let mut guard = self.bridge_state.lock().unwrap_or_else(|e| e.into_inner());
        let mut target = if let Some(hid) = id {
            guard.resolve_connection_by_id(hid)?
        } else {
            guard.selected_and_tunnel()?
        };
        // If targeting an SSH host with an active forwarded URL, ensure we use it.
        if let Some(ref ssh_id) = target.0.ssh_host_id
            && let Some(active_url) = self.ssh_manager.active_connected_url(ssh_id)
        {
            target.0.url = active_url;
        }
        Ok(target)
    }

    pub async fn available(&self, id: &str) -> Result<bool, String> {
        if id.is_empty() || id == "local" { return Ok(false); }
        let (conn, tunnel) = self.resolve_target(Some(id))?;
        if conn.id != id { return Ok(false); }
        let (status, _, _, bytes) = perform_http_raw(
            &conn, tunnel, "/api/remote-desktop", "GET", None, HashMap::new(), 5,
        ).await?;
        if status != 200 { return Err("host_unavailable".to_owned()); }
        let body: Value = serde_json::from_slice(&bytes).map_err(|_| "invalid_message".to_owned())?;
        Ok(body["supported"] == true && body["enabled"] == true)
    }

    pub fn open(self: &Arc<Self>, args: &Value) -> Result<(), String> {
        let opts = OpenOptions::parse(args).map_err(str::to_owned)?;
        let (conn, tunnel) = self.resolve_target(opts.host_id.as_deref())?;

        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if map.contains_key(&opts.owner) {
            return Err("occupied".to_owned());
        }

        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let owner = opts.owner.clone();
        let host_id = conn.id.clone();
        let host_ch = self.host.clone();
        let task = self.rt.spawn(async move {
            run_viewer_session(host_ch, conn, tunnel, opts, cmd_rx).await;
        });

        map.insert(
            owner,
            ActiveViewerSession {
                host_id,
                cmd_tx,
                task,
            },
        );
        Ok(())
    }

    pub fn close(&self, owner: &str) {
        let removed = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(owner);
        drop(removed);
        remote_desktop_surface::flush_surface(owner);
    }

    pub fn stop_for_host(&self, host_id: &str) {
        let matching: Vec<String> = {
            let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            map.iter()
                .filter(|(_, s)| s.host_id == host_id)
                .map(|(k, _)| k.clone())
                .collect()
        };
        for owner in matching {
            self.close(&owner);
            let _ = self.host.send(
                "remoteDesktop.event",
                json!({
                    "owner": owner,
                    "type": "state",
                    "phase": "closed",
                    "code": "runtime_changed",
                }),
            );
        }
    }

    pub fn stop_all(&self) {
        let owners: Vec<String> = {
            let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(k, _)| k).collect()
        };
        for owner in owners {
            remote_desktop_surface::flush_surface(&owner);
        }
    }

    fn send_cmd(&self, owner: &str, cmd: ClientCommand) -> Result<(), String> {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let entry = map.get(owner).ok_or_else(|| "not_found".to_owned())?;
        entry
            .cmd_tx
            .send(cmd)
            .map_err(|_| "connection_failed".to_owned())
    }

    pub fn send_input(&self, args: &Value) -> Result<(), String> {
        let owner = args
            .get("owner")
            .and_then(Value::as_str)
            .ok_or("invalid_message")?;
        let input = args.get("input").ok_or("invalid_message")?;
        let validated = validate_input_message(input)?;
        self.send_cmd(owner, ClientCommand::SendJson(validated))
    }

    pub fn set_view(&self, args: &Value) -> Result<(), String> {
        let owner = args
            .get("owner")
            .and_then(Value::as_str)
            .ok_or("invalid_message")?;
        let zoomed = args
            .get("zoomed")
            .and_then(Value::as_bool)
            .ok_or("invalid_message")?;
        self.send_cmd(owner, ClientCommand::SetZoom(zoomed))
    }

    pub fn ack(&self, args: &Value) -> Result<(), String> {
        let owner = args
            .get("owner")
            .and_then(Value::as_str)
            .ok_or("invalid_message")?;
        let frame = args
            .get("frame")
            .and_then(Value::as_u64)
            .ok_or("invalid_message")?;
        self.send_cmd(owner, ClientCommand::Ack(frame))
    }

    pub fn resize(&self, args: &Value) -> Result<(), String> {
        let owner = args
            .get("owner")
            .and_then(Value::as_str)
            .ok_or("invalid_message")?;
        let width = args
            .get("width")
            .and_then(Value::as_u64)
            .filter(|&w| (200..=7680).contains(&w))
            .ok_or("invalid_message")?;
        let height = args
            .get("height")
            .and_then(Value::as_u64)
            .filter(|&h| (200..=4320).contains(&h))
            .ok_or("invalid_message")?;
        let scale = args
            .get("scale")
            .and_then(Value::as_f64)
            .filter(|s| s.is_finite() && (1.0..=4.0).contains(s))
            .unwrap_or(1.0);
        let mut msg = json!({
            "type": "resize",
            "width": width,
            "height": height,
            "scale": scale,
        });
        if let Some(dk) = args.get("deviceKind").and_then(Value::as_str)
            && matches!(dk, "desktop" | "tablet" | "phone")
            && let Some(obj) = msg.as_object_mut()
        {
            obj.insert("deviceKind".into(), json!(dk));
        }
        self.send_cmd(owner, ClientCommand::SendJson(msg))
    }

    pub fn set_cursor_mode(&self, args: &Value) -> Result<(), String> {
        let owner = args
            .get("owner")
            .and_then(Value::as_str)
            .ok_or("invalid_message")?;
        let mode = args
            .get("mode")
            .and_then(Value::as_str)
            .filter(|m| matches!(*m, "host" | "local"))
            .ok_or("invalid_message")?;
        self.send_cmd(
            owner,
            ClientCommand::SendJson(json!({ "type": "cursorMode", "mode": mode })),
        )
    }

    pub fn set_quality(&self, args: &Value) -> Result<(), String> {
        let owner = args
            .get("owner")
            .and_then(Value::as_str)
            .ok_or("invalid_message")?;
        let preset = args
            .get("preset")
            .and_then(Value::as_str)
            .filter(|p| matches!(*p, "auto" | "high" | "saver"))
            .ok_or("invalid_message")?;
        self.send_cmd(
            owner,
            ClientCommand::SendJson(json!({ "type": "quality", "preset": preset })),
        )
    }

    pub fn clipboard(&self, args: &Value) -> Result<(), String> {
        let owner = args
            .get("owner")
            .and_then(Value::as_str)
            .ok_or("invalid_message")?;
        let action = args
            .get("action")
            .and_then(Value::as_str)
            .filter(|a| matches!(*a, "set" | "get" | "sync"))
            .ok_or("invalid_message")?;
        let mut msg = json!({ "type": "clipboard", "action": action });
        if action == "set" {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .filter(|t| t.len() <= 65_536)
                .ok_or("invalid_message")?;
            if let Some(obj) = msg.as_object_mut() {
                obj.insert("text".into(), json!(text));
            }
        }
        self.send_cmd(owner, ClientCommand::SendJson(msg))
    }

    pub fn request_keyframe(&self, args: &Value) -> Result<(), String> {
        let owner = args
            .get("owner")
            .and_then(Value::as_str)
            .ok_or("invalid_message")?;
        self.send_cmd(owner, ClientCommand::SendJson(json!({ "type": "keyframe" })))
    }
}

// ---- WebSocket Abstraction (Relay Mux or Direct/SSH WS) ----

enum WsMsg {
    Text(String),
    Binary(Vec<u8>),
    Closed(u16),
}

enum RemoteSocket {
    Relay {
        id: u32,
        inner: Arc<TunnelInner>,
        rx: mpsc::UnboundedReceiver<RelayWsMessage>,
    },
    Direct {
        tx: mpsc::UnboundedSender<String>,
        rx: mpsc::Receiver<WsMsg>,
        task: tokio::task::JoinHandle<()>,
    },
}

impl RemoteSocket {
    fn send_text(&self, text: &str) -> Result<(), String> {
        if text.len() > MAX_SIGNAL_BYTES {
            return Err("invalid_message".to_owned());
        }
        match self {
            Self::Relay { id, inner, .. } => send_relay_ws_text(inner, *id, text),
            Self::Direct { tx, .. } => tx
                .send(text.to_owned())
                .map_err(|_| "connection_failed".to_owned()),
        }
    }

    async fn recv(&mut self) -> Option<WsMsg> {
        match self {
            Self::Relay { rx, .. } => match rx.recv().await {
                Some(RelayWsMessage::Text(t)) => Some(WsMsg::Text(t)),
                Some(RelayWsMessage::Binary(b)) => Some(WsMsg::Binary(b)),
                Some(RelayWsMessage::Closed(c)) => Some(WsMsg::Closed(c)),
                None => None,
            },
            Self::Direct { rx, .. } => rx.recv().await,
        }
    }
}

impl Drop for RemoteSocket {
    fn drop(&mut self) {
        match self {
            Self::Relay { id, inner, .. } => release_relay_ws(inner, *id),
            Self::Direct { task, .. } => task.abort(),
        }
    }
}

async fn open_remote_socket(
    conn: &SavedConnection,
    tunnel: Option<&RelayTunnel>,
) -> Result<RemoteSocket, String> {
    if let Some(relay) = tunnel {
        let token = socket_url_token(conn, Some(relay.clone()), "remote-desktop")
            .await
            .map_err(|e| {
                if e.contains("unauthorized") {
                    "authentication_required".to_owned()
                } else {
                    "connection_failed".to_owned()
                }
            })?
            .ok_or_else(|| "authentication_required".to_owned())?;
        let query = format!("yuri_url_token={token}");
        let (id, inner, rx) = relay
            .open_ws("/api/remote-desktop/ws", &query)
            .await
            .map_err(|_| "connection_failed".to_owned())?;
        return Ok(RemoteSocket::Relay { id, inner, rx });
    }

    let url_token = socket_url_token(conn, None, "remote-desktop")
        .await
        .unwrap_or(None);
    let base = conn.url.trim_end_matches('/');
    let ws_base = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return Err("connection_failed".to_owned());
    };
    let ws_url = match url_token {
        Some(tok) if !tok.is_empty() => format!("{ws_base}/api/remote-desktop/ws?yuri_url_token={tok}"),
        _ => format!("{ws_base}/api/remote-desktop/ws"),
    };

    let mut req = ws_url
        .into_client_request()
        .map_err(|_| "connection_failed".to_owned())?;
    if let Ok(origin) = base.parse() {
        req.headers_mut().insert("Origin", origin);
    }
    if !conn.token.is_empty()
        && let Ok(auth) = format!("Bearer {}", conn.token).parse()
    {
        req.headers_mut().insert("Authorization", auth);
    }

    let (ws, _) = tokio::time::timeout(Duration::from_secs(15), connect_async(req))
        .await
        .map_err(|_| "connection_failed".to_owned())?
        .map_err(|_| "connection_failed".to_owned())?;

    let (mut sink, mut stream) = ws.split();
    let (tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let (in_tx, in_rx) = mpsc::channel::<WsMsg>(4);

    let task = tokio::spawn(async move {
        let writer = tokio::spawn(async move {
            while let Some(text) = out_rx.recv().await {
                if sink.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
        });
        while let Some(next) = stream.next().await {
            match next {
                Ok(Message::Text(text)) => {
                    if in_tx.send(WsMsg::Text(text.to_string())).await.is_err() {
                        break;
                    }
                }
                Ok(Message::Binary(bytes)) => {
                    if in_tx.send(WsMsg::Binary(bytes.to_vec())).await.is_err() {
                        break;
                    }
                }
                Ok(Message::Close(frame)) => {
                    let code = frame.map(|f| u16::from(f.code)).unwrap_or(1000);
                    let _ = in_tx.send(WsMsg::Closed(code)).await;
                    break;
                }
                Ok(_) => {}
                Err(_) => {
                    let _ = in_tx.send(WsMsg::Closed(1006)).await;
                    break;
                }
            }
        }
        writer.abort();
    });

    Ok(RemoteSocket::Direct {
        tx,
        rx: in_rx,
        task,
    })
}

// ---- E2EE LAN Direct 600ms Race Upgrade ----

type DirectRaceResult = (
    mpsc::UnboundedSender<(u8, Vec<u8>)>,
    mpsc::Receiver<(u8, Vec<u8>)>,
    tokio::task::JoinHandle<()>,
);
type DirectRaceRx = tokio::sync::oneshot::Receiver<Option<DirectRaceResult>>;

async fn race_direct_lan_upgrade(
    endpoints: Vec<String>,
    session_id: [u8; 16],
    raw_key: [u8; 32],
) -> Option<DirectRaceResult> {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(600);
    let mut join_set = tokio::task::JoinSet::new();
    for ep in endpoints.into_iter().take(8) {
        join_set.spawn(async move { TcpStream::connect(ep).await });
    }

    let mut connected: Option<TcpStream> = None;
    while let Ok(Some(res)) = tokio::time::timeout_at(deadline, join_set.join_next()).await {
        if let Ok(Ok(sock)) = res {
            let _ = sock.set_nodelay(true);
            connected = Some(sock);
            break;
        }
    }
    join_set.abort_all();

    let mut sock = connected?;
    tokio::time::timeout_at(deadline, sock.write_all(&session_id))
        .await
        .ok()?
        .ok()?;
    let mut tx_cipher = DirectCipher::new(&raw_key, false).ok()?;
    let mut rx_cipher = DirectCipher::new(&raw_key, false).ok()?;
    let auth_body = br#"{"type":"direct-auth"}"#;
    tokio::time::timeout_at(
        deadline,
        write_direct_record(&mut sock, &mut tx_cipher, FRAME_TYPE_JSON, auth_body),
    )
    .await
    .ok()?
    .ok()?;

    let resp = tokio::time::timeout_at(deadline, read_direct_record(&mut sock, &mut rx_cipher))
        .await
        .ok()?
        .ok()??;
    if resp.0 != FRAME_TYPE_JSON {
        return None;
    }
    let val: Value = serde_json::from_slice(&resp.1).ok()?;
    if val.get("type").and_then(Value::as_str) != Some("transport")
        || val.get("transport").and_then(Value::as_str) != Some("direct")
    {
        return None;
    }

    let (mut rd, mut wr) = sock.into_split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(u8, Vec<u8>)>();
    let (in_tx, in_rx) = mpsc::channel::<(u8, Vec<u8>)>(4);
    let task = tokio::spawn(async move {
        let writer = tokio::spawn(async move {
            while let Some((kind, body)) = out_rx.recv().await {
                if write_direct_record(&mut wr, &mut tx_cipher, kind, &body)
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
        while let Ok(Some((kind, body))) = read_direct_record(&mut rd, &mut rx_cipher).await {
            if in_tx.send((kind, body)).await.is_err() {
                break;
            }
        }
        writer.abort();
    });
    Some((out_tx, in_rx, task))
}

// ---- Main Viewer Session Loop ----

const CARET_SEI_PREFIX: &[u8; 22] = b"\x00\x00\x00\x01\x06\x05\x18YuriRdCaretPos0";
const CARET_SEI_V1_LEN: usize = 32;
const CARET_SEI_V2_LEN: usize = 36;

fn parse_caret_sei(payload: &[u8]) -> (usize, Option<(u32, u16)>) {
    if payload.len() < CARET_SEI_V1_LEN + 5
        || &payload[..6] != &CARET_SEI_PREFIX[..6]
        || &payload[7..22] != &CARET_SEI_PREFIX[7..22]
    {
        return (0, None);
    }
    let extended = match payload[22] {
        b'1' => false,
        b'2' => true,
        _ => return (0, None),
    };
    let size = if extended { CARET_SEI_V2_LEN } else { CARET_SEI_V1_LEN };
    if payload[6] as usize != size - 8 || payload.len() < size + 5 || payload[size - 1] != 0x80 {
        return (0, None);
    }
    let mut value: u64 = 0;
    for &b in &payload[23..size - 1] {
        let nibble = match b {
            b'0'..=b'9' => (b - b'0') as u64,
            b'a'..=b'f' => (b - b'a' + 10) as u64,
            _ => return (0, None),
        };
        value = (value << 4) | nibble;
    }
    let (point, height) = if extended {
        ((value >> 16) as u32, (value & 0xffff) as u16)
    } else {
        (value as u32, 0u16)
    };
    (size, if point != 0 { Some((point, height)) } else { None })
}

#[derive(Default)]
struct LiveMeta {
    clipboard: crate::remote_desktop::clipboard::Viewer,
    video: VideoSequence,
    video_ack_enabled: bool,
    caret: Option<(u32, u16)>,
    caret_seen: Option<Instant>,
    caret_reported: Option<(u32, u16)>,
    codec: Option<String>,
    transport: String,
    platform: Option<String>,
    virtual_display: Option<bool>,
    width: Option<u32>,
    height: Option<u32>,
    logical_width: Option<u32>,
    logical_height: Option<u32>,
    scale_factor: Option<f64>,
    rtt_ms: Option<u64>,
    last_fps: Option<u32>,
    last_bitrate_kbps: Option<u32>,
}

#[derive(Default)]
struct VideoSequence {
    last: Option<u32>,
    waiting: bool,
    last_progress: Option<Instant>,
}

impl VideoSequence {
    fn stalled(&self) -> bool {
        self.last_progress.is_some_and(|at| at.elapsed() >= Duration::from_secs(2))
    }

    fn accept(&mut self, seq: u32, independent: bool) -> bool {
        let step = self.last.map_or(1, |last| seq.wrapping_sub(last));
        if step == 0 || step >= 0x8000_0000 { return false; }
        self.last = Some(seq);
        self.waiting = !independent && (self.waiting || step != 1);
        !self.waiting
    }
}

fn emit_state(host: &HostChannel, owner: &str, phase: &str, code: Option<&str>, meta: &LiveMeta) {
    let mut payload = json!({
        "owner": owner,
        "type": "state",
        "phase": phase,
    });
    if let Some(obj) = payload.as_object_mut() {
        if let Some(c) = code {
            obj.insert("code".into(), json!(c));
        }
        if let Some(ref codec) = meta.codec {
            obj.insert("codec".into(), json!(codec));
        }
        if !meta.transport.is_empty() {
            obj.insert("transport".into(), json!(meta.transport));
        }
        if let Some(ref platform) = meta.platform {
            obj.insert("platform".into(), json!(platform));
        }
        if let Some(vd) = meta.virtual_display {
            obj.insert("virtualDisplay".into(), json!(vd));
        }
        if let Some(w) = meta.width {
            obj.insert("width".into(), json!(w));
        }
        if let Some(h) = meta.height {
            obj.insert("height".into(), json!(h));
        }
        if let Some(lw) = meta.logical_width {
            obj.insert("logicalWidth".into(), json!(lw));
        }
        if let Some(lh) = meta.logical_height {
            obj.insert("logicalHeight".into(), json!(lh));
        }
        if let Some(sf) = meta.scale_factor {
            obj.insert("scaleFactor".into(), json!(sf));
        }
    }
    let _ = host.send("remoteDesktop.event", payload);
}

async fn run_viewer_session(
    host: HostChannel,
    conn: SavedConnection,
    tunnel: Option<RelayTunnel>,
    opts: OpenOptions,
    mut cmd_rx: mpsc::UnboundedReceiver<ClientCommand>,
) {
    let owner = opts.owner.clone();
    let mut meta = LiveMeta {
        transport: "tunnel".to_owned(),
        ..Default::default()
    };
    let mut failures: u32 = 0;
    let mut last_error: Option<String> = None;

    loop {
        meta.transport = "tunnel".to_owned();
        meta.video = VideoSequence::default();
        meta.video_ack_enabled = false;
        meta.caret = None;
        meta.caret_seen = None;
        meta.caret_reported = None;
        meta.clipboard = Default::default();
        emit_state(&host, &owner, "connecting", last_error.as_deref(), &meta);

        // 1) Probe GET /api/remote-desktop
        let cap = perform_http_raw(
            &conn,
            tunnel.clone(),
            "/api/remote-desktop",
            "GET",
            None,
            HashMap::new(),
            10,
        )
        .await;

        let cap_body = match cap {
            Ok((401 | 403, _, _, _)) => {
                emit_state(&host, &owner, "closed", Some("authentication_required"), &meta);
                return;
            }
            Ok((501, _, _, _)) => {
                emit_state(&host, &owner, "closed", Some("unsupported"), &meta);
                return;
            }
            Ok((200, _, _, bytes)) => match serde_json::from_slice::<Value>(&bytes) {
                Ok(v) => v,
                Err(_) => {
                    last_error = Some("connection_failed".to_owned());
                    emit_state(&host, &owner, "closed", Some("connection_failed"), &meta);
                    let delay = (1u64 << failures.min(5)).min(30);
                    failures = failures.saturating_add(1);
                    tokio::time::sleep(Duration::from_secs(delay)).await;
                    continue;
                }
            },
            _ => {
                last_error = Some("connection_failed".to_owned());
                emit_state(&host, &owner, "closed", Some("connection_failed"), &meta);
                let delay = (1u64 << failures.min(5)).min(30);
                failures = failures.saturating_add(1);
                tokio::time::sleep(Duration::from_secs(delay)).await;
                continue;
            }
        };

        let supported = cap_body.get("supported").and_then(Value::as_bool).unwrap_or(false);
        let enabled = cap_body.get("enabled").and_then(Value::as_bool).unwrap_or(false);
        if !supported {
            emit_state(&host, &owner, "closed", Some("unsupported"), &meta);
            return;
        }
        if !enabled {
            emit_state(&host, &owner, "closed", Some("disabled"), &meta);
            return;
        }
        let host_v2 = cap_body
            .get("protocolVersion")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            >= 2;
        if let Some(p) = cap_body.get("platform").and_then(Value::as_str) {
            meta.platform = Some(p.to_owned());
        }
        if let Some(vd) = cap_body.get("virtualDisplay").and_then(Value::as_bool) {
            meta.virtual_display = Some(vd);
        }

        // 2) Open WebSocket (/api/remote-desktop/ws)
        let mut ws = match open_remote_socket(&conn, tunnel.as_ref()).await {
            Ok(s) => s,
            Err(code) => {
                last_error = Some(code.clone());
                emit_state(&host, &owner, "closed", Some(&code), &meta);
                if matches!(code.as_str(), "authentication_required" | "unsupported" | "disabled") {
                    return;
                }
                let delay = (1u64 << failures.min(5)).min(30);
                failures = failures.saturating_add(1);
                tokio::time::sleep(Duration::from_secs(delay)).await;
                continue;
            }
        };

        // 3) Send v2 hello immediately on open when host supports v2 (or preferVideo).
        let mut fallback_sent = false;
        if host_v2 || opts.prefer_video {
            let (vw, vh, scale) = opts.viewport.unwrap_or((1440, 900, 2.0));
            let codecs = if opts.prefer_video {
                json!(["h264", "jpeg"])
            } else {
                json!(["jpeg"])
            };
            let hello = json!({
                "type": "hello",
                "protocolVersion": 2,
                "codecs": codecs,
                "viewport": { "width": vw, "height": vh, "scale": scale },
                "deviceKind": opts.device_kind,
                "clientPlatform": platform_name(),
                "cursorMode": opts.cursor_mode,
                "quality": opts.quality,
                "virtualDisplay": true,
            });
            let _ = ws.send_text(&hello.to_string());
        }

        let mut direct_out_tx: Option<mpsc::UnboundedSender<(u8, Vec<u8>)>> = None;
        let mut direct_in_rx: Option<mpsc::Receiver<(u8, Vec<u8>)>> = None;
        let mut direct_task: Option<tokio::task::JoinHandle<()>> = None;
        let mut direct_race_rx: Option<DirectRaceRx> = None;
        let mut desired_zoom = opts.zoomed;

        let mut is_live = false;
        let mut frame_seq: u64 = 0;
        let mut pending_v1_frame: Option<u64> = None;
        let mut last_video_meta_emit = Instant::now() - Duration::from_secs(1);
        let mut last_video_dims: (u32, u32) = (0, 0);
        let mut fps_counter: u32 = 0;
        let mut bytes_counter: u64 = 0;
        let mut stats_window = Instant::now();
        let mut heartbeat = tokio::time::interval_at(
            tokio::time::Instant::now() + Duration::from_secs(1),
            Duration::from_secs(1),
        );
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let send_json_out = |ws: &RemoteSocket,
                             direct: &Option<mpsc::UnboundedSender<(u8, Vec<u8>)>>,
                             val: &Value|
         -> Result<(), String> {
            let text = val.to_string();
            if text.len() > MAX_SIGNAL_BYTES {
                return Err("invalid_message".to_owned());
            }
            if let Some(dtx) = direct {
                dtx.send((FRAME_TYPE_JSON, text.into_bytes()))
                    .map_err(|_| "connection_failed".to_owned())
            } else {
                ws.send_text(&text)
            }
        };

        let mut attempt_error: Option<String> = None;

        loop {
            tokio::select! {
                _ = async { tokio::time::sleep_until(meta.clipboard.legacy_get.unwrap()).await }, if meta.clipboard.legacy_get.is_some() => {
                    meta.clipboard.legacy_get = None;
                    if is_live && !meta.video.stalled() {
                        let _ = send_json_out(&ws, &direct_out_tx, &json!({"type":"clipboard", "action":"get"}));
                    }
                }
                _ = heartbeat.tick() => {
                    if is_live && meta.video.stalled() {
                        is_live = false;
                        meta.video.waiting = true;
                        emit_state(&host, &owner, "connecting", None, &meta);
                        let _ = send_json_out(&ws, &direct_out_tx, &json!({ "type": "release" }));
                        let _ = send_json_out(&ws, &direct_out_tx, &json!({ "type": "keyframe" }));
                    }
                    if meta.video.last_progress.is_some_and(|at| at.elapsed() >= Duration::from_secs(6)) {
                        attempt_error = Some("connection_failed".to_owned());
                        break;
                    }
                    let ping = json!({ "type": "ping", "ts": now_ms() });
                    if send_json_out(&ws, &direct_out_tx, &ping).is_err()
                        || (direct_out_tx.is_some() && ws.send_text(r#"{"type":"ping"}"#).is_err()) {
                        attempt_error = Some("connection_failed".to_owned());
                        break;
                    }
                }
                cmd = cmd_rx.recv() => {
                    let Some(first_cmd) = cmd else {
                        // Session closed by user.
                        if let Some(t) = direct_task.take() { t.abort(); }
                        return;
                    };
                    let mut cmds = Vec::with_capacity(4);
                    cmds.push(first_cmd);
                    for _ in 0..64 {
                        match cmd_rx.try_recv() {
                            Ok(ClientCommand::SendJson(next)) => {
                                if next["type"].as_str() == Some("pointer")
                                    && next["action"].as_str() == Some("move")
                                    && let Some(ClientCommand::SendJson(prev)) = cmds.last_mut()
                                    && prev["type"].as_str() == Some("pointer")
                                    && prev["action"].as_str() == Some("move")
                                    && prev.get("button") == next.get("button")
                                    && prev.get("modifiers") == next.get("modifiers")
                                {
                                    *prev = next;
                                    continue;
                                }
                                if next["type"].as_str() == Some("scroll")
                                    && let Some(ClientCommand::SendJson(prev)) = cmds.last_mut()
                                    && prev["type"].as_str() == Some("scroll")
                                    && prev.get("modifiers") == next.get("modifiers")
                                    && let (Some(pdx), Some(pdy), Some(ndx), Some(ndy)) = (
                                        prev.get("dx").and_then(Value::as_f64),
                                        prev.get("dy").and_then(Value::as_f64),
                                        next.get("dx").and_then(Value::as_f64),
                                        next.get("dy").and_then(Value::as_f64),
                                    )
                                    && let Some(obj) = prev.as_object_mut()
                                {
                                    obj.insert("dx".into(), json!((pdx + ndx).clamp(-1000.0, 1000.0)));
                                    obj.insert("dy".into(), json!((pdy + ndy).clamp(-1000.0, 1000.0)));
                                    if let (Some(x), Some(y)) = (next.get("x"), next.get("y")) {
                                        obj.insert("x".into(), x.clone());
                                        obj.insert("y".into(), y.clone());
                                    }
                                    continue;
                                }
                                cmds.push(ClientCommand::SendJson(next));
                            }
                            Ok(other) => cmds.push(other),
                            Err(_) => break,
                        }
                    }
                    for cmd in cmds {
                        match cmd {
                            ClientCommand::SendJson(val) => {
                                if (!is_live || meta.video.stalled()) && matches!(val["type"].as_str(), Some("pointer" | "scroll" | "key" | "keyEvent" | "text" | "clipboard")) {
                                    continue;
                                }
                                if matches!(val["type"].as_str(), Some("keyEvent" | "clipboard")) {
                                    let windows = meta.platform.as_deref() == Some("windows");
                                    meta.clipboard.send(val, windows, |frame| {
                                        send_json_out(&ws, &direct_out_tx, frame).is_ok()
                                    });
                                } else {
                                    let _ = send_json_out(&ws, &direct_out_tx, &val);
                                }
                            }
                            ClientCommand::SetZoom(zoomed) => {
                                desired_zoom = zoomed;
                                let _ = send_json_out(&ws, &direct_out_tx, &json!({ "type": "view", "zoomed": zoomed }));
                            }
                            ClientCommand::Ack(frame) => {
                                if pending_v1_frame == Some(frame) {
                                    pending_v1_frame = None;
                                    let _ = send_json_out(&ws, &direct_out_tx, &json!({ "type": "ack" }));
                                    failures = 0;
                                    if !is_live {
                                        is_live = true;
                                        emit_state(&host, &owner, "live", None, &meta);
                                    }
                                }
                            }
                        }
                    }
                }
                direct_upgrade = async {
                    match direct_race_rx.as_mut() {
                        Some(rx) => rx.await.ok().flatten(),
                        None => std::future::pending().await,
                    }
                }, if direct_race_rx.is_some() => {
                    direct_race_rx = None;
                    if let Some((dtx, drx, dtask)) = direct_upgrade {
                        direct_out_tx = Some(dtx);
                        direct_in_rx = Some(drx);
                        direct_task = Some(dtask);
                        meta.transport = "direct".to_owned();
                        emit_state(&host, &owner, if is_live { "live" } else { "connecting" }, None, &meta);
                    }
                }
                direct_incoming = async {
                    match direct_in_rx.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                }, if direct_in_rx.is_some() => {
                    match direct_incoming {
                        Some((FRAME_TYPE_JSON, payload)) => {
                            if let Ok(text) = String::from_utf8(payload) {
                                handle_server_text(
                                    &text,
                                    &host,
                                    &owner,
                                    &ws,
                                    &direct_out_tx,
                                    &mut meta,
                                    &mut fallback_sent,
                                    &mut direct_race_rx,
                                    desired_zoom,
                                    is_live,
                                    &mut attempt_error,
                                );
                                if attempt_error.is_some() {
                                    break;
                                }
                            }
                        }
                        Some((FRAME_TYPE_JPEG | FRAME_TYPE_VIDEO, payload)) => {
                            handle_server_binary(
                                &payload,
                                &host,
                                &owner,
                                &ws,
                                &direct_out_tx,
                                &mut meta,
                                &mut is_live,
                                &mut failures,
                                &mut frame_seq,
                                &mut pending_v1_frame,
                                &mut last_video_meta_emit,
                                &mut last_video_dims,
                                &mut fps_counter,
                                &mut bytes_counter,
                                &mut stats_window,
                            );
                        }
                        Some(_) => {}
                        None => {
                            // Direct LAN dropped: seamlessly fall back to WS.
                            direct_out_tx = None;
                            direct_in_rx = None;
                            if let Some(t) = direct_task.take() { t.abort(); }
                            meta.transport = "tunnel".to_owned();
                            emit_state(&host, &owner, if is_live { "live" } else { "connecting" }, None, &meta);
                            let _ = ws.send_text(r#"{"type":"keyframe"}"#);
                        }
                    }
                }
                ws_msg = ws.recv() => {
                    match ws_msg {
                        Some(WsMsg::Text(text)) => {
                            handle_server_text(
                                &text,
                                &host,
                                &owner,
                                &ws,
                                &direct_out_tx,
                                &mut meta,
                                &mut fallback_sent,
                                &mut direct_race_rx,
                                desired_zoom,
                                is_live,
                                &mut attempt_error,
                            );
                            if attempt_error.is_some() {
                                break;
                            }
                        }
                        Some(WsMsg::Binary(bytes)) => {
                            handle_server_binary(
                                &bytes,
                                &host,
                                &owner,
                                &ws,
                                &direct_out_tx,
                                &mut meta,
                                &mut is_live,
                                &mut failures,
                                &mut frame_seq,
                                &mut pending_v1_frame,
                                &mut last_video_meta_emit,
                                &mut last_video_dims,
                                &mut fps_counter,
                                &mut bytes_counter,
                                &mut stats_window,
                            );
                        }
                        Some(WsMsg::Closed(code)) => {
                            attempt_error = Some(
                                if code == 4001 { "authentication_required" } else { "connection_failed" }.to_owned(),
                            );
                            break;
                        }
                        None => {
                            attempt_error = Some("connection_failed".to_owned());
                            break;
                        }
                    }
                }
            }
        }

        if let Some(t) = direct_task.take() {
            t.abort();
        }
        drop(ws);
        remote_desktop_surface::flush_surface(&owner);

        let code = attempt_error.unwrap_or_else(|| "connection_failed".to_owned());
        last_error = Some(code.clone());
        emit_state(&host, &owner, "closed", Some(&code), &meta);
        if matches!(
            code.as_str(),
            "disabled"
                | "unsupported"
                | "helper_unavailable"
                | "authentication_required"
                | "permission_denied"
                | "runtime_changed"
                | "local_disconnected"
        ) {
            return;
        }
        let delay = if code == "permission_required" {
            60
        } else {
            (1u64 << failures.min(5)).min(30)
        };
        failures = failures.saturating_add(1);
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(delay)) => {}
            cmd = cmd_rx.recv() => {
                if cmd.is_none() {
                    return;
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_server_text(
    text: &str,
    host: &HostChannel,
    owner: &str,
    ws: &RemoteSocket,
    direct_out_tx: &Option<mpsc::UnboundedSender<(u8, Vec<u8>)>>,
    meta: &mut LiveMeta,
    fallback_sent: &mut bool,
    direct_race_rx: &mut Option<DirectRaceRx>,
    desired_zoom: bool,
    is_live: bool,
    attempt_error: &mut Option<String>,
) {
    if text.len() > MAX_SIGNAL_BYTES {
        return;
    }
    let Ok(obj) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let Some(msg_type) = obj.get("type").and_then(Value::as_str) else {
        return;
    };
    match msg_type {
        "error" => {
            *attempt_error = Some(
                obj.get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("connection_failed")
                    .to_owned(),
            );
        }
        "ready" => {
            meta.clipboard.enabled = obj["clipboardChunks"] == true;
            meta.video_ack_enabled = obj["videoAck"] == true;
            if let Some(w) = obj.get("width").and_then(Value::as_u64) {
                meta.width = Some(w as u32);
            }
            if let Some(h) = obj.get("height").and_then(Value::as_u64) {
                meta.height = Some(h as u32);
            }
            if let Some(lw) = obj.get("logicalWidth").and_then(Value::as_u64) {
                meta.logical_width = Some(lw as u32);
            }
            if let Some(lh) = obj.get("logicalHeight").and_then(Value::as_u64) {
                meta.logical_height = Some(lh as u32);
            }
            if let Some(sf) = obj.get("scaleFactor").and_then(Value::as_f64) {
                meta.scale_factor = Some(sf);
            }
            if let Some(c) = obj.get("codec").and_then(Value::as_str) {
                meta.codec = Some(c.to_owned());
            }
            if let Some(vd) = obj.get("virtualDisplay").and_then(Value::as_bool) {
                meta.virtual_display = Some(vd);
            }
            if let Some(p) = obj.get("platform").and_then(Value::as_str) {
                meta.platform = Some(p.to_owned());
            }
            let is_v2 = obj.get("protocolVersion").and_then(Value::as_u64).unwrap_or(1) >= 2;
            if !is_v2 && !*fallback_sent {
                *fallback_sent = true;
                if desired_zoom && obj.get("zoomQuality").and_then(Value::as_bool) == Some(true) {
                    let _ = ws.send_text(&json!({ "type": "view", "zoomed": true }).to_string());
                }
                let _ = ws.send_text(r#"{"type":"fallback"}"#);
            }
            emit_state(
                host,
                owner,
                if is_live { "live" } else { "connecting" },
                None,
                meta,
            );
        }
        "rtc-failed" => {
            // Only send v1 fallback if we did not negotiate v2.
            if meta.codec.is_none() && !*fallback_sent {
                *fallback_sent = true;
                let _ = ws.send_text(r#"{"type":"fallback"}"#);
            }
        }
        "transport" => {
            if let Some(t) = obj.get("transport").and_then(Value::as_str) {
                meta.transport = t.to_owned();
                emit_state(
                    host,
                    owner,
                    if is_live { "live" } else { "connecting" },
                    None,
                    meta,
                );
            }
        }
        "direct-offer" => {
            if direct_out_tx.is_none() && direct_race_rx.is_none() {
                let endpoints: Vec<String> = obj
                    .get("endpoints")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                let sid_hex = obj.get("sessionId").and_then(Value::as_str).unwrap_or("");
                let key_b64 = obj.get("key").and_then(Value::as_str).unwrap_or("");
                if !endpoints.is_empty()
                    && let Some(sid) = decode_hex_16(sid_hex)
                    && let Ok(key_vec) = STANDARD.decode(key_b64)
                    && key_vec.len() == 32
                {
                    let mut raw_key = [0u8; 32];
                    raw_key.copy_from_slice(&key_vec);
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    *direct_race_rx = Some(rx);
                    tokio::spawn(async move {
                        let res = race_direct_lan_upgrade(endpoints, sid, raw_key).await;
                        let _ = tx.send(res);
                    });
                }
            }
        }
        "stats" => {
            let fps = obj.get("fps").and_then(Value::as_u64).map(|v| v as u32);
            let bitrate = obj
                .get("bitrateKbps")
                .and_then(Value::as_u64)
                .map(|v| v as u32);
            if let Some(f) = fps {
                meta.last_fps = Some(f);
            }
            if let Some(b) = bitrate {
                meta.last_bitrate_kbps = Some(b);
            }
            let _ = host.send(
                "remoteDesktop.event",
                json!({
                    "owner": owner,
                    "type": "stats",
                    "fps": fps.unwrap_or(0),
                    "rttMs": meta.rtt_ms,
                    "bitrateKbps": bitrate,
                    "transport": meta.transport,
                    "codec": obj.get("codec").and_then(Value::as_str).or(meta.codec.as_deref()),
                    "virtualDisplay": obj.get("virtualDisplay").and_then(Value::as_bool).or(meta.virtual_display),
                }),
            );
        }
        "clipboard" => {
            if is_live { meta.clipboard.receive(&obj); }
        }
        "pong" => {
            if let Some(ts) = obj.get("ts").and_then(Value::as_u64) {
                let rtt = now_ms().saturating_sub(ts);
                if rtt < 2_000 && meta.video.last.is_some() && !meta.video.waiting {
                    meta.video.last_progress = Some(Instant::now());
                }
                if rtt < 30_000 {
                    meta.rtt_ms = Some(rtt);
                }
            }
        }
        _ => {}
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_server_binary(
    bytes: &[u8],
    host: &HostChannel,
    owner: &str,
    ws: &RemoteSocket,
    direct_out_tx: &Option<mpsc::UnboundedSender<(u8, Vec<u8>)>>,
    meta: &mut LiveMeta,
    is_live: &mut bool,
    failures: &mut u32,
    frame_seq: &mut u64,
    pending_v1_frame: &mut Option<u64>,
    last_video_meta_emit: &mut Instant,
    last_video_dims: &mut (u32, u32),
    fps_counter: &mut u32,
    bytes_counter: &mut u64,
    stats_window: &mut Instant,
) {
    if bytes.is_empty() || bytes.len() > MAX_FRAME_BYTES {
        return;
    }

    *fps_counter = fps_counter.saturating_add(1);
    *bytes_counter = bytes_counter.saturating_add(bytes.len() as u64);
    let elapsed = stats_window.elapsed();
    if elapsed >= Duration::from_secs(1) {
        let secs = elapsed.as_secs_f64().max(0.001);
        meta.last_fps = Some((*fps_counter as f64 / secs).round() as u32);
        meta.last_bitrate_kbps = Some(((*bytes_counter as f64 * 8.0) / (secs * 1000.0)).round() as u32);
        *fps_counter = 0;
        *bytes_counter = 0;
        *stats_window = Instant::now();
    }

    // 1) v2 "YR" framed video packet (H.264 / HEVC / JPEG)
    if let Some(hdr) = parse_yr_header(bytes) {
        let was_waiting = meta.video.waiting;
        if !meta.video.accept(hdr.seq, hdr.flags & 1 != 0 || hdr.codec == 3) {
            if !was_waiting && meta.video.waiting {
                *is_live = false;
                emit_state(host, owner, "connecting", None, meta);
                let request = r#"{"type":"keyframe"}"#;
                let release = r#"{"type":"release"}"#;
                if let Some(tx) = direct_out_tx {
                    let _ = tx.send((FRAME_TYPE_JSON, release.as_bytes().to_vec()));
                    let _ = tx.send((FRAME_TYPE_JSON, request.as_bytes().to_vec()));
                } else {
                    let _ = ws.send_text(release);
                    let _ = ws.send_text(request);
                }
            }
            return;
        }
        let raw_payload = &bytes[16..];
        let (sei_len, caret_sample) = if hdr.codec == 1 {
            parse_caret_sei(raw_payload)
        } else {
            (0, None)
        };
        let payload = &raw_payload[sei_len..];
        let now = Instant::now();
        if let Some(sample) = caret_sample {
            meta.caret = Some(sample);
            meta.caret_seen = Some(now);
        } else if meta.caret.is_some()
            && meta
                .caret_seen
                .is_none_or(|t| now.saturating_duration_since(t) > Duration::from_millis(450))
        {
            meta.caret = None;
        }
        if meta.caret != meta.caret_reported {
            meta.caret_reported = meta.caret;
            if let Some((point, height)) = meta.caret {
                let x = ((point >> 16) as f64) / 65535.0;
                let y = ((point & 0xffff) as f64) / 65535.0;
                let h = (height as f64) / 65535.0;
                let _ = host.send(
                    "remoteDesktop.event",
                    json!({
                        "owner": owner,
                        "type": "caret",
                        "visible": true,
                        "x": x,
                        "y": y,
                        "height": h,
                    }),
                );
            } else {
                let _ = host.send(
                    "remoteDesktop.event",
                    json!({
                        "owner": owner,
                        "type": "caret",
                        "visible": false,
                    }),
                );
            }
        }
        let codec_str = codec_label(hdr.codec);
        let vdisp = (hdr.flags & 0x04) != 0;
        meta.codec = Some(codec_str.to_owned());
        meta.virtual_display = Some(vdisp);
        if hdr.width > 0 && hdr.height > 0 {
            meta.width = Some(hdr.width);
            meta.height = Some(hdr.height);
        }

        if remote_desktop_surface::has_surface(owner) {
            let pushed = remote_desktop_surface::push_video_frame(
                owner, hdr.codec, hdr.flags, hdr.width, hdr.height, payload,
            );
            if pushed {
                if meta.video_ack_enabled && direct_out_tx.is_none() {
                    let _ = ws.send_text(&json!({ "type": "videoAck", "seq": hdr.seq }).to_string());
                }
                meta.video.last_progress = Some(Instant::now());
                *failures = 0;
                let became_live = !*is_live;
                if became_live {
                    *is_live = true;
                    emit_state(host, owner, "live", None, meta);
                }
                let dims_changed = (hdr.width, hdr.height) != *last_video_dims;
                if became_live
                    || dims_changed
                    || last_video_meta_emit.elapsed() >= Duration::from_millis(250)
                {
                    *last_video_dims = (hdr.width, hdr.height);
                    *last_video_meta_emit = Instant::now();
                    let _ = host.send(
                        "remoteDesktop.event",
                        json!({
                            "owner": owner,
                            "type": "videoFrame",
                            "width": hdr.width,
                            "height": hdr.height,
                            "codec": codec_str,
                            "fps": meta.last_fps,
                            "rttMs": meta.rtt_ms,
                            "bitrateKbps": meta.last_bitrate_kbps,
                            "transport": meta.transport,
                            "virtualDisplay": vdisp,
                        }),
                    );
                }
            }
            return;
        }

        // If no native surface is mounted and payload is JPEG, fall back to v1 Base64 frame event.
        if hdr.codec == 0x03 {
            *frame_seq += 1;
            *pending_v1_frame = Some(*frame_seq);
            let source = format!("data:image/jpeg;base64,{}", STANDARD.encode(payload));
            let _ = host.send(
                "remoteDesktop.event",
                json!({
                    "owner": owner,
                    "type": "frame",
                    "frame": *frame_seq,
                    "width": hdr.width,
                    "height": hdr.height,
                    "source": source,
                }),
            );
        }
        return;
    }

    // 2) v1 raw JPEG frame (0xFF 0xD8...)
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        meta.video = VideoSequence::default();
        let (w, h) = parse_jpeg_dimensions(bytes)
            .unwrap_or((meta.width.unwrap_or(1440), meta.height.unwrap_or(900)));
        meta.codec = Some("jpeg".to_owned());
        meta.width = Some(w);
        meta.height = Some(h);

        if remote_desktop_surface::has_surface(owner) {
            if remote_desktop_surface::push_jpeg_frame(owner, w, h, bytes) {
                // Immediately ACK host JPEG pipeline when rendered directly in native surface.
                if let Some(dtx) = direct_out_tx {
                    let _ = dtx.send((FRAME_TYPE_JSON, br#"{"type":"ack"}"#.to_vec()));
                } else {
                    let _ = ws.send_text(r#"{"type":"ack"}"#);
                }
                *failures = 0;
                let became_live = !*is_live;
                if became_live {
                    *is_live = true;
                    emit_state(host, owner, "live", None, meta);
                }
                if became_live
                    || (w, h) != *last_video_dims
                    || last_video_meta_emit.elapsed() >= Duration::from_millis(250)
                {
                    *last_video_dims = (w, h);
                    *last_video_meta_emit = Instant::now();
                    let _ = host.send(
                        "remoteDesktop.event",
                        json!({
                            "owner": owner,
                            "type": "videoFrame",
                            "width": w,
                            "height": h,
                            "codec": "jpeg",
                            "fps": meta.last_fps,
                            "rttMs": meta.rtt_ms,
                            "bitrateKbps": meta.last_bitrate_kbps,
                            "transport": meta.transport,
                            "virtualDisplay": meta.virtual_display,
                        }),
                    );
                }
            }
            return;
        }

        // Legacy JS <img> fallback when no native surface is mounted for this owner.
        *frame_seq += 1;
        *pending_v1_frame = Some(*frame_seq);
        let source = format!("data:image/jpeg;base64,{}", STANDARD.encode(bytes));
        let _ = host.send(
            "remoteDesktop.event",
            json!({
                "owner": owner,
                "type": "frame",
                "frame": *frame_seq,
                "width": w,
                "height": h,
                "source": source,
            }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_handover_rejects_late_frames_and_recovers_only_at_keyframe() {
        let mut video = VideoSequence::default();
        assert!(!video.stalled());
        video.last_progress = Some(Instant::now() - Duration::from_secs(3));
        assert!(video.stalled());
        assert!(video.accept(u32::MAX, true));
        assert!(video.accept(0, false));
        assert!(!video.accept(0, false));
        assert!(!video.accept(u32::MAX, true));
        assert!(!video.waiting);
        assert!(!video.accept(2, false));
        assert!(video.waiting);
        assert!(!video.accept(1, true));
        assert!(!video.accept(3, false));
        assert!(video.accept(5, true));
        assert!(video.accept(6, false));
    }

    #[test]
    fn parses_yr_header_and_rejects_invalid_magic() {
        let mut pkt = vec![0u8; 20];
        pkt[0] = b'Y';
        pkt[1] = b'R';
        pkt[2] = 0x01;
        pkt[3] = 0x01;
        pkt[4] = 0x07;
        pkt[6..8].copy_from_slice(&1920u16.to_be_bytes());
        pkt[8..10].copy_from_slice(&1080u16.to_be_bytes());
        pkt[10..14].copy_from_slice(&42u32.to_be_bytes());

        let hdr = parse_yr_header(&pkt).expect("valid YR header");
        assert_eq!(hdr.version, 1);
        assert_eq!(hdr.codec, 0x01);
        assert_eq!(hdr.flags, 0x07);
        assert_eq!(hdr.width, 1920);
        assert_eq!(hdr.height, 1080);
        assert_eq!(hdr.seq, 42);

        assert!(parse_yr_header(&[0xFF, 0xD8, 0xFF, 0xE0]).is_none());
        assert!(parse_yr_header(b"YR\x01").is_none());
    }

    #[test]
    fn parses_caret_sei_v1_and_v2_and_rejects_malformed() {
        // v1: 24-byte payload, point = 0x40008000
        let mut v1 = Vec::new();
        v1.extend_from_slice(b"\x00\x00\x00\x01\x06\x05\x18YuriRdCaretPos0140008000\x80");
        v1.extend_from_slice(b"\x00\x00\x00\x01\x65");
        assert_eq!(parse_caret_sei(&v1), (CARET_SEI_V1_LEN, Some((0x4000_8000, 0))));
        // Truncated without trailing NAL rejected.
        assert_eq!(parse_caret_sei(&v1[..CARET_SEI_V1_LEN]), (0, None));

        // v2: 28-byte payload, point = 0xc0004000, height = 0x0800
        let mut v2 = Vec::new();
        v2.extend_from_slice(b"\x00\x00\x00\x01\x06\x05\x1cYuriRdCaretPos02c00040000800\x80");
        v2.extend_from_slice(b"\x00\x00\x00\x01\x65");
        assert_eq!(parse_caret_sei(&v2), (CARET_SEI_V2_LEN, Some((0xc000_4000, 0x0800))));
        // Non-hex byte rejected.
        let mut bad = v2.clone();
        bad[25] = b'Z';
        assert_eq!(parse_caret_sei(&bad), (0, None));
    }

    #[test]
    fn validates_v1_and_v2_input_messages_strictly() {
        assert!(validate_input_message(&json!({ "type": "release" })).is_ok());
        assert!(validate_input_message(&json!({ "type": "pointer", "action": "click", "x": 0.5, "y": 0.5, "button": 1, "modifiers": 8 })).is_ok());
        assert!(validate_input_message(&json!({ "type": "pointer", "action": "middle", "x": 0.5, "y": 0.5 })).is_err());
        assert!(validate_input_message(&json!({ "type": "key", "key": "Enter" })).is_ok());
        assert!(validate_input_message(&json!({ "type": "key", "key": "F12" })).is_err());
        assert!(validate_input_message(&json!({ "type": "keyEvent", "action": "down", "code": "KeyC", "modifiers": 8, "repeat": false })).is_ok());
        assert!(validate_input_message(&json!({ "type": "keyEvent", "action": "down", "code": "F12" })).is_ok());
        assert!(validate_input_message(&json!({ "type": "keyEvent", "action": "down", "code": "NotAKey" })).is_err());
    }

    #[test]
    fn parses_jpeg_sof_dimensions() {
        let minimal_jpeg = [
            0xFF, 0xD8, // SOI
            0xFF, 0xC0, 0x00, 0x0B, 0x08, // SOF0, len=11, precision=8
            0x03, 0x84, // height = 900
            0x05, 0xA0, // width = 1440
            0x01, 0x01, 0x11, 0x00,
            0xFF, 0xD9, // EOI
        ];
        assert_eq!(parse_jpeg_dimensions(&minimal_jpeg), Some((1440, 900)));
    }

    #[tokio::test]
    async fn e2ee_lan_direct_race_completes_encrypted_handshake_and_streams_frames() {
        use tokio::io::AsyncReadExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let session_id = [0xABu8; 16];
        let raw_key = [0x33u8; 32];

        let host_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut got_sid = [0u8; 16];
            sock.read_exact(&mut got_sid).await.unwrap();
            assert_eq!(got_sid, session_id);

            let mut rx_cipher = DirectCipher::new(&raw_key, true).unwrap();
            let mut tx_cipher = DirectCipher::new(&raw_key, true).unwrap();

            let (kind, body) = read_direct_record(&mut sock, &mut rx_cipher)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(kind, FRAME_TYPE_JSON);
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({ "type": "direct-auth" })
            );

            write_direct_record(
                &mut sock,
                &mut tx_cipher,
                FRAME_TYPE_JSON,
                br#"{"type":"transport","transport":"direct"}"#,
            )
            .await
            .unwrap();

            let sample_video = b"YR\x01\x01\x03\x00\x05\x00\x02\xd0\x00\x00\x00\x01\x00\x00\x00\x00\x00\x01\x65";
            write_direct_record(&mut sock, &mut tx_cipher, FRAME_TYPE_VIDEO, sample_video)
                .await
                .unwrap();
        });

        let (tx, mut rx, task) = race_direct_lan_upgrade(
            vec![format!("127.0.0.1:{}", addr.port())],
            session_id,
            raw_key,
        )
        .await
        .expect("LAN direct upgrade succeeds on loopback");

        let (kind, frame) = rx.recv().await.expect("receives encrypted video frame");
        assert_eq!(kind, FRAME_TYPE_VIDEO);
        assert_eq!(parse_yr_header(&frame).unwrap().codec, 0x01);

        drop(tx);
        task.abort();
        host_task.await.unwrap();
    }
}
