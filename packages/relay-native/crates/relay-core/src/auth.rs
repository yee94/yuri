use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use p256::ecdsa::signature::Verifier;
use p256::ecdsa::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::limits::MAX_SAFE_INTEGER;
use crate::protocol::ParsedRequest;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicJwk {
    pub crv: String,
    pub kty: String,
    pub x: String,
    pub y: String,
}

#[derive(Serialize)]
struct CanonicalJwkRef<'a> {
    crv: &'a str,
    kty: &'a str,
    x: &'a str,
    y: &'a str,
}

/// Checks that `value` is a non-empty strict base64url string (`^[A-Za-z0-9_-]+$`)
/// that decodes and re-encodes round-trip identically.
pub fn b64url_strict(value: &str) -> Option<Vec<u8>> {
    if value.is_empty()
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    let decoded = URL_SAFE_NO_PAD.decode(value).ok()?;
    if URL_SAFE_NO_PAD.encode(&decoded) != value {
        return None;
    }
    Some(decoded)
}

/// Strict base64url decode with exact decoded byte length and round-trip verification.
pub fn b64url_exact(value: &str, expected_len: usize) -> Option<Vec<u8>> {
    let decoded = b64url_strict(value)?;
    if decoded.len() != expected_len {
        return None;
    }
    Some(decoded)
}

/// Produces the canonical JSON string `{"crv":"...","kty":"...","x":"...","y":"..."}`.
pub fn canonical_jwk_string(jwk: &PublicJwk) -> String {
    serde_json::to_string(&CanonicalJwkRef {
        crv: &jwk.crv,
        kty: &jwk.kty,
        x: &jwk.x,
        y: &jwk.y,
    })
    .unwrap_or_default()
}

/// Parses and validates a P-256 public JWK JSON object with exact 4 keys (`crv`, `kty`, `x`, `y`).
pub fn parse_public_jwk(value: &Value) -> Option<PublicJwk> {
    let map = value.as_object()?;
    if map.len() != 4 {
        return None;
    }
    let crv = map.get("crv")?.as_str()?;
    let kty = map.get("kty")?.as_str()?;
    let x = map.get("x")?.as_str()?;
    let y = map.get("y")?.as_str()?;
    if kty != "EC" || crv != "P-256" {
        return None;
    }
    b64url_exact(x, 32)?;
    b64url_exact(y, 32)?;
    Some(PublicJwk {
        crv: crv.to_string(),
        kty: kty.to_string(),
        x: x.to_string(),
        y: y.to_string(),
    })
}

/// Decodes a base64url-encoded canonical P-256 JWK string (used in Layer 1 `pk` query param).
/// Requires exact byte-for-byte equality with `canonical_jwk_string`.
pub fn decode_jwk_b64url(encoded: &str) -> Option<PublicJwk> {
    let raw = b64url_strict(encoded)?;
    let text = std::str::from_utf8(&raw).ok()?;
    let value: Value = serde_json::from_str(text).ok()?;
    let jwk = parse_public_jwk(&value)?;
    if text != canonical_jwk_string(&jwk) {
        return None;
    }
    Some(jwk)
}

/// Derives `serverId = base64url(SHA-256(canonical_jwk_string(jwk)))`.
pub fn derive_server_id(jwk: &PublicJwk) -> String {
    let canonical = canonical_jwk_string(jwk);
    let digest = Sha256::digest(canonical.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

/// Verifies an IEEE-P1363 (64-byte `r || s`) P-256 ECDSA-SHA256 signature.
/// Never panics on malformed inputs.
pub fn verify_p1363(message: &[u8], jwk: &PublicJwk, signature: &[u8]) -> bool {
    if jwk.kty != "EC" || jwk.crv != "P-256" || signature.len() != 64 {
        return false;
    }
    let Some(x) = b64url_exact(&jwk.x, 32) else {
        return false;
    };
    let Some(y) = b64url_exact(&jwk.y, 32) else {
        return false;
    };

    let mut sec1 = [0u8; 65];
    sec1[0] = 0x04;
    sec1[1..33].copy_from_slice(&x);
    sec1[33..65].copy_from_slice(&y);

    let Ok(verifying_key) = VerifyingKey::from_sec1_bytes(&sec1) else {
        return false;
    };
    let Ok(sig) = Signature::from_slice(signature) else {
        return false;
    };

    verifying_key.verify(message, &sig).is_ok()
}

/// Parses a Layer 1 timestamp string matching `^(0|[1-9][0-9]{0,15})$` and JS `Number.isSafeInteger`.
pub fn parse_layer1_timestamp(ts: &str) -> Option<u64> {
    if ts.is_empty() || ts.len() > 16 {
        return None;
    }
    if ts == "0" {
        return Some(0);
    }
    let bytes = ts.as_bytes();
    if !(b'1'..=b'9').contains(&bytes[0]) || !bytes[1..].iter().all(u8::is_ascii_digit) {
        return None;
    }
    let value: u64 = ts.parse().ok()?;
    (value <= MAX_SAFE_INTEGER).then_some(value)
}

/// Builds the Layer 1 host authentication signing message:
/// `"{ts}.{serverId}.{role}.{connectionId_or_empty}"`.
pub fn host_auth_sign_message(parsed: &ParsedRequest, ts: u64) -> String {
    format!(
        "{}.{}.{}.{}",
        ts,
        parsed.server_id,
        parsed.role.as_str(),
        parsed.connection_id.as_deref().unwrap_or("")
    )
}

/// Builds the Layer 1 host replay key:
/// `"{serverId}.{role}.{connectionId_or_empty}.{ts}"`.
pub fn host_auth_replay_key(parsed: &ParsedRequest, ts: u64) -> String {
    format!(
        "{}.{}.{}.{}",
        parsed.server_id,
        parsed.role.as_str(),
        parsed.connection_id.as_deref().unwrap_or(""),
        ts
    )
}

pub fn encode_b64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}
