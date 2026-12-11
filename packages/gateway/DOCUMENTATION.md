# Yuri Gateway Documentation

`packages/gateway` owns the Yuri backend control plane and HTTP/SSE/WebSocket surface. Legacy Node.js Express code (`packages/web/server/`) has been removed; all server capabilities now live here and are bundled into `packages/web/dist-gateway/`.

## Entrypoints & Core

| Path | Ownership |
| --- | --- |
| `src/index.ts` / `src/server.ts` | Gateway composition root (`startGatewayServer`), HTTP/SSE/WS lifecycle, middleware, and internal auth forwarding |
| `src/web-entry.ts` | `@yuriai/web` compatibility entrypoint (`startWebUiServer`) compiled to `packages/web/dist-gateway/index.mjs` |
| `src/cli-support.ts` | Shared pairing, config, and brand-migration helpers compiled to `packages/web/dist-gateway/cli-support.mjs` for `packages/web/bin/` |
| `src/cli.ts` | Standalone gateway CLI for direct local development (`bun run --cwd packages/gateway dev`) |
| `src/core/router.ts` | `GatewayRouter`, strict `RouteTier` ordering, and single-source-of-truth `SSE_PATH_PREFIXES` / `ALLOWED_WS_PATHS` |
| `src/core/sqlite.ts` | Dual-runtime SQLite adapter (`bun:sqlite` primary, `node:sqlite` fallback; WAL, foreign keys, FTS5; zero `better-sqlite3`) |
| `src/core/native-engine.ts` | Effect service bridging `packages/gateway-native` via `bun:ffi` / NDJSON sidecar, with byte-compatible TS fallback for pure-JS tests |
| `src/core/event-bus.ts` | Canonical monotonic `seq` event bus feeding SSE/WS streams and domain listeners |
| `src/core/config.ts` / `errors.ts` / `legacy-migration.ts` | Runtime config, typed HTTP error mapping, and legacy brand/storage migration (v6: WAL-without-shm source SQLite reader for `bun:sqlite`, 19 assistant tables + `prompt-attachments/` + `assistant-workspaces/` + `channels/`/`weixin/` backfill across `yuriConfigDir` & `electronAppDataDir` with per-source `assistantMergedSources` anti-resurrection tracking; `devMode` stays at v3 so prod startup still migrates cleanly) |

## Multi-Runtime & Plugins

| Path | Ownership |
| --- | --- |
| `src/runtime/supervisor.ts` | `RuntimeSupervisor` tenant registry, idle lease reclamation, and capability-driven dispatch |
| `src/runtime/drivers/opencode-shared-service.ts` | Default OpenCode 2 mode (`opencodeMode: 'shared-service'`): discovers/starts detached `opencode serve --service` via `@opencode/client/service`; Yuri exit never stops the shared OpenCode service |
| `src/runtime/drivers/opencode-builtin.ts` / `builtin-engine.ts` | In-process OpenCode 2 driver (`opencodeMode: 'builtin'` / `YURI_OPENCODE_MODE=builtin` / tests), disabling native OpenCode automations |
| `src/runtime/drivers/opencode-remote.ts` / `opencode-managed.ts` | Remote Host and managed OpenCode drivers |
| `src/runtime/drivers/acp.ts` | Generic ACP agent runtime driver |
| `src/plugins/plugin-host.ts` / `gui-response.ts` / `plugin-config.ts` | `YuriPluginHost` (Effect v4 singleton), `GET /api/plugin/gui` revision/cache protocol (`X-Yuri-Gui-Revision`, `X-Yuri-Gui-Code: cached`), and 3-level silent GUI degradation |

## Domain Modules (`src/domains/`)

| Domain | Ownership |
| --- | --- |
| `auth/` | Password cookie auth, WebAuthn Passkeys, Pairing v2, hashed remote bearers, `yuri_url_token` minting (`service.ts`), packaged origin allowlist & LAN bind guard (`security.ts`) |
| `sessions/` | SQLite `session-index`, `session-metadata` & folders (including automatic & manual Smart Title Refresh wired to `ops/small-model.ts`), `turn-pages-and-cache` (FTS5 content search, transcript cache, and automatic lossless slimming for settled bulky tool/reasoning/diff payloads on `GET /api/session/:id/message` over Relay or `X-Yuri-Message-Projection: compact-tool-output-v1`, with full on-demand reads on `GET /api/session/:id/message/:messageID`), `message-projection`, and durable `message-queue` |
| `realtime/` | SSE/WS event bridges, `Last-Event-ID` replay + `ready` barrier, outbound reasoning/diff projection (`projection.ts`; `includeReasoning=false` drops reasoning parts and deltas, resolving delta part types from a hub-wide registry fed before fan-out so a live-only stream joining mid-part keeps text deltas), authenticated TCP multiplexer for mobile/desktop GUI egress (`/api/gui-network/ws` in `gui-network.ts`), and upstream WS bridge (`upstream-ws.ts`) |
| `relay/` | Host-side E2EE Private Relay client (`host-client.ts`, `tunnel-host.ts`, `e2ee.ts`, `batch.ts`, `identity.ts`), backed by Rust `gateway-native`, with immediate flush bypass for interactive `/api/gui-network/ws` and `/api/remote-desktop/ws` traffic |
| `remote-hosts/` | Hub gateway `/api/hosts/*` (HTTP + `/api/hosts/:hostId/api/gui-network/ws` WebSocket proxy), `instanceId` pinning, scope generation fencing, fail-closed no-local-fallback routing |
| `llm/` | Clean LLM Gateway (`service.ts`, `completions.ts`, `catalog.ts`, `bridge-client.ts`, `bridge-plugin.ts`): stateless OpenAI-compatible inference via OpenCode plugin RPC bridge (`bridge-plugin.bundle.js`) without creating OpenCode sessions, Effect v4 `LlmGateway` service & `LlmError` typed error channel |
| `assistants/` | Effect v4 Contact Harness (`service.ts`, `contact-runner.ts`, `harness.ts`, `agent-loop.ts`, `contact-protocol.ts`, `coding-tools.ts`), three-tier memory & debounced rolling summary (`contact-store.ts`, `memory.ts`, `summary.ts`), content-addressed attachment store (`contact-attachments.ts`), 26+ contact/Yuri/OpenCode tools (`contact-tools.ts`, `yuri-tools.ts`, `opencode-tools.ts`, `assign.ts`, `cards.ts`), project & remote watch tracking (`project-session-watch.ts`, `remote-watch-reconciler.ts`, `execution-target.ts`), WeCom / Lark / DingTalk adapters (`channels.ts`, `channel-adapters.ts`), and personal WeChat (`weixin.ts`) |
| `gui-customization/` | Built-in `yuri` operations skill (`skill/SKILL.md` + `references/*`) and standalone `change-yuri` UI/plugin skill (`gui-skill/SKILL.md` + `references/*`), bundled into `packages/web/dist-gateway/{skill,gui-skill}/`, plus authenticated session and assistant helpers |
| `automation/` | Effect `Schedule` cron tasks (`scheduled-tasks.ts`, disabled in dev mode unless `YURI_SCHEDULER_ENABLED=1`) and single-owner auto-accept/auto-delegate policies (`auto-policies.ts`, one active owner lock per shared OpenCode service with non-dev preemption and cross-gateway pause markers) |
| `notifications/` | Web Push, iOS APNs alerts and Host-driven Live Activity updates, Android native stream, unread store, session status/delivery projection (`/api/sessions/:id/delivery`), and family completion gate |
| `workspace/` | Rust-accelerated FS list/find/fingerprint (`fs-service.ts`), dual-track code definition navigation (`code-navigation.ts`: lazy-started bounded LRU LSP + embedded TS service + static import/Rust declaration fallback via `/api/code/definition`), read-only & mutating Git (`git-service.ts`), projects (every settings write that changes `projects` / `hubProjectLayout` / `projectSortOrder` publishes `yuri:project-order-changed` from the single settings store in `index.ts`), preview proxy, and remote terminal delegation (`terminal-service.ts`) |
| `config/` | Settings store, providers/agents/commands/MCP/skills/themes entities |
| `ops/` | Smart Summary / Small Model service (`small-model.ts`: `/api/small-model*`, `summaryCommitPrompt`/`summarySessionTitlePrompt`, OpenCode default & catalog fallback, custom API & saved-token test/discovery, 64k prompt clamping), 20+ provider quota probes (`quota.ts`, `magpie-quota.ts`), usage analytics, config-sync, host self-update (`host-update.ts`), and cloud TTS/STT endpoints (`voice.ts`) |

### Yuri skills in assistant and OpenCode sessions

Yuri ships two standard built-in skills: `yuri` (project and session operations, scheduled tasks, session import, deep links and remote connections) and `change-yuri` (Host theme JSON, GUI plugins, global pages, file previews, work-status widgets, exports and DOM-shell styling). Actionable assistant turns advertise both skills by ID and return their Markdown as a `skill` tool result. The local production Gateway installs both public skill directories into OpenCode's user skill directory (`~/.config/opencode/skills/`) so OpenCode's native `skill` tool discovers and loads them directly without injecting GUI documentation into session instructions. Each installed directory carries its `.yuri-managed` ownership marker, prunes stale managed reference files and retired legacy managed directories on upgrade, and preserves user-owned definitions.

Authenticated helper bindings apply to the current caller. OpenCode session instructions carry the session's helper commands. Assistant skill results carry helpers available to that assistant, alongside its existing operation tools. The installed skill directory contains only documentation and an ownership marker. Reading the skill grants no operation permissions.

## Hard Invariants

1. **Route precedence (`RouteTier`):** All Yuri-owned routes (`YURI_STATUS_AND_AUTH` through `YURI_PLUGINS`) execute before `RUNTIME_EXTENSION`, `RUNTIME_FALLBACK`, and `SPA_FALLBACK`.
2. **Single SSE/WS allowlist:** `SSE_PATH_PREFIXES` and `ALLOWED_WS_PATHS` / `isAllowedWsPath` in `src/core/router.ts` are the single source of truth across compression bypass, realtime proxy, relay tunnel dispatcher, and URL-token WebSocket auth.
3. **Fail-closed security:** Remote targets never fall back to local execution when `target` is missing or malformed; `url-token` auth never escalates to cookie/bearer/loopback privileges; non-loopback binds refuse startup without UI authentication unless explicitly opted out.
4. **Failure never masquerades as empty success:** Snapshot stores (`session-index`, content search, notifications, unread) preserve prior state on upstream failure.

`GET /api/yuri/session-index` adds `contentTag`, a digest of the exact projected body. A request carrying `?contentTag=<tag>` that still matches receives `{ "available": true, "unchanged": true, "contentTag": <tag> }` instead of the full catalog; any other value, or no value, receives the full body. The tag is computed once per in-flight build, so concurrent readers share it.

Unread snapshots require the global revision to be at least as high as every session revision. Legacy import preserves the source revision, and the unread store raises an inconsistent global revision at startup while preserving existing session rows.

`POST /auth/url-token` returns the issuance time in `Date` for both direct HTTP and in-process Relay dispatch. Native clients use it with `expiresAt` to check token validity against monotonic time.

`/api/system/update` uses the same authorized plan and persisted operation for direct and Relay callers. An embedded host can report the version for each update kind and defer restart verification while a signed package is on trial. The Gateway keeps the operation in `restarting` until the target host verifies it.

`POST /api/session/:sessionID/generate` waits for the complete side answer. The Bun listener and outbound OpenCode HTTP drivers disable the HTTP idle deadline for this request. The Relay Host dispatches the request in-process and passes through connection cancellation.

### iOS notifications and Live Activities

When Private Relay is enabled in Host settings, the Host derives the Push Relay HTTPS origin (or loopback HTTP) from the paired Relay URL automatically. Set `YURI_PUSH_RELAY_URL` only when overriding it with a separate Push Relay. Set `YURI_PUSH_APNS_ENV=sandbox` for development-signed apps; the default is `production` for TestFlight and App Store builds. The Push Relay owns the APNs key and allowed app bundle IDs, and the Host signs requests with its existing Relay signing identity.

iOS starts a Live Activity and registers its token with the current rows. After the Push Relay accepts registration, the Host owns updates and dismissal. It uses live session events to update visible root-session rows and ends the card when the last session finishes. A transient Relay or APNs failure keeps the last confirmed state and retries delivery. An accepted end or a permanent APNs rejection clears the token. The same Relay delivers iOS alerts from the existing notification fan-out.

## Validation & Debugging

- Build LLM bridge bundle: `bun run --cwd packages/gateway build:llm-bridge` (also run automatically before `dev` and `packages/web build:gateway`)
- Type-check: `bun run --cwd packages/gateway type-check`
- Tests: `bun run --cwd packages/gateway test` or `bunx vitest run --project @yuriai/gateway <file>` (Note: root `bun run lint` and `bun run dead-code` currently do not scan `packages/gateway`; validate directly with `type-check` and Vitest.)
- Rebuild web/desktop bundle: `bun run --cwd packages/web build:gateway` (add `YURI_STAGE_LOCAL_NATIVE=1` to stage local release binaries from `packages/gateway-native/target/release/`)
- Benchmarks: `bun run --cwd packages/gateway bench`
