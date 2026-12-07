use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use nsh_engine::HostChannel;
use serde_json::{Value, json};
use tokio::runtime::Handle;
use tokio::sync::oneshot;

use crate::bridge::{BridgeState, handle_async, perform_http_raw};
use crate::os::{random_uuid, write_atomic_private};

const ALLOWED_TTS_PROVIDERS: [&str; 6] = [
    "browser",
    "local",
    "say",
    "openai",
    "openai-compatible",
    "volcengine",
];
const ALLOWED_TTS_MODES: [&str; 4] = ["final", "sanitized", "raw", "summarized"];
const ALLOWED_ASR_PROVIDERS: [&str; 3] = ["local", "openai-compatible", "volcengine"];
const MAX_ASR_SECONDS: u64 = 60;
const MAX_ASR_BYTES: usize = 1_920_000;

#[derive(Clone, Debug)]
struct SpeechConfig {
    visible: bool,
    provider: String,
    mode: String,
    speech_rate: f64,
    say_voice: String,
    browser_voice: String,
}

impl SpeechConfig {
    fn fallback_default() -> Self {
        Self {
            visible: false,
            provider: default_tts_provider().to_owned(),
            mode: "sanitized".to_owned(),
            speech_rate: 1.0,
            say_voice: String::new(),
            browser_voice: String::new(),
        }
    }

    fn from_settings(value: &Value) -> Self {
        let Some(obj) = value.as_object() else {
            return Self::fallback_default();
        };

        let show_buttons = obj.get("showMessageTTSButtons").and_then(Value::as_bool);
        let tts_enabled = obj.get("ttsEnabled").and_then(Value::as_bool);
        let visible = match tts_enabled {
            Some(false) => false,
            Some(true) => show_buttons.unwrap_or(true),
            None => show_buttons.unwrap_or(false),
        };

        let provider = obj
            .get("voiceProvider")
            .and_then(Value::as_str)
            .filter(|p| ALLOWED_TTS_PROVIDERS.contains(p))
            .unwrap_or(default_tts_provider())
            .to_owned();

        let mode = obj
            .get("ttsInputMode")
            .and_then(Value::as_str)
            .filter(|m| ALLOWED_TTS_MODES.contains(m))
            .map(str::to_owned)
            .unwrap_or_else(|| {
                let summarized = obj
                    .get("summaryMode")
                    .and_then(Value::as_bool)
                    .or_else(|| obj.get("summarizeMessageTTS").and_then(Value::as_bool))
                    .unwrap_or(false);
                if summarized {
                    "summarized".to_owned()
                } else {
                    "sanitized".to_owned()
                }
            });

        let speech_rate = obj
            .get("speechRate")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.5, 2.0))
            .unwrap_or(1.0);

        let say_voice = obj
            .get("sayVoice")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_owned();

        let browser_voice = obj
            .get("browserVoice")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_owned();

        Self {
            visible,
            provider,
            mode,
            speech_rate,
            say_voice,
            browser_voice,
        }
    }

    fn public_value(&self) -> Value {
        json!({
            "visible": self.visible,
            "provider": self.provider,
            "mode": self.mode,
        })
    }
}

fn default_tts_provider() -> &'static str {
    if cfg!(target_os = "macos") {
        "say"
    } else {
        "browser"
    }
}

struct ChildSlot {
    child: Mutex<Option<Child>>,
    cvar: Condvar,
}

impl ChildSlot {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            child: Mutex::new(None),
            cvar: Condvar::new(),
        })
    }

    fn set(&self, child: Child) {
        let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(child);
        self.cvar.notify_all();
    }

    fn kill_and_reap(&self) {
        let taken = {
            let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
            guard.take()
        };
        if let Some(mut child) = taken {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.cvar.notify_all();
    }

    fn wait_exit(&self, cancelled: &AtomicBool) -> Result<Option<std::process::ExitStatus>, String> {
        loop {
            if cancelled.load(Ordering::SeqCst) {
                self.kill_and_reap();
                return Ok(None);
            }
            let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
            match guard.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(status)) => {
                        *guard = None;
                        return Ok(Some(status));
                    }
                    Ok(None) => {
                        let _ = self
                            .cvar
                            .wait_timeout(guard, Duration::from_millis(25))
                            .unwrap_or_else(|e| e.into_inner());
                    }
                    Err(err) => {
                        *guard = None;
                        return Err(format!("wait_failed: {err}"));
                    }
                },
                None => return Ok(None),
            }
        }
    }
}

struct ActivePlayback {
    owner: String,
    token: u64,
    slot: Arc<ChildSlot>,
    temp_file: Option<PathBuf>,
    cancelled: Arc<AtomicBool>,
    cancel_tx: Option<oneshot::Sender<()>>,
}

impl ActivePlayback {
    fn stop(mut self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(tx) = self.cancel_tx.take() {
            let _ = tx.send(());
        }
        self.slot.kill_and_reap();
        if let Some(path) = self.temp_file.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

struct ActiveSystemSpeech {
    token: u64,
    slot: Arc<ChildSlot>,
    cancelled: Arc<AtomicBool>,
}

impl ActiveSystemSpeech {
    fn stop(self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.slot.kill_and_reap();
    }
}

struct SpeechManager {
    owner: Option<String>,
    config: Option<SpeechConfig>,
    next_token: u64,
    active: Option<ActivePlayback>,
    system_speech: Option<ActiveSystemSpeech>,
}

impl SpeechManager {
    fn new() -> Self {
        Self {
            owner: None,
            config: None,
            next_token: 0,
            active: None,
            system_speech: None,
        }
    }

    fn alloc_token(&mut self) -> u64 {
        self.next_token = self.next_token.wrapping_add(1);
        self.next_token
    }

    fn stop_active(&mut self, matching_owner: Option<&str>) {
        let should_stop = match (&self.active, matching_owner) {
            (Some(active), Some(owner)) => active.owner == owner,
            (Some(_), None) => true,
            (None, _) => false,
        };
        if should_stop && let Some(active) = self.active.take() {
            active.stop();
        }
    }

    fn stop_system_speech(&mut self) {
        if let Some(active) = self.system_speech.take() {
            active.stop();
        }
    }
}

fn rate_to_say_wpm(rate: f64) -> u32 {
    let clamped = if rate.is_finite() {
        rate.clamp(0.5, 2.0)
    } else {
        1.0
    };
    (185.0 * clamped).round().clamp(80.0, 450.0) as u32
}

fn extract_http_error(status: u16, bytes: &[u8]) -> String {
    if let Ok(val) = serde_json::from_slice::<Value>(bytes)
        && let Some(msg) = val.get("error").and_then(Value::as_str)
        && !msg.trim().is_empty()
    {
        return msg.trim().to_owned();
    }
    format!("tts_http_{status}")
}

fn audio_extension(provider: &str, content_type: &str) -> &'static str {
    let ct = content_type.to_ascii_lowercase();
    if ct.contains("wav") {
        "wav"
    } else if ct.contains("mpeg") || ct.contains("mp3") {
        "mp3"
    } else if ct.contains("ogg") {
        "ogg"
    } else if ct.contains("aac") || ct.contains("mp4") || ct.contains("m4a") {
        "m4a"
    } else if provider == "local" {
        "wav"
    } else {
        "mp3"
    }
}

fn spawn_say_process(text: &str, voice: Option<&str>, rate: Option<f64>) -> Result<Child, String> {
    if !cfg!(target_os = "macos") {
        return Err("say_unsupported".to_owned());
    }
    let mut cmd = Command::new("/usr/bin/say");
    if let Some(v) = voice.map(str::trim).filter(|v| !v.is_empty()) {
        cmd.arg("-v").arg(v);
    }
    if let Some(r) = rate.filter(|r| r.is_finite()) {
        cmd.arg("-r").arg(rate_to_say_wpm(r).to_string());
    }
    cmd.arg("-f")
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let mut child = cmd.spawn().map_err(|e| format!("say_spawn_failed: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let write_result = stdin.write_all(text.as_bytes());
        drop(stdin);
        if let Err(err) = write_result {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("say_stdin_failed: {err}"));
        }
    }
    Ok(child)
}

fn spawn_afplay_process(path: &PathBuf, rate: f64) -> Result<Child, String> {
    if !cfg!(target_os = "macos") {
        return Err("afplay_unsupported".to_owned());
    }
    let mut cmd = Command::new("/usr/bin/afplay");
    if rate.is_finite() && (rate - 1.0).abs() > 0.01 {
        let clamped = rate.clamp(0.5, 2.0);
        cmd.arg("-r").arg(format!("{clamped:.3}"));
        cmd.arg("-q").arg("1");
    }
    cmd.arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.spawn().map_err(|e| format!("afplay_spawn_failed: {e}"))
}

#[cfg(any(target_os = "macos", test))]
fn parse_say_voices_output(stdout: &str) -> Vec<(String, String, String)> {
    use std::collections::HashSet;

    let mut seen_ids = HashSet::new();
    let mut voices = Vec::new();
    for raw_line in stdout.lines() {
        let left = raw_line.split('#').next().unwrap_or("").trim();
        if left.is_empty() {
            continue;
        }
        let mut parts = left.rsplitn(2, char::is_whitespace);
        let Some(locale_raw) = parts.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(name_raw) = parts.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if !locale_raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            continue;
        }
        let lang = locale_raw.replace('_', "-");
        let base_id = format!("com.apple.say.{name_raw}.{lang}");
        let mut id = base_id.clone();
        let mut suffix = 2u32;
        while !seen_ids.insert(id.clone()) {
            id = format!("{base_id}.{suffix}");
            suffix += 1;
        }
        voices.push((id, name_raw.to_owned(), lang));
    }
    voices
}

#[cfg(target_os = "macos")]
fn list_macos_say_voices() -> Vec<(String, String, String)> {
    let Ok(output) = Command::new("/usr/bin/say").arg("-v").arg("?").output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_say_voices_output(&stdout)
}

#[cfg(not(target_os = "macos"))]
fn list_macos_say_voices() -> Vec<(String, String, String)> {
    Vec::new()
}

// ---- macOS AudioToolbox PCM16LE 16kHz mono capture + Streaming ASR ----

#[cfg(target_os = "macos")]
mod asr {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use futures_util::{SinkExt, StreamExt};
    use nsh_engine::{HostCall, HostChannel};
    use serde_json::{Value, json};
    use tokio::runtime::Handle;
    use tokio::sync::{mpsc, oneshot};
    use tokio::task::JoinHandle;
    use tokio_tungstenite::connect_async;
    use tokio_tungstenite::tungstenite::Message;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    use crate::bridge::{BridgeState, handle_async};
    use crate::os::random_uuid;
    use crate::relay::{RelayTunnel, RelayWsMessage, close_relay_ws, send_relay_ws_text};
    use crate::store::SavedConnection;

    use super::{ALLOWED_ASR_PROVIDERS, MAX_ASR_BYTES, MAX_ASR_SECONDS, SpeechManager};

    type OSStatus = i32;
    type AudioQueueRef = *mut c_void;

    const AUDIO_FORMAT_LINEAR_PCM: u32 = u32::from_be_bytes(*b"lpcm");
    const LINEAR_PCM_FLAG_SIGNED_INT: u32 = 1 << 2;
    const LINEAR_PCM_FLAG_PACKED: u32 = 1 << 3;
    const CAPTURE_SAMPLE_RATE: f64 = 16_000.0;
    const CAPTURE_BUFFER_BYTES: u32 = 3_200; // 100ms of 16kHz mono PCM16LE
    const CAPTURE_BUFFER_COUNT: usize = 3;

    #[repr(C)]
    struct AudioStreamBasicDescription {
        m_sample_rate: f64,
        m_format_id: u32,
        m_format_flags: u32,
        m_bytes_per_packet: u32,
        m_frames_per_packet: u32,
        m_bytes_per_frame: u32,
        m_channels_per_frame: u32,
        m_bits_per_channel: u32,
        m_reserved: u32,
    }

    #[repr(C)]
    struct AudioQueueBuffer {
        m_audio_data_bytes_capacity: u32,
        m_audio_data: *mut c_void,
        m_audio_data_byte_size: u32,
        m_user_data: *mut c_void,
        m_packet_description_capacity: u32,
        m_packet_descriptions: *mut c_void,
        m_packet_description_count: u32,
    }

    type AudioQueueInputCallback = unsafe extern "C" fn(
        in_user_data: *mut c_void,
        in_aq: AudioQueueRef,
        in_buffer: *mut AudioQueueBuffer,
        in_start_time: *const c_void,
        in_number_packet_descriptions: u32,
        in_packet_descs: *const c_void,
    );

    #[link(name = "AudioToolbox", kind = "framework")]
    unsafe extern "C" {
        fn AudioQueueNewInput(
            in_format: *const AudioStreamBasicDescription,
            in_callback_proc: AudioQueueInputCallback,
            in_user_data: *mut c_void,
            in_callback_run_loop: *const c_void,
            in_callback_run_loop_mode: *const c_void,
            in_flags: u32,
            out_aq: *mut AudioQueueRef,
        ) -> OSStatus;
        fn AudioQueueAllocateBuffer(
            in_aq: AudioQueueRef,
            in_buffer_byte_size: u32,
            out_buffer: *mut *mut AudioQueueBuffer,
        ) -> OSStatus;
        fn AudioQueueEnqueueBuffer(
            in_aq: AudioQueueRef,
            in_buffer: *mut AudioQueueBuffer,
            in_num_packet_descs: u32,
            in_packet_descs: *const c_void,
        ) -> OSStatus;
        fn AudioQueueStart(in_aq: AudioQueueRef, in_start_time: *const c_void) -> OSStatus;
        fn AudioQueueStop(in_aq: AudioQueueRef, in_immediate: u8) -> OSStatus;
        fn AudioQueueDispose(in_aq: AudioQueueRef, in_immediate: u8) -> OSStatus;
    }

    struct AudioCallbackContext {
        accept_audio: AtomicBool,
        re_enqueue: AtomicBool,
        pcm_tx: mpsc::UnboundedSender<Vec<u8>>,
    }

    unsafe extern "C" fn audio_input_callback(
        in_user_data: *mut c_void,
        in_aq: AudioQueueRef,
        in_buffer: *mut AudioQueueBuffer,
        _in_start_time: *const c_void,
        _in_number_packet_descriptions: u32,
        _in_packet_descs: *const c_void,
    ) {
        if in_user_data.is_null() || in_buffer.is_null() {
            return;
        }
        // SAFETY: `in_user_data` stays alive until after `AudioQueueDispose(aq, 1)` returns.
        let ctx = unsafe { &*(in_user_data as *const AudioCallbackContext) };
        let buf = unsafe { &*in_buffer };
        if ctx.accept_audio.load(Ordering::Acquire)
            && !buf.m_audio_data.is_null()
            && buf.m_audio_data_byte_size > 0
        {
            let len = (buf.m_audio_data_byte_size as usize)
                .min(buf.m_audio_data_bytes_capacity as usize);
            let even_len = len & !1;
            if even_len > 0 {
                // SAFETY: `m_audio_data` is valid for `m_audio_data_bytes_capacity` bytes.
                let slice = unsafe { std::slice::from_raw_parts(buf.m_audio_data as *const u8, even_len) };
                let _ = ctx.pcm_tx.send(slice.to_vec());
            }
        }
        if ctx.re_enqueue.load(Ordering::Acquire) {
            // SAFETY: re-enqueues the buffer owned by `in_aq`.
            unsafe {
                let _ = AudioQueueEnqueueBuffer(in_aq, in_buffer, 0, std::ptr::null());
            }
        }
    }

    struct MacAudioCapture {
        queue: AudioQueueRef,
        ctx_ptr: *mut AudioCallbackContext,
        disposed: bool,
    }

    // SAFETY: `AudioQueueRef` and `ctx_ptr` are only manipulated sequentially while holding
    // ownership of `MacAudioCapture` (or inside `Drop` / `stop_and_dispose`).
    unsafe impl Send for MacAudioCapture {}

    impl MacAudioCapture {
        fn start() -> Result<(Self, mpsc::UnboundedReceiver<Vec<u8>>), String> {
            let (pcm_tx, pcm_rx) = mpsc::unbounded_channel();
            let ctx = Box::new(AudioCallbackContext {
                accept_audio: AtomicBool::new(true),
                re_enqueue: AtomicBool::new(true),
                pcm_tx,
            });
            let ctx_ptr = Box::into_raw(ctx);

            let format = AudioStreamBasicDescription {
                m_sample_rate: CAPTURE_SAMPLE_RATE,
                m_format_id: AUDIO_FORMAT_LINEAR_PCM,
                m_format_flags: LINEAR_PCM_FLAG_SIGNED_INT | LINEAR_PCM_FLAG_PACKED,
                m_bytes_per_packet: 2,
                m_frames_per_packet: 1,
                m_bytes_per_frame: 2,
                m_channels_per_frame: 1,
                m_bits_per_channel: 16,
                m_reserved: 0,
            };

            let mut queue: AudioQueueRef = std::ptr::null_mut();
            // SAFETY: `format` is valid for the duration of the call; `ctx_ptr` outlives `queue`.
            let status = unsafe {
                AudioQueueNewInput(
                    &format,
                    audio_input_callback,
                    ctx_ptr as *mut c_void,
                    std::ptr::null(),
                    std::ptr::null(),
                    0,
                    &mut queue,
                )
            };
            if status != 0 || queue.is_null() {
                // SAFETY: queue creation failed, so no callback can reference `ctx_ptr`.
                unsafe {
                    drop(Box::from_raw(ctx_ptr));
                }
                return Err(format!("audio_queue_new_input_failed:{status}"));
            }

            let mut capture = Self {
                queue,
                ctx_ptr,
                disposed: false,
            };

            for _ in 0..CAPTURE_BUFFER_COUNT {
                let mut buf: *mut AudioQueueBuffer = std::ptr::null_mut();
                // SAFETY: `capture.queue` is a valid audio input queue.
                let alloc_status =
                    unsafe { AudioQueueAllocateBuffer(capture.queue, CAPTURE_BUFFER_BYTES, &mut buf) };
                if alloc_status != 0 || buf.is_null() {
                    capture.stop_and_dispose(false);
                    return Err(format!("audio_queue_alloc_failed:{alloc_status}"));
                }
                // SAFETY: `buf` was just allocated for `capture.queue`.
                let enqueue_status =
                    unsafe { AudioQueueEnqueueBuffer(capture.queue, buf, 0, std::ptr::null()) };
                if enqueue_status != 0 {
                    capture.stop_and_dispose(false);
                    return Err(format!("audio_queue_enqueue_failed:{enqueue_status}"));
                }
            }

            // SAFETY: buffers are queued and `capture.queue` is ready to start.
            let start_status = unsafe { AudioQueueStart(capture.queue, std::ptr::null()) };
            if start_status != 0 {
                capture.stop_and_dispose(false);
                return Err(format!("audio_queue_start_failed:{start_status}"));
            }

            Ok((capture, pcm_rx))
        }

        fn stop_and_dispose(&mut self, keep_flushed_audio: bool) {
            if self.disposed {
                return;
            }
            self.disposed = true;
            // SAFETY: `ctx_ptr` is still valid until after `AudioQueueDispose` finishes.
            let ctx = unsafe { &*self.ctx_ptr };
            ctx.re_enqueue.store(false, Ordering::Release);
            if !keep_flushed_audio {
                ctx.accept_audio.store(false, Ordering::Release);
            }
            // SAFETY: `self.queue` is valid and disposed exactly once.
            // `inImmediate = 1` stops immediately and waits synchronously for any in-flight
            // callback to return; `AudioQueueDispose(_, 1)` guarantees no further callbacks.
            unsafe {
                let _ = AudioQueueStop(self.queue, 1);
                let _ = AudioQueueDispose(self.queue, 1);
            }
            ctx.accept_audio.store(false, Ordering::Release);
            // SAFETY: queue is disposed; no callback can access `ctx_ptr` anymore.
            unsafe {
                drop(Box::from_raw(self.ctx_ptr));
            }
            self.queue = std::ptr::null_mut();
            self.ctx_ptr = std::ptr::null_mut();
        }
    }

    impl Drop for MacAudioCapture {
        fn drop(&mut self) {
            self.stop_and_dispose(false);
        }
    }

    fn compute_pcm16_rms_level(pcm: &[u8]) -> f64 {
        let sample_count = pcm.len() / 2;
        if sample_count == 0 {
            return 0.0;
        }
        let mut sum_sq = 0.0_f64;
        for pair in pcm.chunks_exact(2) {
            let sample = i16::from_le_bytes([pair[0], pair[1]]) as f64 / 32768.0;
            sum_sq += sample * sample;
        }
        ((sum_sq / sample_count as f64).sqrt() * 4.0).clamp(0.0, 1.0)
    }

    #[cfg(test)]
    pub(super) fn compute_pcm16_rms_level_for_test(pcm: &[u8]) -> f64 {
        compute_pcm16_rms_level(pcm)
    }

    enum DictationWsOutbound {
        Text(String),
        Close,
    }

    struct DictationWsClient {
        tx: mpsc::UnboundedSender<DictationWsOutbound>,
        rx: mpsc::UnboundedReceiver<Option<String>>,
        io_tasks: Vec<JoinHandle<()>>,
    }

    impl DictationWsClient {
        async fn connect(
            connection: &SavedConnection,
            tunnel: Option<RelayTunnel>,
        ) -> Result<Self, String> {
            let (out_tx, mut out_rx) = mpsc::unbounded_channel::<DictationWsOutbound>();
            let (in_tx, in_rx) = mpsc::unbounded_channel::<Option<String>>();

            if let Some(relay) = tunnel {
                let (stream_id, inner, mut relay_rx) = relay
                    .open_ws("/api/dictation/ws", "")
                    .await
                    .map_err(|e| format!("dictation_relay_ws_connect: {e}"))?;
                let inner_writer = Arc::clone(&inner);
                let writer = tokio::spawn(async move {
                    while let Some(cmd) = out_rx.recv().await {
                        match cmd {
                            DictationWsOutbound::Text(text) => {
                                if send_relay_ws_text(&inner_writer, stream_id, &text).is_err() {
                                    break;
                                }
                            }
                            DictationWsOutbound::Close => {
                                close_relay_ws(&inner_writer, stream_id);
                                break;
                            }
                        }
                    }
                });
                let reader = tokio::spawn(async move {
                    while let Some(msg) = relay_rx.recv().await {
                        match msg {
                            RelayWsMessage::Text(text) => {
                                if in_tx.send(Some(text)).is_err() {
                                    break;
                                }
                            }
                            RelayWsMessage::Binary(_) => {}
                            RelayWsMessage::Closed(_) => break,
                        }
                    }
                    let _ = in_tx.send(None);
                });
                return Ok(Self {
                    tx: out_tx,
                    rx: in_rx,
                    io_tasks: vec![writer, reader],
                });
            }

            let base = connection.url.trim_end_matches('/');
            let ws_base = if let Some(rest) = base.strip_prefix("https://") {
                format!("wss://{rest}")
            } else if let Some(rest) = base.strip_prefix("http://") {
                format!("ws://{rest}")
            } else {
                return Err("invalid_dictation_url".to_owned());
            };
            let ws_url = format!("{ws_base}/api/dictation/ws");
            let mut req = ws_url
                .into_client_request()
                .map_err(|e| format!("dictation_ws_req: {e}"))?;
            if let Ok(origin_hv) = base.parse() {
                req.headers_mut().insert("Origin", origin_hv);
            }
            if !connection.token.is_empty()
                && let Ok(hv) = format!("Bearer {}", connection.token).parse()
            {
                req.headers_mut().insert("Authorization", hv);
            }

            let (ws, _) = tokio::time::timeout(Duration::from_secs(15), connect_async(req))
                .await
                .map_err(|_| "dictation_ws_connect_timeout".to_owned())?
                .map_err(|e| format!("dictation_ws_connect: {e}"))?;

            let (mut sink, mut stream) = ws.split();
            let writer = tokio::spawn(async move {
                while let Some(cmd) = out_rx.recv().await {
                    match cmd {
                        DictationWsOutbound::Text(text) => {
                            if sink.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                        DictationWsOutbound::Close => {
                            let _ = sink.send(Message::Close(None)).await;
                            break;
                        }
                    }
                }
            });
            let reader = tokio::spawn(async move {
                while let Some(next) = stream.next().await {
                    match next {
                        Ok(Message::Text(text)) => {
                            if in_tx.send(Some(text.to_string())).is_err() {
                                break;
                            }
                        }
                        Ok(Message::Close(_)) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
                let _ = in_tx.send(None);
            });

            Ok(Self {
                tx: out_tx,
                rx: in_rx,
                io_tasks: vec![writer, reader],
            })
        }

        fn send_json(&self, value: &Value) -> Result<(), String> {
            self.tx
                .send(DictationWsOutbound::Text(value.to_string()))
                .map_err(|_| "dictation_ws_closed".to_owned())
        }
    }

    struct ActiveAsrSession {
        owner: String,
        revision: i64,
        dictation_id: String,
        cancelled: Arc<AtomicBool>,
        finishing: Arc<AtomicBool>,
        capture: Option<MacAudioCapture>,
        ws_tx: Option<mpsc::UnboundedSender<DictationWsOutbound>>,
        pump_task: Option<JoinHandle<i64>>,
        reader_task: Option<JoinHandle<()>>,
        io_tasks: Vec<JoinHandle<()>>,
        final_rx: Option<oneshot::Receiver<Result<String, String>>>,
        latest_partial: Arc<Mutex<String>>,
    }

    impl ActiveAsrSession {
        fn new_pending(owner: String, revision: i64, dictation_id: String) -> Self {
            Self {
                owner,
                revision,
                dictation_id,
                cancelled: Arc::new(AtomicBool::new(false)),
                finishing: Arc::new(AtomicBool::new(false)),
                capture: None,
                ws_tx: None,
                pump_task: None,
                reader_task: None,
                io_tasks: Vec::new(),
                final_rx: None,
                latest_partial: Arc::new(Mutex::new(String::new())),
            }
        }

        fn abort_all(mut self, send_cancel_frame: bool) {
            self.cancelled.store(true, Ordering::SeqCst);
            if let Some(mut cap) = self.capture.take() {
                cap.stop_and_dispose(false);
            }
            if let Some(task) = self.pump_task.take() {
                task.abort();
            }
            if let Some(tx) = self.ws_tx.take() {
                if send_cancel_frame {
                    let _ = tx.send(DictationWsOutbound::Text(
                        json!({
                            "type": "cancel",
                            "dictationId": self.dictation_id,
                        })
                        .to_string(),
                    ));
                }
                let _ = tx.send(DictationWsOutbound::Close);
            }
            if let Some(task) = self.reader_task.take() {
                task.abort();
            }
            for task in self.io_tasks.drain(..) {
                task.abort();
            }
        }
    }

    struct AsrManager {
        active: Option<ActiveAsrSession>,
    }

    impl AsrManager {
        fn new() -> Self {
            Self { active: None }
        }
    }

    fn take_matching_session(
        mgr: &Arc<Mutex<AsrManager>>,
        owner: &str,
        revision: i64,
    ) -> Option<ActiveAsrSession> {
        let mut guard = mgr.lock().unwrap_or_else(|e| e.into_inner());
        let matches = guard
            .active
            .as_ref()
            .is_some_and(|s| s.owner == owner && s.revision == revision);
        if matches { guard.active.take() } else { None }
    }

    fn is_current_session(
        mgr: &Arc<Mutex<AsrManager>>,
        owner: &str,
        revision: i64,
        dictation_id: &str,
    ) -> bool {
        let guard = mgr.lock().unwrap_or_else(|e| e.into_inner());
        guard.active.as_ref().is_some_and(|s| {
            s.owner == owner && s.revision == revision && s.dictation_id == dictation_id
        })
    }

    fn parse_owner_revision(call: &HostCall) -> Result<(String, i64), String> {
        let data = call.data();
        let owner = data
            .get("owner")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or_else(|| "invalid_owner".to_owned())?
            .to_owned();
        let revision = data
            .get("revision")
            .and_then(Value::as_i64)
            .filter(|&r| r > 0)
            .ok_or_else(|| "invalid_revision".to_owned())?;
        Ok((owner, revision))
    }

    pub(super) fn register(
        host: &HostChannel,
        rt: Handle,
        bridge: Arc<Mutex<BridgeState>>,
        speech: Arc<Mutex<SpeechManager>>,
    ) {
        let asr_mgr = Arc::new(Mutex::new(AsrManager::new()));

        host.handle("voiceRecognition.capabilities", |call| {
            call.resolve(json!({
                "supported": true,
                "device": true,
                "host": true,
                "providers": ALLOWED_ASR_PROVIDERS,
                "maximumSeconds": MAX_ASR_SECONDS,
                "maximumBytes": MAX_ASR_BYTES,
            }));
        });

        {
            let bridge = Arc::clone(&bridge);
            let speech = Arc::clone(&speech);
            let asr_mgr = Arc::clone(&asr_mgr);
            let host_ev = host.clone();
            handle_async(host, "voiceRecognition.start", rt.clone(), move |call| {
                let bridge = Arc::clone(&bridge);
                let speech = Arc::clone(&speech);
                let asr_mgr = Arc::clone(&asr_mgr);
                let host_ev = host_ev.clone();
                async move {
                    let (owner, revision) = match parse_owner_revision(&call) {
                        Ok(v) => v,
                        Err(err) => {
                            call.reject(err);
                            return;
                        }
                    };

                    let requested_provider = call
                        .data()
                        .get("provider")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|p| !p.is_empty())
                        .map(str::to_owned);
                    if let Some(ref p) = requested_provider
                        && !ALLOWED_ASR_PROVIDERS.contains(&p.as_str())
                    {
                        call.reject("invalid_provider");
                        return;
                    }
                    let resolved_provider = requested_provider
                        .clone()
                        .unwrap_or_else(|| "local".to_owned());

                    let expected_host = call.data().get("expectedHost").cloned();
                    let (connection, tunnel) = {
                        let mut st = bridge.lock().unwrap_or_else(|e| e.into_inner());
                        let res = if expected_host.is_some() {
                            st.verify_scope_and_tunnel(expected_host.as_ref(), true)
                        } else {
                            st.selected_and_tunnel()
                        };
                        match res {
                            Ok(v) => v,
                            Err(err) => {
                                call.reject(err);
                                return;
                            }
                        }
                    };

                    // Stop active TTS playback before acquiring microphone.
                    {
                        let mut sm = speech.lock().unwrap_or_else(|e| e.into_inner());
                        sm.stop_active(None);
                        sm.stop_system_speech();
                    }

                    // Register pending session lease before async I/O so cancel during start works.
                    let dictation_id = random_uuid();
                    let pending =
                        ActiveAsrSession::new_pending(owner.clone(), revision, dictation_id.clone());
                    let cancelled = Arc::clone(&pending.cancelled);
                    let finishing = Arc::clone(&pending.finishing);
                    let latest_partial = Arc::clone(&pending.latest_partial);
                    let previous = {
                        let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
                        mgr.active.replace(pending)
                    };
                    if let Some(prev) = previous {
                        let _ = tokio::task::spawn_blocking(move || prev.abort_all(true)).await;
                    }

                    let mut ws = match DictationWsClient::connect(&connection, tunnel).await {
                        Ok(ws) => ws,
                        Err(err) => {
                            if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                                s.abort_all(false);
                            }
                            call.reject(err);
                            return;
                        }
                    };

                    if cancelled.load(Ordering::SeqCst)
                        || !is_current_session(&asr_mgr, &owner, revision, &dictation_id)
                    {
                        let _ = ws.tx.send(DictationWsOutbound::Close);
                        for t in ws.io_tasks {
                            t.abort();
                        }
                        call.reject("cancelled");
                        return;
                    }

                    // 1) Wait for server `{ "type": "ready" }`
                    let ready_res = tokio::time::timeout(Duration::from_secs(10), async {
                        while let Some(Some(raw)) = ws.rx.recv().await {
                            let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                                continue;
                            };
                            match val.get("type").and_then(Value::as_str) {
                                Some("ready") => return Ok(()),
                                Some("error") => {
                                    let msg = val
                                        .get("error")
                                        .and_then(Value::as_str)
                                        .unwrap_or("dictation_start_failed");
                                    return Err(msg.to_owned());
                                }
                                _ => {}
                            }
                        }
                        Err("dictation_ws_closed".to_owned())
                    })
                    .await;

                    match ready_res {
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => {
                            let _ = ws.tx.send(DictationWsOutbound::Close);
                            for t in ws.io_tasks {
                                t.abort();
                            }
                            if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                                s.abort_all(false);
                            }
                            call.reject(err);
                            return;
                        }
                        Err(_) => {
                            let _ = ws.tx.send(DictationWsOutbound::Close);
                            for t in ws.io_tasks {
                                t.abort();
                            }
                            if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                                s.abort_all(false);
                            }
                            call.reject("dictation_ready_timeout");
                            return;
                        }
                    }

                    // 2) Send `start` with string format expected by `/api/dictation/ws`
                    let mut start_frame = json!({
                        "type": "start",
                        "dictationId": dictation_id,
                        "format": "audio/pcm;rate=16000;bits=16;channels=1",
                    });
                    if let Some(ref p) = requested_provider
                        && let Some(obj) = start_frame.as_object_mut()
                    {
                        obj.insert("provider".into(), json!(p));
                    }
                    if let Err(err) = ws.send_json(&start_frame) {
                        let _ = ws.tx.send(DictationWsOutbound::Close);
                        for t in ws.io_tasks {
                            t.abort();
                        }
                        if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                            s.abort_all(false);
                        }
                        call.reject(err);
                        return;
                    }

                    // 3) Wait for `{ "type": "ack", "ackSeq": -1 }` before sending chunks
                    let ack_res = tokio::time::timeout(Duration::from_secs(15), async {
                        while let Some(Some(raw)) = ws.rx.recv().await {
                            let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                                continue;
                            };
                            if val.get("dictationId").and_then(Value::as_str)
                                != Some(dictation_id.as_str())
                            {
                                continue;
                            }
                            match val.get("type").and_then(Value::as_str) {
                                Some("ack")
                                    if val.get("ackSeq").and_then(Value::as_i64) == Some(-1) =>
                                {
                                    return Ok(());
                                }
                                Some("error") => {
                                    let msg = val
                                        .get("error")
                                        .and_then(Value::as_str)
                                        .unwrap_or("dictation_start_failed");
                                    return Err(msg.to_owned());
                                }
                                _ => {}
                            }
                        }
                        Err("dictation_ws_closed".to_owned())
                    })
                    .await;

                    match ack_res {
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => {
                            let _ = ws.tx.send(DictationWsOutbound::Close);
                            for t in ws.io_tasks {
                                t.abort();
                            }
                            if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                                s.abort_all(false);
                            }
                            call.reject(err);
                            return;
                        }
                        Err(_) => {
                            let _ = ws.tx.send(DictationWsOutbound::Close);
                            for t in ws.io_tasks {
                                t.abort();
                            }
                            if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                                s.abort_all(false);
                            }
                            call.reject("dictation_start_timeout");
                            return;
                        }
                    }

                    if cancelled.load(Ordering::SeqCst)
                        || !is_current_session(&asr_mgr, &owner, revision, &dictation_id)
                    {
                        let _ = ws.send_json(&json!({
                            "type": "cancel",
                            "dictationId": dictation_id,
                        }));
                        let _ = ws.tx.send(DictationWsOutbound::Close);
                        for t in ws.io_tasks {
                            t.abort();
                        }
                        call.reject("cancelled");
                        return;
                    }

                    // 4) Start macOS AudioQueue microphone capture on a blocking thread
                    let capture_res = tokio::task::spawn_blocking(MacAudioCapture::start)
                        .await
                        .map_err(|e| format!("capture_join_failed: {e}"))
                        .and_then(|r| r);
                    let (capture, mut pcm_rx) = match capture_res {
                        Ok(v) => v,
                        Err(err) => {
                            let _ = ws.send_json(&json!({
                                "type": "cancel",
                                "dictationId": dictation_id,
                            }));
                            let _ = ws.tx.send(DictationWsOutbound::Close);
                            for t in ws.io_tasks {
                                t.abort();
                            }
                            if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                                s.abort_all(false);
                            }
                            call.reject(err);
                            return;
                        }
                    };

                    // Final check in case cancel arrived while AudioQueueStart was running.
                    if cancelled.load(Ordering::SeqCst)
                        || !is_current_session(&asr_mgr, &owner, revision, &dictation_id)
                    {
                        let _ = tokio::task::spawn_blocking(move || {
                            let mut cap = capture;
                            cap.stop_and_dispose(false);
                        })
                        .await;
                        let _ = ws.send_json(&json!({
                            "type": "cancel",
                            "dictationId": dictation_id,
                        }));
                        let _ = ws.tx.send(DictationWsOutbound::Close);
                        for t in ws.io_tasks {
                            t.abort();
                        }
                        call.reject("cancelled");
                        return;
                    }

                    let (final_tx, final_rx) = oneshot::channel::<Result<String, String>>();
                    let ws_tx = ws.tx;
                    let mut ws_rx = ws.rx;
                    let io_tasks = ws.io_tasks;

                    // 5) Spawn WS reader task
                    let reader_task = {
                        let host_ev = host_ev.clone();
                        let owner = owner.clone();
                        let dictation_id = dictation_id.clone();
                        let cancelled = Arc::clone(&cancelled);
                        let finishing = Arc::clone(&finishing);
                        let latest_partial = Arc::clone(&latest_partial);
                        let asr_mgr = Arc::clone(&asr_mgr);
                        tokio::spawn(async move {
                            let mut final_tx = Some(final_tx);
                            while let Some(Some(raw)) = ws_rx.recv().await {
                                if cancelled.load(Ordering::SeqCst) {
                                    break;
                                }
                                let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                                    continue;
                                };
                                if val.get("dictationId").and_then(Value::as_str)
                                    != Some(dictation_id.as_str())
                                {
                                    continue;
                                }
                                match val.get("type").and_then(Value::as_str) {
                                    Some("partial") => {
                                        if let Some(text) = val.get("text").and_then(Value::as_str) {
                                            if let Ok(mut guard) = latest_partial.lock() {
                                                *guard = text.to_owned();
                                            }
                                            if !finishing.load(Ordering::SeqCst)
                                                && !cancelled.load(Ordering::SeqCst)
                                            {
                                                let _ = host_ev.send(
                                                    "voiceRecognition.partial",
                                                    json!({
                                                        "owner": owner,
                                                        "revision": revision,
                                                        "text": text,
                                                    }),
                                                );
                                            }
                                        }
                                    }
                                    Some("final") => {
                                        let text = val
                                            .get("text")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .to_owned();
                                        if let Some(tx) = final_tx.take() {
                                            let _ = tx.send(Ok(text));
                                        }
                                        return;
                                    }
                                    Some("error") => {
                                        let msg = val
                                            .get("error")
                                            .and_then(Value::as_str)
                                            .unwrap_or("dictation_failed")
                                            .to_owned();
                                        if let Some(tx) = final_tx.take() {
                                            let _ = tx.send(Err(msg));
                                        }
                                        if !finishing.load(Ordering::SeqCst)
                                            && !cancelled.load(Ordering::SeqCst)
                                        {
                                            if let Some(s) =
                                                take_matching_session(&asr_mgr, &owner, revision)
                                            {
                                                let _ = tokio::task::spawn_blocking(move || {
                                                    s.abort_all(false);
                                                });
                                            }
                                            let _ = host_ev.send(
                                                "voiceRecognition.invalidated",
                                                json!({
                                                    "owner": owner,
                                                    "revision": revision,
                                                }),
                                            );
                                        }
                                        return;
                                    }
                                    _ => {}
                                }
                            }
                            if let Some(tx) = final_tx.take() {
                                let _ = tx.send(Err("dictation_ws_closed".to_owned()));
                            }
                            if !finishing.load(Ordering::SeqCst)
                                && !cancelled.load(Ordering::SeqCst)
                            {
                                if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                                    let _ = tokio::task::spawn_blocking(move || {
                                        s.abort_all(false);
                                    });
                                }
                                let _ = host_ev.send(
                                    "voiceRecognition.invalidated",
                                    json!({
                                        "owner": owner,
                                        "revision": revision,
                                    }),
                                );
                            }
                        })
                    };

                    // 6) Spawn PCM audio pump task (level @ ~15Hz + base64 chunk frames + 60s/1.92MB cap)
                    let pump_task = {
                        let host_ev = host_ev.clone();
                        let owner = owner.clone();
                        let dictation_id = dictation_id.clone();
                        let ws_tx = ws_tx.clone();
                        let cancelled = Arc::clone(&cancelled);
                        let finishing = Arc::clone(&finishing);
                        let asr_mgr = Arc::clone(&asr_mgr);
                        tokio::spawn(async move {
                            let started_at = Instant::now();
                            let deadline =
                                tokio::time::Instant::now() + Duration::from_secs(MAX_ASR_SECONDS);
                            let mut last_level_emit: Option<Instant> = None;
                            let mut total_bytes: usize = 0;
                            let mut seq: i64 = 0;
                            let mut last_seq: i64 = -1;

                            loop {
                                let next_chunk = tokio::select! {
                                    chunk = pcm_rx.recv() => chunk,
                                    _ = tokio::time::sleep_until(deadline), if !finishing.load(Ordering::SeqCst) => {
                                        // 60s recording limit reached.
                                        if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                                            let _ = tokio::task::spawn_blocking(move || {
                                                s.abort_all(true);
                                            });
                                        }
                                        let _ = host_ev.send(
                                            "voiceRecognition.invalidated",
                                            json!({
                                                "owner": owner,
                                                "revision": revision,
                                            }),
                                        );
                                        break;
                                    }
                                };

                                let Some(pcm) = next_chunk else {
                                    break;
                                };
                                if cancelled.load(Ordering::SeqCst) {
                                    break;
                                }
                                if pcm.is_empty() {
                                    continue;
                                }

                                let now = Instant::now();
                                if !finishing.load(Ordering::SeqCst)
                                    && (total_bytes.saturating_add(pcm.len()) > MAX_ASR_BYTES
                                        || now.duration_since(started_at)
                                            >= Duration::from_secs(MAX_ASR_SECONDS))
                                {
                                    if let Some(s) =
                                        take_matching_session(&asr_mgr, &owner, revision)
                                    {
                                        let _ = tokio::task::spawn_blocking(move || {
                                            s.abort_all(true);
                                        });
                                    }
                                    let _ = host_ev.send(
                                        "voiceRecognition.invalidated",
                                        json!({
                                            "owner": owner,
                                            "revision": revision,
                                        }),
                                    );
                                    break;
                                }

                                if !finishing.load(Ordering::SeqCst) {
                                    let should_emit = last_level_emit.is_none_or(|prev| {
                                        now.duration_since(prev) >= Duration::from_millis(66)
                                    });
                                    if should_emit {
                                        last_level_emit = Some(now);
                                        let level = compute_pcm16_rms_level(&pcm);
                                        let _ = host_ev.send(
                                            "voiceRecognition.level",
                                            json!({
                                                "owner": owner,
                                                "revision": revision,
                                                "level": level,
                                            }),
                                        );
                                    }
                                }

                                let b64 = STANDARD.encode(&pcm);
                                let frame = json!({
                                    "type": "chunk",
                                    "dictationId": dictation_id,
                                    "seq": seq,
                                    "audio": b64,
                                });
                                if ws_tx
                                    .send(DictationWsOutbound::Text(frame.to_string()))
                                    .is_err()
                                {
                                    break;
                                }
                                last_seq = seq;
                                seq += 1;
                                total_bytes = total_bytes.saturating_add(pcm.len());
                            }
                            last_seq
                        })
                    };

                    // Install live capture + tasks into the active session.
                    let installed = {
                        let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(active) = mgr.active.as_mut()
                            && active.owner == owner
                            && active.revision == revision
                            && active.dictation_id == dictation_id
                            && !active.cancelled.load(Ordering::SeqCst)
                        {
                            active.capture = Some(capture);
                            active.ws_tx = Some(ws_tx);
                            active.pump_task = Some(pump_task);
                            active.reader_task = Some(reader_task);
                            active.io_tasks = io_tasks;
                            active.final_rx = Some(final_rx);
                            true
                        } else {
                            // Cancelled right before install: tear down immediately.
                            let _ = tokio::task::spawn_blocking(move || {
                                let mut cap = capture;
                                cap.stop_and_dispose(false);
                            });
                            pump_task.abort();
                            let _ = ws_tx.send(DictationWsOutbound::Text(
                                json!({
                                    "type": "cancel",
                                    "dictationId": dictation_id,
                                })
                                .to_string(),
                            ));
                            let _ = ws_tx.send(DictationWsOutbound::Close);
                            reader_task.abort();
                            for t in io_tasks {
                                t.abort();
                            }
                            false
                        }
                    };

                    if !installed {
                        call.reject("cancelled");
                        return;
                    }

                    call.resolve(json!({
                        "owner": owner,
                        "revision": revision,
                        "provider": resolved_provider,
                    }));
                }
            });
        }

        {
            let asr_mgr = Arc::clone(&asr_mgr);
            handle_async(host, "voiceRecognition.finish", rt.clone(), move |call| {
                let asr_mgr = Arc::clone(&asr_mgr);
                async move {
                    let (owner, revision) = match parse_owner_revision(&call) {
                        Ok(v) => v,
                        Err(err) => {
                            call.reject(err);
                            return;
                        }
                    };

                    let taken = {
                        let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
                        match mgr.active.as_mut() {
                            Some(active) if active.owner == owner && active.revision == revision => {
                                active.finishing.store(true, Ordering::SeqCst);
                                let capture = active.capture.take();
                                let pump_task = active.pump_task.take();
                                let ws_tx = active.ws_tx.clone();
                                let final_rx = active.final_rx.take();
                                let dictation_id = active.dictation_id.clone();
                                let latest_partial = Arc::clone(&active.latest_partial);
                                Some((capture, pump_task, ws_tx, final_rx, dictation_id, latest_partial))
                            }
                            _ => None,
                        }
                    };

                    let Some((capture, pump_task, ws_tx, final_rx, dictation_id, latest_partial)) =
                        taken
                    else {
                        call.reject("voice_recognition_not_active");
                        return;
                    };

                    // Stop and dispose AudioQueue, flushing any remaining buffers before closing pcm_tx.
                    if let Some(mut cap) = capture {
                        let _ = tokio::task::spawn_blocking(move || {
                            cap.stop_and_dispose(true);
                        })
                        .await;
                    }

                    // Drain all queued PCM chunks through the pump task.
                    let last_seq = match pump_task {
                        Some(task) => task.await.unwrap_or(-1),
                        None => -1,
                    };

                    // Send `finish` frame.
                    if let Some(ref tx) = ws_tx {
                        let _ = tx.send(DictationWsOutbound::Text(
                            json!({
                                "type": "finish",
                                "dictationId": dictation_id,
                                "finalSeq": last_seq,
                            })
                            .to_string(),
                        ));
                    } else {
                        if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                            let _ = tokio::task::spawn_blocking(move || s.abort_all(false)).await;
                        }
                        call.reject("dictation_ws_closed");
                        return;
                    }

                    let result = match final_rx {
                        Some(rx) => match tokio::time::timeout(Duration::from_secs(20), rx).await {
                            Ok(Ok(Ok(text))) => Ok(text),
                            Ok(Ok(Err(err))) => Err(err),
                            Ok(Err(_)) => Err("dictation_ws_closed".to_owned()),
                            Err(_) => Err("dictation_finish_timeout".to_owned()),
                        },
                        None => {
                            let fallback = latest_partial
                                .lock()
                                .map(|g| g.clone())
                                .unwrap_or_default();
                            Ok(fallback)
                        }
                    };

                    // Cleanup remaining WS tasks and session slot.
                    if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                        let _ = tokio::task::spawn_blocking(move || s.abort_all(false)).await;
                    }

                    match result {
                        Ok(text) => call.resolve(json!({ "text": text })),
                        Err(err) => call.reject(err),
                    }
                }
            });
        }

        {
            let asr_mgr = Arc::clone(&asr_mgr);
            handle_async(host, "voiceRecognition.cancel", rt, move |call| {
                let asr_mgr = Arc::clone(&asr_mgr);
                async move {
                    let owner_opt = call
                        .data()
                        .get("owner")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    let rev_opt = call.data().get("revision").and_then(Value::as_i64);

                    let removed = {
                        let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
                        let should_remove = match (&mgr.active, &owner_opt, rev_opt) {
                            (Some(active), Some(o), Some(r)) => {
                                active.owner == *o && active.revision == r
                            }
                            (Some(active), Some(o), None) => active.owner == *o,
                            (Some(_), None, _) => true,
                            (None, _, _) => false,
                        };
                        if should_remove {
                            mgr.active.take()
                        } else {
                            None
                        }
                    };

                    if let Some(session) = removed {
                        let _ = tokio::task::spawn_blocking(move || session.abort_all(true)).await;
                    }
                    call.resolve(Value::Null);
                }
            });
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod asr {
    use std::sync::{Arc, Mutex};

    use nsh_engine::HostChannel;
    use serde_json::{Value, json};
    use tokio::runtime::Handle;

    use crate::bridge::BridgeState;

    use super::{MAX_ASR_BYTES, MAX_ASR_SECONDS, SpeechManager};

    pub(super) fn register(
        host: &HostChannel,
        _rt: Handle,
        _bridge: Arc<Mutex<BridgeState>>,
        _speech: Arc<Mutex<SpeechManager>>,
    ) {
        host.handle("voiceRecognition.capabilities", |call| {
            call.resolve(json!({
                "supported": false,
                "device": false,
                "host": false,
                "providers": [],
                "maximumSeconds": MAX_ASR_SECONDS,
                "maximumBytes": MAX_ASR_BYTES,
            }));
        });
        host.handle("voiceRecognition.start", |call| {
            call.reject("voice_recognition_unsupported");
        });
        host.handle("voiceRecognition.finish", |call| {
            call.reject("voice_recognition_unsupported");
        });
        host.handle("voiceRecognition.cancel", |call| {
            call.resolve(Value::Null);
        });
    }
}

pub(crate) fn register(host: &HostChannel, rt: Handle, bridge: Arc<Mutex<BridgeState>>) {
    let speech = Arc::new(Mutex::new(SpeechManager::new()));

    // ---- speech.prepare ----
    {
        let bridge = Arc::clone(&bridge);
        let speech = Arc::clone(&speech);
        handle_async(host, "speech.prepare", rt.clone(), move |call| {
            let bridge = Arc::clone(&bridge);
            let speech = Arc::clone(&speech);
            async move {
                let owner = call
                    .data()
                    .get("owner")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("default")
                    .to_owned();

                let selected = {
                    let mut st = bridge.lock().unwrap_or_else(|e| e.into_inner());
                    st.selected_and_tunnel().ok()
                };

                let config = match selected {
                    Some((connection, tunnel)) => {
                        match perform_http_raw(
                            &connection,
                            tunnel,
                            "/api/voice/settings",
                            "GET",
                            None,
                            HashMap::new(),
                            15,
                        )
                        .await
                        {
                            Ok((status, _, _, bytes)) if (200..300).contains(&status) => {
                                serde_json::from_slice::<Value>(&bytes)
                                    .map(|v| SpeechConfig::from_settings(&v))
                                    .unwrap_or_else(|_| SpeechConfig::fallback_default())
                            }
                            _ => SpeechConfig::fallback_default(),
                        }
                    }
                    None => SpeechConfig::fallback_default(),
                };

                let public = config.public_value();
                {
                    let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                    mgr.stop_active(None);
                    mgr.owner = Some(owner);
                    mgr.config = Some(config);
                }
                call.resolve(public);
            }
        });
    }

    // ---- speech.segment ----
    {
        let bridge = Arc::clone(&bridge);
        let speech = Arc::clone(&speech);
        let host_ev = host.clone();
        handle_async(host, "speech.segment", rt.clone(), move |call| {
            let bridge = Arc::clone(&bridge);
            let speech = Arc::clone(&speech);
            let host_ev = host_ev.clone();
            async move {
                let owner = call
                    .data()
                    .get("owner")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("default")
                    .to_owned();
                let revision = call
                    .data()
                    .get("revision")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                let text = call
                    .data()
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                if text.is_empty() {
                    call.resolve(Value::Null);
                    return;
                }

                let (config, token, slot, cancelled, cancel_rx) = {
                    let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                    mgr.stop_active(None);
                    let cfg = mgr
                        .config
                        .clone()
                        .unwrap_or_else(SpeechConfig::fallback_default);
                    let token = mgr.alloc_token();
                    let slot = ChildSlot::new();
                    let cancelled = Arc::new(AtomicBool::new(false));
                    let (cancel_tx, cancel_rx) = oneshot::channel();
                    mgr.active = Some(ActivePlayback {
                        owner: owner.clone(),
                        token,
                        slot: Arc::clone(&slot),
                        temp_file: None,
                        cancelled: Arc::clone(&cancelled),
                        cancel_tx: Some(cancel_tx),
                    });
                    (cfg, token, slot, cancelled, cancel_rx)
                };

                let clear_active = |speech: &Arc<Mutex<SpeechManager>>, token: u64| {
                    let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                    if mgr.active.as_ref().is_some_and(|a| a.token == token)
                        && let Some(active) = mgr.active.take()
                    {
                        if let Some(path) = active.temp_file {
                            let _ = std::fs::remove_file(path);
                        }
                    }
                };

                if !cfg!(target_os = "macos") {
                    clear_active(&speech, token);
                    call.reject("speech_unsupported_platform");
                    return;
                }

                let mut temp_file: Option<PathBuf> = None;

                let child = if config.provider == "say" || config.provider == "browser" {
                    let voice_opt = if config.provider == "browser" {
                        (!config.browser_voice.is_empty()).then_some(config.browser_voice.clone())
                    } else {
                        (!config.say_voice.is_empty()).then_some(config.say_voice.clone())
                    };
                    if cancelled.load(Ordering::SeqCst) {
                        clear_active(&speech, token);
                        call.resolve(Value::Null);
                        return;
                    }
                    let text_for_say = text.clone();
                    let rate_for_say = config.speech_rate;
                    let spawned = tokio::task::spawn_blocking(move || {
                        spawn_say_process(&text_for_say, voice_opt.as_deref(), Some(rate_for_say))
                    })
                    .await
                    .map_err(|e| format!("say_join_failed: {e}"))
                    .and_then(|r| r);
                    match spawned {
                        Ok(child) => child,
                        Err(err) => {
                            clear_active(&speech, token);
                            call.reject(err);
                            return;
                        }
                    }
                } else {
                    let endpoint = if config.provider == "local" {
                        "/api/dictation/tts/speak"
                    } else {
                        "/api/tts/speak"
                    };
                    let conn_res = {
                        let mut st = bridge.lock().unwrap_or_else(|e| e.into_inner());
                        st.selected_and_tunnel()
                    };
                    let (connection, tunnel) = match conn_res {
                        Ok(v) => v,
                        Err(err) => {
                            clear_active(&speech, token);
                            call.reject(err);
                            return;
                        }
                    };
                    let body_bytes = match serde_json::to_vec(&json!({ "text": text })) {
                        Ok(b) => b,
                        Err(err) => {
                            clear_active(&speech, token);
                            call.reject(format!("encode_tts_body: {err}"));
                            return;
                        }
                    };
                    let mut headers = HashMap::new();
                    headers.insert("content-type".into(), "application/json".into());
                    headers.insert("accept".into(), "audio/*, application/json".into());

                    let http_future = perform_http_raw(
                        &connection,
                        tunnel,
                        endpoint,
                        "POST",
                        Some(body_bytes),
                        headers,
                        90,
                    );

                    let http_res = tokio::select! {
                        res = http_future => Some(res),
                        _ = cancel_rx => None,
                    };

                    let Some(res) = http_res else {
                        clear_active(&speech, token);
                        call.resolve(Value::Null);
                        return;
                    };

                    if cancelled.load(Ordering::SeqCst) {
                        clear_active(&speech, token);
                        call.resolve(Value::Null);
                        return;
                    }

                    let (status, content_type, _, audio_bytes) = match res {
                        Ok(v) => v,
                        Err(err) => {
                            clear_active(&speech, token);
                            call.reject(err);
                            return;
                        }
                    };

                    if !(200..300).contains(&status) || audio_bytes.is_empty() {
                        clear_active(&speech, token);
                        call.reject(extract_http_error(status, &audio_bytes));
                        return;
                    }

                    let ext = audio_extension(&config.provider, &content_type);
                    let path = std::env::temp_dir().join(format!("yuri-tts-{}.{ext}", random_uuid()));
                    if let Err(err) = write_atomic_private(&path, &audio_bytes) {
                        clear_active(&speech, token);
                        call.reject(err);
                        return;
                    }
                    temp_file = Some(path.clone());
                    {
                        let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(active) = mgr.active.as_mut()
                            && active.token == token
                        {
                            active.temp_file = Some(path.clone());
                        }
                    }

                    if cancelled.load(Ordering::SeqCst) {
                        let _ = std::fs::remove_file(&path);
                        clear_active(&speech, token);
                        call.resolve(Value::Null);
                        return;
                    }

                    let path_for_play = path.clone();
                    let rate_for_play = config.speech_rate;
                    let spawned = tokio::task::spawn_blocking(move || {
                        spawn_afplay_process(&path_for_play, rate_for_play)
                    })
                    .await
                    .map_err(|e| format!("afplay_join_failed: {e}"))
                    .and_then(|r| r);
                    match spawned {
                        Ok(child) => child,
                        Err(err) => {
                            let _ = std::fs::remove_file(&path);
                            clear_active(&speech, token);
                            call.reject(err);
                            return;
                        }
                    }
                };

                slot.set(child);
                let _ = host_ev.send(
                    "speech.playing",
                    json!({
                        "owner": owner,
                        "revision": revision,
                    }),
                );

                let slot_wait = Arc::clone(&slot);
                let cancelled_wait = Arc::clone(&cancelled);
                let wait_res = tokio::task::spawn_blocking(move || {
                    slot_wait.wait_exit(&cancelled_wait)
                })
                .await;

                if let Some(path) = temp_file.take() {
                    let _ = std::fs::remove_file(path);
                }
                clear_active(&speech, token);

                if cancelled.load(Ordering::SeqCst) {
                    call.resolve(Value::Null);
                    return;
                }

                match wait_res {
                    Ok(Ok(Some(status))) if status.success() => call.resolve(Value::Null),
                    Ok(Ok(None)) => call.resolve(Value::Null),
                    Ok(Ok(Some(status))) => {
                        call.reject(format!("speech_exit_{}", status.code().unwrap_or(-1)));
                    }
                    Ok(Err(err)) => call.reject(err),
                    Err(err) => call.reject(format!("speech_join_failed: {err}")),
                }
            }
        });
    }

    // ---- speech.stop ----
    {
        let speech = Arc::clone(&speech);
        host.handle("speech.stop", move |call| {
            let owner = call
                .data()
                .get("owner")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
            mgr.stop_active(owner);
            call.resolve(Value::Null);
        });
    }

    // ---- speech.release ----
    {
        let speech = Arc::clone(&speech);
        host.handle("speech.release", move |call| {
            let owner = call
                .data()
                .get("owner")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
            mgr.stop_active(owner);
            if owner.is_none() || mgr.owner.as_deref() == owner {
                mgr.owner = None;
                mgr.config = None;
            }
            call.resolve(Value::Null);
        });
    }

    // ---- speech.awake ----
    host.handle("speech.awake", |call| {
        call.resolve(json!({ "supported": false, "enabled": false }));
    });

    // ---- speech.voices ----
    {
        let bridge = Arc::clone(&bridge);
        handle_async(host, "speech.voices", rt.clone(), move |call| {
            let bridge = Arc::clone(&bridge);
            async move {
                let expected_host = call.data().get("expectedHost").cloned();
                if let Some(ref scope) = expected_host {
                    let check = {
                        let mut st = bridge.lock().unwrap_or_else(|e| e.into_inner());
                        st.verify_scope_and_tunnel(Some(scope), true)
                    };
                    if let Err(err) = check {
                        call.reject(err);
                        return;
                    }
                }

                let rows = tokio::task::spawn_blocking(list_macos_say_voices)
                    .await
                    .unwrap_or_default();

                // SettingsVoiceCatalog passes `expectedHost` and expects `{ voices: [{ identifier, name, language }] }`.
                // Bare `speech.voices` callers receive `[{ id, name, lang }]`.
                if expected_host.is_some() {
                    let voices: Vec<Value> = rows
                        .into_iter()
                        .map(|(identifier, name, language)| {
                            json!({
                                "identifier": identifier,
                                "name": name,
                                "language": language,
                            })
                        })
                        .collect();
                    call.resolve(json!({ "voices": voices }));
                } else {
                    let voices: Vec<Value> = rows
                        .into_iter()
                        .map(|(_identifier, name, lang)| {
                            json!({
                                "id": name,
                                "name": name,
                                "lang": lang,
                            })
                        })
                        .collect();
                    call.resolve(json!(voices));
                }
            }
        });
    }

    // ---- systemSpeech.* ----
    host.handle("systemSpeech.available", |call| {
        call.resolve(json!(cfg!(target_os = "macos")));
    });

    {
        let speech = Arc::clone(&speech);
        handle_async(host, "systemSpeech.start", rt.clone(), move |call| {
            let speech = Arc::clone(&speech);
            async move {
                if !cfg!(target_os = "macos") {
                    call.reject("system_speech_unsupported");
                    return;
                }
                let text = call
                    .data()
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                if text.is_empty() {
                    call.reject("system_speech_text_required");
                    return;
                }
                let voice = call
                    .data()
                    .get("voice")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let rate = call
                    .data()
                    .get("rate")
                    .and_then(Value::as_f64)
                    .filter(|r| r.is_finite());

                let (token, slot, cancelled) = {
                    let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                    mgr.stop_system_speech();
                    let token = mgr.alloc_token();
                    let slot = ChildSlot::new();
                    let cancelled = Arc::new(AtomicBool::new(false));
                    mgr.system_speech = Some(ActiveSystemSpeech {
                        token,
                        slot: Arc::clone(&slot),
                        cancelled: Arc::clone(&cancelled),
                    });
                    (token, slot, cancelled)
                };

                let text_for_say = text.clone();
                let voice_for_say = voice.clone();
                let spawned = tokio::task::spawn_blocking(move || {
                    spawn_say_process(&text_for_say, voice_for_say.as_deref(), rate)
                })
                .await
                .map_err(|e| format!("system_speech_join_failed: {e}"))
                .and_then(|r| r);
                let child = match spawned {
                    Ok(c) => c,
                    Err(err) => {
                        let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                        if mgr.system_speech.as_ref().is_some_and(|s| s.token == token) {
                            mgr.system_speech = None;
                        }
                        call.reject(err);
                        return;
                    }
                };
                slot.set(child);

                let slot_wait = Arc::clone(&slot);
                let cancelled_wait = Arc::clone(&cancelled);
                let wait_res = tokio::task::spawn_blocking(move || {
                    slot_wait.wait_exit(&cancelled_wait)
                })
                .await;

                {
                    let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                    if mgr.system_speech.as_ref().is_some_and(|s| s.token == token) {
                        mgr.system_speech = None;
                    }
                }

                if cancelled.load(Ordering::SeqCst) {
                    call.resolve(Value::Null);
                    return;
                }
                match wait_res {
                    Ok(Ok(Some(status))) if status.success() => call.resolve(Value::Null),
                    Ok(Ok(None)) => call.resolve(Value::Null),
                    Ok(Ok(Some(status))) => {
                        call.reject(format!("system_speech_exit_{}", status.code().unwrap_or(-1)));
                    }
                    Ok(Err(err)) => call.reject(err),
                    Err(err) => call.reject(format!("system_speech_join_failed: {err}")),
                }
            }
        });
    }

    for name in ["systemSpeech.stop", "systemSpeech.abort"] {
        let speech = Arc::clone(&speech);
        host.handle(name, move |call| {
            let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
            mgr.stop_system_speech();
            call.resolve(Value::Null);
        });
    }

    // ---- voiceRecognition.* ----
    asr::register(host, rt, bridge, speech);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn speech_config_parses_host_voice_settings() {
        let val = json!({
            "showMessageTTSButtons": true,
            "voiceProvider": "volcengine",
            "ttsInputMode": "final",
            "speechRate": 1.25,
            "sayVoice": "Samantha",
            "browserVoice": "Tingting",
            "voice": "zh_female_vv_uranus_bigtts"
        });
        let cfg = SpeechConfig::from_settings(&val);
        assert!(cfg.visible);
        assert_eq!(cfg.provider, "volcengine");
        assert_eq!(cfg.mode, "final");
        assert!((cfg.speech_rate - 1.25).abs() < f64::EPSILON);
        assert_eq!(cfg.say_voice, "Samantha");
        assert_eq!(cfg.browser_voice, "Tingting");
    }

    #[test]
    fn speech_config_handles_tts_enabled_and_summary_mode() {
        let enabled = SpeechConfig::from_settings(&json!({
            "ttsEnabled": true,
            "summaryMode": true,
            "voiceProvider": "invalid-provider"
        }));
        assert!(enabled.visible);
        assert_eq!(enabled.provider, default_tts_provider());
        assert_eq!(enabled.mode, "summarized");

        let hidden = SpeechConfig::from_settings(&json!({
            "ttsEnabled": true,
            "showMessageTTSButtons": false,
            "summaryMode": false
        }));
        assert!(!hidden.visible);
        assert_eq!(hidden.mode, "sanitized");

        let disabled = SpeechConfig::from_settings(&json!({
            "ttsEnabled": false,
            "showMessageTTSButtons": true
        }));
        assert!(!disabled.visible);
    }

    #[test]
    fn parse_say_voices_handles_spaces_unicode_and_duplicates() {
        let sample = "\
Albert              en_US    # Hello! My name is Albert.\n\
Bad News            en_US    # The light you see at the end of the tunnel.\n\
Eddy (英语（美国）)   en_US    # Hello! My name is Eddy.\n\
Eddy (英语（美国）)   en_US    # Duplicate test.\n\
MalformedLineWithoutLocale\n";
        let voices = parse_say_voices_output(sample);
        assert_eq!(voices.len(), 4);
        assert_eq!(voices[0].1, "Albert");
        assert_eq!(voices[0].2, "en-US");
        assert_eq!(voices[1].1, "Bad News");
        assert_eq!(voices[1].2, "en-US");
        assert_eq!(voices[2].1, "Eddy (英语（美国）)");
        assert_eq!(voices[2].2, "en-US");
        assert_ne!(voices[2].0, voices[3].0);
    }

    #[test]
    fn rate_and_audio_extension_helpers() {
        assert_eq!(rate_to_say_wpm(1.0), 185);
        assert_eq!(rate_to_say_wpm(0.5), 93);
        assert_eq!(rate_to_say_wpm(2.0), 370);
        assert_eq!(rate_to_say_wpm(f64::NAN), 185);

        assert_eq!(audio_extension("local", "audio/wav"), "wav");
        assert_eq!(audio_extension("local", ""), "wav");
        assert_eq!(audio_extension("volcengine", "audio/mpeg"), "mp3");
        assert_eq!(audio_extension("openai", "audio/wav; charset=binary"), "wav");
        assert_eq!(audio_extension("openai", ""), "mp3");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn pcm16_rms_level_is_normalized() {
        assert_eq!(asr::compute_pcm16_rms_level_for_test(&[]), 0.0);
        let silence = vec![0u8; 3200];
        assert_eq!(asr::compute_pcm16_rms_level_for_test(&silence), 0.0);

        let loud: Vec<u8> = std::iter::repeat_n(i16::MAX.to_le_bytes(), 160)
            .flatten()
            .collect();
        assert_eq!(asr::compute_pcm16_rms_level_for_test(&loud), 1.0);

        let quiet: Vec<u8> = std::iter::repeat_n((1638i16).to_le_bytes(), 160)
            .flatten()
            .collect();
        let level = asr::compute_pcm16_rms_level_for_test(&quiet);
        assert!(level > 0.15 && level < 0.25, "unexpected level: {level}");
    }
}
