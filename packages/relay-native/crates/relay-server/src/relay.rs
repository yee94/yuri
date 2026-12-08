use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http::header::{
    CACHE_CONTROL, CONNECTION, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_VERSION,
    UPGRADE,
};
use http::{HeaderMap, Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::upgrade::Upgraded;
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::TcpListener;
use tokio::sync::{Notify, mpsc, oneshot};
use tokio::task::AbortHandle;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Error as WsError;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode as WsCloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role as WsRole, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Message, Utf8Bytes};
use yuri_relay_core::{
    Action, AdmitPrepareOutcome, CloseCode, Direction, FrameDecision, Limits, ParsedRequest,
    RelayEngine, SocketId, TimerKind,
};

use crate::config::RelayConfig;
use crate::http_util::{
    BoxBody, empty_response, extract_pathname, health_response, resolve_client_ip,
};
use crate::now_ms;
use crate::push::PushRelayService;

const WRITE_BATCH_LIMIT: usize = 32;

enum FramePayload {
    Text(Utf8Bytes),
    Binary(Bytes),
}

impl FramePayload {
    fn len(&self) -> usize {
        match self {
            Self::Text(s) => s.len(),
            Self::Binary(b) => b.len(),
        }
    }

    fn into_message(self) -> Message {
        match self {
            Self::Text(s) => Message::Text(s),
            Self::Binary(b) => Message::Binary(b),
        }
    }
}

enum OutboundCmd {
    DataFrame {
        payload: FramePayload,
        direction: Direction,
    },
    ControlText {
        text: String,
        byte_len: usize,
    },
    Ping(Bytes),
    Close {
        code: u16,
        reason: String,
    },
}

struct PauseGate {
    paused: AtomicBool,
    notify: Notify,
}

impl PauseGate {
    fn new() -> Self {
        Self {
            paused: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }

    fn set_paused(&self, paused: bool) {
        let prev = self.paused.swap(paused, Ordering::AcqRel);
        if prev && !paused {
            self.notify.notify_waiters();
        }
    }
}

/// Sticky close gate immune to `Notify::notify_waiters()` missed wakeups.
struct CloseGate {
    closed: AtomicBool,
    notify: Notify,
}

impl CloseGate {
    fn new() -> Self {
        Self {
            closed: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    fn trigger(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            self.notify.notify_waiters();
        }
    }

    async fn wait_closed(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_closed() {
                return;
            }
            notified.await;
            if self.is_closed() {
                return;
            }
        }
    }
}

/// Single-slot coalescing Pong slot (RFC 6455 compliant) preventing unbounded Ping-flood OOM.
struct PongSlot {
    pending: Mutex<Option<Bytes>>,
    notify: Notify,
}

impl PongSlot {
    fn new() -> Self {
        Self {
            pending: Mutex::new(None),
            notify: Notify::new(),
        }
    }

    fn set(&self, payload: Bytes) {
        if let Ok(mut guard) = self.pending.lock() {
            *guard = Some(payload);
        }
        self.notify.notify_one();
    }

    fn take(&self) -> Option<Bytes> {
        self.pending.lock().ok().and_then(|mut g| g.take())
    }
}

struct SocketHandle {
    tx: mpsc::UnboundedSender<OutboundCmd>,
    pause: Arc<PauseGate>,
    alive: Arc<AtomicBool>,
    close_gate: Arc<CloseGate>,
}

struct RawSocketTracker {
    total: usize,
    per_ip: HashMap<IpAddr, usize>,
    max_total: usize,
    max_per_ip: usize,
}

impl RawSocketTracker {
    fn new(max_total: usize, max_per_ip: usize) -> Self {
        Self {
            total: 0,
            per_ip: HashMap::new(),
            max_total,
            max_per_ip,
        }
    }

    fn try_acquire(&mut self, ip: IpAddr) -> bool {
        let ip_count = self.per_ip.get(&ip).copied().unwrap_or(0);
        if self.total >= self.max_total || ip_count >= self.max_per_ip {
            return false;
        }
        self.total += 1;
        *self.per_ip.entry(ip).or_insert(0) += 1;
        true
    }

    fn release(&mut self, ip: IpAddr) {
        self.total = self.total.saturating_sub(1);
        if let Some(count) = self.per_ip.get_mut(&ip) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                self.per_ip.remove(&ip);
            }
        }
    }
}

struct RawSocketGuard {
    tracker: Arc<Mutex<RawSocketTracker>>,
    ip: IpAddr,
}

impl Drop for RawSocketGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.tracker.lock() {
            guard.release(self.ip);
        }
    }
}

struct HubState {
    engine: RelayEngine,
    next_socket_id: u64,
    sockets: HashMap<SocketId, SocketHandle>,
    pre_attach_buffers: HashMap<SocketId, VecDeque<FramePayload>>,
    timers: HashMap<TimerKind, AbortHandle>,
}

pub struct RelayHub {
    limits: Limits,
    trust_proxy: bool,
    running: AtomicBool,
    active_ws_tasks: AtomicUsize,
    idle_notify: Notify,
    state: Mutex<HubState>,
    raw_tracker: Arc<Mutex<RawSocketTracker>>,
    push: Option<Arc<PushRelayService>>,
}

impl RelayHub {
    fn new(
        config: &RelayConfig,
        push: Option<Arc<PushRelayService>>,
    ) -> Result<Arc<Self>, String> {
        let engine = RelayEngine::new(config.path.clone(), config.limits.clone())
            .map_err(|e| format!("Invalid relay engine configuration: {e}"))?;
        let raw_tracker = Arc::new(Mutex::new(RawSocketTracker::new(
            config.limits.max_raw_sockets,
            config.limits.max_raw_sockets_per_ip,
        )));
        Ok(Arc::new(Self {
            limits: config.limits.clone(),
            trust_proxy: config.trust_proxy,
            running: AtomicBool::new(true),
            active_ws_tasks: AtomicUsize::new(0),
            idle_notify: Notify::new(),
            state: Mutex::new(HubState {
                engine,
                next_socket_id: 1,
                sockets: HashMap::new(),
                pre_attach_buffers: HashMap::new(),
                timers: HashMap::new(),
            }),
            raw_tracker,
            push,
        }))
    }

    fn is_running(&self) -> bool {
        self.running.load(Ordering::Acquire)
    }

    fn record_limit(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.engine.record_limit();
        }
    }

    /// Two-stage admission: holds the state mutex only for lightweight parsing/rate-limit/replay
    /// operations while executing CPU-bound P-256 verification lock-free across all cores.
    fn admit_connection(&self, request_url: &str, client_ip: &str) -> Result<ParsedRequest, CloseCode> {
        let now = now_ms();
        let outcome = {
            let mut state = self.state.lock().expect("relay state mutex");
            state.engine.admit_prepare(request_url, client_ip, now)
        }?;
        match outcome {
            AdmitPrepareOutcome::Ready(parsed) => Ok(parsed),
            AdmitPrepareOutcome::NeedsVerify(pending) => {
                let valid = pending.verify();
                let mut state = self.state.lock().expect("relay state mutex");
                state.engine.admit_commit(pending, valid, now_ms())
            }
        }
    }

    fn apply_actions_locked(self: &Arc<Self>, state: &mut HubState, actions: Vec<Action>) {
        for action in actions {
            match action {
                Action::CloseSocket {
                    socket_id,
                    code,
                    reason,
                } => {
                    state.pre_attach_buffers.remove(&socket_id);
                    if let Some(handle) = state.sockets.remove(&socket_id) {
                        let _ = handle.tx.send(OutboundCmd::Close {
                            code: code.as_u16(),
                            reason,
                        });
                        handle.close_gate.trigger();
                    }
                }
                Action::SendControl { socket_id, json } => {
                    if let Some(handle) = state.sockets.get(&socket_id) {
                        let byte_len = json.len();
                        let _ = handle
                            .tx
                            .send(OutboundCmd::ControlText { text: json, byte_len });
                    }
                }
                Action::FlushBufferedToData {
                    client_socket_id,
                    data_socket_id,
                    ..
                } => {
                    if let Some(mut frames) = state.pre_attach_buffers.remove(&client_socket_id)
                        && let Some(data_handle) = state.sockets.get(&data_socket_id)
                    {
                        while let Some(payload) = frames.pop_front() {
                            let _ = data_handle.tx.send(OutboundCmd::DataFrame {
                                payload,
                                direction: Direction::ToData,
                            });
                        }
                    }
                }
                Action::SetSourcePaused { socket_id, paused } => {
                    if let Some(handle) = state.sockets.get(&socket_id) {
                        handle.pause.set_paused(paused);
                    }
                }
                Action::ScheduleTimer { deadline_ms, timer } => {
                    if let Some(prev) = state.timers.remove(&timer) {
                        prev.abort();
                    }
                    let delay_ms = deadline_ms.saturating_sub(now_ms());
                    let hub = Arc::clone(self);
                    let timer_clone = timer.clone();
                    let join = tokio::spawn(async move {
                        if delay_ms > 0 {
                            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                        }
                        hub.on_timer_fired(timer_clone);
                    });
                    state.timers.insert(timer, join.abort_handle());
                }
                Action::CancelTimer { timer } => {
                    if let Some(handle) = state.timers.remove(&timer) {
                        handle.abort();
                    }
                }
            }
        }
    }

    fn on_timer_fired(self: &Arc<Self>, timer: TimerKind) {
        let mut state = self.state.lock().expect("relay state mutex");
        state.timers.remove(&timer);
        let actions = state.engine.on_timer_fired(timer, now_ms());
        self.apply_actions_locked(&mut state, actions);
    }

    fn on_heartbeat_tick(self: &Arc<Self>) {
        let now = now_ms();
        let mut timed_out = Vec::new();
        {
            let mut state = self.state.lock().expect("relay state mutex");
            state.engine.purge_guards(now);
            for (&socket_id, handle) in &state.sockets {
                // Match core.js:325 — paused senders stop reading pongs under backpressure.
                if handle.pause.paused.load(Ordering::Acquire) {
                    handle.alive.store(true, Ordering::Release);
                }
                if handle.alive.swap(false, Ordering::AcqRel) {
                    let _ = handle.tx.send(OutboundCmd::Ping(Bytes::new()));
                } else {
                    timed_out.push(socket_id);
                }
            }
        }

        if timed_out.is_empty() {
            return;
        }
        let mut state = self.state.lock().expect("relay state mutex");
        for socket_id in timed_out {
            let actions = state.engine.on_heartbeat_timeout(socket_id, now);
            self.apply_actions_locked(&mut state, actions);
        }
    }

    fn on_socket_closed(self: &Arc<Self>, socket_id: SocketId) {
        let mut state = self.state.lock().expect("relay state mutex");
        state.pre_attach_buffers.remove(&socket_id);
        state.sockets.remove(&socket_id);
        let actions = state.engine.on_socket_closed(socket_id, now_ms());
        self.apply_actions_locked(&mut state, actions);
    }

    fn on_frame_received(self: &Arc<Self>, socket_id: SocketId, payload: FramePayload) {
        let payload_len = payload.len();
        let mut state = self.state.lock().expect("relay state mutex");
        let decision = state.engine.on_frame_meta(socket_id, payload_len, now_ms());
        match decision {
            FrameDecision::Forward {
                target_socket_id,
                direction,
                pause_source,
            } => {
                if let Some(paused) = pause_source
                    && let Some(src) = state.sockets.get(&socket_id)
                {
                    src.pause.set_paused(paused);
                }
                if let Some(target) = state.sockets.get(&target_socket_id) {
                    let _ = target.tx.send(OutboundCmd::DataFrame { payload, direction });
                }
            }
            FrameDecision::BufferBeforeAttach { pause_source, .. } => {
                if let Some(paused) = pause_source
                    && let Some(src) = state.sockets.get(&socket_id)
                {
                    src.pause.set_paused(paused);
                }
                state
                    .pre_attach_buffers
                    .entry(socket_id)
                    .or_default()
                    .push_back(payload);
            }
            FrameDecision::Reject { actions } => {
                self.apply_actions_locked(&mut state, actions);
            }
            FrameDecision::Ignore => {}
        }
    }

    fn on_frame_oversize(self: &Arc<Self>, socket_id: SocketId) {
        let now = now_ms();
        let oversize_len = self.limits.max_frame_bytes.saturating_add(1);
        let mut state = self.state.lock().expect("relay state mutex");
        let decision = state.engine.on_frame_meta(socket_id, oversize_len, now);
        match decision {
            FrameDecision::Reject { actions } => {
                // Close offending socket with 1009 (Message Too Big) while executing all other actions.
                let adjusted = actions
                    .into_iter()
                    .map(|action| match action {
                        Action::CloseSocket {
                            socket_id: sid, ..
                        } if sid == socket_id => Action::CloseSocket {
                            socket_id: sid,
                            code: CloseCode::TooBig,
                            reason: CloseCode::TooBig.default_reason().to_string(),
                        },
                        other => other,
                    })
                    .collect();
                self.apply_actions_locked(&mut state, adjusted);
                // Always release `accepted_sockets` / `counts.sockets` for the offending socket.
                let cleanup = state.engine.on_socket_closed(socket_id, now);
                self.apply_actions_locked(&mut state, cleanup);
            }
            _ => {
                state.pre_attach_buffers.remove(&socket_id);
                if let Some(handle) = state.sockets.remove(&socket_id) {
                    let _ = handle.tx.send(OutboundCmd::Close {
                        code: CloseCode::TooBig.as_u16(),
                        reason: CloseCode::TooBig.default_reason().to_string(),
                    });
                    handle.close_gate.trigger();
                }
                let actions = state.engine.on_socket_closed(socket_id, now);
                self.apply_actions_locked(&mut state, actions);
            }
        }
    }

    fn on_batch_flushed(
        self: &Arc<Self>,
        socket_id: SocketId,
        data_flushed: &[(Direction, usize)],
        control_flushed: &[usize],
    ) {
        if data_flushed.is_empty() && control_flushed.is_empty() {
            return;
        }
        let mut state = self.state.lock().expect("relay state mutex");
        for &(direction, len) in data_flushed {
            let actions = state.engine.on_frame_flushed(socket_id, direction, len);
            if !actions.is_empty() {
                self.apply_actions_locked(&mut state, actions);
            }
        }
        for &len in control_flushed {
            state.engine.on_control_sent(socket_id, len);
        }
    }

    fn on_data_send_failure(self: &Arc<Self>, socket_id: SocketId) {
        let mut state = self.state.lock().expect("relay state mutex");
        let actions = state.engine.on_send_failure(socket_id, now_ms());
        self.apply_actions_locked(&mut state, actions);
    }

    fn on_control_send_failure(self: &Arc<Self>, socket_id: SocketId) {
        let mut state = self.state.lock().expect("relay state mutex");
        let actions = state.engine.on_control_send_failure(socket_id, now_ms());
        self.apply_actions_locked(&mut state, actions);
    }

    fn dispose(self: &Arc<Self>) {
        self.running.store(false, Ordering::Release);
        let mut state = self.state.lock().expect("relay state mutex");
        for (_, handle) in state.timers.drain() {
            handle.abort();
        }
        let actions = state.engine.dispose();
        self.apply_actions_locked(&mut state, actions);
        for (_, handle) in state.sockets.drain() {
            let _ = handle.tx.send(OutboundCmd::Close {
                code: CloseCode::Away.as_u16(),
                reason: "server stopping".to_string(),
            });
            handle.close_gate.trigger();
        }
        state.pre_attach_buffers.clear();
    }

    async fn wait_idle(&self) {
        loop {
            let notified = self.idle_notify.notified();
            if self.active_ws_tasks.load(Ordering::Acquire) == 0 {
                return;
            }
            notified.await;
            if self.active_ws_tasks.load(Ordering::Acquire) == 0 {
                return;
            }
        }
    }

    async fn accept_and_run(
        self: Arc<Self>,
        ws: WebSocketStream<TokioIo<Upgraded>>,
        parsed: ParsedRequest,
        client_ip: String,
    ) {
        self.active_ws_tasks.fetch_add(1, Ordering::AcqRel);
        struct ActiveWsGuard {
            hub: Arc<RelayHub>,
        }
        impl Drop for ActiveWsGuard {
            fn drop(&mut self) {
                if self.hub.active_ws_tasks.fetch_sub(1, Ordering::AcqRel) == 1 {
                    self.hub.idle_notify.notify_waiters();
                }
            }
        }
        let _active_guard = ActiveWsGuard {
            hub: Arc::clone(&self),
        };

        let (tx, mut rx) = mpsc::unbounded_channel::<OutboundCmd>();
        let pause = Arc::new(PauseGate::new());
        let alive = Arc::new(AtomicBool::new(true));
        let close_gate = Arc::new(CloseGate::new());
        let pong_slot = Arc::new(PongSlot::new());

        let socket_id = {
            let mut state = self.state.lock().expect("relay state mutex");
            let id = SocketId(state.next_socket_id);
            state.next_socket_id += 1;

            state.sockets.insert(
                id,
                SocketHandle {
                    tx: tx.clone(),
                    pause: Arc::clone(&pause),
                    alive: Arc::clone(&alive),
                    close_gate: Arc::clone(&close_gate),
                },
            );

            let mut rng_failed = false;
            let mut rng = || {
                let mut buf = [0u8; 16];
                if getrandom::fill(&mut buf).is_err() {
                    rng_failed = true;
                }
                buf
            };
            let actions = state
                .engine
                .accept_socket(id, parsed, &client_ip, now_ms(), &mut rng);
            if rng_failed {
                let cleanup = state.engine.on_socket_closed(id, now_ms());
                self.apply_actions_locked(&mut state, cleanup);
                if let Some(handle) = state.sockets.remove(&id) {
                    let _ = handle.tx.send(OutboundCmd::Close {
                        code: CloseCode::Limit.as_u16(),
                        reason: "entropy unavailable".to_string(),
                    });
                    handle.close_gate.trigger();
                }
            } else {
                self.apply_actions_locked(&mut state, actions);
            }
            id
        };

        let (mut ws_write, mut ws_read) = ws.split();
        let close_deadline = Duration::from_millis(self.limits.close_deadline_ms);

        // Writer task: drains outbound commands + coalesced Pong slot with opportunistic batching.
        let hub_writer = Arc::clone(&self);
        let writer_close_gate = Arc::clone(&close_gate);
        let writer_pong_slot = Arc::clone(&pong_slot);
        let writer_handle = tokio::spawn(async move {
            let mut data_flushed: Vec<(Direction, usize)> = Vec::with_capacity(WRITE_BATCH_LIMIT);
            let mut control_flushed: Vec<usize> = Vec::with_capacity(8);

            loop {
                data_flushed.clear();
                control_flushed.clear();

                let mut pending = VecDeque::with_capacity(8);
                let mut pong_to_send = writer_pong_slot.take();

                if pong_to_send.is_none() {
                    tokio::select! {
                        biased;
                        maybe_cmd = rx.recv() => {
                            let Some(first) = maybe_cmd else { break; };
                            pending.push_back(first);
                        }
                        _ = writer_pong_slot.notify.notified() => {
                            pong_to_send = writer_pong_slot.take();
                            if pong_to_send.is_none() {
                                continue;
                            }
                        }
                    }
                }

                while pending.len() < WRITE_BATCH_LIMIT {
                    match rx.try_recv() {
                        Ok(cmd) => pending.push_back(cmd),
                        Err(_) => break,
                    }
                }
                if pong_to_send.is_none() {
                    pong_to_send = writer_pong_slot.take();
                }

                let mut closing = false;
                let mut had_data_err = false;
                let mut had_control_err = false;

                if let Some(pong_bytes) = pong_to_send
                    && ws_write.feed(Message::Pong(pong_bytes)).await.is_err()
                {
                    break;
                }

                while let Some(cmd) = pending.pop_front() {
                    match cmd {
                        OutboundCmd::DataFrame { payload, direction } => {
                            let len = payload.len();
                            if ws_write.feed(payload.into_message()).await.is_err() {
                                had_data_err = true;
                                break;
                            }
                            data_flushed.push((direction, len));
                        }
                        OutboundCmd::ControlText { text, byte_len } => {
                            if ws_write.feed(Message::Text(text.into())).await.is_err() {
                                had_control_err = true;
                                break;
                            }
                            control_flushed.push(byte_len);
                        }
                        OutboundCmd::Ping(bytes) => {
                            if ws_write.feed(Message::Ping(bytes)).await.is_err() {
                                break;
                            }
                        }
                        OutboundCmd::Close { code, reason } => {
                            let frame = CloseFrame {
                                code: WsCloseCode::from(code),
                                reason: reason.into(),
                            };
                            let _ = ws_write.feed(Message::Close(Some(frame))).await;
                            closing = true;
                            break;
                        }
                    }
                }

                if had_data_err {
                    hub_writer.on_data_send_failure(socket_id);
                    break;
                }
                if had_control_err {
                    hub_writer.on_control_send_failure(socket_id);
                    break;
                }

                if ws_write.flush().await.is_err() {
                    if !data_flushed.is_empty() {
                        hub_writer.on_data_send_failure(socket_id);
                    } else if !control_flushed.is_empty() {
                        hub_writer.on_control_send_failure(socket_id);
                    }
                    break;
                }

                hub_writer.on_batch_flushed(socket_id, &data_flushed, &control_flushed);

                if closing {
                    let _ = tokio::time::timeout(close_deadline, ws_write.close()).await;
                    writer_close_gate.trigger();
                    break;
                }
            }
            writer_close_gate.trigger();
        });

        // Reader loop: pauses pulling from the TCP socket whenever backpressure is active.
        let mut oversize = false;
        let mut consecutive_reads: usize = 0;
        'read: loop {
            if close_gate.is_closed() {
                break;
            }
            while pause.paused.load(Ordering::Acquire) {
                tokio::select! {
                    biased;
                    _ = close_gate.wait_closed() => break 'read,
                    _ = pause.notify.notified() => {}
                }
            }
            if close_gate.is_closed() {
                break;
            }

            let next_item = tokio::select! {
                biased;
                _ = close_gate.wait_closed() => break 'read,
                item = ws_read.next() => item,
            };

            let Some(msg_res) = next_item else {
                break;
            };

            match msg_res {
                Ok(Message::Text(text)) => {
                    alive.store(true, Ordering::Relaxed);
                    self.on_frame_received(socket_id, FramePayload::Text(text));
                }
                Ok(Message::Binary(bin)) => {
                    alive.store(true, Ordering::Relaxed);
                    self.on_frame_received(socket_id, FramePayload::Binary(bin));
                }
                Ok(Message::Ping(payload)) => {
                    alive.store(true, Ordering::Relaxed);
                    pong_slot.set(payload);
                }
                Ok(Message::Pong(_)) => {
                    alive.store(true, Ordering::Relaxed);
                }
                Ok(Message::Close(_)) => {
                    break;
                }
                Ok(Message::Frame(_)) => {}
                Err(WsError::Capacity(_)) => {
                    oversize = true;
                    break;
                }
                Err(_) => {
                    break;
                }
            }

            consecutive_reads += 1;
            if consecutive_reads >= 32 {
                consecutive_reads = 0;
                tokio::task::consume_budget().await;
            }
        }

        if oversize {
            self.on_frame_oversize(socket_id);
        } else {
            self.on_socket_closed(socket_id);
        }

        drop(tx);
        if tokio::time::timeout(close_deadline, writer_handle).await.is_err() {
            // Bound shutdown teardown to `close_deadline` to match `socket.terminate()`.
        }
    }

    async fn handle_http_request(
        self: &Arc<Self>,
        req: Request<Incoming>,
        peer_ip: IpAddr,
        raw_guard: Arc<Mutex<Option<RawSocketGuard>>>,
    ) -> Response<BoxBody> {
        // 1) WebSocket upgrade path
        if is_websocket_upgrade(&req) {
            return self.handle_ws_upgrade(req, peer_ip, raw_guard);
        }

        // 2) Combined Push Relay path (/v1/push/*)
        let pathname = extract_pathname(req.uri());
        if let Some(ref push) = self.push
            && pathname.starts_with("/v1/push/")
        {
            return push.handle_request(req, peer_ip).await;
        }

        // 3) Health endpoints (/healthz, /readyz)
        let method = req.method();
        let healthy = pathname == "/healthz";
        let ready = pathname == "/readyz" && self.is_running();
        if (healthy || ready) && (method == Method::GET || method == Method::HEAD) {
            return health_response(method);
        }

        empty_response(StatusCode::NOT_FOUND)
    }

    fn handle_ws_upgrade(
        self: &Arc<Self>,
        req: Request<Incoming>,
        peer_ip: IpAddr,
        raw_guard: Arc<Mutex<Option<RawSocketGuard>>>,
    ) -> Response<BoxBody> {
        let ws_version = req
            .headers()
            .get(SEC_WEBSOCKET_VERSION)
            .and_then(|v| v.to_str().ok())
            .map(str::trim);
        if ws_version != Some("13") {
            return Response::builder()
                .status(StatusCode::UPGRADE_REQUIRED)
                .header(CACHE_CONTROL, "no-store")
                .header(SEC_WEBSOCKET_VERSION, "13")
                .body(http_body_util::Full::new(Bytes::new()))
                .expect("valid 426 Upgrade Required response");
        }

        let Some(ws_key) = req
            .headers()
            .get(SEC_WEBSOCKET_KEY)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        else {
            return empty_response(StatusCode::BAD_REQUEST);
        };

        let client_ip = resolve_client_ip(req.headers(), peer_ip, self.trust_proxy);
        let request_url = req.uri().to_string();
        let admission = self.admit_connection(&request_url, &client_ip);

        let accept_key = derive_accept_key(ws_key.as_bytes());
        let on_upgrade = hyper::upgrade::on(req);
        let hub = Arc::clone(self);
        let max_frame_bytes = self.limits.max_frame_bytes;
        let close_deadline = Duration::from_millis(self.limits.close_deadline_ms);
        let transferred_guard = raw_guard.lock().ok().and_then(|mut g| g.take());

        tokio::spawn(async move {
            let _raw_guard = transferred_guard;
            let Ok(upgraded) = on_upgrade.await else {
                return;
            };
            let mut ws_cfg = WebSocketConfig::default();
            ws_cfg.max_message_size = Some(max_frame_bytes);
            ws_cfg.max_frame_size = Some(max_frame_bytes);
            ws_cfg.write_buffer_size = 64 * 1024;
            ws_cfg.max_write_buffer_size = 512 * 1024;

            let mut ws = WebSocketStream::from_raw_socket(
                TokioIo::new(upgraded),
                WsRole::Server,
                Some(ws_cfg),
            )
            .await;

            match admission {
                Err(code) => {
                    let frame = CloseFrame {
                        code: WsCloseCode::from(code.as_u16()),
                        reason: code.default_reason().into(),
                    };
                    let _ = ws.send(Message::Close(Some(frame))).await;
                    let _ = tokio::time::timeout(close_deadline, ws.close(None)).await;
                }
                Ok(parsed) => {
                    hub.accept_and_run(ws, parsed, client_ip).await;
                }
            }
        });

        Response::builder()
            .status(StatusCode::SWITCHING_PROTOCOLS)
            .header(UPGRADE, "websocket")
            .header(CONNECTION, "Upgrade")
            .header(SEC_WEBSOCKET_ACCEPT, accept_key)
            .body(http_body_util::Full::new(Bytes::new()))
            .expect("valid 101 Switching Protocols response")
    }
}

fn header_contains_token(headers: &HeaderMap, name: http::header::HeaderName, token: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|val| {
            val.split(',')
                .any(|part| part.trim().eq_ignore_ascii_case(token))
        })
}

fn is_websocket_upgrade(req: &Request<Incoming>) -> bool {
    req.method() == Method::GET
        && header_contains_token(req.headers(), UPGRADE, "websocket")
        && header_contains_token(req.headers(), CONNECTION, "upgrade")
        && req.headers().contains_key(SEC_WEBSOCKET_KEY)
}

pub struct BoundRelayServer {
    pub local_addr: SocketAddr,
    listener: TcpListener,
    hub: Arc<RelayHub>,
}

impl BoundRelayServer {
    pub async fn bind(
        config: &RelayConfig,
        push: Option<Arc<PushRelayService>>,
    ) -> Result<Self, String> {
        let hub = RelayHub::new(config, push)?;
        let listener = TcpListener::bind((config.host.as_str(), config.port))
            .await
            .map_err(|e| format!("Failed to bind {}:{}: {e}", config.host, config.port))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("Failed to read bound address: {e}"))?;
        Ok(Self {
            local_addr,
            listener,
            hub,
        })
    }

    pub async fn serve(self, mut shutdown_rx: oneshot::Receiver<()>) {
        let heartbeat_hub = Arc::clone(&self.hub);
        let heartbeat_interval = Duration::from_millis(self.hub.limits.heartbeat_ms);
        let heartbeat_task = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(heartbeat_interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                heartbeat_hub.on_heartbeat_tick();
            }
        });

        let handshake_timeout = Duration::from_millis(self.hub.limits.handshake_ms);

        loop {
            tokio::select! {
                _ = &mut shutdown_rx => {
                    break;
                }
                accept_res = self.listener.accept() => {
                    let (stream, peer_addr) = match accept_res {
                        Ok(pair) => pair,
                        Err(_) => continue,
                    };
                    let peer_ip = peer_addr.ip();

                    let admitted_raw = {
                        let mut tracker = self.hub.raw_tracker.lock().expect("raw tracker mutex");
                        tracker.try_acquire(peer_ip)
                    };
                    if !admitted_raw {
                        self.hub.record_limit();
                        drop(stream);
                        continue;
                    }

                    let _ = stream.set_nodelay(true);
                    let raw_guard = RawSocketGuard {
                        tracker: Arc::clone(&self.hub.raw_tracker),
                        ip: peer_ip,
                    };
                    let hub = Arc::clone(&self.hub);

                    tokio::spawn(async move {
                        let raw_guard = Arc::new(Mutex::new(Some(raw_guard)));
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |req| {
                            let hub = Arc::clone(&hub);
                            let raw_guard = Arc::clone(&raw_guard);
                            async move {
                                Ok::<_, Infallible>(
                                    hub.handle_http_request(req, peer_ip, raw_guard).await,
                                )
                            }
                        });
                        let _ = http1::Builder::new()
                            .timer(TokioTimer::new())
                            .header_read_timeout(handshake_timeout)
                            .serve_connection(io, svc)
                            .with_upgrades()
                            .await;
                    });
                }
            }
        }

        heartbeat_task.abort();
        if let Some(ref push) = self.hub.push {
            push.shutdown().await;
        }
        self.hub.dispose();
        let drain_deadline = Duration::from_millis(self.hub.limits.close_deadline_ms.min(1_000));
        let _ = tokio::time::timeout(drain_deadline, self.hub.wait_idle()).await;
    }
}
