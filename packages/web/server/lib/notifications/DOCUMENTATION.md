# Notifications Module Documentation

## Purpose
This module provides notification message preparation utilities for the web server runtime, including text truncation and plain-text normalization for system notifications.

## Shared session unread state

`session-unread-store.js` owns durable session attention in
`session-unread.sqlite` under the Host data directory, separately from notification
delivery settings and the legacy in-memory attention/presence endpoints.
`session-unread-runtime.js` subscribes to the existing global hub: root execution
success/error (including legacy idle/error) increments attention without requiring
an online client. Root/system visibility uses the session-index policy and an
authoritative session record; child sessions do not create unread badges.
Explicit CLI-worker ownership (`metadata.yuri.worker.parentSessionID`) uses the
same exclusion as the session catalog, even if native `parentID` is absent.
Metadata lifecycle updates remove existing hidden attention without waiting for
another completion. The first unread GET after Host startup reconciles persisted
unread rows against current session records, with at most four identity reads in
flight and one shared reconciliation for concurrent clients. Already-read rows
are skipped and successful identities are not reread on later GETs. Failed
identity/cleanup writes retain that row, return retryable 503, and retry only the
unresolved rows; independent successful cleanup stays committed. No transcript
scan or title/agent-name heuristic is used. Unmarked CLI roots remain ordinary
conversations; verified historical workers must first receive their explicit
ownership marker through the metadata store.
Token/part/message deltas and durable sync replicas do no work. Each session serializes lifecycle boundaries
and independently retries failed identity reads/writes with capped backoff.
New execution or a retry boundary rearms terminal deduplication and clears its previous error marker;
successful completion markers survive new runs. Event sequence/clock fences reject
older boundaries. Deleted sessions are removed. Commit/revision changes are atomic;
failed commits retain the previous snapshot. Restart preserves read state and
terminal deduplication. History predating this feature is default-read (the previous
client notification store had no durable data to migrate).

- `GET /api/yuri/session-unread` → `{ revision, sessions }`.
- Each session row is `{ directory, unreadCount, hasError, manual, revision }`.
- `PUT /api/yuri/session-unread/:id`, body `{ unread: true }`, explicitly marks a
  root conversation unread, including an already-read/selected session.
- Body `{ unread: false, expectedRevision }` acknowledges only that exact observed
  row revision. A delayed read never clears a later completion or manual mark.
- Successful commits publish `yuri:session-unread-changed` revision tips through
  `/api/yuri/events`. Clients lead with GET and recover on stream-ready/reconnect.

Multiple Host processes sharing the same data directory (such as desktop and HMR)
also share the database but not SSE clients. Each file-backed store checks the
single global revision row once per second and publishes only newer revisions to
its own clients, including commits from another process. This is independent of
session count and never reads transcripts or scans session rows on a tick. Local
commits still publish immediately; duplicate tips are suppressed. Failed checks
retain the published revision and retry on the next tick. In-memory stores have
no timer; closing a file-backed store clears its timer. Snapshot revision and rows
are read in one transaction so concurrent external commits cannot mix versions.

All authenticated clients of one Host share this state (not per-device or
per-client-token). Web, Electron, hosted mobile and Capacitor use the same
authenticated runtime HTTP/SSE transport, including Relay. Standalone VS Code
connects directly to OpenCode and keeps its existing local notification state;
it does not request Host-only unread routes. System push/tray delivery policies
remain independent; manual unread does not manufacture a system notification.

## Entrypoints and structure

Native push registration accepts optional `bundleId` and carries it through Host
persistence and signed Relay binding for alert and Live Activity delivery. See
`APNS.md` for the multi-app compatibility contract and deployment ordering.

Android notification-only subscriptions send the App locale in `Accept-Language`. `native-stream.js` localizes built-in English scenario titles per response using `apns-titles.js`, for both live delivery and replay, without mutating shared history. Custom titles, contact names and bodies are preserved. Missing/unsupported locales use the existing English fallback. The UI reconnects with its current locale when language changes; direct and encrypted relay requests carry the same header.
- `native-stream.js`: bounded in-memory Android notification-only SSE/replay runtime, instantiated by the emitter and published by trigger fanout. `GET /api/notifications/native-stream` uses normal API/client authentication. It emits only `{type: 'notification', title, body, kind?, tag?, sessionId?, assistantID?, directory?, requireHidden}` and `{type: 'ready', gap}` with opaque SSE IDs; no session-status/transcript traffic. Initial connections receive only future events, reconnects use `Last-Event-ID`. Retention is 128 events / 15 minutes, no disk writes. Unknown/expired cursors explicitly signal a gap; backpressured clients disconnect and recover using the last processed ID. Heartbeat is 60 seconds and timers are removed on response close/error. Android owns foreground-service lifetime, native visibility and local system notification display; this channel is independent of APNs/FCM and the WebView.
- `packages/web/server/lib/notifications/index.js`: public entrypoint imported by `packages/web/server/index.js`.
- `packages/web/server/lib/notifications/routes.js`: route registration for push, visibility, and session status/attention endpoints.
- `packages/web/server/lib/notifications/push-runtime.js`: push subscription persistence, VAPID initialization, and UI visibility runtime.
- `packages/web/server/lib/notifications/apns-runtime.js`: native iOS APNs device-token persistence + delivery, plus a separate Live Activity token store and `end` send path. Two modes: **relay** (default — sign + POST tokens + generic text to the isolated Push Relay in `packages/relay-server/src/push/`, which holds the project APNs key) and **direct** (fallback — sign ES256 JWT with Node crypto + HTTP/2, when `YURI_PUSH_RELAY_DISABLED=true`). `YURI_PUSH_RELAY_URL` explicitly selects an independent Push service. Otherwise, only a custom effective Relay `wss`/`ws` URL maps to same-host `https`/`http` `/v1/push/send`; the product default Workers Relay has no Push service and receives no device tokens. An invalid or failed Relay resolver leaves Push unavailable rather than falling back to a hosted origin. Before each relay send, the runtime checks an in-memory registration success cache (keyed by current register URL + token + platform) and only POSTs `/v1/push/register-token` for cache misses; only successfully bound tokens are sent. Switching Relay/Push URL clears that cache so persisted tokens re-bind to the new origin on the next send or `reRegisterAllTokens()`. Each server has an auto-generated ECDSA P-256 keypair (`getOrCreateRelayKeypair`, persisted in settings); it binds tokens on the relay (`/v1/push/register-token`) and signs every relay request, so the relay only delivers to tokens bound to that server. APNs is the iOS app's sole notification channel (no local notifications) and is NOT gated on UI visibility — iOS suppresses the foreground banner instead. APNs push carries only generic text (scenario title + session name) — see `APNS.md`. Android uses the separate native notification stream described above. Live Activity tokens are persisted beside alert tokens in the same file (`version` 2, `liveActivityTokensBySession`) without mixing the two token types; v1 files remain readable. Live Activity relay bind/send uses `/v1/push/register-live-activity-token`, `/v1/push/unregister-live-activity-token`, and `/v1/push/live-activity`.
- `packages/web/server/lib/notifications/emitter-runtime.js`: desktop/stdout + UI SSE notification emission runtime.
- `packages/web/server/lib/notifications/runtime.js`: trigger runtime for OpenCode event-driven notification fanout.
- Assistant-owned scheduled results first enter the assistant's read-only result
  review. They bypass generic scheduled-task fanout: a spoken review uses the
  existing contact notification path, while an explicit silent review sends
  nothing. Unowned tasks retain `notifyOnScheduledTasks` and the manual-run gate.
  Result handoff/recovery belongs to `scheduled-tasks`, not this notification module.
- `family-completion-gate.js` (with a TypeScript declaration): dependency-free, runtime-local completion barrier shared by Host fanout and the VS Code webview. The Host supplies authoritative HTTP reads; VS Code supplies official SDK reads. Scheduled-task settlement/recovery also reuses its bounded `readSessionFamilyActivity` ancestry reader, with run-scoped SDK cancellation; scheduling remains owned by `scheduled-tasks`.
- `packages/web/server/lib/notifications/live-activity-refresh-runtime.js`: periodic Live Activity snapshot refresh (default 30s, `YURI_LIVE_ACTIVITY_REFRESH_INTERVAL_MS` overrides, `0` disables). Each tick snapshots the authoritative session states once, recomputes every persisted Live Activity token's snapshot, and pushes updates only for real changes — busy→retry transitions, newly visible top-level sessions, idle completions the event path missed, and stale-row recovery. Entries whose recomputed snapshot is unchanged never send (APNs budgets Live Activity updates per hour). Rows for sessions without authoritative server state are preserved as-is; server-side-only sub-states (`permission`/`input`/`tool`) keep their last value while the session stays busy. When no row is working anymore the refresh sends `end` and clears accepted tokens.
- `packages/web/server/lib/notifications/template-runtime.js`: notification template variables and session text/title enrichment runtime. Zen-model helpers are retained as compatibility stubs only.
- `packages/web/server/lib/notifications/message.js`: helper implementation module.
- `packages/web/server/lib/notifications/message.test.js`: unit tests for notification message helpers.

## Public exports

### Notifications API (re-exported from message.js)
- `truncateNotificationText(text, maxLength)`: Truncates text to specified max length, appending `...` if truncated.
- `prepareNotificationLastMessage({ message, settings })`: Prepares the last message for notification display by normalizing and truncating text.

### Route registration API (routes.js)
- `registerNotificationRoutes(app, dependencies)`: Registers notification-owned endpoints:
  - `GET /api/push/vapid-public-key`
  - `POST /api/push/subscribe`
  - `DELETE /api/push/subscribe`
  - `POST /api/push/apns-token` (native iOS APNs device-token registration)
  - `DELETE /api/push/apns-token`
  - `POST /api/push/live-activity-token` (native iOS Live Activity token registration; UI-auth, length-limited `token` / `activityId` / `sessionId`)
  - `DELETE /api/push/live-activity-token` (owning UI session only)
  - `POST /api/push/visibility`
  - `GET /api/push/visibility`
  - `GET /api/notifications/stream`
  - `GET /api/notifications/native-stream`
  - `GET /api/session-activity`
  - `GET /api/sessions/snapshot`
  - `GET /api/sessions/status`
  - `GET /api/sessions/:id/status`
  - `GET /api/sessions/attention`
  - `GET /api/sessions/:id/attention`
  - `POST /api/sessions/:id/view`
  - `POST /api/sessions/:id/unview`
  - `POST /api/sessions/:id/message-sent`

### Trigger runtime API (runtime.js)

Native Goal completion notifications consume `rpc.opencode.goal.changed` with the
official Goal schema. Only native `complete` triggers goal-completion push;
active/paused/cleared or malformed snapshots do not. Ordinary per-turn completion
suppression reads native Goal RPC, never legacy `yuri.goal` metadata. No Host Goal
auditor, token budget, objective file or continuation loop remains.

Ordinary completion means the whole root-session family has stopped. An assistant `finish: stop`, `session.idle`, or `session.execution.succeeded` is only a candidate. Before fanout, the barrier reads successful process-wide `session.active` membership and resolves active IDs' authoritative parent chains, including nested descendants and idle intermediate parents. It never depends on focused UI, loaded transcripts, or a cached tool's apparent completion. A candidate root remains pending while it or any descendant runs; child terminals recheck the pending root without a separate legacy child push. The dedicated safe admission below can notify explicitly enabled subtasks after the same barrier checks their subtree. Metadata lookup concurrency is capped at four per check, with per-check parent-read deduplication and the Host's existing identity cache.

Failed/malformed activity or unknown/cyclic ancestry defers completion rather than treating it as empty. While candidates exist, a single two-second retry timer recovers failed reads and missed child terminal events; no candidates means no polling. Execution/retry/step starts invalidate in-flight eligibility, and a new root run cancels its older candidate. Parent failures, deletion and user interruption cancel success. Event revisions fence stale reads and notification-template enrichment. Successful handling deduplicates terminal events for that root until a new execution starts, replacing the old five-second cooldown so a legitimate short next task can notify. Pending/dedup state is in-memory for the runtime lifetime; historical completions are not replayed after Host restart. `dispose()` clears completion retries and question/permission timers; VS Code also resets its gate on runtime switches.

Assistant worker watches reuse this gate and its `readSessionFamilyActivity` reader. Their `rootsOnly: false` mode supports explicitly watched child subtrees; `deduplicate: false` delegates one-shot consumption to the Assistant SQLite watch transaction instead of retaining parallel lifetime state. Defaults preserve ordinary Host/VS Code root-only notification deduplication. `flush()` lets Assistant reconciliation await currently admitted checks. Parent reads are deduplicated within each family snapshot with concurrency capped at four.

Desktop, UI SSE, web-push, APNs and completion-triggered Live Activity end all pass this barrier. Existing visibility/settings, root/system-session suppression, goal-specific notifications and channel failure isolation remain delivery-owned. Error Live Activity updates and question/permission prompts remain immediate under their existing policies.
- `createNotificationTriggerRuntime(dependencies)`: creates runtime-owned debounced trigger handling for OpenCode events.
- Returned API:
  - `maybeSendPushForTrigger(payload)`
  - `resolveLiveActivitySessionCandidate(sessionId)` — `{ title, visible }` for a Live Activity row, using the root/system suppression rules and the sidebar's reserved title exclusions. Checks cached metadata across directories before falling back to the directory-less OpenCode session endpoint. Returns `null` when visibility cannot be confirmed. Each refresh tick shares lookups across tokens, removes confirmed hidden rows, and requires confirmed visibility before adding rows.
  - `sendScheduledTaskRunNotification({ projectID, taskID, taskName, status, sessionId?, reason, errorMessage?, runID?, resultOwner? })` — scheduled-tasks runtime callback when a scheduled (non-manual) run settles. Gated by `notifyOnScheduledTasks`; manual runs always skip. Desktop/UI SSE carry the task name (plus error text on failure); push follows the generic contract (`task_complete`/`task_error` scenario titles, task name as APNs body, `scheduled-<projectID>-<taskID>` collapse tag). Safe admission additionally requires the real runID, `reason: 'scheduled'` and `resultOwner: 'unowned'`; legacy callers without these retain their old payload behavior but do not fabricate proof.
- Owns:
  - top-level completion/question/permission trigger routing; completion is the sole task-status notification. Ordinary push is limited to sidebar-visible root sessions. Child/subagent sessions, Assistant bindings (`yuri.assistant.assistantID` unless `assigned.from === 'contact'`), scheduled-task sessions, small-model system sessions (`metadata.yuri.smallModel.purpose`), LLM gateway throwaway sessions (`metadata.yuri.llm.purpose`), and `smartfetch-secondary` titles are suppressed. Contact-assigned workers stay visible and still notify.
  - per-event settings gates: `notifyOnCompletion` (ready), `notifyOnQuestion` (question), `notifyOnPermission` (permission — independent of the question toggle), `notifyOnAssistants` (contact turns), `notifyOnGoals` (goal settle push), `notifyOnScheduledTasks` (scheduled task runs); all default to enabled via the settings migration.
  - contact-turn notifications (`sendContactTurnNotification`) are a separate SMS-style path: title is the assistant nickname, body is the spoken message text, on desktop / UI SSE / web-push / APNs. APNs does **not** rewrite these into the generic "Task completed" scenario title.
  - top-level completion/error Live Activity `end` (`sendLiveActivityEnd`), independent of ordinary push settings and UI visibility, with the same hidden-session suppression; completion waits for the family barrier, and duplicate terminal events are idempotent at the token store
  - session meta cache for sidebar-visibility suppression
  - template resolution and fallback behavior
  - native notification fanout and web push payload fanout
  - push always fans out to every subscribed surface; another client's visibility never suppresses delivery

### Content-free notification admission

`admission-event.js` and its declaration define a shared exact-field validator and
length-prefixed namespaced event key, consumed by Server, Web `yuriEvents.ts` and
NSH. The owning runtime injects `publishNotificationAdmission`; the emitter sends
`{type:'yuri:notification-admitted', properties:{v:1,kind,eventID,target,source}}`
over the existing authenticated global/Yuri SSE fanout, never a new stream.
`kind` is completion/subtask/error/question/permission/goal/schedule/assistant;
`target` is exactly `{kind:'session'|'schedule'|'assistant',id}`. Source is exactly:

- session: `{type:'session',sessionID,directory,parentID,boundaryID}`; successful
  authoritative Session metadata supplies directory and parent, never UI/history.
  Only subtask carries a non-null parent. Completion/subtask require explicit
  runner success with real event.id, not idle or a message finish. One existing
  family gate uses `rootsOnly:false,deduplicate:false`; the legacy ledger retains
  once-per-execution Web/Live Activity behavior. Native Goal read failure defers
  admission rather than becoming no-goal success. Prompts use existing debounce
  and permission auto-accept decisions; replies/restarts fence late reads.
- schedule: `{type:'schedule',projectID,taskID,runID,trigger:'scheduled',
  resultOwner:'unowned',status:'success'|'error'}`; only after the scheduler's real
  ownership decision. Manual, takeover, unknown owner or missing runID cannot
  produce this event. The existing list invalidation tip is unchanged.
- Assistant: `{type:'assistant',assistantID,turnID,status:'complete'|'error',
  publication:'published'}`; `sendContactTurnNotification` receives the service's
  real turnID at its existing notification callsite. Silent review never invokes
  that callsite. A raw contact-turn-end alone is not publication authority.

No body/title/error text, template, credential or URL is added to this envelope;
extra fields and mismatched target/proof are rejected. Raw IDs remain safe ASCII
up to 128; full event key is at most 384, with oversize rejected, not truncated.
The event proves admission, not OS display or successful APNs delivery. Existing
notification/contact/scheduler payloads and their consumers remain unchanged.

The safe seen window, session pending decisions and non-session publication retry
window are each capped at 256; per-session version fences at 4096. Identity/read
or publication failure retains safe pending proof, not user content, and does not
mark success. `retryNotificationAdmissions()` / the existing `server.connected`
path retry independently; dispose rejects late results. No extra completion
timer, child stream or UI polling is added. An expired in-memory window is not a
durable delivery guarantee. NSH's admitted-only consumer is implemented but its
production root/native recovery wiring remains separate; see
`packages/nsh/notification-INTEGRATION.md` for exact integration and test limits.

### Push runtime API (push-runtime.js)
- `createPushRuntime(dependencies)`: creates runtime for web push and UI visibility state.
- Returned API:
  - `getOrCreateVapidKeys()`
  - `ensurePushInitialized()`
  - `setPushInitialized(value)`
  - `addOrUpdatePushSubscription(uiSessionToken, subscription, userAgent)`
  - `removePushSubscription(uiSessionToken, endpoint)`
  - `sendPushToAllUiSessions(payload)`
  - `updateUiVisibility(token, visible)`
  - `isAnyUiVisible()`
  - `isUiVisible(token)`

### APNs runtime API (apns-runtime.js)
- `createApnsRuntime(dependencies)`: creates runtime for native iOS APNs push and device-token state. Dependencies: `fsPromises`, `path`, `crypto`, `http2`, `APNS_TOKENS_FILE_PATH`, `readSettingsFromDiskMigrated`, `writeSettingsToDisk` (persists the auto-generated relay signing keypair).
- Returned API:
  - `addOrUpdateApnsToken(uiSessionToken, deviceToken, userAgent, platform?, locale?)` — also binds a newly-seen token on the relay (signed `/v1/push/register-token`). Persists app UI `locale` for localized push titles.
  - `removeApnsToken(uiSessionToken, deviceToken)`
  - `removeApnsTokenFromAllSessions(deviceToken)`
  - `addOrUpdateLiveActivityToken(uiSessionToken, token, activityId, sessionId)` — idempotent upsert bound to the UI session + OpenCode `sessionId` + ActivityKit `activityId`. Token refresh replaces that activity's previous token. Caps per UI session and lazily expires stale entries. Binds on the relay (`/v1/push/register-live-activity-token`, `kind: "liveactivity"`). Does not log tokens or session ids.
  - `removeLiveActivityToken(uiSessionToken, token)` — owning UI session only; unregisters from the relay when no local copies remain.
  - `sendLiveActivityEnd({ sessionId, status, eventVersion?, endedAt? })` — looks up Live Activity tokens for that OpenCode session and sends `event: "end"` with `contentState` `{ status, eventVersion, updatedAt, endedAt }` only. `complete` dismisses after 15 minutes, `error` after 60 minutes (same as native). `staleDate` (`updatedAt + 20min`) is update-only and omitted on end. `eventVersion` is monotonic per session using current milliseconds. Relay body follows the signed live-activity contract; direct mode uses token auth, topic `${bundleId}.push-type.liveactivity`, `apns-push-type: liveactivity`, and no alert. APNs payloads must not carry `sessionId` or user content. Successfully accepted tokens are cleared locally; failures do not drop alert tokens or block ordinary push.
  - `refreshLiveActivityTokens({ computeSnapshot })` — periodic refresh entrypoint for `live-activity-refresh-runtime.js`. The async `computeSnapshot(entry)` returns `{ items }` (unix seconds) when that entry's snapshot changed or `null` to skip; unchanged entries never send. Changed snapshots bump the aggregate `liveActivityEventVersions` entry, persist, and deliver an `update` (with `staleDate`) grouped by identical snapshot — or an `end` plus local token cleanup once no row is working. Delivery shares the same relay/direct path as `sendLiveActivityEnd`.
  - `sendApnsToAllUiSessions(payload)` — localizes scenario titles per stored token locale (`apns-titles.js`), groups tokens by locale, then signs + sends (no UI-visibility gate; iOS suppresses the foreground banner). Before a relay send, each token is checked against the in-memory registration success cache for the current register URL; cache hits skip `/v1/push/register-token`, misses are registered with bounded concurrency, and only successfully bound tokens are sent. Switching Relay/Push URL clears that cache so the next send re-binds persisted tokens to the new origin. No-ops with a single warning when APNs is unconfigured. Drops tokens on `410` / `BadDeviceToken` / `Unregistered`. Never sends Live Activity tokens.
  - `reRegisterAllTokens()` — binds every persisted device token to the current Push origin (same success cache and URL-switch invalidation as send).
  - `resolveApnsConfig()`
- Configuration (env first, then `settings.apnsConfig`): `YURI_PUSH_RELAY_URL` (optional send-URL override), `YURI_PUSH_RELAY_DISABLED`, `YURI_APNS_KEY_ID`, `YURI_APNS_TEAM_ID`, `YURI_APNS_P8` (PEM contents; literal `\n` accepted) or `YURI_APNS_P8_PATH`, `YURI_APNS_BUNDLE_ID` (default `com.yee94.yuri`), `YURI_APNS_ENVIRONMENT` (`production` default for TestFlight/App Store builds; set `sandbox` explicitly for Xcode development builds).

### Emitter runtime API (emitter-runtime.js)
- `createNotificationEmitterRuntime(dependencies)`: creates runtime for unified notification emission channels.
- Returned API:
  - `publishNativeNotification(payload)` / `connectNativeNotifications(req, res)` — notification-only Android delivery and bounded replay, separate from the global UI broadcaster. Trigger `fanoutPush` publishes completion/question/permission/goal/Assistant/scheduled notifications here; ordinary execution failures publish a deduplicated native alert until a new execution starts. Desktop window focus suppresses the local desktop/UI alert only, never another device's push.
  - `writeSseEvent(res, payload)` — best-effort SSE write with backpressure: when `res.write` returns `false`, the client is marked paused and further writes are skipped until `drain`; buffered bytes above `SSE_CLIENT_MAX_BUFFERED_BYTES` (2 MiB, aligned with relay-server) destroy the response. Authoritative data remains HTTP pull.
  - `emitDesktopNotification(payload)`
  - `broadcastUiNotification(payload)`
  - `publishNotificationAdmission(admission)` — validates the exact content-free proof and publishes the dedicated event through existing global/Yuri clients; it is not an OS/APNs acknowledgment.
- Exported constant: `SSE_CLIENT_MAX_BUFFERED_BYTES`

### Template runtime API (template-runtime.js)
- `createNotificationTemplateRuntime(dependencies)`: creates shared notification/template runtime. Model-backed summarization was retired after the Zen provider became unavailable.
- Returned API:
  - `resolveNotificationTemplate(template, variables)`
  - `shouldApplyResolvedTemplateMessage(template, resolved, variables)`
  - `fetchFreeZenModels()` compatibility stub returning `[]`
  - `resolveZenModel(override)` compatibility stub preserving stored values without validation
  - `validateZenModelAtStartup()` compatibility no-op
  - `summarizeText(text, targetLength, zenModel)` compatibility stub returning local fallback text
  - `extractLastMessageText(payload, maxLength?)`
  - `fetchLastAssistantMessageText(sessionId, messageId, maxLength?)`
  - `maybeCacheSessionInfoFromEvent(payload)`
  - `buildTemplateVariables(payload, sessionId)` — `session_name` is the session title. OpenCode 2 returns that title on `GET /api/session/:id` as `{ data: { title } }` and on `session.created` / `session.renamed` as `data.title`. Legacy `properties.info.title` still counts. An empty title stays empty so push can fall back to the localized "Session" label. `agent_name` / `model_name` fall back to that same session record when the triggering event has none. `fetchLastAssistantMessageText` accepts a legacy message array and an OpenCode 2 `{ data }` page (`order=desc`).
- Question prompts come from legacy `question.asked` or OpenCode 2 `form.created` (`data.form`). Permission prompts read `permission.asked` from `properties` or `data` (`action`, `message`, `id`). `form.replied` / `form.cancelled` cancel a pending question notification the same way `permission.replied` cancels a permission notification.
- iOS APNs banners stay scenario title + session name. Android foreground-service notifications, desktop, in-app, and web-push use the resolved template title and body. The Push Relay does not implement FCM delivery.
  - `getCachedZenModels()`

## Constants

### Default values
- `DEFAULT_NOTIFICATION_MESSAGE_MAX_LENGTH`: 250 (default max length for notification text).
- `NOTIFICATION_SSE_HEARTBEAT_INTERVAL_MS`: 20000 (notification SSE comment heartbeat interval).

## Settings object format

The `settings` parameter for `prepareNotificationLastMessage` supports `maxLastMessageLength` (number), the maximum length for the final notification text (default: 250). Legacy summarization settings may still exist in persisted settings but are ignored.

## Response contracts

### `truncateNotificationText`
- Returns empty string for non-string input.
- Returns original text if under max length.
- Returns `${text.slice(0, maxLength)}...` for truncated text.

### `prepareNotificationLastMessage`
- Returns empty string for empty/null message.
- Returns truncated original message. Model-backed notification summarization is retired.
- Normalizes markdown-like formatting to plain text before truncation.
- Always applies `maxLastMessageLength` truncation to final result.

## Notes for contributors

### Adding new notification helpers
1. Add new helper functions to `packages/web/server/lib/notifications/message.js`.
2. Export functions that are intended for public use.
3. Follow existing patterns for input validation (e.g., type checking for strings).
4. Use `resolvePositiveNumber` for numeric parameters with fallbacks to maintain safe defaults.
5. Add corresponding unit tests in `packages/web/server/lib/notifications/message.test.js`.

### Error handling
- `prepareNotificationLastMessage` does not call model summarization.
- Invalid numeric parameters default to safe fallback values.
- Non-string inputs are handled gracefully (return empty string).

### Testing
- Run `bun run type-check`, `bun run lint`, and `bun run build` before finalizing changes.
- Unit tests should cover truncation behavior and edge cases (empty strings, invalid inputs).
