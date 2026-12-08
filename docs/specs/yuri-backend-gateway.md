# Yuri Backend Gateway (vNext) Specification

> Status: `implemented`（核心后端已落地在 `packages/gateway` + `packages/gateway-native`，旧 `packages/web/server/` 已移除）  
> Authoritative ADR: [ADR-0002: Effect v4 + Rust Native Engine + Built-in OpenCode 2](../adr/0002-effect-v4-rust-gateway.md)  
> Domain Glossary: [CONTEXT.md](../../CONTEXT.md)

---

## Problem Statement

Yuri 的现有后端建立在 Node.js 24、Express 5、无类型纯 ESM JavaScript（11.3 万行、402 个生产文件）与多个 C++ N-API 原生插件（`better-sqlite3`、`node-pty`、`sherpa-onnx-node`）之上，并通过外部子进程挂载独立的 OpenCode Server。

随着 Yuri 全面向 NSH 原生客户端（macOS/Windows/iOS/Android）与多 Agent Runtime 架构演进，这套旧后端面临以下核心痛点：

1. **运行时生态撕裂**：OpenCode 2 基于 Bun + Effect v4 演进，而旧后端绑死 Node.js 与 C++ 原生模块，跨环境持续触发 ABI 重编与打包膨胀。
2. **外部 OpenCode 进程负担**：每次启动需拉起并管理独立 `opencode serve` 进程，引入端口竞争、冷启动延迟、HTTP loopback 代理开销与版本漂移。
3. **单一引擎耦合**：核心路由与状态机强绑定单一外部 OpenCode 实例，无法优雅扩展或并存 ACP、Codex、Claude Code 或未来自研 Agent Runtime。
4. **高频数据面性能与内存开销**：E2EE 中继加解密、大仓文件扫描与内容检索、高频 Git 状态与 diff 摘要在 JS 单线程上消耗大量 CPU 与内存。
5. **维护与插件扩展受限**：缺乏编译期依赖图与 Schema 契约，难以与 OpenCode 2 的 Effect v4 插件及未来 Yuri 原生插件体系同构。

## Solution

构建新一代 **Yuri Gateway**（Effect v4 + Bun 原生运行时 + Rust 高 ROI 原生引擎 + Built-in OpenCode 2），**100% 完整保留既有全部 8 大域、46 个子模块的业务能力与外部契约**（含企业微信、个人微信、飞书、钉钉助手渠道，以及 OpenCode 插件与 GUI 插件支持），彻底淘汰旧 Node.js Express `.js` 后端：

- **Effect v4 同构控制面**：以 `Context.Service`、`Layer`、`Effect.fn`、`Schema`、`Stream`、`Scope` 与 `effect/http-api` 统一编排全部业务域与插件宿主。
- **Built-in OpenCode 2 进程内嵌入**：用什么版本就内置什么版本，通过无端口的进程内嵌入模式运行在网关 Effect `Scope` 中，同时通过 `LayerNode` 替换显式关闭 OpenCode 原生自动化调度器以避免与 Yuri 定时任务冲突。
- **多 Agent Runtime 租户化网关**：引入 `RuntimeInstance`、`AgentRuntimeDriver` 窄接口、`Capabilities` 声明式能力矩阵、`RuntimeSupervisor` 空闲租约回收以及受控扩展直通槽。
- **Rust 原生数据面**：将 Relay E2EE 与隧道帧编解码、大仓文件扫描/内容检索/指纹、高频只读 Git 快照下沉为 Rust 原生引擎（支持 FFI 零开销直调与独立二进制双形态）。
- **GUI 插件与三层静默降级**：完整支持 OpenCode 插件与渲染期 GUI 插件；对不支持 GUI 视图的客户端或 Runtime（含企业微信 Skill 等 GUI 插件），静默降级 GUI 视图，确保底层 Skill 工具与助手管线不受影响。

## User Stories

1. As a Yuri desktop or mobile user, I want the Yuri Gateway to start quickly with low memory and zero external OpenCode server process, so that my workspace feels instant and self-contained.
2. As a Yuri user, I want all existing backend features across all 8 domains to remain 100% functional after the rewrite, so that switching off the legacy Node.js server breaks zero workflows.
3. As a Yuri assistant user, I want WeCom, personal WeChat (QR login/verify/retry/transfer), Lark, and DingTalk assistant channels to keep connecting, deduplicating, and delivering replies reliably, so that my personal assistant works across all enterprise and personal chat apps.
4. As a Yuri user running skills with GUI plugins (such as WeCom skills), I want GUI plugins to render normally on capable hosts and silently degrade on non-WebView or unsupported runtimes without breaking the underlying skill tools or showing disruptive error banners, so that my tasks never stall.
5. As a Yuri developer, I want OpenCode 2 to be built directly into the gateway at a pinned version, so that version compatibility is deterministic and no external `opencode serve` process needs to be spawned or managed.
6. As a Yuri architect, I want multiple Agent Runtimes (Built-in OpenCode, Remote Host OpenCode, ACP agents, and future engines) to run as isolated RuntimeInstances behind a narrow capability-driven driver interface, so that adding or switching Agent Runtimes never requires rewriting orchestration or UI logic.
7. As a Yuri plugin author, I want Yuri Gateway to run on Effect v4 isomorphic to OpenCode 2 and expose a Yuri plugin host sharing the host Effect singleton, so that I can write Effect v4 plugins for both OpenCode and Yuri.
8. As a Yuri remote/mobile user connecting via Private Relay, I want E2EE handshake, AES-256-GCM frame encryption, and Layer-3 multiplexed tunnel framing to run in Rust with 100% byte-level compatibility against existing clients, so that mobile and remote sessions are faster and lower-CPU without breaking paired devices.
9. As a Yuri user browsing large repositories, I want directory listing, file search, binary detection, file fingerprinting, and content search to run via the Rust native engine, so that searching never freezes the server event loop.
10. As a Yuri user inspecting Git status, diffs, branches, and worktrees across multiple projects, I want frequent read-only Git snapshots to be accelerated by Rust while preserving every mutating Git operation (stage, hunk, commit, push, pull, stash, rebase, merge, worktree), so that the sidebar and workbench stay responsive.
11. As a Yuri user managing sessions across projects and worktrees, I want SQLite-backed session indexing, turn-based pagination, transcript caching, FTS5 trigram content search, session metadata, folders, and pinning to run on built-in `bun:sqlite` (with dual-runtime `node:sqlite` support) with zero `better-sqlite3` ABI compilation issues.
12. As a Yuri user queuing messages while a turn is running, I want the durable message queue (`shadow`/`active`/`paused` authority, generation CAS, single `sending` slot per scope, edit reservations, attachments, and 30-day idempotency receipts) to behave identically to the legacy backend.
13. As a Yuri user relying on scheduled tasks, I want cron scheduling, run history, pending result handoff, and dev-mode disable guards to run under Effect `Schedule` while OpenCode's native automation scheduler stays disabled, so that there is only one authoritative scheduler.
14. As a Yuri user working with realtime streams, I want SSE and WebSocket bridges (`/api/event`, `/api/global/event`, `/api/event/ws`, `/api/global/event/ws`, `/api/yuri/events`) to preserve `Last-Event-ID` replay, `replay → {type:'ready'}` ordering, outbound reasoning projection, L1 diff summary projection, and fail-closed remote event filtering.
15. As a Yuri user on desktop and mobile, I want notifications (Web Push, APNs/Live Activity tokens, Android native stream, session unread state, and family completion gating) to remain fully operational.
16. As a Yuri Hub user managing Remote Projects across multiple machines, I want remote host routing (`/api/hosts/*`), `instanceId` authority pinning, `X-Yuri-Target-Instance` validation, `X-Yuri-Target-Scope-Generation` fencing, and fail-closed no-local-fallback semantics to be strictly enforced.
17. As a Yuri user authenticating from local desktop, paired mobile, or LAN clients, I want password session cookies, WebAuthn Passkeys, Pairing v2 tokens, short-lived URL tokens for WebSockets, packaged origin allowlists, and LAN bind guards to preserve every security invariant.
18. As a Yuri user monitoring quotas, analytics, and small-model utilities, I want all 20+ provider quota probes, read-only usage analytics rollups, small-model selection/generation, magic prompts, config-sync, host-update, and voice/TTS/dictation cloud endpoints to continue working without regression.
19. As a Yuri NSH desktop user, I want local terminal PTY and local voice ASR/TTS to stay owned by the NSH Rust host while remote terminal and cloud voice endpoints remain supported by the gateway through capability negotiation, so that the gateway carries zero `node-pty` or `sherpa-onnx-node` C++ native dependencies.
20. As a Yuri engineering owner, I want a reproducible head-to-head benchmark comparing the new Effect v4 + Bun + Rust gateway against the legacy Node.js Express server across cold start, RSS memory, HTTP throughput, SQLite index queries, Rust E2EE crypto, Rust FS/Git hot paths, and SSE fan-out, so that the migration ROI is quantitatively proven.

## Implementation Decisions

### 1. Runtime, Language & Removal of Legacy Node.js Server
- The new backend is strictly typed TypeScript running on **Effect v4** and **Bun** (`Bun.serve`, `bun:sqlite`, `bun:ffi`, native WebSocket).
- Legacy Node.js Express `.js` server code and all C++ N-API native dependencies (`express`, `http-proxy-middleware`, `ws`, `better-sqlite3`, `node-pty`, `sherpa-onnx-node`) are eliminated from the gateway.
- Database access goes through a dual-runtime `#sqlite` Effect service supporting `bun:sqlite` as primary runtime and `node:sqlite` as test/portability fallback, preserving WAL mode, foreign keys, transactions, and FTS5 trigram indexing.

### 2. Multi-Runtime Tenant Architecture & Built-in OpenCode 2
- **RuntimeInstance Registry & Supervisor**: Manages isolated tenant slots keyed by `instanceId` (`driverKind`, `scope`, `capabilities`, `credentials`, `idleTtlMs`). Idle non-builtin runtimes are reclaimed automatically when no active turn or background lease holds them.
- **Narrow `AgentRuntimeDriver` Interface**: Exposes `kind`, `probe()`, `capabilities()`, `openSession(spec)` (scoped Effect returning canonical `Stream<CanonicalEvent>`), `handleRequest(request)` (in-process Web `Request -> Response`), and optional extension facets (`fork`, `rewind`, `steer`, `subagents`, `guiPlugins`, `pty`).
- **Built-in OpenCode 2 Driver**: Embeds the pinned OpenCode 2 engine directly in-process inside the gateway's Effect `Scope` using OpenCode 2's portless web-handler bootstrap (`ServerFetch.make` pattern) with `LayerNode` overrides that disable OpenCode's native automations and bind Yuri's in-process LLM bridge and plugin host. Zero external `opencode serve` child process is spawned for the built-in default instance.
- **Extensible Drivers**: Ships with Built-in OpenCode driver, Remote OpenCode HTTP/Relay driver (for Remote Hosts), and ACP generic driver (for Claude Code / Codex / Antigravity / third-party ACP agents).
- **Controlled Extension Pass-through**: Universal flows use canonical gateway routes; engine-specific endpoints are exposed via `/api/instances/:instanceId/ext/*` and default-instance fallback routing strictly ordered *after* all Yuri routes.

### 3. Complete 8-Domain / 46-Module Capability Parity
All existing domains are organized into Effect v4 `Context.Service` + `Layer` modules with strict route registration order (all Yuri-owned routes registered BEFORE generic runtime pass-through):
1. **Runtime, Proxy & LLM**: Built-in OpenCode lifecycle/health/contract/settings/config/providers/agents/commands/mcp/plugins/skills/themes, idempotent `conversations`, `llm` clean gateway, `small-model`, `magic-prompts`, `text`.
2. **Session Data Plane**: `session-index` (SQLite WAL + physical dir identity + checkout snapshot + pin + host archive + partial-not-empty invariant), `session-metadata`, `session-title`, `session-turn-pages` (turn pagination + anchor reconcile + L1/L2/L3 changes), `transcript-cache` (FTS5 + LRU byte cap + full-beats-slim + reject remote scope), `content-search` (30-day FTS5 trigram + fail-preserves-old-index), `session-folders`, `message-queue` (v5 SQLite + authority generation CAS + single `sending` slot + edit reservations + attachments + 30-day idempotency receipts).
3. **Realtime & Relay**: `event-stream` (global hub + directory WS bridges + `Last-Event-ID` + `replay -> ready` + outbound `reasoning-projection` + L1 `diff-summary` + `yuri:session-work` + fail-closed `targetFilter`), `realtime-proxy` (strict origin/path allowlist), `notifications` (Web Push + APNs/Live Activity + Android native stream + unread SQLite + family completion gate), `relay` (L1/L2/L3 Host tunnel powered by Rust `relay_crypto` & `tunnel_codec` + file lock + allowlist).
4. **Assistants, IM Channels & Automation**: `assistants` (`assistant_v2` SQLite + contacts + memory + progressive `load_tools` + remote `execution-target` with strict no-local-fallback), `channels` (WeCom via `@wecom/aibot-node-sdk`, Lark via `@larksuite/channel`, DingTalk via `dingtalk-stream`, unified `{ connect, send }` adapter + durable SQLite outbox/dedup/lease), `weixin` (personal WeChat QR login/verify/retry/transfer + cursor/dedup SQLite + TOON), `scheduled-tasks` (Effect `Schedule` cron + run history SQLite + dev-mode disable + pending results handoff), `permission-auto-accept`, `question-auto-delegate` (30s auto-reply).
5. **Workspace IO**: `fs` (Rust-accelerated list/find/stat/fingerprint + workspace write boundary + 10m outside-file grant + exec jobs + 100MiB serve cap), `git` (Rust-accelerated read-only status/diff/branches/worktrees + full mutating Git operations + queue-activation integration), `projects`, `skills-catalog`, `github`, `preview` (proxy with `no-store`/`no-referrer`/`nosniff`), `terminal` (capability-delegated pass-through; local PTY owned by NSH Rust host).
6. **Voice & Device**: `dictation` & `tts` (cloud OpenAI-compatible / Volcengine / macOS `say` endpoints; local ASR/TTS owned by NSH native host), `remote-desktop` (opt-in adapter), `gui-network`, `browser-provider`.
7. **Auth, Security & Remote Hosts**: `ui-auth` (password cookie, WebAuthn Passkeys, `/auth/session`, `/auth/url-token`, `/health`), `client-auth` (hashed remote bearers, Pairing v2), `security` (packaged origin allowlist, WS upgrade guards, LAN bind guard, SSRF/CRLF guards), `remote-hosts` (Hub gateway, `instanceId` pinning, scope generation fencing, `acquireTask` lease), `config-sync`, `host-update`.
8. **Ops & Analytics**: `quota` (20+ provider probes + credential management), `usage-analytics` (read-only rollup cache + incremental 15m overlap dedup), `onboarding`, `history-import`, `brand-migration`, `package-manager`, `portable-installation`.

### 4. GUI Plugin Compatibility & 3-Level Silent Degradation
- `GET /api/plugin/gui?id=<single-non-empty>` preserves exact revision reuse semantics (`X-Yuri-Gui-Revision`, `X-Yuri-Gui-Code: cached` with 200 and empty `code`, `Cache-Control: private, no-store`, stripping conditional/range headers upstream, trusted-source validation, Relay pass-through).
- **L0 (Full Render)**: Capable clients + runtimes with `capabilities.guiPlugins === true` receive and render the GUI bundle.
- **L1 (Silent Degradation)**: For unsupported runtimes or non-WebView clients (including WeCom Skill GUI plugins), `/api/plugin/gui` returns structured capability-degraded metadata; UI suppresses global popups/error banners (details only in plugin settings), while the Skill's tool definitions, markdown instructions, and assistant channel pipeline remain 100% functional.
- **L2 (Yuri Native Plugin Host)**: Effect v4 `YuriPluginHost` enforces single shared `effect` instance and lets plugins register HTTP route groups, assistant tools, channel adapters, and runtime drivers.

### 5. Rust Native Engine Scope & FFI Contract
- Compiled as both a C-ABI shared library (`cdylib` loaded via `bun:ffi` with `catch_unwind` panic safety and explicit free functions) and a standalone CLI/NDJSON sidecar binary:
  - `relay_crypto`: P-256 ECDH, HKDF-SHA256 (`yuri-relay-v1`), AES-256-GCM `[1B version][12B IV (4B prefix + 8B BE counter)][ciphertext + 16B tag]`, strictly monotonic counter anti-replay.
  - `tunnel_codec`: Layer-3 mux frame encode/decode (`[1B type|frag][4B BE streamId][payload]`), batch container framing, gzip negotiation (>1KiB JSON only).
  - `fs_scanner`: Parallel directory walk with ignore rules, filename/content search, binary detection, bounded 256KiB streaming fingerprint.
  - `git_fast`: Fast repo detection, status parsing, diff summary (`{file, status, additions, deletions}`), branch & worktree enumeration.
- If the native shared library is unavailable in a pure-JS test environment, the Effect `NativeEngine` service degrades cleanly to an isomorphic TypeScript implementation so unit tests stay portable while production always runs native Rust.

### 6. Critical Invariants Preserved Verbatim
- Route precedence: All Yuri routes MUST match before generic runtime pass-through and SPA fallback.
- SSE/WS path classification consistency across compression bypass, realtime-proxy allowlist, relay tunnel allowlist, and URL-token WebSocket auth allowlist.
- Failure never masquerades as empty success (session-index, content-search, notifications preserve previous snapshots on failure).
- Remote targets fail closed and NEVER fall back to local execution when `target` is missing, null, or malformed.
- Single `sending` slot per message-queue scope with lease fencing; durable channel outbox deduplication with stable delivery IDs.
- Secrets, bearer tokens, pairing credentials, and preview credentials are never logged or leaked.

### 7. `@yuriai/web` NPM Distribution & Linux Headless Relay Packaging
- The published `@yuriai/web` npm package remains the first-class CLI & server installation entrypoint (`npm install -g @yuriai/web` / `bun install -g @yuriai/web`) for Linux headless servers, SSH remotes, and desktop hosts.
- `packages/web/scripts/build-gateway.mjs` compiles `packages/gateway/src/web-entry.ts` and `packages/gateway/src/cli-support.ts` into dual-runtime ESM bundles under `packages/web/dist-gateway/` (`index.mjs` + `cli-support.mjs`), running natively on **Bun** (`Bun.serve`, `bun:sqlite`, `bun:ffi`) AND **Node.js ≥ 22.13** (`http.createServer` + hardened RFC 6455 WS, `node:sqlite`, Rust NDJSON sidecar / TS fallback) with zero `express`, `ws`, `better-sqlite3`, `node-pty`, or `sherpa-onnx-node` dependencies.
- Prebuilt Rust binaries (`packages/gateway-native`) are distributed via standard platform `optionalDependencies` (`@yuriai/gateway-native-{linux-x64-gnu,linux-arm64-gnu,darwin-arm64,darwin-x64,win32-x64}`, staged by `packages/gateway-native/scripts/stage-npm-packages.mjs`). `NativeEngine` resolves in strict order: env override → installed platform optionalDependency → bundled `native/<platform>-<arch>/` → workspace cargo target → byte-compatible TypeScript fallback, guaranteeing `yuri serve --relay-host` and `yuri connect-url` work on any Linux architecture.
- Verified head-to-head benchmark results comparing Legacy Node.js Express vs vNext Gateway are recorded in [`packages/gateway/bench/RESULTS.md`](../../packages/gateway/bench/RESULTS.md).

## Testing Decisions

### Primary Testing Seams (Highest Possible Seams)
1. **Seam 1 — Gateway HTTP/SSE/WS Surface (`startGatewayServer` / `gateway.fetch`)**: Single top-level seam testing route precedence, auth/security guards, all 8 domain API contracts, SSE `replay -> ready` & reasoning/diff projection, GUI plugin revision/degradation, and Built-in OpenCode pass-through against real HTTP/WS requests without touching internals.
2. **Seam 2 — Rust Native Engine FFI & Byte-Parity Seam (`NativeEngine` + `cargo test`)**: Cross-language byte-compatibility tests proving Rust `relay_crypto` & `tunnel_codec` interoperate bidirectionally with the existing JS/TS Relay client implementation, plus real filesystem/Git repository fixture tests.
3. **Seam 3 — Multi-Runtime & Channel Adapter Seam (`RuntimeSupervisor` + `ChannelRuntime`)**: Behavioral tests with in-process mock/built-in OpenCode driver, ACP driver, and mock WeCom/WeChat/Lark/DingTalk channel transports verifying capability gating, idle reclamation, durable outbox dedup, and fail-closed remote execution.
4. **Seam 4 — Head-to-Head Benchmark Harness**: Apples-to-apples benchmark comparing Legacy Node.js Express server vs New Effect v4 + Bun + Rust Gateway on cold start, RSS memory, HTTP latency/throughput, SQLite FTS5/index queries, Relay E2EE encryption/decryption, FS scanning, Git status snapshots, and SSE broadcast.

### Test Philosophy
- Test observable external behavior, HTTP status/headers/payloads, SQLite durability across restarts, rollback/failure preservation, and security boundaries — never private helpers or internal map layouts.
- Current contract and integration suites: `packages/gateway/src/server.integration.test.ts`, `packages/gateway/src/domains/auth/auth-realtime-relay.test.ts`, `packages/gateway/src/domains/sessions/sessions-domain.test.ts`, `packages/gateway/src/domains/assistants/assistants-and-channels.test.ts`, `packages/gateway/src/runtime/runtime-and-plugins.test.ts`, and `packages/gateway-native/scripts/cross-compat.mjs`.

## Out of Scope

- Changing existing client wire protocols in `packages/ui` or `packages/nsh` (gateway must remain drop-in compatible).
- Rewriting third-party IM vendor SDK protocols (WeCom / Lark / DingTalk) from scratch in Rust — they remain wrapped behind Effect v4 channel adapters.
- Moving local desktop PTY or local ONNX/Speech dictation back into the server (these remain owned by NSH native hosts).
- Publishing npm packages or pushing to GitHub remotes (work stays isolated in the dedicated feature worktree until approved).

## Further Notes

- Multi-round adversarial review is required using Gemini 4 Neon (`oracle` agent) before final cutover to validate completeness, security invariants, built-in OpenCode lifecycle isolation, Rust FFI memory safety, and benchmark validity.
- Issue breakdown and dependency order live under `.scratch/yuri-backend-gateway/issues/`.
