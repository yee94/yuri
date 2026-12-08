# gateway-native

Rust engine behind the Yuri backend gateway (`docs/adr/0002-effect-v4-rust-gateway.md`). Ships as a C-ABI library for `bun:ffi` and as the `yuri-gateway-native` sidecar binary.

| Module | Owns | JS reference |
|---|---|---|
| `relay_crypto` | P-256 ECDH, HKDF, AES-256-GCM frames | `packages/web/server/lib/relay/e2ee.js` |
| `tunnel_codec` | Tunnel mux frames, batch envelope, gzip | `packages/web/server/lib/relay/tunnel-codec.js` |
| `fs_scanner` | Listing, filename and content search, binary detection, fingerprint | `packages/web/server/lib/fs/{search,image-fingerprint}.js` |
| `git_fast` | Read-only status, diff summary, branches, worktrees | `git` CLI |
| `rpc` | JSON method dispatch for FFI and sidecar | |
| `ffi` | C-ABI, ownership rules and request shapes | |

## Contracts callers must honour

- `yuri_relay_encrypt_frame` / `yuri_relay_decrypt_frame` are stateless. The caller keeps IVs unique per key and rejects any frame counter that does not strictly increase. `FrameEncryptor` / `FrameDecryptor` enforce this for Rust callers only.
- A byte result can have length 0 (empty plaintext). Bun's `toArrayBuffer` rejects length 0, so return an empty array without calling it, then free as usual.
- FFI calls are synchronous. Run filesystem and Git calls off the gateway's event loop (a Worker or the sidecar). Git commands have no timeout.
- Failures are errors, never empty results.
- The native layer does not authorize paths; validate them before calling.
- Gzip output is interoperable with the JS implementation, not byte-identical.

## Deliberate differences from `search.js`

- `target` and `.DS_Store` are skipped too.
- Ignore rules are evaluated in process, so a tracked file matching an ignore pattern is hidden (`git check-ignore` would keep it).
- Result ordering matches `localeCompare` for ASCII paths; other characters sort by code point.
- An unreadable search root is an error.

## Validation

```sh
cargo test --manifest-path packages/gateway-native/Cargo.toml
cargo build --release --manifest-path packages/gateway-native/Cargo.toml
bun packages/gateway-native/scripts/cross-compat.mjs
```
