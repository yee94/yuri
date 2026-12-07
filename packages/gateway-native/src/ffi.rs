//! Panic-safe C-ABI.
//!
//! Ownership: every returned string is freed with [`yuri_native_free_string`] and every
//! returned byte buffer with [`yuri_native_free_bytes`] using the reported length.
//! String functions report failure as `{"error": "..."}`; byte functions return NULL.
//! All calls are synchronous: filesystem and Git calls block the calling thread.

use std::ffi::{CStr, CString, c_char};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::ptr;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use serde_json::{Value, json};

use crate::tunnel_codec::{self, TunnelFrameType};
use crate::{relay_crypto, rpc};

fn into_c_string(value: String) -> *mut c_char {
    // serde_json escapes NUL, so this only fails if a raw string contains one.
    CString::new(value).map_or(ptr::null_mut(), CString::into_raw)
}

fn json_call(call: impl FnOnce() -> Result<Value, String>) -> *mut c_char {
    let value = match catch_unwind(AssertUnwindSafe(call)) {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => json!({ "error": error }),
        Err(_) => json!({ "error": "native panic" }),
    };
    into_c_string(value.to_string())
}

/// # Safety
/// `out_len` must be NULL or writable.
unsafe fn bytes_call(
    out_len: *mut usize,
    call: impl FnOnce() -> Option<Vec<u8>>,
) -> *mut u8 {
    if out_len.is_null() {
        return ptr::null_mut();
    }
    let result = catch_unwind(AssertUnwindSafe(call)).ok().flatten();
    let (pointer, length) = match result {
        Some(bytes) => {
            let boxed = bytes.into_boxed_slice();
            let length = boxed.len();
            (Box::into_raw(boxed).cast::<u8>(), length)
        }
        None => (ptr::null_mut(), 0),
    };
    // SAFETY: checked non-null above; writability is the caller's contract.
    unsafe { out_len.write(length) };
    pointer
}

/// # Safety
/// `pointer` must be NULL or a NUL-terminated string that outlives the returned borrow.
unsafe fn string_arg<'a>(pointer: *const c_char) -> Result<&'a str, String> {
    if pointer.is_null() {
        return Err("null string argument".into());
    }
    // SAFETY: non-null and NUL-terminated per the caller's contract.
    unsafe { CStr::from_ptr(pointer) }
        .to_str()
        .map_err(|_| "argument is not valid UTF-8".into())
}

/// NULL is accepted only for an empty buffer.
///
/// # Safety
/// A non-null `pointer` must be readable for `length` bytes for the returned borrow.
unsafe fn bytes_arg<'a>(pointer: *const u8, length: usize) -> Option<&'a [u8]> {
    if length == 0 {
        return Some(&[]);
    }
    if pointer.is_null() || length > isize::MAX as usize {
        return None;
    }
    // SAFETY: non-null, bounded, and readable per the caller's contract.
    Some(unsafe { std::slice::from_raw_parts(pointer, length) })
}

fn json_request(source: &str) -> Result<Value, String> {
    serde_json::from_str(source).map_err(|e| format!("invalid JSON request: {e}"))
}

#[unsafe(no_mangle)]
pub extern "C" fn yuri_native_version() -> *mut c_char {
    into_c_string(crate::VERSION.to_owned())
}

/// # Safety
/// `pointer` must be NULL or a string returned by this library that has not been freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_native_free_string(pointer: *mut c_char) {
    if !pointer.is_null() {
        // SAFETY: produced by `CString::into_raw` per the caller's contract.
        drop(unsafe { CString::from_raw(pointer) });
    }
}

/// # Safety
/// `pointer`/`length` must be NULL or an unfreed buffer and its length from this library.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_native_free_bytes(pointer: *mut u8, length: usize) {
    if !pointer.is_null() {
        // SAFETY: produced by `Box::into_raw` of a boxed slice of this length.
        drop(unsafe { Box::from_raw(ptr::slice_from_raw_parts_mut(pointer, length)) });
    }
}

/// Returns `{publicJwk, privateJwk}`.
#[unsafe(no_mangle)]
pub extern "C" fn yuri_relay_generate_keypair() -> *mut c_char {
    json_call(|| rpc::to_value(relay_crypto::generate_keypair().map_err(|e| e.to_string())?))
}

/// Returns `{clientToHostB64, hostToClientB64}` (standard base64). The nonce may be
/// base64url, as sent in the relay `hello`, or standard base64.
///
/// # Safety
/// Arguments must be NULL or NUL-terminated strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_relay_derive_keys(
    own_private_jwk_json: *const c_char,
    peer_public_jwk_json: *const c_char,
    nonce_b64: *const c_char,
) -> *mut c_char {
    json_call(|| {
        // SAFETY: forwarded caller contract.
        let (own, peer, nonce) = unsafe {
            (
                string_arg(own_private_jwk_json)?,
                string_arg(peer_public_jwk_json)?,
                string_arg(nonce_b64)?,
            )
        };
        // serde errors can quote the input, which here may be key material.
        let own = serde_json::from_str(own).map_err(|_| "invalid ECDH private key JWK")?;
        let peer = serde_json::from_str(peer).map_err(|_| "invalid ECDH public key JWK")?;
        let normalized = nonce.trim_end_matches('=').replace('+', "-").replace('/', "_");
        let nonce = URL_SAFE_NO_PAD
            .decode(normalized)
            .map_err(|_| "invalid base64url input")?;
        let keys = relay_crypto::derive_session_keys(&own, &peer, &nonce)
            .map_err(|e| e.to_string())?;
        Ok(json!({
            "clientToHostB64": STANDARD.encode(keys.client_to_host),
            "hostToClientB64": STANDARD.encode(keys.host_to_client),
        }))
    })
}

/// Stateless seal; the caller must never reuse an IV under the same key.
///
/// # Safety
/// Pointer/length pairs must be readable and `out_len` writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_relay_encrypt_frame(
    key_ptr: *const u8,
    key_len: usize,
    iv_ptr: *const u8,
    iv_len: usize,
    pt_ptr: *const u8,
    pt_len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    // SAFETY: forwarded caller contract.
    unsafe {
        bytes_call(out_len, || {
            relay_crypto::encrypt_frame_raw(
                bytes_arg(key_ptr, key_len)?,
                bytes_arg(iv_ptr, iv_len)?,
                bytes_arg(pt_ptr, pt_len)?,
            )
            .ok()
        })
    }
}

/// Stateless open; the caller must enforce the strictly increasing frame counter.
///
/// # Safety
/// Pointer/length pairs must be readable and `out_len` writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_relay_decrypt_frame(
    key_ptr: *const u8,
    key_len: usize,
    frame_ptr: *const u8,
    frame_len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    // SAFETY: forwarded caller contract.
    unsafe {
        bytes_call(out_len, || {
            relay_crypto::decrypt_frame_raw(
                bytes_arg(key_ptr, key_len)?,
                bytes_arg(frame_ptr, frame_len)?,
            )
            .ok()
        })
    }
}

/// # Safety
/// The payload pair must be readable and `out_len` writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_tunnel_encode_frame(
    frame_type: u8,
    stream_id: u32,
    more_frags: u8,
    payload_ptr: *const u8,
    payload_len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    // SAFETY: forwarded caller contract.
    unsafe {
        bytes_call(out_len, || {
            tunnel_codec::encode_tunnel_frame(
                TunnelFrameType::try_from(frame_type).ok()?,
                stream_id,
                bytes_arg(payload_ptr, payload_len)?,
                more_frags != 0,
            )
            .ok()
        })
    }
}

/// Returns `{frameType, streamId, hasMoreFragments, payloadB64}` (standard base64).
///
/// # Safety
/// The frame pair must be readable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_tunnel_decode_frame(
    frame_ptr: *const u8,
    frame_len: usize,
) -> *mut c_char {
    json_call(|| {
        // SAFETY: forwarded caller contract.
        let bytes = unsafe { bytes_arg(frame_ptr, frame_len) }.ok_or("invalid frame buffer")?;
        let frame = tunnel_codec::decode_tunnel_frame(bytes).map_err(|e| e.to_string())?;
        Ok(json!({
            "frameType": frame.frame_type as u8,
            "streamId": frame.stream_id,
            "hasMoreFragments": frame.has_more_fragments,
            "payloadB64": STANDARD.encode(frame.payload),
        }))
    })
}

/// Request: `{root, query?, limit?, type?, includeHidden?, respectGitignore?}`.
///
/// # Safety
/// The argument must be NULL or a NUL-terminated string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_fs_find(root_json: *const c_char) -> *mut c_char {
    json_call(|| {
        // SAFETY: forwarded caller contract.
        rpc::dispatch("fs-find", json_request(unsafe { string_arg(root_json) }?)?)
    })
}

/// Request: `{root, query, regex?, caseSensitive?, maxMatches?, maxFileBytes?,
/// includeHidden?, respectGitignore?}`.
///
/// # Safety
/// The argument must be NULL or a NUL-terminated string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_fs_search_content(req_json: *const c_char) -> *mut c_char {
    json_call(|| {
        // SAFETY: forwarded caller contract.
        rpc::dispatch("fs-search", json_request(unsafe { string_arg(req_json) }?)?)
    })
}

/// # Safety
/// The argument must be NULL or a NUL-terminated string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_fs_stat_fast(path_cstr: *const c_char) -> *mut c_char {
    json_call(|| {
        // SAFETY: forwarded caller contract.
        let path = unsafe { string_arg(path_cstr) }?;
        rpc::to_value(crate::fs_scanner::stat_fast(Path::new(path))?)
    })
}

/// # Safety
/// The argument must be NULL or a NUL-terminated string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_git_status_fast(dir_cstr: *const c_char) -> *mut c_char {
    // SAFETY: forwarded caller contract.
    json_call(|| rpc::status(Path::new(unsafe { string_arg(dir_cstr) }?)))
}

/// # Safety
/// The argument must be NULL or a NUL-terminated string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_git_diff_summary(
    dir_cstr: *const c_char,
    staged: u8,
) -> *mut c_char {
    json_call(|| {
        // SAFETY: forwarded caller contract.
        let dir = unsafe { string_arg(dir_cstr) }?;
        rpc::to_value(crate::git_fast::git_diff_summary(
            Path::new(dir),
            staged != 0,
        )?)
    })
}

/// Returns `{worktrees: [...]}`.
///
/// # Safety
/// The argument must be NULL or a NUL-terminated string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuri_git_worktrees(dir_cstr: *const c_char) -> *mut c_char {
    // SAFETY: forwarded caller contract.
    json_call(|| rpc::worktrees(Path::new(unsafe { string_arg(dir_cstr) }?)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::{TempDir, git};

    fn take_string(pointer: *mut c_char) -> String {
        assert!(!pointer.is_null());
        // SAFETY: freshly returned by this library and freed exactly once.
        unsafe {
            let value = CStr::from_ptr(pointer).to_str().unwrap().to_owned();
            yuri_native_free_string(pointer);
            value
        }
    }

    fn take_json(pointer: *mut c_char) -> Value {
        serde_json::from_str(&take_string(pointer)).unwrap()
    }

    fn take_bytes(pointer: *mut u8, length: usize) -> Vec<u8> {
        assert!(!pointer.is_null());
        // SAFETY: freshly returned by this library with this length.
        unsafe {
            let value = std::slice::from_raw_parts(pointer, length).to_vec();
            yuri_native_free_bytes(pointer, length);
            value
        }
    }

    fn c(value: &str) -> CString {
        CString::new(value).unwrap()
    }

    fn encrypt(key: &[u8], iv: &[u8], plaintext: &[u8]) -> Vec<u8> {
        let mut length = 0;
        // SAFETY: slices provide matching pointers and lengths.
        let pointer = unsafe {
            yuri_relay_encrypt_frame(
                key.as_ptr(),
                key.len(),
                iv.as_ptr(),
                iv.len(),
                plaintext.as_ptr(),
                plaintext.len(),
                &mut length,
            )
        };
        take_bytes(pointer, length)
    }

    #[test]
    fn crypto_round_trip() {
        assert_eq!(take_string(yuri_native_version()), crate::VERSION);
        let host = take_json(yuri_relay_generate_keypair());
        let client = take_json(yuri_relay_generate_keypair());
        let nonce = c(&URL_SAFE_NO_PAD.encode([3u8; 16]));
        let derive = |own: &Value, peer: &Value| {
            let own = c(&own["privateJwk"].to_string());
            let peer = c(&peer["publicJwk"].to_string());
            // SAFETY: live CStrings.
            take_json(unsafe {
                yuri_relay_derive_keys(own.as_ptr(), peer.as_ptr(), nonce.as_ptr())
            })
        };
        let keys = derive(&host, &client);
        assert_eq!(keys, derive(&client, &host));
        let key = STANDARD
            .decode(keys["clientToHostB64"].as_str().unwrap())
            .unwrap();

        for plaintext in [&b""[..], b"payload"] {
            let frame = encrypt(&key, &[1; 12], plaintext);
            let mut length = 99;
            // SAFETY: slices provide matching pointers and lengths.
            let pointer = unsafe {
                yuri_relay_decrypt_frame(
                    key.as_ptr(),
                    key.len(),
                    frame.as_ptr(),
                    frame.len(),
                    &mut length,
                )
            };
            assert_eq!(take_bytes(pointer, length), plaintext);
        }
    }

    #[test]
    fn invalid_arguments_fail_without_panicking() {
        let mut length = 99;
        // SAFETY: NULL pointers are part of the contract under test.
        unsafe {
            assert!(
                yuri_relay_decrypt_frame(ptr::null(), 32, ptr::null(), 0, &mut length).is_null()
            );
            assert_eq!(length, 0);
            assert!(
                yuri_tunnel_encode_frame(99, 1, 0, ptr::null(), 0, &mut length).is_null()
            );
            assert!(
                yuri_tunnel_encode_frame(1, 1, 0, ptr::null(), 0, ptr::null_mut()).is_null()
            );
            assert!(take_json(yuri_fs_find(ptr::null()))["error"].is_string());
            assert!(take_json(yuri_fs_find(c("{").as_ptr()))["error"].is_string());
            assert!(take_json(yuri_tunnel_decode_frame(ptr::null(), 0))["error"].is_string());
            yuri_native_free_string(ptr::null_mut());
            yuri_native_free_bytes(ptr::null_mut(), 0);
        }
        assert_eq!(
            take_json(json_call(|| panic!("boom")))["error"],
            "native panic"
        );
        // SAFETY: `length` is writable.
        assert!(unsafe { bytes_call(&mut length, || panic!("boom")) }.is_null());
    }

    #[test]
    fn tunnel_round_trip() {
        let mut length = 0;
        // SAFETY: valid pointer/length pairs.
        let pointer =
            unsafe { yuri_tunnel_encode_frame(8, 5, 1, b"hi".as_ptr(), 2, &mut length) };
        let frame = take_bytes(pointer, length);
        assert_eq!(frame, [0x88, 0, 0, 0, 5, b'h', b'i']);
        // SAFETY: valid pointer/length pair.
        let decoded = take_json(unsafe { yuri_tunnel_decode_frame(frame.as_ptr(), frame.len()) });
        assert_eq!(
            decoded,
            json!({"frameType": 8, "streamId": 5, "hasMoreFragments": true, "payloadB64": "aGk="})
        );
    }

    #[test]
    fn filesystem_and_git_calls() {
        let dir = TempDir::new();
        git(dir.path(), &["init", "-q", "-b", "main"]);
        let file = dir.write("note.txt", "hello\n");
        git(dir.path(), &["add", "."]);
        git(dir.path(), &["commit", "-qm", "init"]);
        dir.write("note.txt", "hello\nworld\n");
        let root = dir.path().to_str().unwrap();

        let find = c(&json!({"root": root, "query": "note", "limit": 5, "type": "file"}).to_string());
        let search = c(&json!({"root": root, "query": "world"}).to_string());
        let (dir_arg, file_arg) = (c(root), c(file.to_str().unwrap()));
        // SAFETY: live CStrings.
        unsafe {
            assert_eq!(
                take_json(yuri_fs_find(find.as_ptr()))["files"][0]["name"],
                "note.txt"
            );
            assert_eq!(
                take_json(yuri_fs_search_content(search.as_ptr()))["matches"][0]["line"],
                2
            );
            let stat = take_json(yuri_fs_stat_fast(file_arg.as_ptr()));
            assert_eq!(stat["isBinary"], false);
            assert_eq!(stat["fingerprint"]["size"], 12);
            assert_eq!(
                take_json(yuri_git_status_fast(dir_arg.as_ptr()))["unstaged"][0]["path"],
                "note.txt"
            );
            assert_eq!(
                take_json(yuri_git_diff_summary(dir_arg.as_ptr(), 0))["diffCount"],
                1
            );
            assert_eq!(
                take_json(yuri_git_diff_summary(dir_arg.as_ptr(), 1))["hasDiffs"],
                false
            );
            assert_eq!(
                take_json(yuri_git_worktrees(dir_arg.as_ptr()))["worktrees"][0]["branch"],
                "main"
            );
        }
    }
}
