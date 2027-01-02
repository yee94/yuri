# Yuri Gateway Documentation

The owner-only `GET /api/yuri/swarm/traffic?sample=1` returns a network epoch, monotonic milliseconds (`at`), active stream count and cumulative `sent` / `received` service-frame bytes. These count successful Tandem service frame writes and reads on this network, including ongoing streams. The counters exclude OS traffic, transport overhead and local loopback calls. They reset on network replacement and are independent of the bounded `/traffic` history. `detail.transferMs` measures an individual framed transfer before SDK close notifications.

`packages/gateway` owns the Yuri backend control plane and HTTP/SSE/WebSocket surface. Legacy Node.js Express code (`packages/web/server/`) has been removed; all server capabilities now live here and are bundled into `packages/web/dist-gateway/`.

## Memory bounds

`GET /api/yuri/session-index/archives` reads up to 500 upstream root sessions per page, projects Host archive stamps (including explicit zero), then filters visible archives. `tasks=true` joins manual task settlements for the same runtime and page, including tasks outside directory heads. Follow the cursor even on filtered empty pages. Restoring an evicted task retrieves its record before clearing settlement and retains the active override without changing its activity timestamp.

Execution start and completion advance activity ordering while preserving manual settlement. New user input, including a queued user message, can lift an older settlement even when it shares a pending session read with an execution event.

An upstream `fork.sessionID` makes the branch independent of copied `scheduledTask` ownership and the `[Scheduled]` title prefix. The index preserves this identity in `fork_session_id`, including across lightweight updates. Startup replays the bounded history pass once to recover previously hidden forks. Original scheduled runs and other system visibility rules are unchanged.

Concurrent session-index GETs share the SQLite snapshot and projection while both runtime and revision match. Completed reads are released.

Session summaries stream in directory and activity order with settlement overrides joined by runtime and session. The directory catalog controls display order, including empty directories. Sibling paths share ancestor checkout probes within a single projection.

`sessions-metadata.json` remains the durable Host metadata file. A connection-local SQLite temporary table indexes its serialized values on first use. Batch reads project requested IDs by input ordinal, including duplicates and missing IDs. Serialized writes replace the file atomically before updating the lookup. A failed lookup update forces reimport on the next read.

Usage ingestion streams source rows through the SQLite iterator inside one cache transaction per source window. The unique `ingested_tail` insert gates overlapping turns. Charts and heatmaps consume rows incrementally as well.

## Event consumers

SQLite-backed replay flushes pending events before reading the log and keeps no duplicate in-memory history. Only the fallback without a database retains a replay ring.

Each domain registers its own `observeCanonicalEvents` subscription in its Effect scope. The bus filters event types, isolates failures and unsubscribes on disposal. Live delivery is the default. To cover asynchronous initialization, capture `bus.latestSeq()` before loading state and supply it as `afterSeq`. The observer replays available logged events in pages before draining buffered live events. The cursor tracks delivery order within the Gateway log. Async work can overlap and each domain owns its idempotency and recovery. This cursor does not acknowledge external side effects or recover events the Gateway never received.

Notifications, permission handling, question delegation and next prompts subscribe independently. `automation/owner.ts` supplies the shared per-runtime execution lock to actions that need it. A new consumer owns its state, routes and lifecycle and joins the Gateway composition independently.

## Swarm workspaces

The writer exposes pending user inputs, running shells and command names. Synthetic shell results remain available to the model and do not count toward the user queue. A history page never polls live state. A queue cancellation addresses the inbox item, never the active execution. Reordering checks the original queue before replacing the moved suffix.

Workspace requests resolve the location on the target device and apply both host access and catalog policy to its project. Explicit grants replace the default member operations. Directory listing, search, Git status and diffs, and public voice preferences require read access. File mutations, shell logs and cancellation, terminals, speech tickets and legacy speech endpoints require full access. Terminal ownership includes the calling device, instance and location. Access downgrade retires the affected streams.

For a single session or workspace target, the SDK may stagger direct and relay handshakes before dispatch. Only the winner receives the request. A relay win suppresses repeated direct-first attempts for 30 seconds for that offer generation, with direct fallback still available. Concurrent service refreshes share one flight. These paths do not add periodic probes.

The session writer resolves next-prompt suggestions by native session ID. Session open returns the suggestion and the direct children of the requested catalog SID. Watch forwards suggestion changes and child execution transitions. A replica cannot supply live execution state.

For a `swarm:` target, the desktop gateway routes file previews and GUI Network through the selected instance's `workspace` service. The receiver checks account, instance and local project location. File access requires read permission and stays under the resolved project root. A raw download acknowledges each 192 KiB window and the last partial window before the sender closes the stream. The duplex preview channel requires full access and permits loopback destinations except the gateway's own port.

`YURI_SWARM_ROUTING_MODE=observe` preserves existing path priorities while collecting local observations. `adaptive` opts into quality ranking for fixed targets. `off` disables quality estimates and ranking. Relay participation is controlled separately by the workspace. Set `YURI_SWARM_MULTI_SOURCE=0` to return to one-source exchange on restart without discarding durable progress. With no overrides the gateway uses observation mode and enables multi-source exchange when available.

The gateway opens Tandem with relay use suspended until the current workspace policy loads. A missing preference enables forwarding by default. Sign-out and revocation fence the previous workspace. Closing and reopening transit invalidates pending relay admissions even if the old handshake finishes after reopening. No virtual interfaces, VPN settings, or system routes are changed.

With the adaptive routing capability, a fixed service target can use Tandem's ranked paths. Cross-instance calls retain local/direct/relay ordering. `Network.estimate` only reads existing measurements for eligible offers. A missing sample is unknown. Replica progress joins the local traffic history through the established stream ID, never through peer-supplied HTTP headers. `status.relay` exposes local forwarding availability and counters when the SDK provides them. None of these operations starts a network probe.

Explicit enrollment stores `enrolled: true` in the local deployment profile. A signed-out device can select another directory with a full enrollment credential or a registration action. Verify the new issuer before replacing the profile, restore the previous profile and SDK on failure, and retain the selection for pending approval. Login tickets cannot switch directories. Explicit, environment, packaged and installer profiles remain fixed. The legacy desktop exception accepts only the compact two-field free trial profile in the desktop data directory. SSH deployment writes a newline and does not qualify.

An explicit enrollment or login ticket may replace a saved session when the Gateway is signed out and a fresh, reachable directory again reports `denied` or `unauthorized`. Reopen the SDK without the rejected session and grant, preserving device keys and workspace files. Offline recovery and pending approvals remain separate from signed-out login.

Memory, matter and background summary extraction use `ops/small-model.ts` with their own system prompts. Automatic selection follows Summary AI, including custom endpoints and the host default. An explicit selection overrides only that extraction call. In-process metering records the resolved model before dispatch and receives the provider request ID and usage without changing the public generation response.

`GET /api/yuri/swarm/automation/knowledge/model` lists eligible models and the current selection. `POST` stores a validated provider/model pair or clears the override with `selected: null`. Folio synchronizes identifiers only. The source passes the selection with the authorized input fragment for memory, matter and background summary jobs. Suggestions and notifications retain their own model resolution. The selected model does not silently fall back when unavailable. `GET …/knowledge/runs` pages through the serving node's memory jobs and exposes stage, state, timestamps, retries and source references. Model identifiers come from completed inference receipts. No prompt, result text, lease or grant is returned.

`POST /api/yuri/swarm/catalog/lookup` and the `catalog` service's `POST /lookup` resolve a session by stable `sid` under catalog authorization. They return catalog metadata without loading transcript content. Only the local owner on the writing instance receives a native session ID and local directory. Chat opens through the existing session authority.

Tandem owns the TCP and service record codecs. Gateway handlers exchange complete service frames through `readServiceFrame` and `writeServiceFrame`. They own HTTP semantics, streaming demand and delivery accounting. Direct and relayed streams use the same native record format. SDK 0.9 can establish one-hop and two-hop device paths with the directory's legacy link disabled. For an isolated directory that also serves older clients, point `TANDEM_LINK_BIN` at the matching SDK archive's `build/tandem-link` (Windows `tandem-link.exe`).

`GET /api/yuri/swarm/automation/knowledge/graph` accepts the timeline filters and defaults to active memories. Each page covers up to 600 authorized records. Only records on that page contribute nodes, links and term counts. Source links join records sharing a session, while keyword links identify shared terms and are limited to two per record. Repeated words within one record count once. Forgotten and invalidated records never contribute, even when the timeline is showing forgotten records. The graph is calculated on demand without a persistent index or external model call.

`GET /api/yuri/swarm/automation/knowledge/timeline` combines authorized facts, matters and summaries by update time. The `type` filter takes `all`, `memory`, `matter` or `summary`. Pages include scope and agent choices and indicate incomplete replication. An explicit `status=forgotten` returns tombstones without their original text. New evidence links retain the local session reference for invalidation and the catalog reference for navigation when available.

`GET` and `POST` on `…/knowledge/policy` read and set account-wide automatic memory. Both return `enabled` and `configured`. Both are false until the account explicitly sets the switch. Choosing a model does not enable extraction. Folio distributes the switch to peers authorized for knowledge replication. Concurrent disables take precedence. Turning it off suppresses extraction for all three kinds, preserves manual access, and leaves notifications, suggestions and usage accounting independent. Enabling sets the minimum observation time for automatic recovery. Offline nodes apply changes once synchronized. The `knowledge` network service exposes the policy, timeline, record reads and edits only to authorized devices. Job dispatch and task management remain separate.

`src/domains/swarm/index.ts` registers owner-only account and workspace routes under `/api/yuri/swarm/`. The verified Tandem identity selects a private directory under `swarm/spaces/`. The directory key includes issuer, account, application, network, device and Gateway instance. `status.connected` reports membership. Check `workspaceReady` separately before using a local replica. An unavailable SDK or failed workspace initialization leaves local Gateway functions available.

`permissions.ts` applies the receiving host's local `self.agentAccess` to every approved member of the same Tandem workspace. The default is `full`. Existing host choices persist. Legacy per-device grants are ignored and the old permissions PATCH returns 410 in an active workspace. The owner changes the local tier through `PATCH /api/hosts/self/metadata`. All tiers keep Folio, catalog, history, usage, knowledge and configuration reads available. Provider credentials still require explicit delivery. `read-only` adds file reads and search, `delegate` adds delegated jobs and session commands, and `full` adds direct writes, execution, desktop control and node updates. A downgrade aborts operations above the new tier without canceling synchronization. Switching accounts retires the workspace and its published services.

`GET /api/yuri/swarm/status` reports `workspaceReady` for local work while history is being indexed. `mirrorReady` requires this exact device and instance to have an active `catalog` offer marked ready. The verified initial membership epoch identifies a newly created space. Later members must merge history through Folio before serving the mirror. Full reconciliation discovers authorized remote partitions even when local storage already contains other collections. A scope-specific exchange only covers its requested scopes. Directory replication carries project locations and session summaries. Transcript content stays with its writer.

For a pre-provisioned space whose provisioning device was retired, an administrator can start the designated host once with `YURI_MIRROR_HANDOFF=<spaceId>:<deviceId>:<instanceId>:<membershipEpoch>`. The connected account must match all four fields, have only approved approvers and no pending requests. The host must finish its local scan, reconcile with every other member without gaps or skips and verify catalog coverage before publishing. The ready state persists across normal restarts. Remove the variable after handoff.

Status reads share an in-flight directory refresh. With SDK watch caching, the repair interval is ten seconds after success and one second after failure. Explicit discovery remains immediate. Only explicit revocation or a connected authoritative membership list excluding this device establishes revocation. A failed reconnect preserves credentials. Remote task requests allow ten seconds for direct probes and relay fallback.

The owner status includes `devices[].mirrorReady` for the local instance and known online compute devices. Absence of this field is normal for phones and offline peers. Both `GET /api/yuri/swarm/sync/status` and `POST /api/yuri/swarm/sync/trigger` use the same local publication and merge check. An idle replication engine can still be importing history. Until publication, an otherwise idle status reports `syncing` and a successful manual exchange reports `partial`. Paused, offline and unavailable states remain visible.

The Gateway restores a pending join from the encrypted key store and claims the decision even when Settings is closed. Owner status exposes `pendingJoinRequestId` while waiting. If approval activates a workspace during a signed-out status read, the Gateway waits for that transition and reads status once more. A second change or an account switch still fences the response. Explicit claims share the background request. `POST /api/yuri/swarm/account/cancelJoin` accepts the matching `joinRequestId` and stops local claims only. The directory keeps its approval request. A stale window cannot claim a cancelled or replaced request.

Use `YURI_TANDEM_SDK_PATH`, `YURI_TANDEM_NATIVE_LIB`, `YURI_FOLIO_SDK_PATH`, `YURI_FOLIO_LIB_PATH` and `YURI_FOLIO_SERVER_BIN` to exercise the native integration tests with local builds. Runtime directory configuration uses `YURI_TANDEM_DIRECTORY_URL`, `YURI_TANDEM_RELAY_URL` and `YURI_TANDEM_ISSUER_ID`. Keep test accounts and directories separate from existing installations.

`packages/web/scripts/swarm-sdks.lock.json` pins the official desktop and mobile archives. Build with `YURI_SWARM_SDKS_REQUIRED=1` to fail if either SDK cannot be staged. Set `YURI_TANDEM_BUILD_PROFILE` to a trusted public JSON file containing `directoryUrl`, `issuerId` and optional `relayUrl` to provision a directory without runtime environment variables. Use HTTPS and WSS for deployed services. Keep the signing seed, device keys and recovery credentials out of the profile. A build without a directory profile or explicit runtime settings has no default account service. It can still run local projects.

Run `bun run --cwd packages/gateway test:swarm` with the four SDK and library paths to exercise a temporary directory service, five member Gateways and an isolated second account. To test the packaged entry point instead, set `YURI_SWARM_TEST_DIST` to the absolute path of `packages/web/dist-gateway` after building. The packaged test installs a temporary test profile in a private copy, clears runtime overrides and uses the web package's installed runtime dependencies. It checks independent instance identity, account isolation, synchronization after the first node stops, policy changes, memory deletion, scheduled receipts, session pagination, restart and Provider dispatch. The test runs on one machine and does not exercise mobile network handoff or OS screen capture.

The network service owns the stable instance ID in `swarm/network/instance.json`. The local upgrade preserves project and session data independently of network membership. Each device joins a fresh workspace through Tandem approval. Registration never authorizes a previously paired device. Remote desktop shares the local session slot. Desktop and clipboard access require full control on the target and the native desktop capability.

### Background tasks and memory history

`GET /api/yuri/swarm/tasks` merges local observations, live tasks from reachable instances and permitted Folio summaries. `partial` indicates incomplete coverage. Offline unfinished tasks have unknown status and no actions. The desktop-local bearer can publish client downloads through `POST /api/yuri/swarm/tasks/local`. The Gateway binds the source and strips titles, paths and model details. Only the originating business service can accept `POST /api/yuri/swarm/tasks/command` after checking grants, current revision, action and command ID.

Mobile clients use the ready `catalog` service with `/tasks`, `/tasks/command` and `/watch?scope=tasks`. A `yuri:tasks-changed` frame invalidates the view and carries no task data. Approved members can read synchronized task milestones. Remote commands require full control at the source. Mirror progress comes from the catalog coordinator and sync monitor and never writes back into the replica.

`POST /api/yuri/swarm/automation/knowledge/initialize` accepts a request ID, selected model or `null` for the summary default, and `days` of 0, 7, 30, 90, 180 or `all`. Zero starts live coverage only. Positive ranges scan the serving source in pages using the original completion time and a fixed exclusive cutoff. Other devices receive the shared policy without automatically scheduling their own history. `GET …/knowledge/backfills` returns batches with totals only after enumeration. `POST …/knowledge/backfills/:id/:action` pauses, resumes or cancels one batch. SQLite checkpoints, coverage and policy generations fence restarts and late results.

While a Swarm workspace is active, session instructions, assistants and scripts use its Fleet adapter. The local machine profile is independent of the remote host directory. SSH is only used by the desktop installer. It never supplies a Fleet identity. Tandem supplies peer identities and the destination enforces device and host access together. The external Fleet snapshot's `hubId` field represents the requesting instance and gives it no authority over peers.

## Fleet delegation

`PATCH /api/yuri/swarm/device-profile` stores a workspace-local name and capability description for a verified member. `expectedRevision` protects edits independently of access grants. A local device advertises its own profile to authorized peers. Edits to another device override its advertised fields only on this caller. Empty fields inherit the underlying Fleet profile. `fleet-list` and the OpenCode session roster use this same resolution after authorization. New sessions capture a snapshot and existing sessions can refresh with `fleet-list`.

Cross-device Fleet results carry the resolved `hostId` and `hostName` before the result body. Compact history retains the display label in `state.fleetTarget` when dropping that body. Labels never grant access.

`fleetCapabilities.hostFiles` advertises direct text operations. The bound helper (`host-read`, `host-write`, `host-edit`, `host-grep`), Assistant (`host_*`) and Code Mode (`yuri.fleet.*`) share `fileOnHost`. Direct shell commands keep `host_exec`. All require `full` and the same caller and pinned lease checks. The target independently checks its own access on `POST /api/yuri/host/{read,write,edit,grep,exec}`. Unsupported remote operations fail without local fallback. File paths resolve on the target against explicit `cwd`, configured `defaultWorkdir` or home. The working directory is not a sandbox. Same-file Fleet mutations serialize within a Gateway process. After a lost response, inspect the file before retrying.

The bound session helper, Assistant tools and automation `yuri.fleet` methods share the active Fleet adapter. Standalone Fleet resolves only the local machine. Signing out or losing the Swarm workspace cannot make a paired Relay or direct host eligible. Delegation history is filtered by the allowed host set before pagination. Status, follow-up and cancellation use the recorded caller. Direct HTTP callers cannot choose a parent session. Saved scripts keep an owner across runs and use `run.state` to track delegation IDs.

Session helper credentials use one bridge secret stored at `session-skills/.skill-bridge-secret` (`0600`) and reused across Gateway restarts. Fleet is a Host-scoped capability. The caller session remains attribution for delegation ownership, while forked or newly opened sessions on the same Host use the same Fleet tool without inheriting session metadata. A `host_access_denied` for direct execution on a `delegate` host returns `details.suggestedOperation: "delegate"`.

Coding agents use an explicit model, then the Hub's per-host `defaultModel` override, then the parent provider, model and variant. The default variant means no specific variant. The same target lease checks connected providers and enabled models before session creation. `GET /api/hosts/:hostId/models` exposes IDs only. A mismatch returns candidate IDs and requires a new host decision. Catalog visibility cannot guarantee valid provider credentials. Follow-ups retain the worker model unless explicitly changed. Named assistants keep their own settings. A standalone HTTP request without a parent or override uses the target runtime default.

The native wait route checks live permissions, forms and activity before reading the matching turn. A new pending request wakes the parent once. A synchronous caller receives the waiting record immediately. Completion or failure wakes the parent when no synchronous caller is waiting. Delivery retries are bounded and the ledger remains queryable on failure. Automation runs do not restart on callback.

## Next prompt

`automation/next-prompt.ts` consumes live `session.execution.succeeded` on the default runtime and triggers one `session.generate` for a visible root conversation, even without clients. Upstream session sequence numbers fence replays and a new execution invalidates outstanding results. The Gateway retains only the latest turn per session in memory (10,000 sessions, up to 100 characters each). Restart or eviction drops the suggestion. `yuri:session-next-prompt-changed` carries only the session ID. On opening, reconnect or change, clients read `{ text }` from `GET /api/yuri/session/:id/next-prompt` without triggering inference. Empty text means no suggestion is available.

## File previews

Remote GUI previews pin plugin inventory, bundles, RPC and file reads to the requested Host instance. The Hub rejects a supplied stale scope generation before forwarding and returns the current generation in `X-Yuri-Target-Scope-Generation` for native clients to verify.

`/api/fs/raw` returns the same weak ETag on full and partial responses for an unchanged file. Native downloads compare it across ranges to detect changes in size, modification time or change time.

`/api/fs/stat` and `/api/fs/raw` allow exact-path previews of images, audio, video and PDFs outside project roots. The gateway checks the canonical target's extension after resolving symlinks and keeps Host private data protected. Raw SVG responses are sandboxed. This exception does not authorize directory traversal, search, text reads, `/api/fs/serve` sibling resources or writes.

## Entrypoints & Core

Managed desktop callers can supply `fallbackPorts` for a loopback listener. Only bind conflicts and access denials advance to the next port. The Gateway initializes services once and publishes the bound address via `getPort()`. Other callers keep strict port binding by default.

| Path | Ownership |
| --- | --- |
| `src/index.ts` / `src/server.ts` | Gateway composition root (`startGatewayServer`), HTTP/SSE/WS lifecycle, middleware, and internal auth forwarding |
| `src/web-entry.ts` | `@yuriai/web` compatibility entrypoint (`startWebUiServer`) compiled to `packages/web/dist-gateway/index.mjs` |
| `src/cli-support.ts` | Shared bind-host security, portable/package-manager update, and OpenCode CLI installation helpers compiled to `packages/web/dist-gateway/cli-support.mjs`. The NSH desktop installer uses `officialRegistryOnly` to require the npm registry over HTTPS, block redirects and verify SHA-512 before extraction. |
| `src/runtime/drivers/opencode-probe.ts` | Shared CLI version check for installation and discovery. Only transient Windows spawn errors trigger bounded retries on the same executable. The official installer resets the download timeout on progress and checks the complete archive against registry metadata after resuming. |
| `src/cli.ts` | Standalone gateway CLI for direct local development (`bun run --cwd packages/gateway dev`) |
| `src/core/router.ts` | `GatewayRouter`, strict `RouteTier` ordering, and single-source-of-truth `SSE_PATH_PREFIXES` / `ALLOWED_WS_PATHS` |
| `src/core/sqlite.ts` | Dual-runtime SQLite adapter (`bun:sqlite` primary, `node:sqlite` fallback; WAL, foreign keys, FTS5; zero `better-sqlite3`) |
| `src/core/native-engine.ts` | Effect service bridging `packages/gateway-native` via `bun:ffi` / NDJSON sidecar, with byte-compatible TS fallback for pure-JS tests |
| `src/core/event-bus.ts` | Canonical monotonic `seq` event bus feeding SSE/WS streams and domain listeners |
| `src/core/config.ts` / `errors.ts` | Runtime config and typed HTTP error mapping. Gateway startup indexes configured local projects independently of data conversion. |
| `src/core/legacy-migration-upgrade.ts` | Restores local settings, projects, pinned and recent sessions before startup. The background scan checkpoints in `local-upgrade.sqlite`, reconciles IDs and parent links, and reads message bodies from the source engine on demand. Old network identities and credentials are excluded. The older `legacy-migration.ts` converter stays out of startup. |

## Multi-Runtime & Plugins

Explicit Swarm plugin edits preserve OpenCode `options` values, including string API keys. These values are part of the shared configuration and are readable by devices with configuration access, including in their local `yuri.jsonc` files. Automatic native imports still exclude credentials. Provider keys retain the separate `secretRef` contract. The private desktop runtime applies the active space's options only to matching local package specifications, without merging local credentials into changed endpoints. Disconnecting the space restores the local options.

Local and Swarm `yuri.jsonc` files accept OpenCode-style plugin arrays such as `"plugins": ["example", "-disabled", { "package": "@example/tool@1", "options": { "mode": "safe" } }]`. JSONC comments and trailing commas are supported. Shared and project patches still use plugin IDs internally. Explicit IDs are retained in the file when a package name alone cannot reconstruct them. Older object maps remain readable. A one-time upgrade simplifies generated local files and skips commented maps to preserve user edits.

Run `bun packages/gateway/scripts/private-chat-smoke.ts` from the repository root with `YURI_SMOKE_PLUGIN`, `YURI_SMOKE_PROVIDER` and `YURI_SMOKE_MODEL` set to an installed provider plugin and a vision-capable model. This opt-in test uses a temporary configuration and session database, sends a text prompt and a synthetic image to the configured model, checks both replies, then verifies persistence across a Gateway restart. The requests consume model quota.

The desktop `builtin` mode uses a private managed OpenCode process when no custom server or turn executor is supplied. `runtime/drivers/private-opencode.ts` projects local Yuri settings into the child's private config, data and state directories. Existing built-in sessions are imported by ID through the session transfer API with their messages and staged attachments. Only confirmed imports advance the checkpoint. A failed turn stays in history and is never resubmitted automatically. The default `shared-service` mode retains its external session database.

`plugins/opencode-migration.ts` reads compatible native declarations once into `yuri-config/yuri.jsonc`. Existing Yuri entries win. Invalid files leave migration retryable. A signed-in space imports the local declarations separately, excluding local permissions and inline credentials. The global editor uses `GET` and `PUT /api/config/global/yuri`. The `opencode` path remains a compatibility alias for older clients and is omitted from discovery.

The Hub refreshes linked project icons and colors from `/api/projects` when a peer event stream opens or reports a project catalog change. Only matching remote project IDs update the saved appearance. Failed reads keep the last known metadata, and successful removal leaves Hub labels, workspace paths, and project order intact.

Use Fleet for authorized node operations and `remote-hosts` for project discovery. The desktop uses SSH only during enrollment. The session skill no longer exposes a saved SSH host list or configuration setup route.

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
| `auth/` | Password cookie auth, WebAuthn Passkeys, hashed client bearers (local desktop and password sessions; legacy device pairing create/redeem/candidates/direct-mint routes removed and tombstoned with 404 `no-store`), `yuri_url_token` minting (`service.ts`), packaged origin allowlist & LAN bind guard (`security.ts`) |
| `sessions/` | SQLite `session-index`, `session-metadata` & folders (including automatic & manual Smart Title Refresh wired to `ops/small-model.ts`), `turn-pages-and-cache` (FTS5 content search, transcript cache, and automatic lossless slimming for settled bulky tool/reasoning/diff payloads on `GET /api/session/:id/message` over Relay or `X-Yuri-Message-Projection: compact-tool-output-v1`, with full on-demand reads on `GET /api/session/:id/message/:messageID`), `message-projection`, and durable `message-queue` |
| `realtime/` | SSE/WS event bridges, `Last-Event-ID` replay + `ready` barrier, outbound reasoning/diff projection (`projection.ts`; `includeReasoning=false` drops reasoning parts and deltas, resolving delta part types from a hub-wide registry fed before fan-out so a live-only stream joining mid-part keeps text deltas), authenticated TCP multiplexer for mobile/desktop GUI egress (`/api/gui-network/ws` in `gui-network.ts`), and upstream WS bridge (`upstream-ws.ts`) |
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
| `ops/` | Smart Summary / Small Model service (`small-model.ts`: `/api/small-model*`, `summaryCommitPrompt`/`summarySessionTitlePrompt`, OpenCode default & catalog fallback, custom API & saved-token test/discovery, 64k prompt clamping), 20+ provider quota probes (`quota.ts`, `magpie-quota.ts`), usage analytics (`today` and `24h` include `previousPeriod.hourly` from the heatmap scan, provider-filtered results include all matching models), config-sync, host self-update (`host-update.ts`), cloud TTS/STT endpoints (`voice.ts`: extensible direct-stream TTS provider registry via `POST /api/voice/session` — Phase 1 Volcengine 24kHz PCM16LE ticket with fixed `speed: 1`, `playbackRate`, `expiresAt`, and `ttsProviders` descriptor list, silently normalizing legacy persisted `voiceProvider` values to `'volcengine'`; `dictation-ws.ts`: supports binary `"YD"` chunk framing for `pcm` and zero-transcode `opus` passthrough on local desktop connections), and extensible Host ASR plugin loader (`asr-plugins.ts`: discovers `./yuri-asr` plugin exports from `opencode.json(c)` / `YURI_ASR_PLUGINS` including OpenCode V2 `~/.cache/opencode/npm/<pkg>@<ver>/<ts>/node_modules/<pkg>` cache layout, persists redacted per-plugin config under `speech/asr-plugin-configs.json`, exposes `/api/voice/asr-plugins*` & GUI-compatible `POST /api/rpc/yuri.asr/:method`, dispatches `plugin:<pluginId>:<providerId>` over `/api/dictation/ws` and `/api/stt/transcribe`, mints direct tickets via `POST /api/voice/session` + cacheable drivers via `GET /api/voice/asr-plugins/:providerId/driver`, and emits `yuri:speech-settings-changed` on updates) |

### Remote session generation

The Hub forwards `POST /api/hosts/:hostId/api/session/:sessionId/generate` to the pinned instance and rejects a stale target scope before dispatch. Direct and proxied generation wait for the model without a fixed response deadline. Client cancellation and connection loss still end the request.

### Remote project voice

The Hub allows GET for public voice settings and an ASR plugin's client driver, and POST for speech tickets, transcription and synthesis. These requests use the selected instance and check the supplied scope generation. Voice configuration writes, plugin configuration and plugin reload remain unavailable through the remote proxy.

### Remote desktop clipboard

Desktop hosts advertise `clipboardChunks` in `ready`. A copy or cut key-down can carry `copyId`. The host returns clipboard chunks with that ID after a clipboard change. A manual `clipboard/get` can also carry `id`. Each `clipboard/chunk` carries a positive `id`, byte `offset` and `total`, `png` flag, base64 `data` (48 KiB decoded except the final chunk), and `paste` (zero for sync only, otherwise the paste shortcut modifiers). The receiver requires a contiguous transfer before writing or injecting paste. UTF-8 is limited to 64 KiB and PNG to 8 MiB. Legacy `set` and `get` remain text-only.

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

Yuri ships `yuri` for project and session operations, scheduled tasks, history import, deep links and remote connections. `change-yuri` covers themes, GUI plugins, global pages, file previews, work-status widgets, exports and DOM-shell styling. Actionable assistant turns advertise both skills by ID and return their Markdown as a `skill` tool result. The local Gateway stages them under `runtime/opencode/skills` in the Yuri data directory. Session instructions point to the private copies when native discovery is unavailable. Startup leaves user-owned OpenCode configuration and skills untouched.

Authenticated helper bindings apply to the current caller. OpenCode session instructions carry the session's helper commands. Assistant skill results carry helpers available to that assistant, alongside its existing operation tools. The installed skill directory contains only documentation and an ownership marker. Reading the skill grants no operation permissions.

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

Password sign-in uses the normal session deadline. Retired pairing credentials cannot authenticate. The local owner may issue or redeem a single-use Tandem ticket. The destination uses its own trusted profile and verifies the issuer before redemption. Explicit enrollment can bootstrap a missing directory profile via `/v1/issuer`. An existing trusted profile takes precedence and cannot be replaced by pasted data. Trial registration uses the directory's registration policy. A saved enrollment contains the directory, issuer, account and network IDs and only requests admission through `sign_in`. Recovery keys and device grants are separate.

Connected `GET /api/yuri/swarm/status` responses include the directory address without query parameters or fragments. The signed-in directory supplies native link parameters per connection. SSH deployment transfers only the directory and issuer pin.

`GET /api/yuri/swarm/nodes` enumerates live remote instances. `POST /api/yuri/swarm/nodes/check` and `update` resolve exact device and instance pairs. Each target requires full control and chooses its own channel and install plan. The panel waits for each target to restart and report the installed version. An ambiguous submission is checked again without repeating the mutation.

`POST /auth/url-token` returns the issuance time in `Date`. Native clients use it with `expiresAt` to check token validity against monotonic time.

`/api/system/update` uses the same authorized plan and persisted operation for direct and authorized Swarm callers. An embedded host can report the version for each update kind and defer restart verification while a signed package is on trial. The Gateway keeps the operation in `restarting` until the target host verifies it.

`POST /api/session/:sessionID/generate` waits for the complete side answer. The Bun listener and outbound OpenCode HTTP drivers disable the HTTP idle deadline for this request.

Scheduled session completion and failure use `notifyOnScheduledTasks` (`metadata.yuri.scheduledTask.taskID` or the legacy `[Scheduled] ` title prefix). Questions and permissions keep their own switches. Desktop assistant turns with the `scheduled_<assistantID>_` prefix use the same task switch. Other assistant turns use `notifyOnAssistants`. Both honor `nativeNotificationsEnabled`.

### iOS notifications and Live Activities

Set `YURI_PUSH_RELAY_URL` explicitly to enable APNs delivery. Tandem endpoints and historical connection settings never select the push service. Set `YURI_PUSH_APNS_ENV=sandbox` for development-signed apps; the default is `production` for TestFlight and App Store builds. The Push Relay owns the APNs key and allowed app bundle IDs, and the Host signs requests with its existing Relay signing identity.

iOS starts a Live Activity and registers its token with the current rows. After the Push Relay accepts registration, the Host owns updates and dismissal. It uses live session events to update visible root-session rows and ends the card when the last session finishes. A transient Relay or APNs failure keeps the last confirmed state and retries delivery. An accepted end or a permanent APNs rejection clears the token. The same Relay delivers iOS alerts from the existing notification fan-out.

## Validation & Debugging

- Build LLM bridge bundle: `bun run --cwd packages/gateway build:llm-bridge` (also run automatically before `dev` and `packages/web build:gateway`)
- Type-check: `bun run --cwd packages/gateway type-check`
- Tests: `bun run --cwd packages/gateway test` or `bunx vitest run --project @yuriai/gateway <file>` (Note: root `bun run lint` and `bun run dead-code` currently do not scan `packages/gateway`; validate directly with `type-check` and Vitest.)
- Rebuild web/desktop bundle: `bun run --cwd packages/web build:gateway` (add `YURI_STAGE_LOCAL_NATIVE=1` to stage local release binaries from `packages/gateway-native/target/release/`)
- Benchmarks: `bun run --cwd packages/gateway bench`
