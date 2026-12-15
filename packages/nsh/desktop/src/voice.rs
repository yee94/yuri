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
use crate::volcengine_voice::{VolcengineTtsEvent, request_tts_ticket, stream_volcengine_tts};

const ALLOWED_TTS_PROVIDERS: [&str; 6] = [
    "browser",
    "local",
    "say",
    "openai",
    "openai-compatible",
    "volcengine",
];
const ALLOWED_TTS_MODES: [&str; 4] = ["final", "sanitized", "raw", "summarized"];
const ALLOWED_ASR_PROVIDERS: [&str; 4] = ["local", "openai-compatible", "volcengine", "plugin:*"];
const MAX_ASR_SECONDS: u64 = 60;
const MAX_ASR_BYTES: usize = 1_920_000;

#[derive(Clone, Debug)]
struct SpeechConfig {
    visible: bool,
    provider: String,
    mode: String,
    speech_rate: f64,
    speech_pitch: f64,
    speech_volume: f64,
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
            speech_pitch: 1.0,
            speech_volume: 1.0,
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

        let speech_pitch = obj
            .get("speechPitch")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.5, 2.0))
            .unwrap_or(1.0);

        let speech_volume = obj
            .get("speechVolume")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 1.0))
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
            speech_pitch,
            speech_volume,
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

// ---- macOS AudioToolbox 24 kHz mono PCM16LE Streaming Output ----

#[cfg(target_os = "macos")]
mod pcm_output {
    use std::collections::VecDeque;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::Duration;

    use crate::volcengine_voice::VOLCENGINE_TTS_SAMPLE_RATE;

    type OSStatus = i32;
    type AudioQueueRef = *mut c_void;

    const AUDIO_FORMAT_LINEAR_PCM: u32 = u32::from_be_bytes(*b"lpcm");
    const LINEAR_PCM_FLAG_SIGNED_INT: u32 = 1 << 2;
    const LINEAR_PCM_FLAG_PACKED: u32 = 1 << 3;
    const K_AUDIO_QUEUE_PARAM_VOLUME: u32 = 1;
    const K_AUDIO_TIME_STAMP_SAMPLE_TIME_VALID: u32 = 1 << 0;
    const OUTPUT_BUFFER_BYTES: u32 = 16_384; // ~341ms at 24 kHz mono PCM16LE
    const OUTPUT_BUFFER_COUNT: usize = 8;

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

    #[repr(C)]
    #[derive(Default)]
    struct SmpteTime {
        m_subframes: i16,
        m_subframe_divisor: i16,
        m_counter: u32,
        m_type: u32,
        m_flags: u32,
        m_hours: i16,
        m_minutes: i16,
        m_seconds: i16,
        m_frames: i16,
    }

    #[repr(C)]
    #[derive(Default)]
    struct AudioTimeStamp {
        m_sample_time: f64,
        m_host_time: u64,
        m_rate_scalar: f64,
        m_word_clock_time: u64,
        m_smpte_time: SmpteTime,
        m_flags: u32,
        m_reserved: u32,
    }

    type AudioQueueOutputCallback = unsafe extern "C" fn(
        in_user_data: *mut c_void,
        in_aq: AudioQueueRef,
        in_buffer: *mut AudioQueueBuffer,
    );

    #[link(name = "AudioToolbox", kind = "framework")]
    unsafe extern "C" {
        fn AudioQueueNewOutput(
            in_format: *const AudioStreamBasicDescription,
            in_callback_proc: AudioQueueOutputCallback,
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
        fn AudioQueueSetParameter(
            in_aq: AudioQueueRef,
            in_param_id: u32,
            in_value: f32,
        ) -> OSStatus;
        fn AudioQueueStart(in_aq: AudioQueueRef, in_start_time: *const c_void) -> OSStatus;
        fn AudioQueueFlush(in_aq: AudioQueueRef) -> OSStatus;
        fn AudioQueueStop(in_aq: AudioQueueRef, in_immediate: u8) -> OSStatus;
        fn AudioQueueDispose(in_aq: AudioQueueRef, in_immediate: u8) -> OSStatus;
        fn AudioQueueGetCurrentTime(
            in_aq: AudioQueueRef,
            in_timeline: *const c_void,
            out_time_stamp: *mut AudioTimeStamp,
            out_timeline_discontinuity: *mut u8,
        ) -> OSStatus;
    }

    struct BufferPoolState {
        free: VecDeque<usize>,
        in_flight: usize,
        disposed: bool,
    }

    struct OutputCallbackCtx {
        state: Mutex<BufferPoolState>,
        cvar: Condvar,
    }

    unsafe extern "C" fn audio_output_callback(
        in_user_data: *mut c_void,
        _in_aq: AudioQueueRef,
        in_buffer: *mut AudioQueueBuffer,
    ) {
        if in_user_data.is_null() || in_buffer.is_null() {
            return;
        }
        // SAFETY: `in_user_data` points to an `OutputCallbackCtx` alive until after `AudioQueueDispose`.
        let ctx = unsafe { &*(in_user_data as *const OutputCallbackCtx) };
        let mut guard = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.in_flight = guard.in_flight.saturating_sub(1);
        if !guard.disposed {
            guard.free.push_back(in_buffer as usize);
        }
        ctx.cvar.notify_all();
    }

    struct InnerOutput {
        queue: AudioQueueRef,
        ctx_ptr: *mut OutputCallbackCtx,
        started: bool,
        disposed: bool,
    }

    // SAFETY: Access to `InnerOutput` is serialized by `Mutex<InnerOutput>`.
    unsafe impl Send for InnerOutput {}

    impl InnerOutput {
        fn stop_and_dispose(&mut self) {
            if self.disposed {
                return;
            }
            self.disposed = true;
            // SAFETY: `ctx_ptr` is valid until dropped below, after `AudioQueueDispose`.
            let ctx = unsafe { &*self.ctx_ptr };
            {
                let mut guard = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                guard.disposed = true;
                guard.free.clear();
                ctx.cvar.notify_all();
            }
            // SAFETY: `self.queue` is valid and disposed once; `inImmediate = 1` waits for callbacks.
            unsafe {
                let _ = AudioQueueStop(self.queue, 1);
                let _ = AudioQueueDispose(self.queue, 1);
            }
            // SAFETY: queue is disposed; no callback can access `ctx_ptr`.
            unsafe {
                drop(Box::from_raw(self.ctx_ptr));
            }
            self.queue = std::ptr::null_mut();
            self.ctx_ptr = std::ptr::null_mut();
        }
    }

    impl Drop for InnerOutput {
        fn drop(&mut self) {
            self.stop_and_dispose();
        }
    }

    pub(super) struct MacAudioOutput {
        inner: Mutex<InnerOutput>,
        ctx_wake: Arc<AtomicBool>,
    }

    impl MacAudioOutput {
        pub(super) fn new(pitch: f64, volume: f64) -> Result<Arc<Self>, String> {
            let playback_rate = 2.0_f64.powf(pitch.clamp(0.5, 2.0) - 1.0);
            let sample_rate = (f64::from(VOLCENGINE_TTS_SAMPLE_RATE) * playback_rate).clamp(8_000.0, 96_000.0);
            let ctx = Box::new(OutputCallbackCtx {
                state: Mutex::new(BufferPoolState {
                    free: VecDeque::with_capacity(OUTPUT_BUFFER_COUNT),
                    in_flight: 0,
                    disposed: false,
                }),
                cvar: Condvar::new(),
            });
            let ctx_ptr = Box::into_raw(ctx);

            let format = AudioStreamBasicDescription {
                m_sample_rate: sample_rate,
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
            // SAFETY: `format` is valid for call duration; `ctx_ptr` outlives `queue`.
            let status = unsafe {
                AudioQueueNewOutput(
                    &format,
                    audio_output_callback,
                    ctx_ptr as *mut c_void,
                    std::ptr::null(),
                    std::ptr::null(),
                    0,
                    &mut queue,
                )
            };
            if status != 0 || queue.is_null() {
                // SAFETY: queue was not created; drop `ctx_ptr`.
                unsafe {
                    drop(Box::from_raw(ctx_ptr));
                }
                return Err(format!("audio_queue_new_output_failed:{status}"));
            }

            let mut inner = InnerOutput {
                queue,
                ctx_ptr,
                started: false,
                disposed: false,
            };

            let clamped_vol = volume.clamp(0.0, 1.0) as f32;
            // SAFETY: `inner.queue` is a valid output queue.
            unsafe {
                let _ = AudioQueueSetParameter(inner.queue, K_AUDIO_QUEUE_PARAM_VOLUME, clamped_vol);
            }

            for _ in 0..OUTPUT_BUFFER_COUNT {
                let mut buf: *mut AudioQueueBuffer = std::ptr::null_mut();
                // SAFETY: `inner.queue` is valid.
                let alloc_status = unsafe {
                    AudioQueueAllocateBuffer(inner.queue, OUTPUT_BUFFER_BYTES, &mut buf)
                };
                if alloc_status != 0 || buf.is_null() {
                    inner.stop_and_dispose();
                    return Err(format!("audio_queue_output_alloc_failed:{alloc_status}"));
                }
                // SAFETY: `ctx_ptr` is valid and owned by `inner`.
                let ctx_ref = unsafe { &*inner.ctx_ptr };
                let mut guard = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                guard.free.push_back(buf as usize);
            }

            Ok(Arc::new(Self {
                inner: Mutex::new(inner),
                ctx_wake: Arc::new(AtomicBool::new(false)),
            }))
        }

        pub(super) fn start(&self) -> Result<(), String> {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.disposed || self.ctx_wake.load(Ordering::SeqCst) {
                return Err("cancelled".to_owned());
            }
            if inner.started {
                return Ok(());
            }
            // SAFETY: `inner.queue` is valid and buffers may already be enqueued.
            let status = unsafe { AudioQueueStart(inner.queue, std::ptr::null()) };
            if status != 0 {
                return Err(format!("audio_queue_output_start_failed:{status}"));
            }
            inner.started = true;
            Ok(())
        }

        pub(super) fn enqueue_pcm(&self, pcm: &[u8], cancelled: &AtomicBool) -> Result<(), String> {
            let mut offset = 0usize;
            while offset < pcm.len() {
                if cancelled.load(Ordering::SeqCst) || self.ctx_wake.load(Ordering::SeqCst) {
                    return Err("cancelled".to_owned());
                }
                let take = (pcm.len() - offset).min(OUTPUT_BUFFER_BYTES as usize) & !1;
                if take == 0 {
                    break;
                }
                let slice = &pcm[offset..offset + take];

                let buf_addr = loop {
                    if cancelled.load(Ordering::SeqCst) || self.ctx_wake.load(Ordering::SeqCst) {
                        return Err("cancelled".to_owned());
                    }
                    let (ctx_ptr, disposed) = {
                        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        (inner.ctx_ptr, inner.disposed)
                    };
                    if disposed || ctx_ptr.is_null() {
                        return Err("cancelled".to_owned());
                    }
                    // Acquire buffer under inner lock to prevent concurrent dispose while referencing ctx_ptr.
                    let maybe_buf = {
                        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        if inner.disposed || inner.ctx_ptr.is_null() {
                            return Err("cancelled".to_owned());
                        }
                        // SAFETY: `inner` mutex guarantees `ctx_ptr` cannot be disposed while held.
                        let ctx_ref = unsafe { &*inner.ctx_ptr };
                        let mut st = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                        if st.disposed {
                            return Err("cancelled".to_owned());
                        }
                        st.free.pop_front()
                    };
                    if let Some(addr) = maybe_buf {
                        break addr;
                    }
                    std::thread::sleep(Duration::from_millis(12));
                };

                {
                    let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if inner.disposed
                        || cancelled.load(Ordering::SeqCst)
                        || self.ctx_wake.load(Ordering::SeqCst)
                    {
                        return Err("cancelled".to_owned());
                    }
                    let buf = buf_addr as *mut AudioQueueBuffer;
                    // SAFETY: `buf` came from `AudioQueueAllocateBuffer` with capacity `OUTPUT_BUFFER_BYTES >= take`.
                    unsafe {
                        std::ptr::copy_nonoverlapping(
                            slice.as_ptr(),
                            (*buf).m_audio_data as *mut u8,
                            take,
                        );
                        (*buf).m_audio_data_byte_size = take as u32;
                    }
                    // SAFETY: `inner.ctx_ptr` is valid while `inner` lock is held.
                    let ctx_ref = unsafe { &*inner.ctx_ptr };
                    {
                        let mut st = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                        st.in_flight += 1;
                    }
                    // SAFETY: `inner.queue` and `buf` are valid.
                    let status = unsafe {
                        AudioQueueEnqueueBuffer(inner.queue, buf, 0, std::ptr::null())
                    };
                    if status != 0 {
                        let mut st = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                        st.in_flight = st.in_flight.saturating_sub(1);
                        st.free.push_back(buf_addr);
                        return Err(format!("audio_queue_output_enqueue_failed:{status}"));
                    }
                }

                offset += take;
            }
            Ok(())
        }

        pub(super) fn drain(&self, cancelled: &AtomicBool) -> Result<(), String> {
            {
                let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if inner.disposed || cancelled.load(Ordering::SeqCst) {
                    return Ok(());
                }
                // SAFETY: `inner.queue` is valid.
                unsafe {
                    let _ = AudioQueueFlush(inner.queue);
                }
            }
            loop {
                if cancelled.load(Ordering::SeqCst) || self.ctx_wake.load(Ordering::SeqCst) {
                    return Ok(());
                }
                let remaining = {
                    let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if inner.disposed || inner.ctx_ptr.is_null() {
                        return Ok(());
                    }
                    // SAFETY: `inner.ctx_ptr` is alive while `inner` lock is held.
                    let ctx_ref = unsafe { &*inner.ctx_ptr };
                    let st = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.in_flight
                };
                if remaining == 0 {
                    return Ok(());
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        pub(super) fn current_position_secs(&self) -> Option<f64> {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.disposed || !inner.started || inner.queue.is_null() {
                return None;
            }
            let mut ts = AudioTimeStamp::default();
            // SAFETY: `inner.queue` is valid; `ts` is initialized.
            let status = unsafe {
                AudioQueueGetCurrentTime(
                    inner.queue,
                    std::ptr::null(),
                    &mut ts,
                    std::ptr::null_mut(),
                )
            };
            if status == 0
                && (ts.m_flags & K_AUDIO_TIME_STAMP_SAMPLE_TIME_VALID) != 0
                && ts.m_sample_time.is_finite()
                && ts.m_sample_time >= 0.0
            {
                Some(ts.m_sample_time / f64::from(VOLCENGINE_TTS_SAMPLE_RATE))
            } else {
                None
            }
        }

        pub(super) fn stop(&self) {
            self.ctx_wake.store(true, Ordering::SeqCst);
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.stop_and_dispose();
        }
    }
}

struct ActivePlayback {
    owner: String,
    token: u64,
    slot: Arc<ChildSlot>,
    #[cfg(target_os = "macos")]
    pcm_out: Option<Arc<pcm_output::MacAudioOutput>>,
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
        #[cfg(target_os = "macos")]
        if let Some(out) = self.pcm_out.take() {
            out.stop();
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
    prepared: HashMap<String, (Value, SpeechConfig)>,
    preparing: HashMap<String, u64>,
    next_token: u64,
    active: Option<ActivePlayback>,
    system_speech: Option<ActiveSystemSpeech>,
}

impl SpeechManager {
    fn new() -> Self {
        Self {
            prepared: HashMap::new(),
            preparing: HashMap::new(),
            next_token: 0,
            active: None,
            system_speech: None,
        }
    }

    fn segment_settings(
        &self,
        owner: &str,
        expected: Option<&Value>,
    ) -> Result<&(Value, SpeechConfig), &'static str> {
        let prepared = self.prepared.get(owner).ok_or("speech_unavailable")?;
        if expected.is_some_and(|scope| scope != &prepared.0) {
            return Err("host_scope_stale");
        }
        Ok(prepared)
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

    fn invalidate(&mut self) -> Vec<String> {
        self.stop_active(None);
        self.stop_system_speech();
        self.preparing.clear();
        self.prepared.drain().map(|(owner, _)| owner).collect()
    }
}

#[derive(Clone)]
pub(crate) struct VoiceInvalidator {
    host: HostChannel,
    speech: Arc<Mutex<SpeechManager>>,
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    asr: Arc<Mutex<asr::AsrManager>>,
}

impl VoiceInvalidator {
    pub(crate) fn invalidate_speech(&self) {
        let previous_owners = {
            let mut mgr = self.speech.lock().unwrap_or_else(|e| e.into_inner());
            mgr.invalidate()
        };
        for owner in previous_owners {
            let _ = self.host.send("speech.invalidated", json!({ "owner": owner }));
        }
        let _ = self.host.send("voiceSettings.changed", json!({}));
    }

    pub(crate) fn invalidate_all(&self) {
        self.invalidate_speech();
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        {
            let taken = {
                let mut mgr = self.asr.lock().unwrap_or_else(|e| e.into_inner());
                mgr.take_active()
            };
            if let Some((owner, revision, session)) = taken {
                std::thread::spawn(move || {
                    session.abort_all(true);
                });
                let _ = self.host.send(
                    "voiceRecognition.invalidated",
                    json!({ "owner": owner, "revision": revision }),
                );
            }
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

fn header_f64(headers: &HashMap<String, String>, key: &str, min: f64, max: f64) -> Option<f64> {
    headers
        .get(key)
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= min && *v <= max)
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

fn spawn_afplay_process(path: &PathBuf, pitch: f64, volume: f64) -> Result<Child, String> {
    if !cfg!(target_os = "macos") {
        return Err("afplay_unsupported".to_owned());
    }
    let mut cmd = Command::new("/usr/bin/afplay");
    if volume.is_finite() {
        cmd.arg("-v").arg(format!("{:.3}", volume.clamp(0.0, 1.0)));
    }
    if pitch.is_finite() && (pitch - 1.0).abs() > 0.001 {
        let rate = 2.0_f64.powf(pitch.clamp(0.5, 2.0) - 1.0).clamp(0.5, 2.0);
        cmd.arg("-r").arg(format!("{rate:.3}"));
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

// ---- macOS AudioToolbox / Windows winmm PCM16LE 16kHz mono capture + Streaming/Direct/File ASR ----

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod asr {
    use std::collections::HashMap;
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

    use crate::bridge::{BridgeState, handle_async, perform_http_raw};
    use crate::os::random_uuid;
    use crate::relay::{
        RelayTunnel, RelayWsMessage, close_relay_ws, send_relay_ws_binary, send_relay_ws_text,
    };
    use crate::store::SavedConnection;
    use crate::volcengine_voice::{
        ASR_PCM_SAMPLE_RATE, VolcengineAsrTicket, build_wav_pcm16le, decode_asr_frame,
        encode_asr_frame, encode_asr_start_frame, is_allowed_asr_provider,
        parse_asr_settings_authority, request_asr_ticket,
    };

    use super::{ALLOWED_ASR_PROVIDERS, MAX_ASR_BYTES, MAX_ASR_SECONDS, SpeechManager};

    const CAPTURE_BUFFER_BYTES: u32 = 640; // 20ms of 16kHz mono PCM16LE (matches 20ms Opus frame)
    const CAPTURE_BUFFER_COUNT: usize = 8;
    const HOST_CHUNK_TARGET_BYTES: usize = 3_200; // 100ms batching for Host WS frames
    const VOLCENGINE_ASR_CHUNK_BYTES: usize = 6_400; // 200ms
    const CAPTURE_LIVE_AUDIO_FALLBACK_MS: u64 = 1_200;

    #[cfg(target_os = "macos")]
    type OSStatus = i32;
    #[cfg(target_os = "macos")]
    type AudioQueueRef = *mut c_void;

    #[cfg(target_os = "macos")]
    const AUDIO_FORMAT_LINEAR_PCM: u32 = u32::from_be_bytes(*b"lpcm");
    #[cfg(target_os = "macos")]
    const AUDIO_FORMAT_OPUS: u32 = u32::from_be_bytes(*b"opus");
    #[cfg(target_os = "macos")]
    const AUDIO_CONVERTER_ENCODE_BIT_RATE: u32 = u32::from_be_bytes(*b"brat");
    #[cfg(target_os = "macos")]
    const LINEAR_PCM_FLAG_SIGNED_INT: u32 = 1 << 2;
    #[cfg(target_os = "macos")]
    const LINEAR_PCM_FLAG_PACKED: u32 = 1 << 3;
    #[cfg(target_os = "macos")]
    const CAPTURE_SAMPLE_RATE: f64 = 16_000.0;

    const DICTATION_BINARY_MAGIC: [u8; 2] = [0x59, 0x44]; // "YD"
    const DICTATION_CODEC_PCM16: u8 = 0;
    const DICTATION_CODEC_IMA_ADPCM: u8 = 1;
    const DICTATION_CODEC_OPUS: u8 = 2;

    const IMA_INDEX_TABLE: [i32; 16] = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];
    const IMA_STEP_TABLE: [i32; 89] = [
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60,
        66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371,
        408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707,
        1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132,
        7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623,
        27086, 29794, 32767,
    ];

    fn encode_ima_adpcm_block(pcm16le: &[u8]) -> (Vec<u8>, u8) {
        let sample_count = pcm16le.len() / 2;
        if sample_count == 0 {
            return (Vec::new(), 0);
        }
        let mut predictor = i16::from_le_bytes([pcm16le[0], pcm16le[1]]) as i32;
        let mut step_index: i32 = 0;
        let remaining = sample_count - 1;
        let data_bytes = remaining.div_ceil(2);
        let mut out = Vec::with_capacity(4 + data_bytes);
        out.extend_from_slice(&(predictor as i16).to_le_bytes());
        out.push(0); // initial stepIndex
        out.push(0); // reserved
        let mut low_half = true;
        let mut packed: u8 = 0;
        for i in 1..sample_count {
            let sample = i16::from_le_bytes([pcm16le[i * 2], pcm16le[i * 2 + 1]]) as i32;
            let mut diff = sample - predictor;
            let mut code: usize = 0;
            if diff < 0 {
                code = 8;
                diff = -diff;
            }
            let mut step = IMA_STEP_TABLE[step_index as usize];
            let mut vpdiff = step >> 3;
            if diff >= step {
                code |= 4;
                diff -= step;
                vpdiff += step;
            }
            step >>= 1;
            if diff >= step {
                code |= 2;
                diff -= step;
                vpdiff += step;
            }
            step >>= 1;
            if diff >= step {
                code |= 1;
                vpdiff += step;
            }
            predictor = if (code & 8) != 0 {
                (predictor - vpdiff).max(-32768)
            } else {
                (predictor + vpdiff).min(32767)
            };
            step_index = (step_index + IMA_INDEX_TABLE[code]).clamp(0, 88);
            if low_half {
                packed = (code & 0x0f) as u8;
                low_half = false;
            } else {
                out.push(packed | (((code & 0x0f) as u8) << 4));
                low_half = true;
            }
        }
        let has_pad = !low_half;
        if has_pad {
            out.push(packed);
        }
        (out, if has_pad { 1 } else { 0 })
    }

    fn build_dictation_binary_frame(codec: u8, flags: u8, seq: u32, payload: &[u8]) -> Vec<u8> {
        let mut frame = Vec::with_capacity(8 + payload.len());
        frame.extend_from_slice(&DICTATION_BINARY_MAGIC);
        frame.push(codec);
        frame.push(flags);
        frame.extend_from_slice(&seq.to_be_bytes());
        frame.extend_from_slice(payload);
        frame
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum HostChunkMode {
        LegacyJsonBase64,
        BinaryPcm,
        BinaryImaAdpcm,
        BinaryOpus,
    }

    #[cfg(target_os = "macos")]
    mod mac_opus {
        use std::ffi::c_void;

        use super::{
            AUDIO_CONVERTER_ENCODE_BIT_RATE, AUDIO_FORMAT_LINEAR_PCM, AUDIO_FORMAT_OPUS,
            AudioStreamBasicDescription, CAPTURE_SAMPLE_RATE, LINEAR_PCM_FLAG_PACKED,
            LINEAR_PCM_FLAG_SIGNED_INT, OSStatus,
        };

        type AudioConverterRef = *mut c_void;

        #[repr(C)]
        struct AudioBuffer {
            m_number_channels: u32,
            m_data_byte_size: u32,
            m_data: *mut c_void,
        }

        #[repr(C)]
        struct AudioBufferList {
            m_number_buffers: u32,
            m_buffers: [AudioBuffer; 1],
        }

        #[repr(C)]
        #[derive(Clone, Copy, Default)]
        struct AudioStreamPacketDescription {
            m_start_offset: i64,
            m_variable_frames_in_packet: u32,
            m_data_byte_size: u32,
        }

        type AudioConverterComplexInputDataProc = unsafe extern "C" fn(
            in_audio_converter: AudioConverterRef,
            io_number_data_packets: *mut u32,
            io_data: *mut AudioBufferList,
            out_data_packet_description: *mut *mut AudioStreamPacketDescription,
            in_user_data: *mut c_void,
        ) -> OSStatus;

        #[link(name = "AudioToolbox", kind = "framework")]
        unsafe extern "C" {
            fn AudioConverterNew(
                in_source_format: *const AudioStreamBasicDescription,
                in_destination_format: *const AudioStreamBasicDescription,
                out_audio_converter: *mut AudioConverterRef,
            ) -> OSStatus;
            fn AudioConverterSetProperty(
                in_audio_converter: AudioConverterRef,
                in_property_id: u32,
                in_property_data_size: u32,
                in_property_data: *const c_void,
            ) -> OSStatus;
            fn AudioConverterFillComplexBuffer(
                in_audio_converter: AudioConverterRef,
                in_input_data_proc: AudioConverterComplexInputDataProc,
                in_input_data_proc_user_data: *mut c_void,
                io_output_data_packet_size: *mut u32,
                out_output_data: *mut AudioBufferList,
                out_packet_description: *mut AudioStreamPacketDescription,
            ) -> OSStatus;
            fn AudioConverterDispose(in_audio_converter: AudioConverterRef) -> OSStatus;
        }

        struct InputCtx {
            ptr: *mut c_void,
            len: u32,
            consumed: bool,
        }

        unsafe extern "C" fn input_proc(
            _converter: AudioConverterRef,
            io_number_data_packets: *mut u32,
            io_data: *mut AudioBufferList,
            _out_desc: *mut *mut AudioStreamPacketDescription,
            in_user_data: *mut c_void,
        ) -> OSStatus {
            let ctx = unsafe { &mut *(in_user_data as *mut InputCtx) };
            let list = unsafe { &mut *io_data };
            if ctx.consumed || ctx.len == 0 {
                unsafe { *io_number_data_packets = 0 };
                list.m_buffers[0].m_data_byte_size = 0;
                list.m_buffers[0].m_data = std::ptr::null_mut();
                return 0;
            }
            ctx.consumed = true;
            unsafe { *io_number_data_packets = ctx.len / 2 };
            list.m_buffers[0].m_number_channels = 1;
            list.m_buffers[0].m_data_byte_size = ctx.len;
            list.m_buffers[0].m_data = ctx.ptr;
            0
        }

        pub(super) struct MacOpusEncoder {
            converter: AudioConverterRef,
            out_buf: Vec<u8>,
        }

        // SAFETY: AudioConverterRef is owned exclusively by one task and not accessed concurrently.
        unsafe impl Send for MacOpusEncoder {}

        impl MacOpusEncoder {
            pub(super) fn new(bitrate_bps: u32) -> Result<Self, OSStatus> {
                let in_desc = AudioStreamBasicDescription {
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
                let out_desc = AudioStreamBasicDescription {
                    m_sample_rate: CAPTURE_SAMPLE_RATE,
                    m_format_id: AUDIO_FORMAT_OPUS,
                    m_format_flags: 0,
                    m_bytes_per_packet: 0,
                    m_frames_per_packet: 320, // 20ms @ 16kHz
                    m_bytes_per_frame: 0,
                    m_channels_per_frame: 1,
                    m_bits_per_channel: 0,
                    m_reserved: 0,
                };
                let mut converter: AudioConverterRef = std::ptr::null_mut();
                let status = unsafe { AudioConverterNew(&in_desc, &out_desc, &mut converter) };
                if status != 0 || converter.is_null() {
                    return Err(status);
                }
                let _ = unsafe {
                    AudioConverterSetProperty(
                        converter,
                        AUDIO_CONVERTER_ENCODE_BIT_RATE,
                        std::mem::size_of::<u32>() as u32,
                        &bitrate_bps as *const u32 as *const c_void,
                    )
                };
                Ok(Self {
                    converter,
                    out_buf: vec![0u8; 4096],
                })
            }

            /// Encodes one 640-byte (20ms @ 16kHz mono PCM16LE) frame into an Opus packet.
            pub(super) fn encode_frame_20ms(&mut self, pcm640: &[u8]) -> Option<Vec<u8>> {
                if pcm640.len() != 640 {
                    return None;
                }
                let mut local = pcm640.to_vec();
                let mut ctx = InputCtx {
                    ptr: local.as_mut_ptr() as *mut c_void,
                    len: local.len() as u32,
                    consumed: false,
                };
                let mut packet_count: u32 = 1;
                let mut packet_desc = AudioStreamPacketDescription::default();
                let mut out_list = AudioBufferList {
                    m_number_buffers: 1,
                    m_buffers: [AudioBuffer {
                        m_number_channels: 1,
                        m_data_byte_size: self.out_buf.len() as u32,
                        m_data: self.out_buf.as_mut_ptr() as *mut c_void,
                    }],
                };
                let status = unsafe {
                    AudioConverterFillComplexBuffer(
                        self.converter,
                        input_proc,
                        &mut ctx as *mut InputCtx as *mut c_void,
                        &mut packet_count,
                        &mut out_list,
                        &mut packet_desc,
                    )
                };
                if status != 0 || packet_count == 0 {
                    return None;
                }
                let byte_len = if packet_desc.m_data_byte_size > 0 {
                    packet_desc.m_data_byte_size as usize
                } else {
                    out_list.m_buffers[0].m_data_byte_size as usize
                };
                if byte_len == 0 || byte_len > self.out_buf.len() {
                    return None;
                }
                Some(self.out_buf[..byte_len].to_vec())
            }
        }

        impl Drop for MacOpusEncoder {
            fn drop(&mut self) {
                if !self.converter.is_null() {
                    unsafe {
                        let _ = AudioConverterDispose(self.converter);
                    }
                    self.converter = std::ptr::null_mut();
                }
            }
        }
    }

    struct HostChunkEncoder {
        mode: HostChunkMode,
        dictation_id: String,
        #[cfg(target_os = "macos")]
        opus: Option<mac_opus::MacOpusEncoder>,
        opus_carry: Vec<u8>,
    }

    impl HostChunkEncoder {
        fn new(requested_mode: HostChunkMode, dictation_id: String, has_adpcm: bool) -> Self {
            #[cfg(target_os = "macos")]
            if requested_mode == HostChunkMode::BinaryOpus {
                if let Ok(enc) = mac_opus::MacOpusEncoder::new(20_000) {
                    return Self {
                        mode: HostChunkMode::BinaryOpus,
                        dictation_id,
                        opus: Some(enc),
                        opus_carry: Vec::new(),
                    };
                }
                let fallback = if has_adpcm {
                    HostChunkMode::BinaryImaAdpcm
                } else {
                    HostChunkMode::LegacyJsonBase64
                };
                return Self {
                    mode: fallback,
                    dictation_id,
                    opus: None,
                    opus_carry: Vec::new(),
                };
            }
            #[cfg(not(target_os = "macos"))]
            let mode = if requested_mode == HostChunkMode::BinaryOpus {
                if has_adpcm {
                    HostChunkMode::BinaryImaAdpcm
                } else {
                    HostChunkMode::LegacyJsonBase64
                }
            } else {
                requested_mode
            };
            #[cfg(target_os = "macos")]
            let mode = requested_mode;
            Self {
                mode,
                dictation_id,
                #[cfg(target_os = "macos")]
                opus: None,
                opus_carry: Vec::new(),
            }
        }

        fn encode_chunk(&mut self, pcm: &[u8], seq: u32) -> Option<DictationWsOutbound> {
            if pcm.is_empty() {
                return None;
            }
            match self.mode {
                HostChunkMode::BinaryOpus => {
                    #[cfg(target_os = "macos")]
                    {
                        self.opus_carry.extend_from_slice(pcm);
                        let mut framed = Vec::new();
                        if let Some(ref mut enc) = self.opus {
                            while self.opus_carry.len() >= 640 {
                                let block: Vec<u8> = self.opus_carry.drain(..640).collect();
                                if let Some(pkt) = enc.encode_frame_20ms(&block)
                                    && pkt.len() <= u16::MAX as usize
                                {
                                    framed.extend_from_slice(&(pkt.len() as u16).to_le_bytes());
                                    framed.extend_from_slice(&pkt);
                                }
                            }
                        }
                        if framed.is_empty() {
                            return None;
                        }
                        return Some(DictationWsOutbound::Binary(build_dictation_binary_frame(
                            DICTATION_CODEC_OPUS,
                            0,
                            seq,
                            &framed,
                        )));
                    }
                    #[cfg(not(target_os = "macos"))]
                    {
                        let _ = (pcm, seq);
                        None
                    }
                }
                HostChunkMode::BinaryImaAdpcm => {
                    let (adpcm, flags) = encode_ima_adpcm_block(pcm);
                    if adpcm.is_empty() {
                        return None;
                    }
                    Some(DictationWsOutbound::Binary(build_dictation_binary_frame(
                        DICTATION_CODEC_IMA_ADPCM,
                        flags,
                        seq,
                        &adpcm,
                    )))
                }
                HostChunkMode::BinaryPcm => Some(DictationWsOutbound::Binary(
                    build_dictation_binary_frame(DICTATION_CODEC_PCM16, 0, seq, pcm),
                )),
                HostChunkMode::LegacyJsonBase64 => {
                    let frame = json!({
                        "type": "chunk",
                        "dictationId": self.dictation_id,
                        "seq": seq,
                        "audio": STANDARD.encode(pcm),
                    });
                    Some(DictationWsOutbound::Text(frame.to_string()))
                }
            }
        }

        fn flush_tail(&mut self, seq: u32) -> Option<DictationWsOutbound> {
            #[cfg(target_os = "macos")]
            if self.mode == HostChunkMode::BinaryOpus && !self.opus_carry.is_empty() {
                let mut padded = std::mem::take(&mut self.opus_carry);
                padded.resize(640, 0);
                if let Some(ref mut enc) = self.opus
                    && let Some(pkt) = enc.encode_frame_20ms(&padded)
                    && pkt.len() <= u16::MAX as usize
                {
                    let mut framed = Vec::with_capacity(2 + pkt.len());
                    framed.extend_from_slice(&(pkt.len() as u16).to_le_bytes());
                    framed.extend_from_slice(&pkt);
                    return Some(DictationWsOutbound::Binary(build_dictation_binary_frame(
                        DICTATION_CODEC_OPUS,
                        0,
                        seq,
                        &framed,
                    )));
                }
            }
            let _ = seq;
            None
        }
    }

    #[cfg(target_os = "macos")]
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

    #[cfg(target_os = "macos")]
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

    #[cfg(target_os = "macos")]
    type AudioQueueInputCallback = unsafe extern "C" fn(
        in_user_data: *mut c_void,
        in_aq: AudioQueueRef,
        in_buffer: *mut AudioQueueBuffer,
        in_start_time: *const c_void,
        in_number_packet_descriptions: u32,
        in_packet_descs: *const c_void,
    );

    #[cfg(target_os = "macos")]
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

    #[cfg(target_os = "macos")]
    struct AudioCallbackContext {
        accept_audio: AtomicBool,
        re_enqueue: AtomicBool,
        live_audio_seen: Arc<AtomicBool>,
        ready_tx: Mutex<Option<oneshot::Sender<()>>>,
        pcm_tx: mpsc::UnboundedSender<Vec<u8>>,
    }

    #[cfg(target_os = "macos")]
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
        // SAFETY: `in_user_data` points to an `AudioCallbackContext` owned by `MacAudioCapture`
        // until after `AudioQueueDispose` completes synchronously.
        let ctx = unsafe { &*(in_user_data as *const AudioCallbackContext) };
        if ctx.accept_audio.load(Ordering::Acquire) {
            // SAFETY: `in_buffer` is a valid buffer provided by AudioQueue.
            let buf = unsafe { &*in_buffer };
            let byte_size = buf.m_audio_data_byte_size as usize;
            if byte_size > 0 && !buf.m_audio_data.is_null() {
                // SAFETY: `m_audio_data` contains `byte_size` valid bytes written by AudioQueue.
                let slice =
                    unsafe { std::slice::from_raw_parts(buf.m_audio_data as *const u8, byte_size) };
                let mut live = ctx.live_audio_seen.load(Ordering::Acquire);
                if !live && pcm16_has_nonzero(slice) {
                    live = true;
                    ctx.live_audio_seen.store(true, Ordering::Release);
                    if let Ok(mut guard) = ctx.ready_tx.lock()
                        && let Some(tx) = guard.take()
                    {
                        let _ = tx.send(());
                    }
                }
                if live {
                    let _ = ctx.pcm_tx.send(slice.to_vec());
                }
            }
        }
        if ctx.re_enqueue.load(Ordering::Acquire) {
            // SAFETY: re-enqueues the buffer owned by `in_aq`.
            unsafe {
                let _ = AudioQueueEnqueueBuffer(in_aq, in_buffer, 0, std::ptr::null());
            }
        }
    }

    #[cfg(target_os = "macos")]
    struct MacAudioCapture {
        queue: AudioQueueRef,
        ctx_ptr: *mut AudioCallbackContext,
        disposed: bool,
    }

    // SAFETY: `AudioQueueRef` and `ctx_ptr` are manipulated sequentially while holding ownership.
    #[cfg(target_os = "macos")]
    unsafe impl Send for MacAudioCapture {}

    #[cfg(target_os = "macos")]
    impl MacAudioCapture {
        fn start() -> Result<
            (
                Self,
                mpsc::UnboundedReceiver<Vec<u8>>,
                oneshot::Receiver<()>,
                Arc<AtomicBool>,
            ),
            String,
        > {
            let (pcm_tx, pcm_rx) = mpsc::unbounded_channel();
            let (ready_tx, ready_rx) = oneshot::channel();
            let live_audio_seen = Arc::new(AtomicBool::new(false));
            let ctx = Box::new(AudioCallbackContext {
                accept_audio: AtomicBool::new(true),
                re_enqueue: AtomicBool::new(true),
                live_audio_seen: Arc::clone(&live_audio_seen),
                ready_tx: Mutex::new(Some(ready_tx)),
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
            // SAFETY: `format` is valid for call duration; `ctx_ptr` outlives `queue`.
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
                let alloc_status = unsafe {
                    AudioQueueAllocateBuffer(capture.queue, CAPTURE_BUFFER_BYTES, &mut buf)
                };
                if alloc_status != 0 || buf.is_null() {
                    capture.stop_and_dispose(false);
                    return Err(format!("audio_queue_alloc_failed:{alloc_status}"));
                }
                let enqueue_status =
                    unsafe { AudioQueueEnqueueBuffer(capture.queue, buf, 0, std::ptr::null()) };
                if enqueue_status != 0 {
                    capture.stop_and_dispose(false);
                    return Err(format!("audio_queue_enqueue_failed:{enqueue_status}"));
                }
            }

            let start_status = unsafe { AudioQueueStart(capture.queue, std::ptr::null()) };
            if start_status != 0 {
                capture.stop_and_dispose(false);
                return Err(format!("audio_queue_start_failed:{start_status}"));
            }

            Ok((capture, pcm_rx, ready_rx, live_audio_seen))
        }

        fn stop_and_dispose(&mut self, keep_flushed_audio: bool) {
            if self.disposed {
                return;
            }
            self.disposed = true;
            let ctx = unsafe { &*self.ctx_ptr };
            ctx.re_enqueue.store(false, Ordering::Release);
            if !keep_flushed_audio {
                ctx.accept_audio.store(false, Ordering::Release);
            }
            unsafe {
                let _ = AudioQueueStop(self.queue, 1);
                let _ = AudioQueueDispose(self.queue, 1);
            }
            ctx.accept_audio.store(false, Ordering::Release);
            unsafe {
                drop(Box::from_raw(self.ctx_ptr));
            }
            self.queue = std::ptr::null_mut();
            self.ctx_ptr = std::ptr::null_mut();
        }
    }

    #[cfg(target_os = "macos")]
    impl Drop for MacAudioCapture {
        fn drop(&mut self) {
            self.stop_and_dispose(false);
        }
    }

    #[cfg(target_os = "macos")]
    type PlatformAudioCapture = MacAudioCapture;

    #[cfg(target_os = "windows")]
    mod win_audio {
        use std::ffi::c_void;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, mpsc as std_mpsc};
        use std::thread::JoinHandle;

        use tokio::sync::{mpsc, oneshot};

        use super::{CAPTURE_BUFFER_BYTES, CAPTURE_BUFFER_COUNT, pcm16_has_nonzero};

        const WAVE_MAPPER: u32 = 0xFFFF_FFFF;
        const WAVE_FORMAT_PCM: u16 = 1;
        const CALLBACK_EVENT: u32 = 0x0005_0000;
        const MMSYSERR_NOERROR: u32 = 0;
        const WHDR_DONE: u32 = 0x0000_0001;
        const WHDR_PREPARED: u32 = 0x0000_0002;
        const WIN_BUFFER_COUNT: usize = CAPTURE_BUFFER_COUNT + 1;

        #[repr(C, packed)]
        struct WaveFormatEx {
            w_format_tag: u16,
            n_channels: u16,
            n_samples_per_sec: u32,
            n_avg_bytes_per_sec: u32,
            n_block_align: u16,
            w_bits_per_sample: u16,
            cb_size: u16,
        }

        #[repr(C)]
        struct WaveHdr {
            lp_data: *mut u8,
            dw_buffer_length: u32,
            dw_bytes_recorded: u32,
            dw_user: usize,
            dw_flags: u32,
            dw_loops: u32,
            lp_next: *mut WaveHdr,
            reserved: usize,
        }

        #[link(name = "winmm")]
        unsafe extern "system" {
            fn waveInOpen(
                phwi: *mut *mut c_void,
                u_device_id: u32,
                pwfx: *const WaveFormatEx,
                dw_callback: usize,
                dw_instance: usize,
                fdw_open: u32,
            ) -> u32;
            fn waveInPrepareHeader(hwi: *mut c_void, pwh: *mut WaveHdr, cbwh: u32) -> u32;
            fn waveInUnprepareHeader(hwi: *mut c_void, pwh: *mut WaveHdr, cbwh: u32) -> u32;
            fn waveInAddBuffer(hwi: *mut c_void, pwh: *mut WaveHdr, cbwh: u32) -> u32;
            fn waveInStart(hwi: *mut c_void) -> u32;
            fn waveInReset(hwi: *mut c_void) -> u32;
            fn waveInClose(hwi: *mut c_void) -> u32;
        }

        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn CreateEventW(
                attrs: *const c_void,
                manual_reset: i32,
                initial_state: i32,
                name: *const u16,
            ) -> *mut c_void;
            fn SetEvent(handle: *mut c_void) -> i32;
            fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
            fn CloseHandle(handle: *mut c_void) -> i32;
        }

        struct EventHandle(*mut c_void);
        // SAFETY: Win32 event handles can be signaled (`SetEvent`) from another thread safely.
        unsafe impl Send for EventHandle {}
        unsafe impl Sync for EventHandle {}

        struct WinCaptureControl {
            stop_requested: AtomicBool,
            keep_flushed_audio: AtomicBool,
            event: EventHandle,
        }

        pub(super) struct WinAudioCapture {
            control: Arc<WinCaptureControl>,
            worker: Option<JoinHandle<()>>,
            disposed: bool,
        }

        impl WinAudioCapture {
            pub(super) fn start() -> Result<
                (
                    Self,
                    mpsc::UnboundedReceiver<Vec<u8>>,
                    oneshot::Receiver<()>,
                    Arc<AtomicBool>,
                ),
                String,
            > {
                let (pcm_tx, pcm_rx) = mpsc::unbounded_channel();
                let (ready_tx, ready_rx) = oneshot::channel();
                let live_audio_seen = Arc::new(AtomicBool::new(false));
                let worker_live = Arc::clone(&live_audio_seen);
                let mut ready_tx = Some(ready_tx);
                // SAFETY: creates an auto-reset unnamed Win32 event handle.
                let event_raw = unsafe { CreateEventW(std::ptr::null(), 0, 0, std::ptr::null()) };
                if event_raw.is_null() {
                    return Err("winmm_create_event_failed".to_owned());
                }

                let control = Arc::new(WinCaptureControl {
                    stop_requested: AtomicBool::new(false),
                    keep_flushed_audio: AtomicBool::new(true),
                    event: EventHandle(event_raw),
                });
                let worker_control = Arc::clone(&control);
                let (init_tx, init_rx) = std_mpsc::sync_channel::<Result<(), String>>(1);

                let worker = std::thread::Builder::new()
                    .name("yuri-win-audio-capture".to_owned())
                    .spawn(move || {
                        let format = WaveFormatEx {
                            w_format_tag: WAVE_FORMAT_PCM,
                            n_channels: 1,
                            n_samples_per_sec: 16_000,
                            n_avg_bytes_per_sec: 32_000,
                            n_block_align: 2,
                            w_bits_per_sample: 16,
                            cb_size: 0,
                        };
                        let mut hwi: *mut c_void = std::ptr::null_mut();
                        // SAFETY: opens default capture device in 16kHz mono PCM16LE with CALLBACK_EVENT.
                        let open_res = unsafe {
                            waveInOpen(
                                &mut hwi,
                                WAVE_MAPPER,
                                &format,
                                worker_control.event.0 as usize,
                                0,
                                CALLBACK_EVENT,
                            )
                        };
                        if open_res != MMSYSERR_NOERROR || hwi.is_null() {
                            let _ = init_tx.send(Err(format!("wave_in_open_failed:{open_res}")));
                            return;
                        }

                        let hdr_size = std::mem::size_of::<WaveHdr>() as u32;
                        let mut buffers: Vec<Box<[u8]>> = (0..WIN_BUFFER_COUNT)
                            .map(|_| vec![0u8; CAPTURE_BUFFER_BYTES as usize].into_boxed_slice())
                            .collect();
                        let mut headers: Vec<Box<WaveHdr>> = buffers
                            .iter_mut()
                            .map(|buf| {
                                Box::new(WaveHdr {
                                    lp_data: buf.as_mut_ptr(),
                                    dw_buffer_length: CAPTURE_BUFFER_BYTES,
                                    dw_bytes_recorded: 0,
                                    dw_user: 0,
                                    dw_flags: 0,
                                    dw_loops: 0,
                                    lp_next: std::ptr::null_mut(),
                                    reserved: 0,
                                })
                            })
                            .collect();

                        for hdr in &mut headers {
                            let prep =
                                unsafe { waveInPrepareHeader(hwi, &mut **hdr as *mut WaveHdr, hdr_size) };
                            if prep != MMSYSERR_NOERROR {
                                for h in &mut headers {
                                    if (h.dw_flags & WHDR_PREPARED) != 0 {
                                        unsafe {
                                            let _ = waveInUnprepareHeader(
                                                hwi,
                                                &mut **h as *mut WaveHdr,
                                                hdr_size,
                                            );
                                        }
                                    }
                                }
                                unsafe {
                                    let _ = waveInClose(hwi);
                                }
                                let _ = init_tx.send(Err(format!("wave_in_prepare_failed:{prep}")));
                                return;
                            }
                            let add =
                                unsafe { waveInAddBuffer(hwi, &mut **hdr as *mut WaveHdr, hdr_size) };
                            if add != MMSYSERR_NOERROR {
                                unsafe {
                                    let _ = waveInReset(hwi);
                                }
                                for h in &mut headers {
                                    if (h.dw_flags & WHDR_PREPARED) != 0 {
                                        unsafe {
                                            let _ = waveInUnprepareHeader(
                                                hwi,
                                                &mut **h as *mut WaveHdr,
                                                hdr_size,
                                            );
                                        }
                                    }
                                }
                                unsafe {
                                    let _ = waveInClose(hwi);
                                }
                                let _ = init_tx.send(Err(format!("wave_in_add_buffer_failed:{add}")));
                                return;
                            }
                        }

                        let start_res = unsafe { waveInStart(hwi) };
                        if start_res != MMSYSERR_NOERROR {
                            unsafe {
                                let _ = waveInReset(hwi);
                            }
                            for h in &mut headers {
                                if (h.dw_flags & WHDR_PREPARED) != 0 {
                                    unsafe {
                                        let _ = waveInUnprepareHeader(
                                            hwi,
                                            &mut **h as *mut WaveHdr,
                                            hdr_size,
                                        );
                                    }
                                }
                            }
                            unsafe {
                                let _ = waveInClose(hwi);
                            }
                            let _ = init_tx.send(Err(format!("wave_in_start_failed:{start_res}")));
                            return;
                        }

                        let _ = init_tx.send(Ok(()));

                        loop {
                            unsafe {
                                let _ = WaitForSingleObject(worker_control.event.0, 100);
                            }
                            let stopping = worker_control.stop_requested.load(Ordering::Acquire);
                            if stopping {
                                // `waveInReset` stops input and marks all pending buffers WHDR_DONE.
                                unsafe {
                                    let _ = waveInReset(hwi);
                                }
                            }
                            let accept = !stopping
                                || worker_control.keep_flushed_audio.load(Ordering::Acquire);
                            for (idx, hdr) in headers.iter_mut().enumerate() {
                                if (hdr.dw_flags & WHDR_DONE) == 0 {
                                    continue;
                                }
                                let recorded = (hdr.dw_bytes_recorded as usize)
                                    .min(CAPTURE_BUFFER_BYTES as usize);
                                if accept && recorded > 0 {
                                    let slice = &buffers[idx][..recorded];
                                    let mut live = worker_live.load(Ordering::Acquire);
                                    if !live && pcm16_has_nonzero(slice) {
                                        live = true;
                                        worker_live.store(true, Ordering::Release);
                                        if let Some(tx) = ready_tx.take() {
                                            let _ = tx.send(());
                                        }
                                    }
                                    if live {
                                        let _ = pcm_tx.send(slice.to_vec());
                                    }
                                }
                                hdr.dw_bytes_recorded = 0;
                                if !stopping {
                                    hdr.dw_flags &= !WHDR_DONE;
                                    let _ = unsafe {
                                        waveInAddBuffer(hwi, &mut **hdr as *mut WaveHdr, hdr_size)
                                    };
                                }
                            }
                            if stopping {
                                break;
                            }
                        }

                        for hdr in &mut headers {
                            if (hdr.dw_flags & WHDR_PREPARED) != 0 {
                                unsafe {
                                    let _ = waveInUnprepareHeader(
                                        hwi,
                                        &mut **hdr as *mut WaveHdr,
                                        hdr_size,
                                    );
                                }
                            }
                        }
                        unsafe {
                            let _ = waveInClose(hwi);
                        }
                    })
                    .map_err(|e| format!("win_audio_thread_spawn_failed:{e}"))?;

                match init_rx.recv() {
                    Ok(Ok(())) => Ok((
                        Self {
                            control,
                            worker: Some(worker),
                            disposed: false,
                        },
                        pcm_rx,
                        ready_rx,
                        live_audio_seen,
                    )),
                    Ok(Err(err)) => {
                        let _ = worker.join();
                        unsafe {
                            let _ = CloseHandle(control.event.0);
                        }
                        Err(err)
                    }
                    Err(_) => {
                        let _ = worker.join();
                        unsafe {
                            let _ = CloseHandle(control.event.0);
                        }
                        Err("win_audio_init_channel_closed".to_owned())
                    }
                }
            }

            pub(super) fn stop_and_dispose(&mut self, keep_flushed_audio: bool) {
                if self.disposed {
                    return;
                }
                self.disposed = true;
                self.control
                    .keep_flushed_audio
                    .store(keep_flushed_audio, Ordering::Release);
                self.control.stop_requested.store(true, Ordering::Release);
                unsafe {
                    let _ = SetEvent(self.control.event.0);
                }
                if let Some(handle) = self.worker.take() {
                    let _ = handle.join();
                }
                unsafe {
                    let _ = CloseHandle(self.control.event.0);
                }
            }
        }

        impl Drop for WinAudioCapture {
            fn drop(&mut self) {
                self.stop_and_dispose(false);
            }
        }
    }

    #[cfg(target_os = "windows")]
    type PlatformAudioCapture = win_audio::WinAudioCapture;

    fn pcm16_has_nonzero(pcm: &[u8]) -> bool {
        pcm.chunks_exact(2)
            .any(|sample| sample[0] != 0 || sample[1] != 0)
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
    pub(super) fn pcm16_has_nonzero_for_test(pcm: &[u8]) -> bool {
        pcm16_has_nonzero(pcm)
    }

    #[cfg(test)]
    pub(super) fn compute_pcm16_rms_level_for_test(pcm: &[u8]) -> f64 {
        compute_pcm16_rms_level(pcm)
    }

    #[cfg(test)]
    pub(super) fn encode_ima_adpcm_for_test(pcm: &[u8]) -> (Vec<u8>, u8) {
        encode_ima_adpcm_block(pcm)
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(super) fn encode_mac_opus_chunk_for_test(pcm: &[u8]) -> Option<Vec<u8>> {
        let mut enc = HostChunkEncoder::new(HostChunkMode::BinaryOpus, "t".into(), true);
        match enc.encode_chunk(pcm, 0) {
            Some(DictationWsOutbound::Binary(bytes)) => Some(bytes),
            _ => None,
        }
    }

    enum DictationWsOutbound {
        Text(String),
        Binary(Vec<u8>),
        Close,
    }

    struct DictationWsClient {
        tx: mpsc::UnboundedSender<DictationWsOutbound>,
        rx: mpsc::UnboundedReceiver<Option<String>>,
        io_tasks: Vec<JoinHandle<()>>,
    }

    #[cfg(test)]
    pub(crate) async fn test_relay_dictation(connection: &SavedConnection, relay: RelayTunnel) {
        DictationWsClient::connect(connection, Some(relay)).await.unwrap();
    }

    impl DictationWsClient {
        async fn connect(
            connection: &SavedConnection,
            tunnel: Option<RelayTunnel>,
        ) -> Result<Self, String> {
            let (out_tx, mut out_rx) = mpsc::unbounded_channel::<DictationWsOutbound>();
            let (in_tx, in_rx) = mpsc::unbounded_channel::<Option<String>>();

            if let Some(relay) = tunnel {
                let token = crate::stream::socket_url_token(connection, Some(relay.clone()), "dictation")
                    .await?
                    .ok_or_else(|| "dictation_url_token_required".to_owned())?;
                let (stream_id, inner, mut relay_rx) = relay
                    .open_ws("/api/dictation/ws", &format!("yuri_url_token={token}"))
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
                            DictationWsOutbound::Binary(bytes) => {
                                if send_relay_ws_binary(&inner_writer, stream_id, &bytes).is_err() {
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
                        DictationWsOutbound::Binary(bytes) => {
                            if sink.send(Message::Binary(bytes.into())).await.is_err() {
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

    struct VolcengineBinaryWs {
        tx: mpsc::UnboundedSender<DictationWsOutbound>,
        rx: mpsc::UnboundedReceiver<Option<Vec<u8>>>,
        io_tasks: Vec<JoinHandle<()>>,
    }

    impl VolcengineBinaryWs {
        async fn connect(url: &str) -> Result<Self, String> {
            let (ws, _) = tokio::time::timeout(Duration::from_secs(20), connect_async(url))
                .await
                .map_err(|_| "volcengine_asr_connect_timeout".to_owned())?
                .map_err(|e| format!("volcengine_asr_connect: {e}"))?;
            let (out_tx, mut out_rx) = mpsc::unbounded_channel::<DictationWsOutbound>();
            let (in_tx, in_rx) = mpsc::unbounded_channel::<Option<Vec<u8>>>();
            let (mut sink, mut stream) = ws.split();
            let writer = tokio::spawn(async move {
                while let Some(cmd) = out_rx.recv().await {
                    match cmd {
                        DictationWsOutbound::Binary(bytes) => {
                            if sink.send(Message::Binary(bytes.into())).await.is_err() {
                                break;
                            }
                        }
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
                        Ok(Message::Binary(bytes)) => {
                            if in_tx.send(Some(bytes.to_vec())).is_err() {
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

        fn send_binary(&self, bytes: Vec<u8>) -> Result<(), String> {
            self.tx
                .send(DictationWsOutbound::Binary(bytes))
                .map_err(|_| "volcengine_asr_ws_closed".to_owned())
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum AsrTransportKind {
        HostWs,
        VolcengineDirect,
        FileUpload,
    }

    pub(super) struct ActiveAsrSession {
        owner: String,
        revision: i64,
        dictation_id: String,
        provider: String,
        transport_kind: AsrTransportKind,
        connection: SavedConnection,
        tunnel: Option<RelayTunnel>,
        settings_authority: Value,
        cancelled: Arc<AtomicBool>,
        finishing: Arc<AtomicBool>,
        capture: Option<PlatformAudioCapture>,
        capture_stop_requested: bool,
        ws_tx: Option<mpsc::UnboundedSender<DictationWsOutbound>>,
        pump_task: Option<JoinHandle<i64>>,
        reader_task: Option<JoinHandle<()>>,
        io_tasks: Vec<JoinHandle<()>>,
        final_rx: Option<oneshot::Receiver<Result<String, String>>>,
        finish_timeout_ms: Arc<Mutex<u64>>,
        latest_partial: Arc<Mutex<String>>,
        pcm_buffer: Arc<Mutex<Vec<u8>>>,
        cached_result: Option<String>,
    }

    impl ActiveAsrSession {
        fn new_pending(
            owner: String,
            revision: i64,
            dictation_id: String,
            connection: SavedConnection,
            tunnel: Option<RelayTunnel>,
        ) -> Self {
            Self {
                owner,
                revision,
                dictation_id,
                provider: String::new(),
                transport_kind: AsrTransportKind::FileUpload,
                connection,
                tunnel,
                settings_authority: Value::Null,
                cancelled: Arc::new(AtomicBool::new(false)),
                finishing: Arc::new(AtomicBool::new(false)),
                capture: None,
                capture_stop_requested: false,
                ws_tx: None,
                pump_task: None,
                reader_task: None,
                io_tasks: Vec::new(),
                final_rx: None,
                finish_timeout_ms: Arc::new(Mutex::new(30_000)),
                latest_partial: Arc::new(Mutex::new(String::new())),
                pcm_buffer: Arc::new(Mutex::new(Vec::new())),
                cached_result: None,
            }
        }

        pub(super) fn abort_all(mut self, send_cancel_frame: bool) {
            self.cancelled.store(true, Ordering::SeqCst);
            if let Some(mut cap) = self.capture.take() {
                cap.stop_and_dispose(false);
            }
            if let Some(task) = self.pump_task.take() {
                task.abort();
            }
            if let Some(ws_tx) = self.ws_tx.take() {
                if send_cancel_frame && self.transport_kind == AsrTransportKind::HostWs {
                    let _ = ws_tx.send(DictationWsOutbound::Text(
                        json!({
                            "type": "cancel",
                            "dictationId": self.dictation_id,
                        })
                        .to_string(),
                    ));
                }
                let _ = ws_tx.send(DictationWsOutbound::Close);
            }
            if let Some(task) = self.reader_task.take() {
                task.abort();
            }
            for task in self.io_tasks.drain(..) {
                task.abort();
            }
            let _ = self.final_rx.take();
            if let Ok(mut buf) = self.pcm_buffer.lock() {
                buf.clear();
            }
        }
    }

    pub(super) struct AsrManager {
        active: Option<ActiveAsrSession>,
    }

    impl AsrManager {
        pub(super) fn new() -> Self {
            Self { active: None }
        }

        pub(super) fn take_active(&mut self) -> Option<(String, i64, ActiveAsrSession)> {
            let s = self.active.take()?;
            let owner = s.owner.clone();
            let rev = s.revision;
            Some((owner, rev, s))
        }
    }

    fn parse_owner_revision(call: &HostCall) -> Result<(String, i64), String> {
        let owner = call
            .data()
            .get("owner")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or_else(|| "invalid_owner".to_owned())?
            .to_owned();
        let revision = call
            .data()
            .get("revision")
            .and_then(Value::as_i64)
            .filter(|r| *r > 0)
            .ok_or_else(|| "invalid_revision".to_owned())?;
        Ok((owner, revision))
    }

    fn is_current_session(
        asr_mgr: &Arc<Mutex<AsrManager>>,
        owner: &str,
        revision: i64,
        dictation_id: &str,
    ) -> bool {
        let mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
        mgr.active.as_ref().is_some_and(|s| {
            s.owner == owner && s.revision == revision && s.dictation_id == dictation_id
        })
    }

    fn take_matching_session(
        asr_mgr: &Arc<Mutex<AsrManager>>,
        owner: &str,
        revision: i64,
    ) -> Option<ActiveAsrSession> {
        let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
        if mgr
            .active
            .as_ref()
            .is_some_and(|s| s.owner == owner && s.revision == revision)
        {
            mgr.active.take()
        } else {
            None
        }
    }

    async fn fetch_voice_settings(
        connection: &SavedConnection,
        tunnel: Option<RelayTunnel>,
    ) -> Result<Value, String> {
        let (status, _, _, bytes) = perform_http_raw(
            connection,
            tunnel,
            "/api/voice/settings",
            "GET",
            None,
            HashMap::new(),
            15,
        )
        .await?;
        if !(200..300).contains(&status) || bytes.len() > 65_536 {
            return Err(format!("voice_settings_http_{status}"));
        }
        serde_json::from_slice::<Value>(&bytes).map_err(|_| "invalid_voice_settings".to_owned())
    }

    async fn transcribe_wav_via_host(
        connection: &SavedConnection,
        tunnel: Option<RelayTunnel>,
        pcm: &[u8],
    ) -> Result<String, String> {
        if pcm.is_empty() {
            return Ok(String::new());
        }
        let wav = build_wav_pcm16le(pcm, ASR_PCM_SAMPLE_RATE)?;
        let mut headers = HashMap::new();
        headers.insert("content-type".into(), "audio/wav".into());
        headers.insert("accept".into(), "application/json".into());
        let (status, content_type, _, bytes) = perform_http_raw(
            connection,
            tunnel,
            "/api/stt/transcribe",
            "POST",
            Some(wav),
            headers,
            90,
        )
        .await?;
        if !(200..300).contains(&status) {
            return Err(super::extract_http_error(status, &bytes));
        }
        if !content_type.to_ascii_lowercase().starts_with("application/json")
            || bytes.len() > 131_072
        {
            return Err("stt_invalid_response".to_owned());
        }
        let val: Value =
            serde_json::from_slice(&bytes).map_err(|_| "stt_invalid_json".to_owned())?;
        let text = val
            .get("transcript")
            .and_then(Value::as_str)
            .ok_or_else(|| "stt_missing_transcript".to_owned())?;
        if text.len() > 65_536 {
            return Err("stt_transcript_too_large".to_owned());
        }
        Ok(text.to_owned())
    }

    async fn replay_volcengine_pcm(
        ticket: &VolcengineAsrTicket,
        pcm: &[u8],
    ) -> Result<String, String> {
        if pcm.is_empty() {
            return Ok(String::new());
        }
        let mut ws = VolcengineBinaryWs::connect(&ticket.speech.url).await?;
        let start_frame = encode_asr_start_frame(&ticket.context)?;
        ws.send_binary(start_frame)?;
        for chunk in pcm.chunks(VOLCENGINE_ASR_CHUNK_BYTES) {
            ws.send_binary(encode_asr_frame(chunk, true, false))?;
        }
        ws.send_binary(encode_asr_frame(&[], true, true))?;

        let mut final_text = String::new();
        let recv_res = tokio::time::timeout(Duration::from_secs(30), async {
            while let Some(Some(raw)) = ws.rx.recv().await {
                let (maybe_text, is_final) = decode_asr_frame(&raw)?;
                if let Some(t) = maybe_text {
                    final_text = t;
                }
                if is_final {
                    return Ok(final_text);
                }
            }
            Err("volcengine_asr_ws_closed".to_owned())
        })
        .await;
        let _ = ws.tx.send(DictationWsOutbound::Close);
        for t in ws.io_tasks {
            t.abort();
        }
        match recv_res {
            Ok(res) => res,
            Err(_) => Err("dictation_finish_timeout".to_owned()),
        }
    }

    struct HandshakedHostWs {
        ws: DictationWsClient,
        chunk_mode: HostChunkMode,
        has_adpcm: bool,
    }

    async fn connect_and_handshake_host_ws(
        connection: &SavedConnection,
        tunnel: Option<RelayTunnel>,
        dictation_id: &str,
        provider: &str,
    ) -> Result<HandshakedHostWs, String> {
        let mut ws = DictationWsClient::connect(connection, tunnel).await?;

        // 1) Wait for `{ "type": "ready" }` and negotiate binary codec capabilities
        let ready_res = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(Some(raw)) = ws.rx.recv().await {
                let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                match val.get("type").and_then(Value::as_str) {
                    Some("ready") => {
                        let binary_ok = val
                            .get("binaryChunks")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let codecs: Vec<String> = val
                            .get("codecs")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect()
                            })
                            .unwrap_or_default();
                        let has_opus = codecs.iter().any(|c| c == "opus");
                        let has_adpcm = codecs.iter().any(|c| c == "ima-adpcm");
                        let has_pcm = codecs.iter().any(|c| c == "pcm");
                        let mode = if !binary_ok {
                            HostChunkMode::LegacyJsonBase64
                        } else if cfg!(target_os = "macos") && has_opus {
                            HostChunkMode::BinaryOpus
                        } else if has_adpcm {
                            HostChunkMode::BinaryImaAdpcm
                        } else if has_pcm {
                            HostChunkMode::BinaryPcm
                        } else {
                            HostChunkMode::LegacyJsonBase64
                        };
                        return Ok((mode, has_adpcm));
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
        let (chunk_mode, has_adpcm) = match ready_res {
            Ok(Ok(negotiated)) => negotiated,
            Ok(Err(err)) => {
                let _ = ws.tx.send(DictationWsOutbound::Close);
                for t in ws.io_tasks {
                    t.abort();
                }
                return Err(err);
            }
            Err(_) => {
                let _ = ws.tx.send(DictationWsOutbound::Close);
                for t in ws.io_tasks {
                    t.abort();
                }
                return Err("dictation_ready_timeout".to_owned());
            }
        };

        // 2) Send `start`
        let start_frame = json!({
            "type": "start",
            "dictationId": dictation_id,
            "format": "audio/pcm;rate=16000;bits=16;channels=1",
            "provider": provider,
        });
        if let Err(err) = ws.send_json(&start_frame) {
            let _ = ws.tx.send(DictationWsOutbound::Close);
            for t in ws.io_tasks {
                t.abort();
            }
            return Err(err);
        }

        // 3) Wait for `{ "type": "ack", "ackSeq": -1 }`
        let ack_res = tokio::time::timeout(Duration::from_secs(15), async {
            while let Some(Some(raw)) = ws.rx.recv().await {
                let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                if val.get("dictationId").and_then(Value::as_str) != Some(dictation_id) {
                    continue;
                }
                match val.get("type").and_then(Value::as_str) {
                    Some("ack") if val.get("ackSeq").and_then(Value::as_i64) == Some(-1) => {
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
            Ok(Ok(())) => Ok(HandshakedHostWs {
                ws,
                chunk_mode,
                has_adpcm,
            }),
            Ok(Err(err)) => {
                let _ = ws.tx.send(DictationWsOutbound::Close);
                for t in ws.io_tasks {
                    t.abort();
                }
                Err(err)
            }
            Err(_) => {
                let _ = ws.tx.send(DictationWsOutbound::Close);
                for t in ws.io_tasks {
                    t.abort();
                }
                Err("dictation_start_timeout".to_owned())
            }
        }
    }

    pub(super) fn register(
        host: &HostChannel,
        rt: Handle,
        bridge: Arc<Mutex<BridgeState>>,
        speech: Arc<Mutex<SpeechManager>>,
    ) -> Arc<Mutex<AsrManager>> {
        let asr_mgr = Arc::new(Mutex::new(AsrManager::new()));

        host.handle("voiceRecognition.capabilities", |call| {
            call.resolve(json!({
                "supported": true,
                "device": true,
                "host": true,
                "providers": ALLOWED_ASR_PROVIDERS,
                "pluginProviders": true,
                "maximumSeconds": MAX_ASR_SECONDS,
                "maximumBytes": MAX_ASR_BYTES,
                "streaming": true,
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
                        && !is_allowed_asr_provider(p)
                    {
                        call.reject("invalid_provider");
                        return;
                    }
                    let streaming_requested = call
                        .data()
                        .get("streaming")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);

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

                    let dictation_id = random_uuid();
                    let pending = ActiveAsrSession::new_pending(
                        owner.clone(),
                        revision,
                        dictation_id.clone(),
                        connection.clone(),
                        tunnel.clone(),
                    );
                    let cancelled = Arc::clone(&pending.cancelled);
                    let finishing = Arc::clone(&pending.finishing);
                    let latest_partial = Arc::clone(&pending.latest_partial);
                    let pcm_buffer = Arc::clone(&pending.pcm_buffer);
                    let finish_timeout_ms = Arc::clone(&pending.finish_timeout_ms);
                    let previous = {
                        let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
                        mgr.active.replace(pending)
                    };
                    if let Some(prev) = previous {
                        let _ = tokio::task::spawn_blocking(move || prev.abort_all(true)).await;
                    }
                    let abort_start = async || {
                        if let Some(session) = take_matching_session(&asr_mgr, &owner, revision) {
                            let _ = tokio::task::spawn_blocking(move || session.abort_all(false))
                                .await;
                        }
                    };

                    // Queue microphone frames locally while the recognition transport connects.
                    let capture_result = tokio::task::spawn_blocking(PlatformAudioCapture::start)
                        .await
                        .map_err(|err| format!("capture_join_failed: {err}"))
                        .and_then(|result| result);
                    let (capture, mut pcm_rx, live_ready_rx, live_audio_seen) = match capture_result
                    {
                        Ok(value) => value,
                        Err(err) => {
                            abort_start().await;
                            call.reject(err);
                            return;
                        }
                    };
                    let mut capture = Some(capture);
                    let stop_requested = {
                        let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
                        mgr.active
                            .as_mut()
                            .filter(|session| session.dictation_id == dictation_id)
                            .map(|session| {
                                if !session.capture_stop_requested {
                                    session.capture = capture.take();
                                }
                                session.capture_stop_requested
                            })
                    };
                    if let Some(mut capture) = capture {
                        let _ = tokio::task::spawn_blocking(move || {
                            capture.stop_and_dispose(stop_requested == Some(true));
                        })
                        .await;
                    }
                    let live_ready_task = match stop_requested {
                        None => {
                            call.reject("cancelled");
                            return;
                        }
                        Some(false) => {
                            // Emit `captureReady` only once hardware delivers a non-zero sample
                            // (or after the fallback ceiling for muted/virtual inputs), so cold
                            // Bluetooth SCO handshakes never prompt the user to speak into zeros.
                            let owner_live = owner.clone();
                            let dictation_id_live = dictation_id.clone();
                            let host_live = host_ev.clone();
                            let asr_live = Arc::clone(&asr_mgr);
                            let cancelled_live = Arc::clone(&cancelled);
                            let finishing_live = Arc::clone(&finishing);
                            Some(tokio::spawn(async move {
                                let ready = match tokio::time::timeout(
                                    Duration::from_millis(CAPTURE_LIVE_AUDIO_FALLBACK_MS),
                                    live_ready_rx,
                                )
                                .await
                                {
                                    Ok(Ok(())) => true,
                                    Ok(Err(_)) => false,
                                    Err(_) => {
                                        if !cancelled_live.load(Ordering::SeqCst)
                                            && !finishing_live.load(Ordering::SeqCst)
                                        {
                                            live_audio_seen.store(true, Ordering::Release);
                                            true
                                        } else {
                                            false
                                        }
                                    }
                                };
                                if ready
                                    && !cancelled_live.load(Ordering::SeqCst)
                                    && !finishing_live.load(Ordering::SeqCst)
                                    && is_current_session(
                                        &asr_live,
                                        &owner_live,
                                        revision,
                                        &dictation_id_live,
                                    )
                                {
                                    let _ = host_live.send(
                                        "voiceRecognition.captureReady",
                                        json!({ "owner": owner_live, "revision": revision }),
                                    );
                                }
                            }))
                        }
                        Some(true) => None,
                    };

                    // Authoritative settings read & provider verification (mirrors iOS VoiceRecognitionCore).
                    let verify_settings = async {
                        let settings = fetch_voice_settings(&connection, tunnel.clone()).await?;
                        parse_asr_settings_authority(&settings, requested_provider.as_deref())
                    };
                    // Request the ticket alongside settings for an explicitly selected Volcengine route.
                    let verified = tokio::try_join!(verify_settings, async {
                        Ok(if requested_provider.as_deref() == Some("volcengine") {
                            Some(request_asr_ticket(&connection, tunnel.clone()).await)
                        } else {
                            None
                        })
                    });
                    let ((resolved_provider, settings_authority), prefetched_ticket) = match verified {
                        Ok(v) => v,
                        Err(err) => {
                            abort_start().await;
                            call.reject(err);
                            return;
                        }
                    };

                    // Establish provider transport:
                    // - volcengine: direct JWT binary WS first, fallback to Host /api/dictation/ws
                    // - openai-compatible: file upload by default; if streaming=true try Host WS and fallback to file upload
                    // - local: Host /api/dictation/ws
                    enum ConnectedTransport {
                        Volcengine(VolcengineBinaryWs),
                        HostWs(HandshakedHostWs),
                        FileUpload,
                    }

                    let transport = if resolved_provider == "volcengine" {
                        let ticket = match prefetched_ticket {
                            Some(result) => result,
                            None => request_asr_ticket(&connection, tunnel.clone()).await,
                        };
                        match ticket {
                            Ok(Some(ticket)) => {
                                match VolcengineBinaryWs::connect(&ticket.speech.url).await {
                                    Ok(ws) => {
                                        let start_frame =
                                            match encode_asr_start_frame(&ticket.context) {
                                                Ok(f) => f,
                                                Err(err) => {
                                                    let _ = ws.tx.send(DictationWsOutbound::Close);
                                                    for t in ws.io_tasks {
                                                        t.abort();
                                                    }
                                                abort_start().await;
                                                    call.reject(err);
                                                    return;
                                                }
                                            };
                                        if let Err(err) = ws.send_binary(start_frame) {
                                            let _ = ws.tx.send(DictationWsOutbound::Close);
                                            for t in ws.io_tasks {
                                                t.abort();
                                            }
                                            abort_start().await;
                                            call.reject(err);
                                            return;
                                        }
                                        ConnectedTransport::Volcengine(ws)
                                    }
                                    Err(err) => {
                                        abort_start().await;
                                        call.reject(err);
                                        return;
                                    }
                                }
                            }
                            Ok(None) => {
                                match connect_and_handshake_host_ws(
                                    &connection,
                                    tunnel.clone(),
                                    &dictation_id,
                                    &resolved_provider,
                                )
                                .await
                                {
                                    Ok(ws) => ConnectedTransport::HostWs(ws),
                                    Err(err) => {
                                        abort_start().await;
                                        call.reject(err);
                                        return;
                                    }
                                }
                            }
                            Err(err) => {
                                abort_start().await;
                                call.reject(err);
                                return;
                            }
                        }
                    } else if resolved_provider == "openai-compatible" {
                        if streaming_requested {
                            match connect_and_handshake_host_ws(
                                &connection,
                                tunnel.clone(),
                                &dictation_id,
                                &resolved_provider,
                            )
                            .await
                            {
                                Ok(ws) => ConnectedTransport::HostWs(ws),
                                Err(_) => ConnectedTransport::FileUpload,
                            }
                        } else {
                            ConnectedTransport::FileUpload
                        }
                    } else {
                        match connect_and_handshake_host_ws(
                            &connection,
                            tunnel.clone(),
                            &dictation_id,
                            &resolved_provider,
                        )
                        .await
                        {
                            Ok(ws) => ConnectedTransport::HostWs(ws),
                            Err(err) => {
                                abort_start().await;
                                call.reject(err);
                                return;
                            }
                        }
                    };

                    if cancelled.load(Ordering::SeqCst)
                        || !is_current_session(&asr_mgr, &owner, revision, &dictation_id)
                    {
                        match transport {
                            ConnectedTransport::Volcengine(ws) => {
                                let _ = ws.tx.send(DictationWsOutbound::Close);
                                for t in ws.io_tasks {
                                    t.abort();
                                }
                            }
                            ConnectedTransport::HostWs(hws) => {
                                let _ = hws.ws.send_json(&json!({
                                    "type": "cancel",
                                    "dictationId": dictation_id,
                                }));
                                let _ = hws.ws.tx.send(DictationWsOutbound::Close);
                                for t in hws.ws.io_tasks {
                                    t.abort();
                                }
                            }
                            ConnectedTransport::FileUpload => {}
                        }
                        call.reject("cancelled");
                        return;
                    }

                    let (
                        transport_kind,
                        ws_tx_opt,
                        reader_task_opt,
                        io_tasks,
                        final_rx_opt,
                        host_chunk_mode,
                        host_has_adpcm,
                    ) = match transport {
                            ConnectedTransport::Volcengine(ws) => {
                                let VolcengineBinaryWs {
                                    tx,
                                    mut rx,
                                    io_tasks,
                                } = ws;
                                let (final_tx, final_rx) = oneshot::channel();
                                let owner_r = owner.clone();
                                let host_r = host_ev.clone();
                                let asr_r = Arc::clone(&asr_mgr);
                                let cancelled_r = Arc::clone(&cancelled);
                                let finishing_r = Arc::clone(&finishing);
                                let latest_r = Arc::clone(&latest_partial);
                                let reader_task = tokio::spawn(async move {
                                    let mut final_tx = Some(final_tx);
                                    while let Some(Some(raw)) = rx.recv().await {
                                        if cancelled_r.load(Ordering::SeqCst) {
                                            return;
                                        }
                                        match decode_asr_frame(&raw) {
                                            Ok((maybe_text, is_final)) => {
                                                if let Some(text) = maybe_text {
                                                    if let Ok(mut guard) = latest_r.lock() {
                                                        *guard = text.clone();
                                                    }
                                                    if !is_final
                                                        && !finishing_r.load(Ordering::SeqCst)
                                                        && !cancelled_r.load(Ordering::SeqCst)
                                                    {
                                                        let _ = host_r.send(
                                                            "voiceRecognition.partial",
                                                            json!({
                                                                "owner": owner_r,
                                                                "revision": revision,
                                                                "text": text,
                                                            }),
                                                        );
                                                    }
                                                }
                                                if is_final {
                                                    let final_text = latest_r
                                                        .lock()
                                                        .map(|g| g.clone())
                                                        .unwrap_or_default();
                                                    if let Some(tx) = final_tx.take() {
                                                        let _ = tx.send(Ok(final_text));
                                                    }
                                                    return;
                                                }
                                            }
                                            Err(err) => {
                                                if let Some(tx) = final_tx.take() {
                                                    let _ = tx.send(Err(err));
                                                }
                                                if !finishing_r.load(Ordering::SeqCst)
                                                    && !cancelled_r.load(Ordering::SeqCst)
                                                {
                                                    if let Some(s) = take_matching_session(
                                                        &asr_r, &owner_r, revision,
                                                    ) {
                                                        let _ = tokio::task::spawn_blocking(move || {
                                                            s.abort_all(false);
                                                        });
                                                    }
                                                    let _ = host_r.send(
                                                        "voiceRecognition.invalidated",
                                                        json!({
                                                            "owner": owner_r,
                                                            "revision": revision,
                                                        }),
                                                    );
                                                }
                                                return;
                                            }
                                        }
                                    }
                                    if let Some(tx) = final_tx.take() {
                                        let _ = tx.send(Err("volcengine_asr_ws_closed".to_owned()));
                                    }
                                    if !finishing_r.load(Ordering::SeqCst)
                                        && !cancelled_r.load(Ordering::SeqCst)
                                    {
                                        if let Some(s) =
                                            take_matching_session(&asr_r, &owner_r, revision)
                                        {
                                            let _ = tokio::task::spawn_blocking(move || {
                                                s.abort_all(false);
                                            });
                                        }
                                        let _ = host_r.send(
                                            "voiceRecognition.invalidated",
                                            json!({
                                                "owner": owner_r,
                                                "revision": revision,
                                            }),
                                        );
                                    }
                                });
                                (
                                    AsrTransportKind::VolcengineDirect,
                                    Some(tx),
                                    Some(reader_task),
                                    io_tasks,
                                    Some(final_rx),
                                    HostChunkMode::LegacyJsonBase64,
                                    false,
                                )
                            }
                            ConnectedTransport::HostWs(hws) => {
                                let HandshakedHostWs {
                                    ws,
                                    chunk_mode,
                                    has_adpcm,
                                } = hws;
                                let DictationWsClient {
                                    tx,
                                    mut rx,
                                    io_tasks,
                                } = ws;
                                let (final_tx, final_rx) = oneshot::channel();
                                let owner_r = owner.clone();
                                let did_r = dictation_id.clone();
                                let host_r = host_ev.clone();
                                let asr_r = Arc::clone(&asr_mgr);
                                let cancelled_r = Arc::clone(&cancelled);
                                let finishing_r = Arc::clone(&finishing);
                                let latest_r = Arc::clone(&latest_partial);
                                let timeout_r = Arc::clone(&finish_timeout_ms);
                                let reader_task = tokio::spawn(async move {
                                    let mut final_tx = Some(final_tx);
                                    while let Some(Some(raw)) = rx.recv().await {
                                        if cancelled_r.load(Ordering::SeqCst) {
                                            return;
                                        }
                                        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                                            continue;
                                        };
                                        if val.get("dictationId").and_then(Value::as_str)
                                            != Some(did_r.as_str())
                                        {
                                            continue;
                                        }
                                        match val.get("type").and_then(Value::as_str) {
                                            Some("partial") => {
                                                if let Some(text) =
                                                    val.get("text").and_then(Value::as_str)
                                                {
                                                    if let Ok(mut guard) = latest_r.lock() {
                                                        *guard = text.to_owned();
                                                    }
                                                    if !finishing_r.load(Ordering::SeqCst)
                                                        && !cancelled_r.load(Ordering::SeqCst)
                                                    {
                                                        let _ = host_r.send(
                                                            "voiceRecognition.partial",
                                                            json!({
                                                                "owner": owner_r,
                                                                "revision": revision,
                                                                "text": text,
                                                            }),
                                                        );
                                                    }
                                                }
                                            }
                                            Some("finish_accepted") => {
                                                if let Some(ms) =
                                                    val.get("timeoutMs").and_then(Value::as_f64)
                                                    && ms.is_finite()
                                                    && (1.0..=300_000.0).contains(&ms)
                                                    && let Ok(mut guard) = timeout_r.lock()
                                                {
                                                    *guard = (ms as u64).saturating_add(5_000);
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
                                                if !finishing_r.load(Ordering::SeqCst)
                                                    && !cancelled_r.load(Ordering::SeqCst)
                                                {
                                                    if let Some(s) = take_matching_session(
                                                        &asr_r, &owner_r, revision,
                                                    ) {
                                                        let _ = tokio::task::spawn_blocking(move || {
                                                            s.abort_all(false);
                                                        });
                                                    }
                                                    let _ = host_r.send(
                                                        "voiceRecognition.invalidated",
                                                        json!({
                                                            "owner": owner_r,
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
                                    if !finishing_r.load(Ordering::SeqCst)
                                        && !cancelled_r.load(Ordering::SeqCst)
                                    {
                                        if let Some(s) =
                                            take_matching_session(&asr_r, &owner_r, revision)
                                        {
                                            let _ = tokio::task::spawn_blocking(move || {
                                                s.abort_all(false);
                                            });
                                        }
                                        let _ = host_r.send(
                                            "voiceRecognition.invalidated",
                                            json!({
                                                "owner": owner_r,
                                                "revision": revision,
                                            }),
                                        );
                                    }
                                });
                                (
                                    AsrTransportKind::HostWs,
                                    Some(tx),
                                    Some(reader_task),
                                    io_tasks,
                                    Some(final_rx),
                                    chunk_mode,
                                    has_adpcm,
                                )
                            }
                            ConnectedTransport::FileUpload => (
                                AsrTransportKind::FileUpload,
                                None,
                                None,
                                Vec::new(),
                                None,
                                HostChunkMode::LegacyJsonBase64,
                                false,
                            ),
                        };

                    // Pump captured PCM into transport + memory buffer (for file upload / retry) and emit RMS levels.
                    let pump_task = {
                        let ws_tx = ws_tx_opt.clone();
                        let owner = owner.clone();
                        let dictation_id = dictation_id.clone();
                        let host_ev = host_ev.clone();
                        let asr_mgr = Arc::clone(&asr_mgr);
                        let cancelled = Arc::clone(&cancelled);
                        let finishing = Arc::clone(&finishing);
                        let pcm_buffer = Arc::clone(&pcm_buffer);
                        tokio::spawn(async move {
                            let started_at = Instant::now();
                            let deadline = tokio::time::Instant::now()
                                + Duration::from_secs(MAX_ASR_SECONDS);
                            let mut last_level_emit: Option<Instant> = None;
                            let mut total_bytes: usize = 0;
                            let mut seq: i64 = 0;
                            let mut last_seq: i64 = -1;
                            let mut volc_pending: Vec<u8> = Vec::new();
                            let mut host_pending: Vec<u8> = Vec::new();
                            let mut host_encoder = if transport_kind == AsrTransportKind::HostWs {
                                Some(HostChunkEncoder::new(
                                    host_chunk_mode,
                                    dictation_id.clone(),
                                    host_has_adpcm,
                                ))
                            } else {
                                None
                            };

                            loop {
                                let next_chunk = tokio::select! {
                                    chunk = pcm_rx.recv() => chunk,
                                    _ = tokio::time::sleep_until(deadline), if !finishing.load(Ordering::SeqCst) => {
                                        if let Some(s) = take_matching_session(&asr_mgr, &owner, revision) {
                                            let _ = tokio::task::spawn_blocking(move || {
                                                s.abort_all(true);
                                            });
                                        }
                                        let _ = host_ev.send(
                                            "voiceRecognition.invalidated",
                                            json!({ "owner": owner, "revision": revision }),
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
                                        json!({ "owner": owner, "revision": revision }),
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

                                if let Ok(mut buf) = pcm_buffer.lock()
                                    && buf.len().saturating_add(pcm.len()) <= MAX_ASR_BYTES
                                {
                                    buf.extend_from_slice(&pcm);
                                }
                                total_bytes = total_bytes.saturating_add(pcm.len());

                                match transport_kind {
                                    AsrTransportKind::VolcengineDirect => {
                                        if let Some(ref tx) = ws_tx {
                                            volc_pending.extend_from_slice(&pcm);
                                            while volc_pending.len() >= VOLCENGINE_ASR_CHUNK_BYTES {
                                                let chunk: Vec<u8> = volc_pending
                                                    .drain(..VOLCENGINE_ASR_CHUNK_BYTES)
                                                    .collect();
                                                if tx
                                                    .send(DictationWsOutbound::Binary(
                                                        encode_asr_frame(&chunk, true, false),
                                                    ))
                                                    .is_err()
                                                {
                                                    return last_seq;
                                                }
                                            }
                                        }
                                    }
                                    AsrTransportKind::HostWs => {
                                        if let (Some(tx), Some(enc)) =
                                            (ws_tx.as_ref(), host_encoder.as_mut())
                                        {
                                            host_pending.extend_from_slice(&pcm);
                                            if host_pending.len() >= HOST_CHUNK_TARGET_BYTES {
                                                let take =
                                                    host_pending.len() - (host_pending.len() % 640);
                                                if take > 0 {
                                                    let chunk: Vec<u8> =
                                                        host_pending.drain(..take).collect();
                                                    if let Some(outbound) =
                                                        enc.encode_chunk(&chunk, seq as u32)
                                                    {
                                                        if tx.send(outbound).is_err() {
                                                            break;
                                                        }
                                                        last_seq = seq;
                                                        seq += 1;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    AsrTransportKind::FileUpload => {}
                                }
                            }

                            // Flush remaining partial Host/Opus/Volcengine PCM tail after capture stopped.
                            if transport_kind == AsrTransportKind::HostWs
                                && !cancelled.load(Ordering::SeqCst)
                                && let (Some(tx), Some(enc)) =
                                    (ws_tx.as_ref(), host_encoder.as_mut())
                            {
                                if !host_pending.is_empty()
                                    && let Some(outbound) =
                                        enc.encode_chunk(&host_pending, seq as u32)
                                    && tx.send(outbound).is_ok()
                                {
                                    last_seq = seq;
                                    seq += 1;
                                }
                                if let Some(outbound) = enc.flush_tail(seq as u32)
                                    && tx.send(outbound).is_ok()
                                {
                                    last_seq = seq;
                                }
                            }
                            if transport_kind == AsrTransportKind::VolcengineDirect
                                && !cancelled.load(Ordering::SeqCst)
                                && !volc_pending.is_empty()
                                && let Some(ref tx) = ws_tx
                            {
                                let _ = tx.send(DictationWsOutbound::Binary(encode_asr_frame(
                                    &volc_pending,
                                    true,
                                    false,
                                )));
                            }

                            last_seq
                        })
                    };

                    // Install the verified provider and live transport into the active session.
                    let installed = {
                        let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(active) = mgr.active.as_mut()
                            && active.owner == owner
                            && active.revision == revision
                            && active.dictation_id == dictation_id
                            && !active.cancelled.load(Ordering::SeqCst)
                        {
                            active.transport_kind = transport_kind;
                            active.provider = resolved_provider.clone();
                            active.settings_authority = settings_authority;
                            active.ws_tx = ws_tx_opt;
                            active.pump_task = Some(pump_task);
                            active.reader_task = reader_task_opt;
                            active.io_tasks = io_tasks;
                            active.final_rx = final_rx_opt;
                            true
                        } else {
                            pump_task.abort();
                            if let Some(tx) = ws_tx_opt {
                                if transport_kind == AsrTransportKind::HostWs {
                                    let _ = tx.send(DictationWsOutbound::Text(
                                        json!({
                                            "type": "cancel",
                                            "dictationId": dictation_id,
                                        })
                                        .to_string(),
                                    ));
                                }
                                let _ = tx.send(DictationWsOutbound::Close);
                            }
                            if let Some(t) = reader_task_opt {
                                t.abort();
                            }
                            for t in io_tasks {
                                t.abort();
                            }
                            false
                        }
                    };

                    if !installed {
                        if let Some(task) = live_ready_task {
                            task.abort();
                        }
                        call.reject("cancelled");
                        return;
                    }

                    // Wait for the microphone to deliver its first live audio frame before
                    // resolving `start` so fast local transports never mark the UI ready while a
                    // cold Bluetooth HFP/SCO handshake is still outputting zeros.
                    if let Some(task) = live_ready_task {
                        let _ = task.await;
                    }

                    if cancelled.load(Ordering::SeqCst)
                        || !is_current_session(&asr_mgr, &owner, revision, &dictation_id)
                    {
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
            handle_async(host, "voiceRecognition.stopCapture", rt.clone(), move |call| {
                let asr_mgr = Arc::clone(&asr_mgr);
                async move {
                    let (owner, revision) = match parse_owner_revision(&call) {
                        Ok(value) => value,
                        Err(err) => {
                            call.reject(err);
                            return;
                        }
                    };
                    let capture = {
                        let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
                        mgr.active
                            .as_mut()
                            .filter(|session| session.owner == owner && session.revision == revision)
                            .and_then(|session| {
                                session.capture_stop_requested = true;
                                session.finishing.store(true, Ordering::SeqCst);
                                session.capture.take()
                            })
                    };
                    if let Some(mut capture) = capture {
                        let _ = tokio::task::spawn_blocking(move || capture.stop_and_dispose(true))
                            .await;
                    }
                    call.resolve(Value::Null);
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

                    let extracted = {
                        let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
                        match mgr.active.as_mut() {
                            Some(active) if active.owner == owner && active.revision == revision && !active.provider.is_empty() => {
                                if let Some(ref cached) = active.cached_result {
                                    Ok(EitherFinish::Cached(cached.clone()))
                                } else {
                                    active.finishing.store(true, Ordering::SeqCst);
                                    Ok(EitherFinish::Live {
                                        transport_kind: active.transport_kind,
                                        provider: active.provider.clone(),
                                        connection: active.connection.clone(),
                                        tunnel: active.tunnel.clone(),
                                        settings_authority: active.settings_authority.clone(),
                                        capture: active.capture.take(),
                                        pump_task: active.pump_task.take(),
                                        ws_tx: active.ws_tx.take(),
                                        reader_task: active.reader_task.take(),
                                        io_tasks: std::mem::take(&mut active.io_tasks),
                                        final_rx: active.final_rx.take(),
                                        finish_timeout_ms: Arc::clone(&active.finish_timeout_ms),
                                        dictation_id: active.dictation_id.clone(),
                                        latest_partial: Arc::clone(&active.latest_partial),
                                        pcm_buffer: Arc::clone(&active.pcm_buffer),
                                    })
                                }
                            }
                            _ => Err("voice_recognition_not_active".to_owned()),
                        }
                    };

                    enum EitherFinish {
                        Cached(String),
                        Live {
                            transport_kind: AsrTransportKind,
                            provider: String,
                            connection: SavedConnection,
                            tunnel: Option<RelayTunnel>,
                            settings_authority: Value,
                            capture: Option<PlatformAudioCapture>,
                            pump_task: Option<JoinHandle<i64>>,
                            ws_tx: Option<mpsc::UnboundedSender<DictationWsOutbound>>,
                            reader_task: Option<JoinHandle<()>>,
                            io_tasks: Vec<JoinHandle<()>>,
                            final_rx: Option<oneshot::Receiver<Result<String, String>>>,
                            finish_timeout_ms: Arc<Mutex<u64>>,
                            dictation_id: String,
                            latest_partial: Arc<Mutex<String>>,
                            pcm_buffer: Arc<Mutex<Vec<u8>>>,
                        },
                    }

                    let live = match extracted {
                        Ok(EitherFinish::Cached(text)) => {
                            call.resolve(json!({ "text": text }));
                            return;
                        }
                        Ok(EitherFinish::Live { .. }) => match extracted.unwrap() {
                            EitherFinish::Live {
                                transport_kind,
                                provider,
                                connection,
                                tunnel,
                                settings_authority,
                                capture,
                                pump_task,
                                ws_tx,
                                reader_task,
                                io_tasks,
                                final_rx,
                                finish_timeout_ms,
                                dictation_id,
                                latest_partial,
                                pcm_buffer,
                            } => (
                                transport_kind,
                                provider,
                                connection,
                                tunnel,
                                settings_authority,
                                capture,
                                pump_task,
                                ws_tx,
                                reader_task,
                                io_tasks,
                                final_rx,
                                finish_timeout_ms,
                                dictation_id,
                                latest_partial,
                                pcm_buffer,
                            ),
                            EitherFinish::Cached(_) => unreachable!(),
                        },
                        Err(err) => {
                            call.reject(err);
                            return;
                        }
                    };

                    let (
                        transport_kind,
                        provider,
                        connection,
                        tunnel,
                        settings_authority,
                        capture,
                        pump_task,
                        ws_tx,
                        reader_task,
                        io_tasks,
                        final_rx,
                        finish_timeout_ms,
                        dictation_id,
                        latest_partial,
                        pcm_buffer,
                    ) = live;

                    // 1) Stop microphone capture and flush remaining PCM frames.
                    if let Some(mut cap) = capture {
                        let _ = tokio::task::spawn_blocking(move || {
                            cap.stop_and_dispose(true);
                        })
                        .await;
                    }

                    // 2) Wait for pump_task to drain queued PCM chunks.
                    let final_seq = if let Some(task) = pump_task {
                        task.await.unwrap_or(-1)
                    } else {
                        -1
                    };

                    let captured_pcm = pcm_buffer
                        .lock()
                        .map(|g| g.clone())
                        .unwrap_or_default();

                    // Re-verify non-secret settings authority before replay/upload (mirrors iOS).
                    if transport_kind != AsrTransportKind::VolcengineDirect {
                        match fetch_voice_settings(&connection, tunnel.clone()).await {
                            Ok(cur) => {
                                match parse_asr_settings_authority(&cur, Some(provider.as_str())) {
                                    Ok((_, cur_auth)) if cur_auth == settings_authority => {}
                                    Ok(_) => {
                                        if let Some(t) = reader_task {
                                            t.abort();
                                        }
                                        for t in io_tasks {
                                            t.abort();
                                        }
                                        call.reject("settingsChanged");
                                        return;
                                    }
                                    Err(err) => {
                                        if let Some(t) = reader_task {
                                            t.abort();
                                        }
                                        for t in io_tasks {
                                            t.abort();
                                        }
                                        call.reject(err);
                                        return;
                                    }
                                }
                            }
                            Err(err) => {
                                if let Some(t) = reader_task {
                                    t.abort();
                                }
                                for t in io_tasks {
                                    t.abort();
                                }
                                call.reject(err);
                                return;
                            }
                        }
                    }

                    // 3) Finalize recognition by transport kind (supports retry when ws_tx is None!).
                    let result: Result<String, String> = match transport_kind {
                        AsrTransportKind::VolcengineDirect => {
                            if let (Some(tx), Some(rx)) = (ws_tx, final_rx) {
                                let send_res = tx.send(DictationWsOutbound::Binary(
                                    encode_asr_frame(&[], true, true),
                                ));
                                let awaited = if send_res.is_ok() {
                                    match tokio::time::timeout(Duration::from_secs(30), rx).await {
                                        Ok(Ok(res)) => res,
                                        Ok(Err(_)) => Err("volcengine_asr_ws_closed".to_owned()),
                                        Err(_) => Err("dictation_finish_timeout".to_owned()),
                                    }
                                } else {
                                    Err("volcengine_asr_ws_closed".to_owned())
                                };
                                let _ = tx.send(DictationWsOutbound::Close);
                                if let Some(t) = reader_task {
                                    t.abort();
                                }
                                for t in io_tasks {
                                    t.abort();
                                }
                                awaited
                            } else {
                                // Explicit retry after prior failure: mint a fresh direct ticket & replay retained PCM.
                                match request_asr_ticket(&connection, tunnel.clone()).await {
                                    Ok(Some(ticket)) => {
                                        replay_volcengine_pcm(&ticket, &captured_pcm).await
                                    }
                                    Ok(None) => Err("volcengine_ticket_unavailable".to_owned()),
                                    Err(err) => Err(err),
                                }
                            }
                        }
                        AsrTransportKind::FileUpload => {
                            transcribe_wav_via_host(&connection, tunnel.clone(), &captured_pcm).await
                        }
                        AsrTransportKind::HostWs => {
                            if let (Some(tx), Some(mut rx)) = (ws_tx, final_rx) {
                                let finish_frame = json!({
                                    "type": "finish",
                                    "dictationId": dictation_id,
                                    "finalSeq": final_seq,
                                });
                                let send_ok = tx
                                    .send(DictationWsOutbound::Text(finish_frame.to_string()))
                                    .is_ok();
                                let awaited = if send_ok {
                                    let deadline = Instant::now() + Duration::from_secs(30);
                                    loop {
                                        let budget_ms = finish_timeout_ms
                                            .lock()
                                            .map(|g| *g)
                                            .unwrap_or(30_000);
                                        let effective_deadline =
                                            deadline.max(Instant::now() + Duration::from_millis(250));
                                        let wait_slice = Duration::from_millis(250)
                                            .min(Duration::from_millis(budget_ms));
                                        match tokio::time::timeout(wait_slice, &mut rx).await {
                                            Ok(Ok(res)) => break res,
                                            Ok(Err(_)) => {
                                                break Err("dictation_ws_closed".to_owned());
                                            }
                                            Err(_) => {
                                                let total_budget = Duration::from_millis(
                                                    finish_timeout_ms
                                                        .lock()
                                                        .map(|g| *g)
                                                        .unwrap_or(30_000),
                                                );
                                                if Instant::now() >= effective_deadline
                                                    && Instant::now()
                                                        .duration_since(
                                                            deadline - Duration::from_secs(30),
                                                        )
                                                        >= total_budget
                                                {
                                                    break Err(
                                                        "dictation_finish_timeout".to_owned(),
                                                    );
                                                }
                                            }
                                        }
                                    }
                                } else {
                                    Err("dictation_ws_closed".to_owned())
                                };
                                let _ = tx.send(DictationWsOutbound::Close);
                                if let Some(t) = reader_task {
                                    t.abort();
                                }
                                for t in io_tasks {
                                    t.abort();
                                }
                                awaited
                            } else {
                                // Explicit retry on Host WS: reconnect and replay retained PCM.
                                match connect_and_handshake_host_ws(
                                    &connection,
                                    tunnel.clone(),
                                    &dictation_id,
                                    &provider,
                                )
                                .await
                                {
                                    Ok(hws) => {
                                        let HandshakedHostWs {
                                            mut ws,
                                            chunk_mode,
                                            has_adpcm,
                                        } = hws;
                                        let mut encoder = HostChunkEncoder::new(
                                            chunk_mode,
                                            dictation_id.clone(),
                                            has_adpcm,
                                        );
                                        let mut seq = 0i64;
                                        let mut last_seq = -1i64;
                                        for chunk in captured_pcm.chunks(VOLCENGINE_ASR_CHUNK_BYTES) {
                                            if let Some(outbound) =
                                                encoder.encode_chunk(chunk, seq as u32)
                                            {
                                                if ws.tx.send(outbound).is_err() {
                                                    break;
                                                }
                                                last_seq = seq;
                                                seq += 1;
                                            }
                                        }
                                        if let Some(outbound) = encoder.flush_tail(seq as u32)
                                            && ws.tx.send(outbound).is_ok()
                                        {
                                            last_seq = seq;
                                        }
                                        let _ = ws.send_json(&json!({
                                            "type": "finish",
                                            "dictationId": dictation_id,
                                            "finalSeq": last_seq,
                                        }));
                                        let replay = tokio::time::timeout(
                                            Duration::from_secs(60),
                                            async {
                                                while let Some(Some(raw)) = ws.rx.recv().await {
                                                    let Ok(val) = serde_json::from_str::<Value>(&raw)
                                                    else {
                                                        continue;
                                                    };
                                                    if val
                                                        .get("dictationId")
                                                        .and_then(Value::as_str)
                                                        != Some(dictation_id.as_str())
                                                    {
                                                        continue;
                                                    }
                                                    match val.get("type").and_then(Value::as_str) {
                                                        Some("final") => {
                                                            return Ok(val
                                                                .get("text")
                                                                .and_then(Value::as_str)
                                                                .unwrap_or("")
                                                                .to_owned());
                                                        }
                                                        Some("error") => {
                                                            return Err(val
                                                                .get("error")
                                                                .and_then(Value::as_str)
                                                                .unwrap_or("dictation_failed")
                                                                .to_owned());
                                                        }
                                                        _ => {}
                                                    }
                                                }
                                                Err("dictation_ws_closed".to_owned())
                                            },
                                        )
                                        .await;
                                        let _ = ws.tx.send(DictationWsOutbound::Close);
                                        for t in ws.io_tasks {
                                            t.abort();
                                        }
                                        match replay {
                                            Ok(res) => res,
                                            Err(_) => Err("dictation_finish_timeout".to_owned()),
                                        }
                                    }
                                    Err(err) => Err(err),
                                }
                            }
                        }
                    };

                    match result {
                        Ok(text) => {
                            let resolved = if text.is_empty() {
                                latest_partial
                                    .lock()
                                    .map(|g| g.clone())
                                    .unwrap_or_default()
                            } else {
                                text
                            };
                            // Cache result and clear PCM until explicit cancel (mirrors iOS).
                            {
                                let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
                                if let Some(active) = mgr.active.as_mut()
                                    && active.owner == owner
                                    && active.revision == revision
                                {
                                    active.cached_result = Some(resolved.clone());
                                    if let Ok(mut buf) = active.pcm_buffer.lock() {
                                        buf.clear();
                                    }
                                }
                            }
                            call.resolve(json!({ "text": resolved }));
                        }
                        Err(err) => {
                            // Keep retained PCM in active session so retry can replay without re-recording.
                            call.reject(err);
                        }
                    }
                }
            });
        }

        {
            let asr_mgr = Arc::clone(&asr_mgr);
            handle_async(host, "voiceRecognition.cancel", rt, move |call| {
                let asr_mgr = Arc::clone(&asr_mgr);
                async move {
                    let owner = call
                        .data()
                        .get("owner")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let revision = call.data().get("revision").and_then(Value::as_i64);

                    let taken = {
                        let mut mgr = asr_mgr.lock().unwrap_or_else(|e| e.into_inner());
                        let matches = match (&mgr.active, owner, revision) {
                            (Some(active), Some(o), Some(r)) => {
                                active.owner == o && active.revision == r
                            }
                            (Some(active), Some(o), None) => active.owner == o,
                            (Some(_), None, _) => true,
                            (None, _, _) => false,
                        };
                        if matches { mgr.active.take() } else { None }
                    };

                    if let Some(session) = taken {
                        let _ = tokio::task::spawn_blocking(move || {
                            session.abort_all(true);
                        })
                        .await;
                    }
                    call.resolve(Value::Null);
                }
            });
        }

        asr_mgr
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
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
                "streaming": false,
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

#[cfg(all(test, any(target_os = "macos", target_os = "windows")))]
pub(crate) use asr::test_relay_dictation;

pub(crate) fn register(
    host: &HostChannel,
    rt: Handle,
    bridge: Arc<Mutex<BridgeState>>,
) -> VoiceInvalidator {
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

                let (scope, selected) = {
                    let mut st = bridge.lock().unwrap_or_else(|e| e.into_inner());
                    let scope = call.data().get("expectedHost").cloned().or_else(|| st.selected_scope());
                    let selected = st.verify_scope_and_tunnel(scope.as_ref(), true);
                    (scope, selected)
                };

                let (Some(scope), Ok((connection, tunnel))) = (scope, selected) else {
                    call.reject("speech_unavailable");
                    return;
                };
                let ticket = {
                    let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                    let ticket = mgr.alloc_token();
                    mgr.preparing.insert(owner.clone(), ticket);
                    ticket
                };

                let response = perform_http_raw(
                    &connection,
                    tunnel,
                    "/api/voice/settings",
                    "GET",
                    None,
                    HashMap::new(),
                    15,
                )
                .await;
                let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                if mgr.preparing.get(&owner) != Some(&ticket) {
                    call.reject("cancelled");
                    return;
                }
                mgr.preparing.remove(&owner);
                let config = match response {
                    Ok((status, _, _, bytes)) if (200..300).contains(&status) => {
                        match serde_json::from_slice::<Value>(&bytes) {
                            Ok(v) => SpeechConfig::from_settings(&v),
                            Err(_) => {
                                call.reject("speech_unavailable");
                                return;
                            }
                        }
                    }
                    _ => {
                        call.reject("speech_unavailable");
                        return;
                    }
                };

                let public = config.public_value();
                mgr.prepared.insert(owner, (scope, config));
                drop(mgr);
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
                let source = call
                    .data()
                    .get("source")
                    .and_then(Value::as_str)
                    .unwrap_or("manual")
                    .to_owned();
                if !matches!(source.as_str(), "manual" | "auto-read" | "settings-preview") {
                    call.reject("speech_invalid_source");
                    return;
                }
                if text.is_empty() {
                    call.resolve(Value::Null);
                    return;
                }

                let (connection, tunnel, config, token, slot, cancelled, cancel_rx) = {
                    let mut st = bridge.lock().unwrap_or_else(|e| e.into_inner());
                    let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                    let (scope, cfg) = match mgr.segment_settings(&owner, call.data().get("expectedHost")) {
                        Ok(prepared) => prepared,
                        Err(error) => {
                            call.reject(error);
                            return;
                        }
                    };
                    let Ok((connection, tunnel)) = st.verify_scope_and_tunnel(Some(scope), true) else {
                        call.reject("host_scope_stale");
                        return;
                    };
                    drop(st);
                    let cfg = cfg.clone();
                    if !cfg.visible && source != "auto-read" && source != "settings-preview" {
                        call.reject("speech_unavailable");
                        return;
                    }
                    let too_long = if cfg.provider == "volcengine" {
                        text.encode_utf16().count() > 10_000
                    } else {
                        text.len() > 4096
                    };
                    if too_long {
                        call.reject("speech_text_too_long");
                        return;
                    }
                    mgr.stop_active(None);
                    let token = mgr.alloc_token();
                    let slot = ChildSlot::new();
                    let cancelled = Arc::new(AtomicBool::new(false));
                    let (cancel_tx, cancel_rx) = oneshot::channel();
                    mgr.active = Some(ActivePlayback {
                        owner: owner.clone(),
                        token,
                        slot: Arc::clone(&slot),
                        #[cfg(target_os = "macos")]
                        pcm_out: None,
                        temp_file: None,
                        cancelled: Arc::clone(&cancelled),
                        cancel_tx: Some(cancel_tx),
                    });
                    (connection, tunnel, cfg, token, slot, cancelled, cancel_rx)
                };

                let clear_active = |speech: &Arc<Mutex<SpeechManager>>, token: u64| {
                    let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                    if mgr.active.as_ref().is_some_and(|a| a.token == token)
                        && let Some(active) = mgr.active.take()
                    {
                        #[cfg(target_os = "macos")]
                        if let Some(out) = active.pcm_out {
                            out.stop();
                        }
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

                // ---- Volcengine Direct Streaming TTS + Subtitles + Position Clock (macOS) ----
                #[cfg(target_os = "macos")]
                if config.provider == "volcengine" {
                    {
                        match request_tts_ticket(&connection, tunnel.clone()).await {
                            Ok(Some(ticket)) => {
                                if cancelled.load(Ordering::SeqCst) {
                                    clear_active(&speech, token);
                                    call.resolve(Value::Null);
                                    return;
                                }
                                let output =
                                    match pcm_output::MacAudioOutput::new(ticket.pitch, ticket.volume) {
                                        Ok(out) => out,
                                        Err(err) => {
                                            clear_active(&speech, token);
                                            call.reject(err);
                                            return;
                                        }
                                    };
                                {
                                    let mut mgr = speech.lock().unwrap_or_else(|e| e.into_inner());
                                    if let Some(active) = mgr.active.as_mut()
                                        && active.token == token
                                    {
                                        active.pcm_out = Some(Arc::clone(&output));
                                    } else {
                                        output.stop();
                                        call.resolve(Value::Null);
                                        return;
                                    }
                                }

                                let playback_rate =
                                    2.0_f64.powf(ticket.pitch.clamp(0.5, 2.0) - 1.0);
                                let startup_bytes = (((0.4 * playback_rate * 48_000.0).round()
                                    as usize)
                                    .max(2))
                                    & !1;
                                let mut pending_pcm: Vec<u8> = Vec::new();
                                let mut carry: Option<u8> = None;
                                let mut started = false;
                                let mut queued_subtitles: Vec<Value> = Vec::new();
                                let mut clock_task: Option<tokio::task::JoinHandle<()>> = None;

                                let start_playback = |started: &mut bool,
                                                      queued_subtitles: &mut Vec<Value>,
                                                      clock_task: &mut Option<
                                    tokio::task::JoinHandle<()>,
                                >|
                                 -> Result<(), String> {
                                    if *started {
                                        return Ok(());
                                    }
                                    *started = true;
                                    output.start()?;
                                    let mut ev = json!({
                                        "owner": owner,
                                        "revision": revision,
                                    });
                                    if !queued_subtitles.is_empty()
                                        && let Some(obj) = ev.as_object_mut()
                                    {
                                        obj.insert(
                                            "subtitles".into(),
                                            Value::Array(std::mem::take(queued_subtitles)),
                                        );
                                    }
                                    let _ = host_ev.send("speech.playing", ev);
                                    let out_clock = Arc::clone(&output);
                                    let host_clock = host_ev.clone();
                                    let owner_clock = owner.clone();
                                    let cancel_clock = Arc::clone(&cancelled);
                                    *clock_task = Some(tokio::spawn(async move {
                                        while !cancel_clock.load(Ordering::SeqCst) {
                                            if let Some(pos) = out_clock.current_position_secs() {
                                                let _ = host_clock.send(
                                                    "speech.position",
                                                    json!({
                                                        "owner": owner_clock,
                                                        "revision": revision,
                                                        "position": pos,
                                                    }),
                                                );
                                            }
                                            tokio::time::sleep(Duration::from_millis(80)).await;
                                        }
                                    }));
                                    Ok(())
                                };

                                let stream_res = stream_volcengine_tts(
                                    &ticket,
                                    &text,
                                    &cancelled,
                                    |ev| match ev {
                                        VolcengineTtsEvent::Audio(chunk) => {
                                            let mut combined = Vec::with_capacity(
                                                chunk.len() + usize::from(carry.is_some()),
                                            );
                                            if let Some(b) = carry.take() {
                                                combined.push(b);
                                            }
                                            combined.extend_from_slice(&chunk);
                                            if !combined.len().is_multiple_of(2) {
                                                carry = combined.pop();
                                            }
                                            if combined.is_empty() {
                                                return Ok(());
                                            }
                                            if !started {
                                                pending_pcm.extend_from_slice(&combined);
                                                if pending_pcm.len() >= startup_bytes {
                                                    let initial = std::mem::take(&mut pending_pcm);
                                                    tokio::task::block_in_place(|| {
                                                        output.enqueue_pcm(&initial, &cancelled)
                                                    })?;
                                                    start_playback(
                                                        &mut started,
                                                        &mut queued_subtitles,
                                                        &mut clock_task,
                                                    )?;
                                                }
                                            } else {
                                                tokio::task::block_in_place(|| {
                                                    output.enqueue_pcm(&combined, &cancelled)
                                                })?;
                                            }
                                            Ok(())
                                        }
                                        VolcengineTtsEvent::Subtitle(subtitle) => {
                                            if cancelled.load(Ordering::SeqCst) {
                                                return Ok(());
                                            }
                                            if !started {
                                                queued_subtitles.push(subtitle);
                                            } else {
                                                let _ = host_ev.send(
                                                    "speech.subtitle",
                                                    json!({
                                                        "owner": owner,
                                                        "revision": revision,
                                                        "subtitle": subtitle,
                                                    }),
                                                );
                                            }
                                            Ok(())
                                        }
                                    },
                                )
                                .await;

                                let final_res: Result<(), String> = match stream_res {
                                    Ok(()) => async {
                                        if carry.is_some() {
                                            return Err("volcengine_tts_odd_pcm".to_owned());
                                        }
                                        if !pending_pcm.is_empty() {
                                            let tail = std::mem::take(&mut pending_pcm);
                                            output.enqueue_pcm(&tail, &cancelled)?;
                                        }
                                        if !started {
                                            start_playback(
                                                &mut started,
                                                &mut queued_subtitles,
                                                &mut clock_task,
                                            )?;
                                        }
                                        let out_drain = Arc::clone(&output);
                                        let cancel_drain = Arc::clone(&cancelled);
                                        tokio::task::spawn_blocking(move || {
                                            out_drain.drain(&cancel_drain)
                                        })
                                        .await
                                        .map_err(|e| format!("pcm_drain_join: {e}"))
                                        .and_then(|r| r)
                                    }
                                    .await,
                                    Err(err) => Err(err),
                                };

                                if let Some(task) = clock_task.take() {
                                    task.abort();
                                }
                                output.stop();
                                clear_active(&speech, token);

                                if cancelled.load(Ordering::SeqCst) {
                                    call.resolve(Value::Null);
                                    return;
                                }
                                match final_res {
                                    Ok(()) => call.resolve(Value::Null),
                                    Err(ref e) if e == "cancelled" => call.resolve(Value::Null),
                                    Err(err) => call.reject(err),
                                }
                                return;
                            }
                            Ok(None) => {
                                // Older Host without `/api/voice/session`: fall through to `/api/tts/speak`.
                            }
                            Err(err) => {
                                clear_active(&speech, token);
                                call.reject(err);
                                return;
                            }
                        }
                    }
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

                    let (status, content_type, resp_headers, audio_bytes) = match res {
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

                    let pitch = header_f64(&resp_headers, "x-speech-pitch", 0.5, 2.0)
                        .unwrap_or(config.speech_pitch);
                    let volume = header_f64(&resp_headers, "x-speech-volume", 0.0, 1.0)
                        .unwrap_or(config.speech_volume);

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
                    let spawned = tokio::task::spawn_blocking(move || {
                        spawn_afplay_process(&path_for_play, pitch, volume)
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
            if let Some(owner) = owner {
                mgr.preparing.remove(owner);
                mgr.prepared.remove(owner);
            } else {
                mgr.preparing.clear();
                mgr.prepared.clear();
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
                        .map(|(id, name, lang)| {
                            json!({
                                "id": id,
                                "name": name,
                                "lang": lang,
                            })
                        })
                        .collect();
                    call.resolve(Value::Array(voices));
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
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let asr = asr::register(host, rt, bridge, Arc::clone(&speech));
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    asr::register(host, rt, bridge, Arc::clone(&speech));

    VoiceInvalidator {
        host: host.clone(),
        speech,
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        asr,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn speech_segments_keep_their_prepared_host_across_windows() {
        let dir = std::env::temp_dir().join(format!("yuri-voice-{}", random_uuid()));
        let mut store = crate::store::ConnectionStore::load_from_path(dir.join("hosts.json"));
        let first = store.save("https://one.example".into(), "fixture".into(), "First".into(), None).unwrap();
        let second = store.save("https://two.example".into(), "fixture".into(), "Second".into(), None).unwrap();
        let (_, a) = store.activate(&first.id).unwrap();
        let b = store.runtime_scope_for(&second.id).unwrap();
        let mut mgr = SpeechManager::new();
        for (owner, scope, provider) in [("a", &a, "volcengine"), ("b", &b, "local")] {
            let cfg = SpeechConfig::from_settings(&json!({"voiceProvider": provider}));
            mgr.prepared.insert(owner.into(), (scope.clone(), cfg));
        }
        assert!(mgr.segment_settings("a", Some(&b)).is_err());
        let (scope, config) = mgr.segment_settings("a", None).unwrap();
        assert_eq!(config.provider, "volcengine");
        assert_eq!(store.verify_scope(Some(scope), true).unwrap().id, first.id);
        store.remove(&first.id).unwrap();
        assert!(store.verify_scope(Some(scope), true).is_err());
        let (scope, config) = mgr.segment_settings("b", Some(&b)).unwrap();
        assert_eq!(config.provider, "local");
        assert_eq!(store.verify_scope(Some(scope), true).unwrap().id, second.id);
        mgr.invalidate();
        assert!(mgr.segment_settings("b", Some(&b)).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn speech_config_parses_host_voice_settings() {
        let val = json!({
            "showMessageTTSButtons": true,
            "voiceProvider": "volcengine",
            "ttsInputMode": "final",
            "speechRate": 1.25,
            "speechPitch": 1.1,
            "speechVolume": 0.8,
            "sayVoice": "Samantha",
            "browserVoice": "Tingting",
            "voice": "zh_female_vv_uranus_bigtts"
        });
        let cfg = SpeechConfig::from_settings(&val);
        assert!(cfg.visible);
        assert_eq!(cfg.provider, "volcengine");
        assert_eq!(cfg.mode, "final");
        assert!((cfg.speech_rate - 1.25).abs() < f64::EPSILON);
        assert!((cfg.speech_pitch - 1.1).abs() < f64::EPSILON);
        assert!((cfg.speech_volume - 0.8).abs() < f64::EPSILON);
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

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[test]
    fn pcm16_nonzero_detects_cold_silence_vs_live_samples() {
        assert!(!asr::pcm16_has_nonzero_for_test(&[]));
        assert!(!asr::pcm16_has_nonzero_for_test(&vec![0u8; 640]));
        let mut one_sample = vec![0u8; 640];
        one_sample[638] = 1;
        assert!(asr::pcm16_has_nonzero_for_test(&one_sample));
        let mut neg_sample = vec![0u8; 640];
        neg_sample[0..2].copy_from_slice(&(-4i16).to_le_bytes());
        assert!(asr::pcm16_has_nonzero_for_test(&neg_sample));
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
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

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[test]
    fn ima_adpcm_compresses_pcm16_to_quarter_size() {
        let mut pcm = Vec::with_capacity(6400);
        for i in 0..3200 {
            let s = ((i as f64 * 0.12).sin() * 14000.0) as i16;
            pcm.extend_from_slice(&s.to_le_bytes());
        }
        let (adpcm, flags) = asr::encode_ima_adpcm_for_test(&pcm);
        assert_eq!(flags, 1, "even sample count has 1 trailing pad nibble");
        assert_eq!(adpcm.len(), 4 + 1600);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_audiotoolbox_opus_encodes_20ms_frames() {
        let mut pcm = Vec::with_capacity(3200);
        for i in 0..1600 {
            let s = ((i as f64 * 0.12).sin() * 14000.0) as i16;
            pcm.extend_from_slice(&s.to_le_bytes());
        }
        let frame = asr::encode_mac_opus_chunk_for_test(&pcm)
            .expect("AudioToolbox Opus encoder should produce a binary YD frame");
        assert_eq!(&frame[0..2], b"YD");
        assert_eq!(frame[2], 2); // DICTATION_CODEC_OPUS
        assert_eq!(frame[3], 0);
        assert_eq!(&frame[4..8], &0u32.to_be_bytes());
        assert!(frame.len() > 16 && frame.len() < 400, "unexpected Opus 100ms frame len: {}", frame.len());
    }
}
