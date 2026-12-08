---
name: relay-transport
description: Use when adding or changing Yuri WebSocket, SSE, streaming, realtime endpoints, shared UI sockets, runtime transport internals, private relay behavior, or files under the UI/server relay modules.
license: MIT
compatibility: opencode
---

## Overview

Yuri has a private relay: a client (mobile app, browser, another desktop) reaches a user's instance through an Yuri-hosted relay over an **end-to-end encrypted tunnel**. All of the app's traffic — many HTTP requests, the event stream (SSE), and WebSockets (terminal, dictation) — is multiplexed and encrypted through **one** connection per client.

Architecture overview: `packages/relay-native/DOCUMENTATION.md` (Rust Layer 1 & Workers WASM), `packages/gateway/DOCUMENTATION.md`, and `packages/gateway-native/DOCUMENTATION.md`.
Code locations:
- Client + shared TS: `packages/ui/src/lib/relay/` (normative TS)
- NSH native clients: `packages/nsh/ios/RelayTunnel.swift`, `packages/nsh/desktop/src/relay.rs`, `packages/nsh/android/`
- Host gateway: `packages/gateway/src/domains/relay/` + Rust FFI/sidecar `packages/gateway-native/src/{relay_crypto,tunnel_codec}.rs`
- Relay server: `packages/relay-native/` (Rust native + Workers WASM, primary) and `packages/relay-server/` (legacy Node.js reference)

**Why this skill exists:** relay bugs do not show up in normal testing. The event stream is SSE (which behaves differently from WebSockets), so a new WebSocket feature is often the *first* real WebSocket to cross the tunnel on mobile — and it fails there while working everywhere else. We have fixed the same class of bug across several iterations. The rules below are those lessons.

## The core mental model

- **The tunnel is transparent.** A feature should reach the server through the shared runtime transport (`runtimeFetch`, `openRuntimeWebSocket`) and never know whether it is direct or relayed. If a feature constructs its own `fetch`/`WebSocket` against a runtime URL, it bypasses the tunnel and breaks in relay mode.
- **Three transports behave differently over the tunnel:**
  - HTTP and SSE authenticate with the client's **bearer token** (a header). They "just work" through the tunnel for any allowlisted `/api/*`, `/auth/*`, `/health` path.
  - **WebSockets cannot send headers.** They authenticate with a short-lived **URL-scoped token** (`yuri_url_token`) that must be minted first and passed as a query parameter. This is the source of most relay WS bugs.

## Rules for adding or changing a WebSocket endpoint

Adding a new WS endpoint (or porting one, e.g. the planned terminal port) requires ALL of these, or it breaks over the relay:

1. **Open it via `openRuntimeWebSocket`** (`packages/ui/src/lib/relay/runtime-socket.ts`), never `new WebSocket(...)` directly. A raw `new WebSocket` against a runtime URL fails in relay mode (the resolver yields a tunnel-virtual/custom-scheme URL the platform rejects — surfaced as "The string did not match the expected pattern").
2. **Register the path in the gateway WS allowlist** (single source of truth in `packages/gateway/src/core/router.ts`):
   - Add the path to `ALLOWED_WS_PATHS` / `isAllowedWsPath` in `packages/gateway/src/core/router.ts`, which gates compression bypass, realtime proxy, host tunnel dispatcher (`packages/gateway/src/domains/relay/tunnel-host.ts`), and URL-token WebSocket auth (`packages/gateway/src/domains/auth/service.ts`). Otherwise `yuri_url_token` or tunneled WS upgrades are refused with 401/403.
3. **Mint the URL token before connecting.** Call `refreshRuntimeUrlAuthToken()` and build the URL through the resolver's `websocket(...)` so `yuri_url_token` is appended. SSE/HTTP do not need this; WS does.
4. **Do not touch origin handling.** The server rejects WS upgrades whose `Origin` it does not trust. Over the tunnel the host dials loopback and presents the loopback origin (`http://127.0.0.1:<port>`), which the server trusts as same-origin — this already covers every allowlisted WS path. **Never reintroduce reliance on `window.location.origin`**: in the iOS WKWebView it is `"null"`/empty for the custom scheme, so forwarding it produces a 403.
5. **Test over the relay, not just direct/desktop.** A new WS may be the first WebSocket the mobile client runs through the tunnel (events are SSE-locked on Capacitor). Passing on desktop or a direct connection proves nothing about the relay path.

## Rules for the tunnel/crypto/codec internals

- **All implementations must stay byte-compatible.** The E2EE and framing exist across TS client (`packages/ui/src/lib/relay/{crypto,handshake,tunnel-codec}.ts`, normative), Gateway TS fallback (`packages/gateway/src/domains/relay/{e2ee,batch}.ts`), Rust native engine (`packages/gateway-native/src/{relay_crypto,tunnel_codec}.rs`), and NSH native hosts (`packages/nsh/ios/RelayTunnel.swift`, `packages/nsh/desktop/src/relay.rs`). Any wire-format, frame-type, handshake, or batching change must update all counterparts and keep `bun packages/gateway-native/scripts/cross-compat.mjs` and gateway relay tests green.
- **Frame types live in `protocol.ts`** and must match across `packages/ui/src/lib/relay/tunnel-codec.ts`, `packages/gateway/src/domains/relay/`, `packages/gateway-native/src/tunnel_codec.rs`, and NSH native relays. Adding a frame type without mirroring it corrupts the stream on one side.
- **Frame batching is capability-negotiated** in the handshake with a legacy fallback, so mixed client/host app versions still interoperate. Preserve the negotiation and the single-frame fallback; do not make batching unconditional.
- **The encrypted-frame counter/IV is per-direction and strictly increasing.** One encrypted WS message = one encrypt call = one counter tick. Keep encrypt+send serialized per direction; do not reorder or parallelize it.

## Rules for the runtime transport layer

- Relay mode routes through `runtime-switch` (activates the tunnel singleton), `runtime-fetch` (routes runtime requests through it), `runtime-url`/`runtime-socket` (tunnel-backed URLs/sockets), and `runtime-auth` (mints the URL token through the tunnel). When refactoring any of these, preserve the relay branch and the direct-URL/Electron-realtime-proxy branches — they must remain byte-identical in behavior for non-relay runtimes.
- **Do not confuse `runtimeKey` with `getRuntimeTransportIdentity()`.** `runtimeKey` is the stable paired-device/instance id (shared across LAN and relay). The transport fingerprint changes on LAN⇄relay. Catalog stores and assistant Query keys gate on the fingerprint. `runtimeEndpointReset.ts` must set `catalogTransportIdentity` to `getRuntimeTransportIdentity()` on both full endpoint reset and same-device transport switch; writing `runtimeKey` there drops provider/agent results under Relay and hides capability-gated UI.
- **The host dispatcher never injects credentials.** Tunneled requests carry the client's own token; the server authenticates them. Do not add host-side auth shortcuts, and do not trust loopback source address as authentication (relay traffic arrives at loopback but represents remote clients).
- **New Yuri-owned HTTP APIs use the same `/api/...` path over Relay.** Register them on the real Host before the OpenCode proxy/SPA fallback. A stale worktree or packaged Desktop Host without the route still answers through the tunnel with SPA HTML, which looks like “Relay broke Providers” while chat/status keep working.
- **`catalogTransportIdentity` follows `getRuntimeTransportIdentity()`, never `runtimeKey`.** LAN⇄relay reconnects must update that transport fingerprint in `runtimeEndpointReset.ts` or Provider/Agent catalog commits are discarded even when the HTTP response is fine.

## Reconnect pacing

For indefinite SSE/WebSocket reconnect loops:

- Use exponential backoff based on consecutive failures, not a constant short delay.
- Use the long backoff cap while `navigator.onLine` is false or `document.visibilityState` is hidden.
- Treat permanent 4xx responses as long-backoff failures; keep 408 and 429 retryable.
- Make waits interruptible by `online`, visibility becoming visible, and the pipeline abort signal.
- Reset failure state only after a genuinely healthy connection.

Blind short retries on hidden, offline, unauthorized, or stale-path clients waste battery and flood server logs.

## Testing guidance (a stub that skips auth/origin hides the exact bugs)

- Exercise the real auth and origin gates (`packages/gateway/src/domains/auth/{service,security}.ts`). An end-to-end test whose stub server accepts any WS upgrade will pass while the real server rejects it — this is precisely how the origin-check bug shipped.
- Run focused suites from the repository root:
  - Rust Native Relay: `bun run --cwd packages/relay-native test` (runs `cargo test`, native + WASM build, and Vitest)
  - Rust Gateway E2EE/codec cross-compat: `cargo test --manifest-path packages/gateway-native/Cargo.toml` and `bun packages/gateway-native/scripts/cross-compat.mjs`
  - Gateway auth/realtime/relay integration: `bunx vitest run --project @yuriai/gateway packages/gateway/src/domains/auth/auth-realtime-relay.test.ts` and `packages/gateway/src/server.integration.test.ts`
  - Legacy Node Relay parity (if touched): `bun run --cwd packages/relay-server test`
- Validate TS/Rust sides with `bun run --cwd packages/ui lint`, `bun run --cwd packages/gateway type-check`, and `cargo clippy --manifest-path <Cargo.toml> --all-targets -- -D warnings`.

## Quick checklist before finishing relay-adjacent work

- [ ] New WS endpoint added to `ALLOWED_WS_PATHS` / `isAllowedWsPath` in `packages/gateway/src/core/router.ts`?
- [ ] UI opens it via `openRuntimeWebSocket`, not `new WebSocket`?
- [ ] URL token minted before the WS connects?
- [ ] No new dependence on `window.location.origin`?
- [ ] Wire/codec/handshake change mirrored across UI TS, Gateway TS, Rust `gateway-native`, and NSH native hosts, with `cross-compat.mjs` green?
- [ ] Direct and relay paths both still work; verified over the relay on the transport that actually uses it?
- [ ] New/changed Yuri `/api/...` route registered on the Host that holds the relay claim, before OpenCode proxy/SPA fallback?
- [ ] Catalog or similar loaders still gate on `getRuntimeTransportIdentity()` (not `runtimeKey`) across LAN⇄relay?
- [ ] Safe catalog `partial` rules still treat empty optional placeholders such as empty `release_date` as absent?
- [ ] Any runtime reset / LAN⇄relay rebind keeps `catalogTransportIdentity === getRuntimeTransportIdentity()`?
