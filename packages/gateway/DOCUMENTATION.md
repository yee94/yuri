# Yuri Gateway Documentation

`packages/gateway` owns the Yuri backend control plane and HTTP/SSE/WebSocket surface. Legacy Node.js Express code (`packages/web/server/`) has been removed; all server capabilities now live here and are bundled into `packages/web/dist-gateway/`.

## Memory bounds

Concurrent session-index GETs share the SQLite snapshot and projection while both runtime and revision match. Completed reads are released.

Session summaries stream in directory and activity order with settlement overrides joined by runtime and session. The directory catalog controls display order, including empty directories. Sibling paths share ancestor checkout probes within a single projection.

`sessions-metadata.json` remains the durable Host metadata file. A connection-local SQLite temporary table indexes its serialized values on first use. Batch reads project requested IDs by input ordinal, including duplicates and missing IDs. Serialized writes replace the file atomically before updating the lookup. A failed lookup update forces reimport on the next read.

Usage ingestion streams source rows through the SQLite iterator inside one cache transaction per source window. The unique `ingested_tail` insert gates overlapping turns. Charts and heatmaps consume rows incrementally as well.

## Event consumers

SQLite-backed replay flushes pending events before reading the log and keeps no duplicate in-memory history. Only the fallback without a database retains a replay ring.

Each domain registers its own `observeCanonicalEvents` subscription in its Effect scope. The bus filters event types, isolates failures and unsubscribes on disposal. Live delivery is the default. To cover asynchronous initialization, capture `bus.latestSeq()` before loading state and supply it as `afterSeq`. The observer replays available logged events in pages before draining buffered live events. The cursor tracks delivery order within the Gateway log. Async work can overlap and each domain owns its idempotency and recovery. This cursor does not acknowledge external side effects or recover events the Gateway never received.

Notifications, permission handling, question delegation and next prompts subscribe independently. `automation/owner.ts` supplies the shared per-runtime execution lock to actions that need it. A new consumer owns its state, routes and lifecycle and joins the Gateway composition independently.

## Fleet delegation

`fleetCapabilities.hostFiles` advertises direct text operations. The bound helper (`host-read`, `host-write`, `host-edit`, `host-grep`), Assistant (`host_*`) and Code Mode (`yuri.fleet.*`) share `fileOnHost`. Direct shell commands keep `host_exec`. All require `full` and the same caller and pinned lease checks. The target independently checks its own access on `POST /api/yuri/host/{read,write,edit,grep,exec}`. Unsupported remote operations fail without local fallback. File paths resolve on the target against explicit `cwd`, configured `defaultWorkdir` or home. The working directory is not a sandbox. Same-file Fleet mutations serialize within a Gateway process. After a lost response, inspect the file before retrying.

The bound session helper, Assistant tools and automation `yuri.fleet` methods share the Hub delegation service. Status, follow-up and cancellation use the recorded caller. Direct HTTP callers cannot choose a parent session. Saved scripts keep an owner across runs and use `run.state` to track delegation IDs.

Session helper credentials use one bridge secret stored at `session-skills/.skill-bridge-secret` (`0600`) and reused across Gateway restarts. Fleet is a Host-scoped capability. The caller session remains attribution for delegation ownership, while forked or newly opened sessions on the same Host use the same Fleet tool without inheriting session metadata. A `host_access_denied` for direct execution on a `delegate` host returns `details.suggestedOperation: "delegate"`.

Coding agents use an explicit model, then the Hub's per-host `defaultModel` override, then the parent provider, model and variant. The default variant means no specific variant. The same target lease checks connected providers and enabled models before session creation. `GET /api/hosts/:hostId/models` exposes IDs only. A mismatch returns candidate IDs and requires a new host decision. Catalog visibility cannot guarantee valid provider credentials. Follow-ups retain the worker model unless explicitly changed. Named assistants keep their own settings. A standalone HTTP request without a parent or override uses the target runtime default.

The native wait route checks live permissions, forms and activity before reading the matching turn. A new pending request wakes the parent once. A synchronous caller receives the waiting record immediately. Completion or failure wakes the parent when no synchronous caller is waiting. Delivery retries are bounded and the ledger remains queryable on failure. Automation runs do not restart on callback.

## Next prompt

`automation/next-prompt.ts` consumes live `session.execution.succeeded` on the default runtime and triggers one `session.generate` for a visible root conversation, even without clients. Upstream session sequence numbers fence replays and a new execution invalidates outstanding results. The Gateway retains only the latest turn per session in memory (10,000 sessions, up to 100 characters each). Restart or eviction drops the suggestion. `yuri:session-next-prompt-changed` carries only the session ID. On opening, reconnect or change, clients read `{ text }` from `GET /api/yuri/session/:id/next-prompt` without triggering inference. Empty text means no suggestion is available.

## File previews

`/api/fs/raw` returns the same weak ETag on full and partial responses for an unchanged file. Native downloads compare it across ranges to detect changes in size, modification time or change time.

`/api/fs/stat` and `/api/fs/raw` allow exact-path previews of images, audio, video and PDFs outside project roots. The gateway checks the canonical target's extension after resolving symlinks and keeps Host private data protected. Raw SVG responses are sandboxed. This exception does not authorize directory traversal, search, text reads, `/api/fs/serve` sibling resources or writes.

## Entrypoints & Core

Managed desktop callers can supply `fallbackPorts` for a loopback listener. Only bind conflicts and access denials advance to the next port. The Gateway initializes services once and publishes the bound address via `getPort()`. Other callers keep strict port binding by default.

| Path | Ownership |
| --- | --- |
| `src/index.ts` / `src/server.ts` | Gateway composition root (`startGatewayServer`), HTTP/SSE/WS lifecycle, middleware, and internal auth forwarding |
| `src/web-entry.ts` | `@yuriai/web` compatibility entrypoint (`startWebUiServer`) compiled to `packages/web/dist-gateway/index.mjs` |
| `src/cli-support.ts` | Shared pairing, config, brand migration and OpenCode CLI installation helpers compiled to `packages/web/dist-gateway/cli-support.mjs`. The NSH desktop installer uses `officialRegistryOnly` to require the npm registry over HTTPS, block redirects and verify SHA-512 before extraction. |
| `src/runtime/drivers/opencode-probe.ts` | Shared CLI version check for installation and discovery. Only transient Windows spawn errors trigger bounded retries on the same executable. The official installer resets the download timeout on progress and checks the complete archive against registry metadata after resuming. |
| `src/cli.ts` | Standalone gateway CLI for direct local development (`bun run --cwd packages/gateway dev`) |
| `src/core/router.ts` | `GatewayRouter`, strict `RouteTier` ordering, and single-source-of-truth `SSE_PATH_PREFIXES` / `ALLOWED_WS_PATHS` |
| `src/core/sqlite.ts` | Dual-runtime SQLite adapter (`bun:sqlite` primary, `node:sqlite` fallback; WAL, foreign keys, FTS5; zero `better-sqlite3`) |
| `src/core/native-engine.ts` | Effect service bridging `packages/gateway-native` via `bun:ffi` / NDJSON sidecar, with byte-compatible TS fallback for pure-JS tests |
| `src/core/event-bus.ts` | Canonical monotonic `seq` event bus feeding SSE/WS streams and domain listeners |
| `src/core/config.ts` / `errors.ts` / `legacy-migration.ts` | Runtime config, typed HTTP error mapping, and legacy brand/storage migration (v6: WAL-without-shm source SQLite reader for `bun:sqlite`, 19 assistant tables + `prompt-attachments/` + `assistant-workspaces/` + `channels/`/`weixin/` backfill across `yuriConfigDir` & `electronAppDataDir` with per-source `assistantMergedSources` anti-resurrection tracking; `devMode` stays at v3 so prod startup still migrates cleanly) |

## Multi-Runtime & Plugins

### Private Agent plugins

See [operation and verification](AGENT-PLUGINS.md), [declarative packages](AGENT-PACKAGE.md) and [trusted SDK](AGENT-PLUGIN-SDK.md). `src/plugins/agent-registry.ts` owns project grants on the execution instance, method dispatch, revocation, hooks and write deduplication. `agent-routes.ts` handles private package management. `private-agent.ts` owns temporary profiles and private credentials. `agent-mcp.ts` and the packaged `agent-mcp-stdio.mjs` own per-turn local IPC. `engine-executor.ts` routes explicitly isolated turns before any native resume or shared-service fallback. Private OpenCode branches copy visible history and retain a separate ID.

### Terminal and model selection

See [terminal acceptance checks](TERMINAL-VALIDATION.md) for the model selection, handoff and platform matrix.

The Agent menu and the active external engine's model picker read `GET /api/engines?directory=…` from the project Host. Each entry in `data` has an `id`, `name`, `available` flag and `models` containing native IDs and names. OpenCode uses its existing provider and model catalog. `/api/agent` remains the OpenCode role directory. A role such as `plan` is preserved when switching engines and is only applied to OpenCode.

| Engine IDs | Execution protocol | Model source |
| --- | --- | --- |
| `opencode` | Original service, ACP for standalone state engine | OpenCode providers |
| `claude-code` | Claude Code stream JSON | Initialization result |
| `codex` | Codex app server | Paginated `model/list` |
| `pi`, `omp` | CLI RPC | Native model listing |
| `amp`, `devin`, `grok` | Native CLI | Engine-specific choices when supported |
| `antigravity` | Antigravity ACP | `agy models` |
| `gemini`, `commandcode`, `cursor`, `dsh` | ACP | Session configuration options or available models |

An external model is `{providerID: "yuri-cli-codex", id: "<native model ID>"}`. Use `__default__` only for an explicit CLI default. Pass `model` on session creation or `POST /api/session/:id/model`. The full native ID, including slashes, stays intact. The same engine with a different model continues from visible history in a fresh native session. An ordinary prompt invokes only the selected engine.

Install and authenticate CLIs on the execution Host. `available` reflects executable discovery, not proof of a valid subscription. `reason` distinguishes missing installations and failed model discovery. `engine` narrows discovery to one ID and `refresh=1` refreshes the Host cache. The Host can register additional ACP launchers at startup via `YURI_ACP_ENGINES`, a JSON array such as `[{"id":"example","name":"Example","command":"example-cli","args":["acp"]}]`. This exposes `acp-example`. Session requests never specify executables. A missing executable or rejected authentication fails the selected turn.

```mermaid
flowchart LR
  UI[Native and shared clients] --> Host[Project Host]
  Host --> Router[Session routing]
  Router --> OC[OpenCode service]
  Router --> Store[Gateway SQLite sessions]
  Store --> Turn[Turn executor]
  Turn --> Claude[Claude Code stream JSON]
  Turn --> Codex[Codex app server]
  Turn --> ACP[ACP engines]
  Turn --> CLI[Other native CLIs]
  Turn --> Children[Explicitly delegated tasks]
  Children --> Store
```

`runtime/engine-routing.ts` merges local and upstream pages for the default shared service and injected local servers. An idle OpenCode session moves into Gateway management on the first external selection or explicit delegation. The Gateway copies the transcript under the same logical ID. The original OpenCode record remains on its server. Changes made independently in an upstream client after takeover do not sync back. Switching back uses the original service when present and ACP for the standalone state engine. Deleting the local session retains the upstream ID as a tombstone. Independently configured remote services must provide their own agent support.

OpenCode owns `/fork` for its ordinary sessions, including message boundaries. Changing an OpenCode role or model leaves that ownership intact. Agent selection uses the existing model route for cross-engine handoff. Managed sessions retain their complete local history and isolation on fork.

`drivers/builtin-engine.ts` stores the parent, children, messages and turn receipts. A successful CLI handle is private to the session and the corresponding assistant message. A fork, directory move, revert or different agent starts from the visible conversation. When the driver confirms a missing native session before prompt submission, the executor replays the conversation once. After a clean shutdown, previously queued prompts resume in order. A crash with an unresolved running turn interrupts that session's pending queue too, since a detached tool may still be active. Only active turns own live permissions. CLI input during generation queues for the next turn. The same prompt ID returns its receipt without executing a second time.

`runtime/engine-executor.ts` recognizes `/delegate codex task` and `/delegate claude-code,antigravity task` in ordinary prompts. Explicit delegation runs the named workers and returns their reports. Workers share the project and follow their CLI permission policies. Each worker has its own session and approvals. A failed worker remains visible alongside successful reports. Interrupting the parent cancels outstanding children. Nested delegation is disabled.

Inline images and verified uploads under the Host prompt attachment roots are supplied as bytes. Generated images emitted by a driver are stored on the assistant message. Other file paths are references only. Handoffs send conversation content to the selected engines, including their configured external providers. Model context and image support depend on the provider.

`GET /api/terminal/:sessionId/snapshot` returns `{available, agent}` for a known PTY. The foreground process check on macOS and Linux recognizes 26 CLI identities. The extra names `droid`, `copilot`, `kiro`, `qodercli`, `qwen`, `kimi`, `hermes`, `mastracode`, `cline`, `kilo`, `letta`, `goose` and `crush` are display hints only. A process name grants no permissions and does not create a model provider. Windows foreground inspection returns unavailable.

Run `bun packages/gateway/scripts/engine-e2e.ts claude-code codex antigravity` with authenticated CLIs for a real, billable HTTP test. Each argument also accepts `engine=model`. Set `YURI_TEST_CATALOG_ONLY=1` for discovery without inference, `YURI_TEST_SHARED=1` for the shared-service path, `YURI_TEST_ENGINE_IMAGE=1` for upload and image handoff or `YURI_TEST_ENGINE_SVG=1` for sequential SVG edits.

Desktop `remote-hosts` probes up to four saved connections concurrently and preserves catalog order. A paired Relay uses the same capability check, instance pinning and registered project scope as SSH and direct task leases. Its HTTP transport stays in the desktop host. Unavailable Relay entries appear in `failed` with `hostId`, `name`, `source` and a sanitized `code`. Only entries in `hosts` provide an actionable `target`. `GET /api/hosts/:hostId/remote-projects` (and Skill `remote-host-projects` / Assistant `list_remote_host_projects`) reads the remote Host's existing single-path projects and multi-path workspaces, and `POST /api/hosts/:hostId/projects` (and `add-remote` / `register_remote_project`) accepts `{ remoteProjectId }` to attach an existing remote project or `ws_*` workspace without creating duplicates on the remote Host.

| Path | Ownership |
| --- | --- |
| `src/runtime/supervisor.ts` | `RuntimeSupervisor` tenant registry, idle lease reclamation, and capability-driven dispatch |
| `src/runtime/drivers/opencode-shared-service.ts` | Default OpenCode 2 mode (`opencodeMode: 'shared-service'`) discovers/starts detached `opencode serve --service` via `@opencode/client/service`. Desktop probes loopback port 28894 when the service has no explicit port or hostname, including after OpenCode creates its private configuration. If occupied, the service binds with `--port 0`. A reported loopback bind conflict on the default command also retries once with `--port 0`. The SDK discovers registered services and supplies the actual endpoint without changing service configuration. Yuri exit never stops the shared service. Request-time spawn failures return HTTP 502 with `SHARED_SERVICE_BINARY_NOT_FOUND` or `SHARED_SERVICE_BINARY_DENIED` when known, without the local path. |
| `src/runtime/drivers/opencode-builtin.ts` / `builtin-engine.ts` | In-process OpenCode 2 driver (`opencodeMode: 'builtin'` / `YURI_OPENCODE_MODE=builtin` / tests), disabling native OpenCode automations |
| `src/runtime/drivers/opencode-remote.ts` / `opencode-managed.ts` | Remote Host and managed OpenCode drivers |
| `src/runtime/drivers/acp.ts` | Generic ACP agent runtime driver |
| `src/plugins/plugin-host.ts` / `gui-response.ts` / `plugin-config.ts` / `local-gui.ts` | `YuriPluginHost` (Effect v4 singleton), `GET /api/plugin/gui` revision/cache protocol (`X-Yuri-Gui-Revision`, `X-Yuri-Gui-Code: cached`), and 3-level silent GUI degradation |

For local OpenCode runtimes that omit the GUI feature on active legacy plugins, the Gateway matches the inventory source against global plugin configuration. It exposes `features.gui` for package-contained `./gui-experimental` CJS exports and rechecks active inventory on bundle reads. npm installs must match the reported name and version. The Gateway sends source text and configured options without executing the bundle. OpenCode plugin/config events drive inventory refresh. Directory watches cover local CJS edits and close on removal or host disposal.

## Domain Modules (`src/domains/`)

| Domain | Ownership |
| --- | --- |
| `auth/` | Password cookie auth, WebAuthn Passkeys, Pairing v2, hashed remote bearers, `yuri_url_token` minting (`service.ts`), packaged origin allowlist & LAN bind guard (`security.ts`) |
| `sessions/` | SQLite `session-index`, `session-metadata` & folders (including automatic & manual Smart Title Refresh wired to `ops/small-model.ts`), `turn-pages-and-cache` (FTS5 content search, transcript cache, and automatic lossless slimming for settled bulky tool/reasoning/diff payloads on `GET /api/session/:id/message` over Relay or `X-Yuri-Message-Projection: compact-tool-output-v1`, with full on-demand reads on `GET /api/session/:id/message/:messageID`), `message-projection`, and durable `message-queue` |
| `realtime/` | SSE/WS event bridges, `Last-Event-ID` replay + `ready` barrier, outbound reasoning/diff projection (`projection.ts`; `includeReasoning=false` drops reasoning parts and deltas, resolving delta part types from a hub-wide registry fed before fan-out so a live-only stream joining mid-part keeps text deltas), authenticated TCP multiplexer for mobile/desktop GUI egress (`/api/gui-network/ws` in `gui-network.ts`), and upstream WS bridge (`upstream-ws.ts`) |
| `relay/` | Host-side E2EE Private Relay client (`host-client.ts`, `tunnel-host.ts`, `e2ee.ts`, `batch.ts`, `identity.ts`), backed by Rust `gateway-native`, with immediate flush bypass for interactive `/api/gui-network/ws` and `/api/remote-desktop/ws` traffic |
| `remote-hosts/` | Hub gateway `/api/hosts/*` (HTTP + `/api/hosts/:hostId/api/gui-network/ws` WebSocket proxy), `instanceId` pinning, scope generation fencing, fail-closed no-local-fallback routing, unified Fleet host profiling (`machine-profile.ts`, `fleet-types.ts`, `remote_host_profile` + `remote_host_annotations`, `GET /api/hosts/fleet`, `PATCH /api/hosts/:hostId/metadata`, `POST /api/hosts/:hostId/probe`), direct non-interactive execution (`host-exec.ts`, `POST /api/yuri/host/exec`), and HTTP/Relay-safe chunked session wait (`session-wait.ts`, `GET /api/yuri/sessions/:sessionID/wait`) |
| `remote-delegation/` | Cross-machine subagent/A2A delegation engine (`service.ts`, `store.ts`, `types.ts`): Record-Before-Launch SQLite ledger (`remote_delegation`), `agentAccess` (`off`/`read-only`/`delegate`/`full`) enforcement, anti-loop recursion guard (`delegatedFrom`), `host_exec` dispatch (`POST /api/hosts/:hostId/exec`), async/sync delegation with background follower (native `/wait` + legacy OpenCode polling fallback), multi-turn follow-up, idempotent cancel reconciliation, restart recovery, and parent Session/Assistant wake-up (`/api/yuri/delegations*`) |
| `llm/` | Clean LLM Gateway (`service.ts`, `completions.ts`, `catalog.ts`, `bridge-client.ts`, `bridge-plugin.ts`): stateless OpenAI-compatible inference via OpenCode plugin RPC bridge (`bridge-plugin.bundle.js`) without creating OpenCode sessions, Effect v4 `LlmGateway` service & `LlmError` typed error channel |
| `assistants/` | Effect v4 Contact Harness (`service.ts`, `contact-runner.ts`, `harness.ts`, `agent-loop.ts`, `contact-protocol.ts`, `coding-tools.ts`), three-tier memory & debounced rolling summary (`contact-store.ts`, `memory.ts`, `summary.ts`), content-addressed attachment store (`contact-attachments.ts`), 26+ contact/Yuri/OpenCode tools (`contact-tools.ts`, `yuri-tools.ts`, `opencode-tools.ts`, `assign.ts`, `cards.ts`), assistant Code Mode triggers (`triggers.ts`, `/api/yuri/assistants/:assistantID/triggers*`, `session.settled` source with extensible `registerSource` adapter seam, loop guard & durable queue), project & remote watch tracking (`project-session-watch.ts`, `remote-watch-reconciler.ts`, `execution-target.ts`), WeCom / Lark / DingTalk adapters (`channels.ts`, `channel-adapters.ts`), and personal WeChat (`weixin.ts`) |
| `gui-customization/` | Built-in `yuri` operations skill (`skill/SKILL.md` + `references/*`) and standalone `change-yuri` UI/plugin skill (`gui-skill/SKILL.md` + `references/*`), bundled into `packages/web/dist-gateway/{skill,gui-skill}/`, plus authenticated session and assistant helpers |
| `automation/` | Effect `Schedule` cron tasks (`scheduled-tasks.ts`, disabled in dev mode unless `YURI_SCHEDULER_ENABLED=1`) and single-owner auto-accept/auto-delegate policies (`auto-policies.ts`, one active owner lock per shared OpenCode service with non-dev preemption and cross-gateway pause markers) |
| `scripts/` | Sandboxed `yuri.*` script runtime (`engine.ts` QuickJS/WASM, `bootstrap.ts` guest prelude, `runner.ts`, `contract.ts`) and per-domain handler factories (`handlers/*`: projects, sessions, assistants, tasks, models, hosts, git, web, opencode). Spec: `docs/specs/yuri-script-runtime.md` |
| `notifications/` | Web Push, iOS APNs alerts and Host-driven Live Activity updates, Android native stream, unread store, session status/delivery projection (`/api/sessions/:id/delivery`), and family completion gate |
| `workspace/` | Rust-accelerated FS list/find/fingerprint (`fs-service.ts`), dual-track code definition navigation (`code-navigation.ts`: lazy-started bounded LRU LSP + embedded TS service + static import/Rust declaration fallback via `/api/code/definition`), read-only & mutating Git (`git-service.ts`), projects (every settings write that changes `projects` / `hubProjectLayout` / `projectSortOrder` publishes `yuri:project-order-changed` from the single settings store in `index.ts`), preview proxy, and remote terminal delegation (`terminal-service.ts`) |
| `config/` | Settings store, providers/agents/commands/MCP/skills/themes entities |
| `ops/` | Smart Summary / Small Model service (`small-model.ts`: `/api/small-model*`, `summaryCommitPrompt`/`summarySessionTitlePrompt`, OpenCode default & catalog fallback, custom API & saved-token test/discovery, 64k prompt clamping), 20+ provider quota probes (`quota.ts`, `magpie-quota.ts`), usage analytics, config-sync, host self-update (`host-update.ts`), cloud TTS/STT endpoints (`voice.ts`: extensible direct-stream TTS provider registry via `POST /api/voice/session` — Phase 1 Volcengine 24kHz PCM16LE ticket with fixed `speed: 1`, `playbackRate`, `expiresAt`, and `ttsProviders` descriptor list, silently normalizing legacy persisted `voiceProvider` values to `'volcengine'`; `dictation-ws.ts`: supports binary `"YD"` chunk framing for `pcm` and zero-transcode `opus` passthrough on local desktop connections), and extensible Host ASR plugin loader (`asr-plugins.ts`: discovers `./yuri-asr` plugin exports from `opencode.json(c)` / `YURI_ASR_PLUGINS` including OpenCode V2 `~/.cache/opencode/npm/<pkg>@<ver>/<ts>/node_modules/<pkg>` cache layout, persists redacted per-plugin config under `speech/asr-plugin-configs.json`, exposes `/api/voice/asr-plugins*` & GUI-compatible `POST /api/rpc/yuri.asr/:method`, dispatches `plugin:<pluginId>:<providerId>` over `/api/dictation/ws` and `/api/stt/transcribe`, mints direct tickets via `POST /api/voice/session` + cacheable drivers via `GET /api/voice/asr-plugins/:providerId/driver`, and emits `yuri:speech-settings-changed` on updates) |

### Remote desktop video flow

`ops/remote-desktop-video.ts` applies the same 256 KiB socket backlog threshold to H.264 and HEVC at the viewer WebSocket and at the Relay sender. The tunnel accepts at most three pending video messages per desktop stream and finishes any started fragment sequence. On overflow it discards obsolete queued messages and requests a keyframe when the writer drains. Control, JPEG and other WebSocket streams keep their own delivery rules. A video message is still limited to 1 MiB.

### Assistant message channels

企业微信、飞书和钉钉返回连接状态与配置摘要，凭据由 Gateway 持有。`GET /api/yuri/assistants/snapshot` 在已配置通道的助理上附带只读 `channels` 状态摘要（`status` / `error`）。旧配置 `owner_id` 为空时，状态读取回退到已存 `target.userID`。企业微信建连后收到 `disconnected_event` 或认证失效会立即持久化 `error` 并清理失效 lane，防止后台静默重连。

实时输入/思考状态为尽力而为（best-effort），不阻塞消息受理与投递：个人微信经 `/ilink/bot/getconfig` 与 `/ilink/bot/sendtyping` 在助理回合运行期续期并在结束、解绑或关闭时取消；企业微信经回调帧 `replyStream` 发送流式思考占位，并在首条文本回复或空回合结束时收尾（失败回退 `sendMessage`）。

`POST /api/yuri/assistants/:assistantID/channels/:provider/discovery` 创建绑定用户探测，`GET` 和 `DELETE` 在相同路径加 `/:id` 后读取与取消。Gateway 最多等待 90 秒接收一条私聊，只返回发送者 ID。探测临时连接在完成、取消或超时时释放，消息不进入助理会话。旧的 `POST .../discover` 保留单请求行为。微信 `DELETE .../weixin/login` 取消当次扫码，`DELETE .../weixin` 解除现有绑定。

### Assistant memory and timing

Creating the first assistant in an empty active catalog pins it by default, including the built-in Yuri assistant. Later creations and snapshot reads preserve manual pin and unpin choices.

The built-in Yuri assistant stores a round avatar with a randomly selected palette color on creation. Snapshot reads reuse the saved avatar.

The contact window reads up to 100 rows and keeps up to 16 turns within an estimated 16,000 characters. The latest turn stays intact within that page. Budget cuts align to eight message ordinals for prompt reuse. A partial page also triggers summarization, even when all fetched messages fit.

After a writable turn settles, the scheduler waits for three seconds of quiet and checks for active turns. New work during inference requests one follow-up. Each idle pass merges the oldest pending rows (up to 200 rows and a 32,000-character user prompt) into a summary of at most 4,000 characters. A successful write advances coverage only through the processed batch and schedules any remaining work. Clear/reset cancels the job and invalidates stale writes. Failed batches resume on the next scheduling opportunity.

`YURI_ASSISTANT_TRACE=1` adds per-completion `promptTokens`, `cachedTokens`, `durationMs` and optional `firstTextMs` to turn traces and emits `[assistants:summary]` timing for background completions. `firstTextMs` measures from bridge entry to the first nonempty text delta. Tool-only responses may omit it. It excludes client rendering and gateway queue time.

### Yuri skills in assistant and OpenCode sessions

`references/automation.md` routes assistant requests to session events, completion subscriptions or clock schedules. Task and trigger messages, scheduled results and one-shot session continuations use normal assistant tools with optional `stay_silent`. Dedicated project acceptance retains its stage-specific assignment policy. Task script delivery records `woken` per recipient and run so a successful wake without a separate result does not repeat. Errors and additional summaries still reach subscribers once.

Assistant completion subscriptions use `assistant_scheduled_task` keyed by assistant, project and task. `list_scheduled_tasks` exposes `reportsToMe`. A standalone `reportToMe` update changes only the caller's link after exact task lookup, including the empty global project ID. Success and error reviews receive bounded current and previous results for that project/task and can finish with `stay_silent`.

Yuri ships two standard built-in skills: `yuri` (project and session operations, scheduled tasks, session import, deep links and remote connections) and `change-yuri` (Host theme JSON, GUI plugins, global pages, file previews, work-status widgets, exports and DOM-shell styling). Actionable assistant turns advertise both skills by ID and return their Markdown as a `skill` tool result. Private Agent executions receive them through the opt-in `yuri-operations` and `yuri-gui` contributions. Startup never installs them into OpenCode's skill directory. Legacy files are left in place until an explicit, verified maintenance operation.

Authenticated helper bindings apply to the current caller. Assistant skill results carry helpers available to that assistant, alongside its existing operation tools. Private tools use in-process requests bound to the current invocation. Shared OpenCode session creation sends no helper commands or credentials. Reading the skill grants no operation permissions.

### Script runtime (`src/domains/scripts/`)

`GET /api/yuri/scripts/generation-model` resolves the same default `{ model: { providerID, modelID } | null }` used by `POST /api/yuri/scripts/generate` without starting a generation. Editors send the displayed pair as `preferredProviderID` and `preferredModelID`. These fields select the draft writer only. The saved script controls execution.

`scripts/` owns execution. `automation/` owns persistence of runs and task state (`script-run-store.ts`, `scheduled-tasks.ts`). Local handlers call domain services through ports. Handlers with a remote target use the admitted machine lease. HTTP `/api/yuri/scripts/*`, the assistant `run_script` tool, the session helper `run-script` and every scheduled task converge on `ScriptRunner.start`. Adhoc runs (`trigger = 'adhoc'`) remain persisted and readable by run ID via `GET /api/yuri/scripts/runs/:runId`, but are excluded by default from scheduled-task history (`GET /api/yuri/scheduled-task-runs`).

`automation/legacy-task-script.ts` converts prompt-based tasks on write and at startup. Each successful migration preserves task identity, schedule and history, and seeds session reuse from the last session ID. A row that fails conversion stays eligible for migration at the next start. Converted tasks expose their original prompt and model as compatibility fields while the saved source is unchanged. NSH schedules use the script kind and tolerate missing prompt or model fields on authored scripts.

A task run records its first local `sessions.create` result, including reuse, as the session link. The run store updates `last_session_id` as soon as that session is confirmed, so a failed turn can still be reopened and reused. Converted tasks give the assistant the original prompt and the returned output summary when available. Authored scripts can return `outputSummary` for the assistant and have no derived prompt. Task deletion clears assistant links and preserves history. Global task cards and the session helper use an explicit empty project ID.

Remote `sessions.list` uses the target Host's visible session index. Remote pin and settle writes use the same index routes as local UI. Remote imports use `POST /api/yuri/sessions/import` and run validation, OpenCode import and project registration on the target Host, sharing the import logic with the session-bound helper. Remote `models.list` and `models.pick` use the same Host preferences.

`YuriPluginHost` owns the live catalog of native plugin tools. Assistants and scripts invoke the same tool declaration with a caller and cancellation signal. Scripts use the `yuri.plugins` namespace, reject remote targets and non-JSON results, and redact result summaries for sensitive tools. `yuri.api.describe(prefix?)` and `GET /api/yuri/scripts/api` expose the same method catalog. Task writes index static plugin and MCP references in `script_dependencies`, and task reads project known missing plugins from current Host availability. MCP availability remains unknown in this projection.

Invariants:

1. **Fresh runtime per run:** every run creates its own QuickJS runtime and context and disposes them on every exit path; no JS state is shared between runs. Only `run.state` persists, and only for task runs that end in `success` or `skipped`.
2. **JSON-only bridge:** the guest receives a single native function; arguments and results cross as JSON strings. No object handles, files, network, timers or modules reach the guest.
3. **Provenance is set by the host:** handlers derive session/message provenance (`metadata.yuri`, titles, `scheduled_` turn prefixes) from the call context. Script arguments cannot set or override ownership markers; unknown option keys are rejected. Every `sessions.create` run defaults to hidden from the outer session list and task view (`scheduledTask`, `assistantTrigger`, `assistant`, or `script.visible: false`); pass `visible: true` to opt into outer visibility (without the `[Scheduled] ` title prefix and protected from automatic title overwrite for automation runs, while retaining provenance). Passing a multi-path/workspace `project` (`ws_*`) stamps `metadata.yuri.workspaceId` onto newly created local sessions.
4. **Host waits:** guest CPU is limited (10 s cumulative, 200 ms per continuous slice, 500 calls). Converted prompt tasks retain the legacy two-hour run deadline. Authored scripts can wait until the session or assistant settles or the run is cancelled.
5. **No secrets in results, logs or traces;** `hosts.list` whitelists fields, and SSH setup, Relay pairing and config sync are not exposed.
6. **Overlap and restart:** a task never runs concurrently with itself (scheduled overlap is recorded as `skipped`); runs left `running` at startup are marked `error` (`interrupted`) and never replayed.

Script and assistant documentation lives in the built-in `yuri` skill: `references/scripts.md` (API, limits, error codes) and `references/script-workflows.md` (writing patterns). Update both when handler names, arguments or limits change.

## Hard Invariants

Host and directory SSE subscriptions forward local events for one hop only. Both discard peer `yuri:host-event` and `yuri:host-status` envelopes, including session-work wrappers, and transport readiness and heartbeat frames. Directory subscriptions retain message deltas and publish their own `yuri:content-ready`. A rejected host event stream retires only its current generation as `unauthorized`, preventing idle catalog reconnects until a new admission succeeds.

`GET /api/hosts/:hostId/summaries` revalidates the previous session index with its upstream `contentTag` within one connection generation. A complete projection provides a `summaryTag` covering that index, unread state, order and folders. A matching `?summaryTag=` receives `unchanged: true` with current project references. Clients without a matching live receipt get the full response. Background catalog transport failures do not retire live streams. Authorization failures still invalidate the connection.

`PUT /api/config/settings` accepts `promoteProjects.activity` keyed by Hub project ID (milliseconds). The settings lock merges newer activity into `hubProjectLayout.order` while preserving unranked projects, ties and collapse state. `projectOrderActivity` is read-only to clients (advertising `serverManaged: true`). A non-empty manual layout write resets its baseline, while collapse-only patches retain it. A legacy layout without a baseline ignores activity preceding Gateway startup. Alphabetical and date-added sorting ignore promotions. `workspace/project-order-consumer.ts` subscribes independently to live `CanonicalEventBus` user-send and turn-completion events for both local sessions and bridged remote `yuri:host-event` streams (resolving workspaces and local/remote Git worktrees while filtering subagents, system sessions and sync replicas) so Hub project ordering advances identically across local and remote projects without reordering on remote connect/reconnect. `remote-hosts/service.ts` maintains a live lightweight `/api/yuri/events` SSE bridge (falling back to `/api/event?scope=yuri&includeReasoning=false` on legacy Relay bridges) for each connected Host that has registered remote projects.

1. **Route precedence (`RouteTier`):** All Yuri-owned routes (`YURI_STATUS_AND_AUTH` through `YURI_PLUGINS`) execute before `RUNTIME_EXTENSION`, `RUNTIME_FALLBACK`, and `SPA_FALLBACK`.
2. **Single SSE/WS allowlist:** `SSE_PATH_PREFIXES` and `ALLOWED_WS_PATHS` / `isAllowedWsPath` in `src/core/router.ts` are the single source of truth across compression bypass, realtime proxy, relay tunnel dispatcher, and URL-token WebSocket auth.
3. **Fail-closed security:** Remote targets never fall back to local execution when `target` is missing or malformed; `url-token` auth never escalates to cookie/bearer/loopback privileges; non-loopback binds refuse startup without UI authentication unless explicitly opted out.
4. **Failure never masquerades as empty success:** Snapshot stores (`session-index`, content search, notifications, unread) preserve prior state on upstream failure.

`GET /api/yuri/session-index` adds `contentTag`, a digest of the exact projected body. A request carrying `?contentTag=<tag>` that still matches receives `{ "available": true, "unchanged": true, "contentTag": <tag> }` instead of the full catalog; any other value, or no value, receives the full body. The tag is computed once per in-flight build, so concurrent readers share it. Startup backfill hydrates `session_pin` rows missing from `session_summary`, and `GET /api/yuri/session-index/session/:id` falls back to upstream OpenCode (persisting missing pinned rows without overwriting their original timestamps).

Unread snapshots require the global revision to be at least as high as every session revision. Legacy import preserves the source revision, and the unread store raises an inconsistent global revision at startup while preserving existing session rows.

Scheduled session rows include an optional `scheduledTaskKey` encoded as the JSON pair `[projectId, taskId]` or `legacy` for title-only matches. Startup recovers older unread associations from retained task runs. Muting delivery preserves read state.

`POST /auth/session` can issue a revocable device bearer without a fixed expiry for managed SSH. This requires password authentication on a loopback-only `ssh-remote` gateway, a non-Relay request, `clientKind: 'desktop'`, and `issueClientToken`, `trustDevice`, and `managedSsh` all set to true. The flag requests persistence and proves no identity. Cookie lifetimes, other sign-ins and previously issued bearer deadlines are unchanged. Revocation and deduplication still invalidate the old bearer.

`POST /auth/url-token` returns the issuance time in `Date` for both direct HTTP and in-process Relay dispatch. Native clients use it with `expiresAt` to check token validity against monotonic time.

`/api/system/update` uses the same authorized plan and persisted operation for direct and Relay callers. An embedded host can report the version for each update kind and defer restart verification while a signed package is on trial. The Gateway keeps the operation in `restarting` until the target host verifies it.

`POST /api/session/:sessionID/generate` waits for the complete side answer. The Bun listener and outbound OpenCode HTTP drivers disable the HTTP idle deadline for this request. The Relay Host dispatches the request in-process and passes through connection cancellation.

Scheduled session completion and failure use `notifyOnScheduledTasks` (`metadata.yuri.scheduledTask.taskID` or the legacy `[Scheduled] ` title prefix). Questions and permissions keep their own switches. Desktop assistant turns with the `scheduled_<assistantID>_` prefix use the same task switch. Other assistant turns use `notifyOnAssistants`. Both honor `nativeNotificationsEnabled`.

### Relay control ownership

Each configured endpoint starts independently. Two same-host URLs can proxy the same Relay, where a second control for one server ID evicts connected clients. The Gateway puts one URL in `standby` only after reciprocal `4001` replacements coincide with the other URL's initial `sync` in both directions. The standby retries if the active control goes away, giving it the first chance to recover. Removing an endpoint clears its pairing with the other control. This coordination is local to the running service and preserves saved URLs and device credentials. Failed control dials back off from 3 to 60 seconds and reset after 30 seconds of synchronized service.

### iOS notifications and Live Activities

When Private Relay is enabled in Host settings, the Host derives the Push Relay HTTPS origin (or loopback HTTP) from the paired Relay URL automatically. Set `YURI_PUSH_RELAY_URL` only when overriding it with a separate Push Relay. Set `YURI_PUSH_APNS_ENV=sandbox` for development-signed apps; the default is `production` for TestFlight and App Store builds. The Push Relay owns the APNs key and allowed app bundle IDs, and the Host signs requests with its existing Relay signing identity.

iOS starts a Live Activity and registers its token with the current rows. After the Push Relay accepts registration, the Host owns updates and dismissal. It uses live session events to update visible root-session rows and ends the card when the last session finishes. A transient Relay or APNs failure keeps the last confirmed state and retries delivery. An accepted end or a permanent APNs rejection clears the token. The same Relay delivers iOS alerts from the existing notification fan-out.

## Validation & Debugging

- Build LLM bridge bundle: `bun run --cwd packages/gateway build:llm-bridge` (also run automatically before `dev` and `packages/web build:gateway`)
- Type-check: `bun run --cwd packages/gateway type-check`
- Tests: `bun run --cwd packages/gateway test` or `bunx vitest run --project @yuriai/gateway <file>` (Note: root `bun run lint` and `bun run dead-code` currently do not scan `packages/gateway`; validate directly with `type-check` and Vitest.)
- Rebuild web/desktop bundle: `bun run --cwd packages/web build:gateway` (add `YURI_STAGE_LOCAL_NATIVE=1` to stage local release binaries from `packages/gateway-native/target/release/`)
- Benchmarks: `bun run --cwd packages/gateway bench`
