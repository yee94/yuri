use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use percent_encoding::{AsciiSet, CONTROLS, NON_ALPHANUMERIC, utf8_percent_encode};
use ring::digest::{SHA256, digest};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

use crate::os::{app_data_dir, guess_mime, random_uuid, write_atomic_private};

pub(crate) const RESOURCE_TEXT_LIMIT: usize = 1_000_000;
pub(crate) const RESOURCE_BINARY_LIMIT: usize = 25 * 1024 * 1024;
pub(crate) const MAX_LEASES: usize = 64;
pub(crate) const IMAGE_CACHE_MAX_ENTRIES: usize = 64;
pub(crate) const IMAGE_CACHE_MAX_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const IMAGE_CACHE_MAX_ITEM_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const DISK_IMAGE_CACHE_MAX_ENTRIES: usize = 256;
pub(crate) const DISK_IMAGE_CACHE_MAX_BYTES: usize = 128 * 1024 * 1024;
const DISK_IMAGE_CACHE_FORMAT_VERSION: u32 = 1;

const URI_COMPONENT_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'&')
    .add(b'+')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

#[derive(Clone)]
pub(crate) struct ResourceLease {
    pub(crate) host_id: String,
    pub(crate) path: PathBuf,
    pub(crate) file_name: String,
    pub(crate) created_ms: u64,
}

pub(crate) fn encode_uri_component(input: &str) -> String {
    utf8_percent_encode(input, URI_COMPONENT_SET).to_string()
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let hash = digest(&SHA256, bytes);
    let mut out = String::with_capacity(64);
    for byte in hash.as_ref() {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn has_drive_root(path: &str) -> bool {
    matches!(path.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', b'/' | b'\\', ..])
}

pub(crate) fn file_uri_from_host_path(host_path: &str) -> Result<String, String> {
    let normalized = if host_path.starts_with('/') {
        host_path.to_owned()
    } else if has_drive_root(host_path) {
        format!("/{}", host_path.replace('\\', "/"))
    } else {
        return Err("invalid_attachment_path".to_owned());
    };
    let mut url = Url::parse("file:///").map_err(|_| "invalid_attachment_path".to_owned())?;
    {
        let mut segments = url
            .path_segments_mut()
            .map_err(|_| "invalid_attachment_path".to_owned())?;
        segments.clear();
        for part in normalized.split('/').filter(|s| !s.is_empty()) {
            segments.push(part);
        }
    }
    Ok(url.into())
}

pub(crate) fn validate_resource_path(raw: &str) -> Result<String, String> {
    if !(raw.starts_with('/') || has_drive_root(raw))
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control())
        || raw.split('/').any(|seg| seg == "." || seg == "..")
    {
        return Err("invalid_resource_path".to_owned());
    }
    Ok(raw.to_owned())
}

pub(crate) fn classify_resource_kind(
    path: &str,
    mime: &str,
    is_binary: bool,
    contains_null: bool,
) -> &'static str {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let media_type = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();

    if matches!(ext.as_str(), "m3u" | "m3u8" | "pls" | "mpd")
        || matches!(
            media_type.as_str(),
            "application/vnd.apple.mpegurl"
                | "application/x-mpegurl"
                | "audio/mpegurl"
                | "audio/x-mpegurl"
                | "application/dash+xml"
        )
    {
        return "binary";
    }
    if ext == "svg" || media_type == "image/svg+xml" {
        return "svg";
    }
    if matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "heic" | "heif" | "bmp" | "tiff" | "tif" | "avif"
    ) || (media_type.starts_with("image/") && media_type != "image/svg+xml")
    {
        return "image";
    }
    if ext == "pdf" || media_type == "application/pdf" {
        return "pdf";
    }
    if media_type.starts_with("video/")
        || matches!(ext.as_str(), "mp4" | "m4v" | "webm" | "mov" | "ogv" | "ogg")
    {
        return "video";
    }
    if media_type.starts_with("audio/")
        || matches!(
            ext.as_str(),
            "mp3" | "m4a" | "aac" | "wav" | "wave" | "aif" | "aiff" | "caf" | "flac" | "oga" | "opus"
        )
    {
        return "audio";
    }
    if is_binary || contains_null {
        "binary"
    } else {
        "text"
    }
}

pub(crate) fn preview_mode_for_kind(kind: &str) -> &'static str {
    match kind {
        "image" | "pdf" => "quicklook",
        "svg" => "svg-image",
        "video" | "audio" => "avkit",
        _ => "unsupported",
    }
}

pub(crate) fn normalized_image_mime(path: &str, response_ct: &str) -> String {
    let ct = response_ct
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if ct.starts_with("image/") {
        return ct;
    }
    let guessed = guess_mime(Path::new(path));
    if guessed.starts_with("image/") {
        return guessed.to_owned();
    }
    "image/png".to_owned()
}

/// Extract pixel dimensions from PNG, GIF, JPEG, WebP, or BMP headers without extra crates.
pub(crate) fn parse_image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    // PNG: 8-byte signature + IHDR chunk (width at 16..20, height at 20..24)
    if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    // GIF87a / GIF89a
    if bytes.len() >= 10 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    // BMP
    if bytes.len() >= 26 && &bytes[0..2] == b"BM" {
        let w = i32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]).unsigned_abs();
        let h = i32::from_le_bytes([bytes[22], bytes[23], bytes[24], bytes[25]]).unsigned_abs();
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    // WebP (RIFF....WEBP)
    if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        let chunk = &bytes[12..16];
        if chunk == b"VP8X" && bytes.len() >= 30 {
            let w = 1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16));
            let h = 1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16));
            if w > 0 && h > 0 {
                return Some((w, h));
            }
        } else if chunk == b"VP8L" && bytes.len() >= 25 && bytes[20] == 0x2f {
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            let w = (bits & 0x3fff) + 1;
            let h = ((bits >> 14) & 0x3fff) + 1;
            if w > 0 && h > 0 {
                return Some((w, h));
            }
        } else if chunk == b"VP8 " && bytes.len() >= 30 && &bytes[23..26] == b"\x9d\x01\x2a" {
            let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3fff) as u32;
            let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3fff) as u32;
            if w > 0 && h > 0 {
                return Some((w, h));
            }
        }
    }
    // JPEG SOF0/SOF1/SOF2
    if bytes.len() >= 4 && bytes[0] == 0xff && bytes[1] == 0xd8 {
        let mut i = 2;
        while i + 9 < bytes.len() {
            if bytes[i] != 0xff {
                i += 1;
                continue;
            }
            while i < bytes.len() && bytes[i] == 0xff {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let marker = bytes[i];
            i += 1;
            if matches!(marker, 0xd8 | 0xd9 | 0x01) || (0xd0..=0xd7).contains(&marker) {
                continue;
            }
            if i + 2 > bytes.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
            if seg_len < 2 || i + seg_len > bytes.len() {
                break;
            }
            if matches!(marker, 0xc0 | 0xc1 | 0xc2) && seg_len >= 7 {
                let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
                let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                if w > 0 && h > 0 {
                    return Some((w, h));
                }
            }
            i += seg_len;
        }
    }
    None
}

pub(crate) fn remote_headers_and_prefix(
    remote_target: &Value,
) -> Result<(String, HashMap<String, String>), String> {
    let host_id = remote_target
        .get("hostId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "invalid_remote_target".to_owned())?;
    let instance_id = remote_target
        .get("instanceId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "invalid_remote_target".to_owned())?;
    let mut headers = HashMap::new();
    headers.insert("x-yuri-target-instance".into(), instance_id.to_owned());
    if let Some(sg) = remote_target
        .get("scopeGeneration")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        headers.insert("x-yuri-target-scope-generation".into(), sg.to_owned());
    }
    let prefix = format!(
        "/api/hosts/{}",
        utf8_percent_encode(host_id, NON_ALPHANUMERIC)
    );
    Ok((prefix, headers))
}

pub(crate) fn resource_leases_root() -> PathBuf {
    app_data_dir().join("resource-leases")
}

pub(crate) fn sanitize_file_name(path: &str) -> String {
    let base = Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("resource")
        .trim();
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c.is_control() {
                '-'
            } else {
                c
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "resource".to_owned()
    } else {
        cleaned
    }
}

pub(crate) fn materialize_lease(
    host_id: &str,
    path: &str,
    bytes: &[u8],
) -> Result<(String, ResourceLease), String> {
    let (lease_id, lease) = new_resource_lease(host_id, path);
    write_atomic_private(&lease.path, bytes)?;
    Ok((lease_id, lease))
}

pub(crate) fn new_resource_lease(host_id: &str, path: &str) -> (String, ResourceLease) {
    let lease_id = random_uuid();
    let file_name = sanitize_file_name(path);
    let dir = resource_leases_root().join(&lease_id);
    let file_path = dir.join(&file_name);
    let created_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    (
        lease_id,
        ResourceLease {
            host_id: host_id.to_owned(),
            path: file_path,
            file_name,
            created_ms,
        },
    )
}

pub(crate) fn remove_lease_files(lease: &ResourceLease) {
    if let Some(parent) = lease.path.parent() {
        let _ = std::fs::remove_dir_all(parent);
    }
}

pub(crate) fn build_resource_content(
    path: &str,
    mime: &str,
    bytes: &[u8],
    lease_id: &str,
    stat: Option<(u64, f64, bool)>,
) -> Result<Value, String> {
    let is_binary = stat.map(|s| s.2).unwrap_or(false);
    let contains_null = bytes.contains(&0);
    let kind = classify_resource_kind(path, mime, is_binary, contains_null);
    let preview = preview_mode_for_kind(kind);

    let mut obj = serde_json::Map::new();
    obj.insert("kind".into(), json!(kind));
    obj.insert("preview".into(), json!(preview));
    obj.insert("lease".into(), json!(lease_id));
    obj.insert("size".into(), json!(bytes.len()));
    if let Some((size, mtime_ms, binary)) = stat {
        obj.insert(
            "stat".into(),
            json!({
                "size": size,
                "mtimeMs": mtime_ms,
                "isBinary": binary,
            }),
        );
    }

    match kind {
        "image" => {
            let img_mime = normalized_image_mime(path, mime);
            let encoded = STANDARD.encode(bytes);
            obj.insert(
                "thumbnail".into(),
                Value::String(format!("data:{img_mime};base64,{encoded}")),
            );
            if let Some((w, h)) = parse_image_dimensions(bytes) {
                obj.insert("width".into(), json!(w));
                obj.insert("height".into(), json!(h));
            }
        }
        "svg" => {
            let encoded = STANDARD.encode(bytes);
            obj.insert(
                "thumbnail".into(),
                Value::String(format!("data:image/svg+xml;base64,{encoded}")),
            );
            if let Ok(svg_text) = std::str::from_utf8(bytes) {
                obj.insert("text".into(), Value::String(svg_text.to_owned()));
            }
        }
        "text" => {
            let utf8 = std::str::from_utf8(bytes)
                .map_err(|_| "resource_invalid_utf8".to_owned())?;
            obj.insert("text".into(), Value::String(utf8.to_owned()));
        }
        _ => {}
    }

    Ok(Value::Object(obj))
}

/// Attaches a local `file://` `mediaUrl` for desktop video/audio leases so the in-app
/// `<Video>` player can stream the materialized lease file directly inside the gallery.
pub(crate) fn attach_desktop_media_url(content: &mut Value, lease_path: &Path) {
    let Some(obj) = content.as_object_mut() else {
        return;
    };
    let is_media = matches!(
        obj.get("kind").and_then(Value::as_str),
        Some("video" | "audio")
    );
    if !is_media {
        return;
    }
    if let Ok(uri) = file_uri_from_host_path(&lease_path.to_string_lossy()) {
        obj.insert("mediaUrl".into(), Value::String(uri));
    }
}

/// Matches iOS/Android `ResourceBridge`: prompt attachment files under `prompt-attachments` or
/// `yuri-prompt-*` are content-immutable once written.
pub(crate) fn is_immutable_prompt_attachment(path: &str) -> bool {
    let mut count = 0usize;
    let mut has_prompt_attachments = false;
    for part in path.split('/').filter(|s| !s.is_empty()) {
        count += 1;
        if part.starts_with("yuri-prompt-") {
            return true;
        }
        if part == "prompt-attachments" {
            has_prompt_attachments = true;
        }
    }
    has_prompt_attachments && count >= 3
}

#[derive(Clone)]
pub(crate) struct CachedDesktopImage {
    pub(crate) host_id: String,
    pub(crate) kind: String,
    pub(crate) preview: String,
    pub(crate) mime: String,
    pub(crate) bytes: Arc<Vec<u8>>,
    pub(crate) thumbnail: String,
    pub(crate) text: Option<String>,
    pub(crate) width: Option<u32>,
    pub(crate) height: Option<u32>,
    pub(crate) stat: Option<(u64, f64, bool)>,
}

fn thumbnail_mime_from_data_uri(thumbnail: &str, kind: &str) -> String {
    if let Some(rest) = thumbnail.strip_prefix("data:")
        && let Some((mime, _)) = rest.split_once(";base64,")
        && !mime.trim().is_empty()
    {
        return mime.trim().to_owned();
    }
    if kind == "svg" {
        "image/svg+xml".to_owned()
    } else {
        "image/png".to_owned()
    }
}

impl CachedDesktopImage {
    pub(crate) fn from_resource_content(
        host_id: &str,
        bytes: Arc<Vec<u8>>,
        content: &Value,
        stat: Option<(u64, f64, bool)>,
    ) -> Option<Self> {
        let obj = content.as_object()?;
        let kind = obj.get("kind").and_then(Value::as_str)?;
        if kind != "image" && kind != "svg" {
            return None;
        }
        let thumbnail = obj
            .get("thumbnail")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())?
            .to_owned();
        let mime = thumbnail_mime_from_data_uri(&thumbnail, kind);
        let preview = obj
            .get("preview")
            .and_then(Value::as_str)
            .unwrap_or_else(|| preview_mode_for_kind(kind))
            .to_owned();
        let text = obj.get("text").and_then(Value::as_str).map(str::to_owned);
        let width = obj
            .get("width")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        let height = obj
            .get("height")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        Some(Self {
            host_id: host_id.to_owned(),
            kind: kind.to_owned(),
            preview,
            mime,
            bytes,
            thumbnail,
            text,
            width,
            height,
            stat,
        })
    }

    pub(crate) fn matches_stat(&self, size: u64, mtime_ms: f64, is_binary: bool) -> bool {
        match self.stat {
            Some((s, m, b)) => s == size && m.to_bits() == mtime_ms.to_bits() && b == is_binary,
            None => false,
        }
    }

    pub(crate) fn approx_bytes(&self) -> usize {
        self.bytes.len()
            + self.thumbnail.len()
            + self.text.as_ref().map_or(0, String::len)
    }

    pub(crate) fn to_resource_content(&self, lease_id: &str) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert("kind".into(), json!(self.kind));
        obj.insert("preview".into(), json!(self.preview));
        obj.insert("lease".into(), json!(lease_id));
        obj.insert("size".into(), json!(self.bytes.len()));
        if let Some((size, mtime_ms, binary)) = self.stat {
            obj.insert(
                "stat".into(),
                json!({
                    "size": size,
                    "mtimeMs": mtime_ms,
                    "isBinary": binary,
                }),
            );
        }
        obj.insert("thumbnail".into(), Value::String(self.thumbnail.clone()));
        if let Some(w) = self.width {
            obj.insert("width".into(), json!(w));
        }
        if let Some(h) = self.height {
            obj.insert("height".into(), json!(h));
        }
        if let Some(ref t) = self.text {
            obj.insert("text".into(), Value::String(t.clone()));
        }
        Value::Object(obj)
    }
}

#[derive(Serialize, Deserialize)]
struct DiskImageCacheMeta {
    version: u32,
    key: String,
    host_id: String,
    kind: String,
    preview: String,
    mime: String,
    size: usize,
    width: Option<u32>,
    height: Option<u32>,
    stat_size: Option<u64>,
    stat_mtime_ms: Option<f64>,
    stat_is_binary: Option<bool>,
    accessed_ms: u64,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn desktop_image_cache_root() -> PathBuf {
    app_data_dir().join("image-cache")
}

fn disk_host_tag(host_id: &str) -> String {
    sha256_hex(host_id.as_bytes())[..16].to_owned()
}

fn disk_partition_name(host_id: &str, auth_id: Option<&str>) -> Option<String> {
    let auth = auth_id?.trim();
    if host_id.trim().is_empty() || auth.is_empty() || auth == "legacy" {
        return None;
    }
    let partition_hash = sha256_hex(format!("yuri.desktop.image.cache.v1\0{host_id}\0{auth}").as_bytes());
    Some(format!("{}_{}", disk_host_tag(host_id), partition_hash))
}

fn prune_disk_image_cache(disk_root: &Path, max_entries: usize, max_bytes: usize) {
    let Ok(partitions) = std::fs::read_dir(disk_root) else {
        return;
    };
    let mut entries: Vec<(PathBuf, u64, usize)> = Vec::new();
    let mut total_bytes: usize = 0;

    for part in partitions.flatten() {
        let part_path = part.path();
        if !part_path.is_dir() {
            continue;
        }
        let Ok(children) = std::fs::read_dir(&part_path) else {
            continue;
        };
        for child in children.flatten() {
            let entry_dir = child.path();
            if !entry_dir.is_dir() {
                continue;
            }
            let meta_path = entry_dir.join("meta.json");
            let data_path = entry_dir.join("data.bin");
            let parsed = std::fs::read(&meta_path)
                .ok()
                .and_then(|raw| serde_json::from_slice::<DiskImageCacheMeta>(&raw).ok());
            let data_len = std::fs::metadata(&data_path).ok().map(|m| m.len() as usize);
            match (parsed, data_len) {
                (Some(meta), Some(len))
                    if meta.version == DISK_IMAGE_CACHE_FORMAT_VERSION && meta.size == len =>
                {
                    total_bytes = total_bytes.saturating_add(len);
                    entries.push((entry_dir, meta.accessed_ms, len));
                }
                _ => {
                    let _ = std::fs::remove_dir_all(&entry_dir);
                }
            }
        }
    }

    if entries.len() <= max_entries && total_bytes <= max_bytes {
        return;
    }
    entries.sort_by_key(|(_, accessed_ms, _)| *accessed_ms);
    let mut remaining = entries.len();
    for (dir, _, len) in entries {
        if remaining <= max_entries && total_bytes <= max_bytes {
            break;
        }
        let _ = std::fs::remove_dir_all(&dir);
        remaining = remaining.saturating_sub(1);
        total_bytes = total_bytes.saturating_sub(len);
    }
}

struct DesktopImageCacheSlot {
    image: CachedDesktopImage,
    approx_bytes: usize,
    last_used: u64,
}

/// Two-tier bounded, host/authorization-isolated LRU cache for Desktop `resources.read`
/// image/SVG payloads: L1 in-memory LRU + L2 persistent disk cache under `app_data_dir()/image-cache`
/// (matching Electron's `bufferedImages` + `runtime-file-store` and mobile `ResourceImageCache`).
pub(crate) struct DesktopImageCache {
    entries: HashMap<String, DesktopImageCacheSlot>,
    total_bytes: usize,
    seq: u64,
    epoch: u64,
    max_entries: usize,
    max_bytes: usize,
    max_item_bytes: usize,
    disk_root: PathBuf,
    disk_max_entries: usize,
    disk_max_bytes: usize,
}

impl DesktopImageCache {
    pub(crate) fn new() -> Self {
        Self::with_limits_and_dir(
            IMAGE_CACHE_MAX_ENTRIES,
            IMAGE_CACHE_MAX_BYTES,
            IMAGE_CACHE_MAX_ITEM_BYTES,
            desktop_image_cache_root(),
            DISK_IMAGE_CACHE_MAX_ENTRIES,
            DISK_IMAGE_CACHE_MAX_BYTES,
        )
    }

    #[cfg(test)]
    pub(crate) fn with_limits(
        max_entries: usize,
        max_bytes: usize,
        max_item_bytes: usize,
    ) -> Self {
        Self::with_limits_and_dir(
            max_entries,
            max_bytes,
            max_item_bytes,
            std::env::temp_dir().join(format!("yuri-img-cache-test-{}", random_uuid())),
            DISK_IMAGE_CACHE_MAX_ENTRIES,
            DISK_IMAGE_CACHE_MAX_BYTES,
        )
    }

    pub(crate) fn with_limits_and_dir(
        max_entries: usize,
        max_bytes: usize,
        max_item_bytes: usize,
        disk_root: PathBuf,
        disk_max_entries: usize,
        disk_max_bytes: usize,
    ) -> Self {
        Self {
            entries: HashMap::new(),
            total_bytes: 0,
            seq: 0,
            epoch: 0,
            max_entries: max_entries.max(1),
            max_bytes: max_bytes.max(1),
            max_item_bytes: max_item_bytes.max(1),
            disk_root,
            disk_max_entries: disk_max_entries.max(1),
            disk_max_bytes: disk_max_bytes.max(1),
        }
    }

    pub(crate) fn current_epoch(&self) -> u64 {
        self.epoch
    }

    pub(crate) fn disk_config(&self) -> (PathBuf, usize, usize, usize) {
        (
            self.disk_root.clone(),
            self.disk_max_entries,
            self.disk_max_bytes,
            self.max_item_bytes,
        )
    }

    /// Keyed by `(host_id, auth_id, remote_tag, path)` so local/SSH ephemeral port changes
    /// across restarts still hit the L2 disk cache while credential rotation invalidates it.
    pub(crate) fn file_key(
        host_id: &str,
        auth_id: Option<&str>,
        remote_tag: &str,
        path: &str,
    ) -> String {
        let joined = format!(
            "file\0{host_id}\0{}\0{remote_tag}\0{path}",
            auth_id.unwrap_or("")
        );
        sha256_hex(joined.as_bytes())
    }

    pub(crate) fn contact_key(
        host_id: &str,
        auth_id: Option<&str>,
        assistant_id: &str,
        attachment_id: &str,
        expected_sha: &str,
        expected_size: usize,
    ) -> String {
        let joined = format!(
            "contact\0{host_id}\0{}\0{assistant_id}\0{attachment_id}\0{expected_sha}\0{expected_size}",
            auth_id.unwrap_or("")
        );
        sha256_hex(joined.as_bytes())
    }

    pub(crate) fn read_from_disk(
        disk_root: &Path,
        host_id: &str,
        auth_id: Option<&str>,
        key: &str,
        expected_stat: Option<(u64, f64, bool)>,
    ) -> Option<CachedDesktopImage> {
        let partition = disk_partition_name(host_id, auth_id)?;
        let entry_dir = disk_root.join(&partition).join(key);
        let meta_path = entry_dir.join("meta.json");
        let data_path = entry_dir.join("data.bin");
        let raw_meta = std::fs::read(&meta_path).ok()?;
        let mut meta = match serde_json::from_slice::<DiskImageCacheMeta>(&raw_meta) {
            Ok(m)
                if m.version == DISK_IMAGE_CACHE_FORMAT_VERSION
                    && m.key == key
                    && m.host_id == host_id
                    && (m.kind == "image" || m.kind == "svg") =>
            {
                m
            }
            _ => {
                let _ = std::fs::remove_dir_all(&entry_dir);
                return None;
            }
        };

        let cached_stat = match (meta.stat_size, meta.stat_mtime_ms, meta.stat_is_binary) {
            (Some(s), Some(m), Some(b)) => Some((s, m, b)),
            _ => None,
        };
        if let Some((exp_size, exp_mtime, exp_bin)) = expected_stat {
            let matches = matches!(
                cached_stat,
                Some((s, m, b)) if s == exp_size && m.to_bits() == exp_mtime.to_bits() && b == exp_bin
            );
            if !matches {
                let _ = std::fs::remove_dir_all(&entry_dir);
                return None;
            }
        }

        let bytes = match std::fs::read(&data_path) {
            Ok(b) if b.len() == meta.size => b,
            _ => {
                let _ = std::fs::remove_dir_all(&entry_dir);
                return None;
            }
        };

        let encoded = STANDARD.encode(&bytes);
        let thumbnail = format!("data:{};base64,{encoded}", meta.mime);
        let text = if meta.kind == "svg" {
            std::str::from_utf8(&bytes).ok().map(str::to_owned)
        } else {
            None
        };

        meta.accessed_ms = now_epoch_ms();
        if let Ok(updated) = serde_json::to_vec(&meta) {
            let _ = write_atomic_private(&meta_path, &updated);
        }

        Some(CachedDesktopImage {
            host_id: meta.host_id,
            kind: meta.kind,
            preview: meta.preview,
            mime: meta.mime,
            bytes: Arc::new(bytes),
            thumbnail,
            text,
            width: meta.width,
            height: meta.height,
            stat: cached_stat,
        })
    }

    pub(crate) fn write_to_disk(
        disk_root: &Path,
        auth_id: Option<&str>,
        key: &str,
        image: &CachedDesktopImage,
        max_entries: usize,
        max_bytes: usize,
        max_item_bytes: usize,
    ) {
        let Some(partition) = disk_partition_name(&image.host_id, auth_id) else {
            return;
        };
        if image.bytes.is_empty() || image.bytes.len() > max_item_bytes {
            return;
        }
        let entry_dir = disk_root.join(&partition).join(key);
        let data_path = entry_dir.join("data.bin");
        let meta_path = entry_dir.join("meta.json");
        if write_atomic_private(&data_path, image.bytes.as_slice()).is_err() {
            let _ = std::fs::remove_dir_all(&entry_dir);
            return;
        }
        let meta = DiskImageCacheMeta {
            version: DISK_IMAGE_CACHE_FORMAT_VERSION,
            key: key.to_owned(),
            host_id: image.host_id.clone(),
            kind: image.kind.clone(),
            preview: image.preview.clone(),
            mime: image.mime.clone(),
            size: image.bytes.len(),
            width: image.width,
            height: image.height,
            stat_size: image.stat.map(|s| s.0),
            stat_mtime_ms: image.stat.map(|s| s.1),
            stat_is_binary: image.stat.map(|s| s.2),
            accessed_ms: now_epoch_ms(),
        };
        let Ok(encoded_meta) = serde_json::to_vec(&meta) else {
            let _ = std::fs::remove_dir_all(&entry_dir);
            return;
        };
        if write_atomic_private(&meta_path, &encoded_meta).is_err() {
            let _ = std::fs::remove_dir_all(&entry_dir);
            return;
        }
        prune_disk_image_cache(disk_root, max_entries, max_bytes);
    }

    pub(crate) fn remove_host_on_disk(disk_root: &Path, host_id: &str) {
        let prefix = format!("{}_", disk_host_tag(host_id));
        let Ok(entries) = std::fs::read_dir(disk_root) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_string_lossy().starts_with(&prefix) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }

    pub(crate) fn clear_disk(disk_root: &Path) {
        let _ = std::fs::remove_dir_all(disk_root);
    }

    pub(crate) fn get(
        &mut self,
        key: &str,
        expected_stat: Option<(u64, f64, bool)>,
    ) -> Option<CachedDesktopImage> {
        let matches = {
            let slot = self.entries.get(key)?;
            match expected_stat {
                Some((sz, mtime, is_bin)) => slot.image.matches_stat(sz, mtime, is_bin),
                None => true,
            }
        };
        if !matches {
            if let Some(removed) = self.entries.remove(key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.approx_bytes);
            }
            return None;
        }
        self.seq = self.seq.wrapping_add(1);
        let seq = self.seq;
        let slot = self.entries.get_mut(key)?;
        slot.last_used = seq;
        Some(slot.image.clone())
    }

    pub(crate) fn insert(
        &mut self,
        key: String,
        image: CachedDesktopImage,
        expected_epoch: u64,
    ) {
        if expected_epoch != self.epoch {
            return;
        }
        let approx_bytes = image.approx_bytes();
        if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.approx_bytes);
        }
        if approx_bytes == 0 || approx_bytes > self.max_item_bytes {
            return;
        }
        self.seq = self.seq.wrapping_add(1);
        self.total_bytes = self.total_bytes.saturating_add(approx_bytes);
        self.entries.insert(
            key,
            DesktopImageCacheSlot {
                image,
                approx_bytes,
                last_used: self.seq,
            },
        );
        while self.entries.len() > self.max_entries || self.total_bytes > self.max_bytes {
            let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, slot)| slot.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(evicted) = self.entries.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.approx_bytes);
            }
        }
    }

    pub(crate) fn remove_host(&mut self, host_id: &str) {
        self.epoch = self.epoch.wrapping_add(1);
        self.entries.retain(|_, slot| slot.image.host_id != host_id);
        self.total_bytes = self.entries.values().map(|s| s.approx_bytes).sum();
    }

    pub(crate) fn clear(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.entries.clear();
        self.total_bytes = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_media_urls_are_readable_only_inside_the_lease_root() {
        use nsh_core::access::{Access, MediaFiles, TrustedPaths};
        let manifest: Value = serde_json::from_str(include_str!("../../nsh.json")).unwrap();
        let access = Access {
            declared: nsh_engine::Capabilities::from_json(&manifest["capabilities"]).unwrap(),
            granted: None,
        };
        let data = std::env::temp_dir().join(random_uuid());
        let files = MediaFiles::new(&access, Some(&data), &TrustedPaths::default(), true);
        let dir = data.join("resource-leases/preview");
        std::fs::create_dir_all(&dir).unwrap();
        for (name, kind) in [("123456789.mp3", "audio"), ("sample 1.MP4", "video")] {
            let path = dir.join(name);
            std::fs::write(&path, [0]).unwrap();
            let mut content = build_resource_content(name, "application/octet-stream", &[0], "preview", None).unwrap();
            attach_desktop_media_url(&mut content, &path);
            assert_eq!(content["kind"], kind);
            let url = content["mediaUrl"].as_str().unwrap();
            assert!(access.media_url(url, None, Some(&files)).is_some());
        }
        let outside = data.join("outside.mp3");
        std::fs::write(&outside, [0]).unwrap();
        let url = file_uri_from_host_path(outside.to_str().unwrap()).unwrap();
        assert!(access.media_url(&url, None, Some(&files)).is_none());
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn classifies_resource_kinds_matching_model() {
        assert_eq!(classify_resource_kind("/tmp/a.png", "image/png", true, true), "image");
        assert_eq!(classify_resource_kind("/tmp/logo.svg", "image/svg+xml", false, false), "svg");
        assert_eq!(classify_resource_kind("/tmp/doc.pdf", "application/pdf", true, true), "pdf");
        assert_eq!(classify_resource_kind("/tmp/clip.mp4", "video/mp4", true, true), "video");
        assert_eq!(classify_resource_kind("/tmp/voice.m4a", "audio/mp4", true, true), "audio");
        assert_eq!(classify_resource_kind("/tmp/stream.m3u8", "application/vnd.apple.mpegurl", false, false), "binary");
        assert_eq!(classify_resource_kind("/tmp/readme.md", "text/markdown", false, false), "text");
    }

    #[test]
    fn parses_png_and_gif_dimensions() {
        let mut png = vec![0u8; 24];
        png[0..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        png[16..20].copy_from_slice(&1280u32.to_be_bytes());
        png[20..24].copy_from_slice(&720u32.to_be_bytes());
        assert_eq!(parse_image_dimensions(&png), Some((1280, 720)));

        let mut gif = vec![0u8; 10];
        gif[0..6].copy_from_slice(b"GIF89a");
        gif[6..8].copy_from_slice(&320u16.to_le_bytes());
        gif[8..10].copy_from_slice(&240u16.to_le_bytes());
        assert_eq!(parse_image_dimensions(&gif), Some((320, 240)));
    }

    #[test]
    fn builds_image_resource_content_with_thumbnail_and_dimensions() {
        let mut png = vec![0u8; 24];
        png[0..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        png[16..20].copy_from_slice(&64u32.to_be_bytes());
        png[20..24].copy_from_slice(&48u32.to_be_bytes());
        let val = build_resource_content(
            "/work/brand-topleft.png",
            "image/png",
            &png,
            "lease-1",
            Some((24, 1000.0, true)),
        )
        .expect("image content");
        assert_eq!(val["kind"], "image");
        assert_eq!(val["preview"], "quicklook");
        assert_eq!(val["lease"], "lease-1");
        assert_eq!(val["width"], 64);
        assert_eq!(val["height"], 48);
        assert!(val["thumbnail"].as_str().unwrap().starts_with("data:image/png;base64,"));
    }

    #[test]
    fn admits_normalized_drive_paths_for_host_reads() {
        for path in ["C:/Temp/a b.png", "d:/", "/tmp/image.png"] {
            assert_eq!(validate_resource_path(path).unwrap(), path);
        }
        for path in ["C:a.png", "C:/../a.png", "https://host/a.png", r"C:\Temp\a.png"] {
            assert!(validate_resource_path(path).is_err());
        }
    }

    #[test]
    fn encodes_host_paths_to_file_uris() {
        assert_eq!(
            file_uri_from_host_path("/tmp/yuri prompt/shot 1.png").unwrap(),
            "file:///tmp/yuri%20prompt/shot%201.png"
        );
        assert!(file_uri_from_host_path("relative/path.png").is_err());
    }

    #[test]
    fn detects_immutable_prompt_attachments() {
        assert!(is_immutable_prompt_attachment("/tmp/yuri-prompt-abc123/img.png"));
        assert!(is_immutable_prompt_attachment("/home/u/.yuri/prompt-attachments/123.png"));
        assert!(!is_immutable_prompt_attachment("/prompt-attachments/123.png"));
        assert!(!is_immutable_prompt_attachment("/work/docs/diagram.png"));
    }

    #[test]
    fn desktop_image_cache_validates_stat_evicts_lru_and_isolates_hosts() {
        let make_img = |host: &str, size: u64, mtime: f64, byte: u8, payload_len: usize| {
            let mut png = vec![byte; payload_len.max(24)];
            png[0..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
            png[16..20].copy_from_slice(&16u32.to_be_bytes());
            png[20..24].copy_from_slice(&12u32.to_be_bytes());
            let content = build_resource_content(
                "/work/a.png",
                "image/png",
                &png,
                "seed-lease",
                Some((size, mtime, true)),
            )
            .expect("image content");
            CachedDesktopImage::from_resource_content(
                host,
                Arc::new(png),
                &content,
                Some((size, mtime, true)),
            )
            .expect("cached image")
        };

        let mut cache = DesktopImageCache::with_limits(2, 1024 * 1024, 512 * 1024);
        let epoch0 = cache.current_epoch();
        let k1 = DesktopImageCache::file_key("host-a", Some("auth-1"), "", "/work/1.png");
        let k2 = DesktopImageCache::file_key("host-a", Some("auth-1"), "", "/work/2.png");
        let k3 = DesktopImageCache::file_key("host-b", Some("auth-1"), "", "/work/3.png");

        cache.insert(k1.clone(), make_img("host-a", 32, 100.0, 1, 32), epoch0);
        cache.insert(k2.clone(), make_img("host-a", 32, 200.0, 2, 32), epoch0);

        // Stat match hits and updates LRU recency for k1; k2 becomes oldest.
        let hit = cache.get(&k1, Some((32, 100.0, true))).expect("cache hit");
        let materialized = hit.to_resource_content("fresh-lease");
        assert_eq!(materialized["lease"], "fresh-lease");
        assert_eq!(materialized["width"], 16);
        assert_eq!(materialized["height"], 12);

        // Inserting k3 evicts k2 (LRU), keeping k1 and k3.
        cache.insert(k3.clone(), make_img("host-b", 32, 300.0, 3, 32), epoch0);
        assert!(cache.get(&k2, Some((32, 200.0, true))).is_none());
        assert!(cache.get(&k1, Some((32, 100.0, true))).is_some());

        // Stat mismatch evicts stale entry and returns None.
        assert!(cache.get(&k1, Some((32, 101.0, true))).is_none());
        assert!(cache.get(&k1, Some((32, 100.0, true))).is_none());

        // Host removal drops only target host entries and bumps epoch to block stale writes.
        cache.insert(k1.clone(), make_img("host-a", 32, 100.0, 1, 32), epoch0);
        cache.remove_host("host-a");
        assert!(cache.get(&k1, None).is_none());
        assert!(cache.get(&k3, None).is_some());
        // Stale epoch insert is ignored.
        cache.insert(k1.clone(), make_img("host-a", 32, 100.0, 1, 32), epoch0);
        assert!(cache.get(&k1, None).is_none());

        // Clear removes everything and bumps epoch.
        let epoch2 = cache.current_epoch();
        cache.clear();
        assert!(cache.get(&k3, None).is_none());
        cache.insert(k3.clone(), make_img("host-b", 32, 300.0, 3, 32), epoch2);
        assert!(cache.get(&k3, None).is_none());
    }

    #[test]
    fn desktop_image_cache_persists_to_disk_validates_stat_prunes_lru_and_isolates_auth() {
        let dir = std::env::temp_dir().join(format!("yuri-desktop-img-disk-test-{}", random_uuid()));
        let make_img = |host: &str, size: u64, mtime: f64, byte: u8| {
            let mut png = vec![byte; 48];
            png[0..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
            png[16..20].copy_from_slice(&32u32.to_be_bytes());
            png[20..24].copy_from_slice(&24u32.to_be_bytes());
            let content = build_resource_content(
                "/work/pic.png",
                "image/png",
                &png,
                "seed-lease",
                Some((size, mtime, true)),
            )
            .expect("image content");
            CachedDesktopImage::from_resource_content(
                host,
                Arc::new(png),
                &content,
                Some((size, mtime, true)),
            )
            .expect("cached image")
        };

        let k1 = DesktopImageCache::file_key("local", Some("auth-1"), "", "/work/a.png");
        let k2 = DesktopImageCache::file_key("local", Some("auth-1"), "", "/work/b.png");
        let k3 = DesktopImageCache::file_key("local", Some("auth-1"), "", "/work/c.png");
        let img1 = make_img("local", 48, 1000.0, 1);
        let img2 = make_img("local", 48, 2000.0, 2);
        let img3 = make_img("local", 48, 3000.0, 3);

        // Persist k1 and k2 (max 2 entries on disk).
        DesktopImageCache::write_to_disk(&dir, Some("auth-1"), &k1, &img1, 2, 1024 * 1024, 512 * 1024);
        std::thread::sleep(std::time::Duration::from_millis(2));
        DesktopImageCache::write_to_disk(&dir, Some("auth-1"), &k2, &img2, 2, 1024 * 1024, 512 * 1024);

        // Cold restart read hits disk with matching stat and reconstructs thumbnail + dimensions.
        let hit = DesktopImageCache::read_from_disk(&dir, "local", Some("auth-1"), &k1, Some((48, 1000.0, true)))
            .expect("disk cache hit");
        assert_eq!(hit.width, Some(32));
        assert_eq!(hit.height, Some(24));
        assert_eq!(hit.thumbnail, img1.thumbnail);
        assert_eq!(hit.bytes.as_slice(), img1.bytes.as_slice());

        // Different authorization_id cannot read auth-1's partition.
        assert!(DesktopImageCache::read_from_disk(&dir, "local", Some("auth-2"), &k1, None).is_none());
        // Legacy/missing auth never persists or reads disk.
        DesktopImageCache::write_to_disk(&dir, None, &k1, &img1, 2, 1024 * 1024, 512 * 1024);
        assert!(DesktopImageCache::read_from_disk(&dir, "local", None, &k1, None).is_none());

        // Writing k3 evicts oldest entry (k2 since k1 was just touched).
        std::thread::sleep(std::time::Duration::from_millis(2));
        DesktopImageCache::write_to_disk(&dir, Some("auth-1"), &k3, &img3, 2, 1024 * 1024, 512 * 1024);
        assert!(DesktopImageCache::read_from_disk(&dir, "local", Some("auth-1"), &k2, Some((48, 2000.0, true))).is_none());
        assert!(DesktopImageCache::read_from_disk(&dir, "local", Some("auth-1"), &k1, Some((48, 1000.0, true))).is_some());

        // Stat mismatch evicts stale disk entry.
        assert!(DesktopImageCache::read_from_disk(&dir, "local", Some("auth-1"), &k1, Some((48, 9999.0, true))).is_none());
        assert!(DesktopImageCache::read_from_disk(&dir, "local", Some("auth-1"), &k1, Some((48, 1000.0, true))).is_none());

        // Host removal cleans only that host's partitions on disk.
        let khost = DesktopImageCache::file_key("ssh-prod", Some("auth-9"), "", "/srv/x.png");
        DesktopImageCache::write_to_disk(&dir, Some("auth-9"), &khost, &make_img("ssh-prod", 48, 4000.0, 9), 4, 1024 * 1024, 512 * 1024);
        DesktopImageCache::remove_host_on_disk(&dir, "local");
        assert!(DesktopImageCache::read_from_disk(&dir, "local", Some("auth-1"), &k3, None).is_none());
        assert!(DesktopImageCache::read_from_disk(&dir, "ssh-prod", Some("auth-9"), &khost, None).is_some());

        DesktopImageCache::clear_disk(&dir);
        assert!(!dir.exists());
    }
}
