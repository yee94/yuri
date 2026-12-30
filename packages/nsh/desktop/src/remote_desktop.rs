use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Handle as TokioHandle;
use tokio::sync::{mpsc, watch};

use crate::os::app_data_dir;

const PREFS_FILE_NAME: &str = "remote-desktop.json";
const FRAME_TYPE_JSON: u8 = 0x01;
const FRAME_TYPE_JPEG: u8 = 0x02;
const FRAME_TYPE_VIDEO: u8 = 0x03;
const MAX_JSON_FRAME_BYTES: usize = 96 * 1024;
const MAX_JPEG_FRAME_BYTES: usize = 1024 * 1024;
const MAX_VIDEO_FRAME_BYTES: usize = 1024 * 1024;
const MAX_CLIPBOARD_BYTES: usize = 65_536;
pub(crate) mod clipboard;
const TICKET_BYTES: usize = 32;
const TICKET_TTL: Duration = Duration::from_secs(15);

pub const DIRECT_NONCE_C2H: [u8; 4] = *b"C2H\0";
pub const DIRECT_NONCE_H2C: [u8; 4] = *b"H2C\0";
pub const MAX_DIRECT_RECORD_BYTES: usize = 1024 * 1024 + 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisplayMode {
    Curtain,
    Blackout,
    Extend,
}

impl DisplayMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "curtain" => Some(Self::Curtain),
            "blackout" => Some(Self::Blackout),
            "extend" => Some(Self::Extend),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Curtain => "curtain",
            Self::Blackout => "blackout",
            Self::Extend => "extend",
        }
    }

    pub fn code(self) -> u8 {
        match self {
            Self::Curtain => 1,
            Self::Blackout => 2,
            Self::Extend => 3,
        }
    }
}

fn default_display_mode() -> String {
    DisplayMode::Curtain.as_str().to_owned()
}

fn default_lock_on_disconnect() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteDesktopPrefs {
    #[serde(default)]
    enabled: bool,
    #[serde(default = "default_display_mode", rename = "displayMode")]
    display_mode: String,
    #[serde(default = "default_lock_on_disconnect", rename = "lockOnDisconnect")]
    lock_on_disconnect: bool,
}

impl Default for RemoteDesktopPrefs {
    fn default() -> Self {
        Self {
            enabled: false,
            display_mode: default_display_mode(),
            lock_on_disconnect: default_lock_on_disconnect(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct RemoteDesktopTicket {
    pub port: u16,
    pub ticket: String,
}

#[derive(Debug, Clone)]
pub struct RemoteDesktopStatus {
    pub supported: bool,
    pub enabled: bool,
    pub screen_recording: &'static str,
    pub accessibility: bool,
    pub helper_available: bool,
    pub ready: bool,
    pub platform: &'static str,
    pub protocol_version: u8,
    pub virtual_display: bool,
    pub virtual_display_driver_missing: bool,
    pub display_mode: &'static str,
    pub lock_on_disconnect: bool,
}

impl RemoteDesktopStatus {
    pub fn to_json(&self) -> Value {
        json!({
            "supported": self.supported,
            "enabled": self.enabled,
            "screenRecording": self.screen_recording,
            "accessibility": self.accessibility,
            "helperAvailable": self.helper_available,
            "ready": self.ready,
            "platform": self.platform,
            "protocolVersion": self.protocol_version,
            "codecs": ["h264", "jpeg"],
            "virtualDisplay": self.virtual_display,
            "virtualDisplayDriverMissing": self.virtual_display_driver_missing,
            "displayMode": self.display_mode,
            "lockOnDisconnect": self.lock_on_disconnect,
        })
    }
}

// ---- Resolution Normalization Policy (CONTRACT.md §1) ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceKind {
    Desktop,
    Tablet,
    Phone,
}

impl DeviceKind {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw {
            Some("tablet") => Self::Tablet,
            Some("phone") => Self::Phone,
            _ => Self::Desktop,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QualityPreset {
    Auto,
    High,
    Saver,
}

impl QualityPreset {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw {
            Some("high") => Self::High,
            Some("saver") => Self::Saver,
            _ => Self::Auto,
        }
    }

    pub fn code(self) -> u8 {
        match self {
            Self::Auto => 0,
            Self::High => 1,
            Self::Saver => 2,
        }
    }

    pub fn max_pixel_budget(self) -> (u32, u32) {
        match self {
            Self::High => (3840, 2160),
            Self::Auto => (2560, 1440),
            Self::Saver => (1920, 1080),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NormalizedResolution {
    pub logical_w: u32,
    pub logical_h: u32,
    pub hi_dpi: bool,
    pub max_pixel_w: u32,
    pub max_pixel_h: u32,
}

fn clamp_even(value: u32, min: u32, max: u32) -> u32 {
    let clamped = value.clamp(min, max);
    let even = clamped & !1u32;
    if even < min {
        (min + 1) & !1u32
    } else {
        even
    }
}

/// Normalizes viewer viewport + deviceKind + quality preset into virtual display logical
/// dimensions, HiDPI flag, and maximum encoded pixel budget per CONTRACT.md §1.
pub fn normalize_remote_resolution(
    viewport_w: u32,
    viewport_h: u32,
    scale: f64,
    device_kind: DeviceKind,
    quality: QualityPreset,
) -> NormalizedResolution {
    let vw = viewport_w.clamp(200, 7680);
    let vh = viewport_h.clamp(200, 4320);
    let eff_scale = if scale.is_finite() {
        scale.clamp(1.0, 4.0)
    } else {
        1.0
    };
    let (budget_w, budget_h) = quality.max_pixel_budget();

    match device_kind {
        DeviceKind::Desktop => {
            let logical_w = clamp_even(vw, 1024, 3840);
            let logical_h = clamp_even(vh, 640, 2160);
            let hi_dpi = eff_scale >= 1.5 && logical_w <= 2560 && logical_h <= 1440;
            NormalizedResolution {
                logical_w,
                logical_h,
                hi_dpi,
                max_pixel_w: budget_w,
                max_pixel_h: budget_h,
            }
        }
        DeviceKind::Tablet => {
            let logical_w = clamp_even(vw, 1024, 2048);
            let logical_h = clamp_even(vh, 768, 1536);
            let hi_dpi = eff_scale >= 1.5;
            NormalizedResolution {
                logical_w,
                logical_h,
                hi_dpi,
                max_pixel_w: budget_w,
                max_pixel_h: budget_h,
            }
        }
        DeviceKind::Phone => {
            let landscape = vw >= vh;
            let short = vw.min(vh).max(1) as f64;
            let long = vw.max(vh) as f64;
            let (logical_w, logical_h, cap_w, cap_h) = if landscape {
                // Keep phone landscape in a crisp 16:10~16:9 widescreen desktop rectangle
                // (1280x720@2x = 2560x1440 exact HiDPI) so windows & typography stay large and sharp.
                let aspect = (long / short).clamp(1.45, 1.78);
                let h = 720u32;
                let w = clamp_even((f64::from(h) * aspect).round() as u32, 1080, 1280);
                let (cw, ch) = match quality {
                    QualityPreset::Saver => (1920u32, 1080u32),
                    QualityPreset::Auto | QualityPreset::High => (2560u32, 1440u32),
                };
                (w, h, cw, ch)
            } else {
                // Keep phone portrait wide enough for desktop apps (800x1280@2x = 1600x2560 exact HiDPI)
                // without extreme vertical stretching or fractional downscale blur.
                let aspect = (long / short).clamp(1.30, 1.60);
                let w = 800u32;
                let h = clamp_even((f64::from(w) * aspect).round() as u32, 1080, 1280);
                let (cw, ch) = match quality {
                    QualityPreset::Saver => (1080u32, 1920u32),
                    QualityPreset::Auto | QualityPreset::High => (1600u32, 2560u32),
                };
                (w, h, cw, ch)
            };
            let hi_dpi = eff_scale >= 1.5;
            NormalizedResolution {
                logical_w,
                logical_h,
                hi_dpi,
                max_pixel_w: cap_w,
                max_pixel_h: cap_h,
            }
        }
    }
}

// ---- E2EE LAN Direct Record Cipher (CONTRACT.md §2.6) ----

pub struct DirectCipher {
    key: LessSafeKey,
    tx_dir: [u8; 4],
    rx_dir: [u8; 4],
    tx_counter: u64,
    rx_last_counter: u64,
}

impl DirectCipher {
    pub fn new(raw_key: &[u8; 32], is_host: bool) -> Result<Self, String> {
        let unbound = UnboundKey::new(&AES_256_GCM, raw_key).map_err(|_| "direct_key_failed".to_owned())?;
        let (tx_dir, rx_dir) = if is_host {
            (DIRECT_NONCE_H2C, DIRECT_NONCE_C2H)
        } else {
            (DIRECT_NONCE_C2H, DIRECT_NONCE_H2C)
        };
        Ok(Self {
            key: LessSafeKey::new(unbound),
            tx_dir,
            rx_dir,
            tx_counter: 0,
            rx_last_counter: 0,
        })
    }

    pub fn seal_record(&mut self, kind: u8, body: &[u8]) -> Result<Vec<u8>, String> {
        if body.len() > MAX_VIDEO_FRAME_BYTES {
            return Err("direct_frame_too_large".to_owned());
        }
        self.tx_counter = self.tx_counter.checked_add(1).ok_or("direct_counter_overflow")?;
        let mut nonce_bytes = [0u8; 12];
        nonce_bytes[..4].copy_from_slice(&self.tx_dir);
        nonce_bytes[4..].copy_from_slice(&self.tx_counter.to_be_bytes());

        let mut in_out = Vec::with_capacity(1 + body.len() + 16);
        in_out.push(kind);
        in_out.extend_from_slice(body);
        self.key
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce_bytes),
                Aad::empty(),
                &mut in_out,
            )
            .map_err(|_| "direct_encrypt_failed".to_owned())?;

        let record_len = 12 + in_out.len();
        if record_len > MAX_DIRECT_RECORD_BYTES {
            return Err("direct_record_too_large".to_owned());
        }
        let mut wire = Vec::with_capacity(4 + record_len);
        wire.extend_from_slice(&(record_len as u32).to_be_bytes());
        wire.extend_from_slice(&nonce_bytes);
        wire.extend_from_slice(&in_out);
        Ok(wire)
    }

    pub fn open_record(&mut self, nonce_and_ct: &[u8]) -> Result<(u8, Vec<u8>), String> {
        if nonce_and_ct.len() < 12 + 1 + 16 || nonce_and_ct.len() > MAX_DIRECT_RECORD_BYTES {
            return Err("direct_invalid_record".to_owned());
        }
        if nonce_and_ct[..4] != self.rx_dir {
            return Err("direct_wrong_direction".to_owned());
        }
        let mut counter_bytes = [0u8; 8];
        counter_bytes.copy_from_slice(&nonce_and_ct[4..12]);
        let counter = u64::from_be_bytes(counter_bytes);
        if counter <= self.rx_last_counter {
            return Err("direct_replay_rejected".to_owned());
        }
        let mut nonce_bytes = [0u8; 12];
        nonce_bytes.copy_from_slice(&nonce_and_ct[..12]);
        let mut buf = nonce_and_ct[12..].to_vec();
        let plaintext = self
            .key
            .open_in_place(Nonce::assume_unique_for_key(nonce_bytes), Aad::empty(), &mut buf)
            .map_err(|_| "direct_decrypt_failed".to_owned())?;
        if plaintext.is_empty() {
            return Err("direct_empty_payload".to_owned());
        }
        self.rx_last_counter = counter;
        let kind = plaintext[0];
        let body = plaintext[1..].to_vec();
        Ok((kind, body))
    }
}

pub async fn write_direct_record<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    cipher: &mut DirectCipher,
    kind: u8,
    body: &[u8],
) -> std::io::Result<()> {
    let wire = cipher
        .seal_record(kind, body)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    writer.write_all(&wire).await?;
    writer.flush().await
}

pub async fn read_direct_record<R: AsyncReadExt + Unpin>(
    reader: &mut R,
    cipher: &mut DirectCipher,
) -> std::io::Result<Option<(u8, Vec<u8>)>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let len = u32::from_be_bytes(len_buf) as usize;
    if !(29..=MAX_DIRECT_RECORD_BYTES).contains(&len) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "direct_record_bounds",
        ));
    }
    let mut record = vec![0u8; len];
    reader.read_exact(&mut record).await?;
    cipher
        .open_record(&record)
        .map(Some)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
}

pub fn decode_hex_16(hex: &str) -> Option<[u8; 16]> {
    if hex.len() != 32 {
        return None;
    }
    let mut out = [0u8; 16];
    let bytes = hex.as_bytes();
    for i in 0..16 {
        let hi = hex_nibble(bytes[i * 2])?;
        let lo = hex_nibble(bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

struct PendingTicket {
    secret: [u8; TICKET_BYTES],
    expires_at: Instant,
}

struct ActiveSessionSlot {
    cancel: watch::Sender<bool>,
    lock_on_disconnect: watch::Sender<bool>,
}

struct HostState {
    enabled: bool,
    blocked: bool,
    display_mode: DisplayMode,
    lock_on_disconnect: bool,
    pending_ticket: Option<PendingTicket>,
    active: Option<ActiveSessionSlot>,
    port: u16,
    state_listener: Option<Arc<dyn Fn(bool, bool) + Send + Sync + 'static>>,
}

pub struct RemoteDesktopHost {
    prefs_path: PathBuf,
    state: Arc<Mutex<HostState>>,
}

fn read_prefs(path: &PathBuf) -> RemoteDesktopPrefs {
    let Ok(raw) = fs::read_to_string(path) else {
        return RemoteDesktopPrefs::default();
    };
    serde_json::from_str::<RemoteDesktopPrefs>(&raw).unwrap_or_default()
}

fn write_prefs_atomic(path: &PathBuf, prefs: &RemoteDesktopPrefs) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("prefs_dir_failed: {e}"))?;
    }
    let body = serde_json::to_string_pretty(prefs).map_err(|e| format!("prefs_encode_failed: {e}"))?;
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    fs::write(&tmp, body).map_err(|e| format!("prefs_write_failed: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| format!("prefs_rename_failed: {e}"))
}

fn generate_random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; N];
    rng.fill(&mut buf).map_err(|_| "random_failed".to_owned())?;
    Ok(buf)
}

fn generate_ticket_bytes() -> Result<[u8; TICKET_BYTES], String> {
    generate_random_bytes::<TICKET_BYTES>()
}

fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn navigation_key_code(name: &str) -> Option<u16> {
    match name {
        "Enter" => Some(36),
        "Tab" => Some(48),
        "Backspace" => Some(51),
        "Escape" => Some(53),
        "ArrowLeft" => Some(123),
        "ArrowRight" => Some(124),
        "ArrowDown" => Some(125),
        "ArrowUp" => Some(126),
        "Delete" => Some(117),
        "Home" => Some(115),
        "End" => Some(119),
        "PageUp" => Some(116),
        "PageDown" => Some(121),
        _ => None,
    }
}

#[cfg(target_os = "windows")]
fn navigation_key_code_for_host(name: &str) -> Option<u16> {
    navigation_key_code(name)?;
    w3c_code_to_windows_vk(name)
}

#[cfg(not(target_os = "windows"))]
fn navigation_key_code_for_host(name: &str) -> Option<u16> {
    navigation_key_code(name)
}

pub fn w3c_code_to_macos_keycode(code: &str) -> Option<u16> {
    match code {
        "KeyA" => Some(0),
        "KeyS" => Some(1),
        "KeyD" => Some(2),
        "KeyF" => Some(3),
        "KeyH" => Some(4),
        "KeyG" => Some(5),
        "KeyZ" => Some(6),
        "KeyX" => Some(7),
        "KeyC" => Some(8),
        "KeyV" => Some(9),
        "KeyB" => Some(11),
        "KeyQ" => Some(12),
        "KeyW" => Some(13),
        "KeyE" => Some(14),
        "KeyR" => Some(15),
        "KeyY" => Some(16),
        "KeyT" => Some(17),
        "Digit1" => Some(18),
        "Digit2" => Some(19),
        "Digit3" => Some(20),
        "Digit4" => Some(21),
        "Digit6" => Some(22),
        "Digit5" => Some(23),
        "Equal" => Some(24),
        "Digit9" => Some(25),
        "Digit7" => Some(26),
        "Minus" => Some(27),
        "Digit8" => Some(28),
        "Digit0" => Some(29),
        "BracketRight" => Some(30),
        "KeyO" => Some(31),
        "KeyU" => Some(32),
        "BracketLeft" => Some(33),
        "KeyI" => Some(34),
        "KeyP" => Some(35),
        "Enter" => Some(36),
        "KeyL" => Some(37),
        "KeyJ" => Some(38),
        "Quote" => Some(39),
        "KeyK" => Some(40),
        "Semicolon" => Some(41),
        "Backslash" => Some(42),
        "Comma" => Some(43),
        "Slash" => Some(44),
        "KeyN" => Some(45),
        "KeyM" => Some(46),
        "Period" => Some(47),
        "Tab" => Some(48),
        "Space" => Some(49),
        "Backquote" => Some(50),
        "Backspace" => Some(51),
        "Escape" => Some(53),
        "MetaRight" => Some(54),
        "MetaLeft" => Some(55),
        "ShiftLeft" => Some(56),
        "CapsLock" => Some(57),
        "AltLeft" => Some(58),
        "ControlLeft" => Some(59),
        "ShiftRight" => Some(60),
        "AltRight" => Some(61),
        "ControlRight" => Some(62),
        "NumpadDecimal" => Some(65),
        "NumpadMultiply" => Some(67),
        "NumpadAdd" => Some(69),
        "NumpadDivide" => Some(75),
        "NumpadEnter" => Some(76),
        "NumpadSubtract" => Some(78),
        "Numpad0" => Some(82),
        "Numpad1" => Some(83),
        "Numpad2" => Some(84),
        "Numpad3" => Some(85),
        "Numpad4" => Some(86),
        "Numpad5" => Some(87),
        "Numpad6" => Some(88),
        "Numpad7" => Some(89),
        "Numpad8" => Some(91),
        "Numpad9" => Some(92),
        "F5" => Some(96),
        "F6" => Some(97),
        "F7" => Some(98),
        "F3" => Some(99),
        "F8" => Some(100),
        "F9" => Some(101),
        "F11" => Some(103),
        "F10" => Some(109),
        "F12" => Some(111),
        "Insert" => Some(114),
        "Home" => Some(115),
        "PageUp" => Some(116),
        "Delete" => Some(117),
        "F4" => Some(118),
        "End" => Some(119),
        "F2" => Some(120),
        "PageDown" => Some(121),
        "F1" => Some(122),
        "ArrowLeft" => Some(123),
        "ArrowRight" => Some(124),
        "ArrowDown" => Some(125),
        "ArrowUp" => Some(126),
        _ => None,
    }
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub fn w3c_code_to_windows_vk(code: &str) -> Option<u16> {
    match code {
        "KeyA" => Some(0x41),
        "KeyB" => Some(0x42),
        "KeyC" => Some(0x43),
        "KeyD" => Some(0x44),
        "KeyE" => Some(0x45),
        "KeyF" => Some(0x46),
        "KeyG" => Some(0x47),
        "KeyH" => Some(0x48),
        "KeyI" => Some(0x49),
        "KeyJ" => Some(0x4A),
        "KeyK" => Some(0x4B),
        "KeyL" => Some(0x4C),
        "KeyM" => Some(0x4D),
        "KeyN" => Some(0x4E),
        "KeyO" => Some(0x4F),
        "KeyP" => Some(0x50),
        "KeyQ" => Some(0x51),
        "KeyR" => Some(0x52),
        "KeyS" => Some(0x53),
        "KeyT" => Some(0x54),
        "KeyU" => Some(0x55),
        "KeyV" => Some(0x56),
        "KeyW" => Some(0x57),
        "KeyX" => Some(0x58),
        "KeyY" => Some(0x59),
        "KeyZ" => Some(0x5A),
        "Digit0" => Some(0x30),
        "Digit1" => Some(0x31),
        "Digit2" => Some(0x32),
        "Digit3" => Some(0x33),
        "Digit4" => Some(0x34),
        "Digit5" => Some(0x35),
        "Digit6" => Some(0x36),
        "Digit7" => Some(0x37),
        "Digit8" => Some(0x38),
        "Digit9" => Some(0x39),
        "F1" => Some(0x70),
        "F2" => Some(0x71),
        "F3" => Some(0x72),
        "F4" => Some(0x73),
        "F5" => Some(0x74),
        "F6" => Some(0x75),
        "F7" => Some(0x76),
        "F8" => Some(0x77),
        "F9" => Some(0x78),
        "F10" => Some(0x79),
        "F11" => Some(0x7A),
        "F12" => Some(0x7B),
        "Enter" | "NumpadEnter" => Some(0x0D),
        "Escape" => Some(0x1B),
        "Backspace" => Some(0x08),
        "Tab" => Some(0x09),
        "Space" => Some(0x20),
        "Minus" => Some(0xBD),
        "Equal" => Some(0xBB),
        "BracketLeft" => Some(0xDB),
        "BracketRight" => Some(0xDD),
        "Backslash" => Some(0xDC),
        "Semicolon" => Some(0xBA),
        "Quote" => Some(0xDE),
        "Backquote" => Some(0xC0),
        "Comma" => Some(0xBC),
        "Period" => Some(0xBE),
        "Slash" => Some(0xBF),
        "ArrowLeft" => Some(0x25),
        "ArrowUp" => Some(0x26),
        "ArrowRight" => Some(0x27),
        "ArrowDown" => Some(0x28),
        "Home" => Some(0x24),
        "End" => Some(0x23),
        "PageUp" => Some(0x21),
        "PageDown" => Some(0x22),
        "Delete" => Some(0x2E),
        "Insert" => Some(0x2D),
        "CapsLock" => Some(0x14),
        "ShiftLeft" => Some(0xA0),
        "ShiftRight" => Some(0xA1),
        "ControlLeft" => Some(0xA2),
        "ControlRight" => Some(0xA3),
        "AltLeft" => Some(0xA4),
        "AltRight" => Some(0xA5),
        "MetaLeft" => Some(0x5B),
        "MetaRight" => Some(0x5C),
        "Numpad0" => Some(0x60),
        "Numpad1" => Some(0x61),
        "Numpad2" => Some(0x62),
        "Numpad3" => Some(0x63),
        "Numpad4" => Some(0x64),
        "Numpad5" => Some(0x65),
        "Numpad6" => Some(0x66),
        "Numpad7" => Some(0x67),
        "Numpad8" => Some(0x68),
        "Numpad9" => Some(0x69),
        "NumpadMultiply" => Some(0x6A),
        "NumpadAdd" => Some(0x6B),
        "NumpadSubtract" => Some(0x6D),
        "NumpadDecimal" => Some(0x6E),
        "NumpadDivide" => Some(0x6F),
        _ => None,
    }
}

fn w3c_code_for_host(code: &str) -> Option<u16> {
    #[cfg(target_os = "windows")]
    {
        w3c_code_to_windows_vk(code)
    }
    #[cfg(not(target_os = "windows"))]
    {
        w3c_code_to_macos_keycode(code)
    }
}

fn pointer_action_code(action: &str) -> Option<u32> {
    match action {
        "move" => Some(0),
        "down" => Some(1),
        "up" => Some(2),
        "click" => Some(3),
        "right" => Some(4),
        _ => None,
    }
}

// ---- Platform Backend Abstraction ----

// One budget spans the native callback, the session loop and both network writers.
// Control messages and the single ACK-gated JPEG do not consume video capacity.
#[derive(Debug, Default)]
struct VideoFlow {
    pending: usize,
    pending_since: Option<Instant>,
    discard: bool,
    need_key: bool,
}

#[derive(Debug)]
struct QueuedVideo {
    bytes: Vec<u8>,
    queued: Instant,
    flow: Arc<Mutex<VideoFlow>>,
    events: mpsc::UnboundedSender<platform_rd::NativeEvent>,
}

impl QueuedVideo {
    fn admit(
        bytes: &[u8],
        flow: &Arc<Mutex<VideoFlow>>,
        events: &mpsc::UnboundedSender<platform_rd::NativeEvent>,
    ) -> Option<Self> {
        let mut state = flow.lock().unwrap_or_else(|e| e.into_inner());
        if state.pending >= 3 {
            state.discard = true;
        }
        if state.discard || (state.need_key && !bytes.get(4).is_some_and(|flags| flags & 1 != 0)) {
            let idle = state.pending == 0;
            drop(state);
            if idle {
                let _ = events.send(platform_rd::NativeEvent::VideoPending(false, 0.1));
            }
            return None;
        }
        let was_idle = state.pending == 0;
        state.pending += 1;
        state.need_key = false;
        if was_idle {
            state.pending_since = Some(Instant::now());
        }
        drop(state);
        if was_idle {
            let _ = events.send(platform_rd::NativeEvent::VideoPending(true, 0.0));
        }
        Some(Self { bytes: bytes.to_vec(), queued: Instant::now(), flow: flow.clone(), events: events.clone() })
    }

    fn current(&self) -> bool {
        let mut state = self.flow.lock().unwrap_or_else(|e| e.into_inner());
        if self.queued.elapsed() > Duration::from_millis(150) {
            state.discard = true;
        }
        !state.discard
    }
}

impl Drop for QueuedVideo {
    fn drop(&mut self) {
        let mut state = self.flow.lock().unwrap_or_else(|e| e.into_inner());
        state.pending -= 1;
        if state.pending == 0 {
            let delay = state
                .pending_since
                .take()
                .map_or(0.0, |t| t.elapsed().as_secs_f64());
            if state.discard {
                state.discard = false;
                state.need_key = true;
                drop(state);
                let _ = self.events.send(platform_rd::NativeEvent::VideoPending(false, delay.max(0.1)));
                let _ = self.events.send(platform_rd::NativeEvent::Refresh);
            } else {
                drop(state);
                let _ = self.events.send(platform_rd::NativeEvent::VideoPending(false, delay));
            }
        }
    }
}

enum Outbound {
    Json(Vec<u8>),
    Jpeg(Vec<u8>),
    Video(QueuedVideo),
}

impl Outbound {
    fn frame(&self) -> Option<(u8, &[u8])> {
        match self {
            Self::Json(bytes) => Some((FRAME_TYPE_JSON, bytes)),
            Self::Jpeg(bytes) => Some((FRAME_TYPE_JPEG, bytes)),
            Self::Video(frame) if frame.current() => Some((FRAME_TYPE_VIDEO, &frame.bytes)),
            Self::Video(_) => None,
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod platform_rd {
    use std::ffi::{CStr, c_char, c_void};
    use std::slice;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::sync::mpsc;

    #[derive(Debug)]
    pub enum NativeEvent {
        Ready {
            width: u32,
            height: u32,
            logical_width: u32,
            logical_height: u32,
            scale_factor: f64,
            codec: u8,
            virtual_display: bool,
        },
        Frame(Vec<u8>),
        Video(super::QueuedVideo),
        VideoPending(bool, f64),
        Refresh,
        Ended(String),
    }

    pub struct StartOptions {
        pub zoomed: bool,
        pub virtual_display_mode: u8,
        pub prefer_h264: bool,
        pub cursor_mode: u8,
        pub quality_preset: u8,
        pub logical_w: u32,
        pub logical_h: u32,
        pub hi_dpi: bool,
        pub max_pixel_w: u32,
        pub max_pixel_h: u32,
    }

    unsafe extern "C" {
        fn yuri_rd_check_permissions(out_screen: *mut u8, out_accessibility: *mut u8);
        fn yuri_rd_has_virtual_display_driver() -> u8;
        fn yuri_rd_request_permission(kind: u32);
        fn yuri_rd_local_ipv4_addrs(out_len: *mut usize) -> *mut u8;
        fn yuri_rd_clipboard_get(out_len: *mut usize) -> *mut u8;
        fn yuri_rd_clipboard_set(utf8: *const u8, len: usize) -> bool;
        fn yuri_rd_free_bytes(ptr: *mut c_void);

        fn yuri_rd_session_start(
            zoomed: u8,
            use_virtual_display: u8,
            prefer_h264: u8,
            cursor_mode: u8,
            quality_preset: u8,
            logical_w: u32,
            logical_h: u32,
            hi_dpi: u8,
            max_pixel_w: u32,
            max_pixel_h: u32,
            ready_cb: extern "C" fn(*mut c_void, u32, u32, u32, u32, f64, u8, u8),
            frame_cb: extern "C" fn(*mut c_void, *const u8, usize),
            video_cb: extern "C" fn(*mut c_void, *const u8, usize),
            ended_cb: extern "C" fn(*mut c_void, *const c_char),
            user_data: *mut c_void,
        ) -> *mut c_void;
        fn yuri_rd_session_begin_streaming(handle: *mut c_void, use_h264: u8);
        fn yuri_rd_session_configure_v2(
            handle: *mut c_void,
            prefer_h264: u8,
            cursor_mode: u8,
            quality_preset: u8,
            logical_w: u32,
            logical_h: u32,
            hi_dpi: u8,
            max_pixel_w: u32,
            max_pixel_h: u32,
        );
        fn yuri_rd_session_resize(
            handle: *mut c_void,
            logical_w: u32,
            logical_h: u32,
            hi_dpi: u8,
            max_pixel_w: u32,
            max_pixel_h: u32,
        );
        fn yuri_rd_session_set_cursor_mode(handle: *mut c_void, cursor_mode: u8);
        fn yuri_rd_session_set_quality(
            handle: *mut c_void,
            quality_preset: u8,
            max_pixel_w: u32,
            max_pixel_h: u32,
        );
        fn yuri_rd_session_set_video_pending(handle: *mut c_void, pending: u8, delay: f64);
        fn yuri_rd_session_set_relay_video(handle: *mut c_void, relay: u8);
        fn yuri_rd_session_set_lock_on_disconnect(handle: *mut c_void, enabled: u8);
        fn yuri_rd_session_force_keyframe(handle: *mut c_void);
        fn yuri_rd_session_set_zoomed(handle: *mut c_void, zoomed: u8);
        fn yuri_rd_session_ack(handle: *mut c_void, rtt_ms: f64);
        fn yuri_rd_session_inject_pointer(
            handle: *mut c_void,
            action: u32,
            x: f64,
            y: f64,
            button: u8,
            modifiers: u8,
        );
        fn yuri_rd_session_inject_scroll(
            handle: *mut c_void,
            dx: f64,
            dy: f64,
            has_pos: u8,
            x: f64,
            y: f64,
            modifiers: u8,
        );
        fn yuri_rd_session_inject_key(handle: *mut c_void, key_code: u16);
        fn yuri_rd_session_inject_key_event(
            handle: *mut c_void,
            down: u8,
            key_code: u16,
            modifiers: u8,
            repeat: u8,
        );
        fn yuri_rd_session_inject_text(handle: *mut c_void, utf16: *const u16, len: usize);
        fn yuri_rd_session_inject_release(handle: *mut c_void);
        fn yuri_rd_session_stop(handle: *mut c_void);
    }

    pub const SUPPORTED: bool = true;

    #[cfg(target_os = "macos")]
    pub const PLATFORM_NAME: &str = "macos";
    #[cfg(target_os = "windows")]
    pub const PLATFORM_NAME: &str = "windows";

    pub fn check_permissions() -> (bool, bool) {
        let mut screen = 0u8;
        let mut acc = 0u8;
        unsafe {
            yuri_rd_check_permissions(&mut screen, &mut acc);
        }
        (screen != 0, acc != 0)
    }

    pub fn has_virtual_display_driver() -> bool {
        unsafe { yuri_rd_has_virtual_display_driver() != 0 }
    }

    pub fn request_permission(kind: &str) -> Result<(), &'static str> {
        match kind {
            "screen" => {
                unsafe { yuri_rd_request_permission(0) };
                Ok(())
            }
            "accessibility" => {
                unsafe { yuri_rd_request_permission(1) };
                Ok(())
            }
            _ => Err("invalid_permission"),
        }
    }

    pub fn local_ipv4_addrs() -> Vec<String> {
        let mut len = 0usize;
        let ptr = unsafe { yuri_rd_local_ipv4_addrs(&mut len) };
        if ptr.is_null() || len == 0 {
            return Vec::new();
        }
        let text = unsafe {
            let bytes = slice::from_raw_parts(ptr, len);
            let s = String::from_utf8_lossy(bytes).into_owned();
            yuri_rd_free_bytes(ptr as *mut c_void);
            s
        };
        text.lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect()
    }

    pub fn clipboard_get() -> Option<String> {
        let mut len = 0usize;
        let ptr = unsafe { yuri_rd_clipboard_get(&mut len) };
        if ptr.is_null() || len == 0 {
            return None;
        }
        let text = unsafe {
            let bytes = slice::from_raw_parts(ptr, len.min(super::MAX_CLIPBOARD_BYTES));
            let s = String::from_utf8_lossy(bytes).into_owned();
            yuri_rd_free_bytes(ptr as *mut c_void);
            s
        };
        Some(text)
    }

    pub fn clipboard_set(text: &str) -> bool {
        let bytes = text.as_bytes();
        if bytes.len() > super::MAX_CLIPBOARD_BYTES {
            return false;
        }
        unsafe { yuri_rd_clipboard_set(bytes.as_ptr(), bytes.len()) }
    }

    struct CallbackContext {
        tx: mpsc::UnboundedSender<NativeEvent>,
        video: Arc<std::sync::Mutex<super::VideoFlow>>,
        closed: AtomicBool,
    }

    extern "C" fn on_ready(
        user_data: *mut c_void,
        width: u32,
        height: u32,
        logical_width: u32,
        logical_height: u32,
        scale_factor: f64,
        codec: u8,
        virtual_display: u8,
    ) {
        if user_data.is_null() {
            return;
        }
        let ctx = unsafe { &*(user_data as *const CallbackContext) };
        if ctx.closed.load(Ordering::Acquire) {
            return;
        }
        let _ = ctx.tx.send(NativeEvent::Ready {
            width,
            height,
            logical_width,
            logical_height,
            scale_factor,
            codec,
            virtual_display: virtual_display != 0,
        });
    }

    extern "C" fn on_frame(user_data: *mut c_void, bytes: *const u8, len: usize) {
        if user_data.is_null() || bytes.is_null() || len == 0 || len > super::MAX_JPEG_FRAME_BYTES {
            return;
        }
        let ctx = unsafe { &*(user_data as *const CallbackContext) };
        if ctx.closed.load(Ordering::Acquire) {
            return;
        }
        let frame = unsafe { slice::from_raw_parts(bytes, len) }.to_vec();
        let _ = ctx.tx.send(NativeEvent::Frame(frame));
    }

    extern "C" fn on_video(user_data: *mut c_void, bytes: *const u8, len: usize) {
        if user_data.is_null() || bytes.is_null() || len == 0 || len > super::MAX_VIDEO_FRAME_BYTES {
            return;
        }
        let ctx = unsafe { &*(user_data as *const CallbackContext) };
        if ctx.closed.load(Ordering::Acquire) {
            return;
        }
        let bytes = unsafe { slice::from_raw_parts(bytes, len) };
        if let Some(frame) = super::QueuedVideo::admit(bytes, &ctx.video, &ctx.tx) {
            let _ = ctx.tx.send(NativeEvent::Video(frame));
        }
    }

    extern "C" fn on_ended(user_data: *mut c_void, code: *const c_char) {
        if user_data.is_null() {
            return;
        }
        let ctx = unsafe { &*(user_data as *const CallbackContext) };
        if ctx.closed.load(Ordering::Acquire) {
            return;
        }
        let reason = if code.is_null() {
            "desktop_ended".to_owned()
        } else {
            unsafe { CStr::from_ptr(code) }
                .to_string_lossy()
                .into_owned()
        };
        let _ = ctx.tx.send(NativeEvent::Ended(reason));
    }

    pub struct NativeCaptureSession {
        handle: *mut c_void,
        ctx_ptr: *mut CallbackContext,
        closed: Arc<AtomicBool>,
    }

    // SAFETY: Objective-C / C++ session synchronizes all internal state with locks and dedicated queues/threads.
    unsafe impl Send for NativeCaptureSession {}
    unsafe impl Sync for NativeCaptureSession {}

    impl NativeCaptureSession {
        pub fn start(
            opts: StartOptions,
        ) -> Result<(Self, mpsc::UnboundedReceiver<NativeEvent>), &'static str> {
            let (tx, rx) = mpsc::unbounded_channel();
            let ctx = Box::new(CallbackContext {
                tx,
                video: Default::default(),
                closed: AtomicBool::new(false),
            });
            let ctx_ptr = Box::into_raw(ctx);
            let handle = unsafe {
                yuri_rd_session_start(
                    u8::from(opts.zoomed),
                    opts.virtual_display_mode,
                    u8::from(opts.prefer_h264),
                    opts.cursor_mode,
                    opts.quality_preset,
                    opts.logical_w,
                    opts.logical_h,
                    u8::from(opts.hi_dpi),
                    opts.max_pixel_w,
                    opts.max_pixel_h,
                    on_ready,
                    on_frame,
                    on_video,
                    on_ended,
                    ctx_ptr as *mut c_void,
                )
            };
            if handle.is_null() {
                unsafe {
                    drop(Box::from_raw(ctx_ptr));
                }
                return Err("capture_failed");
            }
            Ok((
                Self {
                    handle,
                    ctx_ptr,
                    closed: Arc::new(AtomicBool::new(false)),
                },
                rx,
            ))
        }

        pub fn begin_streaming(&self, use_h264: bool) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe { yuri_rd_session_begin_streaming(self.handle, u8::from(use_h264)) };
            }
        }

        #[allow(clippy::too_many_arguments)]
        pub fn configure_v2(
            &self,
            prefer_h264: bool,
            cursor_mode: u8,
            quality_preset: u8,
            logical_w: u32,
            logical_h: u32,
            hi_dpi: bool,
            max_pixel_w: u32,
            max_pixel_h: u32,
        ) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe {
                    yuri_rd_session_configure_v2(
                        self.handle,
                        u8::from(prefer_h264),
                        cursor_mode,
                        quality_preset,
                        logical_w,
                        logical_h,
                        u8::from(hi_dpi),
                        max_pixel_w,
                        max_pixel_h,
                    );
                }
            }
        }

        pub fn resize(
            &self,
            logical_w: u32,
            logical_h: u32,
            hi_dpi: bool,
            max_pixel_w: u32,
            max_pixel_h: u32,
        ) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe {
                    yuri_rd_session_resize(
                        self.handle,
                        logical_w,
                        logical_h,
                        u8::from(hi_dpi),
                        max_pixel_w,
                        max_pixel_h,
                    );
                }
            }
        }

        pub fn set_cursor_mode(&self, cursor_mode: u8) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe { yuri_rd_session_set_cursor_mode(self.handle, cursor_mode) };
            }
        }

        pub fn set_quality(&self, quality_preset: u8, max_pixel_w: u32, max_pixel_h: u32) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe {
                    yuri_rd_session_set_quality(
                        self.handle,
                        quality_preset,
                        max_pixel_w,
                        max_pixel_h,
                    );
                }
            }
        }

        pub fn set_video_pending(&self, pending: bool, delay: f64) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe {
                    yuri_rd_session_set_video_pending(self.handle, u8::from(pending), delay);
                }
            }
        }

        pub fn set_relay_video(&self, relay: bool) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe {
                    yuri_rd_session_set_relay_video(self.handle, u8::from(relay));
                }
            }
        }

        pub fn set_lock_on_disconnect(&self, enabled: bool) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe {
                    yuri_rd_session_set_lock_on_disconnect(self.handle, u8::from(enabled));
                }
            }
        }

        pub fn force_keyframe(&self) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe { yuri_rd_session_force_keyframe(self.handle) };
            }
        }

        pub fn set_zoomed(&self, zoomed: bool) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe { yuri_rd_session_set_zoomed(self.handle, u8::from(zoomed)) };
            }
        }

        pub fn ack(&self, rtt_ms: f64) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe { yuri_rd_session_ack(self.handle, rtt_ms) };
            }
        }

        pub fn inject_pointer(&self, action: u32, x: f64, y: f64, button: u8, modifiers: u8) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe {
                    yuri_rd_session_inject_pointer(self.handle, action, x, y, button, modifiers);
                }
            }
        }

        pub fn inject_scroll(
            &self,
            dx: f64,
            dy: f64,
            has_pos: bool,
            x: f64,
            y: f64,
            modifiers: u8,
        ) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe {
                    yuri_rd_session_inject_scroll(
                        self.handle,
                        dx,
                        dy,
                        u8::from(has_pos),
                        x,
                        y,
                        modifiers,
                    );
                }
            }
        }

        pub fn inject_key(&self, key_code: u16) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe { yuri_rd_session_inject_key(self.handle, key_code) };
            }
        }

        pub fn inject_key_event(&self, down: bool, key_code: u16, modifiers: u8, repeat: bool) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe {
                    yuri_rd_session_inject_key_event(
                        self.handle,
                        u8::from(down),
                        key_code,
                        modifiers,
                        u8::from(repeat),
                    );
                }
            }
        }

        pub fn inject_text(&self, text: &str) {
            if self.closed.load(Ordering::Acquire) {
                return;
            }
            let utf16: Vec<u16> = text.encode_utf16().collect();
            if utf16.is_empty() || utf16.len() > 1024 {
                return;
            }
            unsafe { yuri_rd_session_inject_text(self.handle, utf16.as_ptr(), utf16.len()) };
        }

        pub fn inject_release(&self) {
            if !self.closed.load(Ordering::Acquire) {
                unsafe { yuri_rd_session_inject_release(self.handle) };
            }
        }

        pub fn stop(&mut self) {
            if self.closed.swap(true, Ordering::AcqRel) {
                return;
            }
            unsafe {
                (*self.ctx_ptr).closed.store(true, Ordering::Release);
                // `yuri_rd_session_stop` synchronizes under `_callbackLock` and detaches all callbacks
                // before returning, so freeing `ctx_ptr` immediately afterward is memory-safe.
                yuri_rd_session_stop(self.handle);
                self.handle = std::ptr::null_mut();
                drop(Box::from_raw(self.ctx_ptr));
                self.ctx_ptr = std::ptr::null_mut();
            }
        }
    }

    impl Drop for NativeCaptureSession {
        fn drop(&mut self) {
            self.stop();
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform_rd {
    use tokio::sync::mpsc;

    #[derive(Debug)]
    pub enum NativeEvent {
        Ready {
            width: u32,
            height: u32,
            logical_width: u32,
            logical_height: u32,
            scale_factor: f64,
            codec: u8,
            virtual_display: bool,
        },
        Frame(Vec<u8>),
        Video(super::QueuedVideo),
        VideoPending(bool, f64),
        Refresh,
        Ended(String),
    }

    pub struct StartOptions {
        pub zoomed: bool,
        pub virtual_display_mode: u8,
        pub prefer_h264: bool,
        pub cursor_mode: u8,
        pub quality_preset: u8,
        pub logical_w: u32,
        pub logical_h: u32,
        pub hi_dpi: bool,
        pub max_pixel_w: u32,
        pub max_pixel_h: u32,
    }

    pub const SUPPORTED: bool = false;
    pub const PLATFORM_NAME: &str = "unsupported";

    pub fn check_permissions() -> (bool, bool) {
        (false, false)
    }

    pub fn has_virtual_display_driver() -> bool {
        false
    }

    pub fn request_permission(_kind: &str) -> Result<(), &'static str> {
        Err("unsupported")
    }

    pub fn local_ipv4_addrs() -> Vec<String> {
        Vec::new()
    }

    pub fn clipboard_get() -> Option<String> {
        None
    }

    pub fn clipboard_set(_text: &str) -> bool { false }

    pub struct NativeCaptureSession;

    impl NativeCaptureSession {
        pub fn start(
            _opts: StartOptions,
        ) -> Result<(Self, mpsc::UnboundedReceiver<NativeEvent>), &'static str> {
            Err("unsupported")
        }
        pub fn begin_streaming(&self, _use_h264: bool) {}
        #[allow(clippy::too_many_arguments)]
        pub fn configure_v2(
            &self,
            _prefer_h264: bool,
            _cursor_mode: u8,
            _quality_preset: u8,
            _logical_w: u32,
            _logical_h: u32,
            _hi_dpi: bool,
            _max_pixel_w: u32,
            _max_pixel_h: u32,
        ) {
        }
        pub fn resize(
            &self,
            _logical_w: u32,
            _logical_h: u32,
            _hi_dpi: bool,
            _max_pixel_w: u32,
            _max_pixel_h: u32,
        ) {
        }
        pub fn set_cursor_mode(&self, _cursor_mode: u8) {}
        pub fn set_quality(&self, _quality_preset: u8, _max_pixel_w: u32, _max_pixel_h: u32) {}
        pub fn set_video_pending(&self, _pending: bool, _delay: f64) {}
        pub fn set_relay_video(&self, _relay: bool) {}
        pub fn set_lock_on_disconnect(&self, _enabled: bool) {}
        pub fn force_keyframe(&self) {}
        pub fn set_zoomed(&self, _zoomed: bool) {}
        pub fn ack(&self, _rtt_ms: f64) {}
        pub fn inject_pointer(&self, _action: u32, _x: f64, _y: f64, _button: u8, _modifiers: u8) {}
        pub fn inject_scroll(
            &self,
            _dx: f64,
            _dy: f64,
            _has_pos: bool,
            _x: f64,
            _y: f64,
            _modifiers: u8,
        ) {
        }
        pub fn inject_key(&self, _key_code: u16) {}
        pub fn inject_key_event(&self, _down: bool, _key_code: u16, _modifiers: u8, _repeat: bool) {}
        pub fn inject_text(&self, _text: &str) {}
        pub fn inject_release(&self) {}
        pub fn stop(&mut self) {}
    }
}

// ---- Binary Loopback Framing ----

async fn write_frame<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    kind: u8,
    payload: &[u8],
) -> std::io::Result<()> {
    let mut header = [0u8; 5];
    header[0] = kind;
    header[1..5].copy_from_slice(&(payload.len() as u32).to_be_bytes());
    writer.write_all(&header).await?;
    writer.write_all(payload).await?;
    writer.flush().await
}

async fn write_json_frame<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    value: &Value,
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(value)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    write_frame(writer, FRAME_TYPE_JSON, &bytes).await
}

async fn read_frame<R: AsyncReadExt + Unpin>(reader: &mut R) -> std::io::Result<Option<(u8, Vec<u8>)>> {
    let mut header = [0u8; 5];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let kind = header[0];
    let len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    let max = match kind {
        FRAME_TYPE_JPEG => MAX_JPEG_FRAME_BYTES,
        FRAME_TYPE_VIDEO => MAX_VIDEO_FRAME_BYTES,
        _ => MAX_JSON_FRAME_BYTES,
    };
    if len > max {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "frame_too_large",
        ));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).await?;
    Ok(Some((kind, payload)))
}

// ---- Host E2EE LAN Direct Fast-Path Acceptor ----

type DirectChannelPair = (
    mpsc::UnboundedSender<Outbound>,
    mpsc::UnboundedReceiver<(u8, Vec<u8>)>,
);

struct DirectOfferHandle {
    offer_json: Value,
    ready_rx: Option<tokio::sync::oneshot::Receiver<DirectChannelPair>>,
    accept_task: tokio::task::JoinHandle<()>,
}

impl Drop for DirectOfferHandle {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

async fn start_direct_lan_offer() -> Option<DirectOfferHandle> {
    let addrs = platform_rd::local_ipv4_addrs();
    if addrs.is_empty() {
        return None;
    }
    let listener = TcpListener::bind(("0.0.0.0", 0)).await.ok()?;
    let port = listener.local_addr().ok()?.port();
    let session_id = generate_random_bytes::<16>().ok()?;
    let raw_key = generate_random_bytes::<32>().ok()?;

    let endpoints: Vec<String> = addrs.into_iter().map(|ip| format!("{ip}:{port}")).collect();
    let offer_json = json!({
        "type": "direct-offer",
        "endpoints": endpoints,
        "sessionId": encode_hex(&session_id),
        "key": STANDARD.encode(raw_key),
    });

    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let accept_task = tokio::spawn(async move {
        let Ok(Ok((mut socket, _peer))) =
            tokio::time::timeout(Duration::from_secs(10), listener.accept()).await
        else {
            return;
        };
        let _ = socket.set_nodelay(true);
        let mut recv_sid = [0u8; 16];
        if !matches!(
            tokio::time::timeout(Duration::from_secs(3), socket.read_exact(&mut recv_sid)).await,
            Ok(Ok(_))
        ) {
            return;
        }
        if !constant_time_eq(&recv_sid, &session_id) {
            return;
        }
        let Ok(mut rx_cipher) = DirectCipher::new(&raw_key, true) else {
            return;
        };
        let Ok(mut tx_cipher) = DirectCipher::new(&raw_key, true) else {
            return;
        };

        // First Client->Host encrypted record MUST be kind=0x01 {"type":"direct-auth"}.
        let auth_rec =
            tokio::time::timeout(Duration::from_secs(3), read_direct_record(&mut socket, &mut rx_cipher)).await;
        let Ok(Ok(Some((FRAME_TYPE_JSON, body)))) = auth_rec else {
            return;
        };
        let Ok(val) = serde_json::from_slice::<Value>(&body) else {
            return;
        };
        if val.get("type").and_then(Value::as_str) != Some("direct-auth") {
            return;
        }

        // Reply encrypted {"type":"transport","transport":"direct"}.
        let transport_bytes = json!({ "type": "transport", "transport": "direct" })
            .to_string()
            .into_bytes();
        if write_direct_record(&mut socket, &mut tx_cipher, FRAME_TYPE_JSON, &transport_bytes)
            .await
            .is_err()
        {
            return;
        }

        let (mut rd, mut wr) = socket.into_split();
        let (dir_out_tx, mut dir_out_rx) = mpsc::unbounded_channel::<Outbound>();
        let (dir_in_tx, dir_in_rx) = mpsc::unbounded_channel::<(u8, Vec<u8>)>();

        if ready_tx.send((dir_out_tx, dir_in_rx)).is_err() {
            return;
        }

        let write_loop = tokio::spawn(async move {
            while let Some(message) = dir_out_rx.recv().await {
                let Some((kind, payload)) = message.frame() else { continue };
                if write_direct_record(&mut wr, &mut tx_cipher, kind, payload)
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });

        while let Ok(Some((kind, payload))) = read_direct_record(&mut rd, &mut rx_cipher).await {
            if dir_in_tx.send((kind, payload)).is_err() {
                break;
            }
        }
        write_loop.abort();
    });

    Some(DirectOfferHandle {
        offer_json,
        ready_rx: Some(ready_rx),
        accept_task,
    })
}

// ---- RemoteDesktopHost Implementation ----

impl RemoteDesktopHost {
    pub fn new(rt: TokioHandle) -> Arc<Self> {
        Self::new_with_prefs_path(rt, app_data_dir().join(PREFS_FILE_NAME))
    }

    fn new_with_prefs_path(rt: TokioHandle, prefs_path: PathBuf) -> Arc<Self> {
        let prefs = read_prefs(&prefs_path);
        let initial_enabled = platform_rd::SUPPORTED && prefs.enabled;
        let initial_display_mode = DisplayMode::parse(&prefs.display_mode).unwrap_or(DisplayMode::Curtain);
        let state = Arc::new(Mutex::new(HostState {
            enabled: initial_enabled,
            blocked: !initial_enabled,
            display_mode: initial_display_mode,
            lock_on_disconnect: prefs.lock_on_disconnect,
            pending_ticket: None,
            active: None,
            port: 0,
            state_listener: None,
        }));

        let host = Arc::new(Self {
            prefs_path,
            state: Arc::clone(&state),
        });

        // Bind a loopback-only binary stream listener on an ephemeral port.
        let host_for_server = Arc::clone(&host);
        let bound_port = rt.block_on(async {
            match TcpListener::bind(("127.0.0.1", 0)).await {
                Ok(listener) => {
                    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
                    tokio::spawn(async move {
                        accept_loop(host_for_server, listener).await;
                    });
                    port
                }
                Err(err) => {
                    log::warn!("[remote-desktop] failed to bind loopback frame server: {err}");
                    0
                }
            }
        });
        if bound_port > 0 {
            let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
            guard.port = bound_port;
        }

        host
    }

    pub fn set_state_listener(&self, listener: Arc<dyn Fn(bool, bool) + Send + Sync + 'static>) {
        let (supported, enabled) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.state_listener = Some(listener.clone());
            (platform_rd::SUPPORTED, platform_rd::SUPPORTED && guard.enabled && !guard.blocked)
        };
        listener(supported, enabled);
    }

    pub fn status(&self) -> RemoteDesktopStatus {
        let supported = platform_rd::SUPPORTED;
        let (screen, accessibility) = if supported {
            platform_rd::check_permissions()
        } else {
            (false, false)
        };
        let screen_recording = if !supported {
            "unknown"
        } else if screen {
            "granted"
        } else {
            "denied"
        };
        let (enabled, display_mode, lock_on_disconnect) = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            (
                supported && guard.enabled && !guard.blocked,
                guard.display_mode,
                guard.lock_on_disconnect,
            )
        };
        let helper_available = supported;
        let ready = supported && helper_available && screen && accessibility;
        let has_vdd = supported && platform_rd::has_virtual_display_driver();
        let virtual_display_driver_missing = cfg!(target_os = "windows") && supported && !has_vdd;
        RemoteDesktopStatus {
            supported,
            enabled,
            screen_recording,
            accessibility,
            helper_available,
            ready,
            platform: platform_rd::PLATFORM_NAME,
            protocol_version: 2,
            virtual_display: has_vdd,
            virtual_display_driver_missing,
            display_mode: display_mode.as_str(),
            lock_on_disconnect,
        }
    }

    pub fn set_enabled(&self, value: bool) -> Result<RemoteDesktopStatus, String> {
        if !platform_rd::SUPPORTED {
            return Err("unsupported".to_owned());
        }
        if value {
            let current = self.status();
            if !current.ready {
                return Err("permission_required".to_owned());
            }
        } else {
            // Immediately block and tear down any active session even before disk write completes.
            self.stop_active_session_and_block();
        }

        let (current_mode, current_lock) = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            (guard.display_mode, guard.lock_on_disconnect)
        };
        write_prefs_atomic(
            &self.prefs_path,
            &RemoteDesktopPrefs {
                enabled: value,
                display_mode: current_mode.as_str().to_owned(),
                lock_on_disconnect: current_lock,
            },
        )
        .map_err(|_| "persist_failed".to_owned())?;

        let listener = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.enabled = value;
            guard.blocked = !value;
            guard.state_listener.clone()
        };
        if let Some(cb) = listener {
            cb(platform_rd::SUPPORTED, value);
        }
        Ok(self.status())
    }

    pub fn set_display_mode(&self, raw: &str) -> Result<RemoteDesktopStatus, String> {
        if !platform_rd::SUPPORTED {
            return Err("unsupported".to_owned());
        }
        let mode = DisplayMode::parse(raw).ok_or_else(|| "invalid_setting".to_owned())?;
        let (current_enabled, current_lock) = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            (guard.enabled && !guard.blocked, guard.lock_on_disconnect)
        };
        write_prefs_atomic(
            &self.prefs_path,
            &RemoteDesktopPrefs {
                enabled: current_enabled,
                display_mode: mode.as_str().to_owned(),
                lock_on_disconnect: current_lock,
            },
        )
        .map_err(|_| "persist_failed".to_owned())?;
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.display_mode = mode;
        }
        Ok(self.status())
    }

    pub fn set_lock_on_disconnect(&self, value: bool) -> Result<RemoteDesktopStatus, String> {
        if !platform_rd::SUPPORTED {
            return Err("unsupported".to_owned());
        }
        let (current_enabled, current_mode) = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            (guard.enabled && !guard.blocked, guard.display_mode)
        };
        write_prefs_atomic(
            &self.prefs_path,
            &RemoteDesktopPrefs {
                enabled: current_enabled,
                display_mode: current_mode.as_str().to_owned(),
                lock_on_disconnect: value,
            },
        )
        .map_err(|_| "persist_failed".to_owned())?;
        let live_lock_tx = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.lock_on_disconnect = value;
            guard.active.as_ref().map(|slot| slot.lock_on_disconnect.clone())
        };
        if let Some(tx) = live_lock_tx {
            let _ = tx.send(value);
        }
        Ok(self.status())
    }

    pub fn request_permission(&self, permission: &str) -> Result<RemoteDesktopStatus, String> {
        if !platform_rd::SUPPORTED {
            return Err("unsupported".to_owned());
        }
        platform_rd::request_permission(permission).map_err(str::to_owned)?;
        Ok(self.status())
    }

    pub fn stop_active_session(&self) {
        let cancel = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.pending_ticket = None;
            guard.active.take().map(|slot| slot.cancel)
        };
        if let Some(tx) = cancel {
            let _ = tx.send(true);
        }
    }

    fn stop_active_session_and_block(&self) {
        let (cancel, listener) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.blocked = true;
            guard.pending_ticket = None;
            let cancel = guard.active.take().map(|slot| slot.cancel);
            (cancel, guard.state_listener.clone())
        };
        if let Some(tx) = cancel {
            let _ = tx.send(true);
        }
        if let Some(cb) = listener {
            cb(platform_rd::SUPPORTED, false);
        }
    }

    pub fn issue_session_ticket(&self) -> Result<RemoteDesktopTicket, (String, u16)> {
        if !platform_rd::SUPPORTED {
            return Err(("unsupported".to_owned(), 501));
        }
        let status = self.status();
        if !status.enabled {
            return Err(("disabled".to_owned(), 403));
        }
        if !status.ready {
            return Err(("permission_required".to_owned(), 403));
        }
        let secret = generate_ticket_bytes().map_err(|e| (e, 500))?;
        let port = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if guard.port == 0 {
                return Err(("desktop_failed".to_owned(), 503));
            }
            if guard.active.is_some() {
                return Err(("occupied".to_owned(), 409));
            }
            guard.pending_ticket = Some(PendingTicket {
                secret,
                expires_at: Instant::now() + TICKET_TTL,
            });
            guard.port
        };
        Ok(RemoteDesktopTicket {
            port,
            ticket: encode_hex(&secret),
        })
    }
}

async fn accept_loop(host: Arc<RemoteDesktopHost>, listener: TcpListener) {
    while let Ok((stream, _peer)) = listener.accept().await {
        let host_clone = Arc::clone(&host);
        tokio::spawn(async move {
            handle_stream_connection(host_clone, stream).await;
        });
    }
}

struct ParsedHello {
    viewport: (u32, u32, f64),
    prefer_h264: bool,
    cursor_mode: u8,
    quality: QualityPreset,
    device_kind: DeviceKind,
    use_virtual_display: bool,
    norm: NormalizedResolution,
}

fn parse_hello(val: &Value) -> ParsedHello {
    let codecs: Vec<&str> = val
        .get("codecs")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let prefer_h264 = codecs.is_empty() || codecs.contains(&"h264");
    let cursor_mode = match val.get("cursorMode").and_then(Value::as_str) {
        Some("local") => 1u8,
        _ => 0u8,
    };
    let quality = QualityPreset::parse(val.get("quality").and_then(Value::as_str));
    let device_kind = DeviceKind::parse(val.get("deviceKind").and_then(Value::as_str));
    let use_virtual_display = val
        .get("virtualDisplay")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let viewport = val.get("viewport");
    let vw = viewport
        .and_then(|v| v.get("width"))
        .and_then(Value::as_u64)
        .unwrap_or(1440) as u32;
    let vh = viewport
        .and_then(|v| v.get("height"))
        .and_then(Value::as_u64)
        .unwrap_or(900) as u32;
    let scale = viewport
        .and_then(|v| v.get("scale"))
        .and_then(Value::as_f64)
        .unwrap_or(1.0);
    let norm = normalize_remote_resolution(vw, vh, scale, device_kind, quality);
    ParsedHello {
        viewport: (vw, vh, scale),
        prefer_h264,
        cursor_mode,
        quality,
        device_kind,
        use_virtual_display,
        norm,
    }
}

#[derive(Debug, Clone, Copy)]
struct RelayVideoFrame {
    seq: u32,
    sent_at: Instant,
}

// End-to-end delivery pacer for Relay/Tunnel video: loopback writes complete in <1ms even
// when the outer relay TCP connection is congested, so track viewer videoAck confirmations
// and tighten in-flight frames to 1 when delivery exceeds 120ms.
#[derive(Debug)]
struct RelayVideoPacer {
    enabled: bool,
    pending: std::collections::VecDeque<RelayVideoFrame>,
    limit: usize,
    blocked_since: Option<Instant>,
}

impl Default for RelayVideoPacer {
    fn default() -> Self {
        Self {
            enabled: false,
            pending: std::collections::VecDeque::new(),
            limit: 3,
            blocked_since: None,
        }
    }
}

impl RelayVideoPacer {
    fn is_full(&self) -> bool {
        self.enabled && self.pending.len() >= self.limit
    }

    fn on_sent(&mut self, seq: u32, now: Instant) -> bool {
        if self.pending.len() >= 16 {
            self.pending.pop_front();
        }
        self.pending.push_back(RelayVideoFrame { seq, sent_at: now });
        let full = self.is_full();
        if full && self.blocked_since.is_none() {
            self.blocked_since = Some(now);
        }
        full
    }

    fn on_ack(&mut self, ack_seq: u32, now: Instant) -> (bool, Option<f64>) {
        self.enabled = true;
        let mut latest_delay: Option<Duration> = None;
        while let Some(front) = self.pending.front().copied() {
            if ack_seq.wrapping_sub(front.seq) < 0x8000_0000 {
                let d = now.saturating_duration_since(front.sent_at);
                latest_delay = Some(d);
                if d > Duration::from_millis(120) {
                    self.limit = 1;
                } else if d < Duration::from_millis(60) {
                    self.limit = 3;
                }
                self.pending.pop_front();
                self.blocked_since = None;
            } else {
                break;
            }
        }
        let full = self.is_full();
        if full && self.blocked_since.is_none() {
            self.blocked_since = Some(now);
        }
        (full, latest_delay.map(|d| d.as_secs_f64()))
    }

    fn check_timeout(&mut self, now: Instant) -> bool {
        if let Some(since) = self.blocked_since
            && now.saturating_duration_since(since) >= Duration::from_millis(1500)
        {
            self.pending.clear();
            self.blocked_since = None;
            self.limit = 3;
            return true;
        }
        false
    }

    fn reset(&mut self) {
        self.pending.clear();
        self.blocked_since = None;
        self.limit = 3;
    }

    fn on_congested(&mut self) {
        self.pending.clear();
        self.blocked_since = None;
        self.limit = 1;
    }
}

fn push_coalesced_input_value(batch: &mut Vec<Value>, next: Value) {
    let next_type = next.get("type").and_then(Value::as_str);
    if next_type == Some("pointer")
        && next.get("action").and_then(Value::as_str) == Some("move")
        && let Some(prev) = batch.last_mut()
        && prev.get("type").and_then(Value::as_str) == Some("pointer")
        && prev.get("action").and_then(Value::as_str) == Some("move")
        && prev.get("button") == next.get("button")
        && prev.get("modifiers") == next.get("modifiers")
    {
        *prev = next;
        return;
    }
    if next_type == Some("scroll")
        && let Some(prev) = batch.last_mut()
        && prev.get("type").and_then(Value::as_str) == Some("scroll")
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
        return;
    }
    batch.push(next);
}

fn drain_coalesced_json_batch(
    first: Value,
    rx: &mut mpsc::UnboundedReceiver<(u8, Vec<u8>)>,
) -> (Vec<Value>, bool) {
    let mut batch = Vec::with_capacity(4);
    push_coalesced_input_value(&mut batch, first);
    let mut unexpected_binary = false;
    for _ in 0..64 {
        match rx.try_recv() {
            Ok((FRAME_TYPE_JSON, payload)) => {
                if let Ok(val) = serde_json::from_slice::<Value>(&payload) {
                    push_coalesced_input_value(&mut batch, val);
                }
            }
            Ok(_) => {
                unexpected_binary = true;
                break;
            }
            Err(_) => break,
        }
    }
    (batch, unexpected_binary)
}

async fn handle_stream_connection(host: Arc<RemoteDesktopHost>, mut stream: TcpStream) {
    let _ = stream.set_nodelay(true);

    // 1) Authenticate one-time 32-byte binary ticket within 3 seconds.
    let mut ticket_buf = [0u8; TICKET_BYTES];
    let auth_read = tokio::time::timeout(Duration::from_secs(3), stream.read_exact(&mut ticket_buf)).await;
    if !matches!(auth_read, Ok(Ok(_))) {
        return;
    }

    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    let mut lock_rx_opt = None;
    let admitted = {
        let mut guard = host.state.lock().unwrap_or_else(|e| e.into_inner());
        let valid = guard.pending_ticket.as_ref().is_some_and(|pending| {
            Instant::now() <= pending.expires_at && constant_time_eq(&pending.secret, &ticket_buf)
        });
        if valid && guard.enabled && !guard.blocked && guard.active.is_none() {
            let (lock_tx, lock_rx) = watch::channel(guard.lock_on_disconnect);
            lock_rx_opt = Some(lock_rx);
            guard.pending_ticket = None;
            guard.active = Some(ActiveSessionSlot {
                cancel: cancel_tx,
                lock_on_disconnect: lock_tx,
            });
            true
        } else {
            false
        }
    };
    let Some(mut lock_rx) = lock_rx_opt else {
        let _ = write_json_frame(&mut stream, &json!({ "type": "error", "code": "authentication_required" })).await;
        return;
    };
    if !admitted {
        let _ = write_json_frame(&mut stream, &json!({ "type": "error", "code": "authentication_required" })).await;
        return;
    }

    struct ActiveGuard {
        state: Arc<Mutex<HostState>>,
    }
    impl Drop for ActiveGuard {
        fn drop(&mut self) {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.active = None;
        }
    }
    let _active_guard = ActiveGuard {
        state: Arc::clone(&host.state),
    };

    let (mut reader, mut writer) = stream.into_split();

    // Wait briefly (up to 180ms) for an eager v2 `hello` so the virtual display starts
    // immediately at the exact normalized resolution without an unnecessary resize.
    let mut initial_hello: Option<ParsedHello> = None;
    let mut queued_initial_msgs: Vec<Value> = Vec::new();
    if let Ok(Ok(Some((FRAME_TYPE_JSON, payload)))) =
        tokio::time::timeout(Duration::from_millis(180), read_frame(&mut reader)).await
        && let Ok(val) = serde_json::from_slice::<Value>(&payload)
    {
        if val.get("type").and_then(Value::as_str) == Some("hello") {
            initial_hello = Some(parse_hello(&val));
        } else {
            queued_initial_msgs.push(val);
        }
    }

    let mut is_v2 = initial_hello.is_some();
    let mut current_device_kind = initial_hello
        .as_ref()
        .map_or(DeviceKind::Desktop, |h| h.device_kind);
    let mut current_quality = initial_hello
        .as_ref()
        .map_or(QualityPreset::Auto, |h| h.quality);
    let mut current_viewport = initial_hello.as_ref().map_or((1440, 900, 1.0), |h| h.viewport);
    let mut last_virtual_display = true;
    let mut last_codec_str = "h264";

    let host_display_mode = {
        let guard = host.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.display_mode
    };
    let start_opts = if let Some(ref h) = initial_hello {
        platform_rd::StartOptions {
            zoomed: false,
            virtual_display_mode: if h.use_virtual_display { host_display_mode.code() } else { 0 },
            prefer_h264: h.prefer_h264,
            cursor_mode: h.cursor_mode,
            quality_preset: h.quality.code(),
            logical_w: h.norm.logical_w,
            logical_h: h.norm.logical_h,
            hi_dpi: h.norm.hi_dpi,
            max_pixel_w: h.norm.max_pixel_w,
            max_pixel_h: h.norm.max_pixel_h,
        }
    } else {
        // Default: dedicated virtual display takeover even for v1 clients so existing windows stay operable.
        platform_rd::StartOptions {
            zoomed: false,
            virtual_display_mode: host_display_mode.code(),
            prefer_h264: false,
            cursor_mode: 0,
            quality_preset: QualityPreset::Auto.code(),
            logical_w: 1440,
            logical_h: 900,
            hi_dpi: false,
            max_pixel_w: 0,
            max_pixel_h: 0,
        }
    };

    // 2) Start native capture + input session.
    let (mut native_session, mut native_rx) = match platform_rd::NativeCaptureSession::start(start_opts) {
        Ok(pair) => pair,
        Err(code) => {
            let _ = write_json_frame(&mut writer, &json!({ "type": "error", "code": code })).await;
            return;
        }
    };
    native_session.set_lock_on_disconnect(*lock_rx.borrow());
    native_session.set_relay_video(true);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Outbound>();
    let writer_closed = Arc::new(AtomicBool::new(false));
    let writer_closed_clone = Arc::clone(&writer_closed);

    let writer_task = tokio::spawn(async move {
        while let Some(message) = out_rx.recv().await {
            let Some((kind, payload)) = message.frame() else { continue };
            if write_frame(&mut writer, kind, payload).await.is_err() {
                break;
            }
        }
        writer_closed_clone.store(true, Ordering::Release);
    });

    // Dedicated cancellation-safe reader task: `read_frame` calls `read_exact` twice,
    // so polling it directly inside `tokio::select!` alongside 30-60fps video frames
    // would cancel it mid-frame and drop/corrupt incoming pointer/click messages.
    let (in_tx, mut in_rx) = mpsc::unbounded_channel::<(u8, Vec<u8>)>();
    let reader_task = tokio::spawn(async move {
        while let Ok(Some(frame)) = read_frame(&mut reader).await {
            if in_tx.send(frame).is_err() {
                break;
            }
        }
    });

    // Optional E2EE LAN Direct acceptor for v2 sessions.
    let mut direct_offer_handle: Option<DirectOfferHandle> = start_direct_lan_offer().await;
    let mut direct_offer_sent = false;
    let mut direct_out_tx: Option<mpsc::UnboundedSender<Outbound>> = None;
    let mut direct_in_rx: Option<mpsc::UnboundedReceiver<(u8, Vec<u8>)>> = None;

    let mut last_frame_sent_at: Option<Instant> = None;
    let mut stat_frames: u32 = 0;
    let mut stat_bytes: u64 = 0;
    let mut stats_tick = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(1),
        Duration::from_secs(1),
    );
    stats_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let send_control_json = |tx_ws: &mpsc::UnboundedSender<Outbound>,
                             tx_direct: &Option<mpsc::UnboundedSender<Outbound>>,
                             val: &Value| {
        if let Ok(bytes) = serde_json::to_vec(val) {
            let _ = tx_direct.as_ref().unwrap_or(tx_ws).send(Outbound::Json(bytes));
        }
    };

    let mut board = clipboard::Host::default();
    let mut relay_pacer = RelayVideoPacer::default();
    let mut relay_pacer_tick = tokio::time::interval(Duration::from_millis(250));
    relay_pacer_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut copy_tick = tokio::time::interval(Duration::from_millis(40));
    copy_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let handle_client_json = |val: Value,
                                  board: &mut clipboard::Host,
                                  relay_pacer: &mut RelayVideoPacer,
                                  native_session: &platform_rd::NativeCaptureSession,
                                  is_v2: &mut bool,
                                  current_device_kind: &mut DeviceKind,
                                  current_quality: &mut QualityPreset,
                                  current_viewport: &mut (u32, u32, f64),
                                  last_frame_sent_at: &mut Option<Instant>,
                                  out_tx: &mpsc::UnboundedSender<Outbound>,
                                  direct_out_tx: &Option<mpsc::UnboundedSender<Outbound>>| {
        let Some(msg_type) = val.get("type").and_then(Value::as_str) else {
            return;
        };
        match msg_type {
            "ping" => {
                let mut pong = json!({ "type": "pong" });
                if let Some(ts) = val.get("ts")
                    && let Some(obj) = pong.as_object_mut()
                {
                    obj.insert("ts".into(), ts.clone());
                }
                send_control_json(out_tx, direct_out_tx, &pong);
            }
            "hello" => {
                *is_v2 = true;
                let parsed = parse_hello(&val);
                *current_device_kind = parsed.device_kind;
                *current_quality = parsed.quality;
                if let Some(vp) = val.get("viewport") {
                    current_viewport.0 = vp.get("width").and_then(Value::as_u64).unwrap_or(1440) as u32;
                    current_viewport.1 = vp.get("height").and_then(Value::as_u64).unwrap_or(900) as u32;
                    current_viewport.2 = vp.get("scale").and_then(Value::as_f64).unwrap_or(1.0);
                }
                native_session.configure_v2(
                    parsed.prefer_h264,
                    parsed.cursor_mode,
                    parsed.quality.code(),
                    parsed.norm.logical_w,
                    parsed.norm.logical_h,
                    parsed.norm.hi_dpi,
                    parsed.norm.max_pixel_w,
                    parsed.norm.max_pixel_h,
                );
                send_control_json(
                    out_tx,
                    direct_out_tx,
                    &json!({ "type": "transport", "transport": if direct_out_tx.is_some() { "direct" } else { "tunnel" } }),
                );
            }
            "fallback" => {
                send_control_json(
                    out_tx,
                    direct_out_tx,
                    &json!({ "type": "transport", "transport": "tunnel" }),
                );
                native_session.begin_streaming(false);
            }
            "resize" => {
                if let (Some(w), Some(h)) = (
                    val.get("width").and_then(Value::as_u64),
                    val.get("height").and_then(Value::as_u64),
                ) {
                    let scale = val.get("scale").and_then(Value::as_f64).unwrap_or(current_viewport.2);
                    if let Some(dk) = val.get("deviceKind").and_then(Value::as_str) {
                        *current_device_kind = DeviceKind::parse(Some(dk));
                    }
                    *current_viewport = (w as u32, h as u32, scale);
                    let norm = normalize_remote_resolution(
                        w as u32,
                        h as u32,
                        scale,
                        *current_device_kind,
                        *current_quality,
                    );
                    native_session.resize(
                        norm.logical_w,
                        norm.logical_h,
                        norm.hi_dpi,
                        norm.max_pixel_w,
                        norm.max_pixel_h,
                    );
                }
            }
            "cursorMode" => {
                let mode = match val.get("mode").and_then(Value::as_str) {
                    Some("local") => 1u8,
                    _ => 0u8,
                };
                native_session.set_cursor_mode(mode);
            }
            "quality" => {
                let preset = QualityPreset::parse(val.get("preset").and_then(Value::as_str));
                if preset == *current_quality { return; }
                *current_quality = preset;
                let norm = normalize_remote_resolution(
                    current_viewport.0,
                    current_viewport.1,
                    current_viewport.2,
                    *current_device_kind,
                    preset,
                );
                native_session.set_quality(preset.code(), norm.max_pixel_w, norm.max_pixel_h);
            }
            "keyframe" => {
                if val.get("congested").and_then(Value::as_bool) == Some(true) {
                    relay_pacer.on_congested();
                    native_session.set_video_pending(false, 0.15);
                }
                native_session.force_keyframe();
            }
            "videoAck" => {
                if direct_out_tx.is_none()
                    && let Some(seq) = val
                        .get("seq")
                        .and_then(Value::as_u64)
                        .and_then(|v| u32::try_from(v).ok())
                {
                    let (still_full, delay_opt) = relay_pacer.on_ack(seq, Instant::now());
                    if still_full {
                        native_session.set_video_pending(true, 0.0);
                    } else {
                        native_session.set_video_pending(false, delay_opt.unwrap_or(0.05));
                    }
                }
            }
            "ack" => {
                let rtt_ms = last_frame_sent_at
                    .take()
                    .map(|t| t.elapsed().as_secs_f64() * 1000.0)
                    .unwrap_or(50.0);
                native_session.ack(rtt_ms);
            }
            "view" => {
                if let Some(zoomed) = val.get("zoomed").and_then(Value::as_bool) {
                    native_session.set_zoomed(zoomed);
                }
            }
            "pointer" => {
                if let (Some(action), Some(x), Some(y)) = (
                    val.get("action").and_then(Value::as_str).and_then(pointer_action_code),
                    val.get("x").and_then(Value::as_f64),
                    val.get("y").and_then(Value::as_f64),
                ) {
                    let button = val
                        .get("button")
                        .and_then(Value::as_u64)
                        .filter(|&b| b <= 2)
                        .unwrap_or(0) as u8;
                    let modifiers = val
                        .get("modifiers")
                        .and_then(Value::as_u64)
                        .map(|m| (m & 31) as u8)
                        .unwrap_or(0);
                    native_session.inject_pointer(action, x, y, button, modifiers);
                }
            }
            "scroll" => {
                if let (Some(dx), Some(dy)) = (
                    val.get("dx").and_then(Value::as_f64),
                    val.get("dy").and_then(Value::as_f64),
                ) {
                    let x = val.get("x").and_then(Value::as_f64);
                    let y = val.get("y").and_then(Value::as_f64);
                    let (has_pos, px, py) = match (x, y) {
                        (Some(xv), Some(yv)) => (true, xv, yv),
                        _ => (false, 0.0, 0.0),
                    };
                    let modifiers = val
                        .get("modifiers")
                        .and_then(Value::as_u64)
                        .map(|m| (m & 31) as u8)
                        .unwrap_or(0);
                    native_session.inject_scroll(dx, dy, has_pos, px, py, modifiers);
                }
            }
            "key" => {
                if let Some(code) = val
                    .get("key")
                    .and_then(Value::as_str)
                    .and_then(navigation_key_code_for_host)
                {
                    native_session.inject_key(code);
                }
            }
            "keyEvent" => {
                let down = match val.get("action").and_then(Value::as_str) {
                    Some("down") => Some(true),
                    Some("up") => Some(false),
                    _ => None,
                };
                if let (Some(is_down), Some(keycode)) = (
                    down,
                    val.get("code").and_then(Value::as_str).and_then(w3c_code_for_host),
                ) {
                    let modifiers = val
                        .get("modifiers")
                        .and_then(Value::as_u64)
                        .map(|m| (m & 31) as u8)
                        .unwrap_or(0);
                    let repeat = val.get("repeat").and_then(Value::as_bool).unwrap_or(false);
                    if is_down && !repeat && matches!(val["code"].as_str(), Some("KeyC" | "KeyX"))
                        && modifiers & !1 == if cfg!(windows) { 2 } else { 8 }
                        && let Some(id) = val["copyId"].as_u64()
                    {
                        board.pending = Some((id, clipboard::revision(), Instant::now()));
                    }
                    native_session.inject_key_event(is_down, keycode, modifiers, repeat);
                }
            }
            "text" => {
                if let Some(text) = val.get("text").and_then(Value::as_str) {
                    native_session.inject_text(text);
                }
            }
            "clipboard" => {
                board.pending = None;
                match val.get("action").and_then(Value::as_str) {
                    Some("chunk") => {
                        if let Some((content, paste)) = board.rx.accept(&val)
                            && content.write() && paste != 0
                            && let Some(code) = w3c_code_for_host("KeyV")
                        {
                            native_session.inject_key_event(true, code, paste, false);
                        }
                    }
                    Some("set") => {
                        if let Some(text) = val.get("text").and_then(Value::as_str)
                            && text.len() <= MAX_CLIPBOARD_BYTES
                        {
                            platform_rd::clipboard_set(text);
                        }
                    }
                    Some("get") if val["id"].is_u64() => {
                        if let Some(content) = clipboard::Content::read() {
                            for frame in content.frames(val["id"].as_u64().unwrap(), 0) {
                                send_control_json(out_tx, direct_out_tx, &frame);
                            }
                        }
                    }
                    Some("get") => {
                        let Some(text) = platform_rd::clipboard_get() else { return; };
                        send_control_json(
                            out_tx,
                            direct_out_tx,
                            &json!({ "type": "clipboard", "text": text }),
                        );
                    }
                    _ => {}
                }
            }
            "release" => {
                native_session.inject_release();
            }
            _ => {}
        }
    };

    for msg in queued_initial_msgs.drain(..) {
        handle_client_json(
            msg,
            &mut board,
            &mut relay_pacer,
            &native_session,
            &mut is_v2,
            &mut current_device_kind,
            &mut current_quality,
            &mut current_viewport,
            &mut last_frame_sent_at,
            &out_tx,
            &direct_out_tx,
        );
    }

    loop {
        if writer_closed.load(Ordering::Acquire) {
            break;
        }
        tokio::select! {
            _ = relay_pacer_tick.tick(), if direct_out_tx.is_none() && relay_pacer.blocked_since.is_some() => {
                if relay_pacer.check_timeout(Instant::now()) {
                    native_session.set_video_pending(false, 0.15);
                    native_session.force_keyframe();
                }
            }
            _ = copy_tick.tick(), if board.pending.is_some() => {
                if let Some((id, content)) = board.poll_copy() {
                    for frame in content.frames(id, 0) {
                        send_control_json(&out_tx, &direct_out_tx, &frame);
                    }
                }
            }
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    send_control_json(&out_tx, &direct_out_tx, &json!({ "type": "error", "code": "disabled" }));
                    break;
                }
            }
            lock_changed = lock_rx.changed() => {
                if lock_changed.is_ok() {
                    native_session.set_lock_on_disconnect(*lock_rx.borrow());
                }
            }
            _ = stats_tick.tick(), if stat_frames > 0 => {
                let bitrate_kbps = ((stat_bytes * 8) / 1000) as u32;
                send_control_json(
                    &out_tx,
                    &direct_out_tx,
                    &json!({
                        "type": "stats",
                        "fps": stat_frames,
                        "bitrateKbps": bitrate_kbps,
                        "virtualDisplay": last_virtual_display,
                        "codec": last_codec_str,
                    }),
                );
                stat_frames = 0;
                stat_bytes = 0;
            }
            direct_ready = async {
                match direct_offer_handle.as_mut().and_then(|h| h.ready_rx.as_mut()) {
                    Some(rx) => rx.await.ok(),
                    None => std::future::pending().await,
                }
            }, if direct_out_tx.is_none()
                && direct_offer_handle.as_ref().and_then(|h| h.ready_rx.as_ref()).is_some() => {
                if let Some(h) = direct_offer_handle.as_mut() {
                    h.ready_rx = None;
                }
                if let Some((dtx, drx)) = direct_ready {
                    direct_out_tx = Some(dtx);
                    direct_in_rx = Some(drx);
                    relay_pacer.reset();
                    native_session.set_relay_video(false);
                    native_session.set_video_pending(false, 0.0);
                    native_session.force_keyframe();
                } else {
                    // Offer timed out or rejected; keep WS seamlessly active.
                    direct_offer_handle = None;
                }
            }
            direct_msg = async {
                match direct_in_rx.as_mut() {
                    Some(rx) => rx.recv().await,
                    None => std::future::pending().await,
                }
            }, if direct_in_rx.is_some() => {
                match direct_msg {
                    Some((FRAME_TYPE_JSON, payload)) => {
                        if let Ok(val) = serde_json::from_slice::<Value>(&payload) {
                            let (batch, _) = if let Some(rx) = direct_in_rx.as_mut() {
                                drain_coalesced_json_batch(val, rx)
                            } else {
                                (vec![val], false)
                            };
                            for msg in batch {
                                handle_client_json(
                                    msg,
                                    &mut board,
                                    &mut relay_pacer,
                                    &native_session,
                                    &mut is_v2,
                                    &mut current_device_kind,
                                    &mut current_quality,
                                    &mut current_viewport,
                                    &mut last_frame_sent_at,
                                    &out_tx,
                                    &direct_out_tx,
                                );
                            }
                        }
                    }
                    Some(_) => {}
                    None => {
                        // LAN direct dropped; seamlessly fall back to control WS channel.
                        direct_out_tx = None;
                        direct_in_rx = None;
                        direct_offer_handle = None;
                        relay_pacer.reset();
                        native_session.set_relay_video(true);
                        native_session.set_video_pending(false, 0.09);
                        send_control_json(
                            &out_tx,
                            &None,
                            &json!({ "type": "transport", "transport": "tunnel" }),
                        );
                        native_session.force_keyframe();
                    }
                }
            }
            ev = native_rx.recv() => {
                match ev {
                    Some(platform_rd::NativeEvent::Ready {
                        width,
                        height,
                        logical_width,
                        logical_height,
                        scale_factor,
                        codec,
                        virtual_display,
                    }) => {
                        last_virtual_display = virtual_display;
                        last_codec_str = if codec == 0x01 { "h264" } else { "jpeg" };
                        send_control_json(
                            &out_tx,
                            &direct_out_tx,
                            &json!({
                                "type": "ready",
                                "clipboardChunks": true,
                                "videoAck": true,
                                "width": width,
                                "height": height,
                                "logicalWidth": logical_width,
                                "logicalHeight": logical_height,
                                "scaleFactor": scale_factor,
                                "codec": last_codec_str,
                                "virtualDisplay": virtual_display,
                                "platform": platform_rd::PLATFORM_NAME,
                                "zoomQuality": true,
                                "protocolVersion": 2,
                            }),
                        );
                        if is_v2 {
                            native_session.begin_streaming(codec == 0x01);
                            if !direct_offer_sent
                                && let Some(ref offer) = direct_offer_handle
                            {
                                direct_offer_sent = true;
                                send_control_json(&out_tx, &None, &offer.offer_json);
                            }
                        } else {
                            // Signal Web clients to switch immediately to the low-latency binary JPEG stream
                            // without waiting for a WebRTC timeout. iOS/Android NSH ignore rtc-failed idempotently.
                            send_control_json(&out_tx, &direct_out_tx, &json!({ "type": "rtc-failed" }));
                        }
                    }
                    Some(platform_rd::NativeEvent::Frame(jpeg_bytes)) => {
                        stat_frames = stat_frames.saturating_add(1);
                        stat_bytes = stat_bytes.saturating_add(jpeg_bytes.len() as u64);
                        last_frame_sent_at = Some(Instant::now());
                        let destination = direct_out_tx.as_ref().unwrap_or(&out_tx);
                        if let Err(failed) = destination.send(Outbound::Jpeg(jpeg_bytes)) {
                            direct_out_tx = None;
                            direct_in_rx = None;
                            relay_pacer.reset();
                            native_session.set_relay_video(true);
                            if out_tx.send(failed.0).is_err() { break; }
                        }
                    }
                    Some(platform_rd::NativeEvent::VideoPending(pending, delay)) => {
                        if direct_out_tx.is_some() {
                            native_session.set_video_pending(pending, delay);
                        } else if !relay_pacer.enabled {
                            // On relay/loopback without viewer videoAck, avoid mistaking <1ms loopback
                            // drain for uncongested WAN; only cut bitrate on genuine loopback overflow.
                            let eff_delay = if delay >= 0.1 { 0.15 } else { 0.09 };
                            native_session.set_video_pending(pending, eff_delay);
                        } else if delay >= 0.1 && !relay_pacer.is_full() {
                            native_session.set_video_pending(false, 0.15);
                        }
                    }
                    Some(platform_rd::NativeEvent::Refresh) => native_session.force_keyframe(),
                    Some(platform_rd::NativeEvent::Video(video)) => {
                        stat_frames = stat_frames.saturating_add(1);
                        stat_bytes = stat_bytes.saturating_add(video.bytes.len() as u64);
                        let yr_seq = if video.bytes.len() >= 14 {
                            Some(u32::from_be_bytes([
                                video.bytes[10],
                                video.bytes[11],
                                video.bytes[12],
                                video.bytes[13],
                            ]))
                        } else {
                            None
                        };
                        let is_relay = direct_out_tx.is_none();
                        let destination = direct_out_tx.as_ref().unwrap_or(&out_tx);
                        if destination.send(Outbound::Video(video)).is_err() {
                            if direct_out_tx.take().is_none() { break; }
                            direct_in_rx = None;
                            direct_offer_handle = None;
                            relay_pacer.reset();
                            native_session.set_relay_video(true);
                            native_session.set_video_pending(false, 0.09);
                            native_session.force_keyframe();
                        } else if is_relay
                            && let Some(seq) = yr_seq
                            && relay_pacer.on_sent(seq, Instant::now())
                        {
                            native_session.set_video_pending(true, 0.0);
                        }
                    }
                    Some(platform_rd::NativeEvent::Ended(code)) => {
                        send_control_json(&out_tx, &direct_out_tx, &json!({ "type": "error", "code": code }));
                        break;
                    }
                    None => break,
                }
            }
            incoming = in_rx.recv() => {
                match incoming {
                    Some((FRAME_TYPE_JSON, payload)) => {
                        let Ok(val) = serde_json::from_slice::<Value>(&payload) else {
                            continue;
                        };
                        let (batch, unexpected_binary) = drain_coalesced_json_batch(val, &mut in_rx);
                        let was_v2 = is_v2;
                        for msg in batch {
                            handle_client_json(
                                msg,
                                &mut board,
                                &mut relay_pacer,
                                &native_session,
                                &mut is_v2,
                                &mut current_device_kind,
                                &mut current_quality,
                                &mut current_viewport,
                                &mut last_frame_sent_at,
                                &out_tx,
                                &direct_out_tx,
                            );
                        }
                        if !was_v2
                            && is_v2
                            && !direct_offer_sent
                            && let Some(ref offer) = direct_offer_handle
                        {
                            direct_offer_sent = true;
                            send_control_json(&out_tx, &None, &offer.offer_json);
                        }
                        if unexpected_binary {
                            break;
                        }
                    }
                    Some(_) => {
                        // Unexpected binary upstream frame from gateway; close cleanly.
                        break;
                    }
                    None => break,
                }
            }
        }
    }

    reader_task.abort();
    drop(direct_offer_handle);
    drop(direct_out_tx);
    native_session.stop();
    drop(out_tx);
    let _ = tokio::time::timeout(Duration::from_millis(250), writer_task).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocked_writer_discards_old_chain_and_requests_one_fresh_keyframe() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let flow = Arc::new(Mutex::new(VideoFlow::default()));
        let make = |flags| QueuedVideo::admit(&[b'Y', b'R', 1, 1, flags], &flow, &tx);
        let queue = [make(1).unwrap(), make(0).unwrap(), make(0).unwrap()];
        assert!(matches!(rx.try_recv(), Ok(platform_rd::NativeEvent::VideoPending(true, _))));
        assert!(rx.try_recv().is_err());
        for _ in 0..120 { assert!(make(0).is_none()); }
        assert!(queue.iter().all(|packet| !packet.current()));
        assert!(rx.try_recv().is_err());
        drop(queue);
        assert!(matches!(rx.try_recv(), Ok(platform_rd::NativeEvent::VideoPending(false, d)) if d >= 0.1));
        assert!(matches!(rx.try_recv(), Ok(platform_rd::NativeEvent::Refresh)));
        assert!(rx.try_recv().is_err());
        assert!(make(0).is_none());
        assert!(matches!(rx.try_recv(), Ok(platform_rd::NativeEvent::VideoPending(false, d)) if d >= 0.1));
        let keyframe = make(1).unwrap();
        assert!(matches!(rx.try_recv(), Ok(platform_rd::NativeEvent::VideoPending(true, _))));
        assert!(keyframe.current());
        drop(keyframe);
        assert!(matches!(rx.try_recv(), Ok(platform_rd::NativeEvent::VideoPending(false, _))));
        let mut delayed = make(0).unwrap();
        assert!(matches!(rx.try_recv(), Ok(platform_rd::NativeEvent::VideoPending(true, _))));
        delayed.queued -= Duration::from_millis(200);
        assert!(!delayed.current());
        drop(delayed);
        assert!(matches!(rx.try_recv(), Ok(platform_rd::NativeEvent::VideoPending(false, d)) if d >= 0.1));
        assert!(matches!(rx.try_recv(), Ok(platform_rd::NativeEvent::Refresh)));
    }

    #[test]
    fn relay_video_pacer_tightens_on_congestion_and_recovers_on_timeout() {
        let mut pacer = RelayVideoPacer::default();
        let t0 = Instant::now();
        // Before viewer ever sends videoAck, pacer stays non-blocking for legacy clients.
        assert!(!pacer.on_sent(1, t0));
        assert!(!pacer.on_sent(2, t0));
        assert!(!pacer.on_sent(3, t0));
        assert!(!pacer.on_sent(4, t0));

        // First slow ACK (>120ms) activates pacer and tightens window to 1 frame.
        let (full, delay) = pacer.on_ack(3, t0 + Duration::from_millis(160));
        assert!(pacer.enabled);
        assert_eq!(pacer.limit, 1);
        assert!(full); // seq=4 still in-flight
        assert!(delay.unwrap() >= 0.15);

        // Once seq=4 is ACKed quickly (<60ms), window reopens and restores to 3.
        let t1 = t0 + Duration::from_millis(200);
        let (full2, _) = pacer.on_ack(4, t1);
        assert!(!full2);
        assert_eq!(pacer.limit, 1); // seq=4 was sent at t0, delay=200ms

        assert!(pacer.on_sent(5, t1)); // limit=1 -> immediately full
        let (full3, d3) = pacer.on_ack(5, t1 + Duration::from_millis(35));
        assert!(!full3);
        assert!(d3.unwrap() < 0.05);
        assert_eq!(pacer.limit, 3);

        // Timeout unblocks stalled relay if ACKs stop arriving.
        assert!(!pacer.on_sent(6, t1 + Duration::from_millis(40)));
        assert!(!pacer.on_sent(7, t1 + Duration::from_millis(45)));
        assert!(pacer.on_sent(8, t1 + Duration::from_millis(50)));
        assert!(!pacer.check_timeout(t1 + Duration::from_millis(500)));
        assert!(pacer.check_timeout(t1 + Duration::from_millis(1600)));
        assert!(!pacer.is_full());

        // Gateway congestion feedback clears stale in-flight entries and clamps limit to 1.
        assert!(!pacer.on_sent(9, t1 + Duration::from_millis(1700)));
        pacer.on_congested();
        assert_eq!(pacer.limit, 1);
        assert!(pacer.on_sent(10, t1 + Duration::from_millis(1710)));
    }

    #[test]
    fn coalesces_pointer_moves_and_scrolls_without_reordering_clicks() {
        let mut batch = Vec::new();
        push_coalesced_input_value(&mut batch, json!({ "type": "pointer", "action": "move", "x": 0.1, "y": 0.1, "modifiers": 0 }));
        push_coalesced_input_value(&mut batch, json!({ "type": "pointer", "action": "move", "x": 0.5, "y": 0.6, "modifiers": 0 }));
        push_coalesced_input_value(&mut batch, json!({ "type": "pointer", "action": "down", "x": 0.5, "y": 0.6, "button": 0, "modifiers": 0 }));
        push_coalesced_input_value(&mut batch, json!({ "type": "scroll", "dx": 4.0, "dy": -10.0, "x": 0.5, "y": 0.6, "modifiers": 0 }));
        push_coalesced_input_value(&mut batch, json!({ "type": "scroll", "dx": 2.0, "dy": -15.0, "x": 0.52, "y": 0.62, "modifiers": 0 }));
        assert_eq!(batch.len(), 3);
        assert_eq!(batch[0]["x"], json!(0.5));
        assert_eq!(batch[0]["y"], json!(0.6));
        assert_eq!(batch[1]["action"], json!("down"));
        assert_eq!(batch[2]["dx"], json!(6.0));
        assert_eq!(batch[2]["dy"], json!(-25.0));
        assert_eq!(batch[2]["x"], json!(0.52));
    }

    #[test]
    fn lock_on_disconnect_defaults_true_and_round_trips_prefs() {
        let legacy: RemoteDesktopPrefs = serde_json::from_str(r#"{"enabled":true,"displayMode":"blackout"}"#).unwrap();
        assert!(legacy.lock_on_disconnect);

        let rt = tokio::runtime::Runtime::new().unwrap();
        let dir = std::env::temp_dir().join(format!("yuri-rd-lock-test-{}", std::process::id()));
        let prefs_path = dir.join("remote-desktop.json");
        let _ = fs::remove_dir_all(&dir);
        let host = RemoteDesktopHost::new_with_prefs_path(rt.handle().clone(), prefs_path.clone());
        assert!(host.status().lock_on_disconnect);
        if platform_rd::SUPPORTED {
            let st = host.set_lock_on_disconnect(false).unwrap();
            assert!(!st.lock_on_disconnect);
            let persisted = read_prefs(&prefs_path);
            assert!(!persisted.lock_on_disconnect);
            let st2 = host.set_display_mode("extend").unwrap();
            assert!(!st2.lock_on_disconnect);
            assert_eq!(st2.display_mode, "extend");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn maps_navigation_keys_and_pointer_actions() {
        assert_eq!(navigation_key_code("Enter"), Some(36));
        assert_eq!(navigation_key_code("ArrowUp"), Some(126));
        assert_eq!(navigation_key_code("Escape"), Some(53));
        assert_eq!(navigation_key_code("F12"), None);

        assert_eq!(pointer_action_code("move"), Some(0));
        assert_eq!(pointer_action_code("click"), Some(3));
        assert_eq!(pointer_action_code("right"), Some(4));
        assert_eq!(pointer_action_code("middle"), None);
    }

    #[test]
    fn maps_w3c_key_codes_for_macos_and_windows() {
        let required_codes = [
            "KeyA", "KeyZ", "Digit0", "Digit9", "F1", "F12", "Enter", "Escape", "Backspace",
            "Tab", "Space", "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash",
            "Semicolon", "Quote", "Backquote", "Comma", "Period", "Slash", "ArrowUp",
            "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
            "Delete", "Insert", "CapsLock", "ShiftLeft", "ShiftRight", "ControlLeft",
            "ControlRight", "AltLeft", "AltRight", "MetaLeft", "MetaRight", "Numpad0",
            "Numpad9", "NumpadEnter", "NumpadAdd", "NumpadSubtract", "NumpadMultiply",
            "NumpadDivide", "NumpadDecimal",
        ];
        for code in required_codes {
            assert!(
                w3c_code_to_macos_keycode(code).is_some(),
                "missing macOS keycode for {code}"
            );
            assert!(
                w3c_code_to_windows_vk(code).is_some(),
                "missing Windows VK for {code}"
            );
        }
        assert_eq!(w3c_code_to_macos_keycode("UnknownKey"), None);
        assert_eq!(w3c_code_to_windows_vk("UnknownKey"), None);
    }

    #[test]
    fn normalizes_resolutions_for_desktop_tablet_and_android_phones() {
        // Desktop Retina 1440x900 @ 2x -> HiDPI enabled, auto cap 2560x1440
        let d = normalize_remote_resolution(1441, 901, 2.0, DeviceKind::Desktop, QualityPreset::Auto);
        assert_eq!(d.logical_w % 2, 0);
        assert_eq!(d.logical_h % 2, 0);
        assert_eq!((d.logical_w, d.logical_h), (1440, 900));
        assert!(d.hi_dpi);
        assert_eq!((d.max_pixel_w, d.max_pixel_h), (2560, 1440));

        // Desktop 4K 3840x2160 @ 2x -> hi_dpi false because > 2560x1440 logical
        let d4k = normalize_remote_resolution(3840, 2160, 2.0, DeviceKind::Desktop, QualityPreset::High);
        assert_eq!((d4k.logical_w, d4k.logical_h), (3840, 2160));
        assert!(!d4k.hi_dpi);
        assert_eq!((d4k.max_pixel_w, d4k.max_pixel_h), (3840, 2160));

        // Tablet 1194x834 @ 2x
        let tab = normalize_remote_resolution(1194, 834, 2.0, DeviceKind::Tablet, QualityPreset::Auto);
        assert_eq!((tab.logical_w, tab.logical_h), (1194, 834));
        assert!(tab.hi_dpi);

        // Android/iOS small-screen phone (360x800 @ 3x, portrait) -> 800x1280 exact 2x HiDPI
        let android_port =
            normalize_remote_resolution(360, 800, 3.0, DeviceKind::Phone, QualityPreset::Auto);
        assert_eq!(android_port.logical_w % 2, 0);
        assert_eq!(android_port.logical_h % 2, 0);
        assert_eq!((android_port.logical_w, android_port.logical_h), (800, 1280));
        assert!(android_port.hi_dpi);
        assert_eq!((android_port.max_pixel_w, android_port.max_pixel_h), (1600, 2560));

        // Android/iOS small-screen phone (800x360 @ 3x, landscape) -> 1280x720 exact 2x HiDPI 16:9
        let android_land =
            normalize_remote_resolution(800, 360, 3.0, DeviceKind::Phone, QualityPreset::Auto);
        assert_eq!(android_land.logical_w % 2, 0);
        assert_eq!(android_land.logical_h % 2, 0);
        assert_eq!((android_land.logical_w, android_land.logical_h), (1280, 720));
        assert!(android_land.hi_dpi);
        assert_eq!((android_land.max_pixel_w, android_land.max_pixel_h), (2560, 1440));

        // Extreme tall aspect phone (200x900) clamps portrait aspect to 1.60 (800x1280)
        let extreme =
            normalize_remote_resolution(200, 900, 1.0, DeviceKind::Phone, QualityPreset::Saver);
        assert_eq!(extreme.logical_w, 800);
        assert_eq!(extreme.logical_h, 1280);
        assert!(!extreme.hi_dpi);
        assert_eq!((extreme.max_pixel_w, extreme.max_pixel_h), (1080, 1920));
    }

    #[test]
    fn direct_cipher_round_trips_and_rejects_replay_and_wrong_direction() {
        let key = [0x42u8; 32];
        let mut client = DirectCipher::new(&key, false).unwrap();
        let mut host = DirectCipher::new(&key, true).unwrap();

        let wire = client.seal_record(FRAME_TYPE_JSON, br#"{"type":"direct-auth"}"#).unwrap();
        let (kind, body) = host.open_record(&wire[4..]).unwrap();
        assert_eq!(kind, FRAME_TYPE_JSON);
        assert_eq!(body, br#"{"type":"direct-auth"}"#);

        // Replay of the exact same record MUST fail.
        assert_eq!(host.open_record(&wire[4..]).unwrap_err(), "direct_replay_rejected");

        // Wrong direction (host trying to decrypt its own H2C record) MUST fail.
        let h2c = host.seal_record(FRAME_TYPE_VIDEO, b"YR\x01\x01payload").unwrap();
        assert_eq!(host.open_record(&h2c[4..]).unwrap_err(), "direct_wrong_direction");

        // Client decrypts H2C cleanly.
        let (k2, b2) = client.open_record(&h2c[4..]).unwrap();
        assert_eq!(k2, FRAME_TYPE_VIDEO);
        assert_eq!(b2, b"YR\x01\x01payload");

        // Tampering ciphertext MUST fail GCM authentication.
        let mut tampered = client.seal_record(FRAME_TYPE_JSON, b"{}").unwrap();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xff;
        assert_eq!(host.open_record(&tampered[4..]).unwrap_err(), "direct_decrypt_failed");
    }

    #[test]
    fn round_trips_binary_framing_and_enforces_size_bounds() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let (mut client, mut server) = tokio::io::duplex(64 * 1024);
            let sample_json = json!({ "type": "ready", "width": 1440, "height": 900, "zoomQuality": true });
            let sample_jpeg = vec![0xffu8, 0xd8, 0x01, 0x02, 0xff, 0xd9];
            let sample_video = b"YR\x01\x01\x03\x00\x05\x00\x02\xd0\x00\x00\x00\x01\x00\x00\x00\x00\x00\x01\x67".to_vec();

            write_json_frame(&mut client, &sample_json).await.unwrap();
            write_frame(&mut client, FRAME_TYPE_JPEG, &sample_jpeg).await.unwrap();
            write_frame(&mut client, FRAME_TYPE_VIDEO, &sample_video).await.unwrap();
            drop(client);

            let (k1, p1) = read_frame(&mut server).await.unwrap().unwrap();
            assert_eq!(k1, FRAME_TYPE_JSON);
            assert_eq!(serde_json::from_slice::<Value>(&p1).unwrap(), sample_json);

            let (k2, p2) = read_frame(&mut server).await.unwrap().unwrap();
            assert_eq!(k2, FRAME_TYPE_JPEG);
            assert_eq!(p2, sample_jpeg);

            let (k3, p3) = read_frame(&mut server).await.unwrap().unwrap();
            assert_eq!(k3, FRAME_TYPE_VIDEO);
            assert_eq!(p3, sample_video);

            assert!(read_frame(&mut server).await.unwrap().is_none());
        });
    }

    #[test]
    fn persists_preferences_atomically_and_rejects_disabled_tickets() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let dir = std::env::temp_dir().join(format!("yuri-rd-test-{}", std::process::id()));
        let prefs_path = dir.join(PREFS_FILE_NAME);
        let _ = fs::remove_dir_all(&dir);

        let host = RemoteDesktopHost::new_with_prefs_path(rt.handle().clone(), prefs_path.clone());
        let st = host.status();
        assert!(!st.enabled);
        assert_eq!(st.display_mode, "curtain");
        // Issuing a ticket while disabled must fail closed.
        let err = host.issue_session_ticket().unwrap_err();
        if cfg!(any(target_os = "macos", target_os = "windows")) {
            assert_eq!(err.0, "disabled");
            let updated = host.set_display_mode("blackout").unwrap();
            assert_eq!(updated.display_mode, "blackout");
            assert_eq!(host.set_display_mode("invalid").unwrap_err(), "invalid_setting");
            let reloaded = RemoteDesktopHost::new_with_prefs_path(rt.handle().clone(), prefs_path.clone());
            assert_eq!(reloaded.status().display_mode, "blackout");
        } else {
            assert_eq!(err.0, "unsupported");
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
