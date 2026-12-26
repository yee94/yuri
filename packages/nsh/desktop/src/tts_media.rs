use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use nsh_engine::HostChannel;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::relay::RelayTunnel;
use crate::volcengine_voice::VoiceConnection;
use crate::volcengine_voice::{
    VOLCENGINE_TTS_SAMPLE_RATE, VolcengineTtsEvent, VolcengineTtsTicket, now_unix_ms,
    request_tts_ticket, stream_volcengine_tts,
};

pub(crate) const PCM_SAMPLE_RATE: u32 = VOLCENGINE_TTS_SAMPLE_RATE;
pub(crate) const PCM_BYTES_PER_SAMPLE: usize = 2;
pub(crate) const PCM_BYTES_PER_SEC: usize = (PCM_SAMPLE_RATE as usize) * PCM_BYTES_PER_SAMPLE;
pub(crate) const MAX_PCM_BUFFER_BYTES: usize = 64 * 1024 * 1024; // 64 MiB (~22.3 min)
pub(crate) const TICKET_RENEW_LEAD_MS: f64 = 45_000.0;
pub(crate) const MAX_NODE_RETRIES: usize = 5;
pub(crate) const MAX_TOTAL_NODE_ATTEMPTS: usize = 12;
pub(crate) const NODE_RETRY_BACKOFF_MS: [u64; 5] = [500, 1500, 3000, 5000, 8000];
const STARTUP_PREBUFFER_BYTES: usize = 12_000; // 250ms @ 24kHz mono PCM16LE
const PREFETCH_LOW_WATERMARK_BYTES: usize = 15 * PCM_BYTES_PER_SEC; // 15s unread audio

pub(crate) type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MediaStatus {
    Loading,
    Playing,
    Paused,
    Buffering,
    Idle,
    Error,
}

impl MediaStatus {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Loading => "loading",
            Self::Playing => "playing",
            Self::Paused => "paused",
            Self::Buffering => "buffering",
            Self::Idle => "idle",
            Self::Error => "error",
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct MediaStateSnapshot {
    pub(crate) owner: String,
    pub(crate) revision: i64,
    pub(crate) status: MediaStatus,
    pub(crate) position: f64,
    pub(crate) buffered: f64,
    pub(crate) duration: Option<f64>,
    pub(crate) rate: f64,
    pub(crate) node_index: usize,
    pub(crate) node_count: usize,
    pub(crate) failed_nodes: usize,
    pub(crate) retrying: bool,
}

impl MediaStateSnapshot {
    pub(crate) fn to_json(&self) -> Value {
        json!({
            "owner": self.owner,
            "revision": self.revision,
            "status": self.status.as_str(),
            "position": round_millis(self.position),
            "buffered": round_millis(self.buffered),
            "duration": self.duration.map(round_millis),
            "rate": self.rate,
            "nodeIndex": self.node_index,
            "nodeCount": self.node_count,
            "failedNodes": self.failed_nodes,
            "retrying": self.retrying,
        })
    }
}

fn round_millis(secs: f64) -> f64 {
    if !secs.is_finite() || secs <= 0.0 {
        return 0.0;
    }
    (secs * 1000.0).round() / 1000.0
}

pub(crate) fn even_align_bytes(bytes: usize) -> usize {
    bytes & !1
}

pub(crate) fn bytes_to_secs(bytes: usize) -> f64 {
    (bytes as f64) / (PCM_BYTES_PER_SEC as f64)
}

pub(crate) fn secs_to_aligned_bytes(secs: f64) -> usize {
    if !secs.is_finite() || secs <= 0.0 {
        return 0;
    }
    let raw = (secs * (PCM_BYTES_PER_SEC as f64)).round();
    if !raw.is_finite() || raw <= 0.0 {
        return 0;
    }
    even_align_bytes(raw as usize)
}

pub(crate) fn is_permanent_tts_error(err: &str) -> bool {
    matches!(
        err,
        "cancelled"
            | "speech_not_configured"
            | "host_scope_stale"
            | "speech_unavailable"
            | "invalid_speech_ticket"
            | "invalid_speech_ticket_url"
            | "host_direct_tts_unsupported"
            | "speech_session_http_400"
            | "speech_session_http_401"
            | "speech_session_http_403"
    )
}

// ---- Subtitle & Mid-Node Resume Helpers ----

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SubtitleWord {
    pub(crate) word: String,
    pub(crate) start_time: f64,
    pub(crate) end_time: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct StreamSubtitle {
    pub(crate) text: String,
    pub(crate) words: Vec<SubtitleWord>,
}

impl StreamSubtitle {
    pub(crate) fn from_value(value: &Value) -> Option<Self> {
        let text = value.get("text")?.as_str()?.to_owned();
        let words = value
            .get("words")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|w| {
                        let word = w.get("word")?.as_str()?.to_owned();
                        let start_time = w.get("startTime")?.as_f64()?;
                        let end_time = w.get("endTime")?.as_f64()?;
                        Some(SubtitleWord {
                            word,
                            start_time,
                            end_time,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Some(Self { text, words })
    }

    pub(crate) fn shifted_json(&self, offset_seconds: f64) -> Value {
        let words: Vec<Value> = self
            .words
            .iter()
            .map(|w| {
                json!({
                    "word": w.word,
                    "startTime": round_millis(w.start_time + offset_seconds),
                    "endTime": round_millis(w.end_time + offset_seconds),
                })
            })
            .collect();
        json!({
            "text": self.text,
            "words": words,
        })
    }
}

fn is_skippable_punct_or_ws(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            ',' | '.'
                | '!'
                | '?'
                | ';'
                | ':'
                | '"'
                | '\''
                | '`'
                | '('
                | ')'
                | '['
                | ']'
                | '{'
                | '}'
                | '-'
                | '_'
                | '/'
                | '\\'
                | '，'
                | '。'
                | '！'
                | '？'
                | '；'
                | '：'
                | '、'
                | '“'
                | '”'
                | '‘'
                | '’'
                | '（'
                | '）'
                | '【'
                | '】'
                | '《'
                | '》'
                | '—'
                | '…'
        )
}

/// Advances the UTF-8 byte offset inside a node's source text based on received subtitle text.
/// Used to resume only the remaining unspoken substring if a WebSocket disconnects mid-node.
pub(crate) fn advance_node_text_offset(
    full_text: &str,
    current_byte_offset: usize,
    subtitle_text: &str,
) -> usize {
    let clamped = current_byte_offset.min(full_text.len());
    let start = if full_text.is_char_boundary(clamped) {
        clamped
    } else {
        let mut idx = clamped;
        while idx > 0 && !full_text.is_char_boundary(idx) {
            idx -= 1;
        }
        idx
    };
    let sub = subtitle_text.trim();
    if sub.is_empty() || start >= full_text.len() {
        return start;
    }

    let rem = &full_text[start..];
    if let Some(found) = rem.find(sub) {
        return start + found + sub.len();
    }

    // Fallback: match normalized non-whitespace/non-punctuation characters sequentially.
    let sub_chars: Vec<char> = sub
        .chars()
        .filter(|c| !is_skippable_punct_or_ws(*c))
        .flat_map(char::to_lowercase)
        .collect();
    if sub_chars.is_empty() {
        return start;
    }

    let mut matched = 0usize;
    let mut end_rel = 0usize;
    for (byte_idx, ch) in rem.char_indices() {
        if is_skippable_punct_or_ws(ch) {
            continue;
        }
        let lower: Vec<char> = ch.to_lowercase().collect();
        if matched + lower.len() <= sub_chars.len()
            && lower
                .iter()
                .enumerate()
                .all(|(i, c)| sub_chars[matched + i] == *c)
        {
            matched += lower.len();
            end_rel = byte_idx + ch.len_utf8();
            if matched == sub_chars.len() {
                return start + end_rel;
            }
        } else if matched > 0 {
            break;
        }
    }

    if matched > 0 {
        start + end_rel
    } else {
        start
    }
}

// ---- TtsStreamProvider Trait & Volcengine Implementation ----

pub(crate) enum TtsStreamChunk {
    Audio(Vec<u8>),
    Subtitle(StreamSubtitle),
}

pub(crate) trait TtsTicket: Clone + Send + Sync + 'static {
    fn expires_at_ms(&self) -> f64;
    fn volume(&self) -> f64;
    fn pitch(&self) -> f64;
}

impl TtsTicket for VolcengineTtsTicket {
    fn expires_at_ms(&self) -> f64 {
        self.speech.expires_at_ms
    }

    fn volume(&self) -> f64 {
        self.volume
    }

    fn pitch(&self) -> f64 {
        self.pitch
    }
}

pub(crate) trait TtsStreamProvider: Send + Sync + 'static {
    type Ticket: TtsTicket;

    fn now_ms(&self) -> f64 {
        now_unix_ms()
    }

    fn request_ticket(&self) -> BoxFuture<'_, Result<Option<Self::Ticket>, String>>;

    fn stream_node<'a>(
        &'a self,
        ticket: &'a Self::Ticket,
        text: &'a str,
        cancelled: Arc<AtomicBool>,
        on_chunk: Box<dyn FnMut(TtsStreamChunk) -> Result<(), String> + Send + 'a>,
    ) -> BoxFuture<'a, Result<(), String>>;
}

pub(crate) struct VolcengineTtsProvider {
    connection: VoiceConnection,
    tunnel: Option<RelayTunnel>,
}

impl VolcengineTtsProvider {
    pub(crate) fn new(connection: VoiceConnection, tunnel: Option<RelayTunnel>) -> Self {
        Self { connection, tunnel }
    }
}

impl TtsStreamProvider for VolcengineTtsProvider {
    type Ticket = VolcengineTtsTicket;

    fn request_ticket(&self) -> BoxFuture<'_, Result<Option<Self::Ticket>, String>> {
        Box::pin(async move { request_tts_ticket(&self.connection, self.tunnel.clone()).await })
    }

    fn stream_node<'a>(
        &'a self,
        ticket: &'a Self::Ticket,
        text: &'a str,
        cancelled: Arc<AtomicBool>,
        mut on_chunk: Box<dyn FnMut(TtsStreamChunk) -> Result<(), String> + Send + 'a>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            match stream_volcengine_tts(ticket, text, &cancelled, |ev| match ev {
                VolcengineTtsEvent::Audio(pcm) => on_chunk(TtsStreamChunk::Audio(pcm)),
                VolcengineTtsEvent::Subtitle(val) => {
                    if let Some(sub) = StreamSubtitle::from_value(&val) {
                        on_chunk(TtsStreamChunk::Subtitle(sub))?;
                    }
                    Ok(())
                }
            })
            .await
            {
                Ok(()) => Ok(()),
                Err(err) if err == "volcengine_tts_empty" => Ok(()),
                Err(err) => Err(err),
            }
        })
    }
}

// ---- Random-Access 24 kHz Mono PCM16LE Media Buffer ----

struct PcmBufferInner {
    owner: String,
    revision: i64,
    data: Vec<u8>,
    max_bytes: usize,
    played_bytes: usize,
    seek_epoch: u64,
    node_count: usize,
    /// Start byte offset for each node that has begun writing into `data`.
    node_starts: Vec<Option<usize>>,
    failed_nodes: usize,
    retrying: bool,
    started: bool,
    paused: bool,
    buffering: bool,
    stream_finished: bool,
    playback_finished: bool,
    cancelled: bool,
    stream_error: Option<String>,
    rate: f64,
}

#[derive(Clone)]
pub(crate) struct SharedPcmBuffer {
    inner: Arc<(Mutex<PcmBufferInner>, Condvar)>,
}

impl SharedPcmBuffer {
    pub(crate) fn new(
        owner: String,
        revision: i64,
        node_count: usize,
        initial_rate: f64,
        max_bytes: usize,
    ) -> Self {
        let clamped_rate = if initial_rate.is_finite() {
            initial_rate.clamp(0.5, 2.0)
        } else {
            1.0
        };
        Self {
            inner: Arc::new((
                Mutex::new(PcmBufferInner {
                    owner,
                    revision,
                    data: Vec::new(),
                    max_bytes: even_align_bytes(max_bytes.max(2)),
                    played_bytes: 0,
                    seek_epoch: 0,
                    node_count,
                    node_starts: vec![None; node_count],
                    failed_nodes: 0,
                    retrying: false,
                    started: false,
                    paused: false,
                    buffering: false,
                    stream_finished: false,
                    playback_finished: false,
                    cancelled: false,
                    stream_error: None,
                    rate: clamped_rate,
                }),
                Condvar::new(),
            )),
        }
    }

    pub(crate) fn mark_node_start(&self, node_index: usize) -> f64 {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        let start_byte = g.data.len();
        if node_index < g.node_starts.len() && g.node_starts[node_index].is_none() {
            g.node_starts[node_index] = Some(start_byte);
        }
        bytes_to_secs(start_byte)
    }

    pub(crate) fn append_pcm(&self, pcm: &[u8]) -> usize {
        if pcm.is_empty() {
            return 0;
        }
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        let remaining = g.max_bytes.saturating_sub(g.data.len());
        let take = even_align_bytes(pcm.len().min(remaining));
        if take == 0 {
            return 0;
        }
        g.data.extend_from_slice(&pcm[..take]);
        self.inner.1.notify_all();
        take
    }

    pub(crate) fn total_bytes(&self) -> usize {
        let g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.data.len()
    }

    pub(crate) fn read_chunk(&self, offset: usize, max_len: usize) -> (Vec<u8>, bool, bool, u64) {
        let g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        let aligned_off = even_align_bytes(offset);
        if aligned_off >= g.data.len() {
            return (Vec::new(), g.stream_finished, g.cancelled, g.seek_epoch);
        }
        let available = even_align_bytes(g.data.len() - aligned_off);
        let take = even_align_bytes(available.min(max_len));
        (
            g.data[aligned_off..aligned_off + take].to_vec(),
            g.stream_finished,
            g.cancelled,
            g.seek_epoch,
        )
    }

    pub(crate) fn wait_for_update(&self, timeout: Duration) {
        let g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        let _ = self
            .inner
            .1
            .wait_timeout(g, timeout)
            .unwrap_or_else(|e| e.into_inner());
    }

    pub(crate) fn notify_all(&self) {
        self.inner.1.notify_all();
    }

    pub(crate) fn set_started(&self, started: bool) {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.started = started;
        self.inner.1.notify_all();
    }

    pub(crate) fn set_paused(&self, paused: bool) {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.paused = paused;
        if paused {
            g.buffering = false;
        }
        self.inner.1.notify_all();
    }

    pub(crate) fn is_paused(&self) -> bool {
        let g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.paused
    }

    pub(crate) fn set_buffering(&self, buffering: bool) -> bool {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        if g.buffering == buffering {
            return false;
        }
        g.buffering = buffering;
        true
    }

    pub(crate) fn set_played_bytes(&self, bytes: usize) {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        let clamped = even_align_bytes(bytes.min(g.data.len()));
        g.played_bytes = clamped;
        self.inner.1.notify_all();
    }

    pub(crate) fn played_bytes(&self) -> usize {
        let g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.played_bytes
    }

    pub(crate) fn seek_to_secs(&self, target_secs: f64) -> (usize, f64, u64) {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        let max_bytes = even_align_bytes(g.data.len());
        let max_secs = bytes_to_secs(max_bytes);
        let clamped_secs = if target_secs.is_finite() {
            target_secs.clamp(0.0, max_secs)
        } else {
            0.0
        };
        let target_bytes = secs_to_aligned_bytes(clamped_secs).min(max_bytes);
        g.played_bytes = target_bytes;
        g.seek_epoch = g.seek_epoch.wrapping_add(1);
        g.buffering = !g.paused && !g.stream_finished && target_bytes >= max_bytes && g.started;
        let epoch = g.seek_epoch;
        self.inner.1.notify_all();
        (target_bytes, bytes_to_secs(target_bytes), epoch)
    }

    pub(crate) fn seek_by_delta(&self, delta_secs: f64) -> (usize, f64, u64) {
        let current_secs = bytes_to_secs(self.played_bytes());
        let delta = if delta_secs.is_finite() {
            delta_secs
        } else {
            0.0
        };
        self.seek_to_secs(current_secs + delta)
    }

    pub(crate) fn set_rate(&self, rate: f64) -> f64 {
        let clamped = if rate.is_finite() {
            rate.clamp(0.5, 2.0)
        } else {
            1.0
        };
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.rate = clamped;
        self.inner.1.notify_all();
        clamped
    }

    pub(crate) fn rate(&self) -> f64 {
        let g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.rate
    }

    pub(crate) fn set_retrying(&self, retrying: bool) {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.retrying = retrying;
        self.inner.1.notify_all();
    }

    pub(crate) fn increment_failed_nodes(&self) -> usize {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.failed_nodes += 1;
        g.retrying = false;
        self.inner.1.notify_all();
        g.failed_nodes
    }

    pub(crate) fn mark_stream_finished(&self) {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.stream_finished = true;
        g.retrying = false;
        self.inner.1.notify_all();
    }

    pub(crate) fn mark_stream_error(&self, err: String) {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.stream_error = Some(err);
        g.stream_finished = true;
        g.retrying = false;
        self.inner.1.notify_all();
    }

    pub(crate) fn mark_playback_finished(&self) {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.playback_finished = true;
        g.buffering = false;
        self.inner.1.notify_all();
    }

    pub(crate) fn mark_cancelled(&self) {
        let mut g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.cancelled = true;
        g.retrying = false;
        g.buffering = false;
        self.inner.1.notify_all();
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        let g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.cancelled
    }

    pub(crate) fn is_stream_finished(&self) -> bool {
        let g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.stream_finished
    }

    pub(crate) fn seek_epoch(&self) -> u64 {
        let g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        g.seek_epoch
    }

    /// Returns whether the background scheduler should proceed to fetch `next_node_index`.
    /// Enforces N+1 prefetch ahead of the active playback node, while also keeping at least
    /// `PREFETCH_LOW_WATERMARK_BYTES` buffered so very short nodes never starve playback.
    pub(crate) fn should_prefetch_node(&self, next_node_index: usize) -> bool {
        let g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        if g.cancelled {
            return false;
        }
        if g.data.len() >= g.max_bytes {
            return false;
        }
        let current_node = current_node_for_bytes(&g.node_starts, g.node_count, g.played_bytes);
        if next_node_index <= current_node.saturating_add(1) {
            return true;
        }
        let unread = g.data.len().saturating_sub(g.played_bytes);
        unread < PREFETCH_LOW_WATERMARK_BYTES
    }

    pub(crate) fn snapshot(&self, status_override: Option<MediaStatus>) -> MediaStateSnapshot {
        let g = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        let buffered_bytes = even_align_bytes(g.data.len());
        let pos_bytes = g.played_bytes.min(buffered_bytes);
        let status = status_override.unwrap_or_else(|| {
            if g.stream_error.is_some() {
                MediaStatus::Error
            } else if g.cancelled || g.playback_finished {
                MediaStatus::Idle
            } else if !g.started {
                MediaStatus::Loading
            } else if g.paused {
                MediaStatus::Paused
            } else if g.buffering {
                MediaStatus::Buffering
            } else {
                MediaStatus::Playing
            }
        });
        let duration = if g.stream_finished && g.stream_error.is_none() {
            Some(bytes_to_secs(buffered_bytes))
        } else {
            None
        };
        let node_index = current_node_for_bytes(&g.node_starts, g.node_count, pos_bytes);
        MediaStateSnapshot {
            owner: g.owner.clone(),
            revision: g.revision,
            status,
            position: bytes_to_secs(pos_bytes),
            buffered: bytes_to_secs(buffered_bytes),
            duration,
            rate: g.rate,
            node_index,
            node_count: g.node_count,
            failed_nodes: g.failed_nodes,
            retrying: g.retrying,
        }
    }
}

fn current_node_for_bytes(
    node_starts: &[Option<usize>],
    node_count: usize,
    pos_bytes: usize,
) -> usize {
    if node_count == 0 {
        return 0;
    }
    let mut active = 0usize;
    for (idx, start) in node_starts.iter().enumerate() {
        if let Some(s) = *start
            && s <= pos_bytes
        {
            active = idx;
        }
    }
    active.min(node_count.saturating_sub(1))
}

// ---- Background Node Scheduler (N+1 Prefetch + Auto Ticket Renewal + 3-Layer Compensation) ----

#[derive(Clone, Debug)]
pub(crate) struct SchedulerConfig {
    pub(crate) retry_backoffs_ms: [u64; MAX_NODE_RETRIES],
    pub(crate) ticket_renew_lead_ms: f64,
    /// If true, scheduler fetches all nodes sequentially with N+1 concurrency without waiting
    /// for playback cursor (useful in unit tests without an audio device).
    pub(crate) ignore_prefetch_window: bool,
}

impl Default for SchedulerConfig {
    fn default() -> Self {
        Self {
            retry_backoffs_ms: NODE_RETRY_BACKOFF_MS,
            ticket_renew_lead_ms: TICKET_RENEW_LEAD_MS,
            ignore_prefetch_window: false,
        }
    }
}

pub(crate) enum SchedulerEvent {
    StateChanged,
    Subtitle {
        node_index: usize,
        offset_seconds: f64,
        subtitle: StreamSubtitle,
    },
    TicketReady {
        volume: f64,
        pitch: f64,
    },
}

enum PrefetchItem {
    Audio(Vec<u8>),
    /// Subtitle along with its local PCM byte offset relative to the start of this node.
    Subtitle {
        local_byte_offset: usize,
        subtitle: StreamSubtitle,
    },
    Retrying(bool),
    NodeFailed(String),
    FatalError(String),
    Done,
}

async fn ensure_valid_ticket<P: TtsStreamProvider>(
    provider: &P,
    cache: &Arc<tokio::sync::Mutex<Option<P::Ticket>>>,
    force_refresh: bool,
    renew_lead_ms: f64,
) -> Result<P::Ticket, String> {
    let mut guard = cache.lock().await;
    if !force_refresh
        && let Some(ref existing) = *guard
    {
        let now = provider.now_ms();
        if existing.expires_at_ms() - now >= renew_lead_ms {
            return Ok(existing.clone());
        }
    }
    match provider.request_ticket().await? {
        Some(ticket) => {
            *guard = Some(ticket.clone());
            Ok(ticket)
        }
        None => Err("host_direct_tts_unsupported".to_owned()),
    }
}

async fn sleep_cancellable(ms: u64, cancelled: &Arc<AtomicBool>) -> bool {
    if ms == 0 {
        return !cancelled.load(Ordering::SeqCst);
    }
    let deadline = Instant::now() + Duration::from_millis(ms);
    while Instant::now() < deadline {
        if cancelled.load(Ordering::SeqCst) {
            return false;
        }
        let rem = deadline.saturating_duration_since(Instant::now());
        tokio::time::sleep(rem.min(Duration::from_millis(25))).await;
    }
    !cancelled.load(Ordering::SeqCst)
}

fn has_speakable_chars(text: &str) -> bool {
    text.chars().any(char::is_alphanumeric)
}

/// Streams a single node into `tx` with mid-node resume, exponential backoff, and ticket renewal.
async fn fetch_single_node_with_retry<P: TtsStreamProvider>(
    provider: Arc<P>,
    ticket_cache: Arc<tokio::sync::Mutex<Option<P::Ticket>>>,
    node_text: String,
    cancelled: Arc<AtomicBool>,
    cfg: SchedulerConfig,
    tx: mpsc::UnboundedSender<PrefetchItem>,
) {
    let mut spoken_byte_offset: usize = 0;
    let mut local_pcm_bytes: usize = 0;
    let mut carry: Option<u8> = None;
    let mut attempt: usize = 0;
    let mut total_attempts: usize = 0;

    loop {
        if cancelled.load(Ordering::SeqCst) {
            return;
        }

        let remaining_text = node_text[spoken_byte_offset..].trim_start();
        if remaining_text.is_empty() || !has_speakable_chars(remaining_text) {
            let _ = tx.send(PrefetchItem::Retrying(false));
            let _ = tx.send(PrefetchItem::Done);
            return;
        }

        total_attempts += 1;
        let force_refresh = attempt > 0 || total_attempts > 1;
        let ticket = match ensure_valid_ticket(
            provider.as_ref(),
            &ticket_cache,
            force_refresh,
            cfg.ticket_renew_lead_ms,
        )
        .await
        {
            Ok(t) => t,
            Err(err) => {
                if cancelled.load(Ordering::SeqCst) || err == "cancelled" {
                    return;
                }
                if is_permanent_tts_error(&err) {
                    let _ = tx.send(PrefetchItem::FatalError(err));
                    return;
                }
                if attempt < MAX_NODE_RETRIES && total_attempts < MAX_TOTAL_NODE_ATTEMPTS {
                    let backoff = cfg.retry_backoffs_ms[attempt];
                    attempt += 1;
                    let _ = tx.send(PrefetchItem::Retrying(true));
                    if !sleep_cancellable(backoff, &cancelled).await {
                        return;
                    }
                    continue;
                }
                let _ = tx.send(PrefetchItem::NodeFailed(err));
                return;
            }
        };

        let segment_local_start_bytes = local_pcm_bytes;
        let mut segment_carry = carry.take();
        let mut segment_audio_bytes = 0usize;
        let mut segment_spoken_offset = spoken_byte_offset;
        let node_text_ref = &node_text;
        let tx_ref = &tx;

        let stream_res = provider
            .stream_node(
                &ticket,
                remaining_text,
                Arc::clone(&cancelled),
                Box::new(|chunk| match chunk {
                    TtsStreamChunk::Audio(raw) => {
                        if raw.is_empty() {
                            return Ok(());
                        }
                        let mut combined =
                            Vec::with_capacity(raw.len() + usize::from(segment_carry.is_some()));
                        if let Some(b) = segment_carry.take() {
                            combined.push(b);
                        }
                        combined.extend_from_slice(&raw);
                        if !combined.len().is_multiple_of(2) {
                            segment_carry = combined.pop();
                        }
                        if !combined.is_empty() {
                            segment_audio_bytes += combined.len();
                            let _ = tx_ref.send(PrefetchItem::Audio(combined));
                        }
                        Ok(())
                    }
                    TtsStreamChunk::Subtitle(sub) => {
                        segment_spoken_offset =
                            advance_node_text_offset(node_text_ref, segment_spoken_offset, &sub.text);
                        let _ = tx_ref.send(PrefetchItem::Subtitle {
                            local_byte_offset: segment_local_start_bytes,
                            subtitle: sub,
                        });
                        Ok(())
                    }
                }),
            )
            .await;

        let made_progress = segment_spoken_offset > spoken_byte_offset;
        local_pcm_bytes += segment_audio_bytes;
        spoken_byte_offset = segment_spoken_offset;
        // Drop any odd trailing byte across disconnects so resumed audio stays sample-aligned.
        carry = None;

        match stream_res {
            Ok(()) => {
                let _ = tx.send(PrefetchItem::Retrying(false));
                let _ = tx.send(PrefetchItem::Done);
                return;
            }
            Err(err) => {
                if cancelled.load(Ordering::SeqCst) || err == "cancelled" {
                    return;
                }
                if is_permanent_tts_error(&err) {
                    let _ = tx.send(PrefetchItem::FatalError(err));
                    return;
                }
                // If subtitles already covered the whole node and we received valid audio, treat as done.
                if local_pcm_bytes > 0 && node_text[spoken_byte_offset..].trim().is_empty() {
                    let _ = tx.send(PrefetchItem::Retrying(false));
                    let _ = tx.send(PrefetchItem::Done);
                    return;
                }
                if made_progress {
                    attempt = 0;
                }
                if attempt < MAX_NODE_RETRIES && total_attempts < MAX_TOTAL_NODE_ATTEMPTS {
                    let backoff = if made_progress {
                        cfg.retry_backoffs_ms[0]
                    } else {
                        let b = cfg.retry_backoffs_ms[attempt];
                        attempt += 1;
                        b
                    };
                    let _ = tx.send(PrefetchItem::Retrying(true));
                    if !sleep_cancellable(backoff, &cancelled).await {
                        return;
                    }
                    continue;
                }
                let _ = tx.send(PrefetchItem::NodeFailed(err));
                return;
            }
        }
    }
}

struct PrefetchTask {
    node_index: usize,
    rx: mpsc::UnboundedReceiver<PrefetchItem>,
    handle: tokio::task::JoinHandle<()>,
}

fn spawn_node_prefetch<P: TtsStreamProvider>(
    provider: Arc<P>,
    ticket_cache: Arc<tokio::sync::Mutex<Option<P::Ticket>>>,
    node_index: usize,
    node_text: String,
    cancelled: Arc<AtomicBool>,
    cfg: SchedulerConfig,
) -> PrefetchTask {
    let (tx, rx) = mpsc::unbounded_channel();
    let handle = tokio::spawn(async move {
        fetch_single_node_with_retry(provider, ticket_cache, node_text, cancelled, cfg, tx).await;
    });
    PrefetchTask {
        node_index,
        rx,
        handle,
    }
}

/// Runs the ordered node queue with N+1 prefetch, automatic ticket renewal, and 3-layer failure
/// compensation. Writes 24 kHz mono PCM16LE sequentially into `buffer`.
pub(crate) async fn run_node_scheduler<P: TtsStreamProvider>(
    provider: Arc<P>,
    nodes: Vec<String>,
    buffer: SharedPcmBuffer,
    cancelled: Arc<AtomicBool>,
    cfg: SchedulerConfig,
    event_tx: mpsc::UnboundedSender<SchedulerEvent>,
) -> Result<(), String> {
    if nodes.is_empty() {
        buffer.mark_stream_finished();
        let _ = event_tx.send(SchedulerEvent::StateChanged);
        return Ok(());
    }

    let ticket_cache = Arc::new(tokio::sync::Mutex::new(None::<P::Ticket>));

    // Fetch initial ticket upfront so missing API keys / unsupported older Hosts fail fast.
    let initial_ticket = match ensure_valid_ticket(
        provider.as_ref(),
        &ticket_cache,
        false,
        cfg.ticket_renew_lead_ms,
    )
    .await
    {
        Ok(t) => t,
        Err(err) => {
            if !cancelled.load(Ordering::SeqCst) && err != "cancelled" {
                buffer.mark_stream_error(err.clone());
                let _ = event_tx.send(SchedulerEvent::StateChanged);
            }
            return Err(err);
        }
    };

    let _ = event_tx.send(SchedulerEvent::TicketReady {
        volume: initial_ticket.volume(),
        pitch: initial_ticket.pitch(),
    });

    let mut last_node_err: Option<String> = None;
    let mut prefetched: Option<PrefetchTask> = None;

    for idx in 0..nodes.len() {
        if cancelled.load(Ordering::SeqCst) || buffer.is_cancelled() {
            if let Some(p) = prefetched.take() {
                p.handle.abort();
            }
            return Err("cancelled".to_owned());
        }

        // Wait until the N+1 prefetch window allows fetching this node.
        if !cfg.ignore_prefetch_window {
            while !buffer.should_prefetch_node(idx) {
                if cancelled.load(Ordering::SeqCst) || buffer.is_cancelled() {
                    if let Some(p) = prefetched.take() {
                        p.handle.abort();
                    }
                    return Err("cancelled".to_owned());
                }
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
        }

        let mut active_task = match prefetched.take() {
            Some(p) if p.node_index == idx => p,
            Some(other) => {
                other.handle.abort();
                spawn_node_prefetch(
                    Arc::clone(&provider),
                    Arc::clone(&ticket_cache),
                    idx,
                    nodes[idx].clone(),
                    Arc::clone(&cancelled),
                    cfg.clone(),
                )
            }
            None => spawn_node_prefetch(
                Arc::clone(&provider),
                Arc::clone(&ticket_cache),
                idx,
                nodes[idx].clone(),
                Arc::clone(&cancelled),
                cfg.clone(),
            ),
        };

        // Kick off N+1 prefetch concurrently if the next node is within the window.
        let next_idx = idx + 1;
        if next_idx < nodes.len()
            && (cfg.ignore_prefetch_window || buffer.should_prefetch_node(next_idx))
        {
            prefetched = Some(spawn_node_prefetch(
                Arc::clone(&provider),
                Arc::clone(&ticket_cache),
                next_idx,
                nodes[next_idx].clone(),
                Arc::clone(&cancelled),
                cfg.clone(),
            ));
        }

        let node_start_secs = buffer.mark_node_start(idx);

        while let Some(item) = active_task.rx.recv().await {
            if cancelled.load(Ordering::SeqCst) || buffer.is_cancelled() {
                active_task.handle.abort();
                if let Some(p) = prefetched.take() {
                    p.handle.abort();
                }
                return Err("cancelled".to_owned());
            }
            match item {
                PrefetchItem::Audio(pcm) => {
                    buffer.append_pcm(&pcm);
                    // Opportunistically start N+1 prefetch if we entered the window during streaming.
                    if prefetched.is_none()
                        && next_idx < nodes.len()
                        && (cfg.ignore_prefetch_window || buffer.should_prefetch_node(next_idx))
                    {
                        prefetched = Some(spawn_node_prefetch(
                            Arc::clone(&provider),
                            Arc::clone(&ticket_cache),
                            next_idx,
                            nodes[next_idx].clone(),
                            Arc::clone(&cancelled),
                            cfg.clone(),
                        ));
                    }
                }
                PrefetchItem::Subtitle {
                    local_byte_offset,
                    subtitle,
                } => {
                    let offset_seconds = node_start_secs + bytes_to_secs(local_byte_offset);
                    let _ = event_tx.send(SchedulerEvent::Subtitle {
                        node_index: idx,
                        offset_seconds,
                        subtitle,
                    });
                }
                PrefetchItem::Retrying(retrying) => {
                    buffer.set_retrying(retrying);
                    let _ = event_tx.send(SchedulerEvent::StateChanged);
                }
                PrefetchItem::NodeFailed(err) => {
                    last_node_err = Some(err);
                    buffer.increment_failed_nodes();
                    let _ = event_tx.send(SchedulerEvent::StateChanged);
                    break;
                }
                PrefetchItem::FatalError(err) => {
                    if let Some(p) = prefetched.take() {
                        p.handle.abort();
                    }
                    buffer.mark_stream_error(err.clone());
                    let _ = event_tx.send(SchedulerEvent::StateChanged);
                    return Err(err);
                }
                PrefetchItem::Done => {
                    buffer.set_retrying(false);
                    break;
                }
            }
        }
        let _ = active_task.handle.await;
    }

    if let Some(p) = prefetched.take() {
        p.handle.abort();
    }

    if cancelled.load(Ordering::SeqCst) || buffer.is_cancelled() {
        return Err("cancelled".to_owned());
    }

    if buffer.total_bytes() == 0 {
        let err = last_node_err.unwrap_or_else(|| "speech_unavailable".to_owned());
        buffer.mark_stream_error(err.clone());
        let _ = event_tx.send(SchedulerEvent::StateChanged);
        return Err(err);
    }

    buffer.mark_stream_finished();
    let _ = event_tx.send(SchedulerEvent::StateChanged);
    Ok(())
}

// ---- Pure-Rust Zero-Dependency WSOLA Pitch-Preserving Time-Stretcher ----

const WSOLA_WINDOW_LEN: usize = 512; // ~21.3ms @ 24kHz
const WSOLA_OVERLAP_LEN: usize = WSOLA_WINDOW_LEN / 2; // 256 samples (~10.7ms), 50% overlap
const WSOLA_SYNTHESIS_HOP: usize = WSOLA_OVERLAP_LEN;
const WSOLA_SEARCH_TOLERANCE: usize = 160; // +/- 6.7ms search radius for pitch alignment
const WSOLA_PASSTHROUGH_EPS: f64 = 0.005;

/// Pure-Rust WSOLA (Waveform Similarity Overlap-Add) time-stretcher for 24 kHz mono PCM16LE.
/// Preserves vocal pitch across `[0.5, 2.0]` playback rate with smooth dynamic rate transitions
/// and zero-copy passthrough when `rate ≈ 1.0`.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) struct WsolaTimeStretcher {
    rate: f64,
    hann: [f32; WSOLA_WINDOW_LEN],
    input_buf: Vec<i16>,
    /// Fractional analysis cursor inside `input_buf`.
    analysis_pos: f64,
    /// Trailing half-window from previous frame (weighted by second half of Hanning window).
    overlap_tail: [f32; WSOLA_OVERLAP_LEN],
    /// Unweighted natural continuation template from the previous selected frame.
    template: [f32; WSOLA_OVERLAP_LEN],
    has_overlap: bool,
    /// Total 1.0x input samples consumed (dropped from `input_buf` + current `analysis_pos`).
    consumed_input_samples: u64,
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
impl WsolaTimeStretcher {
    pub(crate) fn new(rate: f64) -> Self {
        let mut hann = [0.0f32; WSOLA_WINDOW_LEN];
        // Periodic Hanning window satisfies w[n] + w[n + N/2] == 1.0 exactly at 50% overlap.
        for (i, slot) in hann.iter_mut().enumerate() {
            let phase = (2.0 * std::f64::consts::PI * (i as f64)) / (WSOLA_WINDOW_LEN as f64);
            *slot = (0.5 * (1.0 - phase.cos())) as f32;
        }
        Self {
            rate: clamp_rate(rate),
            hann,
            input_buf: Vec::new(),
            analysis_pos: 0.0,
            overlap_tail: [0.0; WSOLA_OVERLAP_LEN],
            template: [0.0; WSOLA_OVERLAP_LEN],
            has_overlap: false,
            consumed_input_samples: 0,
        }
    }

    pub(crate) fn rate(&self) -> f64 {
        self.rate
    }

    pub(crate) fn set_rate(&mut self, rate: f64) {
        self.rate = clamp_rate(rate);
    }

    pub(crate) fn is_passthrough(&self) -> bool {
        (self.rate - 1.0).abs() < WSOLA_PASSTHROUGH_EPS
            && !self.has_overlap
            && self.input_buf.is_empty()
    }

    pub(crate) fn reset(&mut self) {
        self.input_buf.clear();
        self.analysis_pos = 0.0;
        self.overlap_tail.fill(0.0);
        self.template.fill(0.0);
        self.has_overlap = false;
        self.consumed_input_samples = 0;
    }

    pub(crate) fn consumed_input_samples(&self) -> u64 {
        self.consumed_input_samples + (self.analysis_pos.floor().max(0.0) as u64)
    }

    /// Zero-copy passthrough when `rate ≈ 1.0` and no active WSOLA overlap state remains.
    /// Otherwise processes `input` into `scratch` and returns a slice of `scratch`.
    pub(crate) fn process_slice_zero_copy<'a>(
        &'a mut self,
        input: &'a [i16],
        scratch: &'a mut Vec<i16>,
    ) -> &'a [i16] {
        if self.is_passthrough() {
            self.consumed_input_samples += input.len() as u64;
            return input;
        }
        scratch.clear();
        self.push_and_process(input, scratch);
        scratch.as_slice()
    }

    /// Feeds 1.0x `i16` samples and appends pitch-preserved time-stretched samples to `out`.
    pub(crate) fn push_and_process(&mut self, input: &[i16], out: &mut Vec<i16>) {
        if self.is_passthrough() {
            out.extend_from_slice(input);
            self.consumed_input_samples += input.len() as u64;
            return;
        }

        self.input_buf.extend_from_slice(input);
        self.drain_frames(out);

        // If rate returned to ~1.0 and we have an active overlap, smoothly close out any
        // remaining buffered audio once enough samples are consumed.
        if (self.rate - 1.0).abs() < WSOLA_PASSTHROUGH_EPS && !self.has_overlap {
            let start = self.analysis_pos.floor().max(0.0) as usize;
            if start < self.input_buf.len() {
                out.extend_from_slice(&self.input_buf[start..]);
            }
            self.consumed_input_samples += self.input_buf.len() as u64;
            self.input_buf.clear();
            self.analysis_pos = 0.0;
        }
    }

    /// Flushes remaining buffered audio at end-of-stream with smooth window fade-out.
    pub(crate) fn flush(&mut self, out: &mut Vec<i16>) {
        if self.input_buf.is_empty() && !self.has_overlap {
            return;
        }
        self.drain_frames(out);

        let pos = (self.analysis_pos.round().max(0.0) as usize).min(self.input_buf.len());
        let rem = &self.input_buf[pos..];

        if self.has_overlap {
            let blend_len = WSOLA_OVERLAP_LEN.min(rem.len());
            for (i, &tail) in self.overlap_tail.iter().enumerate() {
                let incoming = if i < blend_len {
                    (rem[i] as f32) * self.hann[i]
                } else {
                    0.0
                };
                out.push(clamp_i16(tail + incoming));
            }
            if rem.len() > WSOLA_OVERLAP_LEN {
                out.extend_from_slice(&rem[WSOLA_OVERLAP_LEN..]);
            }
            self.has_overlap = false;
            self.overlap_tail.fill(0.0);
        } else if !rem.is_empty() {
            out.extend_from_slice(rem);
        }

        self.consumed_input_samples += self.input_buf.len() as u64;
        self.input_buf.clear();
        self.analysis_pos = 0.0;
    }

    fn drain_frames(&mut self, out: &mut Vec<i16>) {
        let min_required = WSOLA_WINDOW_LEN + WSOLA_SEARCH_TOLERANCE;
        loop {
            let nominal = self.analysis_pos.round().max(0.0) as usize;
            if nominal + min_required > self.input_buf.len() {
                break;
            }

            let best_pos = if !self.has_overlap {
                nominal
            } else {
                self.find_best_match(nominal)
            };

            if !self.has_overlap {
                // First frame: output first half unattenuated (smooth startup) and save weighted second half.
                for i in 0..WSOLA_OVERLAP_LEN {
                    out.push(self.input_buf[best_pos + i]);
                }
                for i in 0..WSOLA_OVERLAP_LEN {
                    let s = self.input_buf[best_pos + WSOLA_OVERLAP_LEN + i] as f32;
                    self.overlap_tail[i] = s * self.hann[WSOLA_OVERLAP_LEN + i];
                }
                self.has_overlap = true;
            } else {
                // Overlap-add: previous weighted tail + current weighted head (sum of windows == 1.0).
                for i in 0..WSOLA_OVERLAP_LEN {
                    let head = (self.input_buf[best_pos + i] as f32) * self.hann[i];
                    out.push(clamp_i16(self.overlap_tail[i] + head));
                }
                for i in 0..WSOLA_OVERLAP_LEN {
                    let s = self.input_buf[best_pos + WSOLA_OVERLAP_LEN + i] as f32;
                    self.overlap_tail[i] = s * self.hann[WSOLA_OVERLAP_LEN + i];
                }
            }

            // Update natural continuation template from the actual matched frame.
            let tmpl_start = best_pos + WSOLA_SYNTHESIS_HOP;
            for (i, slot) in self.template.iter_mut().enumerate() {
                *slot = self.input_buf[tmpl_start + i] as f32;
            }

            let analysis_hop = (WSOLA_SYNTHESIS_HOP as f64) * self.rate;
            self.analysis_pos += analysis_hop;

            // If rate switched back to ~1.0x, finish the overlap cleanly on the next natural hop.
            if (self.rate - 1.0).abs() < WSOLA_PASSTHROUGH_EPS {
                let next_pos = self.analysis_pos.round().max(0.0) as usize;
                if next_pos + WSOLA_OVERLAP_LEN <= self.input_buf.len() {
                    for i in 0..WSOLA_OVERLAP_LEN {
                        let head = (self.input_buf[next_pos + i] as f32) * self.hann[i];
                        out.push(clamp_i16(self.overlap_tail[i] + head));
                    }
                    self.analysis_pos = (next_pos + WSOLA_OVERLAP_LEN) as f64;
                    self.has_overlap = false;
                    self.overlap_tail.fill(0.0);
                    break;
                }
            }

            // Compact consumed prefix to bound memory usage.
            let safe_drop = (self.analysis_pos.floor().max(0.0) as usize)
                .saturating_sub(WSOLA_SEARCH_TOLERANCE);
            if safe_drop >= WSOLA_WINDOW_LEN * 4 {
                self.input_buf.drain(..safe_drop);
                self.analysis_pos -= safe_drop as f64;
                self.consumed_input_samples += safe_drop as u64;
            }
        }
    }

    fn find_best_match(&self, nominal: usize) -> usize {
        let min_pos = nominal.saturating_sub(WSOLA_SEARCH_TOLERANCE);
        let max_pos = (nominal + WSOLA_SEARCH_TOLERANCE)
            .min(self.input_buf.len().saturating_sub(WSOLA_WINDOW_LEN));
        if min_pos >= max_pos {
            return nominal.min(self.input_buf.len().saturating_sub(WSOLA_WINDOW_LEN));
        }

        let mut tmpl_energy = 0.0f64;
        for &t in &self.template {
            let v = f64::from(t);
            tmpl_energy += v * v;
        }
        // In near-silence segments, keep nominal alignment to prevent jitter.
        if tmpl_energy < 1e-3 {
            return nominal.clamp(min_pos, max_pos);
        }

        let score = |pos: usize| -> f64 {
            let mut dot = 0.0f64;
            let mut cand_energy = 0.0f64;
            let slice = &self.input_buf[pos..pos + WSOLA_OVERLAP_LEN];
            for (&s, &t) in slice.iter().zip(self.template.iter()) {
                let a = f64::from(s);
                let b = f64::from(t);
                dot += a * b;
                cand_energy += a * a;
            }
            if cand_energy < 1e-3 {
                return -2.0;
            }
            dot / (cand_energy * tmpl_energy).sqrt()
        };

        // Coarse pass (step 2), then fine pass (+/- 2) around best coarse offset.
        let mut best_pos = nominal.clamp(min_pos, max_pos);
        let mut best_score = score(best_pos);

        let mut pos = min_pos;
        while pos <= max_pos {
            let s = score(pos);
            if s > best_score {
                best_score = s;
                best_pos = pos;
            }
            pos += 2;
        }

        let fine_start = best_pos.saturating_sub(2).max(min_pos);
        let fine_end = (best_pos + 2).min(max_pos);
        for p in fine_start..=fine_end {
            let s = score(p);
            if s > best_score {
                best_score = s;
                best_pos = p;
            }
        }

        best_pos
    }
}

fn clamp_rate(rate: f64) -> f64 {
    if rate.is_finite() {
        rate.clamp(0.5, 2.0)
    } else {
        1.0
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn clamp_i16(v: f32) -> i16 {
    v.round().clamp(f32::from(i16::MIN), f32::from(i16::MAX)) as i16
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn apply_pcm_volume_in_place(samples: &mut [i16], volume: f64) {
    let v = volume.clamp(0.0, 1.0);
    if (v - 1.0).abs() < 0.001 {
        return;
    }
    for s in samples.iter_mut() {
        let scaled = (f64::from(*s) * v).round();
        *s = scaled.clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16;
    }
}

// ---- Platform Audio Output Backends ----

#[cfg(target_os = "macos")]
mod mac_audio {
    use std::collections::VecDeque;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Condvar, Mutex};
    use std::thread::JoinHandle;
    use std::time::Duration;

    use super::{PCM_SAMPLE_RATE, SharedPcmBuffer, even_align_bytes};

    type OSStatus = i32;
    type AudioQueueRef = *mut c_void;

    const AUDIO_FORMAT_LINEAR_PCM: u32 = u32::from_be_bytes(*b"lpcm");
    const LINEAR_PCM_FLAG_SIGNED_INT: u32 = 1 << 2;
    const LINEAR_PCM_FLAG_PACKED: u32 = 1 << 3;
    const K_AUDIO_QUEUE_PROPERTY_ENABLE_TIME_PITCH: u32 = u32::from_be_bytes(*b"q_tp");
    const K_AUDIO_QUEUE_PROPERTY_TIME_PITCH_ALGORITHM: u32 = u32::from_be_bytes(*b"qtpa");
    const K_AUDIO_QUEUE_TIME_PITCH_ALGORITHM_SPECTRAL: u32 = u32::from_be_bytes(*b"spec");
    const K_AUDIO_QUEUE_TIME_PITCH_ALGORITHM_TIME_DOMAIN: u32 = u32::from_be_bytes(*b"tido");
    const K_AUDIO_QUEUE_PARAM_VOLUME: u32 = 1;
    const K_AUDIO_QUEUE_PARAM_PLAY_RATE: u32 = 2;
    const K_AUDIO_QUEUE_PARAM_PITCH: u32 = 3;
    const K_AUDIO_TIME_STAMP_SAMPLE_TIME_VALID: u32 = 1 << 0;
    const OUTPUT_BUFFER_BYTES: u32 = 8_192; // ~170ms at 24 kHz mono PCM16LE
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
        fn AudioQueueSetProperty(
            in_aq: AudioQueueRef,
            in_id: u32,
            in_data: *const c_void,
            in_data_size: u32,
        ) -> OSStatus;
        fn AudioQueueSetParameter(
            in_aq: AudioQueueRef,
            in_param_id: u32,
            in_value: f32,
        ) -> OSStatus;
        fn AudioQueueStart(in_aq: AudioQueueRef, in_start_time: *const c_void) -> OSStatus;
        fn AudioQueuePause(in_aq: AudioQueueRef) -> OSStatus;
        fn AudioQueueReset(in_aq: AudioQueueRef) -> OSStatus;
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

    struct MacAppNapActivity {
        token: objc2::rc::Retained<objc2::runtime::AnyObject>,
    }

    // SAFETY: NSProcessInfo activity tokens are thread-safe opaque objects per Apple docs.
    unsafe impl Send for MacAppNapActivity {}

    impl MacAppNapActivity {
        fn begin(reason: &str) -> Option<Self> {
            use objc2::msg_send;
            use objc2::rc::Retained;
            use objc2::runtime::{AnyClass, AnyObject};
            use objc2_foundation::NSString;

            let cls = AnyClass::get(c"NSProcessInfo")?;
            const NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP: u64 = 0x00FF_FFFF;
            let ns_reason = NSString::from_str(reason);
            // SAFETY: Standard Foundation NSProcessInfo activity assertion API.
            unsafe {
                let process_info: *mut AnyObject = msg_send![cls, processInfo];
                if process_info.is_null() {
                    return None;
                }
                let token: Option<Retained<AnyObject>> = msg_send![
                    process_info,
                    beginActivityWithOptions: NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP,
                    reason: &*ns_reason
                ];
                token.map(|token| Self { token })
            }
        }
    }

    impl Drop for MacAppNapActivity {
        fn drop(&mut self) {
            use objc2::msg_send;
            use objc2::runtime::{AnyClass, AnyObject};

            if let Some(cls) = AnyClass::get(c"NSProcessInfo") {
                // SAFETY: Releases matching NSProcessInfo activity assertion acquired in `begin`.
                unsafe {
                    let process_info: *mut AnyObject = msg_send![cls, processInfo];
                    if !process_info.is_null() {
                        let _: () = msg_send![process_info, endActivity: &*self.token];
                    }
                }
            }
        }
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

    struct InnerQueue {
        queue: AudioQueueRef,
        ctx_ptr: *mut OutputCallbackCtx,
        started: bool,
        paused: bool,
        flushed: bool,
        disposed: bool,
        queue_base_byte: usize,
        enqueued_byte: usize,
        last_known_pos_byte: usize,
        seek_epoch: u64,
        _app_nap: Option<MacAppNapActivity>,
    }

    // SAFETY: Access to `InnerQueue` is serialized by `Mutex<InnerQueue>`.
    unsafe impl Send for InnerQueue {}

    impl InnerQueue {
        fn stop_and_dispose(&mut self) {
            if self.disposed {
                return;
            }
            self.disposed = true;
            self.started = false;
            // SAFETY: `ctx_ptr` is valid until dropped below, after `AudioQueueDispose`.
            let ctx = unsafe { &*self.ctx_ptr };
            {
                let mut guard = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                guard.disposed = true;
                guard.free.clear();
                ctx.cvar.notify_all();
            }
            // SAFETY: `self.queue` is valid and disposed once; `inImmediate = 1` finishes callbacks synchronously.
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
            self._app_nap = None;
        }

        fn sample_current_byte(&mut self) -> usize {
            if self.disposed || self.queue.is_null() || !self.started || self.paused {
                return self.last_known_pos_byte;
            }
            let mut ts = AudioTimeStamp::default();
            // SAFETY: `self.queue` is valid; `ts` is initialized.
            let status = unsafe {
                AudioQueueGetCurrentTime(
                    self.queue,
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
                let max_delta = self.enqueued_byte.saturating_sub(self.queue_base_byte);
                let delta_bytes = even_align_bytes(((ts.m_sample_time.round() as usize) * 2).min(max_delta));
                self.last_known_pos_byte = self.queue_base_byte + delta_bytes;
            }
            self.last_known_pos_byte
        }
    }

    impl Drop for InnerQueue {
        fn drop(&mut self) {
            self.stop_and_dispose();
        }
    }

    pub(super) struct MacMediaAudioOutput {
        inner: Arc<Mutex<InnerQueue>>,
        buffer: SharedPcmBuffer,
        cancelled: Arc<AtomicBool>,
        feeder: Mutex<Option<JoinHandle<()>>>,
        finished_cvar: Arc<(Mutex<bool>, Condvar)>,
    }

    impl MacMediaAudioOutput {
        pub(super) fn start(
            buffer: SharedPcmBuffer,
            cancelled: Arc<AtomicBool>,
            rate: f64,
            pitch: f64,
            volume: f64,
            on_state_change: Arc<dyn Fn() + Send + Sync>,
        ) -> Result<Arc<Self>, String> {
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
                m_sample_rate: f64::from(PCM_SAMPLE_RATE),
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

            let initial_pos = buffer.played_bytes();
            let initial_epoch = buffer.seek_epoch();
            let initial_paused = buffer.is_paused();
            let mut inner_queue = InnerQueue {
                queue,
                ctx_ptr,
                started: false,
                paused: initial_paused,
                flushed: false,
                disposed: false,
                queue_base_byte: initial_pos,
                enqueued_byte: initial_pos,
                last_known_pos_byte: initial_pos,
                seek_epoch: initial_epoch,
                _app_nap: MacAppNapActivity::begin("Yuri TTS media playback"),
            };

            // Enable Apple TimePitch before starting AudioQueue for pitch-preserving rate control.
            let enable_tp: u32 = 1;
            let spectral_algo: u32 = K_AUDIO_QUEUE_TIME_PITCH_ALGORITHM_SPECTRAL;
            let time_domain_algo: u32 = K_AUDIO_QUEUE_TIME_PITCH_ALGORITHM_TIME_DOMAIN;
            let clamped_rate = rate.clamp(0.5, 2.0) as f32;
            let clamped_vol = volume.clamp(0.0, 1.0) as f32;
            // SAFETY: `inner_queue.queue` is a valid newly allocated output queue.
            unsafe {
                let _ = AudioQueueSetProperty(
                    inner_queue.queue,
                    K_AUDIO_QUEUE_PROPERTY_ENABLE_TIME_PITCH,
                    (&enable_tp as *const u32).cast::<c_void>(),
                    std::mem::size_of::<u32>() as u32,
                );
                let algo_status = AudioQueueSetProperty(
                    inner_queue.queue,
                    K_AUDIO_QUEUE_PROPERTY_TIME_PITCH_ALGORITHM,
                    (&spectral_algo as *const u32).cast::<c_void>(),
                    std::mem::size_of::<u32>() as u32,
                );
                if algo_status != 0 {
                    let _ = AudioQueueSetProperty(
                        inner_queue.queue,
                        K_AUDIO_QUEUE_PROPERTY_TIME_PITCH_ALGORITHM,
                        (&time_domain_algo as *const u32).cast::<c_void>(),
                        std::mem::size_of::<u32>() as u32,
                    );
                }
                let _ = AudioQueueSetParameter(
                    inner_queue.queue,
                    K_AUDIO_QUEUE_PARAM_PLAY_RATE,
                    clamped_rate,
                );
                let _ = AudioQueueSetParameter(
                    inner_queue.queue,
                    K_AUDIO_QUEUE_PARAM_VOLUME,
                    clamped_vol,
                );
                if pitch.is_finite() && (pitch - 1.0).abs() > 0.001 {
                    let cents = (1200.0 * pitch.clamp(0.5, 2.0).log2()) as f32;
                    let _ = AudioQueueSetParameter(
                        inner_queue.queue,
                        K_AUDIO_QUEUE_PARAM_PITCH,
                        cents,
                    );
                }
            }

            for _ in 0..OUTPUT_BUFFER_COUNT {
                let mut buf: *mut AudioQueueBuffer = std::ptr::null_mut();
                // SAFETY: `inner_queue.queue` is valid.
                let alloc_status = unsafe {
                    AudioQueueAllocateBuffer(inner_queue.queue, OUTPUT_BUFFER_BYTES, &mut buf)
                };
                if alloc_status != 0 || buf.is_null() {
                    inner_queue.stop_and_dispose();
                    return Err(format!("audio_queue_output_alloc_failed:{alloc_status}"));
                }
                // SAFETY: `ctx_ptr` is valid and owned by `inner_queue`.
                let ctx_ref = unsafe { &*inner_queue.ctx_ptr };
                let mut guard = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                guard.free.push_back(buf as usize);
            }

            let inner = Arc::new(Mutex::new(inner_queue));
            let finished_cvar = Arc::new((Mutex::new(false), Condvar::new()));

            let player = Arc::new(Self {
                inner: Arc::clone(&inner),
                buffer: buffer.clone(),
                cancelled: Arc::clone(&cancelled),
                feeder: Mutex::new(None),
                finished_cvar: Arc::clone(&finished_cvar),
            });

            let feed_inner = Arc::clone(&inner);
            let feed_buf = buffer;
            let feed_cancel = cancelled;
            let feed_finished = Arc::clone(&finished_cvar);
            let handle = std::thread::Builder::new()
                .name("yuri-mac-tts-feed".to_owned())
                .spawn(move || {
                    run_mac_feeder(
                        feed_inner,
                        feed_buf,
                        feed_cancel,
                        feed_finished,
                        on_state_change,
                    );
                })
                .map_err(|e| format!("mac_tts_feeder_spawn_failed:{e}"))?;

            *player.feeder.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
            Ok(player)
        }

        pub(super) fn pause(&self) {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.disposed || g.queue.is_null() || g.paused {
                return;
            }
            let pos = g.sample_current_byte();
            g.paused = true;
            g.last_known_pos_byte = pos;
            if g.started {
                // SAFETY: `g.queue` is valid.
                unsafe {
                    let _ = AudioQueuePause(g.queue);
                }
            }
            drop(g);
            self.buffer.set_played_bytes(pos);
            self.buffer.set_paused(true);
        }

        pub(super) fn resume(&self) {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.disposed || g.queue.is_null() || !g.paused {
                return;
            }
            g.paused = false;
            if g.started {
                // SAFETY: `g.queue` is valid.
                unsafe {
                    let _ = AudioQueueStart(g.queue, std::ptr::null());
                }
            }
            drop(g);
            self.buffer.set_paused(false);
        }

        pub(super) fn seek(&self, target_bytes: usize, seek_epoch: u64) {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.disposed || g.queue.is_null() {
                return;
            }
            // SAFETY: `g.queue` is valid; `ctx.state` lock is NOT held so callback cannot deadlock.
            unsafe {
                let _ = AudioQueueReset(g.queue);
            }
            g.started = false;
            g.flushed = false;
            g.queue_base_byte = target_bytes;
            g.enqueued_byte = target_bytes;
            g.last_known_pos_byte = target_bytes;
            g.seek_epoch = seek_epoch;
            if !g.ctx_ptr.is_null() {
                // SAFETY: `g.ctx_ptr` is valid while `g` is held and not disposed.
                let ctx_ref = unsafe { &*g.ctx_ptr };
                ctx_ref.cvar.notify_all();
            }
            drop(g);
            self.buffer.notify_all();
        }

        pub(super) fn set_rate(&self, rate: f64) {
            let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.disposed || g.queue.is_null() {
                return;
            }
            let clamped = rate.clamp(0.5, 2.0) as f32;
            // SAFETY: `g.queue` is valid.
            unsafe {
                let _ = AudioQueueSetParameter(g.queue, K_AUDIO_QUEUE_PARAM_PLAY_RATE, clamped);
            }
        }

        pub(super) fn sync_position_to_buffer(&self) -> usize {
            let pos = {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                g.sample_current_byte()
            };
            self.buffer.set_played_bytes(pos);
            pos
        }

        pub(super) fn wait_until_finished(&self) {
            let mut done = self.finished_cvar.0.lock().unwrap_or_else(|e| e.into_inner());
            while !*done && !self.cancelled.load(Ordering::SeqCst) {
                let (next, _) = self
                    .finished_cvar
                    .1
                    .wait_timeout(done, Duration::from_millis(50))
                    .unwrap_or_else(|e| e.into_inner());
                done = next;
            }
        }

        pub(super) fn stop(&self) {
            self.cancelled.store(true, Ordering::SeqCst);
            self.buffer.mark_cancelled();
            {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                g.stop_and_dispose();
            }
            {
                let mut done = self.finished_cvar.0.lock().unwrap_or_else(|e| e.into_inner());
                *done = true;
                self.finished_cvar.1.notify_all();
            }
            if let Some(handle) = self.feeder.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = handle.join();
            }
        }
    }

    fn run_mac_feeder(
        inner: Arc<Mutex<InnerQueue>>,
        buffer: SharedPcmBuffer,
        cancelled: Arc<AtomicBool>,
        finished_cvar: Arc<(Mutex<bool>, Condvar)>,
        on_state_change: Arc<dyn Fn() + Send + Sync>,
    ) {
        let mark_done = || {
            let mut done = finished_cvar.0.lock().unwrap_or_else(|e| e.into_inner());
            *done = true;
            finished_cvar.1.notify_all();
        };

        loop {
            if cancelled.load(Ordering::SeqCst) || buffer.is_cancelled() {
                mark_done();
                return;
            }

            let (enqueued_byte, paused, started, flushed, epoch, disposed) = {
                let g = inner.lock().unwrap_or_else(|e| e.into_inner());
                (
                    g.enqueued_byte,
                    g.paused,
                    g.started,
                    g.flushed,
                    g.seek_epoch,
                    g.disposed,
                )
            };
            if disposed {
                mark_done();
                return;
            }

            if paused {
                buffer.wait_for_update(Duration::from_millis(30));
                continue;
            }

            let (chunk, stream_finished, buf_cancelled, buf_epoch) =
                buffer.read_chunk(enqueued_byte, OUTPUT_BUFFER_BYTES as usize);
            if buf_cancelled {
                mark_done();
                return;
            }
            if buf_epoch != epoch {
                // Seek in progress; wait briefly for `seek()` to finish updating `InnerQueue`.
                std::thread::sleep(Duration::from_millis(5));
                continue;
            }

            if !chunk.is_empty() {
                if buffer.set_buffering(false) {
                    on_state_change();
                }

                // Wait for a free AudioQueue buffer.
                let buf_addr = loop {
                    if cancelled.load(Ordering::SeqCst) || buffer.is_cancelled() {
                        mark_done();
                        return;
                    }
                    let maybe_buf = {
                        let g = inner.lock().unwrap_or_else(|e| e.into_inner());
                        if g.disposed || g.ctx_ptr.is_null() {
                            mark_done();
                            return;
                        }
                        if g.paused || g.seek_epoch != epoch {
                            None
                        } else {
                            // SAFETY: `g` lock ensures `ctx_ptr` is alive.
                            let ctx_ref = unsafe { &*g.ctx_ptr };
                            let mut st = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                            if st.disposed {
                                mark_done();
                                return;
                            }
                            st.free.pop_front()
                        }
                    };
                    if let Some(addr) = maybe_buf {
                        break Some(addr);
                    }
                    let changed = {
                        let g = inner.lock().unwrap_or_else(|e| e.into_inner());
                        g.disposed || g.paused || g.seek_epoch != epoch
                    };
                    if changed {
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                };

                let Some(buf_addr) = buf_addr else {
                    continue;
                };

                let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                if g.disposed || g.ctx_ptr.is_null() || g.paused || g.seek_epoch != epoch {
                    if !g.disposed && !g.ctx_ptr.is_null() {
                        // SAFETY: `g.ctx_ptr` is valid while `g` is held.
                        let ctx_ref = unsafe { &*g.ctx_ptr };
                        let mut st = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                        if !st.disposed {
                            st.free.push_back(buf_addr);
                        }
                    }
                    continue;
                }

                let aq_buf = buf_addr as *mut AudioQueueBuffer;
                // SAFETY: `aq_buf` was allocated with capacity `OUTPUT_BUFFER_BYTES >= chunk.len()`.
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        chunk.as_ptr(),
                        (*aq_buf).m_audio_data as *mut u8,
                        chunk.len(),
                    );
                    (*aq_buf).m_audio_data_byte_size = chunk.len() as u32;
                }
                // SAFETY: `g.ctx_ptr` is valid while `g` is held.
                let ctx_ref = unsafe { &*g.ctx_ptr };
                {
                    let mut st = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.in_flight += 1;
                }
                // SAFETY: `g.queue` and `aq_buf` are valid.
                let enq_status = unsafe {
                    AudioQueueEnqueueBuffer(g.queue, aq_buf, 0, std::ptr::null())
                };
                if enq_status != 0 {
                    let mut st = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.in_flight = st.in_flight.saturating_sub(1);
                    st.free.push_back(buf_addr);
                    continue;
                }
                g.enqueued_byte += chunk.len();
                g.flushed = false;
                if !g.started {
                    // SAFETY: `g.queue` has at least one buffer enqueued.
                    if unsafe { AudioQueueStart(g.queue, std::ptr::null()) } == 0 {
                        g.started = true;
                    }
                }
                continue;
            }

            // No new bytes available at `enqueued_byte`.
            if stream_finished {
                let in_flight = {
                    let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                    if g.disposed || g.ctx_ptr.is_null() {
                        mark_done();
                        return;
                    }
                    if g.paused || g.seek_epoch != epoch {
                        continue;
                    }
                    if started && !flushed && !g.flushed {
                        // SAFETY: `g.queue` is valid; flush drains TimePitch pipeline cleanly.
                        unsafe {
                            let _ = AudioQueueFlush(g.queue);
                        }
                        g.flushed = true;
                    }
                    // SAFETY: `g.ctx_ptr` is valid while `g` is held.
                    let ctx_ref = unsafe { &*g.ctx_ptr };
                    let st = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.in_flight
                };

                if in_flight == 0 {
                    // Double-check no seek moved us back before declaring natural completion.
                    let (final_enq, final_epoch, final_paused) = {
                        let g = inner.lock().unwrap_or_else(|e| e.into_inner());
                        (g.enqueued_byte, g.seek_epoch, g.paused)
                    };
                    if !final_paused
                        && final_epoch == epoch
                        && final_enq >= buffer.total_bytes()
                        && buffer.is_stream_finished()
                    {
                        buffer.set_played_bytes(buffer.total_bytes());
                        buffer.mark_playback_finished();
                        mark_done();
                        return;
                    }
                }
                buffer.wait_for_update(Duration::from_millis(25));
            } else {
                // Waiting for network stream to catch up.
                let in_flight = {
                    let g = inner.lock().unwrap_or_else(|e| e.into_inner());
                    if g.disposed || g.ctx_ptr.is_null() {
                        mark_done();
                        return;
                    }
                    // SAFETY: `g.ctx_ptr` is valid while `g` is held.
                    let ctx_ref = unsafe { &*g.ctx_ptr };
                    let st = ctx_ref.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.in_flight
                };
                if in_flight == 0 && started && buffer.set_buffering(true) {
                    on_state_change();
                }
                buffer.wait_for_update(Duration::from_millis(25));
            }
        }
    }
}

#[cfg(target_os = "windows")]
mod win_audio {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Condvar, Mutex, mpsc as std_mpsc};
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};

    use super::{
        PCM_BYTES_PER_SEC, PCM_SAMPLE_RATE, SharedPcmBuffer, WsolaTimeStretcher,
        apply_pcm_volume_in_place, even_align_bytes,
    };

    const WAVE_MAPPER: u32 = u32::MAX;
    const WAVE_FORMAT_PCM: u16 = 1;
    const CALLBACK_EVENT: u32 = 0x0005_0000;
    const MMSYSERR_NOERROR: u32 = 0;
    const WHDR_DONE: u32 = 0x0000_0001;
    const WHDR_PREPARED: u32 = 0x0000_0002;
    const WIN_OUT_SLOTS: usize = 4;
    const WIN_OUT_CHUNK_BYTES: usize = 4_096; // ~85ms @ 24kHz mono PCM16LE for low-latency rate/seek

    #[repr(C)]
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
        fn waveOutOpen(
            phwo: *mut *mut c_void,
            u_device_id: u32,
            pwfx: *const WaveFormatEx,
            dw_callback: usize,
            dw_instance: usize,
            fdw_open: u32,
        ) -> u32;
        fn waveOutPrepareHeader(hwo: *mut c_void, pwh: *mut WaveHdr, cbwh: u32) -> u32;
        fn waveOutWrite(hwo: *mut c_void, pwh: *mut WaveHdr, cbwh: u32) -> u32;
        fn waveOutPause(hwo: *mut c_void) -> u32;
        fn waveOutRestart(hwo: *mut c_void) -> u32;
        fn waveOutReset(hwo: *mut c_void) -> u32;
        fn waveOutUnprepareHeader(hwo: *mut c_void, pwh: *mut WaveHdr, cbwh: u32) -> u32;
        fn waveOutClose(hwo: *mut c_void) -> u32;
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
    // SAFETY: Win32 event handles can be signaled across threads via `SetEvent`.
    unsafe impl Send for EventHandle {}
    unsafe impl Sync for EventHandle {}

    struct WinControlState {
        paused: bool,
        rate: f64,
        pending_seek: Option<(usize, u64)>,
        played_bytes: usize,
        stop_requested: bool,
    }

    struct SlotMeta {
        in_flight: bool,
        media_start_byte: usize,
        media_end_byte: usize,
        written_at: Instant,
        playback_duration_secs: f64,
    }

    pub(super) struct WinMediaAudioOutput {
        control: Arc<Mutex<WinControlState>>,
        event: Arc<EventHandle>,
        buffer: SharedPcmBuffer,
        cancelled: Arc<AtomicBool>,
        worker: Mutex<Option<JoinHandle<()>>>,
        finished_cvar: Arc<(Mutex<bool>, Condvar)>,
    }

    impl WinMediaAudioOutput {
        pub(super) fn start(
            buffer: SharedPcmBuffer,
            cancelled: Arc<AtomicBool>,
            rate: f64,
            _pitch: f64,
            volume: f64,
            on_state_change: Arc<dyn Fn() + Send + Sync>,
        ) -> Result<Arc<Self>, String> {
            // SAFETY: Creates an auto-reset unnamed Win32 event handle.
            let event_raw = unsafe { CreateEventW(std::ptr::null(), 0, 0, std::ptr::null()) };
            if event_raw.is_null() {
                return Err("winmm_create_event_failed".to_owned());
            }
            let event = Arc::new(EventHandle(event_raw));
            let initial_pos = buffer.played_bytes();
            let control = Arc::new(Mutex::new(WinControlState {
                paused: buffer.is_paused(),
                rate: rate.clamp(0.5, 2.0),
                pending_seek: None,
                played_bytes: initial_pos,
                stop_requested: false,
            }));
            let finished_cvar = Arc::new((Mutex::new(false), Condvar::new()));
            let (init_tx, init_rx) = std_mpsc::sync_channel::<Result<(), String>>(1);

            let w_control = Arc::clone(&control);
            let w_event = Arc::clone(&event);
            let w_buf = buffer.clone();
            let w_cancel = Arc::clone(&cancelled);
            let w_finished = Arc::clone(&finished_cvar);

            let worker = std::thread::Builder::new()
                .name("yuri-win-tts-player".to_owned())
                .spawn(move || {
                    run_win_player(
                        w_control,
                        w_event,
                        w_buf,
                        w_cancel,
                        volume.clamp(0.0, 1.0),
                        w_finished,
                        on_state_change,
                        init_tx,
                    );
                })
                .map_err(|e| {
                    // SAFETY: closes event handle on spawn failure.
                    unsafe {
                        let _ = CloseHandle(event.0);
                    }
                    format!("win_tts_thread_spawn_failed:{e}")
                })?;

            match init_rx.recv() {
                Ok(Ok(())) => Ok(Arc::new(Self {
                    control,
                    event,
                    buffer,
                    cancelled,
                    worker: Mutex::new(Some(worker)),
                    finished_cvar,
                })),
                Ok(Err(err)) => {
                    let _ = worker.join();
                    // SAFETY: worker exited; safe to close event handle.
                    unsafe {
                        let _ = CloseHandle(event.0);
                    }
                    Err(err)
                }
                Err(_) => {
                    let _ = worker.join();
                    // SAFETY: worker exited; safe to close event handle.
                    unsafe {
                        let _ = CloseHandle(event.0);
                    }
                    Err("win_tts_init_channel_closed".to_owned())
                }
            }
        }

        fn signal_worker(&self) {
            // SAFETY: `self.event.0` remains valid until `stop()` joins worker and closes it.
            unsafe {
                let _ = SetEvent(self.event.0);
            }
        }

        pub(super) fn pause(&self) {
            {
                let mut g = self.control.lock().unwrap_or_else(|e| e.into_inner());
                g.paused = true;
            }
            self.buffer.set_paused(true);
            self.signal_worker();
        }

        pub(super) fn resume(&self) {
            {
                let mut g = self.control.lock().unwrap_or_else(|e| e.into_inner());
                g.paused = false;
            }
            self.buffer.set_paused(false);
            self.signal_worker();
        }

        pub(super) fn seek(&self, target_bytes: usize, seek_epoch: u64) {
            {
                let mut g = self.control.lock().unwrap_or_else(|e| e.into_inner());
                g.pending_seek = Some((target_bytes, seek_epoch));
                g.played_bytes = target_bytes;
            }
            self.buffer.notify_all();
            self.signal_worker();
        }

        pub(super) fn set_rate(&self, rate: f64) {
            {
                let mut g = self.control.lock().unwrap_or_else(|e| e.into_inner());
                g.rate = rate.clamp(0.5, 2.0);
            }
            self.signal_worker();
        }

        pub(super) fn sync_position_to_buffer(&self) -> usize {
            let pos = self
                .control
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .played_bytes;
            self.buffer.set_played_bytes(pos);
            pos
        }

        pub(super) fn wait_until_finished(&self) {
            let mut done = self.finished_cvar.0.lock().unwrap_or_else(|e| e.into_inner());
            while !*done && !self.cancelled.load(Ordering::SeqCst) {
                let (next, _) = self
                    .finished_cvar
                    .1
                    .wait_timeout(done, Duration::from_millis(50))
                    .unwrap_or_else(|e| e.into_inner());
                done = next;
            }
        }

        pub(super) fn stop(&self) {
            self.cancelled.store(true, Ordering::SeqCst);
            self.buffer.mark_cancelled();
            {
                let mut g = self.control.lock().unwrap_or_else(|e| e.into_inner());
                g.stop_requested = true;
            }
            self.signal_worker();
            {
                let mut done = self.finished_cvar.0.lock().unwrap_or_else(|e| e.into_inner());
                *done = true;
                self.finished_cvar.1.notify_all();
            }
            if let Some(handle) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = handle.join();
                // SAFETY: worker joined; safe to close Win32 event handle once.
                unsafe {
                    let _ = CloseHandle(self.event.0);
                }
            }
        }
    }

    impl Drop for WinMediaAudioOutput {
        fn drop(&mut self) {
            self.stop();
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_win_player(
        control: Arc<Mutex<WinControlState>>,
        event: Arc<EventHandle>,
        buffer: SharedPcmBuffer,
        cancelled: Arc<AtomicBool>,
        volume: f64,
        finished_cvar: Arc<(Mutex<bool>, Condvar)>,
        on_state_change: Arc<dyn Fn() + Send + Sync>,
        init_tx: std_mpsc::SyncSender<Result<(), String>>,
    ) {
        let mark_done = || {
            let mut done = finished_cvar.0.lock().unwrap_or_else(|e| e.into_inner());
            *done = true;
            finished_cvar.1.notify_all();
        };

        let format = WaveFormatEx {
            w_format_tag: WAVE_FORMAT_PCM,
            n_channels: 1,
            n_samples_per_sec: PCM_SAMPLE_RATE,
            n_avg_bytes_per_sec: PCM_BYTES_PER_SEC as u32,
            n_block_align: 2,
            w_bits_per_sample: 16,
            cb_size: 0,
        };
        let mut hwo: *mut c_void = std::ptr::null_mut();
        // SAFETY: opens default output device for 24 kHz mono PCM16LE using CALLBACK_EVENT.
        let open_res = unsafe {
            waveOutOpen(
                &mut hwo,
                WAVE_MAPPER,
                &format,
                event.0 as usize,
                0,
                CALLBACK_EVENT,
            )
        };
        if open_res != MMSYSERR_NOERROR || hwo.is_null() {
            let _ = init_tx.send(Err(format!("wave_out_open_failed:{open_res}")));
            mark_done();
            return;
        }
        let _ = init_tx.send(Ok(()));

        let hdr_size = std::mem::size_of::<WaveHdr>() as u32;
        let mut slot_buffers: Vec<Vec<u8>> = (0..WIN_OUT_SLOTS)
            .map(|_| Vec::with_capacity(WIN_OUT_CHUNK_BYTES * 2))
            .collect();
        let mut headers: Vec<Box<WaveHdr>> = (0..WIN_OUT_SLOTS)
            .map(|_| {
                Box::new(WaveHdr {
                    lp_data: std::ptr::null_mut(),
                    dw_buffer_length: 0,
                    dw_bytes_recorded: 0,
                    dw_user: 0,
                    dw_flags: WHDR_DONE,
                    dw_loops: 0,
                    lp_next: std::ptr::null_mut(),
                    reserved: 0,
                })
            })
            .collect();
        let mut metas: Vec<SlotMeta> = (0..WIN_OUT_SLOTS)
            .map(|_| SlotMeta {
                in_flight: false,
                media_start_byte: 0,
                media_end_byte: 0,
                written_at: Instant::now(),
                playback_duration_secs: 0.0,
            })
            .collect();

        let (initial_rate, mut device_paused, mut feed_pos) = {
            let g = control.lock().unwrap_or_else(|e| e.into_inner());
            (g.rate, g.paused, g.played_bytes)
        };
        if device_paused {
            // SAFETY: `hwo` is valid.
            unsafe {
                let _ = waveOutPause(hwo);
            }
        }

        let mut wsola = WsolaTimeStretcher::new(initial_rate);
        let mut wsola_base_byte = feed_pos;
        let mut flushed_wsola = false;
        let mut completed_media_byte = feed_pos;
        let mut last_submitted_media_byte = feed_pos;
        let mut out_samples_queue: Vec<i16> = Vec::new();
        let mut out_media_end_queue: Vec<usize> = Vec::new();
        let mut sample_scratch: Vec<i16> = Vec::new();

        loop {
            let (want_paused, want_rate, pending_seek, stop_req) = {
                let mut g = control.lock().unwrap_or_else(|e| e.into_inner());
                (g.paused, g.rate, g.pending_seek.take(), g.stop_requested)
            };

            if stop_req || cancelled.load(Ordering::SeqCst) || buffer.is_cancelled() {
                break;
            }

            if (wsola.rate() - want_rate).abs() > 0.001 {
                wsola.set_rate(want_rate);
            }

            // Reclaim finished waveOut slots.
            for idx in 0..WIN_OUT_SLOTS {
                if metas[idx].in_flight && (headers[idx].dw_flags & WHDR_DONE) != 0 {
                    if (headers[idx].dw_flags & WHDR_PREPARED) != 0 {
                        // SAFETY: header is done and belongs to `hwo`.
                        unsafe {
                            let _ = waveOutUnprepareHeader(
                                hwo,
                                &mut *headers[idx] as *mut WaveHdr,
                                hdr_size,
                            );
                        }
                    }
                    metas[idx].in_flight = false;
                    completed_media_byte = completed_media_byte.max(metas[idx].media_end_byte);
                }
            }

            if let Some((target_byte, _epoch)) = pending_seek {
                // SAFETY: resets playback and marks all in-flight headers WHDR_DONE.
                unsafe {
                    let _ = waveOutReset(hwo);
                }
                for idx in 0..WIN_OUT_SLOTS {
                    if (headers[idx].dw_flags & WHDR_PREPARED) != 0 {
                        // SAFETY: unprepares header after `waveOutReset`.
                        unsafe {
                            let _ = waveOutUnprepareHeader(
                                hwo,
                                &mut *headers[idx] as *mut WaveHdr,
                                hdr_size,
                            );
                        }
                    }
                    metas[idx].in_flight = false;
                    headers[idx].dw_flags = WHDR_DONE;
                }
                wsola.reset();
                wsola.set_rate(want_rate);
                wsola_base_byte = target_byte;
                feed_pos = target_byte;
                completed_media_byte = target_byte;
                last_submitted_media_byte = target_byte;
                flushed_wsola = false;
                out_samples_queue.clear();
                out_media_end_queue.clear();
                if want_paused {
                    // SAFETY: keep paused state after reset.
                    unsafe {
                        let _ = waveOutPause(hwo);
                    }
                    device_paused = true;
                }
            }

            if want_paused != device_paused {
                if want_paused {
                    // SAFETY: `hwo` is valid.
                    unsafe {
                        let _ = waveOutPause(hwo);
                    }
                } else {
                    // SAFETY: `hwo` is valid.
                    unsafe {
                        let _ = waveOutRestart(hwo);
                    }
                }
                device_paused = want_paused;
            }

            // Update interpolated playback position for UI clock.
            let estimated_pos = if device_paused {
                completed_media_byte
            } else if let Some(active_meta) = metas
                .iter()
                .filter(|m| m.in_flight)
                .min_by_key(|m| m.media_start_byte)
            {
                let elapsed = active_meta.written_at.elapsed().as_secs_f64();
                let frac = if active_meta.playback_duration_secs > 0.0 {
                    (elapsed / active_meta.playback_duration_secs).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let span = active_meta
                    .media_end_byte
                    .saturating_sub(active_meta.media_start_byte);
                even_align_bytes(
                    active_meta.media_start_byte + ((span as f64) * frac).round() as usize,
                )
            } else {
                completed_media_byte
            };
            {
                let mut g = control.lock().unwrap_or_else(|e| e.into_inner());
                if g.pending_seek.is_none() {
                    g.played_bytes = estimated_pos;
                }
            }

            if !device_paused {
                // Feed raw PCM into WSOLA while output queue is low.
                let mut stream_finished = buffer.is_stream_finished();
                while out_samples_queue.len() < WIN_OUT_CHUNK_BYTES {
                    let (chunk, finished, buf_cancelled, _) =
                        buffer.read_chunk(feed_pos, WIN_OUT_CHUNK_BYTES);
                    stream_finished = finished;
                    if buf_cancelled {
                        break;
                    }
                    if chunk.is_empty() {
                        if finished && !flushed_wsola {
                            sample_scratch.clear();
                            wsola.flush(&mut sample_scratch);
                            if !sample_scratch.is_empty() {
                                let end_byte = even_align_bytes(
                                    wsola_base_byte
                                        + (wsola.consumed_input_samples() as usize) * 2,
                                )
                                .min(buffer.total_bytes());
                                out_samples_queue.extend_from_slice(&sample_scratch);
                                out_media_end_queue
                                    .resize(out_samples_queue.len(), end_byte);
                            }
                            flushed_wsola = true;
                        }
                        break;
                    }
                    feed_pos += chunk.len();
                    let in_i16: Vec<i16> = chunk
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|c| i16::from_le_bytes(*c))
                        .collect();
                    sample_scratch.clear();
                    wsola.push_and_process(&in_i16, &mut sample_scratch);
                    if !sample_scratch.is_empty() {
                        let end_byte = even_align_bytes(
                            wsola_base_byte + (wsola.consumed_input_samples() as usize) * 2,
                        )
                        .min(feed_pos);
                        out_samples_queue.extend_from_slice(&sample_scratch);
                        out_media_end_queue.resize(out_samples_queue.len(), end_byte);
                    }
                }

                // Submit output chunks to any free waveOut slot.
                let chunk_samples = WIN_OUT_CHUNK_BYTES / 2;
                for idx in 0..WIN_OUT_SLOTS {
                    if metas[idx].in_flight {
                        continue;
                    }
                    let take_samples = if out_samples_queue.len() >= chunk_samples {
                        chunk_samples
                    } else if flushed_wsola && !out_samples_queue.is_empty() {
                        out_samples_queue.len()
                    } else {
                        0
                    };
                    if take_samples == 0 {
                        break;
                    }

                    let mut samples: Vec<i16> = out_samples_queue.drain(..take_samples).collect();
                    let end_bytes: Vec<usize> = out_media_end_queue.drain(..take_samples).collect();
                    apply_pcm_volume_in_place(&mut samples, volume);

                    let media_start = last_submitted_media_byte;
                    let media_end = end_bytes
                        .last()
                        .copied()
                        .unwrap_or(feed_pos)
                        .max(media_start);
                    last_submitted_media_byte = media_end;

                    let byte_buf = &mut slot_buffers[idx];
                    byte_buf.clear();
                    byte_buf.reserve(samples.len() * 2);
                    for s in &samples {
                        byte_buf.extend_from_slice(&s.to_le_bytes());
                    }

                    headers[idx].lp_data = byte_buf.as_mut_ptr();
                    headers[idx].dw_buffer_length = byte_buf.len() as u32;
                    headers[idx].dw_flags = 0;

                    // SAFETY: `byte_buf` remains untouched until header finishes or `waveOutReset`.
                    let prep = unsafe {
                        waveOutPrepareHeader(hwo, &mut *headers[idx] as *mut WaveHdr, hdr_size)
                    };
                    if prep != MMSYSERR_NOERROR {
                        continue;
                    }
                    let write_res = unsafe {
                        waveOutWrite(hwo, &mut *headers[idx] as *mut WaveHdr, hdr_size)
                    };
                    if write_res != MMSYSERR_NOERROR {
                        unsafe {
                            let _ = waveOutUnprepareHeader(
                                hwo,
                                &mut *headers[idx] as *mut WaveHdr,
                                hdr_size,
                            );
                        }
                        continue;
                    }

                    metas[idx] = SlotMeta {
                        in_flight: true,
                        media_start_byte: media_start,
                        media_end_byte: media_end,
                        written_at: Instant::now(),
                        playback_duration_secs: (byte_buf.len() as f64)
                            / (PCM_BYTES_PER_SEC as f64),
                    };
                    if buffer.set_buffering(false) {
                        on_state_change();
                    }
                }

                let any_in_flight = metas.iter().any(|m| m.in_flight);
                if !any_in_flight && out_samples_queue.is_empty() {
                    if stream_finished && flushed_wsola && feed_pos >= buffer.total_bytes() {
                        buffer.set_played_bytes(buffer.total_bytes());
                        buffer.mark_playback_finished();
                        break;
                    } else if !stream_finished && buffer.set_buffering(true) {
                        on_state_change();
                    }
                }
            }

            // Wait up to 25ms for a waveOut buffer completion or control signal.
            // SAFETY: `event.0` is a valid Win32 event handle.
            unsafe {
                let _ = WaitForSingleObject(event.0, 25);
            }
        }

        // Cleanup waveOut device cleanly.
        // SAFETY: `hwo` is valid; reset before unpreparing headers and closing.
        unsafe {
            let _ = waveOutReset(hwo);
        }
        for hdr in &mut headers {
            if (hdr.dw_flags & WHDR_PREPARED) != 0 {
                // SAFETY: header belongs to `hwo` and was reset.
                unsafe {
                    let _ = waveOutUnprepareHeader(hwo, &mut **hdr as *mut WaveHdr, hdr_size);
                }
            }
        }
        // SAFETY: all headers unprepared; close device.
        unsafe {
            let _ = waveOutClose(hwo);
        }
        mark_done();
    }
}

#[cfg(target_os = "macos")]
type PlatformMediaOutput = mac_audio::MacMediaAudioOutput;
#[cfg(target_os = "windows")]
type PlatformMediaOutput = win_audio::WinMediaAudioOutput;

// ---- Cross-Platform Media Player Controller & Session Runner ----

pub(crate) struct MediaPlayerController {
    buffer: SharedPcmBuffer,
    cancelled: Arc<AtomicBool>,
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    output: Mutex<Option<Arc<PlatformMediaOutput>>>,
    host: HostChannel,
}

impl MediaPlayerController {
    fn new(buffer: SharedPcmBuffer, cancelled: Arc<AtomicBool>, host: HostChannel) -> Arc<Self> {
        Arc::new(Self {
            buffer,
            cancelled,
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            output: Mutex::new(None),
            host,
        })
    }

    pub(crate) fn emit_state(&self, status_override: Option<MediaStatus>) {
        let snap = self.buffer.snapshot(status_override);
        let _ = self.host.send("speech.state", snap.to_json());
    }

    pub(crate) fn pause(&self) {
        self.buffer.set_paused(true);
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Some(out) = self.output.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            out.pause();
        }
        self.emit_state(None);
    }

    pub(crate) fn resume(&self) {
        self.buffer.set_paused(false);
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Some(out) = self.output.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            out.resume();
        }
        self.emit_state(None);
    }

    pub(crate) fn seek_to(&self, position_secs: f64) -> f64 {
        let (target_bytes, new_secs, epoch) = self.buffer.seek_to_secs(position_secs);
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Some(out) = self.output.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            out.seek(target_bytes, epoch);
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let _ = (target_bytes, epoch);
        self.emit_state(None);
        round_millis(new_secs)
    }

    pub(crate) fn seek_by_delta(&self, delta_secs: f64) -> f64 {
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Some(out) = self.output.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            out.sync_position_to_buffer();
        }
        let (target_bytes, new_secs, epoch) = self.buffer.seek_by_delta(delta_secs);
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Some(out) = self.output.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            out.seek(target_bytes, epoch);
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let _ = (target_bytes, epoch);
        self.emit_state(None);
        round_millis(new_secs)
    }

    pub(crate) fn set_rate(&self, rate: f64) -> f64 {
        let clamped = self.buffer.set_rate(rate);
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Some(out) = self.output.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            out.set_rate(clamped);
        }
        self.emit_state(None);
        clamped
    }

    pub(crate) fn stop(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.buffer.mark_cancelled();
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Some(out) = self.output.lock().unwrap_or_else(|e| e.into_inner()).take() {
            out.stop();
        }
    }
}

pub(crate) struct MediaSessionRequest {
    pub(crate) owner: String,
    pub(crate) revision: i64,
    pub(crate) nodes: Vec<String>,
    pub(crate) initial_rate: f64,
    pub(crate) fallback_pitch: f64,
    pub(crate) fallback_volume: f64,
}

pub(crate) fn create_media_session(
    req: &MediaSessionRequest,
    cancelled: Arc<AtomicBool>,
    host: HostChannel,
) -> (Arc<MediaPlayerController>, SharedPcmBuffer) {
    let buffer = SharedPcmBuffer::new(
        req.owner.clone(),
        req.revision,
        req.nodes.len(),
        req.initial_rate,
        MAX_PCM_BUFFER_BYTES,
    );
    let controller = MediaPlayerController::new(buffer.clone(), cancelled, host);
    (controller, buffer)
}

/// Runs a complete direct-stream media session: background node scheduler + platform audio output
/// + periodic 100ms `speech.state` / `speech.position` and shifted `speech.subtitle` events.
pub(crate) async fn run_media_session<P: TtsStreamProvider>(
    provider: Arc<P>,
    req: MediaSessionRequest,
    controller: Arc<MediaPlayerController>,
    buffer: SharedPcmBuffer,
    cancelled: Arc<AtomicBool>,
    host: HostChannel,
) -> Result<(), String> {
    controller.emit_state(Some(MediaStatus::Loading));

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<SchedulerEvent>();
    let sched_buf = buffer.clone();
    let sched_cancel = Arc::clone(&cancelled);
    let sched_nodes = req.nodes.clone();
    let scheduler_task = tokio::spawn(async move {
        run_node_scheduler(
            provider,
            sched_nodes,
            sched_buf,
            sched_cancel,
            SchedulerConfig::default(),
            ev_tx,
        )
        .await
    });

    let mut ticket_volume = req.fallback_volume.clamp(0.0, 1.0);
    let mut ticket_pitch = req.fallback_pitch.clamp(0.5, 2.0);
    let mut queued_subtitles: Vec<Value> = Vec::new();
    let mut started = false;
    let mut clock_task: Option<tokio::task::JoinHandle<()>> = None;

    let maybe_start_audio = |started: &mut bool,
                             queued_subtitles: &mut Vec<Value>,
                             clock_task: &mut Option<tokio::task::JoinHandle<()>>,
                             ticket_pitch: f64,
                             ticket_volume: f64|
     -> Result<(), String> {
        if *started {
            return Ok(());
        }
        *started = true;
        buffer.set_started(true);

        #[cfg(any(target_os = "macos", target_os = "windows"))]
        {
            let ctrl_cb = Arc::clone(&controller);
            let output = PlatformMediaOutput::start(
                buffer.clone(),
                Arc::clone(&cancelled),
                buffer.rate(),
                ticket_pitch,
                ticket_volume,
                Arc::new(move || {
                    ctrl_cb.emit_state(None);
                }),
            )?;
            *controller
                .output
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(&output));

            let host_clock = host.clone();
            let buf_clock = buffer.clone();
            let cancel_clock = Arc::clone(&cancelled);
            let out_clock = Arc::clone(&output);
            let owner_clock = req.owner.clone();
            let rev_clock = req.revision;
            *clock_task = Some(tokio::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_millis(100));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    ticker.tick().await;
                    if cancel_clock.load(Ordering::SeqCst) || buf_clock.is_cancelled() {
                        break;
                    }
                    let pos_bytes = out_clock.sync_position_to_buffer();
                    let snap = buf_clock.snapshot(None);
                    if matches!(snap.status, MediaStatus::Playing | MediaStatus::Buffering) {
                        let _ = host_clock.send("speech.state", snap.to_json());
                        if snap.status == MediaStatus::Playing {
                            let _ = host_clock.send(
                                "speech.position",
                                json!({
                                    "owner": owner_clock,
                                    "revision": rev_clock,
                                    "position": round_millis(bytes_to_secs(pos_bytes)),
                                }),
                            );
                        }
                    } else if snap.status == MediaStatus::Idle {
                        break;
                    }
                }
            }));
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = (clock_task, ticket_pitch, ticket_volume);
            return Err("speech_unsupported_platform".to_owned());
        }

        let mut playing_ev = json!({
            "owner": req.owner,
            "revision": req.revision,
        });
        if !queued_subtitles.is_empty()
            && let Some(obj) = playing_ev.as_object_mut()
        {
            obj.insert(
                "subtitles".into(),
                Value::Array(std::mem::take(queued_subtitles)),
            );
        }
        let _ = host.send("speech.playing", playing_ev);
        controller.emit_state(None);
        Ok(())
    };

    // Process scheduler events while also monitoring prebuffer readiness.
    let mut poll = tokio::time::interval(Duration::from_millis(20));
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut event_stream_open = true;
    let mut audio_start_err: Option<String> = None;

    while event_stream_open {
        if cancelled.load(Ordering::SeqCst) || buffer.is_cancelled() {
            break;
        }
        tokio::select! {
            ev = ev_rx.recv() => {
                match ev {
                    Some(SchedulerEvent::TicketReady { volume, pitch }) => {
                        ticket_volume = volume;
                        ticket_pitch = pitch;
                    }
                    Some(SchedulerEvent::StateChanged) => {
                        controller.emit_state(None);
                    }
                    Some(SchedulerEvent::Subtitle { node_index, offset_seconds, subtitle }) => {
                        let shifted = subtitle.shifted_json(offset_seconds);
                        if !started {
                            queued_subtitles.push(shifted);
                        } else {
                            let _ = host.send(
                                "speech.subtitle",
                                json!({
                                    "owner": req.owner,
                                    "revision": req.revision,
                                    "nodeIndex": node_index,
                                    "offsetSeconds": round_millis(offset_seconds),
                                    "subtitle": shifted,
                                }),
                            );
                        }
                    }
                    None => {
                        event_stream_open = false;
                    }
                }
            }
            _ = poll.tick() => {}
        }

        if !started
            && !cancelled.load(Ordering::SeqCst)
            && (buffer.total_bytes() >= STARTUP_PREBUFFER_BYTES
                || (buffer.is_stream_finished() && buffer.total_bytes() > 0))
            && let Err(err) = maybe_start_audio(
                &mut started,
                &mut queued_subtitles,
                &mut clock_task,
                ticket_pitch,
                ticket_volume,
            )
        {
            audio_start_err = Some(err);
            cancelled.store(true, Ordering::SeqCst);
            buffer.mark_cancelled();
            break;
        }
    }

    let scheduler_res = scheduler_task
        .await
        .map_err(|e| format!("tts_scheduler_join:{e}"))
        .and_then(|r| r);

    if let Some(err) = audio_start_err {
        if let Some(t) = clock_task.take() {
            t.abort();
        }
        controller.stop();
        controller.emit_state(Some(MediaStatus::Error));
        return Err(err);
    }

    if cancelled.load(Ordering::SeqCst) || buffer.is_cancelled() {
        if let Some(t) = clock_task.take() {
            t.abort();
        }
        controller.stop();
        controller.emit_state(Some(MediaStatus::Idle));
        return Err("cancelled".to_owned());
    }

    if !started
        && buffer.total_bytes() > 0
        && scheduler_res.is_ok()
        && let Err(err) = maybe_start_audio(
            &mut started,
            &mut queued_subtitles,
            &mut clock_task,
            ticket_pitch,
            ticket_volume,
        )
    {
        if let Some(t) = clock_task.take() {
            t.abort();
        }
        controller.stop();
        controller.emit_state(Some(MediaStatus::Error));
        return Err(err);
    }

    // Wait for audio output to drain all buffered audio (while remaining responsive to pause/seek/stop).
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    if started && scheduler_res.is_ok() {
        let out_opt = controller
            .output
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(out) = out_opt {
            let _ = tokio::task::spawn_blocking(move || {
                out.wait_until_finished();
            })
            .await;
        }
    }

    if let Some(t) = clock_task.take() {
        t.abort();
    }

    let was_cancelled = cancelled.load(Ordering::SeqCst) || buffer.is_cancelled();
    controller.stop();

    if was_cancelled {
        controller.emit_state(Some(MediaStatus::Idle));
        return Err("cancelled".to_owned());
    }

    match scheduler_res {
        Ok(()) => {
            controller.emit_state(Some(MediaStatus::Idle));
            Ok(())
        }
        Err(err) => {
            controller.emit_state(Some(MediaStatus::Error));
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    // ---- WSOLA Unit Tests ----

    fn generate_sine_i16(freq_hz: f64, sample_rate: u32, samples: usize, amp: f64) -> Vec<i16> {
        (0..samples)
            .map(|i| {
                let t = (i as f64) / f64::from(sample_rate);
                ((2.0 * std::f64::consts::PI * freq_hz * t).sin() * amp) as i16
            })
            .collect()
    }

    fn estimate_zero_crossing_freq(samples: &[i16], sample_rate: u32) -> f64 {
        let mut crossings = 0usize;
        for pair in samples.windows(2) {
            if pair[0] <= 0 && pair[1] > 0 {
                crossings += 1;
            }
        }
        let duration_secs = (samples.len() as f64) / f64::from(sample_rate);
        if duration_secs <= 0.0 {
            return 0.0;
        }
        (crossings as f64) / duration_secs
    }

    #[test]
    fn wsola_passthrough_at_1x_is_zero_copy() {
        let input = generate_sine_i16(440.0, PCM_SAMPLE_RATE, 4800, 12_000.0);
        let mut wsola = WsolaTimeStretcher::new(1.0);
        assert!(wsola.is_passthrough());
        let mut scratch = Vec::new();
        let out_slice = wsola.process_slice_zero_copy(&input, &mut scratch);
        assert_eq!(out_slice.as_ptr(), input.as_ptr(), "1.0x should be zero-copy");
        assert_eq!(out_slice, input.as_slice());
        assert!(scratch.is_empty());
        assert_eq!(wsola.consumed_input_samples(), input.len() as u64);
    }

    #[test]
    fn wsola_scales_duration_and_preserves_pitch_across_rates() {
        let sr = PCM_SAMPLE_RATE;
        let freq = 220.0;
        let input = generate_sine_i16(freq, sr, sr as usize, 14_000.0); // 1.0 second

        for &rate in &[0.5_f64, 0.75, 1.25, 1.5, 2.0] {
            let mut wsola = WsolaTimeStretcher::new(rate);
            let mut out = Vec::new();
            for chunk in input.chunks(1024) {
                wsola.push_and_process(chunk, &mut out);
            }
            wsola.flush(&mut out);

            let expected_len = ((input.len() as f64) / rate).round() as usize;
            let diff = out.len().abs_diff(expected_len);
            assert!(
                diff <= WSOLA_WINDOW_LEN * 2,
                "rate={rate}: out={} expected={expected_len} diff={diff}",
                out.len()
            );

            // Check interior pitch preservation (exclude first/last 512 samples of edge effects).
            let interior = &out[WSOLA_WINDOW_LEN..out.len().saturating_sub(WSOLA_WINDOW_LEN)];
            let est_freq = estimate_zero_crossing_freq(interior, sr);
            assert!(
                (est_freq - freq).abs() < 12.0,
                "rate={rate}: pitch drifted! expected ~{freq}Hz got {est_freq:.1}Hz"
            );

            // Check continuity (no harsh click/pop jumps between adjacent samples).
            let max_allowed_step = (2.0 * std::f64::consts::PI * freq / f64::from(sr) * 14_000.0)
                * 3.5;
            let max_step = interior
                .windows(2)
                .map(|w| (i32::from(w[1]) - i32::from(w[0])).abs())
                .max()
                .unwrap_or(0);
            assert!(
                f64::from(max_step) <= max_allowed_step,
                "rate={rate}: discontinuity click detected (max_step={max_step}, limit={max_allowed_step:.0})"
            );
        }
    }

    #[test]
    fn wsola_dynamic_rate_change_transitions_smoothly_without_clicks() {
        let sr = PCM_SAMPLE_RATE;
        let freq = 200.0;
        let input = generate_sine_i16(freq, sr, (sr as usize) * 2, 12_000.0); // 2 seconds
        let mut wsola = WsolaTimeStretcher::new(1.0);
        let mut out = Vec::new();

        for (i, chunk) in input.chunks(1024).enumerate() {
            if i == 8 {
                wsola.set_rate(1.5);
            } else if i == 20 {
                wsola.set_rate(0.75);
            } else if i == 32 {
                wsola.set_rate(1.0);
            }
            wsola.push_and_process(chunk, &mut out);
        }
        wsola.flush(&mut out);

        assert!(!out.is_empty());
        let interior = &out[WSOLA_WINDOW_LEN..out.len().saturating_sub(WSOLA_WINDOW_LEN)];
        let max_step = interior
            .windows(2)
            .map(|w| (i32::from(w[1]) - i32::from(w[0])).abs())
            .max()
            .unwrap_or(0);
        assert!(
            max_step < 3_500,
            "unexpected click across dynamic rate transitions: max_step={max_step}"
        );
    }

    // ---- PCM Buffer & Seek Unit Tests ----

    #[test]
    fn pcm_buffer_random_access_seek_alignment_and_cap() {
        let buf = SharedPcmBuffer::new("owner-1".into(), 1, 3, 1.25, 200_000);
        assert_eq!(buf.mark_node_start(0), 0.0);
        // Append 2 seconds (96,000 bytes)
        assert_eq!(buf.append_pcm(&vec![1u8; PCM_BYTES_PER_SEC * 2]), PCM_BYTES_PER_SEC * 2);
        assert_eq!(buf.mark_node_start(1), 2.0);
        // Append 2 more seconds (96,000 bytes) -> total 192,000 bytes
        assert_eq!(buf.append_pcm(&vec![2u8; PCM_BYTES_PER_SEC * 2]), PCM_BYTES_PER_SEC * 2);
        // Cap enforcement (remaining 8,000 bytes)
        assert_eq!(buf.append_pcm(&vec![3u8; 20_000]), 8_000);
        assert_eq!(buf.total_bytes(), 200_000);

        let snap_streaming = buf.snapshot(None);
        assert_eq!(snap_streaming.duration, None);
        assert!((snap_streaming.buffered - bytes_to_secs(200_000)).abs() < 0.001);
        assert_eq!(snap_streaming.node_index, 0);

        // Seek to 2.5s (should be even-aligned and in node 1)
        let (target_b, target_s, epoch1) = buf.seek_to_secs(2.500_01);
        assert_eq!(target_b % 2, 0);
        assert!((target_s - 2.5).abs() < 0.001);
        assert_eq!(epoch1, 1);
        assert_eq!(buf.snapshot(None).node_index, 1);

        // Seek delta +15s clamps to buffered frontier
        let (clamped_b, clamped_s, epoch2) = buf.seek_by_delta(15.0);
        assert_eq!(clamped_b, 200_000);
        assert!((clamped_s - bytes_to_secs(200_000)).abs() < 0.001);
        assert_eq!(epoch2, 2);

        // Seek delta -15s clamps to 0.0
        let (zero_b, zero_s, _) = buf.seek_by_delta(-15.0);
        assert_eq!(zero_b, 0);
        assert_eq!(zero_s, 0.0);

        buf.mark_stream_finished();
        let snap_done = buf.snapshot(None);
        assert!(snap_done.duration.is_some());
        assert!((snap_done.duration.unwrap() - bytes_to_secs(200_000)).abs() < 0.001);
    }

    #[test]
    fn mid_node_text_offset_tracks_exact_and_punctuated_subtitles() {
        let text = "第一句话，说完这里。第二句话继续读下去！";
        let off1 = advance_node_text_offset(text, 0, "第一句话，说完这里。");
        assert_eq!(&text[off1..], "第二句话继续读下去！");

        // Subtitle with slightly different punctuation should still advance accurately.
        let off2 = advance_node_text_offset(text, off1, "第二句话继续");
        assert_eq!(&text[off2..], "读下去！");
    }

    // ---- Scheduler Tests: Ticket Renewal, N+1 Prefetch, Mid-Node Resume & Bad-Node Isolation ----

    #[derive(Clone)]
    struct MockTicket {
        id: usize,
        expires_at_ms: f64,
    }

    impl TtsTicket for MockTicket {
        fn expires_at_ms(&self) -> f64 {
            self.expires_at_ms
        }
        fn volume(&self) -> f64 {
            1.0
        }
        fn pitch(&self) -> f64 {
            1.0
        }
    }

    type MockBehavior = dyn Fn(
            &MockTicket,
            &str,
            usize,
            &mut dyn FnMut(TtsStreamChunk) -> Result<(), String>,
        ) -> Result<(), String>
        + Send
        + Sync;

    struct MockProvider {
        now: Arc<Mutex<f64>>,
        ticket_ttl_ms: f64,
        ticket_requests: Arc<AtomicUsize>,
        recorded_calls: Arc<Mutex<Vec<(usize, String)>>>,
        behavior: Arc<MockBehavior>,
        call_counts: Arc<Mutex<std::collections::HashMap<String, usize>>>,
    }

    impl TtsStreamProvider for MockProvider {
        type Ticket = MockTicket;

        fn now_ms(&self) -> f64 {
            *self.now.lock().unwrap()
        }

        fn request_ticket(&self) -> BoxFuture<'_, Result<Option<Self::Ticket>, String>> {
            Box::pin(async move {
                let id = self.ticket_requests.fetch_add(1, Ordering::SeqCst) + 1;
                let now = *self.now.lock().unwrap();
                Ok(Some(MockTicket {
                    id,
                    expires_at_ms: now + self.ticket_ttl_ms,
                }))
            })
        }

        fn stream_node<'a>(
            &'a self,
            ticket: &'a Self::Ticket,
            text: &'a str,
            _cancelled: Arc<AtomicBool>,
            mut on_chunk: Box<dyn FnMut(TtsStreamChunk) -> Result<(), String> + Send + 'a>,
        ) -> BoxFuture<'a, Result<(), String>> {
            let ticket = ticket.clone();
            let text_owned = text.to_owned();
            Box::pin(async move {
                self.recorded_calls
                    .lock()
                    .unwrap()
                    .push((ticket.id, text_owned.clone()));
                let count = {
                    let mut m = self.call_counts.lock().unwrap();
                    let entry = m.entry(text_owned.clone()).or_insert(0);
                    *entry += 1;
                    *entry
                };
                (self.behavior)(&ticket, &text_owned, count, &mut |chunk| on_chunk(chunk))
            })
        }
    }

    #[tokio::test]
    async fn scheduler_renews_expiring_ticket_and_resumes_mid_node_and_isolates_bad_node() {
        let now = Arc::new(Mutex::new(1_000_000.0_f64));
        let now_for_cb = Arc::clone(&now);
        let ticket_requests = Arc::new(AtomicUsize::new(0));
        let recorded_calls = Arc::new(Mutex::new(Vec::new()));

        let provider = Arc::new(MockProvider {
            now: Arc::clone(&now),
            ticket_ttl_ms: 120_000.0,
            ticket_requests: Arc::clone(&ticket_requests),
            recorded_calls: Arc::clone(&recorded_calls),
            call_counts: Arc::new(Mutex::new(std::collections::HashMap::new())),
            behavior: Arc::new(move |_ticket, text, _count, emit| {
                if text == "前半句。后半句。" {
                    // Emit half a second + subtitle for first half, then drop WS!
                    emit(TtsStreamChunk::Audio(vec![1u8; PCM_BYTES_PER_SEC / 2]))?;
                    emit(TtsStreamChunk::Subtitle(StreamSubtitle {
                        text: "前半句。".into(),
                        words: vec![SubtitleWord {
                            word: "前半句。".into(),
                            start_time: 0.0,
                            end_time: 0.5,
                        }],
                    }))?;
                    return Err("volcengine_tts_closed".to_owned());
                }
                if text == "后半句。" {
                    // Resumed tail succeeds! Advance clock close to expiry for next node renewal check.
                    emit(TtsStreamChunk::Audio(vec![2u8; PCM_BYTES_PER_SEC / 2]))?;
                    emit(TtsStreamChunk::Subtitle(StreamSubtitle {
                        text: "后半句。".into(),
                        words: vec![SubtitleWord {
                            word: "后半句。".into(),
                            start_time: 0.0,
                            end_time: 0.5,
                        }],
                    }))?;
                    *now_for_cb.lock().unwrap() += 90_000.0; // only 30s left (< 45s lead)
                    return Ok(());
                }
                if text == "坏节点" {
                    // Always fails transiently -> should exhaust 3 retries then isolate!
                    return Err("volcengine_tts_timeout".to_owned());
                }
                if text == "最后节点" {
                    emit(TtsStreamChunk::Audio(vec![3u8; PCM_BYTES_PER_SEC]))?;
                    emit(TtsStreamChunk::Subtitle(StreamSubtitle {
                        text: "最后节点".into(),
                        words: vec![SubtitleWord {
                            word: "最后节点".into(),
                            start_time: 0.0,
                            end_time: 1.0,
                        }],
                    }))?;
                    return Ok(());
                }
                Ok(())
            }),
        });

        let nodes = vec![
            "前半句。后半句。".to_owned(),
            "坏节点".to_owned(),
            "最后节点".to_owned(),
        ];
        let buffer = SharedPcmBuffer::new("owner-test".into(), 1, nodes.len(), 1.0, MAX_PCM_BUFFER_BYTES);
        let cancelled = Arc::new(AtomicBool::new(false));
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();

        let cfg = SchedulerConfig {
            retry_backoffs_ms: [1, 1, 1, 1, 1],
            ticket_renew_lead_ms: TICKET_RENEW_LEAD_MS,
            ignore_prefetch_window: true,
        };

        let res = run_node_scheduler(
            Arc::clone(&provider),
            nodes,
            buffer.clone(),
            cancelled,
            cfg,
            ev_tx,
        )
        .await;
        assert!(res.is_ok(), "scheduler should succeed despite isolated bad node: {res:?}");

        // Verify total PCM: 0.5s + 0.5s (node 0 resumed) + 0s (node 1 failed) + 1.0s (node 2) = 2.0s
        assert_eq!(buffer.total_bytes(), PCM_BYTES_PER_SEC * 2);
        let snap = buffer.snapshot(None);
        assert_eq!(snap.failed_nodes, 1);
        assert_eq!(snap.duration, Some(2.0));

        // Verify mid-node resume sent only "后半句。" on retry, and refreshed ticket.
        let calls = recorded_calls.lock().unwrap().clone();
        assert!(calls.iter().any(|(_, t)| t == "前半句。后半句。"));
        assert!(calls.iter().any(|(_, t)| t == "后半句。"));
        assert!(
            ticket_requests.load(Ordering::SeqCst) >= 3,
            "expected initial + retry/expiry ticket renewals, got {}",
            ticket_requests.load(Ordering::SeqCst)
        );

        // Verify subtitle offsets align continuously across resumed node and subsequent node.
        let mut subtitles = Vec::new();
        while let Ok(ev) = ev_rx.try_recv() {
            if let SchedulerEvent::Subtitle {
                node_index,
                offset_seconds,
                subtitle,
            } = ev
            {
                subtitles.push((node_index, offset_seconds, subtitle));
            }
        }
        assert_eq!(subtitles.len(), 3);
        assert_eq!(subtitles[0].0, 0);
        assert!((subtitles[0].1 - 0.0).abs() < 0.001);
        assert_eq!(subtitles[1].0, 0);
        assert!((subtitles[1].1 - 0.5).abs() < 0.001);
        assert_eq!(subtitles[2].0, 2);
        assert!((subtitles[2].1 - 1.0).abs() < 0.001);
    }

    #[tokio::test]
    async fn scheduler_fails_immediately_on_permanent_auth_or_config_error() {
        struct FailingTicketProvider;
        impl TtsStreamProvider for FailingTicketProvider {
            type Ticket = MockTicket;
            fn request_ticket(&self) -> BoxFuture<'_, Result<Option<Self::Ticket>, String>> {
                Box::pin(async { Err("speech_not_configured".to_owned()) })
            }
            fn stream_node<'a>(
                &'a self,
                _ticket: &'a Self::Ticket,
                _text: &'a str,
                _cancelled: Arc<AtomicBool>,
                _on_chunk: Box<dyn FnMut(TtsStreamChunk) -> Result<(), String> + Send + 'a>,
            ) -> BoxFuture<'a, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
        }

        let buffer = SharedPcmBuffer::new("owner-err".into(), 1, 2, 1.0, MAX_PCM_BUFFER_BYTES);
        let cancelled = Arc::new(AtomicBool::new(false));
        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
        let res = run_node_scheduler(
            Arc::new(FailingTicketProvider),
            vec!["a".into(), "b".into()],
            buffer.clone(),
            cancelled,
            SchedulerConfig {
                retry_backoffs_ms: [1, 1, 1, 1, 1],
                ..SchedulerConfig::default()
            },
            ev_tx,
        )
        .await;
        assert_eq!(res.unwrap_err(), "speech_not_configured");
        assert_eq!(buffer.snapshot(None).status, MediaStatus::Error);
    }

    #[tokio::test]
    async fn scheduler_errors_when_all_nodes_fail_with_zero_audio() {
        let now = Arc::new(Mutex::new(1_000_000.0_f64));
        let provider = Arc::new(MockProvider {
            now,
            ticket_ttl_ms: 120_000.0,
            ticket_requests: Arc::new(AtomicUsize::new(0)),
            recorded_calls: Arc::new(Mutex::new(Vec::new())),
            call_counts: Arc::new(Mutex::new(std::collections::HashMap::new())),
            behavior: Arc::new(|_ticket, _text, _count, _emit| {
                Err("volcengine_tts_closed".to_owned())
            }),
        });
        let buffer = SharedPcmBuffer::new("owner-allfail".into(), 1, 2, 1.0, MAX_PCM_BUFFER_BYTES);
        let cancelled = Arc::new(AtomicBool::new(false));
        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
        let res = run_node_scheduler(
            provider,
            vec!["bad1".into(), "bad2".into()],
            buffer.clone(),
            cancelled,
            SchedulerConfig {
                retry_backoffs_ms: [1, 1, 1, 1, 1],
                ticket_renew_lead_ms: TICKET_RENEW_LEAD_MS,
                ignore_prefetch_window: true,
            },
            ev_tx,
        )
        .await;
        assert_eq!(res.unwrap_err(), "volcengine_tts_closed");
        let snap = buffer.snapshot(None);
        assert_eq!(snap.status, MediaStatus::Error);
        assert_eq!(snap.failed_nodes, 2);
    }

    #[tokio::test]
    async fn scheduler_respects_n_plus_1_prefetch_window_until_cursor_advances() {
        let now = Arc::new(Mutex::new(1_000_000.0_f64));
        let recorded_calls = Arc::new(Mutex::new(Vec::new()));
        let provider = Arc::new(MockProvider {
            now,
            ticket_ttl_ms: 120_000.0,
            ticket_requests: Arc::new(AtomicUsize::new(0)),
            recorded_calls: Arc::clone(&recorded_calls),
            call_counts: Arc::new(Mutex::new(std::collections::HashMap::new())),
            behavior: Arc::new(|_ticket, _text, _count, emit| {
                // Each node is 16 seconds (> 15s low watermark), so N+1 gating applies cleanly.
                emit(TtsStreamChunk::Audio(vec![1u8; PCM_BYTES_PER_SEC * 16]))
            }),
        });
        let nodes = vec!["n0".to_owned(), "n1".to_owned(), "n2".to_owned()];
        let buffer = SharedPcmBuffer::new("owner-pref".into(), 1, nodes.len(), 1.0, MAX_PCM_BUFFER_BYTES);
        let cancelled = Arc::new(AtomicBool::new(false));
        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();

        let sched = tokio::spawn(run_node_scheduler(
            provider,
            nodes,
            buffer.clone(),
            Arc::clone(&cancelled),
            SchedulerConfig {
                retry_backoffs_ms: [1, 1, 1, 1, 1],
                ticket_renew_lead_ms: TICKET_RENEW_LEAD_MS,
                ignore_prefetch_window: false,
            },
            ev_tx,
        ));

        // Wait for n0 and n1 (N+1) to be buffered.
        for _ in 0..50 {
            if buffer.total_bytes() >= PCM_BYTES_PER_SEC * 32 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(buffer.total_bytes(), PCM_BYTES_PER_SEC * 32);
        // While playback cursor is still in node 0 with 32s buffered, node 2 must not be fetched yet.
        tokio::time::sleep(Duration::from_millis(80)).await;
        {
            let calls = recorded_calls.lock().unwrap();
            assert!(!calls.iter().any(|(_, t)| t == "n2"), "n2 should wait for playback cursor");
        }

        // Advance playback cursor into node 1 (16.5s) -> triggers prefetch of node 2!
        buffer.set_played_bytes(PCM_BYTES_PER_SEC * 16 + PCM_BYTES_PER_SEC / 2);
        let res = tokio::time::timeout(Duration::from_secs(3), sched)
            .await
            .expect("scheduler should finish after cursor enters node 1")
            .unwrap();
        assert!(res.is_ok());
        assert_eq!(buffer.total_bytes(), PCM_BYTES_PER_SEC * 48);
        assert!(recorded_calls.lock().unwrap().iter().any(|(_, t)| t == "n2"));
    }

    #[tokio::test]
    async fn scheduler_skips_divider_and_punctuation_only_nodes_without_failing() {
        let now = Arc::new(Mutex::new(1_000_000.0_f64));
        let recorded_calls = Arc::new(Mutex::new(Vec::new()));
        let provider = Arc::new(MockProvider {
            now,
            ticket_ttl_ms: 120_000.0,
            ticket_requests: Arc::new(AtomicUsize::new(0)),
            recorded_calls: Arc::clone(&recorded_calls),
            call_counts: Arc::new(Mutex::new(std::collections::HashMap::new())),
            behavior: Arc::new(|_ticket, _text, _count, emit| {
                emit(TtsStreamChunk::Audio(vec![1u8; PCM_BYTES_PER_SEC]))
            }),
        });
        let nodes = vec![
            "第一段。".to_owned(),
            "---".to_owned(),
            "===".to_owned(),
            "第二段。".to_owned(),
        ];
        let buffer = SharedPcmBuffer::new("owner-divider".into(), 1, nodes.len(), 1.0, MAX_PCM_BUFFER_BYTES);
        let cancelled = Arc::new(AtomicBool::new(false));
        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();

        let res = run_node_scheduler(
            provider,
            nodes,
            buffer.clone(),
            cancelled,
            SchedulerConfig {
                retry_backoffs_ms: [1, 1, 1, 1, 1],
                ticket_renew_lead_ms: TICKET_RENEW_LEAD_MS,
                ignore_prefetch_window: true,
            },
            ev_tx,
        )
        .await;
        assert!(res.is_ok());
        assert_eq!(buffer.total_bytes(), PCM_BYTES_PER_SEC * 2);
        let snap = buffer.snapshot(None);
        assert_eq!(snap.failed_nodes, 0);
        let called_texts: Vec<String> = recorded_calls
            .lock()
            .unwrap()
            .iter()
            .map(|(_, t)| t.clone())
            .collect();
        assert_eq!(called_texts, vec!["第一段。".to_owned(), "第二段。".to_owned()]);
    }
}
