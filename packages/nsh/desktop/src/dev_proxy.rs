//! Local development WebSocket/HTTP proxy for `yuri-nsh-desktop --dev-server`.
//!
//! Solves two intrusive behaviors in NSH v0.8.0's standalone macOS dev host:
//! 1. `ServerMessage::BuildFailed` calls `dev_error_shown`, which unhides the invisible host
//!    container window and leaves a second black window on screen whose close tears down the app.
//!    Build errors are already printed in the dev terminal, so we suppress forwarding `build_failed`
//!    to the host window.
//! 2. `nsh dev --release` pushes full `Bundle` reloads on every save. Reloading recreates the
//!    implicit `main` window and calls `orderFrontRegardless`, stealing focus from the editor.
//!    After the initial bundle has loaded, subsequent bundles are buffered while the app is
//!    inactive and flushed automatically as soon as the user switches back to Yuri.

use std::net::TcpListener as StdTcpListener;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use futures_util::{SinkExt, StreamExt};
use tokio::io::copy_bidirectional;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

/// Allow large unsplit dev bundles (currently ~12 MB) and source maps without frame-size errors.
const MAX_DEV_WS_BYTES: usize = 128 << 20;

fn ws_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(MAX_DEV_WS_BYTES))
        .max_frame_size(Some(MAX_DEV_WS_BYTES))
}

#[derive(Default)]
pub(crate) struct AppActivity {
    active: AtomicBool,
    became_active: Notify,
}

impl AppActivity {
    fn new(initial_active: bool) -> Self {
        Self {
            active: AtomicBool::new(initial_active),
            became_active: Notify::new(),
        }
    }

    fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    fn set_active(&self, active: bool) {
        let prev = self.active.swap(active, Ordering::AcqRel);
        if active && !prev {
            self.became_active.notify_waiters();
        }
    }
}

#[cfg(target_os = "macos")]
mod macos_activity {
    use std::cell::RefCell;
    use std::ptr::NonNull;
    use std::sync::Arc;

    use block2::RcBlock;
    use dispatch2::DispatchQueue;
    use objc2::MainThreadMarker;
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{
        NSApplication, NSApplicationDidBecomeActiveNotification,
        NSApplicationDidResignActiveNotification,
    };
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSObjectProtocol, NSOperationQueue};

    use super::AppActivity;

    thread_local! {
        static OBSERVERS: RefCell<Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>> =
            const { RefCell::new(Vec::new()) };
    }

    pub fn install(activity: Arc<AppActivity>) {
        DispatchQueue::main().exec_async(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let app = NSApplication::sharedApplication(mtm);
            activity.set_active(app.isActive());

            let become_state = Arc::clone(&activity);
            let become_block = RcBlock::new(move |_: NonNull<NSNotification>| {
                become_state.set_active(true);
            });
            let resign_state = activity;
            let resign_block = RcBlock::new(move |_: NonNull<NSNotification>| {
                resign_state.set_active(false);
            });

            let queue = NSOperationQueue::mainQueue();
            let center = NSNotificationCenter::defaultCenter();
            // SAFETY: Registered on the main operation queue; observer tokens are retained in
            // thread-local storage for the lifetime of the desktop process.
            let (obs_become, obs_resign) = unsafe {
                (
                    center.addObserverForName_object_queue_usingBlock(
                        Some(NSApplicationDidBecomeActiveNotification),
                        None,
                        Some(&queue),
                        &become_block,
                    ),
                    center.addObserverForName_object_queue_usingBlock(
                        Some(NSApplicationDidResignActiveNotification),
                        None,
                        Some(&queue),
                        &resign_block,
                    ),
                )
            };
            OBSERVERS.with(|slot| {
                let mut guard = slot.borrow_mut();
                guard.push(obs_become);
                guard.push(obs_resign);
            });
        });
    }
}

#[cfg(not(target_os = "macos"))]
mod macos_activity {
    use std::sync::Arc;

    use super::AppActivity;

    pub fn install(activity: Arc<AppActivity>) {
        activity.set_active(true);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UpdateKind {
    Bundle,
    Patch,
}

#[derive(Debug)]
struct CollectingUpdate {
    kind: UpdateKind,
    frames: Vec<Message>,
    remaining_binaries: usize,
}

#[derive(Debug, PartialEq)]
enum FilterAction {
    Forward(Vec<Message>),
    BufferBundle(Vec<Message>),
    Drop,
}

/// Stateful per-connection wire filter for `nsh-dev` server -> host messages.
#[derive(Debug)]
struct ServerMessageFilter {
    has_initial_bundle: bool,
    is_test_session: bool,
    eager_reload: bool,
    collecting: Option<CollectingUpdate>,
    pending_bundle: Option<Vec<Message>>,
}

impl ServerMessageFilter {
    fn new(eager_reload: bool) -> Self {
        Self {
            has_initial_bundle: false,
            is_test_session: false,
            eager_reload,
            collecting: None,
            pending_bundle: None,
        }
    }

    fn take_pending(&mut self) -> Option<Vec<Message>> {
        let frames = self.pending_bundle.take()?;
        self.has_initial_bundle = true;
        Some(frames)
    }

    fn on_message(&mut self, msg: Message, app_active: bool) -> FilterAction {
        match msg {
            Message::Text(text) => self.on_text(text.to_string()),
            Message::Binary(bytes) => self.on_binary(bytes.to_vec(), app_active),
            other => FilterAction::Forward(vec![other]),
        }
    }

    fn on_text(&mut self, text: String) -> FilterAction {
        // Recover cleanly if the upstream server ever interleaved a text frame mid-bundle.
        self.collecting = None;

        let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) else {
            return FilterAction::Forward(vec![Message::Text(text.into())]);
        };
        let Some(kind) = val.get("type").and_then(serde_json::Value::as_str) else {
            return FilterAction::Forward(vec![Message::Text(text.into())]);
        };

        match kind {
            "hello" => {
                if val.get("test").and_then(serde_json::Value::as_bool) == Some(true) {
                    self.is_test_session = true;
                }
                FilterAction::Forward(vec![Message::Text(text.into())])
            }
            "build_failed" => {
                // Keep build errors in the dev terminal; forwarding `build_failed` to the macOS
                // host unhides its invisible container window as a second black window whose close
                // exits the entire app.
                FilterAction::Drop
            }
            "building" => {
                if self.has_initial_bundle && !self.is_test_session {
                    FilterAction::Drop
                } else {
                    FilterAction::Forward(vec![Message::Text(text.into())])
                }
            }
            "bundle" => {
                let source_map = val
                    .get("source_map")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                self.collecting = Some(CollectingUpdate {
                    kind: UpdateKind::Bundle,
                    frames: vec![Message::Text(text.into())],
                    remaining_binaries: if source_map { 2 } else { 1 },
                });
                FilterAction::Drop
            }
            "patch" => {
                let source_map = val
                    .get("source_map")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                self.collecting = Some(CollectingUpdate {
                    kind: UpdateKind::Patch,
                    frames: vec![Message::Text(text.into())],
                    remaining_binaries: if source_map { 2 } else { 1 },
                });
                FilterAction::Drop
            }
            "step" => {
                // An attached test step must observe the latest build immediately.
                let mut out = self.take_pending().unwrap_or_default();
                out.push(Message::Text(text.into()));
                FilterAction::Forward(out)
            }
            _ => FilterAction::Forward(vec![Message::Text(text.into())]),
        }
    }

    fn on_binary(&mut self, bytes: Vec<u8>, app_active: bool) -> FilterAction {
        let Some(mut collecting) = self.collecting.take() else {
            return FilterAction::Forward(vec![Message::Binary(bytes.into())]);
        };
        collecting.frames.push(Message::Binary(bytes.into()));
        collecting.remaining_binaries = collecting.remaining_binaries.saturating_sub(1);
        if collecting.remaining_binaries > 0 {
            self.collecting = Some(collecting);
            return FilterAction::Drop;
        }

        let should_apply_now =
            !self.has_initial_bundle || self.is_test_session || self.eager_reload || app_active;
        match collecting.kind {
            UpdateKind::Bundle => {
                if should_apply_now {
                    self.has_initial_bundle = true;
                    self.pending_bundle = None;
                    FilterAction::Forward(collecting.frames)
                } else {
                    self.pending_bundle = Some(collecting.frames);
                    FilterAction::BufferBundle(Vec::new())
                }
            }
            UpdateKind::Patch => {
                if should_apply_now {
                    FilterAction::Forward(collecting.frames)
                } else {
                    // `nsh dev` always follows a patch with the full bundle of the same version;
                    // deferring the full bundle avoids stale base-version patch chains while
                    // keeping the window quiet in the background.
                    FilterAction::Drop
                }
            }
        }
    }
}

fn env_flag_enabled(name: &str) -> bool {
    std::env::var(name)
        .ok()
        .map(|v| {
            let v = v.trim().to_ascii_lowercase();
            v == "1" || v == "true" || v == "yes"
        })
        .unwrap_or(false)
}

fn upstream_tcp_addr(ws_url: &str) -> Result<String, String> {
    let parsed = url::Url::parse(ws_url).map_err(|e| format!("invalid dev server URL: {e}"))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "dev server URL has no host".to_owned())?;
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "dev server URL has no port".to_owned())?;
    Ok(format!("{host}:{port}"))
}

fn is_websocket_upgrade(peek_bytes: &[u8]) -> bool {
    let head = std::str::from_utf8(peek_bytes).unwrap_or("");
    let Some(first_line) = head.lines().next() else {
        return false;
    };
    if !first_line.starts_with("GET ") {
        return false;
    }
    head.to_ascii_lowercase().contains("upgrade: websocket")
}

/// Starts the local dev proxy and returns the local WebSocket URL to pass to `platform::run_app`.
/// Set `YURI_NSH_DEV_RAW_PROXY=1` to bypass the proxy completely.
pub fn start(rt: &tokio::runtime::Handle, upstream_ws_url: &str) -> Result<String, String> {
    if env_flag_enabled("YURI_NSH_DEV_RAW_PROXY") {
        return Ok(upstream_ws_url.to_owned());
    }

    let upstream_tcp = upstream_tcp_addr(upstream_ws_url)?;
    let std_listener = StdTcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("bind dev proxy listener: {e}"))?;
    std_listener
        .set_nonblocking(true)
        .map_err(|e| format!("configure dev proxy listener: {e}"))?;
    let local_port = std_listener
        .local_addr()
        .map_err(|e| format!("read dev proxy address: {e}"))?
        .port();

    let activity = Arc::new(AppActivity::new(!cfg!(target_os = "macos")));
    macos_activity::install(Arc::clone(&activity));

    let eager_reload = env_flag_enabled("YURI_NSH_DEV_EAGER_RELOAD");
    let upstream_ws = upstream_ws_url.to_owned();

    rt.spawn(async move {
        let listener = match TcpListener::from_std(std_listener) {
            Ok(l) => l,
            Err(err) => {
                log::warn!("dev-proxy: failed to attach tokio listener: {err}");
                return;
            }
        };
        loop {
            let Ok((inbound, _)) = listener.accept().await else {
                continue;
            };
            let upstream_ws = upstream_ws.clone();
            let upstream_tcp = upstream_tcp.clone();
            let activity = Arc::clone(&activity);
            tokio::spawn(async move {
                handle_connection(inbound, upstream_ws, upstream_tcp, activity, eager_reload).await;
            });
        }
    });

    Ok(format!("ws://127.0.0.1:{local_port}/ws"))
}

async fn handle_connection(
    mut inbound: TcpStream,
    upstream_ws_url: String,
    upstream_tcp: String,
    activity: Arc<AppActivity>,
    eager_reload: bool,
) {
    let mut peek_buf = [0u8; 1024];
    let n = match inbound.peek(&mut peek_buf).await {
        Ok(n) if n > 0 => n,
        _ => return,
    };

    if !is_websocket_upgrade(&peek_buf[..n]) {
        if let Ok(mut upstream) = TcpStream::connect(&upstream_tcp).await {
            let _ = copy_bidirectional(&mut inbound, &mut upstream).await;
        }
        return;
    }

    let cfg = ws_config();
    let Ok((upstream_ws, _)) =
        tokio_tungstenite::connect_async_with_config(&upstream_ws_url, Some(cfg), false).await
    else {
        return;
    };
    let Ok(host_ws) = tokio_tungstenite::accept_async_with_config(inbound, Some(cfg)).await else {
        return;
    };

    let (mut host_sink, mut host_stream) = host_ws.split();
    let (mut up_sink, mut up_stream) = upstream_ws.split();

    let mut filter = ServerMessageFilter::new(eager_reload);

    loop {
        if filter.pending_bundle.is_some() && activity.is_active() {
            if let Some(frames) = filter.take_pending() {
                for frame in frames {
                    if host_sink.send(frame).await.is_err() {
                        return;
                    }
                }
            }
            continue;
        }

        let became_active = activity.became_active.notified();
        tokio::pin!(became_active);
        became_active.as_mut().enable();
        // Re-check after registering the waiter so an activation racing between
        // `is_active()` and `select!` can never be missed.
        if filter.pending_bundle.is_some() && activity.is_active() {
            continue;
        }

        tokio::select! {
            // Forward host -> dev server untouched (Hello, logs, attached test replies).
            host_msg = host_stream.next() => {
                match host_msg {
                    Some(Ok(msg)) => {
                        let is_close = matches!(msg, Message::Close(_));
                        if up_sink.send(msg).await.is_err() || is_close {
                            break;
                        }
                    }
                    _ => break,
                }
            }
            // Filter dev server -> host messages.
            up_msg = up_stream.next() => {
                match up_msg {
                    Some(Ok(msg)) => {
                        let is_close = matches!(msg, Message::Close(_));
                        match filter.on_message(msg, activity.is_active()) {
                            FilterAction::Forward(frames) => {
                                for frame in frames {
                                    if host_sink.send(frame).await.is_err() {
                                        return;
                                    }
                                }
                            }
                            FilterAction::BufferBundle(_) => {
                                eprintln!(
                                    "[desktop:dev] update buffered while Yuri is in background (switches to latest on focus)"
                                );
                            }
                            FilterAction::Drop => {}
                        }
                        if is_close {
                            break;
                        }
                    }
                    _ => break,
                }
            }
            // Wake as soon as the user brings Yuri to the foreground; top of loop flushes.
            _ = &mut became_active, if filter.pending_bundle.is_some() => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(s: &str) -> Message {
        Message::Text(s.to_owned().into())
    }

    fn bin(b: &[u8]) -> Message {
        Message::Binary(b.to_vec().into())
    }

    #[test]
    fn suppresses_build_failed_and_subsequent_building() {
        let mut f = ServerMessageFilter::new(false);

        // Initial building passes through before first bundle.
        assert!(matches!(
            f.on_message(text(r#"{"type":"building"}"#), false),
            FilterAction::Forward(v) if v.len() == 1
        ));
        // Build failure is always suppressed so the hidden host window never pops up.
        assert_eq!(
            f.on_message(
                text(r#"{"type":"build_failed","message":"syntax error"}"#),
                true
            ),
            FilterAction::Drop
        );

        // First bundle always forwards even when inactive.
        assert_eq!(
            f.on_message(
                text(r#"{"type":"bundle","version":1,"format":"bytecode","source_map":false}"#),
                false
            ),
            FilterAction::Drop
        );
        assert!(matches!(
            f.on_message(bin(b"bc1"), false),
            FilterAction::Forward(v) if v.len() == 2
        ));

        // Subsequent building & build_failed are dropped.
        assert_eq!(
            f.on_message(text(r#"{"type":"building"}"#), true),
            FilterAction::Drop
        );
        assert_eq!(
            f.on_message(
                text(r#"{"type":"build_failed","message":"syntax error"}"#),
                true
            ),
            FilterAction::Drop
        );
    }

    #[test]
    fn buffers_background_bundles_keeps_latest_and_flushes_on_focus() {
        let mut f = ServerMessageFilter::new(false);

        // Initial bundle (with source map -> 2 binary frames).
        assert_eq!(
            f.on_message(
                text(r#"{"type":"bundle","version":1,"format":"bytecode","source_map":true}"#),
                false
            ),
            FilterAction::Drop
        );
        assert_eq!(f.on_message(bin(b"bc1"), false), FilterAction::Drop);
        assert!(matches!(
            f.on_message(bin(b"map1"), false),
            FilterAction::Forward(v) if v.len() == 3
        ));

        // Second bundle while in background -> buffered, not forwarded.
        assert_eq!(
            f.on_message(
                text(r#"{"type":"bundle","version":2,"format":"bytecode","source_map":false}"#),
                false
            ),
            FilterAction::Drop
        );
        assert_eq!(
            f.on_message(bin(b"bc2"), false),
            FilterAction::BufferBundle(Vec::new())
        );

        // Third bundle while still in background -> replaces v2.
        assert_eq!(
            f.on_message(
                text(r#"{"type":"bundle","version":3,"format":"bytecode","source_map":false}"#),
                false
            ),
            FilterAction::Drop
        );
        assert_eq!(
            f.on_message(bin(b"bc3"), false),
            FilterAction::BufferBundle(Vec::new())
        );

        // User focuses Yuri -> only v3 is flushed.
        let flushed = f.take_pending().expect("pending v3 bundle");
        assert_eq!(flushed.len(), 2);
        assert_eq!(flushed[1], bin(b"bc3"));
        assert!(f.take_pending().is_none());

        // Fourth bundle while active -> forwards immediately.
        assert_eq!(
            f.on_message(
                text(r#"{"type":"bundle","version":4,"format":"bytecode","source_map":false}"#),
                true
            ),
            FilterAction::Drop
        );
        assert!(matches!(
            f.on_message(bin(b"bc4"), true),
            FilterAction::Forward(v) if v.len() == 2 && v[1] == bin(b"bc4")
        ));
    }

    #[test]
    fn test_session_and_attached_step_never_stay_stale() {
        let mut f = ServerMessageFilter::new(false);
        // Load v1, buffer v2 in background.
        f.on_message(
            text(r#"{"type":"bundle","version":1,"format":"source","source_map":false}"#),
            false,
        );
        f.on_message(bin(b"js1"), false);
        f.on_message(
            text(r#"{"type":"bundle","version":2,"format":"source","source_map":false}"#),
            false,
        );
        f.on_message(bin(b"js2"), false);

        // An attached test step flushes v2 before forwarding the step.
        match f.on_message(text(r#"{"type":"step","id":1,"step":{"step":"texts"}}"#), false) {
            FilterAction::Forward(frames) => {
                assert_eq!(frames.len(), 3);
                assert_eq!(frames[1], bin(b"js2"));
            }
            other => panic!("expected Forward with flushed bundle + step, got {other:?}"),
        }

        // Full test session forwards every bundle immediately.
        let mut test_filter = ServerMessageFilter::new(false);
        test_filter.on_message(text(r#"{"type":"hello","protocol":2,"session":1,"test":true}"#), false);
        test_filter.on_message(
            text(r#"{"type":"bundle","version":1,"format":"source","source_map":false}"#),
            false,
        );
        test_filter.on_message(bin(b"js1"), false);
        test_filter.on_message(
            text(r#"{"type":"bundle","version":2,"format":"source","source_map":false}"#),
            false,
        );
        assert!(matches!(
            test_filter.on_message(bin(b"js2"), false),
            FilterAction::Forward(v) if v.len() == 2 && v[1] == bin(b"js2")
        ));
    }

    #[test]
    fn detects_websocket_upgrade_vs_http_asset_request() {
        assert!(is_websocket_upgrade(
            b"GET /ws HTTP/1.1\r\nHost: 127.0.0.1:8791\r\nUpgrade: websocket\r\n\r\n"
        ));
        assert!(!is_websocket_upgrade(
            b"GET /assets/logo.png HTTP/1.1\r\nHost: 127.0.0.1:8791\r\n\r\n"
        ));
    }

    #[tokio::test]
    async fn end_to_end_proxy_filters_errors_defers_background_bundles_and_forwards_http() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // 1. Mock upstream server supporting both WS (/ws) and HTTP (/assets/test.txt).
        let up_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_addr = up_listener.local_addr().unwrap();

        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = up_listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut peek = [0u8; 512];
                    let Ok(n) = stream.peek(&mut peek).await else {
                        return;
                    };
                    if !is_websocket_upgrade(&peek[..n]) {
                        let mut req = [0u8; 512];
                        let _ = stream.read(&mut req).await;
                        let resp = b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello";
                        let _ = stream.write_all(resp).await;
                        return;
                    }
                    let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                    // Send v1 (initial), build_failed (should be dropped), v2 & v3 (background).
                    ws.send(text(
                        r#"{"type":"bundle","version":1,"format":"bytecode","source_map":false}"#,
                    ))
                    .await
                    .unwrap();
                    ws.send(bin(b"v1")).await.unwrap();
                    ws.send(text(r#"{"type":"build_failed","message":"oops"}"#))
                        .await
                        .unwrap();
                    ws.send(text(
                        r#"{"type":"bundle","version":2,"format":"bytecode","source_map":false}"#,
                    ))
                    .await
                    .unwrap();
                    ws.send(bin(b"v2")).await.unwrap();
                    ws.send(text(
                        r#"{"type":"bundle","version":3,"format":"bytecode","source_map":false}"#,
                    ))
                    .await
                    .unwrap();
                    ws.send(bin(b"v3")).await.unwrap();
                    // Keep socket open until test drops client.
                    while ws.next().await.is_some() {}
                });
            }
        });

        // 2. Start proxy listener with explicit activity handle (inactive after launch).
        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        let activity = Arc::new(AppActivity::new(false));
        let activity_srv = Arc::clone(&activity);
        let up_ws_url = format!("ws://{up_addr}/ws");
        let up_tcp = up_addr.to_string();

        tokio::spawn(async move {
            loop {
                let Ok((inbound, _)) = proxy_listener.accept().await else {
                    break;
                };
                let up_ws_url = up_ws_url.clone();
                let up_tcp = up_tcp.clone();
                let activity_srv = Arc::clone(&activity_srv);
                tokio::spawn(async move {
                    handle_connection(inbound, up_ws_url, up_tcp, activity_srv, false).await;
                });
            }
        });

        // 3. Verify HTTP /assets passthrough.
        let mut http = TcpStream::connect(proxy_addr).await.unwrap();
        http.write_all(b"GET /assets/test.txt HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        let mut raw = Vec::new();
        http.read_to_end(&mut raw).await.unwrap();
        assert!(String::from_utf8_lossy(&raw).ends_with("hello"));

        // 4. Verify WS proxy behavior.
        let (mut client, _) =
            tokio_tungstenite::connect_async(format!("ws://{proxy_addr}/ws"))
                .await
                .unwrap();

        // First bundle arrives immediately even while inactive.
        let first_hdr = client.next().await.unwrap().unwrap();
        let first_bin = client.next().await.unwrap().unwrap();
        assert!(first_hdr.into_text().unwrap().contains(r#""version":1"#));
        assert_eq!(first_bin, bin(b"v1"));

        // Nothing else arrives while inactive (build_failed dropped, v2/v3 buffered).
        let timed_out = tokio::time::timeout(
            std::time::Duration::from_millis(80),
            client.next(),
        )
        .await;
        assert!(timed_out.is_err(), "background updates must not be pushed while inactive");

        // Focusing the app flushes only the latest buffered bundle (v3).
        activity.set_active(true);
        let latest_hdr = tokio::time::timeout(std::time::Duration::from_secs(1), client.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let latest_bin = tokio::time::timeout(std::time::Duration::from_secs(1), client.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(latest_hdr.into_text().unwrap().contains(r#""version":3"#));
        assert_eq!(latest_bin, bin(b"v3"));
    }
}
