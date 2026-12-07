use std::net::IpAddr;

use bytes::Bytes;
use http::header::{CACHE_CONTROL, CONTENT_TYPE};
use http::{HeaderMap, Method, Response, StatusCode};
use http_body_util::Full;
use serde::Serialize;

pub type BoxBody = Full<Bytes>;

/// Resolves client IP matching `resolveRelayClientIp` / `resolvePushRelayClientIp`.
/// Only accepts a single `X-Forwarded-For` header with a single valid IP (no commas)
/// when `trust_proxy` is enabled; multiple headers or comma-separated chains fall back to `peer_ip`.
pub fn resolve_client_ip(headers: &HeaderMap, peer_ip: IpAddr, trust_proxy: bool) -> String {
    let remote = peer_ip.to_string();
    if !trust_proxy {
        return remote;
    }
    let mut iter = headers.get_all("x-forwarded-for").iter();
    let Some(first) = iter.next() else {
        return remote;
    };
    if iter.next().is_some() {
        return remote;
    }
    let Ok(raw) = first.to_str() else {
        return remote;
    };
    if raw.contains(',') {
        return remote;
    }
    let candidate = raw.trim();
    if candidate.parse::<IpAddr>().is_ok() {
        candidate.to_string()
    } else {
        remote
    }
}

pub fn json_response<T: Serialize>(
    status: StatusCode,
    payload: &T,
    method: &Method,
) -> Response<BoxBody> {
    let body = if method == Method::HEAD {
        Bytes::new()
    } else {
        Bytes::from(serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec()))
    };
    Response::builder()
        .status(status)
        .header(CACHE_CONTROL, "no-store")
        .header(CONTENT_TYPE, "application/json")
        .body(Full::new(body))
        .expect("valid JSON HTTP response")
}

pub fn json_raw_response(
    status: StatusCode,
    body_bytes: &'static [u8],
    method: &Method,
) -> Response<BoxBody> {
    let body = if method == Method::HEAD {
        Bytes::new()
    } else {
        Bytes::from_static(body_bytes)
    };
    Response::builder()
        .status(status)
        .header(CACHE_CONTROL, "no-store")
        .header(CONTENT_TYPE, "application/json")
        .body(Full::new(body))
        .expect("valid static JSON HTTP response")
}

pub fn empty_response(status: StatusCode) -> Response<BoxBody> {
    Response::builder()
        .status(status)
        .header(CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::new()))
        .expect("valid empty HTTP response")
}

pub fn health_response(method: &Method) -> Response<BoxBody> {
    json_raw_response(StatusCode::OK, br#"{"status":"ok"}"#, method)
}

/// Extracts the path portion (without query/fragment) from a request URI.
pub fn extract_pathname(uri: &http::Uri) -> &str {
    uri.path()
}
