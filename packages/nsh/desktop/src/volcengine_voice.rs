use std::collections::HashMap;
use std::io::Read;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use flate2::read::GzDecoder;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use url::Url;

use crate::bridge::perform_http_raw;
use crate::os::random_uuid;
use crate::relay::RelayTunnel;
use crate::store::SavedConnection;

#[derive(Clone)]
pub(crate) struct VoiceConnection {
    pub(crate) hub: SavedConnection,
    pub(crate) remote: Option<(String, HashMap<String, String>)>,
}

impl VoiceConnection {
    pub(crate) fn capture(hub: SavedConnection, args: &Value) -> Result<Self, String> {
        let remote = args.get("remoteTarget")
            .map(crate::resources::remote_headers_and_prefix)
            .transpose()?;
        if remote.is_some() && !args.get("expectedHost").is_some_and(Value::is_object) {
            return Err("scope_required".into());
        }
        Ok(Self { hub, remote })
    }

    pub(crate) fn route(&self, path: &str, headers: &mut HashMap<String, String>) -> String {
        if let Some((prefix, target)) = &self.remote {
            headers.extend(target.clone());
            format!("{prefix}{path}")
        } else {
            path.to_owned()
        }
    }
}

pub(crate) const VOLCENGINE_TTS_SAMPLE_RATE: u32 = 24_000;
pub(crate) const VOLCENGINE_TTS_STREAM_AUDIO_LIMIT: usize = 32 * 1024 * 1024;
pub(crate) const VOLCENGINE_MAX_FRAME_BYTES: usize = 1024 * 1024;
pub(crate) const ASR_PCM_SAMPLE_RATE: u32 = 16_000;
pub(crate) const ASR_MAX_BYTES: usize = 1_920_000;

const SPEECH_TICKET_PATH: &str = "/api/voice/session";
const VOLCENGINE_WS_HOST: &str = "openspeech.bytedance.com";
const VOLCENGINE_TTS_WS_PATH: &str = "/api/v3/tts/bidirection";
const VOLCENGINE_ASR_WS_PATH: &str = "/api/v3/sauc/bigmodel_async";

const ASR_AUTHORITY_KEYS: [&str; 10] = [
    "sttProvider",
    "configured",
    "sttApiKeyConfigured",
    "sttServerUrl",
    "sttModel",
    "sttLocalModel",
    "sttLanguage",
    "asrResourceId",
    "asrContext",
    "sttPluginRevision",
];

pub(crate) fn is_plugin_asr_provider(provider: &str) -> bool {
    let Some(rest) = provider.strip_prefix("plugin:") else {
        return false;
    };
    if rest.is_empty() || rest.len() > 121 {
        return false;
    }
    let mut bytes = rest.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !matches!(first, b'a'..=b'z' | b'0'..=b'9') {
        return false;
    }
    bytes.all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b':' | b'-'))
}

pub(crate) fn is_allowed_asr_provider(provider: &str) -> bool {
    matches!(provider, "local" | "openai-compatible" | "volcengine")
        || is_plugin_asr_provider(provider)
}

#[derive(Clone, Debug)]
pub(crate) struct VolcengineSpeechTicket {
    pub(crate) url: String,
    pub(crate) resource_id: String,
    pub(crate) expires_at_ms: f64,
}

#[derive(Clone, Debug)]
pub(crate) struct VolcengineTtsTicket {
    pub(crate) speech: VolcengineSpeechTicket,
    pub(crate) voice: String,
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) playback_rate: f64,
    pub(crate) pitch: f64,
    pub(crate) volume: f64,
}

#[derive(Clone, Debug)]
pub(crate) struct VolcengineAsrTicket {
    pub(crate) speech: VolcengineSpeechTicket,
    pub(crate) context: String,
}

pub(crate) fn now_unix_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn valid_jwt(token: &str) -> bool {
    if token.len() > 16_384 {
        return false;
    }
    let mut parts = token.split('.');
    let (Some(a), Some(b), Some(c), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    !a.is_empty()
        && !b.is_empty()
        && !c.is_empty()
        && [a, b, c]
            .into_iter()
            .all(|seg| seg.bytes().all(|ch| ch.is_ascii_alphanumeric() || ch == b'-' || ch == b'_'))
}

fn valid_identifier(s: &str, max_len: usize, allow_dot: bool) -> bool {
    !s.is_empty()
        && s.len() <= max_len
        && s.bytes().all(|ch| {
            ch.is_ascii_alphanumeric() || ch == b'-' || ch == b'_' || (allow_dot && ch == b'.')
        })
}

fn number_in_range(value: Option<&Value>, min: f64, max: f64) -> Option<f64> {
    let n = value?.as_f64()?;
    if n.is_finite() && n >= min && n <= max {
        Some(n)
    } else {
        None
    }
}

pub(crate) fn build_volcengine_ws_url(
    path: &str,
    app_id: &str,
    token: &str,
    resource_id: &str,
) -> Result<String, String> {
    let base = format!("wss://{VOLCENGINE_WS_HOST}{path}");
    let url = Url::parse_with_params(
        &base,
        &[
            ("api_app_key", app_id),
            ("api_access_key", &format!("Jwt; {token}")),
            ("api_resource_id", resource_id),
        ],
    )
    .map_err(|_| "invalid_speech_ticket_url".to_owned())?;
    Ok(url.into())
}

fn parse_speech_ticket(
    body: &Value,
    path: &str,
    now_ms: f64,
) -> Result<VolcengineSpeechTicket, String> {
    let obj = body
        .as_object()
        .ok_or_else(|| "invalid_speech_ticket".to_owned())?;
    if obj.get("transport").and_then(Value::as_str) != Some("volcengine-direct") {
        return Err("invalid_speech_ticket".to_owned());
    }
    let token = obj
        .get("token")
        .and_then(Value::as_str)
        .filter(|s| valid_jwt(s))
        .ok_or_else(|| "invalid_speech_ticket".to_owned())?;
    let app_id = obj
        .get("appId")
        .and_then(Value::as_str)
        .filter(|s| valid_identifier(s, 128, false))
        .ok_or_else(|| "invalid_speech_ticket".to_owned())?;
    let resource_id = obj
        .get("resourceId")
        .and_then(Value::as_str)
        .filter(|s| valid_identifier(s, 128, true))
        .ok_or_else(|| "invalid_speech_ticket".to_owned())?;
    let expires_at = number_in_range(obj.get("expiresAt"), now_ms + 5_000.0, now_ms + 360_000.0)
        .ok_or_else(|| "invalid_speech_ticket".to_owned())?;
    let url = build_volcengine_ws_url(path, app_id, token, resource_id)?;
    Ok(VolcengineSpeechTicket {
        url,
        resource_id: resource_id.to_owned(),
        expires_at_ms: expires_at,
    })
}

pub(crate) fn parse_tts_ticket(body: &Value, now_ms: f64) -> Result<VolcengineTtsTicket, String> {
    let speech = parse_speech_ticket(body, VOLCENGINE_TTS_WS_PATH, now_ms)?;
    let obj = body
        .as_object()
        .ok_or_else(|| "invalid_speech_ticket".to_owned())?;
    let voice = obj
        .get("voice")
        .and_then(Value::as_str)
        .filter(|s| valid_identifier(s, 200, false))
        .ok_or_else(|| "invalid_speech_ticket".to_owned())?;
    let speed = number_in_range(obj.get("speed"), 0.5, 2.0)
        .ok_or_else(|| "invalid_speech_ticket".to_owned())?;
    let playback_rate = number_in_range(obj.get("playbackRate"), 0.5, 2.0).unwrap_or(speed);
    let pitch = number_in_range(obj.get("pitch"), 0.5, 2.0)
        .ok_or_else(|| "invalid_speech_ticket".to_owned())?;
    let volume = number_in_range(obj.get("volume"), 0.0, 1.0)
        .ok_or_else(|| "invalid_speech_ticket".to_owned())?;
    Ok(VolcengineTtsTicket {
        speech,
        voice: voice.to_owned(),
        playback_rate,
        pitch,
        volume,
    })
}

pub(crate) fn parse_asr_ticket(body: &Value, now_ms: f64) -> Result<VolcengineAsrTicket, String> {
    let speech = parse_speech_ticket(body, VOLCENGINE_ASR_WS_PATH, now_ms)?;
    let obj = body
        .as_object()
        .ok_or_else(|| "invalid_speech_ticket".to_owned())?;
    let context = match obj.get("asrContext") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => {
            if s.encode_utf16().count() > 2000 || s.contains('\0') {
                return Err("invalid_speech_ticket".to_owned());
            }
            s.trim().to_owned()
        }
        _ => return Err("invalid_speech_ticket".to_owned()),
    };
    Ok(VolcengineAsrTicket { speech, context })
}

pub(crate) async fn request_volcengine_session(
    connection: &VoiceConnection,
    tunnel: Option<RelayTunnel>,
    kind: &str,
) -> Result<Option<Value>, String> {
    let body_bytes = serde_json::to_vec(&json!({ "kind": kind }))
        .map_err(|e| format!("encode_session_body: {e}"))?;
    let mut headers = HashMap::new();
    headers.insert("content-type".into(), "application/json".into());
    headers.insert("accept".into(), "application/json".into());

    let path = connection.route(SPEECH_TICKET_PATH, &mut headers);
    let (status, content_type, _, bytes) = perform_http_raw(
        &connection.hub,
        tunnel,
        &path,
        "POST",
        Some(body_bytes),
        headers,
        20,
    )
    .await?;

    if status == 404 {
        return Ok(None);
    }
    if status == 400 {
        let lower = String::from_utf8_lossy(&bytes).to_ascii_lowercase();
        if lower.contains("api key")
            || lower.contains("not configured")
            || lower.contains("server url")
            || lower.contains("select a server speech provider")
        {
            return Err("speech_not_configured".to_owned());
        }
    }
    if !(200..300).contains(&status) || bytes.len() > 65_536 {
        return Err(format!("speech_session_http_{status}"));
    }
    let ct = content_type.to_ascii_lowercase();
    if ct.contains("text/html") {
        return Ok(None);
    }
    if !ct.starts_with("application/json") {
        return Err("speech_session_invalid_mime".to_owned());
    }
    let body: Value =
        serde_json::from_slice(&bytes).map_err(|_| "speech_session_invalid_json".to_owned())?;
    if body.get("transport").and_then(Value::as_str) == Some("host") {
        return Ok(None);
    }
    Ok(Some(body))
}

pub(crate) async fn request_tts_ticket(
    connection: &VoiceConnection,
    tunnel: Option<RelayTunnel>,
) -> Result<Option<VolcengineTtsTicket>, String> {
    let Some(body) = request_volcengine_session(connection, tunnel, "tts").await? else {
        return Ok(None);
    };
    parse_tts_ticket(&body, now_unix_ms()).map(Some)
}

pub(crate) async fn request_asr_ticket(
    connection: &VoiceConnection,
    tunnel: Option<RelayTunnel>,
) -> Result<Option<VolcengineAsrTicket>, String> {
    let Some(body) = request_volcengine_session(connection, tunnel, "asr").await? else {
        return Ok(None);
    };
    parse_asr_ticket(&body, now_unix_ms()).map(Some)
}

pub(crate) fn gunzip_bounded(data: &[u8], limit: usize) -> Result<Vec<u8>, String> {
    let decoder = GzDecoder::new(data);
    let mut limited = decoder.take((limit as u64).saturating_add(1));
    let mut out = Vec::new();
    limited
        .read_to_end(&mut out)
        .map_err(|_| "volcengine_gunzip_failed".to_owned())?;
    if out.len() > limit {
        return Err("volcengine_frame_too_large".to_owned());
    }
    Ok(out)
}

// ---- Volcengine Bidirectional TTS Binary Protocol (mirrors ios/VolcengineTTS.swift) ----

pub(crate) fn encode_tts_frame(event: u32, session_id: &str, payload: &Value) -> Result<Vec<u8>, String> {
    let json_bytes = serde_json::to_vec(payload).map_err(|e| format!("tts_encode_json: {e}"))?;
    let mut frame = Vec::with_capacity(16 + session_id.len() + json_bytes.len());
    frame.extend_from_slice(&[0x11, 0x14, 0x10, 0x00]);
    frame.extend_from_slice(&event.to_be_bytes());
    if !session_id.is_empty() {
        let sid = session_id.as_bytes();
        frame.extend_from_slice(&(sid.len() as u32).to_be_bytes());
        frame.extend_from_slice(sid);
    }
    frame.extend_from_slice(&(json_bytes.len() as u32).to_be_bytes());
    frame.extend_from_slice(&json_bytes);
    Ok(frame)
}

pub(crate) fn decode_tts_frame(frame: &[u8]) -> Result<(u8, u32, String, Vec<u8>), String> {
    if frame.len() < 16 || frame.len() > VOLCENGINE_MAX_FRAME_BYTES {
        return Err("tts_frame_length".to_owned());
    }
    let version = frame[0] >> 4;
    let header_words = (frame[0] & 0x0f) as usize;
    let msg_type = frame[1] >> 4;
    let flags = frame[1] & 0x0f;
    if version != 1 || header_words == 0 || (msg_type != 9 && msg_type != 11) || (flags & 4) == 0 {
        return Err("tts_frame_header".to_owned());
    }
    let mut offset = header_words * 4 + if (flags & 1) == 0 { 0 } else { 4 };
    let read_u32 = |off: &mut usize| -> Result<u32, String> {
        if *off + 4 > frame.len() {
            return Err("tts_frame_truncated".to_owned());
        }
        let val = u32::from_be_bytes([frame[*off], frame[*off + 1], frame[*off + 2], frame[*off + 3]]);
        *off += 4;
        Ok(val)
    };
    let event = read_u32(&mut offset)?;
    let id_len = read_u32(&mut offset)? as usize;
    if id_len > 256 || offset + id_len > frame.len() {
        return Err("tts_frame_id".to_owned());
    }
    let id = std::str::from_utf8(&frame[offset..offset + id_len])
        .map_err(|_| "tts_frame_id_utf8".to_owned())?
        .to_owned();
    offset += id_len;
    let payload_len = read_u32(&mut offset)? as usize;
    if payload_len != frame.len().saturating_sub(offset) {
        return Err("tts_frame_payload_len".to_owned());
    }
    let raw_payload = &frame[offset..];
    let payload = match frame[2] & 0x0f {
        0 => raw_payload.to_vec(),
        1 => gunzip_bounded(raw_payload, VOLCENGINE_MAX_FRAME_BYTES)?,
        _ => return Err("tts_frame_compression".to_owned()),
    };
    Ok((msg_type, event, id, payload))
}

pub(crate) enum VolcengineTtsEvent {
    Audio(Vec<u8>),
    Subtitle(Value),
}

pub(crate) async fn stream_volcengine_tts<FEvent>(
    ticket: &VolcengineTtsTicket,
    text: &str,
    cancelled: &Arc<AtomicBool>,
    mut on_event: FEvent,
) -> Result<(), String>
where
    FEvent: FnMut(VolcengineTtsEvent) -> Result<(), String>,
{
    let (ws, _) = tokio::time::timeout(Duration::from_secs(20), connect_async(&ticket.speech.url))
        .await
        .map_err(|_| "volcengine_tts_connect_timeout".to_owned())?
        .map_err(|e| format!("volcengine_tts_connect: {e}"))?;

    let (mut sink, mut stream) = ws.split();
    let session_id = random_uuid();
    // Server synthesis is always 1.0x (speech_rate = 0); client engine applies real-time pitch-preserving rate.
    let speech_rate = 0i64;
    let mut audio_params = json!({
        "format": "pcm",
        "sample_rate": VOLCENGINE_TTS_SAMPLE_RATE,
        "speech_rate": speech_rate,
    });
    if matches!(
        ticket.speech.resource_id.as_str(),
        "seed-tts-2.0" | "seed-icl-2.0"
    ) && let Some(obj) = audio_params.as_object_mut()
    {
        obj.insert("enable_subtitle".into(), json!(true));
    }
    let mut req_params = json!({
        "speaker": ticket.voice,
        "audio_params": audio_params,
    });
    if ticket.speech.resource_id == "seed-tts-2.0"
        && ticket.voice == "zh_female_vv_uranus_bigtts"
        && let Some(obj) = req_params.as_object_mut()
    {
        let additions = json!({
            "context_texts": [
                "请用自然、温暖的对话语气朗读，根据文本内容表达恰当的情感，保持清晰自然的停顿与重音，避免夸张的播音腔。"
            ]
        });
        obj.insert("additions".into(), Value::String(additions.to_string()));
    }

    let send_frame = |event: u32, sid: &str, payload: &Value| -> Result<Message, String> {
        Ok(Message::Binary(encode_tts_frame(event, sid, payload)?.into()))
    };

    // StartConnection (event 1)
    sink.send(send_frame(1, "", &json!({}))?)
        .await
        .map_err(|_| "volcengine_tts_send_failed".to_owned())?;

    let mut expected: u32 = 50;
    let mut total_bytes: usize = 0;
    let mut subtitle_count: usize = 0;
    let mut subtitle_bytes: usize = 0;

    loop {
        if cancelled.load(Ordering::SeqCst) {
            let _ = sink.close().await;
            return Err("cancelled".to_owned());
        }
        let next = tokio::time::timeout(Duration::from_secs(60), stream.next())
            .await
            .map_err(|_| "volcengine_tts_timeout".to_owned())?;
        if cancelled.load(Ordering::SeqCst) {
            let _ = sink.close().await;
            return Err("cancelled".to_owned());
        }
        let Some(msg) = next else {
            return Err("volcengine_tts_closed".to_owned());
        };
        let bytes = match msg {
            Ok(Message::Binary(b)) => b,
            Ok(Message::Ping(p)) => {
                let _ = sink.send(Message::Pong(p)).await;
                continue;
            }
            Ok(Message::Pong(_)) => continue,
            Ok(Message::Close(_)) => return Err("volcengine_tts_closed".to_owned()),
            Ok(_) => return Err("volcengine_tts_unexpected_frame".to_owned()),
            Err(e) => return Err(format!("volcengine_tts_recv: {e}")),
        };

        let (msg_type, event, id, payload) = decode_tts_frame(&bytes)?;
        if event >= 100 && id != session_id {
            return Err("volcengine_tts_session_mismatch".to_owned());
        }

        match (expected, event) {
            (50, 50) => {
                expected = 150;
                let start_payload = json!({
                    "user": { "uid": "yuri" },
                    "namespace": "BidirectionalTTS",
                    "event": 100,
                    "req_params": req_params,
                });
                sink.send(send_frame(100, &session_id, &start_payload)?)
                    .await
                    .map_err(|_| "volcengine_tts_send_failed".to_owned())?;
            }
            (150, 150) => {
                expected = 152;
                let mut text_params = req_params.clone();
                if let Some(obj) = text_params.as_object_mut() {
                    obj.insert("text".into(), json!(text));
                }
                let task_payload = json!({
                    "user": { "uid": "yuri" },
                    "namespace": "BidirectionalTTS",
                    "event": 200,
                    "req_params": text_params,
                });
                sink.send(send_frame(200, &session_id, &task_payload)?)
                    .await
                    .map_err(|_| "volcengine_tts_send_failed".to_owned())?;
                sink.send(send_frame(102, &session_id, &json!({}))?)
                    .await
                    .map_err(|_| "volcengine_tts_send_failed".to_owned())?;
            }
            (152, 352) if msg_type == 11 => {
                if payload.len() > VOLCENGINE_TTS_STREAM_AUDIO_LIMIT.saturating_sub(total_bytes) {
                    return Err("volcengine_tts_limit".to_owned());
                }
                total_bytes += payload.len();
                if !payload.is_empty() {
                    on_event(VolcengineTtsEvent::Audio(payload))?;
                }
            }
            (152, 364) => {
                if subtitle_count < 1000
                    && payload.len() <= (512 * 1024usize).saturating_sub(subtitle_bytes)
                    && let Ok(parsed) = serde_json::from_slice::<Value>(&payload)
                    && let Some(sub_text) = parsed.get("text").and_then(Value::as_str)
                    && let Some(words_arr) = parsed.get("words").and_then(Value::as_array)
                {
                    let words: Vec<Value> = words_arr
                        .iter()
                        .filter_map(|w| {
                            let word = w.get("word")?.as_str()?;
                            let start = w.get("startTime")?;
                            let end = w.get("endTime")?;
                            Some(json!({
                                "word": word,
                                "startTime": start,
                                "endTime": end,
                            }))
                        })
                        .collect();
                    subtitle_count += 1;
                    subtitle_bytes += payload.len();
                    on_event(VolcengineTtsEvent::Subtitle(json!({
                        "text": sub_text,
                        "words": words,
                    })))?;
                }
            }
            (_, 350) | (_, 351) => {}
            (152, 152) => {
                let result: Value = serde_json::from_slice(&payload)
                    .map_err(|_| "volcengine_tts_invalid_finish".to_owned())?;
                if let Some(code) = result.get("status_code") {
                    let ok = code.as_i64().is_some_and(|c| c == 0 || c == 20_000_000);
                    if !ok {
                        return Err("volcengine_tts_failed".to_owned());
                    }
                }
                if !total_bytes.is_multiple_of(2) {
                    return Err("volcengine_tts_odd_pcm".to_owned());
                }
                if let Ok(finish_msg) = send_frame(2, "", &json!({})) {
                    let _ = sink.send(finish_msg).await;
                }
                let _ = sink.close().await;
                if total_bytes == 0 {
                    return Err("volcengine_tts_empty".to_owned());
                }
                return Ok(());
            }
            _ => {
                let _ = sink.close().await;
                return Err(format!("volcengine_tts_unexpected_event_{event}"));
            }
        }
    }
}

// ---- Volcengine SAUC ASR Binary Protocol (mirrors ios/VoiceRecognitionCore.swift) ----

pub(crate) fn encode_asr_frame(payload: &[u8], audio: bool, is_final: bool) -> Vec<u8> {
    let mut frame = Vec::with_capacity(8 + payload.len());
    let byte1 = (if audio { 0x20 } else { 0x10 }) | if is_final { 0x02 } else { 0x00 };
    let byte2 = if audio { 0x00 } else { 0x10 };
    frame.extend_from_slice(&[0x11, byte1, byte2, 0x00]);
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    frame
}

pub(crate) fn encode_asr_start_frame(context: &str) -> Result<Vec<u8>, String> {
    let mut request = json!({
        "model_name": "bigmodel",
        "result_type": "full",
        "enable_itn": true,
        "enable_punc": true,
        "enable_nonstream": true,
        "show_utterances": true,
    });
    if !context.is_empty()
        && let Some(obj) = request.as_object_mut()
    {
        let corpus = json!({
            "context_type": "dialog_ctx",
            "context_data": [{ "text": context }],
        });
        obj.insert("corpus".into(), json!({ "context": corpus.to_string() }));
    }
    let body = json!({
        "user": { "uid": "yuri" },
        "audio": {
            "format": "pcm",
            "codec": "raw",
            "rate": ASR_PCM_SAMPLE_RATE,
            "bits": 16,
            "channel": 1,
        },
        "request": request,
    });
    let payload = serde_json::to_vec(&body).map_err(|e| format!("asr_encode_start: {e}"))?;
    Ok(encode_asr_frame(&payload, false, false))
}

pub(crate) fn decode_asr_frame(frame: &[u8]) -> Result<(Option<String>, bool), String> {
    if frame.len() < 8 || frame.len() > VOLCENGINE_MAX_FRAME_BYTES {
        return Err("asr_frame_length".to_owned());
    }
    let version = frame[0] >> 4;
    let header_words = (frame[0] & 0x0f) as usize;
    let msg_type = frame[1] >> 4;
    let flags = frame[1] & 0x0f;
    if version != 1 || header_words == 0 || msg_type != 9 {
        return Err("asr_frame_header".to_owned());
    }
    let offset = header_words * 4
        + if (flags & 1) == 0 { 0 } else { 4 }
        + if (flags & 4) == 0 { 0 } else { 4 };
    if offset + 4 > frame.len() {
        return Err("asr_frame_truncated".to_owned());
    }
    let count = u32::from_be_bytes([
        frame[offset],
        frame[offset + 1],
        frame[offset + 2],
        frame[offset + 3],
    ]) as usize;
    if count != frame.len() - offset - 4 {
        return Err("asr_frame_payload_len".to_owned());
    }
    let raw_payload = &frame[offset + 4..];
    let payload = match frame[2] & 0x0f {
        0 => raw_payload.to_vec(),
        1 => gunzip_bounded(raw_payload, VOLCENGINE_MAX_FRAME_BYTES)?,
        _ => return Err("asr_frame_compression".to_owned()),
    };
    let body: Value =
        serde_json::from_slice(&payload).map_err(|_| "asr_frame_invalid_json".to_owned())?;
    if let Some(code) = body.get("code") {
        let code_ok = match code {
            Value::Number(n) => n
                .as_i64()
                .is_some_and(|c| matches!(c, 0 | 1000 | 20_000_000)),
            Value::String(s) => matches!(s.as_str(), "0" | "1000" | "20000000"),
            _ => false,
        };
        if !code_ok {
            return Err("asr_provider_error".to_owned());
        }
    }
    if let Some(result) = body.get("result")
        && !result.is_null()
        && !result.is_object()
    {
        return Err("asr_frame_invalid_result".to_owned());
    }
    let text = match body.get("result").and_then(|r| r.get("text")) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            if s.len() > 65_536 {
                return Err("asr_transcript_too_large".to_owned());
            }
            Some(s.clone())
        }
        _ => return Err("asr_frame_invalid_text".to_owned()),
    };
    Ok((text, (flags & 2) != 0))
}

// ---- WAV Builder + Authoritative ASR Settings Snapshot ----

pub(crate) fn build_wav_pcm16le(pcm: &[u8], sample_rate: u32) -> Result<Vec<u8>, String> {
    if !pcm.len().is_multiple_of(2) || pcm.len() > ASR_MAX_BYTES {
        return Err("voice_recognition_limit".to_owned());
    }
    let data_len = pcm.len() as u32;
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(data_len + 36).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.extend_from_slice(pcm);
    Ok(wav)
}

pub(crate) fn parse_asr_settings_authority(
    value: &Value,
    expected_provider: Option<&str>,
) -> Result<(String, Value), String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "invalid_voice_settings".to_owned())?;
    let provider = obj
        .get("sttProvider")
        .and_then(Value::as_str)
        .filter(|p| is_allowed_asr_provider(p))
        .ok_or_else(|| "invalid_voice_settings".to_owned())?;
    if let Some(expected) = expected_provider
        && provider != expected
    {
        return Err("settingsChanged".to_owned());
    }
    if provider == "volcengine" && obj.get("configured").and_then(Value::as_bool) != Some(true) {
        return Err("voice_recognition_unavailable".to_owned());
    }
    if provider == "openai-compatible"
        && obj
            .get("sttServerUrl")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
    {
        return Err("voice_recognition_unavailable".to_owned());
    }
    if is_plugin_asr_provider(provider)
        && let Some(providers) = obj.get("sttProviders").and_then(Value::as_array)
        && let Some(meta) = providers.iter().find(|entry| {
            entry.get("id").and_then(Value::as_str) == Some(provider)
        })
    {
        let available = meta.get("available").and_then(Value::as_bool).unwrap_or(true);
        let configured = meta.get("configured").and_then(Value::as_bool).unwrap_or(true);
        if !available || !configured {
            return Err("voice_recognition_unavailable".to_owned());
        }
    }
    let mut snapshot = serde_json::Map::new();
    for key in ASR_AUTHORITY_KEYS {
        snapshot.insert(
            key.to_owned(),
            obj.get(key).cloned().unwrap_or(Value::Null),
        );
    }
    Ok((provider.to_owned(), Value::Object(snapshot)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use std::io::Write;

    #[test]
    fn remote_voice_routes_settings_tickets_and_audio_to_the_captured_instance() {
        let hub: SavedConnection = serde_json::from_value(json!({
            "id": "hub", "label": "Hub", "url": "https://example.invalid", "token": "", "lastUsedAt": 0
        })).unwrap();
        let mut args = json!({"remoteTarget": {"hostId": "peer", "instanceId": "instance", "scopeGeneration": "generation"}});
        assert!(VoiceConnection::capture(hub.clone(), &args).is_err());
        args["expectedHost"] = json!({"hostID":"hub", "lease":"fixture"});
        let connection = VoiceConnection::capture(hub, &args).unwrap();
        for path in ["/api/voice/settings", SPEECH_TICKET_PATH, "/api/stt/transcribe", "/api/tts/speak"] {
            let mut headers = HashMap::new();
            assert_eq!(connection.route(path, &mut headers), format!("/api/hosts/peer{path}"));
            assert_eq!(headers["x-yuri-target-instance"], "instance");
            assert_eq!(headers["x-yuri-target-scope-generation"], "generation");
        }
    }

    #[test]
    fn parses_valid_tts_and_asr_tickets_and_rejects_expired_or_malformed() {
        let now = 1_700_000_000_000.0;
        let tts = parse_tts_ticket(
            &json!({
                "transport": "volcengine-direct",
                "token": "hdr.pay_1.sig-2",
                "appId": "app_123",
                "resourceId": "seed-tts-2.0",
                "expiresAt": now + 120_000.0,
                "voice": "zh_female_vv_uranus_bigtts",
                "speed": 1.0,
                "playbackRate": 1.25,
                "pitch": 1.0,
                "volume": 0.9,
            }),
            now,
        )
        .expect("valid tts ticket");
        assert!(tts.speech.url.starts_with("wss://openspeech.bytedance.com/api/v3/tts/bidirection?"));
        assert!(tts.speech.url.contains("api_app_key=app_123"));
        assert!(tts.speech.url.contains("api_resource_id=seed-tts-2.0"));
        assert!((tts.speech.expires_at_ms - (now + 120_000.0)).abs() < f64::EPSILON);
        assert!((tts.playback_rate - 1.25).abs() < f64::EPSILON);

        let asr = parse_asr_ticket(
            &json!({
                "transport": "volcengine-direct",
                "token": "a.b.c",
                "appId": "app_123",
                "resourceId": "volc.bigasr.sauc.duration",
                "expiresAt": now + 60_000.0,
                "asrContext": "  Yuri desktop  ",
            }),
            now,
        )
        .expect("valid asr ticket");
        assert!(asr.speech.url.starts_with("wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async?"));
        assert_eq!(asr.context, "Yuri desktop");

        // Expired ticket must fail.
        assert!(
            parse_asr_ticket(
                &json!({
                    "transport": "volcengine-direct",
                    "token": "a.b.c",
                    "appId": "app_123",
                    "resourceId": "volc.bigasr.sauc.duration",
                    "expiresAt": now + 1_000.0,
                }),
                now,
            )
            .is_err()
        );
    }

    #[test]
    fn tts_frame_encode_and_decode_roundtrip_raw_and_gzip() {
        let sid = "sess-1";
        let payload = json!({ "text": "你好", "words": [{ "word": "你好", "startTime": 0.0, "endTime": 0.4 }] });
        let raw_payload = serde_json::to_vec(&payload).unwrap();

        // Build a server event 364 raw frame (msg_type = 9, flags = 4, compression = 0)
        let mut frame = vec![0x11, (9 << 4) | 4, 0x10, 0x00];
        frame.extend_from_slice(&364u32.to_be_bytes());
        frame.extend_from_slice(&(sid.len() as u32).to_be_bytes());
        frame.extend_from_slice(sid.as_bytes());
        frame.extend_from_slice(&(raw_payload.len() as u32).to_be_bytes());
        frame.extend_from_slice(&raw_payload);

        let (mt, ev, decoded_sid, decoded_payload) = decode_tts_frame(&frame).unwrap();
        assert_eq!(mt, 9);
        assert_eq!(ev, 364);
        assert_eq!(decoded_sid, sid);
        assert_eq!(decoded_payload, raw_payload);

        // Gzip compressed frame (compression = 1)
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(&raw_payload).unwrap();
        let compressed = gz.finish().unwrap();
        let mut gz_frame = vec![0x11, (9 << 4) | 4, 0x11, 0x00];
        gz_frame.extend_from_slice(&364u32.to_be_bytes());
        gz_frame.extend_from_slice(&(sid.len() as u32).to_be_bytes());
        gz_frame.extend_from_slice(sid.as_bytes());
        gz_frame.extend_from_slice(&(compressed.len() as u32).to_be_bytes());
        gz_frame.extend_from_slice(&compressed);

        let (_, ev2, _, decoded_gz) = decode_tts_frame(&gz_frame).unwrap();
        assert_eq!(ev2, 364);
        assert_eq!(decoded_gz, raw_payload);
    }

    #[test]
    fn asr_frame_encode_and_decode_partial_and_final() {
        let start = encode_asr_start_frame("术语表").unwrap();
        assert_eq!(&start[0..4], &[0x11, 0x10, 0x10, 0x00]);
        let audio = encode_asr_frame(&[1, 2, 3, 4], true, false);
        assert_eq!(&audio[0..4], &[0x11, 0x20, 0x00, 0x00]);
        let final_audio = encode_asr_frame(&[], true, true);
        assert_eq!(&final_audio[0..4], &[0x11, 0x22, 0x00, 0x00]);

        let body = serde_json::to_vec(&json!({
            "code": 0,
            "result": { "text": "测试转写" }
        }))
        .unwrap();
        // Server response frame: version=1, hdr=1, msg_type=9, flags=2 (final), raw json
        let mut reply = vec![0x11, (9 << 4) | 2, 0x10, 0x00];
        reply.extend_from_slice(&(body.len() as u32).to_be_bytes());
        reply.extend_from_slice(&body);
        let (text, is_final) = decode_asr_frame(&reply).unwrap();
        assert_eq!(text.as_deref(), Some("测试转写"));
        assert!(is_final);
    }

    #[test]
    fn builds_valid_16khz_mono_wav_and_checks_asr_settings_authority() {
        let wav = build_wav_pcm16le(&[0, 1, 2, 3], 16_000).unwrap();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(wav.len(), 48);

        let (prov, snap) = parse_asr_settings_authority(
            &json!({
                "sttProvider": "volcengine",
                "configured": true,
                "asrResourceId": "volc.bigasr.sauc.duration",
            }),
            Some("volcengine"),
        )
        .unwrap();
        assert_eq!(prov, "volcengine");
        assert_eq!(snap.get("sttProvider").and_then(Value::as_str), Some("volcengine"));

        // Mismatched provider rejects with settingsChanged
        assert_eq!(
            parse_asr_settings_authority(
                &json!({ "sttProvider": "volcengine", "configured": true }),
                Some("local"),
            )
            .unwrap_err(),
            "settingsChanged"
        );
    }

    #[test]
    fn validates_plugin_asr_providers_and_tracks_plugin_revision() {
        assert!(is_plugin_asr_provider("plugin:opencode-plugin-asr:wetype"));
        assert!(is_plugin_asr_provider("plugin:opencode-plugin-asr:doubao"));
        assert!(!is_plugin_asr_provider("plugin:"));
        assert!(!is_plugin_asr_provider("plugin:BadUpper"));
        assert!(!is_plugin_asr_provider("plugin:bad space"));

        let (prov, snap) = parse_asr_settings_authority(
            &json!({
                "sttProvider": "plugin:opencode-plugin-asr:wetype",
                "sttPluginRevision": "rev-abc123",
                "sttProviders": [
                    {
                        "id": "plugin:opencode-plugin-asr:wetype",
                        "available": true,
                        "configured": true
                    }
                ]
            }),
            Some("plugin:opencode-plugin-asr:wetype"),
        )
        .unwrap();
        assert_eq!(prov, "plugin:opencode-plugin-asr:wetype");
        assert_eq!(
            snap.get("sttPluginRevision").and_then(Value::as_str),
            Some("rev-abc123")
        );

        assert_eq!(
            parse_asr_settings_authority(
                &json!({
                    "sttProvider": "plugin:opencode-plugin-asr:doubao",
                    "sttProviders": [
                        {
                            "id": "plugin:opencode-plugin-asr:doubao",
                            "available": true,
                            "configured": false
                        }
                    ]
                }),
                Some("plugin:opencode-plugin-asr:doubao"),
            )
            .unwrap_err(),
            "voice_recognition_unavailable"
        );
    }
}
