use std::alloc::{Layout, alloc as std_alloc, dealloc as std_dealloc};
use std::collections::HashMap;
use std::ptr::{self, NonNull};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use yuri_relay_core::{
    Action, CloseCode, Direction, EngineSnapshot, FrameDecision, Limits, ParsedRequest,
    RelayEngine, Role, SocketAttachment, SocketId,
};

struct WasmState {
    next_handle: u32,
    engines: HashMap<u32, RelayEngine>,
    last_error: Vec<u8>,
}

impl WasmState {
    fn new() -> Self {
        Self {
            next_handle: 1,
            engines: HashMap::new(),
            last_error: Vec::new(),
        }
    }

    fn alloc_handle(&mut self) -> Option<u32> {
        let start = self.next_handle.max(1);
        let mut candidate = start;
        loop {
            if candidate != 0 && !self.engines.contains_key(&candidate) {
                self.next_handle = candidate.wrapping_add(1).max(1);
                return Some(candidate);
            }
            candidate = candidate.wrapping_add(1).max(1);
            if candidate == start {
                return None;
            }
        }
    }

    fn set_error(&mut self, msg: impl AsRef<str>) {
        self.last_error.clear();
        self.last_error.extend_from_slice(msg.as_ref().as_bytes());
    }

    fn clear_error(&mut self) {
        self.last_error.clear();
    }
}

static STATE: Mutex<Option<WasmState>> = Mutex::new(None);

fn with_state<R>(f: impl FnOnce(&mut WasmState) -> R) -> R {
    let mut guard = STATE.lock().unwrap_or_else(|err| err.into_inner());
    let state = guard.get_or_insert_with(WasmState::new);
    f(state)
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return NonNull::<u8>::dangling().as_ptr();
    }
    let Ok(layout) = Layout::from_size_align(len, 1) else {
        return ptr::null_mut();
    };
    // SAFETY: `len > 0` and alignment is 1 (power of two).
    unsafe { std_alloc(layout) }
}

/// Frees linear memory previously allocated by `alloc` or returned by `relay_call`.
///
/// # Safety
/// `ptr` and `len` must match an active allocation from this module (or `len == 0` / null).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if len == 0 || ptr.is_null() {
        return;
    }
    let Ok(layout) = Layout::from_size_align(len, 1) else {
        return;
    };
    // SAFETY: Caller must pass pointer & length returned by `alloc` (or response allocation).
    unsafe {
        std_dealloc(ptr, layout);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn relay_last_error_ptr() -> *const u8 {
    with_state(|state| {
        if state.last_error.is_empty() {
            ptr::null()
        } else {
            state.last_error.as_ptr()
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn relay_last_error_len() -> usize {
    with_state(|state| state.last_error.len())
}

fn read_utf8<'a>(ptr: *const u8, len: usize) -> Result<&'a str, String> {
    if len == 0 {
        return Ok("");
    }
    if ptr.is_null() {
        return Err("null input pointer with non-zero length".to_string());
    }
    // SAFETY: Caller provides valid linear-memory slice `(ptr, len)` for the duration of the call.
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(bytes).map_err(|err| format!("invalid utf-8 input: {err}"))
}

fn pack_response_bytes(bytes: &[u8]) -> Result<u64, String> {
    if bytes.is_empty() {
        return Err("empty response buffer".to_string());
    }
    if bytes.len() > u32::MAX as usize {
        return Err("response exceeds 4 GiB limit".to_string());
    }
    let ptr = alloc(bytes.len());
    if ptr.is_null() {
        return Err("out of memory allocating wasm response".to_string());
    }
    // SAFETY: `ptr` was freshly allocated for `bytes.len()` bytes and does not overlap `bytes`.
    unsafe {
        ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    }
    let Ok(ptr_u32) = u32::try_from(ptr as usize) else {
        unsafe { dealloc(ptr, bytes.len()) };
        return Err("response pointer exceeds 32-bit wasm address space".to_string());
    };
    let Ok(len_u32) = u32::try_from(bytes.len()) else {
        unsafe { dealloc(ptr, bytes.len()) };
        return Err("response length exceeds u32".to_string());
    };
    Ok(((ptr_u32 as u64) << 32) | (len_u32 as u64))
}

fn parse_engine_config(raw: &str) -> Result<(String, Limits), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(("/ws".to_string(), Limits::default()));
    }
    let value: Value =
        serde_json::from_str(trimmed).map_err(|err| format!("invalid config json: {err}"))?;
    let Some(map) = value.as_object() else {
        return Err("config json must be an object".to_string());
    };
    for key in map.keys() {
        if key != "path" && key != "limits" {
            return Err(format!("unknown config key: {key}"));
        }
    }

    let path = match map.get("path") {
        None | Some(Value::Null) => "/ws".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err("config.path must be a string".to_string()),
    };

    let mut limits = Limits::default();
    if let Some(limits_value) = map.get("limits")
        && !limits_value.is_null()
    {
        limits
            .apply_json_value(limits_value)
            .map_err(|err| err.to_string())?;
    }

    Ok((path, limits))
}

/// Creates a new `RelayEngine` from UTF-8 JSON config `{ path, limits }`.
/// Returns a non-zero handle on success, or `0` on failure (check `relay_last_error_*`).
///
/// # Safety
/// When `cfg_len > 0`, `cfg_ptr` must point to `cfg_len` readable bytes in WASM linear memory.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn relay_create(cfg_ptr: *const u8, cfg_len: usize) -> u32 {
    let result = (|| -> Result<u32, String> {
        let cfg_str = read_utf8(cfg_ptr, cfg_len)?;
        let (path, limits) = parse_engine_config(cfg_str)?;
        let engine = RelayEngine::new(path, limits).map_err(|err| err.to_string())?;
        with_state(|state| {
            let Some(handle) = state.alloc_handle() else {
                return Err("exhausted wasm engine handles".to_string());
            };
            state.engines.insert(handle, engine);
            state.clear_error();
            Ok(handle)
        })
    })();

    match result {
        Ok(handle) => handle,
        Err(err) => {
            with_state(|state| state.set_error(err));
            0
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn relay_destroy(handle: u32) {
    if handle == 0 {
        return;
    }
    with_state(|state| {
        state.engines.remove(&handle);
    });
}

#[derive(Deserialize)]
#[serde(tag = "op")]
enum ControlRequest {
    #[serde(rename = "admit")]
    Admit {
        url: String,
        ip: String,
        #[serde(rename = "nowMs")]
        now_ms: u64,
    },
    #[serde(rename = "accept")]
    Accept {
        #[serde(rename = "socketId")]
        socket_id: u64,
        parsed: ParsedRequest,
        ip: String,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        #[serde(rename = "randomHex32", default)]
        random_hex32: Option<String>,
    },
    #[serde(rename = "frame_meta")]
    FrameMeta {
        #[serde(rename = "socketId")]
        socket_id: u64,
        bytes: usize,
        #[serde(rename = "nowMs")]
        now_ms: u64,
    },
    #[serde(rename = "frame_flushed")]
    FrameFlushed {
        #[serde(rename = "socketId")]
        socket_id: u64,
        direction: Direction,
        bytes: usize,
    },
    #[serde(rename = "control_sent")]
    ControlSent {
        #[serde(rename = "socketId")]
        socket_id: u64,
        bytes: usize,
    },
    #[serde(rename = "control_send_failure")]
    ControlSendFailure {
        #[serde(rename = "socketId")]
        socket_id: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
    },
    #[serde(rename = "send_failure")]
    SendFailure {
        #[serde(rename = "socketId")]
        socket_id: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
    },
    #[serde(rename = "export_attachment")]
    ExportAttachment {
        #[serde(rename = "socketId")]
        socket_id: u64,
    },
    #[serde(rename = "close")]
    Close {
        #[serde(rename = "socketId")]
        socket_id: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
    },
    #[serde(rename = "poll_timers")]
    PollTimers {
        #[serde(rename = "nowMs")]
        now_ms: u64,
    },
    #[serde(rename = "next_deadline")]
    NextDeadline,
    #[serde(rename = "restore_attachments")]
    RestoreAttachments {
        attachments: Vec<SocketAttachment>,
        #[serde(rename = "nowMs")]
        now_ms: u64,
    },
    #[serde(rename = "export_replay")]
    ExportReplay {
        #[serde(rename = "nowMs")]
        now_ms: u64,
    },
    #[serde(rename = "restore_replay")]
    RestoreReplay {
        entries: Vec<(String, u64)>,
        #[serde(rename = "nowMs")]
        now_ms: u64,
    },
    #[serde(rename = "snapshot")]
    Snapshot,
    #[serde(rename = "dispose")]
    Dispose,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AdmitOkResponse {
    ok: bool,
    parsed: ParsedRequest,
    #[serde(skip_serializing_if = "Option::is_none")]
    replay_entry: Option<(String, u64)>,
}

#[derive(Serialize)]
struct ReplayEntriesResponse {
    entries: Vec<(String, u64)>,
}

#[derive(Serialize)]
struct AdmitErrResponse {
    ok: bool,
    code: CloseCode,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AcceptResponse {
    actions: Vec<Action>,
    attachment: Option<SocketAttachment>,
    next_deadline_ms: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FrameMetaResponse {
    decision: FrameDecision,
    actions: Vec<Action>,
    next_deadline_ms: Option<u64>,
}

#[derive(Serialize)]
struct ActionsResponse {
    actions: Vec<Action>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ActionsWithDeadlineResponse {
    actions: Vec<Action>,
    next_deadline_ms: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NextDeadlineResponse {
    next_deadline_ms: Option<u64>,
}

#[derive(Serialize)]
struct AttachmentResponse {
    attachment: Option<SocketAttachment>,
}

#[derive(Serialize)]
struct SnapshotResponse {
    snapshot: EngineSnapshot,
}

#[derive(Serialize)]
struct OkResponse {
    ok: bool,
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_hex32(hex: &str) -> Result<[u8; 16], String> {
    let bytes = hex.as_bytes();
    if bytes.len() != 32 {
        return Err("randomHex32 must be exactly 32 hex characters".to_string());
    }
    let mut out = [0u8; 16];
    for (idx, slot) in out.iter_mut().enumerate() {
        let hi = hex_nibble(bytes[idx * 2])
            .ok_or_else(|| "randomHex32 contains invalid hex character".to_string())?;
        let lo = hex_nibble(bytes[idx * 2 + 1])
            .ok_or_else(|| "randomHex32 contains invalid hex character".to_string())?;
        *slot = (hi << 4) | lo;
    }
    Ok(out)
}

fn dispatch_request(engine: &mut RelayEngine, req: ControlRequest) -> Result<Vec<u8>, String> {
    match req {
        ControlRequest::Admit { url, ip, now_ms } => {
            match engine.admit_connection(&url, &ip, now_ms) {
                Ok(parsed) => {
                    let replay_entry = engine.replay_entry_for(&parsed, now_ms);
                    serde_json::to_vec(&AdmitOkResponse {
                        ok: true,
                        parsed,
                        replay_entry,
                    })
                }
                Err(code) => serde_json::to_vec(&AdmitErrResponse { ok: false, code }),
            }
        }
        ControlRequest::Accept {
            socket_id,
            parsed,
            ip,
            now_ms,
            random_hex32,
        } => {
            let initial_seed = match (parsed.role, random_hex32.as_deref()) {
                (Role::Client, Some(hex)) => decode_hex32(hex)?,
                (Role::Client, None) => {
                    return Err("randomHex32 is required for client accept".to_string());
                }
                (_, Some(hex)) if !hex.is_empty() => decode_hex32(hex)?,
                (_, _) => [0u8; 16],
            };

            let mut attempt: u64 = 0;
            let mut seed = initial_seed;
            let mut random_id = || {
                if attempt == 0 {
                    attempt = 1;
                    return seed;
                }
                let mut lo = u64::from_le_bytes([
                    seed[0], seed[1], seed[2], seed[3], seed[4], seed[5], seed[6], seed[7],
                ]);
                let mut hi = u64::from_le_bytes([
                    seed[8], seed[9], seed[10], seed[11], seed[12], seed[13], seed[14], seed[15],
                ]);
                lo = lo.wrapping_add(attempt.wrapping_mul(0x9E37_79B9_7F4A_7C15));
                hi = hi.rotate_left(17) ^ lo.wrapping_mul(0xBF58_476D_1CE4_E5B9);
                lo = lo.rotate_left(29) ^ hi.wrapping_mul(0x94D0_49BB_1331_11EB);
                attempt = attempt.wrapping_add(1);
                seed[..8].copy_from_slice(&lo.to_le_bytes());
                seed[8..].copy_from_slice(&hi.to_le_bytes());
                seed
            };

            let sid = SocketId(socket_id);
            let actions = engine.accept_socket(sid, parsed, &ip, now_ms, &mut random_id);
            let attachment = engine.export_attachment(sid);
            let next_deadline_ms = engine.next_deadline_ms();
            serde_json::to_vec(&AcceptResponse {
                actions,
                attachment,
                next_deadline_ms,
            })
        }
        ControlRequest::FrameMeta {
            socket_id,
            bytes,
            now_ms,
        } => {
            let decision = engine.on_frame_meta(SocketId(socket_id), bytes, now_ms);
            let actions = match &decision {
                FrameDecision::Reject { actions } => actions.clone(),
                _ => Vec::new(),
            };
            let next_deadline_ms = engine.next_deadline_ms();
            serde_json::to_vec(&FrameMetaResponse {
                decision,
                actions,
                next_deadline_ms,
            })
        }
        ControlRequest::FrameFlushed {
            socket_id,
            direction,
            bytes,
        } => {
            let actions = engine.on_frame_flushed(SocketId(socket_id), direction, bytes);
            serde_json::to_vec(&ActionsResponse { actions })
        }
        ControlRequest::ControlSent { socket_id, bytes } => {
            engine.on_control_sent(SocketId(socket_id), bytes);
            serde_json::to_vec(&OkResponse { ok: true })
        }
        ControlRequest::ControlSendFailure { socket_id, now_ms } => {
            let actions = engine.on_control_send_failure(SocketId(socket_id), now_ms);
            let next_deadline_ms = engine.next_deadline_ms();
            serde_json::to_vec(&ActionsWithDeadlineResponse {
                actions,
                next_deadline_ms,
            })
        }
        ControlRequest::SendFailure { socket_id, now_ms } => {
            let actions = engine.on_send_failure(SocketId(socket_id), now_ms);
            let next_deadline_ms = engine.next_deadline_ms();
            serde_json::to_vec(&ActionsWithDeadlineResponse {
                actions,
                next_deadline_ms,
            })
        }
        ControlRequest::ExportAttachment { socket_id } => {
            let attachment = engine.export_attachment(SocketId(socket_id));
            serde_json::to_vec(&AttachmentResponse { attachment })
        }
        ControlRequest::Close { socket_id, now_ms } => {
            let actions = engine.on_socket_closed(SocketId(socket_id), now_ms);
            let next_deadline_ms = engine.next_deadline_ms();
            serde_json::to_vec(&ActionsWithDeadlineResponse {
                actions,
                next_deadline_ms,
            })
        }
        ControlRequest::PollTimers { now_ms } => {
            let actions = engine.poll_expired_timers(now_ms);
            let next_deadline_ms = engine.next_deadline_ms();
            serde_json::to_vec(&ActionsWithDeadlineResponse {
                actions,
                next_deadline_ms,
            })
        }
        ControlRequest::NextDeadline => serde_json::to_vec(&NextDeadlineResponse {
            next_deadline_ms: engine.next_deadline_ms(),
        }),
        ControlRequest::RestoreAttachments {
            attachments,
            now_ms,
        } => {
            let actions = engine.restore_attachments(attachments, now_ms);
            let next_deadline_ms = engine.next_deadline_ms();
            serde_json::to_vec(&ActionsWithDeadlineResponse {
                actions,
                next_deadline_ms,
            })
        }
        ControlRequest::ExportReplay { now_ms } => {
            let entries = engine.export_replay_entries(now_ms);
            serde_json::to_vec(&ReplayEntriesResponse { entries })
        }
        ControlRequest::RestoreReplay { entries, now_ms } => {
            engine.restore_replay_entries(entries, now_ms);
            serde_json::to_vec(&OkResponse { ok: true })
        }
        ControlRequest::Snapshot => serde_json::to_vec(&SnapshotResponse {
            snapshot: engine.snapshot(),
        }),
        ControlRequest::Dispose => {
            let actions = engine.dispose();
            serde_json::to_vec(&ActionsResponse { actions })
        }
    }
    .map_err(|err| format!("failed to serialize wasm response: {err}"))
}

/// Executes a single JSON control-plane command against `handle`.
/// Returns `(res_ptr << 32) | res_len` on success, or `0` on failure (check `relay_last_error_*`).
///
/// # Safety
/// When `req_len > 0`, `req_ptr` must point to `req_len` readable bytes in WASM linear memory.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn relay_call(handle: u32, req_ptr: *const u8, req_len: usize) -> u64 {
    let result = (|| -> Result<u64, String> {
        let req_str = read_utf8(req_ptr, req_len)?;
        let req: ControlRequest =
            serde_json::from_str(req_str).map_err(|err| format!("invalid request json: {err}"))?;
        let response_bytes = with_state(|state| {
            let Some(engine) = state.engines.get_mut(&handle) else {
                return Err(format!("invalid relay engine handle: {handle}"));
            };
            let out = dispatch_request(engine, req)?;
            state.clear_error();
            Ok(out)
        })?;
        pack_response_bytes(&response_bytes)
    })();

    match result {
        Ok(packed) => packed,
        Err(err) => {
            with_state(|state| state.set_error(err));
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static STATE_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn config_validation_rejects_bad_paths_and_limits() {
        assert!(parse_engine_config(r#"{"path":"/ws","limits":{}}"#).is_ok());
        assert!(parse_engine_config(r#"{"path":"ws"}"#).is_ok());
        assert!(RelayEngine::new("ws", Limits::default()).is_err());
        assert!(parse_engine_config(r#"{"limits":[]}"#).is_err());
        assert!(parse_engine_config(r#"{"limits":{"maxHosts":0}}"#).is_err());
        assert!(parse_engine_config(r#"{"limits":{"unknownKey":1}}"#).is_err());
    }

    #[test]
    fn hex32_decoding_validates_length_and_chars() {
        let decoded = decode_hex32("00112233445566778899aabbccddeeff").expect("valid hex32");
        assert_eq!(decoded[0], 0x00);
        assert_eq!(decoded[15], 0xff);
        assert!(decode_hex32("0011").is_err());
        assert!(decode_hex32("zz112233445566778899aabbccddeeff").is_err());
    }

    #[test]
    fn create_invalid_config_sets_last_error() {
        let _guard = STATE_TEST_LOCK.lock().expect("state test lock");
        let bad = br#"{"limits":{"unknownKey":1}}"#;
        let handle = unsafe { relay_create(bad.as_ptr(), bad.len()) };
        assert_eq!(handle, 0);
        assert!(relay_last_error_len() > 0);
        assert!(!relay_last_error_ptr().is_null());
    }

    #[test]
    fn create_and_dispatch_control_plane_ops() {
        let _guard = STATE_TEST_LOCK.lock().expect("state test lock");
        let cfg = br#"{"path":"/ws","limits":{"graceMs":100}}"#;
        let handle = unsafe { relay_create(cfg.as_ptr(), cfg.len()) };
        assert_ne!(handle, 0);

        let call = |req_json: &str| -> Value {
            let bytes = with_state(|state| {
                let engine = state.engines.get_mut(&handle).expect("handle exists");
                let parsed: ControlRequest =
                    serde_json::from_str(req_json).expect("valid control request");
                dispatch_request(engine, parsed).expect("dispatch ok")
            });
            serde_json::from_slice(&bytes).expect("valid response json")
        };

        let snap = call(r#"{"op":"snapshot"}"#);
        assert_eq!(snap["snapshot"]["hosts"], 0);
        assert_eq!(snap["snapshot"]["sockets"], 0);

        let deadline = call(r#"{"op":"next_deadline"}"#);
        assert!(deadline["nextDeadlineMs"].is_null());

        let bad_admit = call(r#"{"op":"admit","url":"/ws?v=99","ip":"198.51.100.1","nowMs":1000}"#);
        assert_eq!(bad_admit["ok"], false);
        assert_eq!(bad_admit["code"], 1008);

        let polled = call(r#"{"op":"poll_timers","nowMs":2000}"#);
        assert_eq!(polled["actions"], Value::Array(vec![]));
        assert!(polled["nextDeadlineMs"].is_null());

        let disposed = call(r#"{"op":"dispose"}"#);
        assert_eq!(disposed["actions"], Value::Array(vec![]));

        relay_destroy(handle);
    }
}
