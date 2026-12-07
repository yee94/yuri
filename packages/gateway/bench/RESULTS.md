# Yuri Backend Gateway Benchmark Results

Head-to-head benchmark comparing the **Legacy Node.js Express backend** (`packages/web/server/index.js`, before removal) against the **vNext Yuri Gateway** (`packages/gateway`, Bun + Effect v4 + Rust `packages/gateway-native` FFI/sidecar).

## Environment

- **Hardware**: Apple M4 Pro (arm64)
- **OS**: macOS 26.5.2 (arm64)
- **Bun**: `1.3.14`
- **Node.js**: `v24.18.0`
- **Rust**: `rustc 1.99.1 (58cf8f9c3 2026-10-13)`
- **Native Engine Artifacts**: `packages/gateway-native/target/release/libyuri_gateway_native.dylib` (1.9 MB) & `yuri-gateway-native` (1.8 MB)
- **Benchmark Script**: [`packages/gateway/bench/compare-node-vs-gateway.ts`](./compare-node-vs-gateway.ts) (executed prior to legacy Node.js backend removal)

## Methodology

- Both servers started in production API-only mode on isolated loopback ports (`127.0.0.1`) with fresh temporary `YURI_DATA_DIR` directories.
- For cold-start & RSS fairness, the legacy Node.js server ran with `OPENCODE_SKIP_START=true` (so its memory measurement **excludes** the extra external `opencode serve` child process), whereas the vNext gateway measured **includes** the built-in in-process OpenCode runtime (`openCodePort: null`).
- HTTP throughput tested `GET /health` with concurrency `c=25`, `n=500` requests.
- Crypto, tunnel codec, FS scan, Git snapshot, and SQLite FTS5 benchmarks ran against real workspace data (`packages/web/server` and the monorepo root).

## Head-to-Head Comparison

| Metric | Legacy Node.js (`packages/web/server`) | vNext Gateway (`Bun + Effect v4 + Rust`) | Delta |
|---|---:|---:|---:|
| **Cold Start to `/health` 200** | 2,153 ms | **294 ms** | **7.32x faster** |
| **Idle RSS Memory** | 250.0 MB *(excl. external `opencode`)* | **131.7 MB** *(incl. built-in OpenCode)* | **-47.3% RSS** |
| **Post-Load RSS (after 500 reqs)** | 306.7 MB | **135.1 MB** | **-56.0% RSS** |
| **HTTP `/health` Throughput (`c=25, n=500`)** | 3,404 req/s *(p95 21.12 ms)* | **42,967 req/s** *(p95 1.02 ms)* | **12.62x throughput** |
| **Relay E2EE 4 KiB Enc+Dec (2,000 rounds)** | 67 ms *(29,740 ops/s)* | **14 ms** *(147,395 ops/s, Rust FFI)* | **4.96x throughput** |
| **Tunnel Frame Codec 512 B (10,000 rounds)** | 4 ms *(2.68M ops/s)* | **7 ms** *(1.39M ops/s, zero-copy JS + Effect)* | **0.52x** *(see note 1)* |
| **FS Find (`packages/web/server`, avg of 10)** | 346.16 ms *(JS walk)* | **4.17 ms** *(Rust NDJSON sidecar)* | **83.01x faster** |
| **Git Status Snapshot (monorepo, avg of 10)** | 48.51 ms *(`simple-git`)* | **40.34 ms** *(Rust NDJSON sidecar)* | **1.20x faster** |
| **SQLite FTS5 Trigram (1k ins / 200 queries)** | 2.7 ms / 2.6 ms *(`node:sqlite`)* | **3.3 ms / 2.2 ms** *(`bun:sqlite`)* | **Parity** *(zero C++ ABI)* |
| **Built-in OpenCode Session Create (200 ops)** | External process + TCP hop | **81 ms** *(2,478 ops/s, portless in-process)* | **0 extra processes** |

## Engineering Notes & Trade-Offs

1. **Tunnel Frame Codec (Zero-Copy Decision)**: The binary tunnel frame header is only 5 bytes (`1B type + 4B big-endian streamId`). Crossing `bun:ffi` with JSON/base64 serialization initially regressed throughput to `33 ms` (`303k ops/s`). Keeping the 5-byte frame codec as zero-copy `Uint8Array` slicing in `packages/gateway/src/core/native-engine.ts` recovered throughput to `7 ms` (`1.39M ops/s` including Effect wrapper overhead), while the byte-identical Rust `tunnel_codec` remains in `packages/gateway-native` for standalone native binaries and cross-language verification (`778/778` assertions passing in `scripts/cross-compat.mjs`).
2. **Git Status Floor**: Git status latency on a large monorepo is dominated by filesystem `lstat` I/O across tracked files; moving parsing and batching into the non-blocking Rust NDJSON sidecar (`packages/gateway-native`) avoids blocking the JS event loop and removes the `simple-git` dependency while delivering a 1.20x speedup.
3. **FS Find & Content Search Offload**: Running parallel directory walking and ripgrep-style search inside the persistent Rust NDJSON sidecar achieves an **83x speedup** (`346 ms -> 4.17 ms`) with zero event-loop blocking.
4. **Built-in OpenCode**: Because `openCodePort` is `null` in built-in mode, there is no extra external `opencode serve` child process or TCP loopback port to manage, further widening the real-world RSS advantage over legacy Node.js deployments.
