# Yuri Native Relay (`@yuriai/relay-native`) Benchmark Report

> Head-to-Head same-machine benchmark comparing Legacy Node.js Relay (`packages/relay-server`) against New Rust Native Relay & WASM Core (`packages/relay-native`).

## Test Environment

| Item | Value |
|---|---|
| Date (UTC) | 2026-12-07 |
| OS / Arch | darwin (arm64) (kernel 25.5.0) |
| CPU | Apple M4 Pro (12 logical cores) |
| RAM | 64 GiB |
| Node.js | v24.18.0 |
| Rust | rustc 1.99.1 (58cf8f9c3 2026-10-13) |

## Executive Summary (Node.js vs Rust Native)

| Benchmark | Legacy Node.js Relay | Rust Native Relay | Improvement |
|---|---:|---:|---:|
| Cold Start (P50 to `/readyz` 200) | 47.66 ms | 3.41 ms | **13.97x faster** |
| Idle RSS | 62.05 MiB | 2.92 MiB | **21.24x lower** |
| Runtime + Relay Artifact Size | 115.36 MiB (node binary + JS) | 4.48 MiB (`yuri-relay`) | **25.73x smaller** |
| Handshake Auth QPS (500 P-256 WS) | 5497.4 req/s | 10555.0 req/s | **1.92x** |
| Workers Control-Plane Core (JS Core vs Rust WASM) | 11487.6 ops/s | 2340.1 ops/s | **0.20x** |
| Single-Tunnel 64KiB Throughput | 583.0 MB/s | 535.1 MB/s | **0.92x** |
| 50 Concurrent Tunnels Peak RSS | 94.00 MiB | 19.03 MiB | **4.94x lower** |
| 50 Concurrent Tunnels RTT P99 | 6.32 ms | 5.15 ms | **1.23x lower** |
| Backpressure Probe RTT P99 (1 heavy + 10 probes) | 15.00 ms | 10.63 ms | **1.41x lower** |

## Detailed Metrics

### 1 & 2. Cold Start, Idle RSS & Artifact Sizes

| Metric | Legacy Node.js | Rust Native | Rust WASM |
|---|---:|---:|---:|
| Cold Start P50 / Min / Max (ms) | 47.66 / 47.29 / 50.84 | 3.41 / 3.35 / 3.49 | N/A |
| Idle RSS (MiB) | 62.05 | 2.92 | N/A |
| Primary Binary / Bundle | 115.36 MiB + 109.7 KiB JS | 4.48 MiB (`yuri-relay`) | 435.3 KiB (gzip: 151.1 KiB) |
| Push Binary | shares Node runtime | 4.28 MiB (`yuri-push-relay`) | N/A (not in Workers) |

### 3. Handshake Auth QPS (Real P-256 ECDSA + SHA-256)

| Target | Requests | QPS (ops/s) | P50 (ms) | P99 (ms) | Speedup |
|---|---:|---:|---:|---:|---:|
| A. Legacy Node.js Relay (WS end-to-end) | 500 | 5497.4 | 3.47 | 4.72 | 1.00x |
| B. Rust Native Relay (WS end-to-end) | 500 | 10555.0 | 1.71 | 3.86 | 1.92x |
| C. Legacy JS Core (`core.js`, in-process) | 500 | 11487.6 | 0.079 | 0.180 | 1.00x |
| D. Rust WASM Core (`yuri_relay_wasm.wasm`, no `nodejs_compat`) | 500 | 2340.1 | 0.423 | 0.494 | 0.20x |

### 4. Single-Tunnel Binary Frame Throughput

| Frame Size | Target | Throughput (MB/s) | Frames/s | E2E P50 (ms) | E2E P99 (ms) | Speedup |
|---|---|---:|---:|---:|---:|---:|
| 1KiB | Legacy Node.js | 45.7 | 46819 | 0.64 | 1.47 | 1.00x |
| 1KiB | Rust Native | 109.4 | 111995 | 0.27 | 0.75 | 2.39x |
| 16KiB | Legacy Node.js | 210.3 | 13456 | 2.52 | 3.52 | 1.00x |
| 16KiB | Rust Native | 428.7 | 27437 | 1.10 | 1.90 | 2.04x |
| 64KiB | Legacy Node.js | 583.0 | 9328 | 2.69 | 3.95 | 1.00x |
| 64KiB | Rust Native | 535.1 | 8562 | 2.69 | 3.64 | 0.92x |

### 5. Concurrent Multi-Tunnel Latency & Peak RSS (50 Paired Tunnels)

| Target | Aggregate Throughput (MB/s) | Frames/s | RTT P50 (ms) | RTT P95 (ms) | RTT P99 (ms) | Peak RSS (MiB) |
|---|---:|---:|---:|---:|---:|---:|
| Legacy Node.js | 149.3 | 34939 | 2.20 | 5.35 | 6.32 | 94.00 |
| Rust Native | 223.0 | 52173 | 1.72 | 4.44 | 5.15 | 19.03 |

### 6. Backpressure & Fairness (1 Heavy 64KiB Stream + 10 Low-Latency Probes)

| Target | Baseline Probe P99 (ms) | Under-Load Probe P50 (ms) | Under-Load Probe P95 (ms) | Under-Load Probe P99 (ms) | P99 Jitter (+ms) | Heavy Stream (MB/s) |
|---|---:|---:|---:|---:|---:|---:|
| Legacy Node.js | 0.68 | 3.04 | 8.75 | 15.00 | 14.32 | 826.9 |
| Rust Native | 0.32 | 7.94 | 9.67 | 10.63 | 10.30 | 915.3 |

## Reproduction

```bash
# 1. Build release native binaries and WASM module
bun run --cwd packages/relay-native build

# 2. Run full head-to-head benchmark and regenerate this report
node packages/relay-native/bench/benchmark.mjs --write-report
```
