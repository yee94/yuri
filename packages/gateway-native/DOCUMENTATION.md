# gateway-native

Rust engine behind the Yuri backend gateway (`docs/adr/0002-effect-v4-rust-gateway.md`). Ships as a C-ABI library for `bun:ffi` and as the `yuri-gateway-native` sidecar binary.

| Module | Owns | TS reference (`packages/gateway`) |
|---|---|---|
| `relay_crypto` | P-256 ECDH, HKDF, AES-256-GCM frames | `packages/gateway/src/test/legacy-relay/e2ee.ts` (`packages/ui/src/lib/relay/crypto.ts`) |
| `tunnel_codec` | Tunnel mux frames, batch envelope, gzip | `packages/gateway/src/test/legacy-relay/batch.ts` (`packages/ui/src/lib/relay/tunnel-codec.ts`) |
| `fs_scanner` | Listing, filename and content search, binary detection, fingerprint | `packages/gateway/src/domains/workspace/fs-service.ts` |
| `git_fast` | Read-only status, diff summary, branches, worktrees | `packages/gateway/src/domains/workspace/git-service.ts` (`git` CLI) |
| `rpc` | JSON method dispatch for FFI and sidecar | `packages/gateway/src/core/native-engine.ts` |
| `ffi` | C-ABI, ownership rules and request shapes | `packages/gateway/src/core/native-engine.ts` |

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
cargo clippy --manifest-path packages/gateway-native/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path packages/gateway-native/Cargo.toml
cargo build --release --manifest-path packages/gateway-native/Cargo.toml
bun packages/gateway-native/scripts/cross-compat.mjs
```
