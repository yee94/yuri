# @yuriai/gateway

Yuri vNext backend gateway built on **Effect v4**, **Bun**, and the Rust native data-plane (`packages/gateway-native`). Replaces the removed legacy Node.js Express `packages/web/server/`.

Authoritative architecture and specification:

- [DOCUMENTATION.md](./DOCUMENTATION.md) — module map, route precedence, runtime modes, and invariants
- [ADR-0002: Effect v4 + Rust Native Engine + Built-in OpenCode 2](../../docs/adr/0002-effect-v4-rust-gateway.md)
- [Yuri Backend Gateway Specification](../../docs/specs/yuri-backend-gateway.md)
- [Benchmark Results](./bench/RESULTS.md)

## Quick Start

```bash
# Run gateway directly in development
bun run --cwd packages/gateway dev

# Type-check
bun run --cwd packages/gateway type-check

# Run Vitest suite
bun run --cwd packages/gateway test
# Or focused from repo root:
bunx vitest run --project @yuriai/gateway packages/gateway/src/server.integration.test.ts

# Build Rust native data-plane (optional in unit tests; staged for production/desktop)
bun run --cwd packages/gateway build:native

# Compile dual-runtime ESM bundles into packages/web/dist-gateway/
bun run --cwd packages/web build:gateway
```

## Distribution Boundary

`@yuriai/gateway` is a private workspace package. `packages/web/scripts/build-gateway.mjs` compiles `src/web-entry.ts` and `src/cli-support.ts` into dual-runtime ESM bundles under `packages/web/dist-gateway/` (`index.mjs` + `cli-support.mjs`) so `@yuriai/web` and `packages/nsh/desktop` run natively on both **Bun** (`Bun.serve`, `bun:sqlite`, `bun:ffi`) and **Node.js >= 22.13** (`http.createServer` + RFC 6455 WS, `node:sqlite`, Rust NDJSON sidecar / TS fallback).
