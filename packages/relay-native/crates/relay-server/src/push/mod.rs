pub mod apns;
pub mod store;

use std::collections::HashSet;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::BytesMut;
use futures_util::future::join_all;
use http::{Method, Request, Response, StatusCode};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::Serialize;
use serde_json::Value;
use tokio::net::TcpListener;
use tokio::sync::{Notify, Semaphore};
use yuri_relay_core::{
    LiveActivityEvent, PushLimits, PushReplayGuard, SlidingWindowLimiter,
    build_live_activity_payload, derive_server_id, live_activity_sign_message,
    register_sign_message, send_sign_message, unregister_live_activity_sign_message,
    validate_live_activity_body, validate_live_activity_register_body, validate_register_body,
    validate_send_body, verify_p1363,
};

use crate::config::PushRelayConfig;
use crate::http_util::{
    BoxBody, empty_response, extract_pathname, health_response, json_raw_response, json_response,
    resolve_client_ip,
};
use crate::now_ms;
use crate::push::apns::{ApnsProvider, ApnsSendInput};
use crate::push::store::{TokenRecord, TokenStore};

const WINDOW_MS: u64 = 60_000;
const BODY_TIMEOUT: Duration = Duration::from_secs(5);
const MUTATION_TIMEOUT: Duration = Duration::from_secs(2);
const STOP_DEADLINE: Duration = Duration::from_millis(5_500);

#[derive(Serialize)]
struct ErrorBody {
    error: &'static str,
}

#[derive(Serialize)]
struct SendItemResult {
    token: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    drop: Option<bool>,
}

#[derive(Serialize)]
struct SendResultsBody {
    results: Vec<SendItemResult>,
}

struct GuardState {
    replay: PushReplayGuard,
    register_ip_limit: SlidingWindowLimiter,
    send_ip_limit: SlidingWindowLimiter,
    send_server_limit: SlidingWindowLimiter,
}

pub struct PushRelayService {
    claim_health_endpoints: bool,
    trust_proxy: bool,
    limits: PushLimits,
    allowed_bundle_ids: HashSet<String>,
    default_bundle_id: String,
    store: TokenStore,
    apns: ApnsProvider,
    guards: Mutex<GuardState>,
    running: AtomicBool,
    active_http: AtomicUsize,
    idle_notify: Notify,
    in_flight: Semaphore,
    in_flight_waiters: AtomicUsize,
    mutation_lock: tokio::sync::Mutex<()>,
    pending_mutations: AtomicUsize,
}

impl PushRelayService {
    pub fn new(config: &PushRelayConfig, claim_health_endpoints: bool) -> Result<Arc<Self>, String> {
        let store = TokenStore::open(&config.database_path, config.limits.max_tokens)?;
        let apns = ApnsProvider::new(&config.apns)?;
        let limits = config.limits.clone();
        let allowed_bundle_ids = config.apns.allowed_bundle_ids();
        let default_bundle_id = config.apns.primary.bundle_id.clone();

        let guards = GuardState {
            replay: PushReplayGuard::new(limits.replay_ms, limits.max_replay_entries),
            register_ip_limit: SlidingWindowLimiter::new(
                WINDOW_MS,
                limits.register_limit_per_minute,
                limits.max_rate_limit_entries,
            ),
            send_ip_limit: SlidingWindowLimiter::new(
                WINDOW_MS,
                limits.send_limit_per_minute,
                limits.max_rate_limit_entries,
            ),
            send_server_limit: SlidingWindowLimiter::new(
                WINDOW_MS,
                limits.server_send_limit_per_minute,
                limits.max_rate_limit_entries,
            ),
        };

        Ok(Arc::new(Self {
            claim_health_endpoints,
            trust_proxy: config.trust_proxy,
            in_flight: Semaphore::new(limits.max_in_flight),
            in_flight_waiters: AtomicUsize::new(0),
            limits,
            allowed_bundle_ids,
            default_bundle_id,
            store,
            apns,
            guards: Mutex::new(guards),
            running: AtomicBool::new(true),
            active_http: AtomicUsize::new(0),
            idle_notify: Notify::new(),
            mutation_lock: tokio::sync::Mutex::new(()),
            pending_mutations: AtomicUsize::new(0),
        }))
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::Acquire)
    }

    async fn acquire_in_flight(&self) -> Option<tokio::sync::SemaphorePermit<'_>> {
        if !self.is_running() {
            return None;
        }
        if let Ok(permit) = self.in_flight.try_acquire() {
            return Some(permit);
        }
        let queued = self.in_flight_waiters.fetch_add(1, Ordering::AcqRel);
        if queued >= self.limits.max_in_flight {
            self.in_flight_waiters.fetch_sub(1, Ordering::AcqRel);
            return None;
        }
        let _waiter_guard = MutationCounterGuard {
            counter: &self.in_flight_waiters,
        };
        self.in_flight.acquire().await.ok()
    }

    pub async fn shutdown(&self) {
        if !self.running.swap(false, Ordering::AcqRel) {
            return;
        }
        self.in_flight.close();

        {
            let mut g = self.guards.lock().expect("guards mutex");
            g.replay.clear();
            g.register_ip_limit.clear();
            g.send_ip_limit.clear();
            g.send_server_limit.clear();
        }

        let _ = tokio::time::timeout(STOP_DEADLINE, async {
            while self.active_http.load(Ordering::Acquire) > 0 {
                self.idle_notify.notified().await;
            }
        })
        .await;

        self.store.close().await;
    }

    pub async fn handle_request(
        self: &Arc<Self>,
        req: Request<Incoming>,
        peer_ip: IpAddr,
    ) -> Response<BoxBody> {
        let method = req.method().clone();
        let pathname = extract_pathname(req.uri()).to_string();

        if self.claim_health_endpoints {
            let healthy = pathname == "/healthz";
            let ready = pathname == "/readyz" && self.is_running();
            if (healthy || ready) && (method == Method::GET || method == Method::HEAD) {
                return health_response(&method);
            }
        }

        let route = match pathname.as_str() {
            "/v1/push/register-token" => PushRoute::Register,
            "/v1/push/register-live-activity-token" => PushRoute::RegisterLive,
            "/v1/push/unregister-live-activity-token" => PushRoute::UnregisterLive,
            "/v1/push/send" => PushRoute::Send,
            "/v1/push/live-activity" => PushRoute::LiveActivity,
            _ => return empty_response(StatusCode::NOT_FOUND),
        };

        if method != Method::POST || !self.is_running() {
            return empty_response(StatusCode::NOT_FOUND);
        }

        let ip = resolve_client_ip(req.headers(), peer_ip, self.trust_proxy);
        let now = now_ms();
        {
            let mut guards = self.guards.lock().expect("guards mutex");
            let allowed = match route {
                PushRoute::Register | PushRoute::RegisterLive | PushRoute::UnregisterLive => {
                    guards.register_ip_limit.allow(&ip, now)
                }
                PushRoute::Send | PushRoute::LiveActivity => guards.send_ip_limit.allow(&ip, now),
            };
            if !allowed {
                return error_resp(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
            }
        }

        let max_http = self.limits.max_in_flight.saturating_mul(2);
        let prev = self.active_http.fetch_add(1, Ordering::AcqRel);
        if prev >= max_http {
            self.active_http.fetch_sub(1, Ordering::AcqRel);
            if self.active_http.load(Ordering::Acquire) == 0 {
                self.idle_notify.notify_waiters();
            }
            return error_resp(StatusCode::SERVICE_UNAVAILABLE, "busy");
        }
        let _http_guard = HttpWorkGuard {
            service: Arc::clone(self),
        };

        let body_bytes = match read_body_limited(req, self.limits.json_body_bytes).await {
            Ok(bytes) => bytes,
            Err(ReadBodyError::TooLarge) => {
                return error_resp(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large");
            }
            Err(ReadBodyError::Failed) => {
                return error_resp(StatusCode::INTERNAL_SERVER_ERROR, "internal");
            }
        };

        let value: Value = match serde_json::from_slice(&body_bytes) {
            Ok(v) => v,
            Err(_) => return error_resp(StatusCode::BAD_REQUEST, "invalid_request"),
        };

        if !self.is_running() {
            return error_resp(StatusCode::SERVICE_UNAVAILABLE, "unavailable");
        }

        match route {
            PushRoute::Register => {
                let parsed = match validate_register_body(&value) {
                    Ok(v) => v,
                    Err(err) => return error_resp(StatusCode::BAD_REQUEST, err.code()),
                };
                self.handle_register(
                    parsed.token,
                    parsed.platform,
                    None,
                    parsed.bundle_id,
                    parsed.public_key_jwk,
                    parsed.ts,
                    parsed.sig,
                    parsed.sig_b64url,
                )
                .await
            }
            PushRoute::RegisterLive => {
                let parsed = match validate_live_activity_register_body(&value) {
                    Ok(v) => v,
                    Err(err) => return error_resp(StatusCode::BAD_REQUEST, err.code()),
                };
                self.handle_register(
                    parsed.token,
                    parsed.platform,
                    Some(parsed.kind),
                    parsed.bundle_id,
                    parsed.public_key_jwk,
                    parsed.ts,
                    parsed.sig,
                    parsed.sig_b64url,
                )
                .await
            }
            PushRoute::UnregisterLive => {
                let parsed = match validate_live_activity_register_body(&value) {
                    Ok(v) => v,
                    Err(err) => return error_resp(StatusCode::BAD_REQUEST, err.code()),
                };
                self.handle_unregister_live(parsed).await
            }
            PushRoute::Send => {
                let parsed = match validate_send_body(&value) {
                    Ok(v) => v,
                    Err(err) => return error_resp(StatusCode::BAD_REQUEST, err.code()),
                };
                self.handle_send(parsed).await
            }
            PushRoute::LiveActivity => {
                let parsed = match validate_live_activity_body(&value) {
                    Ok(v) => v,
                    Err(err) => return error_resp(StatusCode::BAD_REQUEST, err.code()),
                };
                self.handle_live_activity(parsed).await
            }
        }
    }

    fn authenticate(
        &self,
        jwk: &yuri_relay_core::PublicJwk,
        message: &str,
        sig: &[u8; 64],
        ts: i64,
        now: u64,
    ) -> Option<&'static str> {
        let diff = (now as i128).abs_diff(ts as i128);
        if diff > self.limits.timestamp_skew_ms as u128 {
            return Some("timestamp");
        }
        if !verify_p1363(message.as_bytes(), jwk, sig) {
            return Some("invalid_signature");
        }
        None
    }

    async fn acquire_mutation_guard(&self) -> Result<(MutationCounterGuard<'_>, tokio::sync::MutexGuard<'_, ()>), Response<BoxBody>> {
        let prev = self.pending_mutations.fetch_add(1, Ordering::AcqRel);
        let counter_guard = MutationCounterGuard {
            counter: &self.pending_mutations,
        };
        if prev >= self.limits.max_in_flight {
            return Err(error_resp(StatusCode::SERVICE_UNAVAILABLE, "busy"));
        }
        let lock = tokio::time::timeout(MUTATION_TIMEOUT, self.mutation_lock.lock())
            .await
            .map_err(|_| error_resp(StatusCode::SERVICE_UNAVAILABLE, "busy"))?;
        if !self.is_running() {
            return Err(error_resp(StatusCode::SERVICE_UNAVAILABLE, "busy"));
        }
        Ok((counter_guard, lock))
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_register(
        &self,
        token: String,
        platform: &'static str,
        kind: Option<&'static str>,
        bundle_id: Option<String>,
        jwk: yuri_relay_core::PublicJwk,
        ts: i64,
        sig: [u8; 64],
        sig_b64url: String,
    ) -> Response<BoxBody> {
        let _mut_guard = match self.acquire_mutation_guard().await {
            Ok(g) => g,
            Err(resp) => return resp,
        };

        let now = now_ms();
        let message = register_sign_message(ts, &token, platform, kind, bundle_id.as_deref());
        if let Some(err) = self.authenticate(&jwk, &message, &sig, ts, now) {
            return error_resp(StatusCode::UNAUTHORIZED, err);
        }

        let server_id = derive_server_id(&jwk);
        let prefix = if kind.is_some() {
            "register-live-activity"
        } else {
            "register"
        };
        let replay_key = format!("{prefix}.{server_id}.{ts}.{sig_b64url}");

        {
            let mut guards = self.guards.lock().expect("guards mutex");
            if guards.replay.has(&replay_key, now) {
                return ok_true_resp();
            }
        }

        if let Some(ref bid) = bundle_id
            && !self.allowed_bundle_ids.contains(bid)
        {
            return error_resp(StatusCode::BAD_REQUEST, "unsupported_app");
        }

        let existing = self.store.get(&token);
        let resolved_bundle_id = bundle_id.or_else(|| existing.as_ref().and_then(|e| e.bundle_id.clone()));

        if let Some(ref ex) = existing
            && let Some(ref existing_bid) = ex.bundle_id
            && resolved_bundle_id.as_deref() != Some(existing_bid.as_str())
        {
            return error_resp(StatusCode::CONFLICT, "app_mismatch");
        }

        if existing.is_none() && self.store.count() >= self.limits.max_tokens {
            return error_resp(StatusCode::TOO_MANY_REQUESTS, "token_limit");
        }

        {
            let mut guards = self.guards.lock().expect("guards mutex");
            if !guards.replay.remember(replay_key.clone(), now) {
                return error_resp(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
            }
        }

        let record = TokenRecord {
            server_id,
            platform: platform.to_string(),
            updated_at: now as i64,
            bundle_id: resolved_bundle_id,
        };

        if self.store.upsert(token, record).await.is_err() {
            let mut guards = self.guards.lock().expect("guards mutex");
            guards.replay.forget(&replay_key);
            return error_resp(StatusCode::SERVICE_UNAVAILABLE, "unavailable");
        }

        ok_true_resp()
    }

    async fn handle_unregister_live(
        &self,
        parsed: yuri_relay_core::ValidatedLiveActivityRegister,
    ) -> Response<BoxBody> {
        let _mut_guard = match self.acquire_mutation_guard().await {
            Ok(g) => g,
            Err(resp) => return resp,
        };

        let now = now_ms();
        let message = unregister_live_activity_sign_message(
            parsed.ts,
            &parsed.token,
            parsed.platform,
            parsed.kind,
        );
        if let Some(err) = self.authenticate(&parsed.public_key_jwk, &message, &parsed.sig, parsed.ts, now) {
            return error_resp(StatusCode::UNAUTHORIZED, err);
        }

        let server_id = derive_server_id(&parsed.public_key_jwk);
        let replay_key = format!(
            "unregister-live-activity.{server_id}.{}.{}",
            parsed.ts, parsed.sig_b64url
        );

        {
            let mut guards = self.guards.lock().expect("guards mutex");
            if guards.replay.has(&replay_key, now) {
                return ok_true_resp();
            }
        }

        let existing = self.store.get(&parsed.token);
        if let Some(ref ex) = existing
            && ex.server_id != server_id
        {
            return error_resp(StatusCode::UNAUTHORIZED, "invalid_signature");
        }

        {
            let mut guards = self.guards.lock().expect("guards mutex");
            if !guards.replay.remember(replay_key.clone(), now) {
                return error_resp(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
            }
        }

        if let Some(ex) = existing
            && self.store.delete_if_match(&parsed.token, &ex).await.is_err()
        {
            let mut guards = self.guards.lock().expect("guards mutex");
            guards.replay.forget(&replay_key);
            return error_resp(StatusCode::SERVICE_UNAVAILABLE, "unavailable");
        }

        ok_true_resp()
    }

    async fn handle_send(
        self: &Arc<Self>,
        parsed: yuri_relay_core::ValidatedSend,
    ) -> Response<BoxBody> {
        let now = now_ms();
        let message = send_sign_message(parsed.ts, &parsed.tokens, &parsed.title);
        if let Some(err) = self.authenticate(&parsed.public_key_jwk, &message, &parsed.sig, parsed.ts, now) {
            return error_resp(StatusCode::UNAUTHORIZED, err);
        }

        let server_id = derive_server_id(&parsed.public_key_jwk);
        let replay_key = format!("send.{server_id}.{}.{}", parsed.ts, parsed.sig_b64url);

        {
            let mut guards = self.guards.lock().expect("guards mutex");
            if guards.replay.has(&replay_key, now) {
                return error_resp(StatusCode::UNAUTHORIZED, "replay");
            }
            if !guards.replay.remember(replay_key, now) {
                return error_resp(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
            }
            if !guards.send_server_limit.allow(&server_id, now) {
                return error_resp(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
            }
        }

        let payload = Arc::new(parsed.payload);
        let collapse_id = Arc::new(parsed.collapse_id);
        let env = parsed.env;
        let server_id = Arc::new(server_id);

        let futs = parsed.unique_tokens.into_iter().map(|token| {
            let service = Arc::clone(self);
            let payload = Arc::clone(&payload);
            let collapse_id = Arc::clone(&collapse_id);
            let server_id = Arc::clone(&server_id);
            async move {
                let Some(binding) = service.store.get(&token) else {
                    return SendItemResult {
                        token,
                        ok: false,
                        drop: None,
                    };
                };
                if binding.server_id != *server_id {
                    return SendItemResult {
                        token,
                        ok: false,
                        drop: None,
                    };
                }
                let Some(_permit) = service.acquire_in_flight().await else {
                    return SendItemResult {
                        token,
                        ok: false,
                        drop: None,
                    };
                };
                let bundle_id = binding
                    .bundle_id
                    .as_deref()
                    .unwrap_or(&service.default_bundle_id);
                let outcome = service
                    .apns
                    .send(ApnsSendInput {
                        token: &token,
                        bundle_id,
                        env,
                        payload: &payload,
                        collapse_id: collapse_id.as_deref(),
                        is_live_activity: false,
                    })
                    .await;
                if outcome.drop {
                    let _ = service.store.delete_if_match(&token, &binding).await;
                    return SendItemResult {
                        token,
                        ok: false,
                        drop: Some(true),
                    };
                }
                SendItemResult {
                    token,
                    ok: outcome.ok,
                    drop: None,
                }
            }
        });

        let results = join_all(futs).await;
        json_response(StatusCode::OK, &SendResultsBody { results }, &Method::POST)
    }

    async fn handle_live_activity(
        self: &Arc<Self>,
        parsed: yuri_relay_core::ValidatedLiveActivity,
    ) -> Response<BoxBody> {
        let now = now_ms();
        let message = live_activity_sign_message(
            parsed.ts,
            &parsed.tokens,
            parsed.event,
            &parsed.content_state,
            parsed.dismissal_date,
            parsed.stale_date,
        );
        if let Some(err) = self.authenticate(&parsed.public_key_jwk, &message, &parsed.sig, parsed.ts, now) {
            return error_resp(StatusCode::UNAUTHORIZED, err);
        }

        let server_id = derive_server_id(&parsed.public_key_jwk);
        let replay_key = format!(
            "live-activity.{server_id}.{}.{}",
            parsed.ts, parsed.sig_b64url
        );

        {
            let mut guards = self.guards.lock().expect("guards mutex");
            if guards.replay.has(&replay_key, now) {
                return error_resp(StatusCode::UNAUTHORIZED, "replay");
            }
            if !guards.replay.remember(replay_key, now) {
                return error_resp(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
            }
            if !guards.send_server_limit.allow(&server_id, now) {
                return error_resp(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
            }
        }

        let payload = Arc::new(build_live_activity_payload(
            parsed.event,
            &parsed.content_state,
            parsed.dismissal_date,
            parsed.stale_date,
            (now / 1000) as i64,
        ));
        let event = parsed.event;
        let env = parsed.env;
        let server_id = Arc::new(server_id);

        let futs = parsed.unique_tokens.into_iter().map(|token| {
            let service = Arc::clone(self);
            let payload = Arc::clone(&payload);
            let server_id = Arc::clone(&server_id);
            async move {
                let Some(binding) = service.store.get(&token) else {
                    return SendItemResult {
                        token,
                        ok: false,
                        drop: None,
                    };
                };
                if binding.server_id != *server_id {
                    return SendItemResult {
                        token,
                        ok: false,
                        drop: None,
                    };
                }
                let Some(_permit) = service.acquire_in_flight().await else {
                    return SendItemResult {
                        token,
                        ok: false,
                        drop: None,
                    };
                };
                let bundle_id = binding
                    .bundle_id
                    .as_deref()
                    .unwrap_or(&service.default_bundle_id);
                let outcome = service
                    .apns
                    .send(ApnsSendInput {
                        token: &token,
                        bundle_id,
                        env,
                        payload: &payload,
                        collapse_id: None,
                        is_live_activity: true,
                    })
                    .await;
                if outcome.drop {
                    let _ = service.store.delete_if_match(&token, &binding).await;
                    return SendItemResult {
                        token,
                        ok: false,
                        drop: Some(true),
                    };
                }
                if outcome.ok && event == LiveActivityEvent::End {
                    let _ = service.store.delete_if_match(&token, &binding).await;
                }
                SendItemResult {
                    token,
                    ok: outcome.ok,
                    drop: None,
                }
            }
        });

        let results = join_all(futs).await;
        json_response(StatusCode::OK, &SendResultsBody { results }, &Method::POST)
    }
}

#[derive(Clone, Copy)]
enum PushRoute {
    Register,
    RegisterLive,
    UnregisterLive,
    Send,
    LiveActivity,
}

struct HttpWorkGuard {
    service: Arc<PushRelayService>,
}

impl Drop for HttpWorkGuard {
    fn drop(&mut self) {
        if self.service.active_http.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.service.idle_notify.notify_waiters();
        }
    }
}

struct MutationCounterGuard<'a> {
    counter: &'a AtomicUsize,
}

impl Drop for MutationCounterGuard<'_> {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

enum ReadBodyError {
    TooLarge,
    Failed,
}

async fn read_body_limited(
    req: Request<Incoming>,
    max_bytes: usize,
) -> Result<bytes::Bytes, ReadBodyError> {
    if let Some(cl) = req
        .headers()
        .get(http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        && cl > max_bytes as u64
    {
        return Err(ReadBodyError::TooLarge);
    }

    let mut body = req.into_body();
    let mut buf = BytesMut::new();

    let read_fut = async {
        while let Some(frame_res) = body.frame().await {
            let frame = frame_res.map_err(|_| ReadBodyError::Failed)?;
            if let Ok(data) = frame.into_data() {
                if buf.len().saturating_add(data.len()) > max_bytes {
                    return Err(ReadBodyError::TooLarge);
                }
                buf.extend_from_slice(&data);
            }
        }
        Ok(buf.freeze())
    };

    tokio::time::timeout(BODY_TIMEOUT, read_fut)
        .await
        .map_err(|_| ReadBodyError::Failed)?
}

fn error_resp(status: StatusCode, code: &'static str) -> Response<BoxBody> {
    json_response(status, &ErrorBody { error: code }, &Method::POST)
}

fn ok_true_resp() -> Response<BoxBody> {
    json_raw_response(StatusCode::OK, br#"{"ok":true}"#, &Method::POST)
}

pub struct BoundPushServer {
    pub local_addr: SocketAddr,
    listener: TcpListener,
    service: Arc<PushRelayService>,
}

impl BoundPushServer {
    pub async fn bind(config: &PushRelayConfig) -> Result<Self, String> {
        let service = PushRelayService::new(config, true)?;
        let listener = TcpListener::bind((config.host.as_str(), config.port))
            .await
            .map_err(|e| format!("Failed to bind {}:{}: {e}", config.host, config.port))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("Failed to read bound address: {e}"))?;
        Ok(Self {
            local_addr,
            listener,
            service,
        })
    }

    pub async fn serve(self, mut shutdown_rx: tokio::sync::oneshot::Receiver<()>) {
        let max_tcp_connections = self.service.limits.max_in_flight.saturating_mul(8).max(256);
        let tcp_slots = Arc::new(Semaphore::new(max_tcp_connections));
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
                    let Ok(conn_permit) = Arc::clone(&tcp_slots).try_acquire_owned() else {
                        drop(stream);
                        continue;
                    };
                    let _ = stream.set_nodelay(true);
                    let service = Arc::clone(&self.service);
                    let peer_ip = peer_addr.ip();
                    tokio::spawn(async move {
                        let _conn_permit = conn_permit;
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |req| {
                            let service = Arc::clone(&service);
                            async move {
                                Ok::<_, Infallible>(service.handle_request(req, peer_ip).await)
                            }
                        });
                        let _ = http1::Builder::new()
                            .timer(TokioTimer::new())
                            .header_read_timeout(Duration::from_secs(10))
                            .serve_connection(io, svc)
                            .await;
                    });
                }
            }
        }

        self.service.shutdown().await;
    }
}
