use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use percent_encoding::{AsciiSet, CONTROLS, NON_ALPHANUMERIC, utf8_percent_encode};
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};
use url::Url;

use crate::os::{app_data_dir, guess_mime, random_uuid, write_atomic_private};

pub(crate) const RESOURCE_TEXT_LIMIT: usize = 1_000_000;
pub(crate) const RESOURCE_BINARY_LIMIT: usize = 25 * 1024 * 1024;
pub(crate) const MAX_LEASES: usize = 64;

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

pub(crate) fn file_uri_from_host_path(host_path: &str) -> Result<String, String> {
    let normalized = if host_path.starts_with('/') {
        host_path.to_owned()
    } else if host_path.len() >= 3
        && host_path.as_bytes()[0].is_ascii_alphabetic()
        && host_path.as_bytes()[1] == b':'
        && (host_path.as_bytes()[2] == b'/' || host_path.as_bytes()[2] == b'\\')
    {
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
    if !raw.starts_with('/')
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
    let lease_id = random_uuid();
    let file_name = sanitize_file_name(path);
    let dir = resource_leases_root().join(&lease_id);
    let file_path = dir.join(&file_name);
    write_atomic_private(&file_path, bytes)?;
    let created_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok((
        lease_id,
        ResourceLease {
            host_id: host_id.to_owned(),
            path: file_path,
            file_name,
            created_ms,
        },
    ))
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

#[cfg(test)]
mod tests {
    use super::*;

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
    fn encodes_host_paths_to_file_uris() {
        assert_eq!(
            file_uri_from_host_path("/tmp/yuri prompt/shot 1.png").unwrap(),
            "file:///tmp/yuri%20prompt/shot%201.png"
        );
        assert!(file_uri_from_host_path("relative/path.png").is_err());
    }
}
