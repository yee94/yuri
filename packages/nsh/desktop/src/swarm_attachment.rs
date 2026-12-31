//! Swarm cross-device staged attachment upload routing, YC envelope verification,
//! and Swarm auth mutation detection for the desktop Rust bridge.

use serde_json::{Value, json};

use crate::resources::{encode_uri_component, file_uri_from_host_path};

/// Validated target for `PUT /api/yuri/swarm/catalog/session/attachment/:id`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SwarmAttachmentTarget {
    pub(crate) sid: Option<String>,
    pub(crate) project_id: Option<String>,
    pub(crate) location_id: Option<String>,
}

fn parse_optional_id_field(obj: &serde_json::Map<String, Value>, key: &str) -> Result<Option<String>, &'static str> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.chars().any(|c| c.is_control()) {
                return Err("invalid_swarm_target");
            }
            Ok(Some(trimmed.to_owned()))
        }
        Some(_) => Err("invalid_swarm_target"),
    }
}

/// Parses and strictly validates the optional `swarmTarget` argument passed to
/// `runtime.uploadStagedAttachment`.
///
/// Rejects malformed objects, control characters, targets lacking both `sid` and
/// `projectId`, and any attempt to combine `swarmTarget` with legacy `remoteTarget`.
pub(crate) fn parse_swarm_attachment_target(
    value: Option<&Value>,
    has_remote_target: bool,
) -> Result<Option<SwarmAttachmentTarget>, &'static str> {
    let Some(raw) = value.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    if has_remote_target {
        return Err("invalid_swarm_target");
    }
    let Some(obj) = raw.as_object() else {
        return Err("invalid_swarm_target");
    };
    let sid = parse_optional_id_field(obj, "sid")?;
    let project_id = parse_optional_id_field(obj, "projectId")?;
    let location_id = parse_optional_id_field(obj, "locationId")?;
    if sid.is_none() && project_id.is_none() {
        return Err("invalid_swarm_target");
    }
    Ok(Some(SwarmAttachmentTarget {
        sid,
        project_id,
        location_id,
    }))
}

/// Matches YC gateway's `ATTACHMENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i`.
pub(crate) fn is_valid_swarm_attachment_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Builds the local gateway path for binary Swarm attachment PUT:
/// `/api/yuri/swarm/catalog/session/attachment/:id?sid=...&storage=temporary`
/// (or `projectId=...[&locationId=...]&storage=temporary`).
pub(crate) fn build_swarm_attachment_upload_path(
    attachment_id: &str,
    target: &SwarmAttachmentTarget,
) -> String {
    let enc_id = encode_uri_component(attachment_id);
    let mut query_parts = Vec::with_capacity(3);
    if let Some(sid) = target.sid.as_deref() {
        query_parts.push(format!("sid={}", encode_uri_component(sid)));
    } else if let Some(project_id) = target.project_id.as_deref() {
        query_parts.push(format!("projectId={}", encode_uri_component(project_id)));
        if let Some(location_id) = target.location_id.as_deref() {
            query_parts.push(format!("locationId={}", encode_uri_component(location_id)));
        }
    }
    query_parts.push("storage=temporary".to_owned());
    format!(
        "/api/yuri/swarm/catalog/session/attachment/{enc_id}?{}",
        query_parts.join("&")
    )
}

fn is_valid_mime_token(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Some((top, sub)) = trimmed.split_once('/') else {
        return false;
    };
    !top.is_empty()
        && !sub.is_empty()
        && !sub.contains('/')
        && trimmed.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'/' | b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-')
        })
}

/// Verifies a YC `CatalogEnvelope` response from `/api/yuri/swarm/catalog/session/attachment/:id`
/// against the locally computed SHA-256 digest and byte size, and returns the verified payload
/// carrying `swarmVerified: true`.
///
/// Refuses un-enveloped legacy flat JSON responses so an un-upgraded or misrouted endpoint can
/// never masquerade as a verified Swarm writer upload.
pub(crate) fn verify_and_build_swarm_upload_response(
    decoded: &Value,
    expected_digest: &str,
    expected_size: u64,
    fallback_name: &str,
    fallback_mime: &str,
) -> Result<Value, &'static str> {
    let Some(data) = decoded.get("data").and_then(Value::as_object) else {
        return Err("attachment_upload_failed:verify");
    };
    let ok = data.get("success").and_then(Value::as_bool) == Some(true);
    let host_path = data.get("path").and_then(Value::as_str).unwrap_or("");
    let resp_sha = data.get("sha256").and_then(Value::as_str).unwrap_or("");
    let resp_size = data.get("size").and_then(Value::as_u64).unwrap_or(0);
    if !ok || resp_sha != expected_digest || resp_size != expected_size {
        return Err("attachment_upload_failed:verify");
    }
    let file_uri = file_uri_from_host_path(host_path).map_err(|_| "invalid_attachment_path")?;
    let resp_mime = data
        .get("mime")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|m| is_valid_mime_token(m))
        .unwrap_or(fallback_mime);
    Ok(json!({
        "uri": file_uri,
        "name": fallback_name,
        "mime": resp_mime,
        "size": expected_size,
        "swarmVerified": true,
    }))
}

/// Extracts an error code from either a YC nested envelope `{ error: { code } }`
/// or a legacy flat `{ code }` / `{ error }` JSON response.
pub(crate) fn extract_upload_error_code(decoded: &Value) -> &str {
    decoded
        .get("error")
        .and_then(|err| err.get("code").or(Some(err)))
        .or_else(|| decoded.get("code"))
        .and_then(Value::as_str)
        .unwrap_or("")
}

/// Returns true when a completed `runtime.request` mutates Swarm account / membership /
/// configuration state so the bridge can broadcast `desktop.swarm.authChanged` to all windows
/// without any idle polling.
pub(crate) fn is_swarm_auth_mutation(method: &str, path: &str) -> bool {
    let clean_path = path.split('?').next().unwrap_or(path);
    if method.eq_ignore_ascii_case("POST")
        && matches!(
            clean_path,
            "/api/yuri/swarm/account/register"
                | "/api/yuri/swarm/account/signIn"
                | "/api/yuri/swarm/account/redeemLoginTicket"
                | "/api/yuri/swarm/account/claimDecision"
                | "/api/yuri/swarm/account/cancelJoin"
                | "/api/yuri/swarm/account/recover"
                | "/api/yuri/swarm/account/signOut"
                | "/api/yuri/swarm/account/revoke"
                | "/api/yuri/swarm/account/approve"
        )
    {
        return true;
    }
    matches!(
        method.to_ascii_uppercase().as_str(),
        "POST" | "PUT" | "PATCH"
    ) && clean_path == "/api/yuri/swarm/config"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_swarm_targets_and_rejects_invalid_or_conflicting_targets() {
        assert_eq!(parse_swarm_attachment_target(None, false), Ok(None));
        assert_eq!(parse_swarm_attachment_target(Some(&Value::Null), true), Ok(None));

        let sid_target = parse_swarm_attachment_target(Some(&json!({ "sid": "sid-peer-1" })), false)
            .expect("valid sid target")
            .expect("some");
        assert_eq!(sid_target.sid.as_deref(), Some("sid-peer-1"));
        assert_eq!(
            build_swarm_attachment_upload_path("att-123", &sid_target),
            "/api/yuri/swarm/catalog/session/attachment/att-123?sid=sid-peer-1&storage=temporary"
        );

        let proj_target = parse_swarm_attachment_target(
            Some(&json!({ "projectId": "proj/1", "locationId": "loc:2" })),
            false,
        )
        .expect("valid project target")
        .expect("some");
        assert_eq!(
            build_swarm_attachment_upload_path("att_2.bin", &proj_target),
            "/api/yuri/swarm/catalog/session/attachment/att_2.bin?projectId=proj%2F1&locationId=loc%3A2&storage=temporary"
        );

        // Must reject combining swarmTarget with legacy remoteTarget
        assert_eq!(
            parse_swarm_attachment_target(Some(&json!({ "sid": "sid-1" })), true),
            Err("invalid_swarm_target")
        );
        // Must reject empty object / missing sid & projectId / control chars / non-object
        assert_eq!(
            parse_swarm_attachment_target(Some(&json!({})), false),
            Err("invalid_swarm_target")
        );
        assert_eq!(
            parse_swarm_attachment_target(Some(&json!({ "sid": "  " })), false),
            Err("invalid_swarm_target")
        );
        assert_eq!(
            parse_swarm_attachment_target(Some(&json!({ "sid": "bad\r\nid" })), false),
            Err("invalid_swarm_target")
        );
        assert_eq!(
            parse_swarm_attachment_target(Some(&json!("sid-1")), false),
            Err("invalid_swarm_target")
        );
    }

    #[test]
    fn validates_yc_attachment_id_format() {
        assert!(is_valid_swarm_attachment_id("11111111-2222-4333-8444-555555555555"));
        assert!(is_valid_swarm_attachment_id("att_1.bin"));
        assert!(!is_valid_swarm_attachment_id(""));
        assert!(!is_valid_swarm_attachment_id(".hidden"));
        assert!(!is_valid_swarm_attachment_id("../escape"));
        assert!(!is_valid_swarm_attachment_id("bad/id"));
        assert!(!is_valid_swarm_attachment_id(&"a".repeat(129)));
    }

    #[test]
    fn verifies_yc_envelope_and_rejects_unverified_or_tampered_responses() {
        let digest = "a".repeat(64);
        let ok_envelope = json!({
            "requestId": "req-1",
            "servingInstance": { "deviceId": "dev-peer", "gatewayId": "gw-peer", "runtimeId": "default" },
            "data": {
                "success": true,
                "attachmentId": "att-1",
                "path": "/tmp/yuri-prompt-attachments/clip 1.txt",
                "size": 30,
                "mime": "text/plain",
                "sha256": digest,
            }
        });
        let verified = verify_and_build_swarm_upload_response(
            &ok_envelope,
            &digest,
            30,
            "clip 1.txt",
            "application/octet-stream",
        )
        .expect("verified");
        assert_eq!(
            verified,
            json!({
                "uri": "file:///tmp/yuri-prompt-attachments/clip%201.txt",
                "name": "clip 1.txt",
                "mime": "text/plain",
                "size": 30,
                "swarmVerified": true,
            })
        );

        // Windows remote writer path converts cleanly to file:///C:/...
        let win_envelope = json!({
            "data": {
                "success": true,
                "path": "C:\\Users\\peer\\AppData\\Local\\Temp\\clip.txt",
                "size": 12,
                "sha256": digest,
            }
        });
        let win_verified = verify_and_build_swarm_upload_response(
            &win_envelope,
            &digest,
            12,
            "clip.txt",
            "text/plain",
        )
        .expect("windows path verified");
        assert_eq!(
            win_verified["uri"].as_str(),
            Some("file:///C:/Users/peer/AppData/Local/Temp/clip.txt")
        );
        assert_eq!(win_verified["swarmVerified"].as_bool(), Some(true));

        // Flat legacy JSON (no `data` envelope) MUST be rejected for Swarm uploads
        let legacy_flat = json!({
            "success": true,
            "path": "/tmp/local.txt",
            "size": 30,
            "sha256": digest,
        });
        assert_eq!(
            verify_and_build_swarm_upload_response(&legacy_flat, &digest, 30, "a.txt", "text/plain"),
            Err("attachment_upload_failed:verify")
        );

        // Digest mismatch MUST be rejected
        let bad_digest = json!({
            "data": { "success": true, "path": "/tmp/a.txt", "size": 30, "sha256": "b".repeat(64) }
        });
        assert_eq!(
            verify_and_build_swarm_upload_response(&bad_digest, &digest, 30, "a.txt", "text/plain"),
            Err("attachment_upload_failed:verify")
        );

        // Size mismatch MUST be rejected
        let bad_size = json!({
            "data": { "success": true, "path": "/tmp/a.txt", "size": 31, "sha256": digest }
        });
        assert_eq!(
            verify_and_build_swarm_upload_response(&bad_size, &digest, 30, "a.txt", "text/plain"),
            Err("attachment_upload_failed:verify")
        );

        // Relative path MUST be rejected
        let rel_path = json!({
            "data": { "success": true, "path": "relative/clip.txt", "size": 30, "sha256": digest }
        });
        assert_eq!(
            verify_and_build_swarm_upload_response(&rel_path, &digest, 30, "a.txt", "text/plain"),
            Err("invalid_attachment_path")
        );
    }

    #[test]
    fn extracts_error_codes_from_both_yc_envelope_and_legacy_flat_errors() {
        assert_eq!(
            extract_upload_error_code(&json!({ "error": { "code": "attachment_too_large", "message": "too big" } })),
            "attachment_too_large"
        );
        assert_eq!(
            extract_upload_error_code(&json!({ "code": "attachment_too_large" })),
            "attachment_too_large"
        );
        assert_eq!(
            extract_upload_error_code(&json!({ "error": "read_only_instance" })),
            "read_only_instance"
        );
        assert_eq!(extract_upload_error_code(&json!({})), "");
    }

    #[test]
    fn detects_swarm_auth_and_config_mutations_only() {
        for path in [
            "/api/yuri/swarm/account/register",
            "/api/yuri/swarm/account/signIn",
            "/api/yuri/swarm/account/redeemLoginTicket",
            "/api/yuri/swarm/account/claimDecision",
            "/api/yuri/swarm/account/cancelJoin",
            "/api/yuri/swarm/account/recover",
            "/api/yuri/swarm/account/signOut",
            "/api/yuri/swarm/account/revoke",
            "/api/yuri/swarm/account/approve",
            "/api/yuri/swarm/config",
        ] {
            assert!(is_swarm_auth_mutation("POST", path), "expected POST {path}");
        }
        assert!(is_swarm_auth_mutation("PUT", "/api/yuri/swarm/config?v=1"));
        assert!(!is_swarm_auth_mutation("POST", "/api/yuri/swarm/account/createLoginTicket"));
        assert!(!is_swarm_auth_mutation("GET", "/api/yuri/swarm/status"));
        assert!(!is_swarm_auth_mutation("GET", "/api/yuri/swarm/config"));
        assert!(!is_swarm_auth_mutation("POST", "/api/yuri/swarm/catalog/page"));
        assert!(!is_swarm_auth_mutation("POST", "/api/yuri/swarm/catalog/session/command"));
    }
}
