use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Handle;
use url::Url;

use crate::bridge::{BridgeState, perform_http_raw};
use crate::os::{open_external_url, random_uuid};
use crate::store::DraftFileStore;

#[derive(Clone)]
pub(crate) struct GuiPeer {
    pub hub: Value,
    pub target: Value,
    pub proxy: Arc<crate::browser_proxy::BrowserProxyManager>,
}

impl GuiPeer {
    fn scope(&self) -> Value {
        let t = &self.target;
        let key = json!(["remote-gui", self.hub["hostID"], self.hub["lease"], t["hubId"], t["hostId"], t["instanceId"], t["scopeGeneration"]]);
        json!({"hostID": key.to_string(), "lease": self.hub["lease"]})
    }
}

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_STATIC_CACHE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Default)]
struct StaticAssetCache {
    entries: HashMap<PathBuf, Arc<Vec<u8>>>,
    total_bytes: usize,
}

impl StaticAssetCache {
    fn get(&self, path: &Path) -> Option<Arc<Vec<u8>>> {
        self.entries.get(path).cloned()
    }

    fn insert(&mut self, path: PathBuf, bytes: Arc<Vec<u8>>) {
        let len = bytes.len();
        if len > MAX_STATIC_CACHE_BYTES {
            return;
        }
        if let Some(prev) = self.entries.remove(&path) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.len());
        }
        if self.total_bytes.saturating_add(len) > MAX_STATIC_CACHE_BYTES {
            self.entries.clear();
            self.total_bytes = 0;
        }
        self.total_bytes += len;
        self.entries.insert(path, bytes);
    }
}

fn cache_control_for_asset(path_only: &str) -> &'static str {
    if path_only.starts_with("/assets/") {
        "private, max-age=31536000, immutable"
    } else {
        "no-store"
    }
}

#[derive(Clone, Debug)]
pub(crate) struct GuiPluginServerInfo {
    pub origin: String,
    pub entry_url: String,
    pub port: u16,
}

fn is_dev_mode() -> bool {
    std::env::var("YURI_DEV")
        .ok()
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true"))
        .unwrap_or(false)
}

fn has_index_html(dir: &Path) -> bool {
    dir.join("index.html").is_file()
}

fn workspace_preview_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        out.push(cwd.join(".nsh").join("gui-plugin-preview"));
        out.push(
            cwd.join("packages")
                .join("nsh")
                .join(".nsh")
                .join("gui-plugin-preview"),
        );
    }
    out.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join(".nsh")
            .join("gui-plugin-preview"),
    );
    out
}

fn bundle_preview_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(exe) = std::env::current_exe().and_then(|p| p.canonicalize())
        && let Some(exe_dir) = exe.parent()
    {
        // macOS .app bundle: <App>.app/Contents/MacOS/YuriNative -> ../Resources/gui-plugin-preview
        if let Some(contents) = exe_dir.parent() {
            out.push(contents.join("Resources").join("gui-plugin-preview"));
        }
        // Windows / Linux packaged: <exe_dir>/gui-plugin-preview
        out.push(exe_dir.join("gui-plugin-preview"));
    }
    out
}

fn pick_preview_dir(dev: bool, bundle: &[PathBuf], workspace: &[PathBuf]) -> Option<PathBuf> {
    let ordered: Vec<&PathBuf> = if dev {
        workspace.iter().chain(bundle.iter()).collect()
    } else {
        bundle.iter().chain(workspace.iter()).collect()
    };
    for p in ordered {
        if has_index_html(p) {
            return p.canonicalize().ok().or_else(|| Some(p.clone()));
        }
    }
    None
}

pub(crate) fn resolve_preview_dir() -> Option<PathBuf> {
    if let Ok(env_dir) = std::env::var("YURI_NSH_GUI_PREVIEW_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if has_index_html(&p) {
                return p.canonicalize().ok().or(Some(p));
            }
        }
    }

    pick_preview_dir(
        is_dev_mode(),
        &bundle_preview_candidates(),
        &workspace_preview_candidates(),
    )
}

pub(crate) async fn ensure_started(
    state: Arc<Mutex<BridgeState>>,
    rt: Handle,
) -> Result<GuiPluginServerInfo, String> {
    {
        let guard = state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = &guard.gui_plugin_server {
            return Ok(existing.clone());
        }
    }

    let preview_dir = resolve_preview_dir().ok_or_else(|| "gui_plugin_preview_missing".to_owned())?;
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("gui_plugin_server_bind_failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("gui_plugin_server_addr_failed: {e}"))?
        .port();
    let origin = format!("http://127.0.0.1:{port}");
    let entry_url = format!("{origin}/index.html");
    let info = GuiPluginServerInfo {
        origin,
        entry_url,
        port,
    };

    // Double-check under lock in case two concurrent calls raced to start the server.
    {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = &guard.gui_plugin_server {
            return Ok(existing.clone());
        }
        guard.gui_plugin_server = Some(info.clone());
        #[cfg(windows)]
        let _ = nsh_platform_windows::YURI_GUI_PORT.set(port);
    }

    let storage_lock = Arc::new(Mutex::new(()));
    let asset_cache = Arc::new(Mutex::new(StaticAssetCache::default()));
    let serve_state = Arc::clone(&state);
    rt.spawn(async move {
        loop {
            let Ok((stream, _peer)) = listener.accept().await else {
                break;
            };
            let st = Arc::clone(&serve_state);
            let dir = preview_dir.clone();
            let s_lock = Arc::clone(&storage_lock);
            let a_cache = Arc::clone(&asset_cache);
            tokio::spawn(async move {
                let _ = handle_connection(stream, port, dir, st, s_lock, a_cache).await;
            });
        }
    });

    Ok(info)
}

struct ParsedHttpRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request(stream: &mut TcpStream) -> Result<ParsedHttpRequest, &'static str> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err("headers_too_large");
        }
        let n = stream.read(&mut chunk).await.map_err(|_| "read_error")?;
        if n == 0 {
            return Err("eof");
        }
        buf.extend_from_slice(&chunk[..n]);
    };

    let head_str = std::str::from_utf8(&buf[..header_end]).map_err(|_| "invalid_utf8")?;
    let mut lines = head_str.split("\r\n");
    let request_line = lines.next().ok_or("missing_request_line")?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or("missing_method")?.to_ascii_uppercase();
    let target = parts.next().ok_or("missing_target")?.to_owned();
    let _version = parts.next().ok_or("missing_version")?;

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((name, val)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), val.trim().to_owned());
        }
    }

    let content_length = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    if content_length > MAX_BODY_BYTES {
        return Err("body_too_large");
    }

    let body_start = header_end + 4;
    let mut body = Vec::with_capacity(content_length);
    if buf.len() > body_start {
        let take = (buf.len() - body_start).min(content_length);
        body.extend_from_slice(&buf[body_start..body_start + take]);
    }
    while body.len() < content_length {
        let remaining = content_length - body.len();
        let to_read = remaining.min(chunk.len());
        let n = stream
            .read(&mut chunk[..to_read])
            .await
            .map_err(|_| "read_body_error")?;
        if n == 0 {
            return Err("unexpected_eof");
        }
        body.extend_from_slice(&chunk[..n]);
    }

    Ok(ParsedHttpRequest {
        method,
        target,
        headers,
        body,
    })
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn is_valid_host_header(host: &str, port: u16) -> bool {
    let expected_ip = format!("127.0.0.1:{port}");
    let expected_local = format!("localhost:{port}");
    host.eq_ignore_ascii_case(&expected_ip) || host.eq_ignore_ascii_case(&expected_local)
}

fn is_valid_origin_header(origin: &str, port: u16) -> bool {
    let expected_ip = format!("http://127.0.0.1:{port}");
    let expected_local = format!("http://localhost:{port}");
    origin.eq_ignore_ascii_case(&expected_ip) || origin.eq_ignore_ascii_case(&expected_local)
}

fn status_reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        204 => "No Content",
        304 => "Not Modified",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "OK",
    }
}

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n",
        status,
        status_reason(status),
        content_type,
        body.len(),
    );
    for (k, v) in extra_headers {
        head.push_str(k);
        head.push_str(": ");
        head.push_str(v);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await
}

async fn write_json(stream: &mut TcpStream, status: u16, value: &Value) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    write_response(
        stream,
        status,
        "application/json; charset=utf-8",
        &[("Cache-Control", "no-store")],
        &bytes,
    )
    .await
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("ttf") => "font/ttf",
        Some("woff2") => "font/woff2",
        Some("txt") => "text/plain; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        _ => "application/octet-stream",
    }
}

fn resolve_static_file(preview_dir: &Path, raw_path: &str) -> Option<PathBuf> {
    let normalized = if raw_path == "/" {
        "/index.html"
    } else {
        raw_path
    };
    if normalized != "/index.html" && !normalized.starts_with("/assets/") {
        return None;
    }
    if normalized.contains('\\') || normalized.contains('\0') {
        return None;
    }
    let rel = normalized.trim_start_matches('/');
    let mut candidate = preview_dir.to_path_buf();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => candidate.push(seg),
            _ => return None,
        }
    }
    let canonical_root = preview_dir.canonicalize().ok()?;
    let canonical_file = candidate.canonicalize().ok()?;
    if !canonical_file.starts_with(&canonical_root) || !canonical_file.is_file() {
        return None;
    }
    Some(canonical_file)
}

async fn handle_connection(
    mut stream: TcpStream,
    port: u16,
    preview_dir: PathBuf,
    state: Arc<Mutex<BridgeState>>,
    storage_lock: Arc<Mutex<()>>,
    asset_cache: Arc<Mutex<StaticAssetCache>>,
) -> std::io::Result<()> {
    let req = match read_http_request(&mut stream).await {
        Ok(r) => r,
        Err("body_too_large") => {
            return write_response(
                &mut stream,
                413,
                "text/plain; charset=utf-8",
                &[],
                b"Payload too large",
            )
            .await;
        }
        Err(_) => return Ok(()),
    };

    // Strict loopback Host validation (CSRF / DNS rebinding protection)
    let Some(host_hdr) = req.headers.get("host") else {
        return write_response(&mut stream, 403, "text/plain; charset=utf-8", &[], b"Forbidden")
            .await;
    };
    if !is_valid_host_header(host_hdr, port) {
        return write_response(&mut stream, 403, "text/plain; charset=utf-8", &[], b"Forbidden")
            .await;
    }
    if let Some(origin_hdr) = req.headers.get("origin")
        && !origin_hdr.eq_ignore_ascii_case("null")
        && !is_valid_origin_header(origin_hdr, port)
    {
        return write_response(&mut stream, 403, "text/plain; charset=utf-8", &[], b"Forbidden")
            .await;
    }

    let (path_only, query_part) = match req.target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (req.target.as_str(), None),
    };

    let (peer, path_only) = if let Some(rest) = path_only.strip_prefix("/__gui/peer/") {
        let (owner, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
        let peer = state.lock().unwrap_or_else(|e| e.into_inner()).gui_peers.get(owner).cloned();
        let Some(peer) = peer else {
            return write_response(&mut stream, 403, "text/plain", &[], b"Expired preview").await;
        };
        (Some(peer), path)
    } else { (None, path_only) };

    // 1. Storage & sync device prompt lane
    if path_only == "/__gui/storage" {
        if req.method != "POST" {
            return write_response(
                &mut stream,
                405,
                "text/plain; charset=utf-8",
                &[],
                b"Method not allowed",
            )
            .await;
        }
        let body = req.body;
        let st = Arc::clone(&state);
        let lock = Arc::clone(&storage_lock);
        let result = tokio::task::spawn_blocking(move || handle_storage_prompt(&body, &st, &lock, peer.as_ref()))
            .await
            .unwrap_or_else(|_| Err((500, "internal_error".to_owned())));
        return match result {
            Ok(val) => write_json(&mut stream, 200, &val).await,
            Err((code, msg)) => {
                write_json(&mut stream, code, &json!({ "ok": false, "error": { "code": msg } }))
                    .await
            }
        };
    }

    // 2. Authorized resource proxy: /__gui/files/*, /__gui/host/*, /api/preview/proxy/*
    if let Some(rest) = path_only.strip_prefix("/__gui/files") {
        if req.method != "GET" && req.method != "HEAD" {
            return write_response(
                &mut stream,
                405,
                "text/plain; charset=utf-8",
                &[],
                b"Method not allowed",
            )
            .await;
        }
        let upstream_path = if rest.starts_with('/') {
            format!("/api/fs/serve{rest}")
        } else {
            format!("/api/fs/serve/{rest}")
        };
        return proxy_to_active_host(&mut stream, &state, &req.method, &upstream_path, &req.headers, peer.as_ref())
            .await;
    }

    if let Some(rest) = path_only.strip_prefix("/__gui/host/") {
        if req.method != "GET" && req.method != "HEAD" {
            return write_response(
                &mut stream,
                405,
                "text/plain; charset=utf-8",
                &[],
                b"Method not allowed",
            )
            .await;
        }
        let Some((_encoded_origin, tail)) = rest.split_once('/') else {
            return write_response(&mut stream, 400, "text/plain; charset=utf-8", &[], b"Bad path")
                .await;
        };
        let upstream_path = match query_part {
            Some(q) => format!("/{tail}?{q}"),
            None => format!("/{tail}"),
        };
        if !upstream_path.starts_with("/api/fs/serve/") {
            return write_response(&mut stream, 403, "text/plain; charset=utf-8", &[], b"Forbidden")
                .await;
        }
        return proxy_to_active_host(&mut stream, &state, &req.method, &upstream_path, &req.headers, peer.as_ref())
            .await;
    }

    if path_only.starts_with("/api/preview/proxy/") {
        let upstream_path = match query_part {
            Some(q) => format!("{path_only}?{q}"),
            None => path_only.to_owned(),
        };
        return proxy_to_active_host(&mut stream, &state, &req.method, &upstream_path, &req.headers, peer.as_ref())
            .await;
    }

    if let Some(rest) = path_only.strip_prefix("/__gui/loopback/") {
        let Some((encoded_origin, tail)) = rest.split_once('/') else {
            return write_response(&mut stream, 400, "text/plain; charset=utf-8", &[], b"Bad path")
                .await;
        };
        let target = peer.as_ref().map(|p| {
            let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
            guard.verify_scope_and_tunnel(Some(&p.hub), true).map(|(conn, tunnel)| (conn, tunnel, p))
        }).transpose();
        let Ok(target) = target else {
            return write_response(&mut stream, 403, "text/plain", &[], b"Expired preview").await;
        };
        return proxy_loopback(&mut stream, &req.method, encoded_origin, tail, query_part, target).await;
    }

    // 3. Static GUI plugin preview assets (/index.html and /assets/*)
    if req.method != "GET" && req.method != "HEAD" {
        return write_response(
            &mut stream,
            405,
            "text/plain; charset=utf-8",
            &[],
            b"Method not allowed",
        )
        .await;
    }

    let Some(file_path) = resolve_static_file(&preview_dir, path_only) else {
        return write_response(&mut stream, 404, "text/plain; charset=utf-8", &[], b"Not Found")
            .await;
    };

    let is_immutable_asset = path_only.starts_with("/assets/") && !is_dev_mode();
    let cached = if is_immutable_asset {
        asset_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&file_path)
    } else {
        None
    };
    let bytes: Arc<Vec<u8>> = match cached {
        Some(hit) => hit,
        None => {
            let read_path = file_path.clone();
            let loaded = match tokio::task::spawn_blocking(move || std::fs::read(&read_path)).await
            {
                Ok(Ok(b)) => Arc::new(b),
                _ => {
                    return write_response(
                        &mut stream,
                        404,
                        "text/plain; charset=utf-8",
                        &[],
                        b"Not Found",
                    )
                    .await;
                }
            };
            if is_immutable_asset {
                asset_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(file_path.clone(), Arc::clone(&loaded));
            }
            loaded
        }
    };
    let content_type = mime_for_path(&file_path);
    let cache_control = cache_control_for_asset(path_only);
    if req.method == "HEAD" {
        return write_response(
            &mut stream,
            200,
            content_type,
            &[("Cache-Control", cache_control)],
            &[],
        )
        .await;
    }
    write_response(
        &mut stream,
        200,
        content_type,
        &[("Cache-Control", cache_control)],
        bytes.as_slice(),
    )
    .await
}

fn open_plugin_url(raw: &str) -> Result<Value, (u16, String)> {
    let url = Url::parse(raw).map_err(|_| (400, "GUI_PLUGIN_INVALID_URL".to_owned()))?;
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return Err((403, "GUI_PLUGIN_UNSUPPORTED_SCHEME".to_owned()));
    }
    if !open_external_url(&url) {
        return Err((500, "GUI_PLUGIN_OPEN_FAILED".to_owned()));
    }
    Ok(json!({ "ok": true, "value": true }))
}

fn handle_storage_prompt(
    raw_body: &[u8],
    state: &Arc<Mutex<BridgeState>>,
    storage_lock: &Arc<Mutex<()>>,
    peer: Option<&GuiPeer>,
) -> Result<Value, (u16, String)> {
    let envelope: Value =
        serde_json::from_slice(raw_body).map_err(|_| (400, "GUI_STORAGE_INVALID_INPUT".to_owned()))?;
    let prompt = envelope
        .get("prompt")
        .and_then(Value::as_str)
        .ok_or_else(|| (400, "GUI_STORAGE_INVALID_INPUT".to_owned()))?;
    let request_str = envelope
        .get("request")
        .and_then(Value::as_str)
        .ok_or_else(|| (400, "GUI_STORAGE_INVALID_INPUT".to_owned()))?;
    let payload: Value = serde_json::from_str(request_str)
        .map_err(|_| (400, "GUI_STORAGE_INVALID_INPUT".to_owned()))?;
    let expected = payload.get("expectedHost");
    if let Some(peer) = peer && expected != Some(&peer.scope()) {
        return Err((403, "host_scope_stale".to_owned()));
    }

    let (host_id, drafts): (String, DraftFileStore) = {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        let (conn, _) = guard
            .verify_scope_and_tunnel(peer.map(|p| &p.hub).or(expected), true)
            .map_err(|e| (403, e))?;
        let key = peer.map(|p| crate::resources::sha256_hex(p.scope().to_string().as_bytes()));
        (key.map(|k| format!("peer:{k}")).unwrap_or(conn.id), guard.drafts_clone())
    };

    if prompt == "yuri.gui.storage.v1" {
        let op = payload
            .get("operation")
            .and_then(Value::as_object)
            .ok_or_else(|| (400, "GUI_STORAGE_INVALID_INPUT".to_owned()))?;
        let method = op
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| (400, "GUI_STORAGE_INVALID_INPUT".to_owned()))?;

        let _guard = storage_lock.lock().unwrap_or_else(|e| e.into_inner());
        let storage_key = format!("gui-plugin-storage:{host_id}");
        let mut map: HashMap<String, String> = drafts
            .read(&storage_key)
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();

        match method {
            "get" => {
                let key = op
                    .get("key")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (400, "GUI_STORAGE_INVALID_INPUT".to_owned()))?;
                let val = match map.get(key) {
                    Some(v) => Value::String(v.clone()),
                    None => Value::Null,
                };
                return Ok(json!({ "ok": true, "value": val }));
            }
            "set" => {
                let key = op
                    .get("key")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (400, "GUI_STORAGE_INVALID_INPUT".to_owned()))?;
                let value = op
                    .get("value")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (400, "GUI_STORAGE_INVALID_INPUT".to_owned()))?;
                map.insert(key.to_owned(), value.to_owned());
                let serialized = serde_json::to_string(&map)
                    .map_err(|_| (500, "GUI_STORAGE_WRITE_FAILED".to_owned()))?;
                drafts
                    .write(&storage_key, Some(&serialized))
                    .map_err(|_| (500, "GUI_STORAGE_WRITE_FAILED".to_owned()))?;
                return Ok(json!({ "ok": true, "value": true }));
            }
            "remove" => {
                let key = op
                    .get("key")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (400, "GUI_STORAGE_INVALID_INPUT".to_owned()))?;
                map.remove(key);
                let serialized = serde_json::to_string(&map)
                    .map_err(|_| (500, "GUI_STORAGE_WRITE_FAILED".to_owned()))?;
                drafts
                    .write(&storage_key, Some(&serialized))
                    .map_err(|_| (500, "GUI_STORAGE_WRITE_FAILED".to_owned()))?;
                return Ok(json!({ "ok": true, "value": true }));
            }
            "keys" => {
                let mut keys: Vec<String> = map.keys().cloned().collect();
                keys.sort();
                return Ok(json!({ "ok": true, "value": keys }));
            }
            "clear" => {
                map.clear();
                drafts
                    .write(&storage_key, None)
                    .map_err(|_| (500, "GUI_STORAGE_WRITE_FAILED".to_owned()))?;
                return Ok(json!({ "ok": true, "value": true }));
            }
            _ => return Err((400, "GUI_STORAGE_INVALID_INPUT".to_owned())),
        }
    }

    if prompt == "yuri.gui.device.v1" {
        let method = payload
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| (400, "GUI_PLUGIN_INVALID_INPUT".to_owned()))?;
        let input = payload.get("input");
        match method {
            "openExternal" => {
                let url_str = input
                    .and_then(|v| v.get("url"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                return open_plugin_url(url_str);
            }
            "toast.show" => {
                return Ok(json!({ "ok": true, "value": random_uuid() }));
            }
            "toast.dismiss" => {
                return Ok(json!({ "ok": true, "value": true }));
            }
            _ => return Err((400, "GUI_PLUGIN_UNSUPPORTED".to_owned())),
        }
    }

    Err((400, "GUI_PLUGIN_UNSUPPORTED".to_owned()))
}

async fn proxy_to_active_host(
    stream: &mut TcpStream,
    state: &Arc<Mutex<BridgeState>>,
    method: &str,
    upstream_path: &str,
    req_headers: &HashMap<String, String>,
    peer: Option<&GuiPeer>,
) -> std::io::Result<()> {
    let selected = {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        match peer {
            Some(p) => guard.verify_scope_and_tunnel(Some(&p.hub), true),
            None => guard.selected_and_tunnel(),
        }
    };
    let (conn, tunnel) = match selected {
        Ok(pair) => pair,
        Err(_) => {
            return write_response(
                stream,
                503,
                "text/plain; charset=utf-8",
                &[],
                b"Host unavailable",
            )
            .await;
        }
    };

    let mut extra = HashMap::new();
    if let Some(accept) = req_headers.get("accept") {
        extra.insert("accept".to_owned(), accept.clone());
    } else {
        extra.insert("accept".to_owned(), "*/*".to_owned());
    }

    let http_method = if method == "HEAD" { "GET" } else { method };
    let routed;
    let upstream_path = if let Some(peer) = peer {
        let Ok((prefix, headers)) = crate::resources::remote_headers_and_prefix(&peer.target) else {
            return write_response(stream, 403, "text/plain", &[], b"Invalid peer").await;
        };
        extra.extend(headers);
        routed = format!("{prefix}{upstream_path}");
        &routed
    } else { upstream_path };
    match perform_http_raw(&conn, tunnel, upstream_path, http_method, None, extra, 30).await {
        Ok((status, ct, resp_headers, bytes)) => {
            if let Some(peer) = peer && resp_headers.get("x-yuri-target-scope-generation").map(String::as_str) != peer.target["scopeGeneration"].as_str() {
                return write_response(stream, 409, "text/plain", &[], b"Expired preview").await;
            }
            let mime = if ct.is_empty() {
                "application/octet-stream"
            } else {
                ct.as_str()
            };
            let body = if method == "HEAD" { &[][..] } else { &bytes[..] };
            write_response(stream, status, mime, &[("Cache-Control", "no-store")], body).await
        }
        Err(_) => {
            write_response(stream, 502, "text/plain; charset=utf-8", &[], b"Upstream error").await
        }
    }
}

async fn proxy_loopback(
    stream: &mut TcpStream,
    method: &str,
    encoded_origin: &str,
    tail: &str,
    query_part: Option<&str>,
    target: Option<(crate::store::SavedConnection, Option<crate::relay::RelayTunnel>, &GuiPeer)>,
) -> std::io::Result<()> {
    if method != "GET" && method != "HEAD" {
        return write_response(
            stream,
            405,
            "text/plain; charset=utf-8",
            &[],
            b"Method not allowed",
        )
        .await;
    }
    let Ok(origin_bytes) = URL_SAFE_NO_PAD.decode(encoded_origin) else {
        return write_response(stream, 400, "text/plain; charset=utf-8", &[], b"Invalid origin")
            .await;
    };
    let Ok(origin_str) = String::from_utf8(origin_bytes) else {
        return write_response(stream, 400, "text/plain; charset=utf-8", &[], b"Invalid origin")
            .await;
    };
    let Ok(parsed) = Url::parse(&origin_str) else {
        return write_response(stream, 400, "text/plain; charset=utf-8", &[], b"Invalid origin")
            .await;
    };
    let host = parsed.host_str().unwrap_or("");
    if !matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]")
        || !matches!(parsed.scheme(), "http" | "https")
    {
        return write_response(stream, 403, "text/plain; charset=utf-8", &[], b"Forbidden").await;
    }
    let full_url = match query_part {
        Some(q) => format!("{}/{tail}?{q}", origin_str.trim_end_matches('/')),
        None => format!("{}/{tail}", origin_str.trim_end_matches('/')),
    };
    let mut release = None;
    let full_url = if let Some((conn, tunnel, peer)) = target {
        let Ok(Some(remote)) = crate::browser_proxy::RemoteTarget::from_value(Some(&peer.target)) else {
            return write_response(stream, 403, "text/plain", &[], b"Invalid peer").await;
        };
        let owner = random_uuid();
        match peer.proxy.resolve(&Handle::current(), &owner, conn, tunnel, Some(remote), &full_url).await {
            Ok(resolved) => {
                release = Some((&peer.proxy, owner));
                resolved.proxy_url
            }
            Err(_) => return write_response(stream, 502, "text/plain", &[], b"Peer unavailable").await,
        }
    } else { full_url };
    let res = tokio::task::spawn_blocking(move || {
        use std::io::Read;
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_global(Some(std::time::Duration::from_secs(15)))
            .build()
            .into();
        let mut resp = agent.get(&full_url).call().map_err(|_| ())?;
        let status = resp.status().as_u16();
        let ct = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_owned();
        let mut bytes = Vec::new();
        let _ = resp
            .body_mut()
            .as_reader()
            .take(16 * 1024 * 1024)
            .read_to_end(&mut bytes);
        Ok::<(u16, String, Vec<u8>), ()>((status, ct, bytes))
    })
    .await;

    if let Some((manager, owner)) = release { manager.release(&owner).await; }
    match res {
        Ok(Ok((status, ct, bytes))) => {
            let body = if method == "HEAD" { &[][..] } else { &bytes[..] };
            write_response(stream, status, &ct, &[("Cache-Control", "no-store")], body).await
        }
        _ => {
            write_response(stream, 502, "text/plain; charset=utf-8", &[], b"Loopback upstream error")
                .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_url_rejects_paths_and_unsupported_schemes() {
        assert_eq!(open_plugin_url("/tmp").unwrap_err().0, 400);
        for url in ["file:///tmp", "javascript:alert(1)", "data:text/plain,test"] {
            assert_eq!(open_plugin_url(url).unwrap_err().0, 403);
        }
    }

    #[tokio::test]
    #[ignore = "opens the system browser"]
    async fn plugin_url_opens_session_in_browser() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("http://{addr}/dashboard/#/sessions/fixture");
        assert_eq!(
            open_plugin_url(&url).unwrap(),
            json!({"ok": true, "value": true})
        );
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let request = read_http_request(&mut stream).await.unwrap();
                let body = b"<title>Yuri</title><script>if(location.pathname+location.hash==='/dashboard/#/sessions/fixture')fetch('/verified').then(()=>document.body.textContent='Yuri session link verified')</script>";
                write_response(&mut stream, 200, "text/html", &[], body)
                    .await
                    .unwrap();
                if request.target == "/verified" {
                    break;
                }
            }
        })
        .await
        .unwrap();
    }

    #[test]
    fn desktop_gui_catalog_can_reach_network_bridge_with_production_grants() {
        use nsh_engine::{Bundle, EngineConfig, HostChannel, MountSink};

        struct Sink;
        impl MountSink for Sink {
            fn submit(&self, _: nsh_core::MountBatch) {}
        }

        let manifest: Value = serde_json::from_str(include_str!("../../nsh.json")).unwrap();
        let mut bundle = Bundle::source(r#"
            import { host } from 'nsh';
            host.call('plugins.gui.serverInfo', {})
              .then(() => host.call('plugins.gui.network', { expectedHost: { hostID: 'local', lease: 'fixture' } }))
              .then(result => host.post('runtime.request', result),
                    error => host.post('runtime.request', error.code || error.message));
        "#.to_owned());
        bundle.policy.declared = Some(nsh_engine::Capabilities::from_json(&manifest["capabilities"]).unwrap());
        let host = HostChannel::new();
        host.handle("plugins.gui.serverInfo", |call| call.resolve(json!({"ready": true})));
        host.handle("plugins.gui.network", |call| call.resolve(json!({"direct": true})));
        let (tx, rx) = std::sync::mpsc::channel();
        host.handle("runtime.request", move |mut call| tx.send(call.take_data()).unwrap());
        let mut config = EngineConfig::new(bundle);
        config.host = host;
        let _engine = nsh_engine::Engine::start(config, || nsh_core::ApproxTextEngine, Sink).unwrap();
        let result = rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert_eq!(result, json!({"direct": true}));
    }

    #[test]
    fn immutable_cache_headers_cover_all_assets_but_not_index() {
        assert_eq!(
            cache_control_for_asset("/assets/entry.js"),
            "private, max-age=31536000, immutable"
        );
        assert_eq!(
            cache_control_for_asset("/assets/surface-abc1234567.css"),
            "private, max-age=31536000, immutable"
        );
        assert_eq!(
            cache_control_for_asset("/assets/fonts/JetBrainsMono-Regular.ttf"),
            "private, max-age=31536000, immutable"
        );
        assert_eq!(cache_control_for_asset("/index.html"), "no-store");
        assert_eq!(cache_control_for_asset("/"), "no-store");
    }

    #[test]
    fn static_asset_cache_stores_and_bounds_entries() {
        let mut cache = StaticAssetCache::default();
        let path = PathBuf::from("/assets/entry.js");
        cache.insert(path.clone(), Arc::new(vec![1, 2, 3, 4]));
        assert_eq!(cache.get(&path).as_deref().map(Vec::as_slice), Some(&[1, 2, 3, 4][..]));
        assert_eq!(cache.total_bytes, 4);

        // Oversized entry is never cached.
        let huge_path = PathBuf::from("/assets/huge.bin");
        cache.insert(huge_path.clone(), Arc::new(vec![0; MAX_STATIC_CACHE_BYTES + 1]));
        assert!(cache.get(&huge_path).is_none());
        assert_eq!(cache.total_bytes, 4);
    }

    #[test]
    fn preview_dir_prefers_workspace_in_dev_and_bundle_in_prod() {
        let root = std::env::temp_dir().join(format!("yuri-gui-preview-pick-{}", std::process::id()));
        let bundle = root.join("bundle");
        let workspace = root.join("workspace");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&bundle).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::write(bundle.join("index.html"), b"bundle").unwrap();
        std::fs::write(workspace.join("index.html"), b"workspace").unwrap();

        let dev_pick = pick_preview_dir(true, std::slice::from_ref(&bundle), std::slice::from_ref(&workspace));
        let prod_pick = pick_preview_dir(false, std::slice::from_ref(&bundle), std::slice::from_ref(&workspace));
        assert_eq!(dev_pick, workspace.canonicalize().ok());
        assert_eq!(prod_pick, bundle.canonicalize().ok());

        let _ = std::fs::remove_dir_all(&root);
    }
}
